import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  clientFetch,
  handleHostDelivery,
  keyOrUndefined,
  runOutbox,
  toEndpointDelivery,
  toIngestInput,
} from "../src/plugin/adapter.js";
import type { HostAccount, HostAccounts, HostDelivery, HostIngestInput, HostOutbox, HostOutboxItem } from "../src/plugin/adapter.js";
import { UnipileClient } from "../src/unipile/client.js";

const SECRET = "whsec_x";
const T = 1710662400;
const NOW = () => new Date(T * 1000);

function body(over: Record<string, unknown> = {}, payload: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: "evt_1",
    type: "message.new",
    account_id: "acc_1",
    account_provider: "INSTAGRAM",
    payload: {
      object: "Message", id: "m1", chat_id: "chat_1", sender_id: "user_a", provider: "instagram", text: "héllo",
      timestamp: "2026-03-01T10:00:00Z", is_sender: false, is_deleted: false, is_seen: false, is_delivered: true,
      ...payload,
    },
    ...over,
  });
}

function delivery(text: string, headers: Record<string, string> = {}): HostDelivery {
  return {
    id: "dlv_1", endpoint: "events", method: "POST", headers,
    rawBody: new TextEncoder().encode(text), receivedAt: "2026-03-01T10:00:01Z",
  };
}

function sign(text: string, secret = SECRET): string {
  return `t=${T},v0=${createHmac("sha256", secret).update(`${T}.`).update(text).digest("hex")}`;
}

describe("toEndpointDelivery", () => {
  it("carries the exact bytes as base64 and renames id", () => {
    const bytes = new Uint8Array([0, 255, 10, 200]);
    const out = toEndpointDelivery({ ...delivery("x"), rawBody: bytes });
    expect(out.deliveryId).toBe("dlv_1");
    expect(out.kind).toBe("endpoint");
    expect(Buffer.from(out.body, "base64")).toEqual(Buffer.from(bytes));
  });
});

describe("toIngestInput", () => {
  const base = {
    externalId: "m1", threadId: "chat_1", accountId: "acc_1", senderId: "u", isFromMe: false,
    attachmentsCount: 0, sentAt: "2026-03-01T10:00:00.000Z",
  };
  it("maps account to channel, chat to thread, message id to delivery id", () => {
    expect(toIngestInput({ ...base, text: "hi" })).toEqual({
      channelId: "acc_1", deliveryId: "m1", text: "hi", from: "u", threadKey: "chat_1",
      occurredAt: "2026-03-01T10:00:00.000Z",
    });
  });
  it("takes the host channel id when given", () => {
    expect(toIngestInput({ ...base, text: "hi" }, "ch_9").channelId).toBe("ch_9");
  });
  it("marks own messages and gives attachment-only messages a placeholder", () => {
    expect(toIngestInput({ ...base, isFromMe: true, text: "x" }).own).toBe(true);
    expect(toIngestInput({ ...base, attachmentsCount: 1 }).text).toBe("[1 attachment]");
    expect(toIngestInput({ ...base, attachmentsCount: 3 }).text).toBe("[3 attachments]");
    expect(toIngestInput({ ...base }).text).toBe("");
  });
});

/** Fake host accounts: per channel, its fields and its stored keys. */
function fakeAccounts(accounts: HostAccount[], keys: Record<string, Record<string, string>> = {}) {
  const key = vi.fn(async (channelId: string, k: string) => keys[channelId]?.[k]);
  const list = vi.fn(async () => accounts);
  const host: HostAccounts = { list, key };
  return { host, list, key };
}

const ACC: HostAccount = { channelId: "ch_1", fields: { account_id: "acc_1" } };

/** An error the way the toolkit's bridge failures look: a message and a numeric status. */
function statusError(status: number): Error & { status: number } {
  return Object.assign(new Error(`bridge ${status}`), { status });
}

describe("keyOrUndefined", () => {
  it("passes the value through", async () => {
    expect(await keyOrUndefined(async () => "KEY")).toBe("KEY");
    expect(await keyOrUndefined(async () => "")).toBe("");
  });
  it("turns a 404 (no value set) into undefined", async () => {
    expect(await keyOrUndefined(async () => { throw statusError(404); })).toBeUndefined();
  });
  it("rethrows 403, 502, other statuses and errors without a status", async () => {
    for (const status of [403, 502, 500, 0]) {
      await expect(keyOrUndefined(async () => { throw statusError(status); })).rejects.toMatchObject({ status });
    }
    await expect(keyOrUndefined(async () => { throw new Error("network down"); })).rejects.toThrow("network down");
    await expect(keyOrUndefined(async () => { throw "404"; })).rejects.toBe("404");
    await expect(keyOrUndefined(async () => { throw null; })).rejects.toBeNull();
  });
});

