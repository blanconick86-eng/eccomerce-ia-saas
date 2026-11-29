import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  MetaDirectChannelType,
  StoreChannelPublicSummary,
} from "@/lib/meta/shared";
import {
  createAdminClient,
  isSupabaseAdminConfigured,
} from "@/lib/supabase/admin";

export type StoreChannelRow = {
  id: string | null;
  store_id: string;
  channel: MetaDirectChannelType;
  external_account_id: string;
  access_token: string;
  is_active: boolean;
  updated_at: string | null;
};

export type BasicStoreRow = {
  id: string;
  name: string;
  language: string;
};

/**
 * Masks an access token for safe UI display. Never returns the full token.
 */
export function maskMetaAccessToken(
  rawToken: string | null | undefined
): string | null {
  const token = rawToken?.trim() ?? "";
  if (!token) {
    return null;
  }

  if (token.length <= 8) {
    return "••••••••";
  }

  if (token.length <= 14) {
    return `${token.slice(0, 3)}••••••••${token.slice(-2)}`;
  }

  return `${token.slice(0, 4)}••••••••••••${token.slice(-4)}`;
}

export function createEmptyStoreChannelSummary(
  channel: MetaDirectChannelType
): StoreChannelPublicSummary {
  return {
    configured: false,
    channel,
    externalAccountId: null,
    hasAccessToken: false,
    maskedAccessToken: null,
    isActive: false,
    updatedAt: null,
  };
}

export function toStoreChannelPublicSummary(
  row: StoreChannelRow | null,
  channel: MetaDirectChannelType
): StoreChannelPublicSummary {
  if (!row) {
    return createEmptyStoreChannelSummary(channel);
  }

  const hasToken = Boolean(row.access_token.trim());
  const externalAccountId = row.external_account_id.trim() || null;

  return {
    configured: Boolean(externalAccountId && hasToken && row.is_active),
    channel,
    externalAccountId,
    hasAccessToken: hasToken,
    maskedAccessToken: maskMetaAccessToken(row.access_token),
    isActive: row.is_active,
    updatedAt: row.updated_at,
  };
}

function isMissingRelationOrColumnError(error: {
  code?: string;
  message?: string;
}): boolean {
  const msg = error.message ?? "";
  return (
    error.code === "42P01" ||
    error.code === "42703" ||
    error.code === "PGRST204" ||
    error.code === "PGRST205" ||
    /does not exist/i.test(msg) ||
    /schema cache/i.test(msg)
  );
}

function isRowActive(raw: Record<string, unknown>): boolean {
  if (typeof raw.is_active === "boolean") {
    return raw.is_active;
  }
  if (typeof raw.active === "boolean") {
    return raw.active;
  }
  if (typeof raw.enabled === "boolean") {
    return raw.enabled;
  }
  if (typeof raw.status === "string" && raw.status.trim()) {
    const normalized = raw.status.trim().toLowerCase();
    return (
      normalized === "active" ||
      normalized === "connected" ||
      normalized === "enabled"
    );
  }
  return true;
}

function normalizeStoreChannelRow(
  raw: Record<string, unknown>,
  expectedChannel?: MetaDirectChannelType
): StoreChannelRow | null {
  const storeId =
    typeof raw.store_id === "string" ? raw.store_id.trim() : "";
  const channelRaw =
    typeof raw.channel === "string" ? raw.channel.trim().toLowerCase() : "";
  const channel: MetaDirectChannelType | null =
    channelRaw === "whatsapp" || channelRaw === "instagram"
      ? channelRaw
      : expectedChannel ?? null;

  if (!storeId || !channel) {
    return null;
  }

  const externalAccountId =
    typeof raw.external_account_id === "string"
      ? raw.external_account_id.trim()
      : "";
  const accessToken =
    typeof raw.access_token === "string" ? raw.access_token.trim() : "";
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : null;
  const updatedAt =
    typeof raw.updated_at === "string" && raw.updated_at.trim()
      ? raw.updated_at.trim()
      : typeof raw.created_at === "string" && raw.created_at.trim()
        ? raw.created_at.trim()
        : null;

  return {
    id,
    store_id: storeId,
    channel,
    external_account_id: externalAccountId,
    access_token: accessToken,
    is_active: isRowActive(raw),
    updated_at: updatedAt,
  };
}

