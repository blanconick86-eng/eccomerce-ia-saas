import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import {
  DEFAULT_INSTAGRAM_CHANNEL_NAME,
  DEFAULT_WHATSAPP_CHANNEL_NAME,
} from "@/lib/meta/shared";
import {
  getStoreMetaChannelsSummary,
  saveStoreMetaChannelCredentials,
} from "@/lib/meta/store-channels";
import {
  createAdminClient,
  isSupabaseAdminConfigured,
} from "@/lib/supabase/admin";
import { getAuthenticatedStore } from "@/lib/supabase/store";

const saveMetaStoreChannelSchema = z.object({
  channel: z.enum(["whatsapp", "instagram"]),
  externalAccountId: z
    .string()
    .trim()
    .min(1, "External Account ID is required")
    .max(160, "External Account ID is too long"),
  accessToken: z
    .string()
    .trim()
    .max(2048, "Access Token is too long")
    .optional()
    .default(""),
});

export async function GET() {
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

  const adminSupabase = createAdminClient();
  const storeChannels = await getStoreMetaChannelsSummary({
    supabase: adminSupabase,
    storeId: auth.store.id,
  });

  return NextResponse.json({ storeChannels });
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

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON payload" },
      { status: 400 }
    );
  }

  const parsed = saveMetaStoreChannelSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error:
          parsed.error.issues[0]?.message ??
          "Invalid Meta store channel payload",
      },
      { status: 400 }
    );
  }

  const { channel, externalAccountId, accessToken } = parsed.data;
  const adminSupabase = createAdminClient();

  const saveResult = await saveStoreMetaChannelCredentials({
    adminSupabase,
    storeId: auth.store.id,
    channel,
    externalAccountId,
    accessToken,
  });

  if (!saveResult.ok) {
    return NextResponse.json(
      { error: saveResult.error },
      { status: saveResult.status }
    );
  }

  // Ensure a matching unified-inbox `channels` row exists for this store (non-blocking)
  const { data: existingInboxChannel } = await adminSupabase
    .from("channels")
    .select("id, store_id, name, type, credentials, created_at")
    .eq("store_id", auth.store.id)
    .eq("type", channel)
    .maybeSingle();

  let inboxChannel = existingInboxChannel ?? null;

  if (!inboxChannel) {
    const { data: createdInboxChannel } = await adminSupabase
      .from("channels")
      .insert({
        store_id: auth.store.id,
        name:
          channel === "whatsapp"
            ? DEFAULT_WHATSAPP_CHANNEL_NAME
            : DEFAULT_INSTAGRAM_CHANNEL_NAME,
        type: channel,
        credentials:
          channel === "whatsapp"
            ? {
                provider: "meta_cloud_api",
                phone_number_id: externalAccountId,
              }
            : {
                provider: "meta_instagram_api",
                ig_account_id: externalAccountId,
              },
      })
      .select("id, store_id, name, type, credentials, created_at")
      .maybeSingle();

    inboxChannel = createdInboxChannel ?? null;
  }

  // Never expose raw `access_token`; `saveResult.summary` only contains `maskedAccessToken`.
  return NextResponse.json({
    ok: true,
    storeChannel: saveResult.summary,
    ...(inboxChannel ? { inboxChannel } : {}),
  });
}

export async function PUT(request: NextRequest) {
  return POST(request);
}