describe("handleHostDelivery", () => {
  it("ingests without the second check when the account has no webhook_secret (host answers 404)", async () => {
    const ingest = vi.fn(async (_: HostIngestInput) => ({ ok: true as const, duplicate: false }));
    const get = vi.fn(async (_channelId: string, _k: string): Promise<string> => { throw statusError(404); });
    const host: HostAccounts = {
      list: async () => [ACC],
      key: (channelId, k) => keyOrUndefined(() => get(channelId, k)),
    };
    // Unsigned, and signed with a made-up secret: neither is checked, because there is no secret to check against.
    const text = body();
    for (const headers of [{}, { "unipile-signature": sign(text, "made_up") }]) {
      await expect(handleHostDelivery(delivery(text, headers), { ingest, accounts: host, now: NOW })).resolves.toEqual({ status: "ingested", count: 1 });
    }
    expect(get).toHaveBeenCalledWith("ch_1", "webhook_secret");
    expect(ingest).toHaveBeenCalledTimes(2);
  });

  it("still fails the delivery when reading the secret fails for another reason (502)", async () => {
    const ingest = vi.fn(async () => ({ ok: true as const }));
    const host: HostAccounts = {
      list: async () => [ACC],
      key: (_c, _k) => keyOrUndefined(async () => { throw statusError(502); }),
    };
    await expect(handleHostDelivery(delivery(body()), { ingest, accounts: host, now: NOW })).rejects.toMatchObject({ status: 502 });
    expect(ingest).not.toHaveBeenCalled();
  });

  it("ingests a message.new under the host account's channel id, not the Unipile id", async () => {
    const ingest = vi.fn(async (_: HostIngestInput) => ({ ok: true as const, duplicate: false }));
    const { host } = fakeAccounts([{ channelId: "ch_0", fields: { account_id: "acc_0" } }, ACC]);
    const out = await handleHostDelivery(delivery(body()), { ingest, accounts: host });
    expect(out).toEqual({ status: "ingested", count: 1 });
    expect(ingest).toHaveBeenCalledTimes(1);
    expect(ingest.mock.calls[0]![0]).toMatchObject({ channelId: "ch_1", deliveryId: "m1", text: "héllo", threadKey: "chat_1" });
  });

  it("warns and skips an event for an account that is not in this install, without throwing", async () => {
    const ingest = vi.fn(async () => ({ ok: true as const }));
    const warn = vi.fn(async (_: string) => {});
    const { host, key } = fakeAccounts([ACC], { ch_1: { webhook_secret: SECRET } });
    const text = body({ account_id: "acc_other" });
    const out = await handleHostDelivery(delivery(text), { ingest, warn, accounts: host, now: NOW });
    expect(out).toEqual({ status: "ignored", reason: "unknown-account" });
    expect(ingest).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/not added to this install/);
    expect(warn.mock.calls[0]![0]).not.toContain("acc_other");
    expect(key).not.toHaveBeenCalled();
  });

  it("ignores an account whose account_id field is missing or empty", async () => {
    const ingest = vi.fn(async () => ({ ok: true as const }));
    const { host } = fakeAccounts([{ channelId: "ch_x", fields: {} }, { channelId: "ch_y", fields: { account_id: "" } }]);
    expect(await handleHostDelivery(delivery(body()), { ingest, accounts: host })).toMatchObject({ status: "ignored" });
    expect(ingest).not.toHaveBeenCalled();
  });

  it("checks the signature with the matched account's own webhook secret, against the raw bytes", async () => {
    const ingest = vi.fn(async () => ({ ok: true as const }));
    const { host, key } = fakeAccounts(
      [{ channelId: "ch_0", fields: { account_id: "acc_0" } }, ACC],
      { ch_0: { webhook_secret: "other_account_secret" }, ch_1: { webhook_secret: SECRET } },
    );
    const text = body();
    await expect(
      handleHostDelivery(delivery(text, { "unipile-signature": sign(text) }), { ingest, accounts: host, now: NOW }),
    ).resolves.toEqual({ status: "ingested", count: 1 });
    expect(key).toHaveBeenCalledWith("ch_1", "webhook_secret");
    // Signed with another account's secret, with a wrong secret, or not signed at all: refused, nothing ingested.
    for (const header of [sign(text, "other_account_secret"), sign(text, "nope")]) {
      await expect(
        handleHostDelivery(delivery(text, { "unipile-signature": header }), { ingest, accounts: host, now: NOW }),
      ).rejects.toThrow(/signature/);
    }
    await expect(handleHostDelivery(delivery(text), { ingest, accounts: host, now: NOW })).rejects.toThrow(/missing/);
    expect(ingest).toHaveBeenCalledTimes(1);
  });

  it("refuses a tampered body before it is mapped or ingested", async () => {
    const ingest = vi.fn(async () => ({ ok: true as const }));
    const { host } = fakeAccounts([ACC], { ch_1: { webhook_secret: SECRET } });
    const signed = body();
    const tampered = body({}, { text: "evil" });
    await expect(
      handleHostDelivery(delivery(tampered, { "unipile-signature": sign(signed) }), { ingest, accounts: host, now: NOW }),
    ).rejects.toThrow(/signature/);
    expect(ingest).not.toHaveBeenCalled();
  });

  it("skips the signature check when the account has no webhook secret (the server already checked)", async () => {
    const ingest = vi.fn(async () => ({ ok: true as const }));
    const a = fakeAccounts([ACC]);
    const b = fakeAccounts([ACC], { ch_1: { webhook_secret: "" } });
    await handleHostDelivery(delivery(body()), { ingest, accounts: a.host });
    await handleHostDelivery(delivery(body()), { ingest, accounts: b.host });
    expect(ingest).toHaveBeenCalledTimes(2);
  });

  it("ignores own sends and other event types without ingesting", async () => {
    const ingest = vi.fn(async () => ({ ok: true as const }));
    const { host } = fakeAccounts([ACC]);
    expect(await handleHostDelivery(delivery(body({}, { is_sender: true })), { ingest, accounts: host })).toMatchObject({ status: "ignored" });
    expect(await handleHostDelivery(delivery(body({ type: "message.read" })), { ingest, accounts: host })).toMatchObject({ status: "ignored" });
    expect(ingest).not.toHaveBeenCalled();
  });

  it("throws on a body that is not an event, so the delivery fails", async () => {
    const ingest = vi.fn(async () => ({ ok: true as const }));
    const { host } = fakeAccounts([ACC]);
    await expect(handleHostDelivery(delivery("not json"), { ingest, accounts: host })).rejects.toThrow(/not a Unipile event/);
  });

  it("logs, and does not throw, when the host inbox refuses a message", async () => {
    const warn = vi.fn(async (_: string) => {});
    const ingest = async () => ({ ok: true as const, ingested: false as const, reason: "unknown channel" });
    const { host } = fakeAccounts([ACC]);
    await expect(handleHostDelivery(delivery(body()), { ingest, warn, accounts: host })).resolves.toEqual({ status: "ingested", count: 1 });
    expect(warn).toHaveBeenCalledWith("inbox refused a message: unknown channel");
  });

  it("propagates an ingest error and an accounts error", async () => {
    const { host } = fakeAccounts([ACC]);
    const ingest = async (): Promise<never> => { throw new Error("bridge down"); };
    await expect(handleHostDelivery(delivery(body()), { ingest, accounts: host })).rejects.toThrow("bridge down");
    const broken: HostAccounts = { list: async () => { throw new Error("accounts bridge not available yet"); }, key: async () => undefined };
    await expect(handleHostDelivery(delivery(body()), { ingest: async () => ({ ok: true as const }), accounts: broken })).rejects.toThrow(/not available/);
  });
});

