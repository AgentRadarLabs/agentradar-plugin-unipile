/**
 * Unipile API v2 webhook helpers: verify the `unipile-signature` header, parse the event envelope and map
 * message.new deliveries to the plugin's inbound shape. Pure functions, no I/O, no SDK dependency.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { UnipileMessage } from "../unipile/client.js";
import { toInbound } from "./instagram.js";
import type { InboundMessage } from "./types.js";

const DEFAULT_TOLERANCE_SECONDS = 300;

export type SignatureResult =
  | { ok: true; timestamp: number }
  | { ok: false; reason: "missing" | "malformed" | "stale" | "mismatch" };

export interface VerifyOptions {
  /** Clock override for tests. */
  now?: () => Date;
  /** Max allowed |now - timestamp| in seconds, both directions. Default 300. */
  toleranceSeconds?: number;
}

/** The envelope of a webhook delivery; payload is event-specific. */
export interface UnipileEvent {
  id: string;
  type: string;
  accountId: string;
  /** The envelope's `account_provider` (e.g. "INSTAGRAM", "LINKEDIN"), when present as a string. */
  accountProvider?: string;
  /** The envelope's `account_name`, when present as a string. */
  accountName?: string;
  payload: unknown;
}

/** Unipile v2 account event types (developer.unipile.com, webhook event types). */
export const UNIPILE_ACCOUNT_EVENTS = {
  added: "account.add",
  reconnected: "account.reconnect",
  disconnected: "account.status.disconnected",
  errored: "account.status.errored",
  running: "account.status.running",
} as const;

export type AccountEventKind = keyof typeof UNIPILE_ACCOUNT_EVENTS;

/** An account lifecycle event. `state` is only on added / reconnected, and only when the hosted link carried one. */
export interface AccountEvent {
  kind: AccountEventKind;
  accountId: string;
  label?: string;
  state?: string;
}

/**
 * Check the `unipile-signature` header (`t=<unix seconds>,v0=<hex>[,v0=<hex>...]`): v0 is the hex HMAC-SHA256
 * of `${t}.` followed by the raw body bytes, keyed with the webhook secret. Accepts if any v0 matches.
 * Pass the body exactly as received, before any JSON parsing. Never returns or throws the secret.
 */
export function verifyUnipileSignature(
  rawBody: Uint8Array | string,
  signatureHeader: string | undefined,
  secret: string,
  opts: VerifyOptions = {},
): SignatureResult {
  if (signatureHeader === undefined || signatureHeader.trim() === "") return { ok: false, reason: "missing" };

  let t: string | undefined;
  const candidates: string[] = [];
  for (const part of signatureHeader.split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t" && t === undefined) t = value;
    else if (key === "v0" && value !== "") candidates.push(value.toLowerCase());
  }
  if (t === undefined || !/^\d{1,15}$/.test(t) || candidates.length === 0) return { ok: false, reason: "malformed" };
  const timestamp = Number(t);

  const nowSeconds = (opts.now ?? (() => new Date()))().getTime() / 1000;
  const tolerance = opts.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (Math.abs(nowSeconds - timestamp) > tolerance) return { ok: false, reason: "stale" };

  const body = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;
  const expected = Buffer.from(
    createHmac("sha256", secret).update(`${t}.`).update(body).digest("hex"),
    "utf8",
  );
  let matched = false;
  for (const candidate of candidates) {
    const given = Buffer.from(candidate, "utf8");
    // timingSafeEqual throws on unequal lengths: a wrong length is simply a mismatch.
    if (given.length === expected.length && timingSafeEqual(given, expected)) matched = true;
  }
  return matched ? { ok: true, timestamp } : { ok: false, reason: "mismatch" };
}

/** Parse a delivery body into its envelope. Null for invalid JSON or missing id / type / account_id, or a missing payload on a non-account event (an account event without one gets `{}`). */
export function parseUnipileEvent(body: string): UnipileEvent | null {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) return null;
  const { id, type, account_id: accountId, account_provider: accountProvider, account_name: accountName, payload } = json as Record<
    string,
    unknown
  >;
  if (typeof id !== "string" || id === "") return null;
  if (typeof type !== "string" || type === "") return null;
  if (typeof accountId !== "string" || accountId === "") return null;
  // Account events may come without a payload (read as empty); any other event needs one.
  if ((payload === undefined || payload === null) && !type.startsWith("account.")) return null;
  const event: UnipileEvent = { id, type, accountId, payload: payload ?? {} };
  if (typeof accountProvider === "string") event.accountProvider = accountProvider;
  if (typeof accountName === "string" && accountName !== "") event.accountName = accountName;
  return event;
}

/**
 * Map an account event (added, reconnected, status disconnected / errored / running) of an Instagram account.
 * Null for any other event type or provider. The account is named by the envelope's `account_id`; `state` sits
 * in the payload.
 */
export function accountEventFromEvent(event: UnipileEvent): AccountEvent | null {
  const kind = (Object.keys(UNIPILE_ACCOUNT_EVENTS) as AccountEventKind[]).find((k) => UNIPILE_ACCOUNT_EVENTS[k] === event.type);
  if (kind === undefined) return null;
  if (event.accountProvider !== undefined && event.accountProvider.toLowerCase() !== "instagram") return null;
  const out: AccountEvent = { kind, accountId: event.accountId };
  if (event.accountName !== undefined) out.label = event.accountName;
  const state = (event.payload as { state?: unknown } | null)?.state;
  if (typeof state === "string" && state !== "") out.state = state;
  return out;
}

/**
 * Map a message.new event to an inbound message. Null for other event types, messages toInbound drops
 * (deleted, hidden, reactions) and accounts of another provider (a company's Unipile key can also hold LinkedIn or
 * WhatsApp accounts). A missing provider is accepted. A message the account itself sent (from the Instagram app, or a
 * reply of ours: both fire message.new) comes through with `isFromMe`; the host knows its own replies again.
 */
export function inboundFromMessageNew(event: UnipileEvent): InboundMessage | null {
  if (event.type !== "message.new") return null;
  if (event.accountProvider !== undefined && event.accountProvider.toLowerCase() !== "instagram") return null;
  const message = event.payload;
  if (typeof message !== "object" || message === null) return null;
  const m = message as UnipileMessage;
  if (typeof m.id !== "string" || typeof m.chat_id !== "string" || typeof m.timestamp !== "string") return null;
  return toInbound(event.accountId, m);
}
