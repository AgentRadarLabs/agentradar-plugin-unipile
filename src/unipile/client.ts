/**
 * Minimal typed Unipile v2 client (built-in fetch, no dependencies).
 * Docs: https://developer.unipile.com/v2.0/reference
 *
 * Talks to the fixed base URL https://api.unipile.com/v2/ (port 443). The only config is the
 * UNIPILE_API_KEY env var; the key is only ever sent in the X-API-KEY header and is redacted from errors.
 * v2 routes are account-scoped: /v2/{account_id}/chats, /v2/{account_id}/chats/{chat_id}/messages, ...
 */

/** The one host this client calls — declare it as the plugin's outbound host. */
export const UNIPILE_HOST = "api.unipile.com";
export const UNIPILE_BASE_URL = `https://${UNIPILE_HOST}/v2/`;
/** Host of the hosted sign-in page that POST /auth/link returns. Never called by the plugin, but AgentRadar only opens a
 * Connect link whose host is in the manifest egress, so it is declared there too. */
export const UNIPILE_AUTH_HOST = "auth.unipile.com";

export interface UnipileConfig {
  apiKey: string;
  /** Override of the base URL. For tests only; production always uses https://api.unipile.com/v2/. */
  baseUrl?: string;
  /** Per-request timeout in ms (default 15000). */
  timeoutMs?: number;
  /** Injectable fetch, for tests. */
  fetch?: typeof fetch;
  /** Injectable sleep used between retries, for tests (default: setTimeout). */
  sleep?: (ms: number) => Promise<void>;
  /** Max automatic retries of a GET answered with 429 or 503 (default 3; 0 disables). POST/DELETE are never retried. */
  maxRetries?: number;
}

/** Total time a single request may spend waiting between retries; a longer wait is not attempted. */
const MAX_TOTAL_RETRY_WAIT_MS = 30_000;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_JITTER_MS = 250;
const RETRYABLE_STATUSES = new Set([429, 503]);

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait in ms from a Retry-After header (seconds or HTTP date), or undefined when absent/unparseable. */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/** True for the errors a poll treats as "rate limited / temporarily unavailable" (429, 503). */
export function isRateLimitError(err: unknown): err is UnipileError {
  return err instanceof UnipileError && err.status !== undefined && RETRYABLE_STATUSES.has(err.status);
}

export type UnipileProvider =
  | "linkedin" | "instagram" | "facebook" | "whatsapp" | "telegram"
  | "google" | "outlook" | "imap" | "mock" | (string & {});

export type UnipileAccountStatus =
  "running" | "errored" | "disconnected" | "degraded" | "partial" | (string & {});

/** v2 list envelope. Pagination is offset/limit (accounts) or cursor/offset (chats, messages, provider-dependent). */
export interface UnipileList<T> {
  object?: string;
  data: T[];
  has_more?: boolean;
  next_cursor?: string | null;
}

export interface UnipileAccount {
  object: "Account";
  id: string;
  provider: UnipileProvider;
  status: UnipileAccountStatus;
  name?: string;
  created_at: string;
  is_locked: boolean;
}

/** The user object Unipile nests in a message (`sender`) and a 1:1 chat (`user`); only the fields read here. */
export interface UnipileChatUser {
  id?: string;
  display_name?: string;
  public_identifier?: string;
}

export interface UnipileChat {
  object: "Chat";
  id: string;
  name: string;
  provider: UnipileProvider;
  type: "1to1" | "group" | "channel";
  is_group: boolean;
  is_1to1: boolean;
  is_channel: boolean;
  is_pinned: boolean;
  is_readonly: boolean;
  is_archived: boolean;
  /** -1 means manually marked unread. */
  unread_count: number;
  user_id?: string;
  /** The other participant of a 1:1 chat. */
  user?: UnipileChatUser;
  last_message_timestamp?: string;
}

export interface UnipileAttachment {
  id: string;
  type: string;
  mimetype?: string;
  url?: string;
  file_size?: number;
  media_type?: string;
  is_inline?: boolean;
  is_unavailable?: boolean;
  author?: unknown;
}

export interface UnipileMessage {
  object: "Message";
  id: string;
  chat_id: string;
  sender_id: string;
  /** Who sent it; documented on the Message object, not always present. */
  sender?: UnipileChatUser;
  provider: UnipileProvider;
  /** Undefined when the message only has attachments. */
  text?: string;
  timestamp: string;
  is_sender: boolean;
  is_deleted: boolean;
  is_seen: boolean;
  is_delivered: boolean;
  attachments?: UnipileAttachment[];
  /** True for non-message events such as reactions (see event_type). */
  is_event?: boolean;
  event_type?: string;
  is_hidden?: boolean;
  is_edited?: boolean;
}

