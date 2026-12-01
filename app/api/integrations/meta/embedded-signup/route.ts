import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import {
  DEFAULT_META_GRAPH_VERSION,
  DEFAULT_WHATSAPP_CHANNEL_NAME,
} from "@/lib/meta/shared";
import { saveStoreMetaChannelCredentials } from "@/lib/meta/store-channels";
import {
  createAdminClient,
  isSupabaseAdminConfigured,
} from "@/lib/supabase/admin";
import { getAuthenticatedStore } from "@/lib/supabase/store";

const GRAPH_VERSION =
  process.env.META_GRAPH_VERSION?.trim() || DEFAULT_META_GRAPH_VERSION;
const GRAPH_BASE_URL = `https://graph.facebook.com/${GRAPH_VERSION}`;
const GRAPH_TIMEOUT_MS = 15_000;

const embeddedSignupSchema = z.object({
  code: z
    .string()
    .trim()
    .min(1, "Authorization code is required")
    .max(4096, "Authorization code is too long"),
  phone_number_id: z
    .string()
    .trim()
    .max(160)
    .nullish()
    .transform((v) => v || ""),
  waba_id: z
    .string()
    .trim()
    .max(160)
    .nullish()
    .transform((v) => v || ""),
  pin: z
    .string()
    .regex(/^\d{6}$/, "WhatsApp two-step verification PIN must be 6 digits"),
});

type GraphErrorPayload = {
  error?: {
    message?: string;
    type?: string;
    code?: number;
    error_subcode?: number;
  };
};

function parseMetaGraphError(rawText: string, status: number): string {
  try {
    const parsed = JSON.parse(rawText) as GraphErrorPayload;
    if (parsed.error?.message) {
      const codeSuffix =
        typeof parsed.error.code === "number"
          ? ` (code ${parsed.error.code}${
              typeof parsed.error.error_subcode === "number"
                ? `/${parsed.error.error_subcode}`
                : ""
            })`
          : "";
      return `${parsed.error.message}${codeSuffix}`;
    }
  } catch {
    // Fall back to raw text
  }

  return rawText.trim() || `Meta Graph API HTTP ${status}`;
}

async function discoverWabaAndPhoneFromToken(params: {
  accessToken: string;
  appId: string;
  appSecret: string;
  knownWabaId: string;
  knownPhoneNumberId: string;
}): Promise<{ wabaId: string; phoneNumberId: string }> {
  let wabaId = params.knownWabaId;
  let phoneNumberId = params.knownPhoneNumberId;

  // 1. Discover WABA ID from debug_token granular_scopes if missing
  if (!wabaId) {
    try {
      const debugUrl = new URL(`${GRAPH_BASE_URL}/debug_token`);
      debugUrl.searchParams.set("input_token", params.accessToken);
      debugUrl.searchParams.set(
        "access_token",
        `${params.appId}|${params.appSecret}`
      );

      const debugRes = await fetch(debugUrl.toString(), {
        method: "GET",
        headers: { Accept: "application/json" },
        cache: "no-store",
        signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
      });

      if (debugRes.ok) {
        const debugJson = (await debugRes.json()) as {
          data?: {
            granular_scopes?: Array<{
              scope?: string;
              target_ids?: string[];
            }>;
          };
        };

        const scopes = debugJson.data?.granular_scopes ?? [];
        const wabaScope = scopes.find(
          (s) =>
            s.scope === "whatsapp_business_management" &&
            Array.isArray(s.target_ids) &&
            s.target_ids.length > 0
        );
        if (wabaScope?.target_ids?.[0]) {
          wabaId = wabaScope.target_ids[0].trim();
        }
      }
    } catch (err) {
      console.warn(
        "[Meta Embedded Signup] Optional debug_token WABA lookup failed:",
        err
      );
    }
  }

  // 2. Discover phone_number_id from WABA phone_numbers if missing (e.g. FINISH_ONLY_WABA)
  if (!phoneNumberId && wabaId) {
    try {
      const phonesUrl = `${GRAPH_BASE_URL}/${encodeURIComponent(wabaId)}/phone_numbers?fields=id,display_phone_number,verified_name`;
      const phonesRes = await fetch(phonesUrl, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          Accept: "application/json",
        },
        cache: "no-store",
        signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
      });

      if (phonesRes.ok) {
        const phonesJson = (await phonesRes.json()) as {
          data?: Array<{ id?: string }>;
        };
        const firstId = phonesJson.data?.[0]?.id?.trim();
        if (firstId) {
          phoneNumberId = firstId;
        }
      }
    } catch (err) {
      console.warn(
        "[Meta Embedded Signup] Optional WABA phone_numbers lookup failed:",
        err
      );
    }
  }

  return { wabaId, phoneNumberId };
}