describe("clientFetch", () => {
  it("hands the host fetch a string address, from a URL or a string", async () => {
    const hostFetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}"));
    const f = clientFetch(hostFetch);
    await f(new URL("https://api.unipile.com/v2/x?y=1"), { method: "GET" });
    await f("https://api.unipile.com/v2/z");
    expect(hostFetch.mock.calls[0]![0]).toBe("https://api.unipile.com/v2/x?y=1");
    expect(hostFetch.mock.calls[1]![0]).toBe("https://api.unipile.com/v2/z");
  });
});

function fakeOutbox(pages: HostOutboxItem[][]) {
  const acks: Array<{ ids: string[]; failed?: Array<{ id: string; reason: string }> }> = [];
  const pull = vi.fn(async () => ({ items: pages.shift() ?? [] }));
  const outbox: HostOutbox = { pull, ack: async (a) => { acks.push(a); } };
  return { outbox, acks, pull };
}

function clientWith(handler: (url: string, init: RequestInit) => Response) {
  const calls: Array<{ url: string; body: string; auth: string }> = [];
  const made: string[] = [];
  const clientFor = (apiKey: string) => {
    made.push(apiKey);
    return new UnipileClient({
      apiKey,
      maxRetries: 0,
      fetch: (async (input: string | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        calls.push({ url: String(input), body: String(init?.body ?? ""), auth: headers.get("x-api-key") ?? "" });
        return handler(String(input), init ?? {});
      }) as typeof fetch,
    });
  };
  return { clientFor, calls, made };
}

