/**
 * Instagram channel layer on top of the Unipile client: maps Unipile messages to the plugin's inbound
 * shape, polls for new messages and sends outbound ones. No dependency on the AgentRadar plugin SDK.
 */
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

/** Map a Unipile message to an inbound message. Null for deleted messages. */
export function toInbound(accountId: string, message: UnipileMessage): InboundMessage | null {
  if (message.is_deleted) return null;
  // Not in the typed client model; read defensively in case the API returns an attachments array.
  const attachments = (message as { attachments?: unknown }).attachments;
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
  /** True when more pages existed but maxPages stopped the walk. */
  truncated: boolean;
}

/** Walk a list endpoint with cursor or offset paging, at most maxPages pages, tolerant of missing fields. */
async function collect<T>(
  fetchPage: (opts: ListOptions) => Promise<UnipileList<T>>,
  pageSize: number,
  maxPages: number,
  maxItems = Infinity,
): Promise<Paged<T>> {
  const items: T[] = [];
  let cursor: string | undefined;
  let offset = 0;
  for (let page = 0; page < maxPages; page++) {
    const opts: ListOptions = { limit: pageSize };
    if (cursor) opts.cursor = cursor;
    else if (offset > 0) opts.offset = offset;
    const res = await fetchPage(opts);
    const data = Array.isArray(res?.data) ? res.data : [];
    items.push(...data);
    const next = typeof res?.next_cursor === "string" && res.next_cursor ? res.next_cursor : undefined;
    const more = next !== undefined || (res?.has_more === true && data.length > 0);
    if (items.length >= maxItems) return { items: items.slice(0, maxItems), truncated: more || items.length > maxItems };
    if (!more) return { items, truncated: false };
    cursor = next;
    offset = items.length;
  }
  return { items, truncated: true };
}

/**
 * Fetch messages newer than state.since across recent chats. Messages come back oldest first and deduped by
 * externalId. nextState.since is the newest sentAt returned (or the old value when nothing new arrived).
 * `truncated` is set when maxChats / maxPages cut the poll short.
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

  const chats = await collect(
    (o) => client.listChats(accountId, o),
    Math.min(pageSize, maxChats),
    maxPages,
    maxChats,
  );
  let truncated = chats.truncated;

  const byId = new Map<string, InboundMessage>();
  for (const chat of chats.items) {
    const lastMs = toMs(chat.last_message_timestamp);
    if (sinceMs !== undefined && lastMs !== undefined && lastMs <= sinceMs) continue;
    const msgs = await collect((o) => client.listMessages(accountId, chat.id, o), pageSize, maxPages);
    if (msgs.truncated) truncated = true;
    for (const m of msgs.items) {
      const inbound = toInbound(accountId, m);
      if (!inbound || byId.has(inbound.externalId)) continue;
      const ms = toMs(inbound.sentAt);
      if (sinceMs !== undefined && ms !== undefined && ms <= sinceMs) continue;
      byId.set(inbound.externalId, inbound);
    }
  }

  const messages = [...byId.values()].sort(
    (a, b) => (toMs(a.sentAt) ?? 0) - (toMs(b.sentAt) ?? 0) || a.externalId.localeCompare(b.externalId),
  );
  const newest = messages.length ? messages[messages.length - 1]!.sentAt : undefined;
  const nextState: PollState = {};
  const since = newest ?? state.since;
  if (since !== undefined) nextState.since = since;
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
    50,
    DEFAULT_MAX_PAGES,
  );
  const instagram = items.filter((a) => a.provider === "instagram");
  return instagram.find((a) => a.status === "running") ?? instagram[0];
}