export function getStoreChannelsAdminOrFallbackClient(
  fallback?: SupabaseClient
): SupabaseClient | null {
  if (isSupabaseAdminConfigured()) {
    return createAdminClient();
  }
  return fallback ?? null;
}

/**
 * Looks up an active `public.store_channels` row by `(channel, external_account_id)`.
 * Used during inbound Meta webhook routing to map `phone_number_id` or `entry.id` to `store_id`.
 */
export async function findActiveStoreChannelByExternalAccount(params: {
  supabase?: SupabaseClient;
  channel: MetaDirectChannelType;
  externalAccountId: string | null | undefined;
}): Promise<StoreChannelRow | null> {
  const trimmedAccountId = params.externalAccountId?.trim() ?? "";
  if (!trimmedAccountId) {
    return null;
  }

  const client = getStoreChannelsAdminOrFallbackClient(params.supabase);
  if (!client) {
    return null;
  }

  const { data, error } = await client
    .from("store_channels")
    .select("*")
    .eq("channel", params.channel)
    .eq("external_account_id", trimmedAccountId);

  if (error) {
    if (!isMissingRelationOrColumnError(error)) {
      console.warn(
        `[Store Channels] Inbound lookup failed for ${params.channel} (${trimmedAccountId}):`,
        error.message
      );
    }
    return null;
  }

  const rows = Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const normalized = normalizeStoreChannelRow(rows[i], params.channel);
    if (normalized && normalized.is_active) {
      return normalized;
    }
  }

  return null;
}

/**
 * Resolves the target `store_id` for an inbound Meta webhook event:
 * 1. Active record in `public.store_channels` matching `(channel, external_account_id)`
 * 2. Fallback to the default store in `public.stores`
 */
export async function resolveInboundStoreForMetaAccount(params: {
  supabase: SupabaseClient;
  channel: MetaDirectChannelType;
  externalAccountId: string | null | undefined;
}): Promise<{
  store: BasicStoreRow;
  matchedFromStoreChannels: boolean;
  storeChannel: StoreChannelRow | null;
} | null> {
  const { supabase, channel, externalAccountId } = params;

  const matchedChannel = await findActiveStoreChannelByExternalAccount({
    supabase,
    channel,
    externalAccountId,
  });

  if (matchedChannel?.store_id) {
    const { data: matchedStore, error: storeErr } = await supabase
      .from("stores")
      .select("id, name, language")
      .eq("id", matchedChannel.store_id)
      .maybeSingle();

    if (!storeErr && matchedStore) {
      return {
        store: matchedStore as BasicStoreRow,
        matchedFromStoreChannels: true,
        storeChannel: matchedChannel,
      };
    }
  }

  // Fallback to default store when external_account_id is not registered in store_channels
  const fallbackStore = await resolveDefaultFallbackStore({
    supabase,
    channel,
  });

  if (!fallbackStore) {
    return null;
  }

  return {
    store: fallbackStore,
    matchedFromStoreChannels: false,
    storeChannel: null,
  };
}

/**
 * Resolves the default store when no `store_channels` mapping exists:
 * 1. Explicit env var override (`WHATSAPP_STORE_ID` / `INSTAGRAM_STORE_ID`)
 * 2. Store with an active Shopify integration
 * 3. First store in `public.stores` ordered by `created_at ASC`
 */
export async function resolveDefaultFallbackStore(params: {
  supabase: SupabaseClient;
  channel: MetaDirectChannelType;
}): Promise<BasicStoreRow | null> {
  const { supabase, channel } = params;
  const envStoreId =
    channel === "instagram"
      ? process.env.INSTAGRAM_STORE_ID?.trim() ||
        process.env.WHATSAPP_STORE_ID?.trim() ||
        ""
      : process.env.WHATSAPP_STORE_ID?.trim() || "";

  const [storesRes, shopifyRes] = await Promise.all([
    supabase
      .from("stores")
      .select("id, name, language")
      .order("created_at", { ascending: true }),
    supabase
      .from("shopify_integrations")
      .select("store_id")
      .eq("status", "connected")
      .limit(5),
  ]);

  if (storesRes.error) {
    console.error(
      "[Store Channels] Failed to load fallback stores:",
      storesRes.error.message
    );
    return null;
  }

  const stores = (storesRes.data ?? []) as BasicStoreRow[];
  if (stores.length === 0) {
    return null;
  }

  const storesById = new Map(stores.map((s) => [s.id, s]));

  if (envStoreId && storesById.has(envStoreId)) {
    return storesById.get(envStoreId)!;
  }

  if (!shopifyRes.error && (shopifyRes.data?.length ?? 0) > 0) {
    for (const row of shopifyRes.data ?? []) {
      const candidate = storesById.get(
        (row as { store_id: string }).store_id
      );
      if (candidate) {
        return candidate;
      }
    }
  }

  return stores[0];
}

