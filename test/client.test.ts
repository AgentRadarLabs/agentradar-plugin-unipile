import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  UNIPILE_AUTH_HOST,
  UNIPILE_BASE_URL,
  UNIPILE_HOST,
  UnipileClient,
  UnipileError,
  configFromEnv,
  outboundHosts,
} from "../src/unipile/client.js";

const KEY = "secret-test-key-123";
const TEST_BASE = "https://unipile.test/v2/";

function mockFetch(status: number, body: unknown) {
  return vi.fn(async (_url: URL | string, _init?: RequestInit) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  );
}

function clientWith(f: ReturnType<typeof mockFetch>, baseUrl?: string): UnipileClient {
  const fetchImpl = f as unknown as typeof fetch;
  return new UnipileClient(baseUrl ? { apiKey: KEY, baseUrl, fetch: fetchImpl } : { apiKey: KEY, fetch: fetchImpl });
}

describe("config", () => {
  it("uses the fixed v2 base URL and a single outbound host", () => {
    expect(UNIPILE_BASE_URL).toBe("https://api.unipile.com/v2/");
    expect(outboundHosts()).toEqual(["api.unipile.com"]);
    // The manifest egress must also carry the Connect link host, or AgentRadar refuses the link.
    const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8")) as { egress: string[] };
    expect([...manifest.egress].sort()).toEqual([UNIPILE_HOST, UNIPILE_AUTH_HOST].sort());
    expect(clientWith(mockFetch(200, {})).host).toBe("api.unipile.com");
  });
  it("reads only the API key from env and complains when missing", () => {
    expect(configFromEnv({ UNIPILE_API_KEY: KEY, UNIPILE_DSN: "ignored" })).toEqual({ apiKey: KEY });
    expect(() => configFromEnv({})).toThrow(/UNIPILE_API_KEY/);
  });
});

