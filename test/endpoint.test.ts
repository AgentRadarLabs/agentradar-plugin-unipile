import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { handleUnipileDelivery } from "../src/plugin/endpoint.js";
import type { EndpointDelivery } from "../src/plugin/endpoint.js";
import type { UnipileMessage } from "../src/index.js";

const SECRET = "whsec_test_secret";
const T = 1710662400;
const NOW = () => new Date(T * 1000);

function msg(over: Partial<UnipileMessage> = {}): UnipileMessage {
  return {
    object: "Message",
    id: "m1",
    chat_id: "chat_1",
    sender_id: "user_a",
    provider: "instagram",
    text: "héllo",
    timestamp: "2026-03-01T10:00:00Z",
    is_sender: false,
    is_deleted: false,
    is_seen: false,
    is_delivered: true,
    ...over,
  };
}

function envelope(over: Record<string, unknown> = {}): string {
  return JSON.stringify({ id: "evt_1", type: "message.new", account_id: "acc_1", payload: msg(), ...over });
}

function delivery(body: string, over: Partial<EndpointDelivery> = {}): EndpointDelivery {
  return {
    kind: "endpoint",
    endpoint: "unipile",
    deliveryId: "dlv_1",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: Buffer.from(body, "utf8").toString("base64"),
    receivedAt: "2026-03-01T10:00:01Z",
    ...over,
  };
}

function sign(body: string, secret = SECRET): string {
  return `t=${T},v0=${createHmac("sha256", secret).update(`${T}.`).update(body).digest("hex")}`;
}

function deps(over: Record<string, unknown> = {}) {
  const ingest = vi.fn(async () => {});
  return { ingest, deps: { ingest, ...over } };
}

