import { describe, expect, it, vi } from "vitest";
import {
  UNIPILE_BASE_URL,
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
