import { connection, NextResponse, type NextRequest } from "next/server";
import {
  DEFAULT_WHATSAPP_CHANNEL_NAME,
  META_EMBEDDED_SIGNUP_REDIRECT_URI,
} from "@/lib/meta/shared";
import { saveStoreMetaChannelCredentials } from "@/lib/meta/store-channels";
import {
  createAdminClient,
  isSupabaseAdminConfigured,
} from "@/lib/supabase/admin";
import { getAuthenticatedStore } from "@/lib/supabase/store";

const REDIRECT_URI = META_EMBEDDED_SIGNUP_REDIRECT_URI;
const GRAPH_V25_BASE_URL = "https://graph.facebook.com/v25.0";
const GRAPH_TIMEOUT_MS = 15_000;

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
    // Fall back to raw text when response is not JSON
  }

  return rawText.trim() || `Meta Graph API HTTP ${status}`;
}

function redirectToChannelsError(
  request: NextRequest,
  message: string
): NextResponse {
  const safeMessage =
    message.trim() || "No pudimos completar la conexión automática con Meta.";
  const target = new URL(
    `/dashboard/channels?whatsapp_error=${encodeURIComponent(safeMessage)}`,
    request.nextUrl.origin
  );
  return NextResponse.redirect(target);
}

function redirectToChannelsSuccess(
  request: NextRequest,
  phoneNumberId: string
): NextResponse {
  const target = new URL(
    `/dashboard/channels?whatsapp=connected&phone_number_id=${encodeURIComponent(phoneNumberId)}`,
    request.nextUrl.origin
  );
  return NextResponse.redirect(target);
}

function extractPinFromStateOrCookie(request: NextRequest): string {
  const state = request.nextUrl.searchParams.get("state")?.trim() ?? "";
  const stateMatch = /^pin:(\d{6})$/.exec(state);
  if (stateMatch?.[1]) {
    return stateMatch[1];
  }

  const cookiePin = request.cookies.get("meta_wa_pin")?.value?.trim() ?? "";
  if (/^\d{6}$/.test(cookiePin)) {
    return cookiePin;
  }

  return "";
}

