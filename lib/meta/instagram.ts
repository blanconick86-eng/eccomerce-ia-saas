import type { SupabaseClient } from "@supabase/supabase-js";
import { runStoreAssistant } from "@/lib/ai/assistant-service";
import { isGroqConfigured } from "@/lib/ai/groq";
import {
  DEFAULT_INSTAGRAM_CHANNEL_NAME,
  DEFAULT_META_GRAPH_VERSION,
  INSTAGRAM_WEBHOOK_URL,
  encodeInstagramThreadMeta,
  normalizeInstagramId,
  parseInstagramThreadMeta,
  type InstagramThreadMeta,
  type MetaInstagramStatusSummary,
} from "@/lib/meta/shared";
import {
  findActiveStoreChannelByExternalAccount,
  findActiveStoreChannelForStore,
  resolveDefaultFallbackStore,
  type BasicStoreRow,
} from "@/lib/meta/store-channels";
import type { MetaWebhookPayload } from "@/lib/meta/whatsapp";
import {
  createAdminClient,
  isSupabaseAdminConfigured,
} from "@/lib/supabase/admin";
import type { Conversation } from "@/types/database";

export {
  DEFAULT_INSTAGRAM_CHANNEL_NAME,
  INSTAGRAM_WEBHOOK_URL,
  encodeInstagramThreadMeta,
  normalizeInstagramId,
  parseInstagramThreadMeta,
  type InstagramThreadMeta,
  type MetaInstagramStatusSummary,
};

type StoreRow = {
  id: string;
  name: string;
  language: string;
};

type InstagramChannelRow = {
  id: string;
  store_id: string;
  name: string;
  type: string;
  credentials: Record<string, unknown> | null;
};

export type MetaInstagramMessagingEvent = {
  sender?: {
    id?: string | null;
  } | null;
  recipient?: {
    id?: string | null;
  } | null;
  timestamp?: number | string | null;
  message?: {
    mid?: string | null;
    text?: string | null;
    is_echo?: boolean | null;
    is_deleted?: boolean | null;
    is_unsupported?: boolean | null;
  } | null;
};

export type ProcessedInstagramMessageSummary = {
  messageId: string | null;
  senderId: string;
  status: "draft_created" | "duplicate" | "ignored" | "error";
  conversationId?: string;
  reason?: string;
};

const MAX_INSTAGRAM_TEXT_LENGTH = 1000;
const GRAPH_FETCH_TIMEOUT_MS = 12_000;

// In-process guards against duplicate parallel webhook deliveries on the same warm instance
const inFlightMessageIds = new Set<string>();
const recentProcessedMessageIds = new Set<string>();
let externalMessageIdColumnSupported: boolean | null = null;

function rememberProcessedMessageId(messageId: string) {
  if (!messageId) return;
  if (recentProcessedMessageIds.size >= 500) {
    const oldest = recentProcessedMessageIds.values().next().value;
    if (oldest) {
      recentProcessedMessageIds.delete(oldest);
    }
  }
  recentProcessedMessageIds.add(messageId);
}

export function getMetaInstagramConfig() {
  const accessToken = process.env.INSTAGRAM_ACCESS_TOKEN?.trim() ?? "";
  const verifyToken = process.env.META_VERIFY_TOKEN?.trim() ?? "";
  const appSecret = process.env.META_APP_SECRET?.trim() ?? "";
  const graphVersion =
    process.env.META_GRAPH_VERSION?.trim() || DEFAULT_META_GRAPH_VERSION;

  const isInstagramLoginToken = accessToken.startsWith("IGA");
  const apiHost = isInstagramLoginToken
    ? "https://graph.instagram.com"
    : "https://graph.facebook.com";

  return {
    accessToken,
    verifyToken,
    appSecret,
    graphVersion,
    isInstagramLoginToken,
    apiHost,
    isConfigured: Boolean(accessToken),
  };
}