describe("handleUnipileDelivery", () => {
  it("ingests a message.new delivery with the mapped message and meta", async () => {
    const { ingest, deps: d } = deps();
    const out = await handleUnipileDelivery(delivery(envelope()), d);
    expect(out).toEqual({ status: "ingested", count: 1 });
    expect(ingest).toHaveBeenCalledTimes(1);
    expect(ingest).toHaveBeenCalledWith(
      [
        {
          externalId: "m1",
          threadId: "chat_1",
          accountId: "acc_1",
          senderId: "user_a",
          isFromMe: false,
          text: "héllo",
          attachmentsCount: 0,
          sentAt: "2026-03-01T10:00:00.000Z",
        },
      ],
      { deliveryId: "dlv_1", eventId: "evt_1" },
    );
  });

  it("accepts a valid signature", async () => {
    const body = envelope();
    const { ingest, deps: d } = deps({ signingSecret: SECRET, now: NOW });
    const out = await handleUnipileDelivery(delivery(body, { headers: { "unipile-signature": sign(body) } }), d);
    expect(out).toEqual({ status: "ingested", count: 1 });
    expect(ingest).toHaveBeenCalledTimes(1);
  });

  it("throws on a bad signature without ingesting and without leaking the secret or body", async () => {
    const body = envelope();
    const { ingest, deps: d } = deps({ signingSecret: SECRET, now: NOW });
    const bad = delivery(body, { headers: { "unipile-signature": sign(body, "other_secret") } });
    const err = await handleUnipileDelivery(bad, d).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("unipile signature check failed: mismatch");
    expect((err as Error).message).not.toContain(SECRET);
    expect((err as Error).message).not.toContain("evt_1");
    expect(ingest).not.toHaveBeenCalled();
  });

  it("throws when the signature header is missing and a secret is set", async () => {
    const { ingest, deps: d } = deps({ signingSecret: SECRET, now: NOW });
    await expect(handleUnipileDelivery(delivery(envelope()), d)).rejects.toThrow(
      "unipile signature check failed: missing",
    );
    expect(ingest).not.toHaveBeenCalled();
  });

  it("skips verification when there is no secret (or an empty one)", async () => {
    for (const signingSecret of [undefined, ""]) {
      const { ingest, deps: d } = deps({ signingSecret });
      const out = await handleUnipileDelivery(
        delivery(envelope(), { headers: { "unipile-signature": "garbage" } }),
        d,
      );
      expect(out).toEqual({ status: "ingested", count: 1 });
      expect(ingest).toHaveBeenCalledTimes(1);
    }
  });

  it("ignores non-POST requests, case-insensitively", async () => {
    const { ingest, deps: d } = deps();
    expect(await handleUnipileDelivery(delivery(envelope(), { method: "GET" }), d)).toEqual({
      status: "ignored",
      reason: "not-post",
    });
    expect((await handleUnipileDelivery(delivery(envelope(), { method: "post" }), d)).status).toBe("ingested");
    expect(ingest).toHaveBeenCalledTimes(1);
  });

  it("ignores events other than message.new", async () => {
    const { ingest, deps: d } = deps();
    const out = await handleUnipileDelivery(delivery(envelope({ type: "message.read" })), d);
    expect(out).toEqual({ status: "ignored", reason: "event-type" });
    expect(ingest).not.toHaveBeenCalled();
  });

  it("ignores our own sends", async () => {
    const { ingest, deps: d } = deps();
    const out = await handleUnipileDelivery(delivery(envelope({ payload: msg({ is_sender: true }) })), d);
    expect(out).toEqual({ status: "ignored", reason: "own-or-dropped" });
    expect(ingest).not.toHaveBeenCalled();
  });

  it("ignores messages of another provider", async () => {
    const { ingest, deps: d } = deps();
    const out = await handleUnipileDelivery(delivery(envelope({ account_provider: "LINKEDIN" })), d);
    expect(out).toEqual({ status: "ignored", reason: "not-instagram" });
    expect(ingest).not.toHaveBeenCalled();
  });

  it("accepts INSTAGRAM and an absent provider", async () => {
    const { ingest, deps: d } = deps();
    expect((await handleUnipileDelivery(delivery(envelope({ account_provider: "INSTAGRAM" })), d)).status).toBe(
      "ingested",
    );
    expect((await handleUnipileDelivery(delivery(envelope()), d)).status).toBe("ingested");
    expect(ingest).toHaveBeenCalledTimes(2);
  });

  it("throws when the body is not JSON or not a Unipile event", async () => {
    const { ingest, deps: d } = deps();
    await expect(handleUnipileDelivery(delivery("{not json"), d)).rejects.toThrow("not a Unipile event");
    await expect(handleUnipileDelivery(delivery(JSON.stringify({ hello: 1 })), d)).rejects.toThrow(
      "not a Unipile event",
    );
    expect(ingest).not.toHaveBeenCalled();
  });

  it("propagates ingest errors", async () => {
    const ingest = vi.fn(async () => {
      throw new Error("inbox down");
    });
    await expect(handleUnipileDelivery(delivery(envelope()), { ingest })).rejects.toThrow("inbox down");
  });
});

describe("handleUnipileDelivery account events", () => {
  const accountBody = (type: string) => envelope({ type, account_provider: "INSTAGRAM", payload: { state: "st_1" } });

  it("hands an account event to onAccountEvent after the signature check, skipping resolveAccount", async () => {
    const onAccountEvent = vi.fn(async () => {});
    const resolveAccount = vi.fn(async () => null);
    const { ingest, deps: d } = deps({ signingSecret: SECRET, now: NOW, onAccountEvent, resolveAccount });
    const body = accountBody("account.add");
    const out = await handleUnipileDelivery(delivery(body, { headers: { "unipile-signature": sign(body) } }), d as never);
    expect(out).toEqual({ status: "account-event", kind: "added" });
    expect(onAccountEvent).toHaveBeenCalledWith({ kind: "added", accountId: "acc_1", state: "st_1" });
    expect(resolveAccount).not.toHaveBeenCalled();
    expect(ingest).not.toHaveBeenCalled();
  });

  it("throws on a bad signature without calling onAccountEvent", async () => {
    const onAccountEvent = vi.fn(async () => {});
    const { deps: d } = deps({ signingSecret: SECRET, now: NOW, onAccountEvent });
    const body = accountBody("account.status.errored");
    await expect(handleUnipileDelivery(delivery(body, { headers: { "unipile-signature": sign(body, "nope") } }), d as never)).rejects.toThrow(/signature/);
    expect(onAccountEvent).not.toHaveBeenCalled();
  });
});
