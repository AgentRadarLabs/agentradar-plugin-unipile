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

export interface UnipileConfig {
  apiKey: string;
  /** Override of the base URL. For tests only; production always uses https://api.unipile.com/v2/. */
  baseUrl?: string;
  /** Per-request timeout in ms (default 15000). */
  timeoutMs?: number;
  /** Injectable fetch, for tests. */
  fetch?: typeof fetch;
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
  last_message_timestamp?: string;
}

export interface UnipileMessage {
  object: "Message";
  id: string;
  chat_id: string;
  sender_id: string;
  provider: UnipileProvider;
  /** Undefined when the message only has attachments. */
  text?: string;
  timestamp: string;
  is_sender: boolean;
  is_deleted: boolean;
  is_seen: boolean;
  is_delivered: boolean;
}

export interface UnipileMessageSent {
  object: "MessageSent";
  /** A string, several strings (attachments sent separately by some providers) or null. */
  message_id: string | string[] | null;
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

/** Every host the client calls — declare these as outbound hosts in the plugin manifest. */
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

  constructor(config: UnipileConfig) {
    if (!config.apiKey) throw new UnipileError("apiKey is required", undefined);
    this.apiKey = config.apiKey;
    this.base = (config.baseUrl ?? UNIPILE_BASE_URL).replace(/\/+$/, "");
    this.timeoutMs = config.timeoutMs ?? 15_000;
    this.fetchImpl = config.fetch ?? fetch;
  }

  get host(): string {
    return new URL(this.base).host;
  }

  /** GET /v2/accounts (offset/limit paging, `has_more` in the response). */
  listAccounts(opts: ListAccountsOptions = {}): Promise<UnipileList<UnipileAccount>> {
    return this.request("GET", "/accounts", { query: { ...opts } });
  }

  /** GET /v2/{account_id}/chats */
  listChats(accountId: string, opts: ListChatsOptions = {}): Promise<UnipileList<UnipileChat>> {
    const { isUnread, isArchived, ...rest } = opts;
    return this.request("GET", `/${encodeURIComponent(accountId)}/chats`, {
      query: { is_unread: isUnread, is_archived: isArchived, ...rest },
    });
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
      { query: { ...opts } },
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

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    opts: { query?: Record<string, string | number | boolean | undefined>; body?: unknown } = {},
  ): Promise<T> {
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    let res: Response;
    try {
      const headers: Record<string, string> = { "X-API-KEY": this.apiKey, Accept: "application/json" };
      const init: RequestInit = { method, headers, signal: AbortSignal.timeout(this.timeoutMs) };
      if (opts.body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(opts.body);
      }
      res = await this.fetchImpl(url, init);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new UnipileError(redact(`${method} ${path} failed: ${msg}`, this.apiKey), undefined);
    }
    const raw = await res.text();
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