export function getMetaInstagramStatusSummary(): MetaInstagramStatusSummary {
  const cfg = getMetaInstagramConfig();

  return {
    configured: cfg.isConfigured,
    hasAccessToken: Boolean(cfg.accessToken),
    hasVerifyToken: Boolean(cfg.verifyToken),
    hasAppSecret: Boolean(cfg.appSecret),
    tokenMode: cfg.accessToken
      ? cfg.isInstagramLoginToken
        ? "instagram_login"
        : "facebook_login"
      : null,
    apiHost: cfg.apiHost,
    graphVersion: cfg.graphVersion,
    webhookUrl: INSTAGRAM_WEBHOOK_URL,
  };
}

function isMissingExternalMessageIdColumnError(error: {
  code?: string;
  message?: string;
}): boolean {
  const msg = error.message ?? "";
  return (
    error.code === "42703" ||
    error.code === "PGRST204" ||
    /external_message_id/i.test(msg) ||
    /schema cache/i.test(msg)
  );
}

async function isMessageIdStoredInMessagesTable(
  supabase: SupabaseClient,
  mid: string
): Promise<boolean> {
  if (!mid || externalMessageIdColumnSupported === false) {
    return false;
  }

  const { data, error } = await supabase
    .from("messages")
    .select("id")
    .eq("external_message_id", mid)
    .limit(1)
    .maybeSingle();

  if (error) {
    if (isMissingExternalMessageIdColumnError(error)) {
      externalMessageIdColumnSupported = false;
      return false;
    }
    console.warn(
      "[Instagram Helper] Deduplication query on messages.external_message_id failed:",
      error.message
    );
    return false;
  }

  externalMessageIdColumnSupported = true;
  return Boolean(data?.id);
}

export async function attachInstagramExternalMessageIdIfSupported(
  supabase: SupabaseClient,
  messageRowId: string,
  externalMessageId: string | null | undefined
): Promise<void> {
  const trimmedExtId = externalMessageId?.trim();
  if (
    !messageRowId ||
    !trimmedExtId ||
    externalMessageIdColumnSupported === false
  ) {
    return;
  }

  const { error } = await supabase
    .from("messages")
    .update({ external_message_id: trimmedExtId })
    .eq("id", messageRowId);

  if (error) {
    if (isMissingExternalMessageIdColumnError(error)) {
      externalMessageIdColumnSupported = false;
      return;
    }
    console.warn(
      "[Instagram Helper] Could not attach external_message_id to message:",
      error.message
    );
    return;
  }

  externalMessageIdColumnSupported = true;
}