export async function POST(request: NextRequest) {
  const auth = await getAuthenticatedStore();
  if ("errorResponse" in auth) {
    return auth.errorResponse;
  }

  if (!isSupabaseAdminConfigured()) {
    return NextResponse.json(
      { error: "SUPABASE_SERVICE_ROLE_KEY is not configured on the server." },
      { status: 500 }
    );
  }

  const appId = process.env.NEXT_PUBLIC_META_APP_ID?.trim() ?? "";
  const appSecret = process.env.META_APP_SECRET?.trim() ?? "";

  if (!appId || !appSecret) {
    return NextResponse.json(
      {
        error:
          "Server is missing NEXT_PUBLIC_META_APP_ID or META_APP_SECRET environment variables.",
      },
      { status: 500 }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON payload" },
      { status: 400 }
    );
  }

  const parsed = embeddedSignupSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error:
          parsed.error.issues[0]?.message ??
          "Invalid Embedded Signup request payload",
      },
      { status: 400 }
    );
  }

  const { code, pin } = parsed.data;
  let phoneNumberId = parsed.data.phone_number_id;
  let wabaId = parsed.data.waba_id;

  // Step 1: Exchange OAuth authorization `code` for a business integration `access_token`.
  // Try known `redirect_uri` variants in order when Meta responds with 100 / 36008.
  const redirectUriVariants = [
    "https://www.storeoneapp.online/dashboard/channels",
    "",
    "https://storeoneapp.online/dashboard/channels",
    "https://www.storeoneapp.online/dashboard/channels/",
  ] as const;

  const triedRedirectUris: string[] = [];
  let accessToken = "";
  let lastMetaDetail = "Unknown Meta OAuth error";
  let lastStatus = 500;
  let lastMetaResponse: unknown = null;

  for (const redirectUri of redirectUriVariants) {
    triedRedirectUris.push(redirectUri);

    const params = new URLSearchParams({
      client_id: appId,
      client_secret: appSecret,
      code,
      redirect_uri: redirectUri,
    });
    const tokenUrl = `https://graph.facebook.com/v25.0/oauth/access_token?${params.toString()}`;

    try {
      const tokenRes = await fetch(tokenUrl, {
        method: "GET",
        headers: { Accept: "application/json" },
        cache: "no-store",
        signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
      });

      const rawTokenBody = await tokenRes.text().catch(() => "");
      let tokenJson: (GraphErrorPayload & { access_token?: string }) | null =
        null;
      let metaResponse: unknown = rawTokenBody;
      try {
        const parsedResponse: unknown = JSON.parse(rawTokenBody);
        metaResponse = parsedResponse;
        if (parsedResponse && typeof parsedResponse === "object") {
          tokenJson = parsedResponse as GraphErrorPayload & {
            access_token?: string;
          };
        }
      } catch {
        // Preserve raw text if Meta did not return JSON.
      }

      if (tokenRes.ok) {
        const candidateToken = tokenJson?.access_token?.trim() ?? "";
        if (candidateToken) {
          accessToken = candidateToken;
          break;
        }

        lastMetaDetail = `Meta OAuth response did not contain an access_token (${parseMetaGraphError(
          rawTokenBody,
          tokenRes.status
        )})`;
        lastStatus = 502;
        lastMetaResponse = metaResponse;

        const errCode = tokenJson?.error?.code;
        const errSubcode = tokenJson?.error?.error_subcode;
        if (errSubcode !== 36008 && errCode !== 100) {
          break;
        }
        continue;
      }

      lastMetaDetail = parseMetaGraphError(rawTokenBody, tokenRes.status);
      lastStatus =
        tokenRes.status >= 400 && tokenRes.status < 500 ? 400 : 500;
      lastMetaResponse = metaResponse;

      const errorCode = tokenJson?.error?.code;
      const errorSubcode = tokenJson?.error?.error_subcode;
      const canRetryNextRedirectUri =
        errorSubcode === 36008 || errorCode === 100;

      console.warn(
        "[Meta Embedded Signup] Code exchange attempt failed:",
        JSON.stringify({
          redirectUri,
          status: tokenRes.status,
          canRetryNextRedirectUri,
          error: metaResponse,
        })
      );

      if (!canRetryNextRedirectUri) {
        break;
      }
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Network error calling Meta OAuth";
      console.error("[Meta Embedded Signup] Code exchange exception:", err);
      return NextResponse.json(
        {
          error: `Failed to exchange Meta authorization code (tried redirect_uri=${JSON.stringify(
            triedRedirectUris
          )}): ${message}`,
          step: "oauth_access_token",
          tried_redirect_uris: triedRedirectUris,
        },
        { status: 500 }
      );
    }
  }

  if (!accessToken) {
    console.error(
      "[Meta Embedded Signup] All redirect_uri variants failed:",
      JSON.stringify({
        triedRedirectUris,
        lastStatus,
        lastMetaResponse,
      })
    );
    return NextResponse.json(
      {
        error: `Meta OAuth token exchange failed (tried redirect_uri=${JSON.stringify(
          triedRedirectUris
        )}): ${lastMetaDetail}`,
        step: "oauth_access_token",
        tried_redirect_uris: triedRedirectUris,
        meta_response: lastMetaResponse,
      },
      { status: lastStatus }
    );
  }

  // Optional discovery if the flow did not send a phone or WABA ID in sessionInfo.
  if (!wabaId || !phoneNumberId) {
    const discovered = await discoverWabaAndPhoneFromToken({
      accessToken,
      appId,
      appSecret,
      knownWabaId: wabaId,
      knownPhoneNumberId: phoneNumberId,
    });
    wabaId = discovered.wabaId;
    phoneNumberId = discovered.phoneNumberId;
  }

  if (!wabaId) {
    return NextResponse.json(
      {
        error:
          "Meta Embedded Signup finished without a WABA ID, which is required to subscribe this business to webhooks.",
        step: "missing_waba_id",
      },
      { status: 400 }
    );
  }

  if (!phoneNumberId) {
    return NextResponse.json(
      {
        error:
          "Meta Embedded Signup finished without a phone_number_id. Select or add a WhatsApp business phone number to continue.",
        step: "missing_phone_number_id",
        waba_id: wabaId,
      },
      { status: 400 }
    );
  }

  // Step 2: Subscribe the Meta App to the customer's WABA webhooks
  try {
    const subscribeUrl = `${GRAPH_BASE_URL}/${encodeURIComponent(wabaId)}/subscribed_apps`;
    const subscribeRes = await fetch(subscribeUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
    });

    const rawSubBody = await subscribeRes.text().catch(() => "");
    if (!subscribeRes.ok) {
      const detail = parseMetaGraphError(rawSubBody, subscribeRes.status);
      console.error("[Meta Embedded Signup] WABA webhook subscription failed:", {
        wabaId,
        status: subscribeRes.status,
        detail,
      });
      return NextResponse.json(
        {
          error: `Meta WABA webhook subscription failed: ${detail}`,
          step: "subscribed_apps",
          waba_id: wabaId,
        },
        {
          status:
            subscribeRes.status >= 400 && subscribeRes.status < 500
              ? 400
              : 500,
        }
      );
    }
  } catch (err) {
    const message =
      err instanceof Error
        ? err.message
        : "Network error subscribing WABA webhooks";
    console.error("[Meta Embedded Signup] subscribed_apps exception:", err);
    return NextResponse.json(
      {
        error: `Failed to subscribe WABA to app webhooks: ${message}`,
        step: "subscribed_apps",
        waba_id: wabaId,
      },
      { status: 500 }
    );
  }

  const adminSupabase = createAdminClient();

  // Existing connected numbers are already registered; avoid retrying /register on reconnection.
  const { data: existingStoreChannel } = await adminSupabase
    .from("store_channels")
    .select("external_account_id")
    .eq("store_id", auth.store.id)
    .eq("channel", "whatsapp")
    .maybeSingle();
  const isAlreadyRegistered =
    existingStoreChannel?.external_account_id === phoneNumberId;

  if (!isAlreadyRegistered) {
    // Step 3: Register the business number for Cloud API using the customer's PIN.
    // Meta stores the PIN; StoreOne does not persist it.
    try {
      const registerUrl = `${GRAPH_BASE_URL}/${encodeURIComponent(phoneNumberId)}/register`;
      const registerRes = await fetch(registerUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          pin,
        }),
        cache: "no-store",
        signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
      });

      const rawRegisterBody = await registerRes.text().catch(() => "");
      if (!registerRes.ok) {
        const detail = parseMetaGraphError(rawRegisterBody, registerRes.status);
        console.error("[Meta Embedded Signup] Phone registration failed:", {
          phoneNumberId,
          status: registerRes.status,
          detail,
        });
        return NextResponse.json(
          {
            error: `Meta phone registration failed: ${detail}`,
            step: "phone_registration",
            phone_number_id: phoneNumberId,
          },
          {
            status:
              registerRes.status >= 400 && registerRes.status < 500
                ? 400
                : 500,
          }
        );
      }
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : "Network error registering phone number";
      console.error("[Meta Embedded Signup] Phone registration exception:", err);
      return NextResponse.json(
        {
          error: `Failed to register Meta phone number: ${message}`,
          step: "phone_registration",
          phone_number_id: phoneNumberId,
        },
        { status: 500 }
      );
    }
  }

  // Step 4: Upsert credentials in `public.store_channels` via Supabase Admin Client
  const saveResult = await saveStoreMetaChannelCredentials({
    adminSupabase,
    storeId: auth.store.id,
    channel: "whatsapp",
    externalAccountId: phoneNumberId,
    accessToken,
  });

  if (!saveResult.ok) {
    return NextResponse.json(
      {
        error: saveResult.error,
        step: "store_channels_upsert",
      },
      { status: saveResult.status }
    );
  }

  // Ensure a matching unified-inbox `channels` row exists for this store
  const { data: existingInboxChannel } = await adminSupabase
    .from("channels")
    .select("id, store_id, name, type, credentials, created_at")
    .eq("store_id", auth.store.id)
    .eq("type", "whatsapp")
    .maybeSingle();

  let inboxChannel = existingInboxChannel ?? null;
  if (!inboxChannel) {
    const { data: createdInboxChannel } = await adminSupabase
      .from("channels")
      .insert({
        store_id: auth.store.id,
        name: DEFAULT_WHATSAPP_CHANNEL_NAME,
        type: "whatsapp",
        credentials: {
          provider: "meta_embedded_signup",
          phone_number_id: phoneNumberId,
          ...(wabaId ? { waba_id: wabaId } : {}),
        },
      })
      .select("id, store_id, name, type, credentials, created_at")
      .maybeSingle();

    inboxChannel = createdInboxChannel ?? null;
  }

  return NextResponse.json({
    ok: true,
    phone_number_id: phoneNumberId,
    waba_id: wabaId || null,
    storeChannel: saveResult.summary,
    ...(inboxChannel ? { inboxChannel } : {}),
  });
}
