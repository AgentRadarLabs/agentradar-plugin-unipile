import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  clientFetch,
  handleHostDelivery,
  runOutbox,
  toEndpointDelivery,
  toIngestInput,
} from "../src/plugin/adapter.js";
import type { HostDelivery, HostIngestInput, HostOutbox, HostOutboxItem } from "../src/plugin/adapter.js";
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
  it("marks own messages and gives attachment-only messages a placeholder", () => {
    expect(toIngestInput({ ...base, isFromMe: true, text: "x" }).own).toBe(true);
    expect(toIngestInput({ ...base, attachmentsCount: 1 }).text).toBe("[1 attachment]");
    expect(toIngestInput({ ...base, attachmentsCount: 3 }).text).toBe("[3 attachments]");
    expect(toIngestInput({ ...base }).text).toBe("");
  });
});

describe("handleHostDelivery", () => {
  it("ingests a message.new through the host inbox", async () => {
    const ingest = vi.fn(async (_: HostIngestInput) => ({ ok: true as const, duplicate: false }));
    const out = await handleHostDelivery(delivery(body()), { ingest });
    expect(out).toEqual({ status: "ingested", count: 1 });
    expect(ingest).toHaveBeenCalledTimes(1);
    expect(ingest.mock.calls[0]![0]).toMatchObject({ channelId: "acc_1", deliveryId: "m1", text: "héllo", threadKey: "chat_1" });
  });

  it("checks the signature against the raw bytes when a secret is given", async () => {
    const ingest = vi.fn(async () => ({ ok: true as const }));
    const text = body();
    await expect(
      handleHostDelivery(delivery(text, { "unipile-signature": sign(text) }), { ingest, signingSecret: SECRET, now: NOW }),
    ).resolves.toEqual({ status: "ingested", count: 1 });
    await expect(
      handleHostDelivery(delivery(text, { "unipile-signature": sign(text, "other") }), { ingest, signingSecret: SECRET, now: NOW }),
    ).rejects.toThrow(/signature/);
    await expect(handleHostDelivery(delivery(text), { ingest, signingSecret: SECRET, now: NOW })).rejects.toThrow(/missing/);
  });

  it("skips the signature check without a secret (the server already checked)", async () => {
    const ingest = vi.fn(async () => ({ ok: true as const }));
    await handleHostDelivery(delivery(body()), { ingest });
    await handleHostDelivery(delivery(body()), { ingest, signingSecret: "" });
    expect(ingest).toHaveBeenCalledTimes(2);
  });

  it("ignores own sends and other event types without ingesting", async () => {
    const ingest = vi.fn(async () => ({ ok: true as const }));
    expect(await handleHostDelivery(delivery(body({}, { is_sender: true })), { ingest })).toMatchObject({ status: "ignored" });
    expect(await handleHostDelivery(delivery(body({ type: "message.read" })), { ingest })).toMatchObject({ status: "ignored" });
    expect(ingest).not.toHaveBeenCalled();
  });

  it("throws on a body that is not an event, so the delivery fails", async () => {
    const ingest = vi.fn(async () => ({ ok: true as const }));
    await expect(handleHostDelivery(delivery("not json"), { ingest })).rejects.toThrow(/not a Unipile event/);
  });

  it("logs, and does not throw, when the host inbox refuses a message", async () => {
    const warn = vi.fn(async () => {});
    const ingest = async () => ({ ok: true as const, ingested: false as const, reason: "unknown channel" });
    await expect(handleHostDelivery(delivery(body()), { ingest, warn })).resolves.toEqual({ status: "ingested", count: 1 });
    expect(warn).toHaveBeenCalledWith("inbox refused a message: unknown channel");
  });

  it("propagates an ingest error", async () => {
    const ingest = async (): Promise<never> => { throw new Error("bridge down"); };
    await expect(handleHostDelivery(delivery(body()), { ingest })).rejects.toThrow("bridge down");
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
  const calls: Array<{ url: string; body: string }> = [];
  const client = new UnipileClient({
    apiKey: "KEY",
    maxRetries: 0,
    fetch: (async (input: string | URL, init?: RequestInit) => {
      calls.push({ url: String(input), body: String(init?.body ?? "") });
      return handler(String(input), init ?? {});
    }) as typeof fetch,
  });
  return { client, calls };
}

describe("runOutbox", () => {
  const item = (over: Partial<HostOutboxItem> = {}): HostOutboxItem => ({
    id: "o1", channelId: "acc_1", threadKey: "chat_1", text: "hello", attachments: [], ...over,
  });

  it("sends each reply into acc/chat and acks the sent ids", async () => {
    const { client, calls } = clientWith(() => new Response(JSON.stringify({ message_id: "pm1" }), { status: 200 }));
    const { outbox, acks } = fakeOutbox([[item(), item({ id: "o2", text: "second" })]]);
    const r = await runOutbox(outbox, client);
    expect(r).toEqual({ sent: 2, failed: 0 });
    expect(calls[0]!.url).toBe("https://api.unipile.com/v2/acc_1/chats/chat_1/messages/send");
    expect(JSON.parse(calls[0]!.body)).toEqual({ text: "hello" });
    expect(acks).toEqual([{ ids: ["o1", "o2"] }]);
  });

  it("acks a failed send with a short reason, and never leaks the key", async () => {
    const { client } = clientWith(() => new Response(JSON.stringify({ title: "Forbidden KEY" }), { status: 403 }));
    const { outbox, acks } = fakeOutbox([[item()]]);
    const r = await runOutbox(outbox, client);
    expect(r).toEqual({ sent: 0, failed: 1 });
    expect(acks).toHaveLength(1);
    expect(acks[0]!.ids).toEqual([]);
    expect(acks[0]!.failed![0]!.id).toBe("o1");
    expect(acks[0]!.failed![0]!.reason).toMatch(/403/);
    expect(acks[0]!.failed![0]!.reason).not.toContain("KEY");
    expect(acks[0]!.failed![0]!.reason.length).toBeLessThanOrEqual(500);
  });

  it("fails a reply with no thread or no text without calling Unipile", async () => {
    const { client, calls } = clientWith(() => new Response("{}", { status: 200 }));
    const { outbox, acks } = fakeOutbox([[item({ threadKey: undefined }), item({ id: "o2", text: "" })]]);
    const r = await runOutbox(outbox, client);
    expect(r).toEqual({ sent: 0, failed: 2 });
    expect(calls).toHaveLength(0);
    expect(acks[0]!.failed!.map((f) => f.id)).toEqual(["o1", "o2"]);
  });

  it("mixes sent and failed in one ack", async () => {
    let n = 0;
    const { client } = clientWith(() => (n++ === 0 ? new Response("{}", { status: 200 }) : new Response("{}", { status: 500 })));
    const { outbox, acks } = fakeOutbox([[item(), item({ id: "o2" })]]);
    await runOutbox(outbox, client);
    expect(acks[0]!.ids).toEqual(["o1"]);
    expect(acks[0]!.failed!.map((f) => f.id)).toEqual(["o2"]);
  });

  it("does not ack when nothing is waiting", async () => {
    const { client } = clientWith(() => new Response("{}", { status: 200 }));
    const { outbox, acks, pull } = fakeOutbox([]);
    expect(await runOutbox(outbox, client)).toEqual({ sent: 0, failed: 0 });
    expect(acks).toEqual([]);
    expect(pull).toHaveBeenCalledTimes(1);
  });

  it("keeps pulling while pages are full, at most 5 rounds", async () => {
    const page = (p: number) => Array.from({ length: 20 }, (_, i) => item({ id: `o${p}-${i}` }));
    const { client } = clientWith(() => new Response("{}", { status: 200 }));
    const { outbox, acks } = fakeOutbox(Array.from({ length: 8 }, (_, p) => page(p)));
    const r = await runOutbox(outbox, client);
    expect(r.sent).toBe(100);
    expect(acks).toHaveLength(5);
  });

  it("rethrows when the ack fails", async () => {
    const { client } = clientWith(() => new Response("{}", { status: 200 }));
    const outbox: HostOutbox = { pull: async () => ({ items: [item()] }), ack: async () => { throw new Error("ack failed"); } };
    await expect(runOutbox(outbox, client)).rejects.toThrow("ack failed");
  });
});
