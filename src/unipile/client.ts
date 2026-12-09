/**
 * Minimal typed Unipile client (built-in fetch, no dependencies).
 * Docs: https://developer.unipile.com/reference
 *
 * Config comes from env: UNIPILE_API_KEY and UNIPILE_DSN (e.g. https://api1.unipile.com:13111).
 * The API key is only ever sent in the X-API-KEY header and is redacted from errors.
 */

export interface UnipileConfig {
  apiKey: string;
  /** Per-workspace DSN, e.g. "https://api1.unipile.com:13111" (a trailing /api/v1 is accepted). */
  dsn: string;
  /** Per-request timeout in ms (default 15000). */
  timeoutMs?: number;
  /** Injectable fetch, for tests. */
  fetch?: typeof fetch;
}

export type UnipileAccountType =
  | "WHATSAPP" | "LINKEDIN" | "SLACK" | "TWITTER" | "MESSENGER" | "INSTAGRAM" | "TELEGRAM"
  | "MOBILE" | "MAIL" | "GOOGLE_OAUTH" | "ICLOUD" | "OUTLOOK" | "GOOGLE_CALENDAR" | (string & {});

export interface UnipileList<T> {
  object: string;
  items: T[];
  cursor: string | null;
}

export interface UnipileAccount {
  object: "Account";
  id: string;
  type: UnipileAccountType;
  name: string;
  created_at: string;
  sources?: { id: string; status: string }[];
}

export interface UnipileChat {
  object: "Chat";
  id: string;
  account_id: string;
  account_type: UnipileAccountType;
  provider_id: string;
  name: string | null;
  type: 0 | 1 | 2;
  timestamp: string | null;
  unread_count: number;
  archived: 0 | 1;
  attendee_provider_id?: string;
}

export interface UnipileMessage {
  object: "Message";
  id: string;
  chat_id: string;
  account_id: string;
  provider_id?: string;
  sender_id?: string;
  text: string | null;
  timestamp: string;
  is_sender: 0 | 1;
  deleted?: 0 | 1;
}

export interface UnipileMessageSent {
  object: "MessageSent";
  message_id: string | null;
}

export interface ListOptions {
  limit?: number;
  cursor?: string;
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

/** Normalises a DSN to its origin ("https://host:port"). Throws on invalid input. */
export function normalizeDsn(dsn: string): URL {
  const withScheme = /^https?:\/\//i.test(dsn) ? dsn : `https://${dsn}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new UnipileError("UNIPILE_DSN is not a valid URL", undefined);
  }
  return new URL(url.origin);
}

/** Config from process.env. Throws if UNIPILE_API_KEY or UNIPILE_DSN is missing. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): UnipileConfig {
  const apiKey = env.UNIPILE_API_KEY;
  const dsn = env.UNIPILE_DSN;
  if (!apiKey) throw new UnipileError("UNIPILE_API_KEY is not set", undefined);
  if (!dsn) throw new UnipileError("UNIPILE_DSN is not set", undefined);
  return { apiKey, dsn };
}

/** Every host (host:port) the client calls — declare these as outbound hosts in the plugin manifest. */
export function outboundHosts(config: Pick<UnipileConfig, "dsn">): string[] {
  return [normalizeDsn(config.dsn).host];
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
    this.base = `${normalizeDsn(config.dsn).origin}/api/v1`;
    this.timeoutMs = config.timeoutMs ?? 15_000;
    this.fetchImpl = config.fetch ?? fetch;
  }

  get host(): string {
    return new URL(this.base).host;
  }

  listAccounts(opts: ListOptions = {}): Promise<UnipileList<UnipileAccount>> {
    return this.request("GET", "/accounts", { query: { ...opts } });
  }

  listChats(
    accountId: string,
    opts: ListOptions & { accountType?: UnipileAccountType; unread?: boolean } = {},
  ): Promise<UnipileList<UnipileChat>> {
    const { accountType, ...rest } = opts;
    return this.request("GET", "/chats", {
      query: { account_id: accountId, account_type: accountType, ...rest },
    });
  }

  listMessages(chatId: string, opts: ListOptions = {}): Promise<UnipileList<UnipileMessage>> {
    return this.request("GET", `/chats/${encodeURIComponent(chatId)}/messages`, {
      query: { ...opts },
    });
  }

  /** Sends a text message (the API takes multipart/form-data). */
  sendMessage(chatId: string, text: string, accountId?: string): Promise<UnipileMessageSent> {
    const form = new FormData();
    form.set("text", text);
    if (accountId) form.set("account_id", accountId);
    return this.request("POST", `/chats/${encodeURIComponent(chatId)}/messages`, { body: form });
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    opts: { query?: Record<string, string | number | boolean | undefined>; body?: FormData } = {},
  ): Promise<T> {
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    let res: Response;
    try {
      const init: RequestInit = {
        method,
        headers: { "X-API-KEY": this.apiKey, Accept: "application/json" },
        signal: AbortSignal.timeout(this.timeoutMs),
      };
      if (opts.body) init.body = opts.body;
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