export async function GET(request: NextRequest) {
  await connection();

  // 1. Authenticate current user and resolve store_id (same as POST /api/integrations/meta/channels)
  const auth = await getAuthenticatedStore();
  if ("errorResponse" in auth) {
    let authMessage = "Sesión no autenticada o tienda no encontrada.";
    try {
      const errBody = (await auth.errorResponse?.json()) as
        | { error?: string }
        | undefined;
      if (errBody?.error) {
        authMessage = errBody.error;
      }
    } catch {
      // Keep default auth error message
    }
    return redirectToChannelsError(request, authMessage);
  }

  if (!isSupabaseAdminConfigured()) {
    return redirectToChannelsError(
      request,
      "SUPABASE_SERVICE_ROLE_KEY is not configured on the server."
    );
  }

  // 2. Read `code` and `error` from searchParams
  const searchParams = request.nextUrl.searchParams;
  const oauthError = searchParams.get("error")?.trim() ?? "";
  const oauthErrorDescription =
    searchParams.get("error_description")?.trim() ?? "";
  const oauthErrorReason = searchParams.get("error_reason")?.trim() ?? "";
  const code = searchParams.get("code")?.trim() ?? "";

  if (oauthError) {
    const detail = oauthErrorDescription || oauthErrorReason || oauthError;
    return redirectToChannelsError(
      request,
      `Autorización de Meta cancelada o con error: ${detail}`
    );
  }

  if (!code) {
    return redirectToChannelsError(
      request,
      "Meta no devolvió el parámetro code de autorización."
    );
  }

  const appId = process.env.NEXT_PUBLIC_META_APP_ID?.trim() ?? "";
  const appSecret = process.env.META_APP_SECRET?.trim() ?? "";

  if (!appId || !appSecret) {
    return redirectToChannelsError(
      request,
      "Faltan las variables NEXT_PUBLIC_META_APP_ID o META_APP_SECRET en el servidor."
    );
  }

  // 3. Exchange authorization `code` for an `access_token`
  let accessToken = "";
  try {
    const tokenUrl =
      `${GRAPH_V25_BASE_URL}/oauth/access_token` +
      `?client_id=${encodeURIComponent(appId)}` +
      `&client_secret=${encodeURIComponent(appSecret)}` +
      `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
      `&code=${encodeURIComponent(code)}`;

    const tokenRes = await fetch(tokenUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
    });

    const rawTokenBody = await tokenRes.text().catch(() => "");
    if (!tokenRes.ok) {
      const detail = parseMetaGraphError(rawTokenBody, tokenRes.status);
      console.error("[Meta OAuth Callback] Token exchange failed:", {
        status: tokenRes.status,
        detail,
      });
      return redirectToChannelsError(
        request,
        `Error al intercambiar el código con Meta: ${detail}`
      );
    }

    const tokenJson = JSON.parse(rawTokenBody) as { access_token?: unknown };
    if (
      typeof tokenJson.access_token !== "string" ||
      !tokenJson.access_token.trim()
    ) {
      return redirectToChannelsError(
        request,
        "Meta no devolvió un access_token válido."
      );
    }

    accessToken = tokenJson.access_token.trim();
  } catch (err) {
    const message =
      err instanceof Error
        ? err.message
        : "Error de red al obtener access_token";
    console.error("[Meta OAuth Callback] Token exchange exception:", err);
    return redirectToChannelsError(
      request,
      `No se pudo intercambiar el código de Meta: ${message}`
    );
  }

  // 4. Obtain `waba_id` via `debug_token` -> `data.granular_scopes` (`whatsapp_business_management`)
  let wabaId = "";
  try {
    const debugUrl = new URL(`${GRAPH_V25_BASE_URL}/debug_token`);
    debugUrl.searchParams.set("input_token", accessToken);
    debugUrl.searchParams.set("access_token", `${appId}|${appSecret}`);

    const debugRes = await fetch(debugUrl.toString(), {
      method: "GET",
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
    });

    const rawDebugBody = await debugRes.text().catch(() => "");
    if (!debugRes.ok) {
      const detail = parseMetaGraphError(rawDebugBody, debugRes.status);
      console.error("[Meta OAuth Callback] debug_token failed:", {
        status: debugRes.status,
        detail,
      });
      return redirectToChannelsError(
        request,
        `Error al inspeccionar el token de Meta (debug_token): ${detail}`
      );
    }

    const debugJson = JSON.parse(rawDebugBody) as {
      data?: {
        is_valid?: boolean;
        error?: { message?: string };
        granular_scopes?: Array<{
          scope?: string;
          target_ids?: string[];
        }>;
      };
    };

    const granularScopes = debugJson.data?.granular_scopes ?? [];
    const wabaScope = granularScopes.find(
      (item) =>
        item.scope === "whatsapp_business_management" &&
        Array.isArray(item.target_ids) &&
        item.target_ids.length > 0
    );

    wabaId = wabaScope?.target_ids?.[0]?.trim() ?? "";
    if (!wabaId) {
      const tokenErrDetail = debugJson.data?.error?.message?.trim();
      return redirectToChannelsError(
        request,
        tokenErrDetail
          ? `Token inválido en debug_token: ${tokenErrDetail}`
          : "No se encontró ninguna cuenta de WhatsApp Business (waba_id) en los permisos otorgados."
      );
    }
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Error al consultar debug_token";
    console.error("[Meta OAuth Callback] debug_token exception:", err);
    return redirectToChannelsError(
      request,
      `No se pudo obtener el WABA ID desde Meta: ${message}`
    );
  }

  // 5. Obtain `phone_number_id` via `GET /v25.0/{waba_id}/phone_numbers`
  let phoneNumberId = "";
  try {
    const phonesUrl = `${GRAPH_V25_BASE_URL}/${encodeURIComponent(wabaId)}/phone_numbers`;
    const phonesRes = await fetch(phonesUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
    });

    const rawPhonesBody = await phonesRes.text().catch(() => "");
    if (!phonesRes.ok) {
      const detail = parseMetaGraphError(rawPhonesBody, phonesRes.status);
      console.error("[Meta OAuth Callback] phone_numbers lookup failed:", {
        wabaId,
        status: phonesRes.status,
        detail,
      });
      return redirectToChannelsError(
        request,
        `Error al consultar los números de WhatsApp del WABA: ${detail}`
      );
    }

    const phonesJson = JSON.parse(rawPhonesBody) as {
      data?: Array<{ id?: string }>;
    };
    phoneNumberId = phonesJson.data?.[0]?.id?.trim() ?? "";

    if (!phoneNumberId) {
      return redirectToChannelsError(
        request,
        "No se encontró ningún número de teléfono vinculado a la cuenta WABA seleccionada."
      );
    }
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Error al consultar phone_numbers";
    console.error("[Meta OAuth Callback] phone_numbers exception:", err);
    return redirectToChannelsError(
      request,
      `No se pudo obtener el phone_number_id desde Meta: ${message}`
    );
  }

  // 6. Subscribe the app to the WABA (`POST /v25.0/{waba_id}/subscribed_apps`)
  try {
    const subscribeUrl = `${GRAPH_V25_BASE_URL}/${encodeURIComponent(wabaId)}/subscribed_apps`;
    const subscribeRes = await fetch(subscribeUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
    });

    const rawSubBody = await subscribeRes.text().catch(() => "");
    if (!subscribeRes.ok) {
      const detail = parseMetaGraphError(rawSubBody, subscribeRes.status);
      console.error("[Meta OAuth Callback] subscribed_apps failed:", {
        wabaId,
        status: subscribeRes.status,
        detail,
      });
      return redirectToChannelsError(
        request,
        `Error al suscribir la app al WABA en Meta: ${detail}`
      );
    }
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Error de red en subscribed_apps";
    console.error("[Meta OAuth Callback] subscribed_apps exception:", err);
    return redirectToChannelsError(
      request,
      `No se pudo suscribir el webhook del WABA en Meta: ${message}`
    );
  }

  const adminSupabase = createAdminClient();
  const pin = extractPinFromStateOrCookie(request);

  // Check if this phone_number_id was already registered for this store before optional PIN registration
  let isAlreadyRegistered = false;
  if (pin) {
    const { data: existingStoreChannel } = await adminSupabase
      .from("store_channels")
      .select("external_account_id")
      .eq("store_id", auth.store.id)
      .eq("channel", "whatsapp")
      .maybeSingle();
    isAlreadyRegistered =
      existingStoreChannel?.external_account_id === phoneNumberId;
  }

  // 7. Upsert credentials in `public.store_channels` via Supabase Admin Client
  const saveResult = await saveStoreMetaChannelCredentials({
    adminSupabase,
    storeId: auth.store.id,
    channel: "whatsapp",
    externalAccountId: phoneNumberId,
    accessToken,
  });

  if (!saveResult.ok) {
    return redirectToChannelsError(request, saveResult.error);
  }

  // Optional Cloud API phone registration if user provided a 6-digit PIN
  if (pin && !isAlreadyRegistered) {
    try {
      const registerUrl = `${GRAPH_V25_BASE_URL}/${encodeURIComponent(phoneNumberId)}/register`;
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

      if (!registerRes.ok) {
        const rawRegBody = await registerRes.text().catch(() => "");
        console.warn("[Meta OAuth Callback] Non-fatal /register warning:", {
          phoneNumberId,
          status: registerRes.status,
          detail: parseMetaGraphError(rawRegBody, registerRes.status),
        });
      }
    } catch (regErr) {
      console.warn(
        "[Meta OAuth Callback] Non-fatal /register exception:",
        regErr
      );
    }
  }

  // Ensure a matching unified-inbox `channels` row exists for this store (same as POST /api/integrations/meta/channels)
  try {
    const { data: existingInboxChannel } = await adminSupabase
      .from("channels")
      .select("id")
      .eq("store_id", auth.store.id)
      .eq("type", "whatsapp")
      .maybeSingle();

    if (!existingInboxChannel) {
      await adminSupabase.from("channels").insert({
        store_id: auth.store.id,
        name: DEFAULT_WHATSAPP_CHANNEL_NAME,
        type: "whatsapp",
        credentials: {
          provider: "meta_embedded_signup",
          phone_number_id: phoneNumberId,
          waba_id: wabaId,
        },
      });
    }
  } catch (inboxErr) {
    console.warn(
      "[Meta OAuth Callback] Non-fatal channels insert warning:",
      inboxErr
    );
  }

  // 8. Redirect back to /dashboard/channels?whatsapp=connected&phone_number_id=...
  const response = redirectToChannelsSuccess(request, phoneNumberId);
  if (request.cookies.has("meta_wa_pin")) {
    response.cookies.delete("meta_wa_pin");
  }
  return response;
}