async function resolveStoreAndInstagramChannel(params: {
  supabase: SupabaseClient;
  entryId: string | null;
  recipientId: string | null;
  preResolvedStore?: StoreRow | null;
}): Promise<{ store: StoreRow; channel: InstagramChannelRow | null } | null> {
  const { supabase, entryId, recipientId, preResolvedStore } = params;

  let targetStore: StoreRow | null = preResolvedStore ?? null;

  // 1. Multi-store lookup in `public.store_channels` (`channel = 'instagram'`, `external_account_id = entry.id`)
  if (!targetStore) {
    const candidateAccountIds = Array.from(
      new Set([entryId, recipientId].filter((v): v is string => Boolean(v)))
    );

    for (const candidateAccountId of candidateAccountIds) {
      const matchedStoreChannel = await findActiveStoreChannelByExternalAccount(
        {
          supabase,
          channel: "instagram",
          externalAccountId: candidateAccountId,
        }
      );

      if (matchedStoreChannel?.store_id) {
        const { data: storeRow } = await supabase
          .from("stores")
          .select("id, name, language")
          .eq("id", matchedStoreChannel.store_id)
          .maybeSingle();

        if (storeRow) {
          targetStore = storeRow as StoreRow;
          break;
        }
      }
    }
  }

  const { data: igChannelsData } = await supabase
    .from("channels")
    .select("id, store_id, name, type, credentials")
    .eq("type", "instagram")
    .order("created_at", { ascending: false });

  const igChannels = (igChannelsData ?? []) as InstagramChannelRow[];
  const effectiveAccountId = entryId || recipientId;

  // 2. Match legacy `channels` row explicitly configured for this Instagram account ID
  if (!targetStore && effectiveAccountId) {
    const channelByAccount = igChannels.find((ch) => {
      const credAccountId =
        ch.credentials && typeof ch.credentials.ig_account_id === "string"
          ? ch.credentials.ig_account_id.trim()
          : "";
      return credAccountId === effectiveAccountId;
    });

    if (channelByAccount) {
      const { data: matchedStore } = await supabase
        .from("stores")
        .select("id, name, language")
        .eq("id", channelByAccount.store_id)
        .maybeSingle();

      if (matchedStore) {
        return {
          store: matchedStore as StoreRow,
          channel: channelByAccount,
        };
      }
    }
  }

  // 3. Fallback to default store when not found in `store_channels`
  if (!targetStore) {
    targetStore = await resolveDefaultFallbackStore({
      supabase,
      channel: "instagram",
    });
  }

  if (!targetStore) {
    console.warn("[Instagram Helper] No stores exist in Supabase yet.");
    return null;
  }

  const existingStoreIgChannel = igChannels.find(
    (ch) => ch.store_id === targetStore!.id
  );
  if (existingStoreIgChannel) {
    return { store: targetStore, channel: existingStoreIgChannel };
  }

  // Auto-create the `instagram` channel row for this store's unified inbox
  const { data: createdChannel, error: createChannelErr } = await supabase
    .from("channels")
    .insert({
      store_id: targetStore.id,
      name: DEFAULT_INSTAGRAM_CHANNEL_NAME,
      type: "instagram",
      credentials: {
        provider: "meta_instagram_api",
        ...(effectiveAccountId ? { ig_account_id: effectiveAccountId } : {}),
      },
    })
    .select("id, store_id, name, type, credentials")
    .single();

  if (createChannelErr || !createdChannel) {
    console.warn(
      "[Instagram Helper] Could not auto-create instagram channel row (check channels_type_check constraint in Supabase); continuing without channel_id:",
      createChannelErr?.message
    );
    return { store: targetStore, channel: null };
  }

  return {
    store: targetStore,
    channel: createdChannel as InstagramChannelRow,
  };
}

async function findOrCreateInstagramConversation(params: {
  supabase: SupabaseClient;
  store: StoreRow;
  channelId: string | null;
  senderId: string;
  recipientId: string | null;
  mid: string | null;
}): Promise<
  | { duplicate: true; conversation: Conversation }
  | { duplicate: false; conversation: Conversation; externalThreadId: string }
  | { error: string }
> {
  const { supabase, store, channelId, senderId, recipientId, mid } = params;

  const { data: candidates, error: searchErr } = await supabase
    .from("conversations")
    .select(
      "id, store_id, channel_id, external_thread_id, status, language, created_at"
    )
    .eq("store_id", store.id)
    .order("created_at", { ascending: false })
    .limit(100);

  if (searchErr) {
    return { error: searchErr.message };
  }

  let matchedConv: Conversation | null = null;
  let existingMeta: InstagramThreadMeta | null = null;

  for (const row of (candidates ?? []) as Conversation[]) {
    const meta = parseInstagramThreadMeta(row.external_thread_id);
    if (!meta) continue;
    if (meta.sender_id === senderId) {
      matchedConv = row;
      existingMeta = meta;
      break;
    }
  }

  if (
    mid &&
    existingMeta &&
    (existingMeta.last_message_id === mid ||
      existingMeta.processed_message_ids.includes(mid))
  ) {
    return { duplicate: true, conversation: matchedConv! };
  }

  const nextProcessedIds = [
    ...(existingMeta?.processed_message_ids ?? []),
    ...(mid ? [mid] : []),
  ];

  const externalThreadId = encodeInstagramThreadMeta({
    senderId,
    recipientId: recipientId || existingMeta?.recipient_id || null,
    username: existingMeta?.username || null,
    lastMessageId: mid || existingMeta?.last_message_id || null,
    processedMessageIds: nextProcessedIds,
  });

  if (matchedConv) {
    const { data: updated, error: updateErr } = await supabase
      .from("conversations")
      .update({
        external_thread_id: externalThreadId,
        ...(channelId && !matchedConv.channel_id
          ? { channel_id: channelId }
          : {}),
      })
      .eq("id", matchedConv.id)
      .eq("store_id", store.id)
      .select(
        "id, store_id, channel_id, external_thread_id, status, language, created_at"
      )
      .single();

    if (updateErr || !updated) {
      return {
        error: updateErr?.message ?? "Failed to update Instagram conversation",
      };
    }

    return {
      duplicate: false,
      conversation: updated as Conversation,
      externalThreadId,
    };
  }

  const { data: created, error: createErr } = await supabase
    .from("conversations")
    .insert({
      store_id: store.id,
      status: "open",
      language: store.language === "en" ? "en" : "es",
      ...(channelId ? { channel_id: channelId } : {}),
      external_thread_id: externalThreadId,
    })
    .select(
      "id, store_id, channel_id, external_thread_id, status, language, created_at"
    )
    .single();

  if (createErr || !created) {
    return {
      error: createErr?.message ?? "Failed to create Instagram conversation",
    };
  }

  return {
    duplicate: false,
    conversation: created as Conversation,
    externalThreadId,
  };
}