describe("UnipileClient", () => {
  it("lists accounts on the fixed base URL with auth header", async () => {
    const f = mockFetch(200, { object: "Accounts", data: [], has_more: false });
    const r = await clientWith(f).listAccounts({ provider: "instagram", limit: 10, offset: 20 });
    expect(r.has_more).toBe(false);
    const [url, init] = f.mock.calls[0]!;
    expect(String(url)).toBe("https://api.unipile.com/v2/accounts?provider=instagram&limit=10&offset=20");
    expect((init!.headers as Record<string, string>)["X-API-KEY"]).toBe(KEY);
    expect(init!.method).toBe("GET");
    expect(init!.body).toBeUndefined();
  });

  it("honours the test-only baseUrl override", async () => {
    const f = mockFetch(200, { object: "Accounts", data: [], has_more: false });
    await clientWith(f, TEST_BASE).listAccounts();
    expect(String(f.mock.calls[0]![0])).toBe("https://unipile.test/v2/accounts");
  });

  it("lists chats under the account path", async () => {
    const f = mockFetch(200, { object: "Chats", data: [{ id: "c1" }], next_cursor: null });
    const r = await clientWith(f).listChats("acc_1", { limit: 5, isUnread: true, cursor: "cur" });
    expect(r.data).toHaveLength(1);
    expect(String(f.mock.calls[0]![0])).toBe(
      "https://api.unipile.com/v2/acc_1/chats?is_unread=true&limit=5&cursor=cur",
    );
  });

  it("lists messages of a chat (path-encoded ids)", async () => {
    const f = mockFetch(200, { object: "Messages", data: [], next_cursor: "next" });
    const r = await clientWith(f).listMessages("acc_1", "a/b", { limit: 3, cursor: "x" });
    expect(r.next_cursor).toBe("next");
    expect(String(f.mock.calls[0]![0])).toBe(
      "https://api.unipile.com/v2/acc_1/chats/a%2Fb/messages?limit=3&cursor=x",
    );
  });

  it("sends a message as a JSON body", async () => {
    const f = mockFetch(200, { object: "MessageSent", message_id: "m1" });
    const r = await clientWith(f).sendMessage("acc_1", "chat1", "hello");
    expect(r.message_id).toBe("m1");
    const [url, init] = f.mock.calls[0]!;
    expect(String(url)).toBe("https://api.unipile.com/v2/acc_1/chats/chat1/messages/send");
    expect(init!.method).toBe("POST");
    expect((init!.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init!.body as string)).toEqual({ text: "hello" });
  });

  it("asks for uncached copies of the lists a poll reads, and only those", async () => {
    const f = mockFetch(200, { data: [], next_cursor: null });
    const c = clientWith(f);
    await c.listChats("acc_1");
    await c.listInboxes("acc_1");
    await c.listInboxChats("acc_1", "PENDING");
    await c.listMessages("acc_1", "c1");
    await c.listAccounts();
    await c.sendMessage("acc_1", "c1", "hi");
    const cc = f.mock.calls.map(([, init]) => (init!.headers as Record<string, string>)["Cache-Control"]);
    expect(cc).toEqual(["no-cache", "no-cache", "no-cache", "no-cache", undefined, undefined]);
  });

  it("lists the inboxes of an account", async () => {
    const f = mockFetch(200, { object: "Inboxes", data: [{ object: "Inbox", id: "PENDING", description: "Message requests", disabled: false }] });
    const r = await clientWith(f).listInboxes("acc/1");
    expect(r.data[0]!.id).toBe("PENDING");
    const [url, init] = f.mock.calls[0]!;
    expect(String(url)).toBe("https://api.unipile.com/v2/acc%2F1/inboxes");
    expect(init!.method).toBe("GET");
  });

  it("lists the chats of one inbox (path-encoded ids, cursor paging)", async () => {
    const f = mockFetch(200, { object: "Chats", data: [{ id: "c1" }], next_cursor: "next" });
    const r = await clientWith(f).listInboxChats("acc_1", "PEN/DING", { limit: 5, cursor: "cur" });
    expect(r.next_cursor).toBe("next");
    expect(String(f.mock.calls[0]![0])).toBe("https://api.unipile.com/v2/acc_1/inboxes/PEN%2FDING/chats?limit=5&cursor=cur");
    expect(f.mock.calls[0]![1]!.method).toBe("GET");
  });

  it("starts a chat with a JSON body of text and users_ids", async () => {
    const f = mockFetch(200, { object: "ChatStarted", chat_id: "c9", message_id: "m9" });
    const r = await clientWith(f).startChat("acc_1", "user_9", "hello");
    expect(r).toEqual({ object: "ChatStarted", chat_id: "c9", message_id: "m9" });
    const [url, init] = f.mock.calls[0]!;
    expect(String(url)).toBe("https://api.unipile.com/v2/acc_1/chats/send");
    expect(init!.method).toBe("POST");
    expect(JSON.parse(init!.body as string)).toEqual({ text: "hello", users_ids: "user_9" });
  });

  it("deletes a message and accepts the empty 204 answer", async () => {
    const f = vi.fn(async (_u: URL | string, _i?: RequestInit) => new Response(null, { status: 204 }));
    const c = new UnipileClient({ apiKey: KEY, fetch: f as unknown as typeof fetch });
    await expect(c.deleteMessage("acc_1", "a/b", "m 1")).resolves.toBeUndefined();
    const [url, init] = f.mock.calls[0]!;
    expect(String(url)).toBe("https://api.unipile.com/v2/acc_1/chats/a%2Fb/messages/m%201");
    expect(init!.method).toBe("DELETE");
    expect(init!.body).toBeUndefined();
  });

  it("throws UnipileError with status on HTTP errors", async () => {
    const f = mockFetch(401, { object: "Error", title: "Unauthorized", type: "errors/invalid_credentials", status: 401 });
    await expect(clientWith(f).listAccounts()).rejects.toMatchObject({ name: "UnipileError", status: 401 });
  });

  it("never leaks the API key in network errors", async () => {
    const f = vi.fn(async () => {
      throw new Error(`boom with header X-API-KEY: ${KEY}`);
    });
    const c = new UnipileClient({ apiKey: KEY, fetch: f as unknown as typeof fetch });
    const err = await c.listAccounts().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnipileError);
    expect((err as Error).message).not.toContain(KEY);
    expect((err as Error).message).toContain("[REDACTED]");
  });
});