/** One inbox of an account (Instagram: INBOX "Primary inbox", PENDING "Message requests", PARTNERSHIP "Partnership messages"). */
export interface UnipileInbox {
  object?: string;
  id: string;
  description?: string;
  disabled?: boolean;
}

/** Answer of POST /chats/send: a new chat was started with its first message. */
export interface UnipileChatStarted {
  object: "ChatStarted";
  chat_id: string;
  message_id: string;
}

export interface UnipileMessageSent {
  object: "MessageSent";
  /** A string, several strings (attachments sent separately by some providers) or null. */
  message_id: string | string[] | null;
}

/** Answer of POST /auth/link: the hosted sign-in page to send the user to. */
export interface UnipileHostedAuthLink {
  object: "HostedAuthLink";
  link: string;
}

/**
 * Body of POST /auth/link. With `accountId` the link re-authenticates that existing account (reconnect);
 * otherwise it links a new account of one of `providers`. `state` comes back in the redirect and in the
 * account.add / account.reconnect webhook event.
 */
export interface CreateAuthLinkInput {
  providers?: string[];
  accountId?: string;
  state?: string;
  /** Where the user lands after signing in (required by Unipile). */
  redirectUri: string;
  /** When the link stops working. */
  expiresOn: Date;
}

export interface ListOptions {
  limit?: number;
  offset?: number;
  cursor?: string;
}

export interface ListAccountsOptions extends Omit<ListOptions, "cursor"> {
  provider?: UnipileProvider;
  status?: UnipileAccountStatus;
}

export interface ListChatsOptions extends ListOptions {
  type?: UnipileChat["type"];
  isUnread?: boolean;
  isArchived?: boolean;
}

export class UnipileError extends Error {
  constructor(
    message: string,
    readonly status: number | undefined,
    readonly body?: unknown,
    /** True when no answer came within the request's time limit. */
    readonly timedOut: boolean = false,
  ) {
    super(message);
    this.name = "UnipileError";
  }
}

/** Config from process.env. Throws if UNIPILE_API_KEY is missing. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): UnipileConfig {
  const apiKey = env.UNIPILE_API_KEY;
  if (!apiKey) throw new UnipileError("UNIPILE_API_KEY is not set", undefined);
  return { apiKey };
}

/** Every host the client calls. The manifest egress also needs UNIPILE_AUTH_HOST (the Connect link host). */
export function outboundHosts(): string[] {
  return [UNIPILE_HOST];
}

function redact(text: string, apiKey: string): string {
  return apiKey ? text.split(apiKey).join("[REDACTED]") : text;
}

export class UnipileClient {
  private readonly base: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxRetries: number;

  constructor(config: UnipileConfig) {
    if (!config.apiKey) throw new UnipileError("apiKey is required", undefined);
    this.apiKey = config.apiKey;
    this.base = (config.baseUrl ?? UNIPILE_BASE_URL).replace(/\/+$/, "");
    this.timeoutMs = config.timeoutMs ?? 15_000;
    this.fetchImpl = config.fetch ?? fetch;
    this.sleep = config.sleep ?? defaultSleep;
    this.maxRetries = Math.max(0, config.maxRetries ?? 3);
  }

  get host(): string {
    return new URL(this.base).host;
  }

  /** GET /v2/accounts (offset/limit paging, `has_more` in the response). */
  listAccounts(opts: ListAccountsOptions = {}): Promise<UnipileList<UnipileAccount>> {
    return this.request("GET", "/accounts", { query: { ...opts } });
  }

  /** GET /v2/{account_id}/chats (uncached, like the other lists a poll reads). */
  listChats(accountId: string, opts: ListChatsOptions = {}): Promise<UnipileList<UnipileChat>> {
    const { isUnread, isArchived, ...rest } = opts;
    return this.request("GET", `/${encodeURIComponent(accountId)}/chats`, {
      query: { is_unread: isUnread, is_archived: isArchived, ...rest },
      fresh: true,
    });
  }

  /** GET /v2/{account_id}/chats/{chat_id} (Unipile's cached copy is fine here). */
  getChat(accountId: string, chatId: string): Promise<UnipileChat> {
    return this.request("GET", `/${encodeURIComponent(accountId)}/chats/${encodeURIComponent(chatId)}`);
  }

  /** GET /v2/{account_id}/inboxes */
  listInboxes(accountId: string): Promise<UnipileList<UnipileInbox>> {
    return this.request("GET", `/${encodeURIComponent(accountId)}/inboxes`, { fresh: true });
  }

  /** GET /v2/{account_id}/inboxes/{inbox_id}/chats (same Chat shape and cursor paging as listChats). */
  listInboxChats(accountId: string, inboxId: string, opts: ListOptions = {}): Promise<UnipileList<UnipileChat>> {
    return this.request(
      "GET",
      `/${encodeURIComponent(accountId)}/inboxes/${encodeURIComponent(inboxId)}/chats`,
      { query: { ...opts }, fresh: true },
    );
  }