const OUT_ACCOUNTS = fakeAccounts(
  [
    { channelId: "ch_1", fields: { account_id: "acc_1" } },
    { channelId: "ch_2", fields: { account_id: "acc_2" } },
    { channelId: "ch_nokey", fields: { account_id: "acc_3" } },
    { channelId: "ch_noid", fields: {} },
  ],
  { ch_1: { api_key: "KEY1" }, ch_2: { api_key: "KEY2" }, ch_noid: { api_key: "KEY4" } },
).host;

describe("runOutbox", () => {
  const item = (over: Partial<HostOutboxItem> = {}): HostOutboxItem => ({
    id: "o1", channelId: "ch_1", threadKey: "chat_1", text: "hello", attachments: [], ...over,
  });
  const ok = () => new Response(JSON.stringify({ message_id: "pm1" }), { status: 200 });

  it("sends each reply into the account's Unipile id and chat, and acks the sent ids", async () => {
    const { clientFor, calls } = clientWith(ok);
    const { outbox, acks } = fakeOutbox([[item(), item({ id: "o2", text: "second" })]]);
    const r = await runOutbox(outbox, OUT_ACCOUNTS, clientFor);
    expect(r).toEqual({ sent: 2, failed: 0 });
    expect(calls[0]!.url).toBe("https://api.unipile.com/v2/acc_1/chats/chat_1/messages/send");
    expect(JSON.parse(calls[0]!.body)).toEqual({ text: "hello" });
    expect(acks).toEqual([{ ids: ["o1", "o2"] }]);
  });

  it("uses each channel's own account id and api key", async () => {
    const { clientFor, calls, made } = clientWith(ok);
    const { outbox, acks } = fakeOutbox([[item(), item({ id: "o2", channelId: "ch_2", threadKey: "chat_9" })]]);
    await runOutbox(outbox, OUT_ACCOUNTS, clientFor);
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.unipile.com/v2/acc_1/chats/chat_1/messages/send",
      "https://api.unipile.com/v2/acc_2/chats/chat_9/messages/send",
    ]);
    expect(made).toEqual(["KEY1", "KEY2"]);
    expect(calls.map((c) => c.auth)).toEqual(["KEY1", "KEY2"]);
    expect(acks).toEqual([{ ids: ["o1", "o2"] }]);
  });

  it("builds one client per channel per run, and lists accounts once", async () => {
    const { clientFor, made } = clientWith(ok);
    const accounts = fakeAccounts(
      [{ channelId: "ch_1", fields: { account_id: "acc_1" } }, { channelId: "ch_2", fields: { account_id: "acc_2" } }],
      { ch_1: { api_key: "KEY1" }, ch_2: { api_key: "KEY2" } },
    );
    const { outbox } = fakeOutbox([[
      item({ id: "a" }), item({ id: "b", channelId: "ch_2" }), item({ id: "c" }), item({ id: "d", channelId: "ch_2" }), item({ id: "e" }),
    ]]);
    const r = await runOutbox(outbox, accounts.host, clientFor);
    expect(r.sent).toBe(5);
    expect(made).toEqual(["KEY1", "KEY2"]);
    expect(accounts.list).toHaveBeenCalledTimes(1);
    expect(accounts.key).toHaveBeenCalledTimes(2);
  });

  it("acks a reply failed, with a plain reason and no throw, when its account or key is missing", async () => {
    const { clientFor, calls, made } = clientWith(ok);
    const { outbox, acks } = fakeOutbox([[
      item({ id: "ghost", channelId: "ch_ghost" }),
      item({ id: "nokey", channelId: "ch_nokey" }),
      item({ id: "noid", channelId: "ch_noid" }),
      item({ id: "fine" }),
    ]]);
    const r = await runOutbox(outbox, OUT_ACCOUNTS, clientFor);
    expect(r).toEqual({ sent: 1, failed: 3 });
    expect(acks[0]!.ids).toEqual(["fine"]);
    const reasons = Object.fromEntries(acks[0]!.failed!.map((f) => [f.id, f.reason]));
    expect(reasons["ghost"]).toMatch(/not set up/);
    expect(reasons["nokey"]).toMatch(/API key is missing/);
    expect(reasons["noid"]).toMatch(/not set up/);
    expect(calls).toHaveLength(1);
    expect(made).toEqual(["KEY1"]);
  });

  it("acks a failed send with a short reason, and never leaks the key", async () => {
    const { clientFor } = clientWith(() => new Response(JSON.stringify({ title: "Forbidden KEY1" }), { status: 403 }));
    const { outbox, acks } = fakeOutbox([[item()]]);
    const r = await runOutbox(outbox, OUT_ACCOUNTS, clientFor);
    expect(r).toEqual({ sent: 0, failed: 1 });
    expect(acks).toHaveLength(1);
    expect(acks[0]!.ids).toEqual([]);
    expect(acks[0]!.failed![0]!.id).toBe("o1");
    expect(acks[0]!.failed![0]!.reason).toMatch(/403/);
    expect(acks[0]!.failed![0]!.reason).not.toContain("KEY1");
    expect(acks[0]!.failed![0]!.reason.length).toBeLessThanOrEqual(500);
  });

  it("fails a reply with no thread or no text without calling Unipile", async () => {
    const { clientFor, calls } = clientWith(ok);
    const { outbox, acks } = fakeOutbox([[item({ threadKey: undefined }), item({ id: "o2", text: "" })]]);
    const r = await runOutbox(outbox, OUT_ACCOUNTS, clientFor);
    expect(r).toEqual({ sent: 0, failed: 2 });
    expect(calls).toHaveLength(0);
    expect(acks[0]!.failed!.map((f) => f.id)).toEqual(["o1", "o2"]);
  });

  it("mixes sent and failed in one ack", async () => {
    let n = 0;
    const { clientFor } = clientWith(() => (n++ === 0 ? new Response("{}", { status: 200 }) : new Response("{}", { status: 500 })));
    const { outbox, acks } = fakeOutbox([[item(), item({ id: "o2" })]]);
    await runOutbox(outbox, OUT_ACCOUNTS, clientFor);
    expect(acks[0]!.ids).toEqual(["o1"]);
    expect(acks[0]!.failed!.map((f) => f.id)).toEqual(["o2"]);
  });

  it("does not ack, or look up accounts, when nothing is waiting", async () => {
    const { clientFor } = clientWith(ok);
    const { outbox, acks, pull } = fakeOutbox([]);
    const accounts = fakeAccounts([]);
    expect(await runOutbox(outbox, accounts.host, clientFor)).toEqual({ sent: 0, failed: 0 });
    expect(acks).toEqual([]);
    expect(pull).toHaveBeenCalledTimes(1);
    expect(accounts.list).not.toHaveBeenCalled();
  });

  it("keeps pulling while pages are full, at most 5 rounds", async () => {
    const page = (p: number) => Array.from({ length: 20 }, (_, i) => item({ id: `o${p}-${i}` }));
    const { clientFor, made } = clientWith(ok);
    const { outbox, acks } = fakeOutbox(Array.from({ length: 8 }, (_, p) => page(p)));
    const r = await runOutbox(outbox, OUT_ACCOUNTS, clientFor);
    expect(r.sent).toBe(100);
    expect(acks).toHaveLength(5);
    expect(made).toEqual(["KEY1"]);
  });

  it("rethrows when the ack fails", async () => {
    const { clientFor } = clientWith(ok);
    const outbox: HostOutbox = { pull: async () => ({ items: [item()] }), ack: async () => { throw new Error("ack failed"); } };
    await expect(runOutbox(outbox, OUT_ACCOUNTS, clientFor)).rejects.toThrow("ack failed");
  });
});