async function postInstagramGraphMessage(params: {
  url: string;
  accessToken: string;
  recipientId: string;
  textToSend: string;
}): Promise<
  | { ok: true; externalMessageId: string | null }
  | { ok: false; status: number; error: string }
> {
  const response = await fetch(params.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      recipient: { id: params.recipientId },
      message: { text: params.textToSend },
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(GRAPH_FETCH_TIMEOUT_MS),
  });

  const rawText = await response.text().catch(() => "");
  if (!response.ok) {
    let errorDetail = rawText.trim() || `HTTP ${response.status}`;

    try {
      const parsedErr = JSON.parse(rawText) as {
        error?: { message?: string };
      };
      if (parsedErr.error?.message) {
        errorDetail = parsedErr.error.message;
      }
    } catch {
      // Keep rawText
    }

    return {
      ok: false,
      status: response.status,
      error: `Instagram API (${response.status}): ${errorDetail}`,
    };
  }

  let externalMessageId: string | null = null;
  try {
    const data = JSON.parse(rawText) as {
      message_id?: string;
      messages?: Array<{ id?: string }>;
    };
    const candidateId = data.message_id ?? data.messages?.[0]?.id;
    if (typeof candidateId === "string" && candidateId.trim()) {
      externalMessageId = candidateId.trim();
    }
  } catch {
    externalMessageId = null;
  }

  return { ok: true, externalMessageId };
}

/**
 * Sends an outbound Instagram DM text reply.
 * Resolves dynamic per-store credentials from `public.store_channels` when `storeId`
 * is provided, falling back to `process.env.INSTAGRAM_ACCESS_TOKEN`.
 * Uses:
 * - `https://graph.instagram.com/{version}/me/messages` when token starts with `IGA`
 * - `https://graph.facebook.com/{version}/me/messages` otherwise
 */
export async function sendInstagramTextMessage(params: {
  recipientId: string;
  replyText: string;
  storeId?: string | null;
  externalAccountId?: string | null;
  accessToken?: string | null;
}): Promise<
  | { ok: true; externalMessageId: string | null; recipientUsed: string }
  | { ok: false; error: string }