  /** GET /v2/{account_id}/chats/{chat_id}/messages */
  listMessages(
    accountId: string,
    chatId: string,
    opts: ListOptions = {},
  ): Promise<UnipileList<UnipileMessage>> {
    return this.request(
      "GET",
      `/${encodeURIComponent(accountId)}/chats/${encodeURIComponent(chatId)}/messages`,
      { query: { ...opts }, fresh: true },
    );
  }

  /** POST /v2/{account_id}/chats/{chat_id}/messages/send (JSON body). */
  sendMessage(accountId: string, chatId: string, text: string): Promise<UnipileMessageSent> {
    return this.request(
      "POST",
      `/${encodeURIComponent(accountId)}/chats/${encodeURIComponent(chatId)}/messages/send`,
      { body: { text } },
    );
  }

  /** POST /v2/{account_id}/chats/send: start a chat with a user (JSON body {text, users_ids}). */
  startChat(accountId: string, userId: string, text: string): Promise<UnipileChatStarted> {
    return this.request("POST", `/${encodeURIComponent(accountId)}/chats/send`, {
      body: { text, users_ids: userId },
    });
  }

  /**
   * POST /v2/auth/link: a hosted sign-in link. Not account-scoped. Pass `accountId` to reconnect an existing
   * account, else `providers` (lowercase, for example ["instagram"]; Unipile refuses "INSTAGRAM"). Returns the link; the key never appears in it.
   */
  async createAuthLink(input: CreateAuthLinkInput): Promise<UnipileHostedAuthLink> {
    const body: Record<string, unknown> = {
      expires_on: input.expiresOn.toISOString(),
      redirect_uri: input.redirectUri,
    };
    if (input.accountId !== undefined) body["account_id"] = input.accountId;
    else body["providers"] = input.providers ?? [];
    if (input.state !== undefined) body["state"] = input.state;
    const res = await this.request<UnipileHostedAuthLink>("POST", "/auth/link", { body });
    if (!res || typeof res.link !== "string" || res.link === "") {
      throw new UnipileError("POST /auth/link -> no link in the answer", undefined);
    }
    return res;
  }

  /** DELETE /v2/{account_id}/chats/{chat_id}/messages/{message_id} (204, no body). */
  async deleteMessage(accountId: string, chatId: string, messageId: string): Promise<void> {
    await this.request(
      "DELETE",
      `/${encodeURIComponent(accountId)}/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}`,
    );
  }

  private async request<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    opts: { query?: Record<string, string | number | boolean | undefined>; body?: unknown; fresh?: boolean } = {},
  ): Promise<T> {
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = { "X-API-KEY": this.apiKey, Accept: "application/json" };
    // Unipile caches GETs for up to an hour, and live a new message request did not show in a cached chat list:
    // the lists a poll depends on ask for a fresh copy.
    if (opts.fresh) headers["Cache-Control"] = "no-cache";
    const init: RequestInit = { method, headers };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    // Only GETs retry: a POST send (or a DELETE) that got 429/503 might still have gone out, and retrying could double-send.
    const maxRetries = method === "GET" ? this.maxRetries : 0;
    let waited = 0;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      const signal = AbortSignal.timeout(this.timeoutMs);
      try {
        res = await this.fetchImpl(url, { ...init, signal });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const timedOut = signal.aborted || (err instanceof Error && err.name === "TimeoutError");
        throw new UnipileError(redact(`${method} ${path} failed: ${msg}`, this.apiKey), undefined, undefined, timedOut);
      }
      const raw = await res.text();
      if (!res.ok && RETRYABLE_STATUSES.has(res.status) && attempt < maxRetries) {
        const delay =
          parseRetryAfter(res.headers.get("retry-after")) ??
          BACKOFF_BASE_MS * 2 ** attempt + Math.random() * BACKOFF_JITTER_MS;
        if (waited + delay <= MAX_TOTAL_RETRY_WAIT_MS) {
          waited += delay;
          await this.sleep(delay);
          continue;
        }
      }
      return this.parse<T>(method, path, res, raw);
    }
  }

  private parse<T>(method: string, path: string, res: Response, raw: string): T {
    let parsed: unknown;
    try {
      parsed = raw ? JSON.parse(raw) : undefined;
    } catch {
      parsed = undefined;
    }
    if (!res.ok) {
      const detail =
        parsed && typeof parsed === "object" && "title" in parsed
          ? String((parsed as { title: unknown }).title)
          : res.statusText;
      throw new UnipileError(
        redact(`${method} ${path} -> ${res.status} ${detail}`, this.apiKey),
        res.status,
        parsed,
      );
    }
    return parsed as T;
  }
}
