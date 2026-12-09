/**
 * Instagram channel layer on top of the Unipile client: maps Unipile messages to the plugin's inbound
 * shape, polls for new messages and sends outbound ones. No dependency on the AgentRadar plugin SDK.
 */
import { isRateLimitError } from "../unipile/client.js";
import type {
  ListOptions,
  UnipileAccount,
  UnipileClient,
  UnipileList,
  UnipileMessage,
} from "../unipile/client.js";
import type {
  InboundMessage,
  OutboundMessage,
  PollOptions,
  PollResult,
  PollState,
  SendResult,
} from "./types.js";

const DEFAULT_MAX_CHATS = 20;
const DEFAULT_MAX_PAGES = 3;
const DEFAULT_PAGE_SIZE = 50;

function toIso(timestamp: string): string {
  const ms = Date.parse(timestamp);
  return Number.isNaN(ms) ? timestamp : new Date(ms).toISOString();
}

/** Epoch ms of a timestamp, or undefined when it is missing or unparseable. */
function toMs(timestamp: string | undefined): number | undefined {
  if (!timestamp) return undefined;
  const ms = Date.parse(timestamp);
  return Number.isNaN(ms) ? undefined : ms;
}

/** Map a Unipile message to an inbound message. Null for deleted, hidden and event messages (reactions etc.). */
export function toInbound(accountId: string, message: UnipileMessage): InboundMessage | null {
  if (message.is_deleted || message.is_event === true || message.is_hidden === true) return null;
  const attachments = message.attachments;
  const inbound: InboundMessage = {
    externalId: message.id,
    threadId: message.chat_id,
    accountId,
    senderId: message.sender_id,
    isFromMe: message.is_sender === true,
    attachmentsCount: Array.isArray(attachments) ? attachments.length : 0,
    sentAt: toIso(message.timestamp),
  };
  if (message.text !== undefined && message.text !== null) inbound.text = message.text;
  return inbound;
}

interface Paged<T> {
  items: T[];
  /** True when more pages existed but a bound (maxPages / maxItems) or a rate limit stopped the walk. */
  truncated: boolean;
}

interface CollectOptions<T> {
  pageSize: number;
  maxPages: number;
  maxItems?: number;
  /** Called with each fetched page; true ends the walk early (not truncated: nothing wanted is left). */
  stop?: (page: T[]) => boolean;
  /** Return what was fetched (truncated) instead of throwing when the API rate-limits (429/503) after retries. */
  tolerateRateLimit?: boolean;
}

/** Walk a list endpoint with cursor or offset paging, at most maxPages pages, tolerant of missing fields. */
async function collect<T>(
  fetchPage: (opts: ListOptions) => Promise<UnipileList<T>>,
  { pageSize, maxPages, maxItems = Infinity, stop, tolerateRateLimit = false }: CollectOptions<T>,
): Promise<Paged<T>> {
  const items: T[] = [];
  let cursor: string | undefined;
  let offset = 0;
  for (let page = 0; page < maxPages; page++) {
    const opts: ListOptions = { limit: pageSize };
    if (cursor) opts.cursor = cursor;
    else if (offset > 0) opts.offset = offset;
    let res: UnipileList<T>;
    try {
      res = await fetchPage(opts);
    } catch (err) {
      if (tolerateRateLimit && isRateLimitError(err)) return { items, truncated: true };
      throw err;
    }
    const data = Array.isArray(res?.data) ? res.data : [];
    items.push(...data);
    const next = typeof res?.next_cursor === "string" && res.next_cursor ? res.next_cursor : undefined;
    const more = next !== undefined || (res?.has_more === true && data.length > 0);
    const stopped = stop?.(data) === true;
    if (items.length >= maxItems) {
      return { items: items.slice(0, maxItems), truncated: items.length > maxItems || (more && !stopped) };
    }
    if (!more || stopped) return { items, truncated: false };
    cursor = next;
    offset = items.length;
  }
  return { items, truncated: true };
}

/**
 * Fetch messages newer than state.since across recent chats. Chats and messages are listed newest first
 * (cursor paging), so the walk stops early once it reaches data older than `since`. Messages come back
 * oldest first, deduped by externalId; events (reactions), hidden and deleted messages are skipped.
 *
 * State: nextState.since is the newest sentAt returned and nextState.seenAtSince the ids of the returned
 * messages at exactly that timestamp (a message at `since` is only skipped when its id is listed, so
 * same-millisecond messages are not lost). Nothing new = state unchanged.
 *
 * `truncated` is set when maxChats / maxPages cut the poll short or Unipile kept rate-limiting (429/503
 * after the client's retries) mid-poll. Then the poll cannot know what was missed, so nextState is the OLD
 * state, unchanged, and `messages` still holds everything fetched: the consumer must dedupe by externalId
 * (the next poll re-returns them). Other errors throw.
 */
