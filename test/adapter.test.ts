import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  clientFetch,
  handleHostDelivery,
  runOutbox,
  startConnect,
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

/** Fake host accounts: the bound Unipile account ids, plus spies for bind and setStatus. */
function fakeAccounts(ids: string[], bindError?: unknown) {
  const list = vi.fn(async (): Promise<HostAccount[]> => ids.map((externalAccountId) => ({ externalAccountId })));
  const bind = vi.fn(async (_: { externalAccountId: string; label?: string; state?: string }) => {
    if (bindError !== undefined) throw bindError;
  });
  const setStatus = vi.fn(async (_: { externalAccountId: string; status: "ok" | "needs_reconnect" }) => {});
  const host: HostAccounts = { list, bind, setStatus };
  return { host, list, bind, setStatus };
}

/** An error the way the toolkit's bridge failures look: a message and a numeric status. */
function statusError(status: number): Error & { status: number } {
  return Object.assign(new Error(`bridge ${status}`), { status });
}

describe("handleHostDelivery", () => {
  const okIngest = () => vi.fn(async (_: HostIngestInput) => ({ ok: true as const, duplicate: false }));

  it("ingests a message.new under the Unipile account id as channel id, checked with the developer secret", async () => {
    const ingest = okIngest();
    const { host } = fakeAccounts(["acc_0", "acc_1"]);
    const text = body();
    const out = await handleHostDelivery(delivery(text, { "unipile-signature": sign(text) }), { ingest, accounts: host, webhookSecret: SECRET, now: NOW });
    expect(out).toEqual({ status: "ingested", count: 1 });
    expect(ingest).toHaveBeenCalledTimes(1);
    expect(ingest.mock.calls[0]![0]).toMatchObject({ channelId: "acc_1", deliveryId: "m1", text: "héllo", threadKey: "chat_1" });
  });

  it("refuses every delivery when the developer webhook secret is not set", async () => {
    const ingest = okIngest();
    const { host } = fakeAccounts(["acc_1"]);
    for (const webhookSecret of [undefined, ""]) {
      await expect(handleHostDelivery(delivery(body()), { ingest, accounts: host, webhookSecret })).rejects.toThrow(/UNIPILE_WEBHOOK_SECRET/);
    }
    expect(ingest).not.toHaveBeenCalled();
  });

  it("refuses a bad, missing or stale signature and a tampered body, ingesting nothing", async () => {
    const ingest = okIngest();
    const { host } = fakeAccounts(["acc_1"]);
    const text = body();
    const wiring = { ingest, accounts: host, webhookSecret: SECRET, now: NOW };
    await expect(handleHostDelivery(delivery(text, { "unipile-signature": sign(text, "nope") }), wiring)).rejects.toThrow(/signature/);
    await expect(handleHostDelivery(delivery(text), wiring)).rejects.toThrow(/missing/);
    const tampered = body({}, { text: "evil" });
    await expect(handleHostDelivery(delivery(tampered, { "unipile-signature": sign(text) }), wiring)).rejects.toThrow(/signature/);
    expect(ingest).not.toHaveBeenCalled();
  });

  it("warns and skips an event for an account not bound to the company, without throwing", async () => {
    const ingest = okIngest();
    const warn = vi.fn(async (_: string) => {});
    const { host } = fakeAccounts(["acc_1"]);
    const out = await handleHostDelivery(delivery(body({ account_id: "acc_other" })), { ingest, warn, accounts: host, webhookSecret: SECRET, now: NOW });
    expect(out).toEqual({ status: "ignored", reason: "unknown-account" });
    expect(ingest).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/not bound/);
    expect(warn.mock.calls[0]![0]).not.toContain("acc_other");
  });

  it("ignores deleted messages and other event types without ingesting", async () => {
    const ingest = okIngest();
    const { host } = fakeAccounts(["acc_1"]);
    const wiring = { ingest, accounts: host, webhookSecret: SECRET };
    const signed = (text: string) => delivery(text, { "unipile-signature": sign(text) });
    expect(await handleHostDelivery(signed(body({}, { is_deleted: true })), { ...wiring, now: NOW })).toMatchObject({ status: "ignored" });
    expect(await handleHostDelivery(signed(body({ type: "message.read" })), { ...wiring, now: NOW })).toMatchObject({ status: "ignored" });
    expect(ingest).not.toHaveBeenCalled();
  });

  it("throws on a body that is not an event, so the delivery fails", async () => {
    const { host } = fakeAccounts(["acc_1"]);
    await expect(handleHostDelivery(delivery("not json"), { ingest: okIngest(), accounts: host, webhookSecret: SECRET })).rejects.toThrow(/not a Unipile event/);
  });

  it("logs, and does not throw, when the host inbox refuses a message", async () => {
    const warn = vi.fn(async (_: string) => {});
    const ingest = async () => ({ ok: true as const, ingested: false as const, reason: "unknown channel" });
    const { host } = fakeAccounts(["acc_1"]);
    const text = body();
    await expect(
      handleHostDelivery(delivery(text, { "unipile-signature": sign(text) }), { ingest, warn, accounts: host, webhookSecret: SECRET, now: NOW }),
    ).resolves.toEqual({ status: "ingested", count: 1 });
    expect(warn).toHaveBeenCalledWith("inbox refused a message: unknown channel");
  });

  it("propagates an ingest error and an accounts error", async () => {
    const text = body();
    const signed = delivery(text, { "unipile-signature": sign(text) });
    const { host } = fakeAccounts(["acc_1"]);
    const ingest = async (): Promise<never> => { throw new Error("bridge down"); };
    await expect(handleHostDelivery(signed, { ingest, accounts: host, webhookSecret: SECRET, now: NOW })).rejects.toThrow("bridge down");
    const broken: HostAccounts = { ...host, list: async () => { throw new Error("accounts bridge not available yet"); } };
    await expect(handleHostDelivery(signed, { ingest: okIngest(), accounts: broken, webhookSecret: SECRET, now: NOW })).rejects.toThrow(/not available/);
  });
});