describe("retry on 429/503", () => {
  const ok = { object: "Accounts", data: [], has_more: false };
  const res = (status: number, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(status === 200 ? ok : { title: "Too Many Requests" }), { status, headers });

  function setup(responses: Response[], extra: { maxRetries?: number } = {}) {
    const queue = [...responses];
    const f = vi.fn(async (_u: URL | string, _i?: RequestInit) => queue.shift() ?? res(200));
    const sleep = vi.fn(async (_ms: number) => {});
    const client = new UnipileClient({ apiKey: KEY, fetch: f as unknown as typeof fetch, sleep, ...extra });
    return { f, sleep, client };
  }

  it("retries a GET after 429 and honours Retry-After seconds exactly", async () => {
    const { f, sleep, client } = setup([res(429, { "retry-after": "2" }), res(200)]);
    await expect(client.listAccounts()).resolves.toMatchObject({ data: [] });
    expect(f).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([2000]);
  });

  it("honours a Retry-After HTTP date", async () => {
    const date = new Date(Date.now() + 5_000).toUTCString();
    const { sleep, client } = setup([res(503, { "retry-after": date }), res(200)]);
    await client.listAccounts();
    const waited = sleep.mock.calls[0]![0];
    expect(waited).toBeGreaterThan(3_000);
    expect(waited).toBeLessThanOrEqual(5_000);
  });

  it("backs off exponentially with small jitter when there is no Retry-After", async () => {
    const { f, sleep, client } = setup([res(429), res(429), res(429), res(200)]);
    await client.listAccounts();
    expect(f).toHaveBeenCalledTimes(4);
    const waits = sleep.mock.calls.map((c) => c[0]);
    [1000, 2000, 4000].forEach((base, i) => {
      expect(waits[i]).toBeGreaterThanOrEqual(base);
      expect(waits[i]).toBeLessThan(base + 250);
    });
  });

  it("gives up after 3 retries and throws the 429", async () => {
    const { f, sleep, client } = setup([res(429), res(429), res(429), res(429), res(200)]);
    await expect(client.listAccounts()).rejects.toMatchObject({ name: "UnipileError", status: 429 });
    expect(f).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  it("does not wait longer than ~30s in total", async () => {
    const { f, sleep, client } = setup([res(429, { "retry-after": "60" }), res(200)]);
    await expect(client.listAccounts()).rejects.toMatchObject({ status: 429 });
    expect(f).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    const second = setup([res(429, { "retry-after": "20" }), res(429, { "retry-after": "20" }), res(200)]);
    await expect(second.client.listAccounts()).rejects.toMatchObject({ status: 429 });
    expect(second.sleep).toHaveBeenCalledTimes(1);
  });

  it("does not retry other errors, and maxRetries 0 disables retrying", async () => {
    const a = setup([res(401), res(200)]);
    await expect(a.client.listAccounts()).rejects.toMatchObject({ status: 401 });
    expect(a.f).toHaveBeenCalledTimes(1);
    const b = setup([res(429), res(200)], { maxRetries: 0 });
    await expect(b.client.listAccounts()).rejects.toMatchObject({ status: 429 });
    expect(b.f).toHaveBeenCalledTimes(1);
  });

  it("retries the inbox GETs after 429", async () => {
    const { f, client } = setup([res(429, { "retry-after": "1" }), res(200)]);
    await expect(client.listInboxes("acc_1")).resolves.toBeDefined();
    expect(f).toHaveBeenCalledTimes(2);
    const second = setup([res(503, { "retry-after": "1" }), res(200)]);
    await expect(second.client.listInboxChats("acc_1", "INBOX")).resolves.toBeDefined();
    expect(second.f).toHaveBeenCalledTimes(2);
  });

  it("never retries startChat or deleteMessage", async () => {
    const a = setup([res(429, { "retry-after": "1" }), res(200)]);
    await expect(a.client.startChat("acc_1", "u", "hi")).rejects.toMatchObject({ status: 429 });
    expect(a.f).toHaveBeenCalledTimes(1);
    const b = setup([res(503, { "retry-after": "1" }), res(200)]);
    await expect(b.client.deleteMessage("acc_1", "c", "m")).rejects.toMatchObject({ status: 503 });
    expect(b.f).toHaveBeenCalledTimes(1);
    expect(b.sleep).not.toHaveBeenCalled();
  });

  it("never retries the POST send", async () => {
    const { f, sleep, client } = setup([res(429, { "retry-after": "1" }), res(200)]);
    await expect(client.sendMessage("acc_1", "chat1", "hi")).rejects.toMatchObject({ status: 429 });
    expect(f).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});


describe("createAuthLink", () => {
  const expiresOn = new Date("2026-03-01T10:30:00.000Z");
  const redirectUri = "https://example.test/done";

  it("posts a new-account link with providers and state, the key only in the header", async () => {
    const f = mockFetch(200, { object: "HostedAuthLink", link: "https://auth.example.test/s/1" });
    const r = await clientWith(f).createAuthLink({ providers: ["INSTAGRAM"], state: "st_1", redirectUri, expiresOn });
    expect(r.link).toBe("https://auth.example.test/s/1");
    const [url, init] = f.mock.calls[0]!;
    expect(String(url)).toBe("https://api.unipile.com/v2/auth/link");
    expect(init!.method).toBe("POST");
    expect((init!.headers as Record<string, string>)["X-API-KEY"]).toBe(KEY);
    expect(JSON.parse(String(init!.body))).toEqual({
      providers: ["INSTAGRAM"], state: "st_1", redirect_uri: redirectUri, expires_on: "2026-03-01T10:30:00.000Z",
    });
    expect(String(init!.body)).not.toContain(KEY);
  });

  it("posts a reconnect link with the account id and no providers", async () => {
    const f = mockFetch(200, { object: "HostedAuthLink", link: "https://auth.example.test/s/2" });
    await clientWith(f).createAuthLink({ accountId: "acc_1", state: "st_2", redirectUri, expiresOn });
    expect(JSON.parse(String(f.mock.calls[0]![1]!.body))).toEqual({
      account_id: "acc_1", state: "st_2", redirect_uri: redirectUri, expires_on: "2026-03-01T10:30:00.000Z",
    });
  });

  it("fails on an answer without a link, and redacts the key from errors", async () => {
    await expect(clientWith(mockFetch(200, { object: "HostedAuthLink" })).createAuthLink({ providers: ["INSTAGRAM"], redirectUri, expiresOn }))
      .rejects.toThrow(/no link/);
    const err = await clientWith(mockFetch(401, { title: `bad key ${KEY}` }))
      .createAuthLink({ providers: ["INSTAGRAM"], redirectUri, expiresOn }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnipileError);
    expect((err as Error).message).not.toContain(KEY);
  });
});
