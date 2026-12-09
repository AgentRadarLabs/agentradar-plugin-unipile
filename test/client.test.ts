import { describe, expect, it, vi } from "vitest";
import {
  UnipileClient,
  UnipileError,
  configFromEnv,
  normalizeDsn,
  outboundHosts,
} from "../src/unipile/client.js";

const KEY = "secret-test-key-123";
const DSN = "https://api9.unipile.com:14000";

function mockFetch(status: number, body: unknown) {
  return vi.fn(async (_url: URL | string, _init?: RequestInit) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  );
}

describe("config", () => {
  it("normalizes a DSN, tolerating missing scheme and /api/v1 suffix", () => {
    expect(normalizeDsn("api1.unipile.com:13111").origin).toBe("https://api1.unipile.com:13111");
    expect(normalizeDsn("https://api1.unipile.com:13111/api/v1").origin).toBe("https://api1.unipile.com:13111");
  });
  it("lists outbound hosts from config", () => {
    expect(outboundHosts({ dsn: DSN })).toEqual(["api9.unipile.com:14000"]);
  });
  it("reads env and complains when missing", () => {
    expect(configFromEnv({ UNIPILE_API_KEY: KEY, UNIPILE_DSN: DSN })).toEqual({ apiKey: KEY, dsn: DSN });
    expect(() => configFromEnv({ UNIPILE_DSN: DSN })).toThrow(/UNIPILE_API_KEY/);
    expect(() => configFromEnv({ UNIPILE_API_KEY: KEY })).toThrow(/UNIPILE_DSN/);
  });
});

describe("UnipileClient", () => {
  it("lists accounts with auth header on the configured host", async () => {
    const f = mockFetch(200, { object: "AccountList", items: [], cursor: null });
    const c = new UnipileClient({ apiKey: KEY, dsn: DSN, fetch: f as unknown as typeof fetch });
    await c.listAccounts({ limit: 10 });
    const [url, init] = f.mock.calls[0]!;
    expect(String(url)).toBe("https://api9.unipile.com:14000/api/v1/accounts?limit=10");
    expect((init!.headers as Record<string, string>)["X-API-KEY"]).toBe(KEY);
    expect(init!.method).toBe("GET");
  });

  it("lists chats filtered by account", async () => {
    const f = mockFetch(200, { object: "ChatList", items: [{ id: "c1" }], cursor: null });
    const c = new UnipileClient({ apiKey: KEY, dsn: DSN, fetch: f as unknown as typeof fetch });
    const r = await c.listChats("acc 1", { limit: 5 });
    expect(r.items).toHaveLength(1);
    expect(String(f.mock.calls[0]![0])).toBe(
      "https://api9.unipile.com:14000/api/v1/chats?account_id=acc+1&limit=5",
    );
  });

  it("lists messages of a chat (path-encoded id)", async () => {
    const f = mockFetch(200, { object: "MessageList", items: [], cursor: "next" });
    const c = new UnipileClient({ apiKey: KEY, dsn: DSN, fetch: f as unknown as typeof fetch });
    const r = await c.listMessages("a/b", { limit: 3, cursor: "x" });
    expect(r.cursor).toBe("next");
    expect(String(f.mock.calls[0]![0])).toBe(
      "https://api9.unipile.com:14000/api/v1/chats/a%2Fb/messages?limit=3&cursor=x",
    );
  });

  it("sends a message as multipart form data", async () => {
    const f = mockFetch(201, { object: "MessageSent", message_id: "m1" });
    const c = new UnipileClient({ apiKey: KEY, dsn: DSN, fetch: f as unknown as typeof fetch });
    const r = await c.sendMessage("chat1", "hello", "acc1");
    expect(r.message_id).toBe("m1");
    const [url, init] = f.mock.calls[0]!;
    expect(String(url)).toBe("https://api9.unipile.com:14000/api/v1/chats/chat1/messages");
    expect(init!.method).toBe("POST");
    const form = init!.body as FormData;
    expect(form.get("text")).toBe("hello");
    expect(form.get("account_id")).toBe("acc1");
  });

  it("throws UnipileError with status on HTTP errors", async () => {
    const f = mockFetch(401, { title: "Unauthorized", type: "errors/invalid_credentials", status: 401 });
    const c = new UnipileClient({ apiKey: KEY, dsn: DSN, fetch: f as unknown as typeof fetch });
    await expect(c.listAccounts()).rejects.toMatchObject({ name: "UnipileError", status: 401 });
  });

  it("never leaks the API key in network errors", async () => {
    const f = vi.fn(async () => {
      throw new Error(`boom with header X-API-KEY: ${KEY}`);
    });
    const c = new UnipileClient({ apiKey: KEY, dsn: DSN, fetch: f as unknown as typeof fetch });
    const err = await c.listAccounts().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnipileError);
    expect((err as Error).message).not.toContain(KEY);
    expect((err as Error).message).toContain("[REDACTED]");
  });
});