describe("account events", () => {
  const event = (type: string, payload: Record<string, unknown> = {}, over: Record<string, unknown> = {}) =>
    JSON.stringify({ id: "evt_a", type, account_id: "acc_new", account_provider: "INSTAGRAM", account_name: "shop", payload, ...over });
  const run = (text: string, accounts: HostAccounts, warn?: (m: string) => Promise<void>) =>
    handleHostDelivery(delivery(text, { "unipile-signature": sign(text) }), {
      ingest: async () => ({ ok: true as const }), accounts, webhookSecret: SECRET, now: NOW, ...(warn ? { warn } : {}),
    });

  it("binds a newly added account with the state the server issued, before it is bound", async () => {
    const a = fakeAccounts([]);
    const out = await run(event("account.add", { account: { id: "acc_new" }, state: "st_1" }), a.host);
    expect(out).toEqual({ status: "account-event", kind: "added" });
    expect(a.bind).toHaveBeenCalledWith({ externalAccountId: "acc_new", label: "shop", state: "st_1" });
  });

  it("does not bind again when the added account is already bound, and marks it working (redelivery or second sign-in)", async () => {
    const a = fakeAccounts(["acc_new"]);
    const out = await run(event("account.add", { account: { id: "acc_new" }, state: "st_1" }), a.host);
    expect(out).toEqual({ status: "account-event", kind: "added" });
    expect(a.bind).not.toHaveBeenCalled();
    expect(a.setStatus).toHaveBeenCalledWith({ externalAccountId: "acc_new", status: "ok" });
  });

  it("checks the signature of an account event too, and binds nothing when it fails", async () => {
    const a = fakeAccounts([]);
    const text = event("account.add", { state: "st_1" });
    await expect(
      handleHostDelivery(delivery(text, { "unipile-signature": sign(text, "nope") }), { ingest: async () => ({ ok: true as const }), accounts: a.host, webhookSecret: SECRET, now: NOW }),
    ).rejects.toThrow(/signature/);
    expect(a.bind).not.toHaveBeenCalled();
  });

  it("skips an added account that carries no state, with a warning", async () => {
    const a = fakeAccounts([]);
    const warn = vi.fn(async (_: string) => {});
    await run(event("account.add", { account: { id: "acc_new" } }), a.host, warn);
    expect(a.bind).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).not.toContain("acc_new");
  });

  it("logs and drops a bind the host refuses because another company holds the id, but rethrows other errors", async () => {
    const warn = vi.fn(async (_: string) => {});
    const refused = fakeAccounts([], statusError(409));
    await expect(run(event("account.add", { state: "st_1" }), refused.host, warn)).resolves.toEqual({ status: "account-event", kind: "added" });
    expect(warn.mock.calls[0]![0]).toMatch(/already bound to another company/);
    expect(warn.mock.calls[0]![0]).not.toContain("acc_new");
    const broken = fakeAccounts([], statusError(500));
    await expect(run(event("account.add", { state: "st_1" }), broken.host, warn)).rejects.toMatchObject({ status: 500 });
  });

  it("marks a bound account Needs reconnect when it is disconnected or errored, and clears it when running or reconnected", async () => {
    for (const type of ["account.status.disconnected", "account.status.errored"]) {
      const a = fakeAccounts(["acc_new"]);
      await run(event(type), a.host);
      expect(a.setStatus).toHaveBeenCalledTimes(1);
      expect(a.setStatus).toHaveBeenCalledWith({ externalAccountId: "acc_new", status: "needs_reconnect" });
    }
    for (const type of ["account.status.running", "account.reconnect"]) {
      const a = fakeAccounts(["acc_new"]);
      await run(event(type), a.host);
      expect(a.setStatus).toHaveBeenCalledWith({ externalAccountId: "acc_new", status: "ok" });
      expect(a.bind).not.toHaveBeenCalled();
    }
  });

  it("leaves a status change for an account that is not bound alone, and ignores other providers", async () => {
    const a = fakeAccounts(["acc_other"]);
    await run(event("account.status.disconnected"), a.host);
    expect(a.setStatus).not.toHaveBeenCalled();
    const b = fakeAccounts([]);
    expect(await run(event("account.add", { state: "st_1" }, { account_provider: "LINKEDIN" }), b.host)).toMatchObject({ status: "ignored" });
    expect(b.bind).not.toHaveBeenCalled();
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

function fakeOutbox(items: HostOutboxItem[]) {
  const acks: Array<{ ids: string[]; failed?: Array<{ id: string; reason: string }> }> = [];
  const pull = vi.fn(async (input?: { limit?: number }) => ({ items: items.splice(0, input?.limit ?? 20) }));
  const outbox: HostOutbox = { pull, ack: async (a) => { acks.push(a); } };
  return { outbox, acks, pull };
}

function clientWith(handler: (url: string, init: RequestInit) => Response) {
  const calls: Array<{ url: string; body: string; auth: string }> = [];
  const client = new UnipileClient({
    apiKey: KEY,
    maxRetries: 0,
    fetch: (async (input: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), body: String(init?.body ?? ""), auth: headers.get("x-api-key") ?? "" });
      return handler(String(input), init ?? {});
    }) as typeof fetch,
  });
  return { client, calls };
}