> {
  let storeChannelToken = "";
  let storeChannelAccountId = "";

  if (params.storeId && (!params.accessToken || !params.externalAccountId)) {
    const storeChannel = await findActiveStoreChannelForStore({
      storeId: params.storeId,
      channel: "instagram",
    });
    if (storeChannel) {
      storeChannelToken = storeChannel.access_token;
      storeChannelAccountId = storeChannel.external_account_id;
    }
  }

  const accessToken =
    params.accessToken?.trim() ||
    storeChannelToken ||
    process.env.INSTAGRAM_ACCESS_TOKEN?.trim() ||
    "";

  if (!accessToken) {
    return {
      ok: false,
      error:
        "Instagram Access Token is not configured in store_channels or INSTAGRAM_ACCESS_TOKEN.",
    };
  }

  const effectiveAccountId =
    params.externalAccountId?.trim() || storeChannelAccountId || "";

  const recipientId = normalizeInstagramId(params.recipientId);
  if (!recipientId) {
    return {
      ok: false,
      error: "Missing valid Instagram recipient IGSID.",
    };
  }

  const trimmedReply = params.replyText.trim();
  if (!trimmedReply) {
    return {
      ok: false,
      error: "Instagram reply text is empty.",
    };
  }

  const graphVersion =
    process.env.META_GRAPH_VERSION?.trim() || DEFAULT_META_GRAPH_VERSION;
  const isInstagramLoginToken = accessToken.startsWith("IGA");
  const baseHost = isInstagramLoginToken
    ? "https://graph.instagram.com"
    : "https://graph.facebook.com";
  const primaryUrl = `${baseHost}/${graphVersion}/me/messages`;

  const textToSend =
    trimmedReply.length > MAX_INSTAGRAM_TEXT_LENGTH
      ? `${trimmedReply.slice(0, MAX_INSTAGRAM_TEXT_LENGTH - 1)}…`
      : trimmedReply;

  try {
    const primaryAttempt = await postInstagramGraphMessage({
      url: primaryUrl,
      accessToken,
      recipientId,
      textToSend,
    });

    if (primaryAttempt.ok) {
      if (primaryAttempt.externalMessageId) {
        rememberProcessedMessageId(primaryAttempt.externalMessageId);
      }
      return {
        ok: true,
        externalMessageId: primaryAttempt.externalMessageId,
        recipientUsed: recipientId,
      };
    }

    // Optional fallback for System User tokens on graph.facebook.com using explicit account ID
    if (
      !isInstagramLoginToken &&
      effectiveAccountId &&
      primaryAttempt.status === 400
    ) {
      const accountUrl = `${baseHost}/${graphVersion}/${encodeURIComponent(effectiveAccountId)}/messages`;
      const fallbackAttempt = await postInstagramGraphMessage({
        url: accountUrl,
        accessToken,
        recipientId,
        textToSend,
      });

      if (fallbackAttempt.ok) {
        if (fallbackAttempt.externalMessageId) {
          rememberProcessedMessageId(fallbackAttempt.externalMessageId);
        }
        return {
          ok: true,
          externalMessageId: fallbackAttempt.externalMessageId,
          recipientUsed: recipientId,
        };
      }
    }

    console.error("[Instagram Helper] Outbound message failed:", {
      recipientId,
      url: primaryUrl,
      error: primaryAttempt.error,
    });

    return { ok: false, error: primaryAttempt.error };
  } catch (err) {
    const message =
      err instanceof Error
        ? err.message
        : "Unexpected network error calling Instagram Messaging API.";
    console.error("[Instagram Helper] Graph API fetch exception:", err);
    return { ok: false, error: message };
  }
}

function extractEntryMessagingEvents(
  entry: NonNullable<MetaWebhookPayload["entry"]>[number]
): MetaInstagramMessagingEvent[] {
  if (Array.isArray(entry.messaging) && entry.messaging.length > 0) {
    return entry.messaging as MetaInstagramMessagingEvent[];
  }

  // Fallback for Meta App Dashboard "Test" button payloads delivered via `entry[].changes[]`
  if (Array.isArray(entry.changes) && entry.changes.length > 0) {
    const fromChanges: MetaInstagramMessagingEvent[] = [];
    for (const change of entry.changes) {
      if (
        change?.field === "messages" &&
        change.value &&
        typeof change.value === "object" &&
        "message" in change.value
      ) {
        fromChanges.push(change.value as unknown as MetaInstagramMessagingEvent);
      }
    }
    return fromChanges;
  }

  return [];
}