export async function pollInbound(
  client: UnipileClient,
  accountId: string,
  state: PollState = {},
  opts: PollOptions = {},
): Promise<PollResult> {
  const maxChats = Math.max(1, opts.maxChats ?? DEFAULT_MAX_CHATS);
  const maxPages = Math.max(1, opts.maxPages ?? DEFAULT_MAX_PAGES);
  const pageSize = Math.max(1, opts.pageSize ?? DEFAULT_PAGE_SIZE);
  const sinceMs = toMs(state.since);
  const seenAtSince = new Set(sinceMs !== undefined ? (state.seenAtSince ?? []) : []);

  // Early stop is strict (<): messages at exactly `since` may still have unseen same-millisecond siblings.
  const chats = await collect((o) => client.listChats(accountId, o), {
    pageSize: Math.min(pageSize, maxChats),
    maxPages,
    maxItems: maxChats,
    tolerateRateLimit: true,
    stop: (page) => sinceMs !== undefined && page.some((c) => (toMs(c.last_message_timestamp) ?? Infinity) < sinceMs),
  });
  let truncated = chats.truncated;

  const byId = new Map<string, InboundMessage>();
  for (const chat of chats.items) {
    const lastMs = toMs(chat.last_message_timestamp);
    if (sinceMs !== undefined && lastMs !== undefined && lastMs < sinceMs) continue;
    const msgs = await collect((o) => client.listMessages(accountId, chat.id, o), {
      pageSize,
      maxPages,
      tolerateRateLimit: true,
      stop: (page) => sinceMs !== undefined && page.some((m) => (toMs(m.timestamp) ?? Infinity) < sinceMs),
    });
    if (msgs.truncated) truncated = true;
    for (const m of msgs.items) {
      const inbound = toInbound(accountId, m);
      if (!inbound || byId.has(inbound.externalId)) continue;
      const ms = toMs(inbound.sentAt);
      if (sinceMs !== undefined && ms !== undefined) {
        if (ms < sinceMs) continue;
        if (ms === sinceMs && seenAtSince.has(inbound.externalId)) continue;
      }
      byId.set(inbound.externalId, inbound);
    }
  }

  const messages = [...byId.values()].sort(
    (a, b) => (toMs(a.sentAt) ?? 0) - (toMs(b.sentAt) ?? 0) || a.externalId.localeCompare(b.externalId),
  );
  const oldState = (): PollState => ({ ...state, ...(state.seenAtSince && { seenAtSince: [...state.seenAtSince] }) });
  if (truncated) return { messages, nextState: oldState(), truncated };

  let newestMs: number | undefined;
  for (const m of messages) {
    const ms = toMs(m.sentAt);
    if (ms !== undefined && (newestMs === undefined || ms > newestMs)) newestMs = ms;
  }
  if (newestMs === undefined) return { messages, nextState: oldState(), truncated };
  const ids = messages.filter((m) => toMs(m.sentAt) === newestMs).map((m) => m.externalId);
  const merged = newestMs === sinceMs ? [...new Set([...seenAtSince, ...ids])] : ids;
  const nextState: PollState = { since: new Date(newestMs).toISOString(), seenAtSince: merged };
  return { messages, nextState, truncated };
}

/** Send one outbound message. Never throws: failures come back as { ok: false, error }. */
export async function sendOutbound(client: UnipileClient, msg: OutboundMessage): Promise<SendResult> {
  if (!msg.text) return { id: msg.id, ok: false, error: "empty text" };
  try {
    const sent = await client.sendMessage(msg.accountId, msg.threadId, msg.text);
    const raw = sent?.message_id;
    const providerMessageId = Array.isArray(raw) ? raw[0] : (raw ?? undefined);
    const result: SendResult = { id: msg.id, ok: true };
    if (providerMessageId) result.providerMessageId = providerMessageId;
    return result;
  } catch (err) {
    return { id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** The Instagram account to use: prefers status "running", else the first Instagram account, else undefined. */
export async function findInstagramAccount(client: UnipileClient): Promise<UnipileAccount | undefined> {
  const { items } = await collect(
    (o) => client.listAccounts({ provider: "instagram", ...(o.limit !== undefined && { limit: o.limit }), ...(o.offset !== undefined && { offset: o.offset }) }),
    { pageSize: 50, maxPages: DEFAULT_MAX_PAGES },
  );
  const instagram = items.filter((a) => a.provider === "instagram");
  return instagram.find((a) => a.status === "running") ?? instagram[0];
}