const KEY = "KEY1";
const OUT_ACCOUNTS = fakeAccounts(["acc_1", "acc_2"]).host;

describe("runOutbox", () => {
  const item = (over: Partial<HostOutboxItem> = {}): HostOutboxItem => ({
    id: "o1", channelId: "acc_1", threadKey: "chat_1", text: "hello", attachments: [], ...over,
  });
  const ok = () => new Response(JSON.stringify({ message_id: "pm1" }), { status: 200 });

  it("sends each reply into its bound Unipile account and chat with the developer key, and acks the sent ids", async () => {
    const { client, calls } = clientWith(ok);
    const { outbox, acks } = fakeOutbox([item(), item({ id: "o2", channelId: "acc_2", threadKey: "chat_9", text: "second" })]);
    const r = await runOutbox(outbox, OUT_ACCOUNTS, client);
    expect(r).toEqual({ sent: 2, failed: 0 });
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.unipile.com/v2/acc_1/chats/chat_1/messages/send",
      "https://api.unipile.com/v2/acc_2/chats/chat_9/messages/send",
    ]);
    expect(JSON.parse(calls[0]!.body)).toEqual({ text: "hello" });
    expect(calls.map((c) => c.auth)).toEqual([KEY, KEY]);
    expect(acks).toEqual([{ ids: ["o1"] }, { ids: ["o2"] }]);
  });

  it("lists accounts once per run", async () => {
    const { client } = clientWith(ok);
    const accounts = fakeAccounts(["acc_1"]);
    const { outbox } = fakeOutbox([item({ id: "a" }), item({ id: "b" }), item({ id: "c" })]);
    expect((await runOutbox(outbox, accounts.host, client)).sent).toBe(3);
    expect(accounts.list).toHaveBeenCalledTimes(1);
  });

  it("acks a reply failed, with a plain reason and no throw, when its account is not bound", async () => {
    const { client, calls } = clientWith(ok);
    const { outbox, acks } = fakeOutbox([item({ id: "ghost", channelId: "acc_ghost" }), item({ id: "fine" })]);
    const r = await runOutbox(outbox, OUT_ACCOUNTS, client);
    expect(r).toEqual({ sent: 1, failed: 1 });
    expect(acks[0]!.failed![0]!.reason).toMatch(/not connected/);
    expect(acks[1]).toEqual({ ids: ["fine"] });
    expect(calls).toHaveLength(1);
  });

  it("leaves every reply queued, without pulling or calling Unipile, when the developer key is not set", async () => {
    const { outbox, acks } = fakeOutbox([item(), item({ id: "o2" })]);
    const warn = vi.fn(async (_: string) => {});
    const r = await runOutbox(outbox, OUT_ACCOUNTS, undefined, warn);
    expect(r).toEqual({ sent: 0, failed: 0 });
    expect(acks).toHaveLength(0);
    expect(warn.mock.calls[0]![0]).toMatch(/UNIPILE_API_KEY/);
  });

  it("acks a failed send with a short reason, and never leaks the key", async () => {
    const { client } = clientWith(() => new Response(JSON.stringify({ title: `Forbidden ${KEY}` }), { status: 403 }));
    const { outbox, acks } = fakeOutbox([item()]);
    const r = await runOutbox(outbox, OUT_ACCOUNTS, client);
    expect(r).toEqual({ sent: 0, failed: 1 });
    expect(acks).toHaveLength(1);
    expect(acks[0]!.ids).toEqual([]);
    expect(acks[0]!.failed![0]!.id).toBe("o1");
    expect(acks[0]!.failed![0]!.reason).toBe("Unipile answered 403 Forbidden");
  });

  it("fails a reply with no thread or no text without calling Unipile", async () => {
    const { client, calls } = clientWith(ok);
    const { outbox, acks } = fakeOutbox([item({ threadKey: undefined }), item({ id: "o2", text: "" })]);
    const r = await runOutbox(outbox, OUT_ACCOUNTS, client);
    expect(r).toEqual({ sent: 0, failed: 2 });
    expect(calls).toHaveLength(0);
    expect(acks.map((a) => a.failed![0]!.id)).toEqual(["o1", "o2"]);
  });

  it("acks each reply on its own, sent or failed", async () => {
    let n = 0;
    const { client } = clientWith(() => (n++ === 0 ? new Response("{}", { status: 200 }) : new Response("{}", { status: 500 })));
    const { outbox, acks } = fakeOutbox([item(), item({ id: "o2" })]);
    await runOutbox(outbox, OUT_ACCOUNTS, client);
    expect(acks).toEqual([{ ids: ["o1"] }, { ids: [], failed: [{ id: "o2", reason: "Unipile answered 500 Internal Server Error; the message may have been sent" }] }]);
  });

  it("does not ack, or look up accounts, when nothing is waiting", async () => {
    const { client } = clientWith(ok);
    const { outbox, acks, pull } = fakeOutbox([]);
    const accounts = fakeAccounts([]);
    expect(await runOutbox(outbox, accounts.host, client)).toEqual({ sent: 0, failed: 0 });
    expect(acks).toEqual([]);
    expect(pull).toHaveBeenCalledTimes(1);
    expect(accounts.list).not.toHaveBeenCalled();
  });

  it("pulls one reply at a time and acks it before pulling the next, until none is left", async () => {
    const log: string[] = [];
    const { client } = clientWith(() => { log.push("send"); return ok(); });
    const { outbox, pull } = fakeOutbox([item({ id: "a" }), item({ id: "b" })]);
    const logged: HostOutbox = {
      pull: async (i) => { log.push("pull"); return outbox.pull(i); },
      ack: async (a) => { log.push("ack"); await outbox.ack(a); },
    };
    expect(await runOutbox(logged, OUT_ACCOUNTS, client)).toEqual({ sent: 2, failed: 0 });
    expect(log).toEqual(["pull", "send", "ack", "pull", "send", "ack", "pull"]);
    expect(pull.mock.calls.every((c) => c[0]?.limit === 1)).toBe(true);
  });

  it("starts no new pull once 15 s have passed since the run began", async () => {
    let ms = 0;
    const { client } = clientWith(() => { ms += 5_000; return ok(); });
    const waiting = Array.from({ length: 10 }, (_, i) => item({ id: `o${i}` }));
    const { outbox, acks, pull } = fakeOutbox(waiting);
    expect(await runOutbox(outbox, OUT_ACCOUNTS, client, undefined, () => new Date(ms))).toEqual({ sent: 3, failed: 0 });
    expect(pull).toHaveBeenCalledTimes(3);
    expect(acks).toHaveLength(3);
    expect(waiting).toHaveLength(7);
  });

  it("tries a failed ack once more with the same input, and carries on when that works", async () => {
    const { client } = clientWith(ok);
    const { outbox } = fakeOutbox([item(), item({ id: "o2" })]);
    const ack = vi.fn(async (_: { ids: string[] }) => {});
    ack.mockRejectedValueOnce(new Error("blip"));
    expect(await runOutbox({ pull: outbox.pull, ack }, OUT_ACCOUNTS, client)).toEqual({ sent: 2, failed: 0 });
    expect(ack.mock.calls.map((c) => c[0].ids)).toEqual([["o1"], ["o1"], ["o2"]]);
  });

  it("stops with the error, sending and pulling nothing more, when the ack fails twice", async () => {
    const { client, calls } = clientWith(ok);
    const { outbox, pull } = fakeOutbox([item(), item({ id: "o2" })]);
    const ack = vi.fn(async (): Promise<void> => { throw new Error("ack failed"); });
    await expect(runOutbox({ pull: outbox.pull, ack }, OUT_ACCOUNTS, client)).rejects.toThrow("ack failed");
    expect(ack).toHaveBeenCalledTimes(2);
    expect(pull).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
  });

  it("says in plain words why a send failed, with no ids or path, and sends only once", async () => {
    const cases: Array<[() => Response, string]> = [
      [() => { throw new DOMException("timed out on acc_1 chat_1", "TimeoutError"); }, "Unipile did not answer in time; the message may have been sent"],
      [() => { throw new TypeError("fetch failed: /acc_1/chats/chat_1"); }, "The connection to Unipile failed; the message may have been sent"],
      [() => new Response(JSON.stringify({ title: "chat chat_1 of acc_1" }), { status: 429 }), "Unipile answered 429 Too Many Requests"],
      [() => new Response("", { status: 503 }), "Unipile answered 503 Service Unavailable; the message may have been sent"],
    ];
    for (const [answer, text] of cases) {
      const { client, calls } = clientWith(answer);
      const { outbox, acks } = fakeOutbox([item()]);
      await runOutbox(outbox, OUT_ACCOUNTS, client);
      expect(acks).toEqual([{ ids: [], failed: [{ id: "o1", reason: text }] }]);
      expect(calls).toHaveLength(1);
    }
  });
});