/**
 * Processes an incoming `instagram` webhook payload from Meta:
 * extracts `entry[].messaging[]`, ignores echoes (`message.is_echo === true`) and
 * non-text events (`!message.text`), deduplicates `message.mid`, persists the
 * conversation with channel `instagram` in Supabase, and generates an AI draft reply
 * grounded in StoreOne's catalog, policies, and live Shopify orders.
 */
export async function processInstagramWebhook(
  payload: MetaWebhookPayload,
  options?: {
    routedStoresByEntryId?: Map<string, BasicStoreRow>;
  }
): Promise<ProcessedInstagramMessageSummary[]> {
  if (!isSupabaseAdminConfigured()) {
    console.error(
      "[Instagram Webhook] SUPABASE_SERVICE_ROLE_KEY is not configured on the server."
    );
    return [];
  }

  const entries = Array.isArray(payload.entry) ? payload.entry : [];
  if (entries.length === 0) {
    return [];
  }

  const supabase = createAdminClient();
  const summaries: ProcessedInstagramMessageSummary[] = [];

  for (const entry of entries) {
    const entryId = normalizeInstagramId(entry.id) || null;
    const preResolvedStore =
      options?.routedStoresByEntryId?.get(entryId ?? "") ?? null;
    const messagingEvents = extractEntryMessagingEvents(entry);
    if (messagingEvents.length === 0) {
      continue;
    }

    for (const event of messagingEvents) {
      if (!event || typeof event !== "object") {
        continue;
      }

      const msg = event.message;
      if (!msg || typeof msg !== "object") {
        continue;
      }

      const senderId = normalizeInstagramId(event.sender?.id);
      const mid = typeof msg.mid === "string" ? msg.mid.trim() : "";

      // Prevent infinite loops: ignore echo events and deleted messages
      if (msg.is_echo === true || msg.is_deleted === true) {
        summaries.push({
          messageId: mid || null,
          senderId,
          status: "ignored",
          reason: msg.is_echo ? "Ignored echo message" : "Ignored deleted message",
        });
        continue;
      }

      // Ignore events without `message.text` (reactions, attachments-only, etc.)
      const rawText = typeof msg.text === "string" ? msg.text.trim() : "";
      if (!rawText) {
        summaries.push({
          messageId: mid || null,
          senderId,
          status: "ignored",
          reason: "Missing or empty message.text",
        });
        continue;
      }

      if (!senderId) {
        summaries.push({
          messageId: mid || null,
          senderId: "",
          status: "ignored",
          reason: "Missing sender.id (IGSID)",
        });
        continue;
      }

      const recipientId =
        normalizeInstagramId(event.recipient?.id) || entryId;

      if (recipientId && senderId === recipientId) {
        summaries.push({
          messageId: mid || null,
          senderId,
          status: "ignored",
          reason: "Ignored self-sent Instagram business account message",
        });
        continue;
      }

      const content = rawText.slice(0, 8000);

      // Deduplication Step 1: In-flight & warm-memory check
      if (
        mid &&
        (inFlightMessageIds.has(mid) || recentProcessedMessageIds.has(mid))
      ) {
        summaries.push({
          messageId: mid,
          senderId,
          status: "duplicate",
          reason: "Duplicate mid skipped (memory)",
        });
        continue;
      }

      if (mid) {
        inFlightMessageIds.add(mid);
      }

      try {
        // Deduplication Step 2: Check `messages.external_message_id` in Supabase
        if (mid && (await isMessageIdStoredInMessagesTable(supabase, mid))) {
          rememberProcessedMessageId(mid);
          summaries.push({
            messageId: mid,
            senderId,
            status: "duplicate",
            reason: "Duplicate mid already stored in messages",
          });
          continue;
        }

        const resolved = await resolveStoreAndInstagramChannel({
          supabase,
          entryId,
          recipientId,
          preResolvedStore,
        });

        if (!resolved) {
          summaries.push({
            messageId: mid || null,
            senderId,
            status: "error",
            reason: "No store available to attach incoming Instagram DM",
          });
          continue;
        }

        const { store, channel } = resolved;

        // Deduplication Step 3 + Unified Inbox conversation lookup/creation
        const convOutcome = await findOrCreateInstagramConversation({
          supabase,
          store,
          channelId: channel?.id ?? null,
          senderId,
          recipientId,
          mid: mid || null,
        });

        if ("error" in convOutcome) {
          console.error(
            "[Instagram Webhook] Conversation lookup/create failed:",
            convOutcome.error
          );
          summaries.push({
            messageId: mid || null,
            senderId,
            status: "error",
            reason: convOutcome.error,
          });
          continue;
        }

        if (convOutcome.duplicate) {
          if (mid) rememberProcessedMessageId(mid);
          summaries.push({
            messageId: mid || null,
            senderId,
            conversationId: convOutcome.conversation.id,
            status: "duplicate",
            reason: "Duplicate mid already recorded in conversation thread",
          });
          continue;
        }

        const { conversation, externalThreadId } = convOutcome;

        // Fallback persistence if GROQ_API_KEY is missing
        if (!isGroqConfigured()) {
          console.error(
            "[Instagram Webhook] GROQ_API_KEY is not configured; saving customer DM without AI draft."
          );
          const { data: savedIncoming } = await supabase
            .from("messages")
            .insert({
              conversation_id: conversation.id,
              role: "customer",
              content,
              status: "received",
            })
            .select("id")
            .maybeSingle();

          if (savedIncoming?.id && mid) {
            await attachInstagramExternalMessageIdIfSupported(
              supabase,
              savedIncoming.id,
              mid
            );
          }
          if (mid) rememberProcessedMessageId(mid);

          summaries.push({
            messageId: mid || null,
            senderId,
            conversationId: conversation.id,
            status: "draft_created",
            reason: "GROQ_API_KEY not configured",
          });
          continue;
        }

        // Invoke StoreOne's unified AI assistant (catalog + policies + Shopify live orders)
        const assistantResult = await runStoreAssistant({
          supabase,
          store,
          message: content,
          conversationId: conversation.id,
          channelId: channel?.id ?? null,
          externalThreadId,
          usageEventType: "instagram_reply",
          includeUnapprovedHistory: false,
        });

        if (!assistantResult.ok) {
          console.error("[Instagram Webhook] Store assistant failed:", {
            storeId: store.id,
            conversationId: conversation.id,
            error: assistantResult.error,
          });

          const { data: savedIncoming } = await supabase
            .from("messages")
            .insert({
              conversation_id: conversation.id,
              role: "customer",
              content,
              status: "received",
            })
            .select("id")
            .maybeSingle();

          if (savedIncoming?.id && mid) {
            await attachInstagramExternalMessageIdIfSupported(
              supabase,
              savedIncoming.id,
              mid
            );
          }
          if (mid) rememberProcessedMessageId(mid);

          summaries.push({
            messageId: mid || null,
            senderId,
            conversationId: conversation.id,
            status: "error",
            reason: assistantResult.error,
          });
          continue;
        }

        const { customerMessage, assistantMessage } = assistantResult.data;

        if (mid) {
          await attachInstagramExternalMessageIdIfSupported(
            supabase,
            customerMessage.id,
            mid
          );
          rememberProcessedMessageId(mid);
        }

        // Ensure the generated reply stays queued as `pending_approval` draft
        // until the store owner approves it in `/dashboard/conversations`.
        if (assistantMessage.status !== "pending_approval") {
          await supabase
            .from("messages")
            .update({ status: "pending_approval" })
            .eq("id", assistantMessage.id);
        }

        await supabase
          .from("conversations")
          .update({ status: "pending_approval" })
          .eq("id", conversation.id)
          .eq("store_id", store.id);

        summaries.push({
          messageId: mid || null,
          senderId,
          conversationId: conversation.id,
          status: "draft_created",
        });
      } finally {
        if (mid) {
          inFlightMessageIds.delete(mid);
        }
      }
    }
  }

  return summaries;
}