/**
 * Looks up the active `public.store_channels` row for a given `(store_id, channel)`.
 * Used for dynamic outbound message delivery and masked dashboard status.
 */
export async function findActiveStoreChannelForStore(params: {
  supabase?: SupabaseClient;
  storeId: string | null | undefined;
  channel: MetaDirectChannelType;
}): Promise<StoreChannelRow | null> {
  const trimmedStoreId = params.storeId?.trim() ?? "";
  if (!trimmedStoreId) {
    return null;
  }

  const client = getStoreChannelsAdminOrFallbackClient(params.supabase);
  if (!client) {
    return null;
  }

  const { data, error } = await client
    .from("store_channels")
    .select("*")
    .eq("store_id", trimmedStoreId)
    .eq("channel", params.channel);

  if (error) {
    if (!isMissingRelationOrColumnError(error)) {
      console.warn(
        `[Store Channels] Outbound lookup failed for store ${trimmedStoreId} (${params.channel}):`,
        error.message
      );
    }
    return null;
  }

  const rows = Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const normalized = normalizeStoreChannelRow(rows[i], params.channel);
    if (normalized && normalized.is_active) {
      return normalized;
    }
  }

  return null;
}

export async function getStoreMetaChannelsSummary(params: {
  supabase?: SupabaseClient;
  storeId: string;
}): Promise<{
  whatsapp: StoreChannelPublicSummary;
  instagram: StoreChannelPublicSummary;
}> {
  const client = getStoreChannelsAdminOrFallbackClient(params.supabase);
  if (!client || !params.storeId) {
    return {
      whatsapp: createEmptyStoreChannelSummary("whatsapp"),
      instagram: createEmptyStoreChannelSummary("instagram"),
    };
  }

  const { data, error } = await client
    .from("store_channels")
    .select("*")
    .eq("store_id", params.storeId)
    .in("channel", ["whatsapp", "instagram"]);

  if (error || !Array.isArray(data)) {
    return {
      whatsapp: createEmptyStoreChannelSummary("whatsapp"),
      instagram: createEmptyStoreChannelSummary("instagram"),
    };
  }

  let waRow: StoreChannelRow | null = null;
  let igRow: StoreChannelRow | null = null;

  for (const raw of data as Record<string, unknown>[]) {
    const normalized = normalizeStoreChannelRow(raw);
    if (!normalized) continue;
    if (normalized.channel === "whatsapp" && (normalized.is_active || !waRow)) {
      waRow = normalized;
    } else if (
      normalized.channel === "instagram" &&
      (normalized.is_active || !igRow)
    ) {
      igRow = normalized;
    }
  }

  return {
    whatsapp: toStoreChannelPublicSummary(waRow, "whatsapp"),
    instagram: toStoreChannelPublicSummary(igRow, "instagram"),
  };
}

/**
 * Saves (inserts or updates) a store's `external_account_id` and `access_token`
 * in `public.store_channels` using the Supabase Admin Client.
 */
export async function saveStoreMetaChannelCredentials(params: {
  adminSupabase: SupabaseClient;
  storeId: string;
  channel: MetaDirectChannelType;
  externalAccountId: string;
  accessToken?: string;
}): Promise<
  | { ok: true; summary: StoreChannelPublicSummary }
  | { ok: false; status: number; error: string }