describe("sender name", () => {
  const chat = (over: Record<string, unknown> = {}) => () =>
    new Response(JSON.stringify({ object: "Chat", id: "chat_1", name: "chat name", is_1to1: true, user: { display_name: "Ada Lovelace" }, ...over }));

  async function deliver(payload: Record<string, unknown>, answer?: () => Response) {
    const { client, calls } = clientWith(answer ?? chat());
    const lookupClient = vi.fn(async () => client);
    const ingest = vi.fn(async (_: HostIngestInput) => ({ ok: true as const, duplicate: false }));
    const text = body({}, payload);
    const out = await handleHostDelivery(delivery(text, { "unipile-signature": sign(text) }), {
      ingest, accounts: fakeAccounts(["acc_1"]).host, webhookSecret: SECRET, now: NOW, lookupClient,
    });
    expect(out).toEqual({ status: "ingested", count: 1 });
    return { input: ingest.mock.calls[0]![0], calls, lookupClient };
  }

  it("takes the name from the payload's sender, without a lookup", async () => {
    const r = await deliver({ sender: { display_name: "  Grace \n\t Hopper " } });
    expect(r.input.fromName).toBe("Grace Hopper");
    expect(r.lookupClient).not.toHaveBeenCalled();
  });

  it("falls back to the sender's handle", async () => {
    expect((await deliver({ sender: { display_name: "", public_identifier: "grace.h" } })).input.fromName).toBe("grace.h");
  });

  it("reads the 1:1 chat once when the payload has no name", async () => {
    const r = await deliver({});
    expect(r.input.fromName).toBe("Ada Lovelace");
    expect(r.calls.map((c) => c.url)).toEqual(["https://api.unipile.com/v2/acc_1/chats/chat_1"]);
  });

  it("hands over a message the account's owner sent as own, and never gives it the other person's name", async () => {
    const r = await deliver({ is_sender: true, sender_id: "user_me" });
    expect(r.input).toMatchObject({ own: true, from: "user_me", threadKey: "chat_1", text: "héllo", deliveryId: "m1" });
    expect(r.input).not.toHaveProperty("fromName");
    expect(r.lookupClient).not.toHaveBeenCalled();
  });

  it("uses the chat's name when the chat has no user, and none for a group chat", async () => {
    expect((await deliver({}, chat({ user: undefined }))).input.fromName).toBe("chat name");
    expect((await deliver({}, chat({ is_1to1: false }))).input).not.toHaveProperty("fromName");
  });

  it("still ingests, without a name, when the lookup fails, and does not retry it", async () => {
    for (const answer of [() => new Response("{}", { status: 429 }), () => { throw new DOMException("late", "TimeoutError"); }, () => new Response("not json")]) {
      const r = await deliver({}, answer);
      expect(r.input).not.toHaveProperty("fromName");
      expect(r.input.text).toBe("héllo");
      expect(r.calls).toHaveLength(1);
    }
  });
});

