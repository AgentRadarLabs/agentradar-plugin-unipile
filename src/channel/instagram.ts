/**
 * Instagram channel layer on top of the Unipile client: maps Unipile messages to the plugin's inbound
 * shape, polls for new messages and sends outbound ones. No dependency on the AgentRadar plugin SDK.
 */
import { UnipileError, isRateLimitError } from "../unipile/client.js";
import type {
  ListOptions,
  UnipileAccount,
  UnipileChat,
  UnipileClient,
  UnipileInbox,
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
import { userName } from "./name.js";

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
  const senderName = userName(message.sender);
  if (senderName !== undefined) inbound.senderName = senderName;
  return inbound;
}

interface Paged<T> {
  items: T[];
  /** True when more pages existed but a bound (maxPages / maxItems) or a rate limit stopped the walk. */
  truncated: boolean;
  /** True when that stop was a rate limit. */
  rateLimited?: boolean;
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
      if (tolerateRateLimit && isRateLimitError(err)) return { items, truncated: true, rateLimited: true };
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

/** The inbox id whose chats are message requests (a first DM from someone new). */
const PRIMARY_INBOX_ID = "INBOX";
const REQUESTS_INBOX_ID = "PENDING";

interface InboxTarget {
  /** Undefined = the account's default chat list (fallback when inboxes can't be listed). */
  id: string | undefined;
}

/** The inboxes to read: every non-disabled one, or the default chat list when inboxes can't be listed. */
async function readableInboxes(client: UnipileClient, accountId: string): Promise<InboxTarget[]> {
  let listed: UnipileList<UnipileInbox>;
  try {
    listed = await client.listInboxes(accountId);
  } catch (err) {
    if (err instanceof UnipileError && (err.status === 404 || err.status === 501)) return [{ id: undefined }];
    throw err;
  }
  const all = Array.isArray(listed?.data) ? listed.data : [];
  if (all.length === 0) return [{ id: undefined }];
  return all.filter((i) => i.disabled !== true).map((i) => ({ id: i.id }));
}

/**
 * Fetch messages newer than state.since across recent chats of every non-disabled inbox (primary, message
 * requests, partnership; the inboxes are listed once per poll, and the default chat list is used when the
 * account has no inbox listing). Chats and messages are listed newest first (cursor paging), so the walk
 * stops early once it reaches data older than `since`. maxChats applies per inbox; a chat found in several
 * inboxes is read once. Request and partnership inboxes are read up to their maxChats newest chats on every
 * poll; chats past that are not read, and that alone does not mark the poll truncated. Messages come back oldest first, deduped by externalId; events (reactions), hidden
 * and deleted messages are skipped. Messages of the PENDING inbox carry isRequest: true.
 *
 * First poll (state.since undefined): reads nothing and returns since = now, unless opts.backfillSince
 * gives the time to read history from.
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
  initial: PollState = {},
  opts: PollOptions = {},
): Promise<PollResult> {
  let state = initial;
  if (state.since === undefined) {
    if (opts.backfillSince === undefined) {
      const now = (opts.now ?? (() => new Date()))();
      return { messages: [], nextState: { since: now.toISOString(), seenAtSince: [] }, truncated: false };
    }
    const backfillMs = toMs(opts.backfillSince);
    if (backfillMs === undefined) throw new TypeError("backfillSince is not a valid ISO timestamp");
    state = { since: new Date(backfillMs).toISOString(), seenAtSince: [] };
  }
  const maxChats = Math.max(1, opts.maxChats ?? DEFAULT_MAX_CHATS);
  const maxPages = Math.max(1, opts.maxPages ?? DEFAULT_MAX_PAGES);
  const pageSize = Math.max(1, opts.pageSize ?? DEFAULT_PAGE_SIZE);
  const sinceMs = toMs(state.since);
  const seenAtSince = new Set(sinceMs !== undefined ? (state.seenAtSince ?? []) : []);
  const oldState = (): PollState => ({ ...state, ...(state.seenAtSince && { seenAtSince: [...state.seenAtSince] }) });

  let inboxes: InboxTarget[];
  try {
    inboxes = await readableInboxes(client, accountId);
  } catch (err) {
    if (isRateLimitError(err)) return { messages: [], nextState: oldState(), truncated: true };
    throw err;
  }

  let truncated = false;
  // chat id -> is it a message request (a chat listed in several inboxes counts as a request only if all say so)
  // trustsTimestamp: false for chats outside the primary inbox. Live, a message request's last_message_timestamp
  // stayed stale after a new message arrived, so those chats are always opened (one page, read-only).
  const chats = new Map<string, { chat: UnipileChat; isRequest: boolean; trustsTimestamp: boolean }>();
  for (const inbox of inboxes) {
    const isRequest = inbox.id === REQUESTS_INBOX_ID;
    const trustsTimestamp = inbox.id === undefined || inbox.id === PRIMARY_INBOX_ID;
    // Early stop is strict (<): messages at exactly `since` may still have unseen same-millisecond siblings.
    const found = await collect(
      (o) => (inbox.id === undefined ? client.listChats(accountId, o) : client.listInboxChats(accountId, inbox.id, o)),
      {
        pageSize: Math.min(pageSize, maxChats),
        maxPages,
        maxItems: maxChats,
        tolerateRateLimit: true,
        stop: (page) =>
          trustsTimestamp && sinceMs !== undefined && page.some((c) => (toMs(c.last_message_timestamp) ?? Infinity) < sinceMs),
      },
    );
    // Request and partnership chats can't be told apart by timestamp, so their list is read up to maxChats every
    // poll; more chats than that (live: the main account had more than 15 requests) is the normal case, not a cut
    // poll, or the state would never advance. Only a rate limit counts there.
    if (found.rateLimited || (found.truncated && trustsTimestamp)) truncated = true;
    for (const chat of found.items) {
      const known = chats.get(chat.id);
      if (!known) chats.set(chat.id, { chat, isRequest, trustsTimestamp });
      else {
        if (!isRequest) known.isRequest = false;
        if (!trustsTimestamp) known.trustsTimestamp = false;
      }
    }
  }

  const byId = new Map<string, InboundMessage>();
  for (const { chat, isRequest, trustsTimestamp } of chats.values()) {
    const lastMs = toMs(chat.last_message_timestamp);
    if (trustsTimestamp && sinceMs !== undefined && lastMs !== undefined && lastMs < sinceMs) continue;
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
      if (isRequest) inbound.isRequest = true;
      byId.set(inbound.externalId, inbound);
    }
  }

  const messages = [...byId.values()].sort(
    (a, b) => (toMs(a.sentAt) ?? 0) - (toMs(b.sentAt) ?? 0) || a.externalId.localeCompare(b.externalId),
  );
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

const STATUS_NAMES: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  408: "Request Timeout",
  413: "Payload Too Large",
  422: "Unprocessable Content",
  429: "Too Many Requests",
  500: "Internal Server Error",
  501: "Not Implemented",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

/** Why a send failed, in plain words for an agent: no ids, no request path, nothing Unipile wrote itself. */
function sendFailureText(err: unknown): string {
  const maybeSent = "; the message may have been sent";
  const status = err instanceof UnipileError ? err.status : undefined;
  if (status === undefined) {
    const late = err instanceof UnipileError && err.timedOut;
    return `${late ? "Unipile did not answer in time" : "The connection to Unipile failed"}${maybeSent}`;
  }
  const answered = `Unipile answered ${status}${STATUS_NAMES[status] ? ` ${STATUS_NAMES[status]}` : ""}`;
  // A 2xx lands here only when its answer could not be read.
  return status < 300 || status === 408 || status >= 500 ? `${answered}${maybeSent}` : answered;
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
    return { id: msg.id, ok: false, error: sendFailureText(err) };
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
