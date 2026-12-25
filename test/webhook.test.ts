import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { accountEventFromEvent, inboundFromMessageNew, parseUnipileEvent, verifyUnipileSignature } from "../src/channel/webhook.js";
import type { UnipileMessage } from "../src/index.js";

const SECRET = "whsec_test_secret";
const T = 1710662400;
const NOW = () => new Date(T * 1000);
const BODY = JSON.stringify({ id: "evt_1", type: "message.new", account_id: "acc_1", payload: { x: "é" } });

function sign(t: number | string, body: Uint8Array | string, secret = SECRET): string {
  return createHmac("sha256", secret).update(`${t}.`).update(body).digest("hex");
}

function msg(over: Partial<UnipileMessage> = {}): UnipileMessage {
  return {
    object: "Message",
    id: "m1",
    chat_id: "chat_1",
    sender_id: "user_a",
    provider: "instagram",
    text: "hello",
    timestamp: "2026-03-01T10:00:00Z",
    is_sender: false,
    is_deleted: false,
    is_seen: false,
    is_delivered: true,
    ...over,
  };
}

function event(type: string, payload: unknown, accountId = "acc_1"): string {
  return JSON.stringify({ id: "evt_1", type, account_id: accountId, payload, extra: true });
}

describe("verifyUnipileSignature", () => {
  it("accepts a valid signature over a string body", () => {
    const header = `t=${T},v0=${sign(T, BODY)}`;
    expect(verifyUnipileSignature(BODY, header, SECRET, { now: NOW })).toEqual({ ok: true, timestamp: T });
  });

  it("accepts a valid signature over a Uint8Array body", () => {
    const bytes = new TextEncoder().encode(BODY);
    const header = `t=${T},v0=${sign(T, bytes)}`;
    expect(verifyUnipileSignature(bytes, header, SECRET, { now: NOW })).toEqual({ ok: true, timestamp: T });
  });

  it("accepts when any of several v0 entries matches, ignoring unknown keys and whitespace", () => {
    const header = ` t=${T} , v0=${"0".repeat(64)} , foo=bar , v0=${sign(T, BODY)} `;
    expect(verifyUnipileSignature(BODY, header, SECRET, { now: NOW })).toEqual({ ok: true, timestamp: T });
  });

  it("reports a missing header", () => {
    expect(verifyUnipileSignature(BODY, undefined, SECRET, { now: NOW })).toEqual({ ok: false, reason: "missing" });
    expect(verifyUnipileSignature(BODY, "  ", SECRET, { now: NOW })).toEqual({ ok: false, reason: "missing" });
  });

  it("reports a malformed header", () => {
    const sig = sign(T, BODY);
    for (const header of ["garbage", `v0=${sig}`, `t=${T}`, `t=abc,v0=${sig}`, `t=${T},v0=`]) {
      expect(verifyUnipileSignature(BODY, header, SECRET, { now: NOW })).toEqual({ ok: false, reason: "malformed" });
    }
  });

  it("rejects a wrong secret without leaking it", () => {
    const header = `t=${T},v0=${sign(T, BODY, "other")}`;
    const result = verifyUnipileSignature(BODY, header, SECRET, { now: NOW });
    expect(result).toEqual({ ok: false, reason: "mismatch" });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("rejects a body changed by one byte", () => {
    const header = `t=${T},v0=${sign(T, BODY)}`;
    const bytes = new TextEncoder().encode(BODY);
    bytes[bytes.length - 2] = (bytes[bytes.length - 2] ?? 0) ^ 1;
    expect(verifyUnipileSignature(bytes, header, SECRET, { now: NOW })).toEqual({ ok: false, reason: "mismatch" });
  });

  it("rejects a signature bound to another timestamp", () => {
    const header = `t=${T + 1},v0=${sign(T, BODY)}`;
    expect(verifyUnipileSignature(BODY, header, SECRET, { now: NOW })).toEqual({ ok: false, reason: "mismatch" });
  });

  it("rejects stale timestamps in both directions and honours the tolerance", () => {
    const old = T - 301;
    const future = T + 301;
    expect(verifyUnipileSignature(BODY, `t=${old},v0=${sign(old, BODY)}`, SECRET, { now: NOW })).toEqual({
      ok: false,
      reason: "stale",
    });
    expect(verifyUnipileSignature(BODY, `t=${future},v0=${sign(future, BODY)}`, SECRET, { now: NOW })).toEqual({
      ok: false,
      reason: "stale",
    });
    const edge = T - 300;
    expect(verifyUnipileSignature(BODY, `t=${edge},v0=${sign(edge, BODY)}`, SECRET, { now: NOW }).ok).toBe(true);
    expect(
      verifyUnipileSignature(BODY, `t=${old},v0=${sign(old, BODY)}`, SECRET, { now: NOW, toleranceSeconds: 600 }).ok,
    ).toBe(true);
  });

  it("treats a signature of the wrong length as a mismatch", () => {
    const sig = sign(T, BODY);
    for (const v0 of [sig.slice(0, 10), `${sig}00`, "zz"]) {
      expect(verifyUnipileSignature(BODY, `t=${T},v0=${v0}`, SECRET, { now: NOW })).toEqual({
        ok: false,
        reason: "mismatch",
      });
    }
  });
});

describe("parseUnipileEvent", () => {
  it("returns the envelope fields", () => {
    expect(parseUnipileEvent(event("message.new", { a: 1 }))).toEqual({
      id: "evt_1",
      type: "message.new",
      accountId: "acc_1",
      payload: { a: 1 },
    });
  });

  it("returns null for invalid JSON and missing fields", () => {
    expect(parseUnipileEvent("{nope")).toBeNull();
    expect(parseUnipileEvent("[]")).toBeNull();
    expect(parseUnipileEvent("null")).toBeNull();
    expect(parseUnipileEvent(JSON.stringify({ type: "message.new", account_id: "a", payload: {} }))).toBeNull();
    expect(parseUnipileEvent(JSON.stringify({ id: "e", account_id: "a", payload: {} }))).toBeNull();
    expect(parseUnipileEvent(JSON.stringify({ id: "e", type: "message.new", payload: {} }))).toBeNull();
  });

  it("takes an account event with no payload as an empty one, and refuses any other event without one", () => {
    expect(parseUnipileEvent(JSON.stringify({ id: "e", type: "account.status.disconnected", account_id: "a" }))?.payload).toEqual({});
    expect(parseUnipileEvent(JSON.stringify({ id: "e", type: "message.new", account_id: "a" }))).toBeNull();
  });
});

describe("inboundFromMessageNew", () => {
  it("maps a message.new delivery using the envelope's account id", () => {
    const parsed = parseUnipileEvent(event("message.new", msg(), "acc_env"));
    expect(parsed).not.toBeNull();
    expect(inboundFromMessageNew(parsed!)).toEqual({
      externalId: "m1",
      threadId: "chat_1",
      accountId: "acc_env",
      senderId: "user_a",
      isFromMe: false,
      attachmentsCount: 0,
      sentAt: "2026-03-01T10:00:00.000Z",
      text: "hello",
    });
  });

  it("marks a message the account itself sent", () => {
    const parsed = parseUnipileEvent(event("message.new", msg({ is_sender: true })));
    expect(inboundFromMessageNew(parsed!)).toMatchObject({ isFromMe: true, text: "hello" });
  });

  it("ignores other event types", () => {
    const parsed = parseUnipileEvent(event("message.read", msg()));
    expect(inboundFromMessageNew(parsed!)).toBeNull();
  });

  it("ignores deleted, hidden and event messages", () => {
    for (const over of [{ is_deleted: true }, { is_hidden: true }, { is_event: true, event_type: "reaction" }]) {
      expect(inboundFromMessageNew(parseUnipileEvent(event("message.new", msg(over)))!)).toBeNull();
    }
  });

  it("ignores a payload that is not a message", () => {
    expect(inboundFromMessageNew(parseUnipileEvent(event("message.new", "oops"))!)).toBeNull();
    expect(inboundFromMessageNew(parseUnipileEvent(event("message.new", {}))!)).toBeNull();
  });

  it("reads account_provider into the envelope, strings only", () => {
    const withProvider = JSON.stringify({ id: "e", type: "t", account_id: "a", account_provider: "INSTAGRAM", payload: {} });
    const nonString = JSON.stringify({ id: "e", type: "t", account_id: "a", account_provider: 5, payload: {} });
    expect(parseUnipileEvent(withProvider)?.accountProvider).toBe("INSTAGRAM");
    expect(parseUnipileEvent(nonString)).not.toHaveProperty("accountProvider");
  });

  it("drops messages of another provider, matches instagram case-insensitively, accepts an absent provider", () => {
    const mk = (provider?: string) =>
      inboundFromMessageNew({
        id: "e",
        type: "message.new",
        accountId: "acc_1",
        ...(provider === undefined ? {} : { accountProvider: provider }),
        payload: msg(),
      });
    expect(mk("LINKEDIN")).toBeNull();
    expect(mk("WHATSAPP")).toBeNull();
    expect(mk("INSTAGRAM")?.externalId).toBe("m1");
    expect(mk("instagram")?.externalId).toBe("m1");
    expect(mk(undefined)?.externalId).toBe("m1");
  });
});

describe("accountEventFromEvent", () => {
  const ev = (type: string, payload: unknown, over: Record<string, unknown> = {}) =>
    parseUnipileEvent(JSON.stringify({ id: "e", type, account_id: "acc_1", account_provider: "INSTAGRAM", account_name: "shop", payload, ...over }))!;

  it("maps the account event types, taking the id and name from the envelope and the state from the payload", () => {
    expect(accountEventFromEvent(ev("account.add", { account: { id: "acc_1" }, state: "st_1" }))).toEqual({ kind: "added", accountId: "acc_1", label: "shop", state: "st_1" });
    expect(accountEventFromEvent(ev("account.reconnect", {}))).toEqual({ kind: "reconnected", accountId: "acc_1", label: "shop" });
    expect(accountEventFromEvent(ev("account.status.disconnected", { timestamp: "t" }))?.kind).toBe("disconnected");
    expect(accountEventFromEvent(ev("account.status.errored", { timestamp: "t", reason: "provider" }))?.kind).toBe("errored");
    expect(accountEventFromEvent(ev("account.status.running", { timestamp: "t" }))?.kind).toBe("running");
  });
  it("leaves out an empty state and a missing name", () => {
    const out = accountEventFromEvent(ev("account.add", { state: "" }, { account_name: undefined }));
    expect(out).toEqual({ kind: "added", accountId: "acc_1" });
  });
  it("is null for other event types and for another provider, and keeps an absent provider", () => {
    expect(accountEventFromEvent(ev("message.new", {}))).toBeNull();
    expect(accountEventFromEvent(ev("account.add", {}, { account_provider: "LINKEDIN" }))).toBeNull();
    expect(accountEventFromEvent(ev("account.add", {}, { account_provider: undefined }))?.kind).toBe("added");
  });
});