describe("startConnect", () => {
  const NOW_D = new Date("2026-03-01T10:00:00.000Z");
  const link = () => new Response(JSON.stringify({ object: "HostedAuthLink", link: "https://auth.example.test/s/1" }), { status: 200 });

  it("makes a new-account link for Instagram with the server's state, and returns its url", async () => {
    const { client, calls } = clientWith(link);
    const out = await startConnect({ state: "st_1", redirectUri: "https://example.test/back" }, client, OUT_ACCOUNTS, () => NOW_D);
    expect(out).toEqual({ url: "https://auth.example.test/s/1" });
    expect(calls[0]!.url).toBe("https://api.unipile.com/v2/auth/link");
    expect(calls[0]!.auth).toBe(KEY);
    expect(JSON.parse(calls[0]!.body)).toMatchObject({ providers: ["instagram"], state: "st_1", redirect_uri: "https://example.test/back", expires_on: "2026-03-01T10:30:00.000Z" });
    expect(JSON.parse(calls[0]!.body)).not.toHaveProperty("account_id");
  });

  it("reconnects a bound account with the same call and its account id", async () => {
    const { client, calls } = clientWith(link);
    await startConnect({ state: "st_2", reconnectAccountId: "acc_1", redirectUri: "https://example.test/back" }, client, OUT_ACCOUNTS, () => NOW_D);
    const sent = JSON.parse(calls[0]!.body);
    expect(sent).toMatchObject({ account_id: "acc_1", state: "st_2", redirect_uri: "https://example.test/back" });
    expect(sent).not.toHaveProperty("providers");
  });

  it("refuses a reconnect of an account that is not bound, and fails without the developer key", async () => {
    const { client, calls } = clientWith(link);
    await expect(startConnect({ state: "s", redirectUri: "https://example.test/back", reconnectAccountId: "acc_other" }, client, OUT_ACCOUNTS)).rejects.toThrow(/not connected/);
    expect(calls).toHaveLength(0);
    await expect(startConnect({ state: "s", redirectUri: "https://example.test/back" }, undefined, OUT_ACCOUNTS)).rejects.toThrow(/UNIPILE_API_KEY/);
  });
});