> {
  const { adminSupabase, storeId, channel } = params;
  const externalAccountId = params.externalAccountId.trim();
  const submittedToken = params.accessToken?.trim() ?? "";

  if (!externalAccountId) {
    return {
      ok: false,
      status: 400,
      error: "External Account ID is required.",
    };
  }

  const { data: existingRows, error: lookupErr } = await adminSupabase
    .from("store_channels")
    .select("*")
    .eq("store_id", storeId)
    .eq("channel", channel);

  if (lookupErr) {
    return {
      ok: false,
      status: 500,
      error: lookupErr.message,
    };
  }

  const existingRaw =
    Array.isArray(existingRows) && existingRows.length > 0
      ? (existingRows[existingRows.length - 1] as Record<string, unknown>)
      : null;
  const existingNormalized = existingRaw
    ? normalizeStoreChannelRow(existingRaw, channel)
    : null;

  const effectiveToken =
    submittedToken || existingNormalized?.access_token || "";

  if (!effectiveToken) {
    return {
      ok: false,
      status: 400,
      error: "Access Token is required.",
    };
  }

  // 1. Primary path: native Supabase `.upsert()` on `(store_id, channel)` via Admin Client
  const baseUpsertPayload = {
    store_id: storeId,
    channel,
    external_account_id: externalAccountId,
    access_token: effectiveToken,
  };

  let upsertAttempt = await adminSupabase
    .from("store_channels")
    .upsert(
      {
        ...baseUpsertPayload,
        is_active: true,
      },
      { onConflict: "store_id,channel" }
    )
    .select("*")
    .single();

  if (
    upsertAttempt.error &&
    (upsertAttempt.error.code === "42703" ||
      upsertAttempt.error.code === "PGRST204" ||
      /is_active/i.test(upsertAttempt.error.message ?? ""))
  ) {
    upsertAttempt = await adminSupabase
      .from("store_channels")
      .upsert(baseUpsertPayload, { onConflict: "store_id,channel" })
      .select("*")
      .single();
  }

  if (!upsertAttempt.error && upsertAttempt.data) {
    const normalized = normalizeStoreChannelRow(
      upsertAttempt.data as Record<string, unknown>,
      channel
    );
    return {
      ok: true,
      summary: toStoreChannelPublicSummary(normalized, channel),
    };
  }

  // 2. Resilient fallback if `store_channels` was created without UNIQUE(store_id, channel) (`42P10`)
  if (existingRaw) {
    const updatePayload: Record<string, unknown> = {
      external_account_id: externalAccountId,
      access_token: effectiveToken,
    };

    if ("is_active" in existingRaw) {
      updatePayload.is_active = true;
    }
    if ("active" in existingRaw) {
      updatePayload.active = true;
    }
    if ("enabled" in existingRaw) {
      updatePayload.enabled = true;
    }
    if ("status" in existingRaw && typeof existingRaw.status === "string") {
      updatePayload.status = "active";
    }
    if ("updated_at" in existingRaw) {
      updatePayload.updated_at = new Date().toISOString();
    }

    let query = adminSupabase.from("store_channels").update(updatePayload);
    if (typeof existingRaw.id === "string" && existingRaw.id.trim()) {
      query = query.eq("id", existingRaw.id.trim());
    } else {
      query = query.eq("store_id", storeId).eq("channel", channel);
    }

    const { data: updatedRows, error: updateErr } = await query.select("*");
    if (updateErr) {
      return { ok: false, status: 500, error: updateErr.message };
    }

    const savedRaw =
      Array.isArray(updatedRows) && updatedRows.length > 0
        ? (updatedRows[0] as Record<string, unknown>)
        : {
            ...existingRaw,
            ...updatePayload,
          };
    const normalized = normalizeStoreChannelRow(savedRaw, channel);

    return {
      ok: true,
      summary: toStoreChannelPublicSummary(normalized, channel),
    };
  }

  // Insert new row (attempt with `is_active: true`, fallback without `is_active` if column is absent)
  const baseInsert = {
    store_id: storeId,
    channel,
    external_account_id: externalAccountId,
    access_token: effectiveToken,
  };

  let insertResult = await adminSupabase
    .from("store_channels")
    .insert({
      ...baseInsert,
      is_active: true,
    })
    .select("*")
    .single();

  if (
    insertResult.error &&
    (insertResult.error.code === "42703" ||
      insertResult.error.code === "PGRST204" ||
      /is_active/i.test(insertResult.error.message ?? ""))
  ) {
    insertResult = await adminSupabase
      .from("store_channels")
      .insert(baseInsert)
      .select("*")
      .single();
  }

  if (insertResult.error || !insertResult.data) {
    return {
      ok: false,
      status: 500,
      error:
        insertResult.error?.message ??
        "Failed to save store channel credentials.",
    };
  }

  const normalized = normalizeStoreChannelRow(
    insertResult.data as Record<string, unknown>,
    channel
  );

  return {
    ok: true,
    summary: toStoreChannelPublicSummary(normalized, channel),
  };
}
