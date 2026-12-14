/**
 * Plugin-side handler for a Unipile webhook pushed by the AgentRadar plugin dispatcher: decodes the request,
 * optionally verifies the Unipile signature, and hands new Instagram messages to `ingest`. The delivery and
 * ingest shapes are defined locally (the AgentRadar SDK is not published yet), so this stays a thin adapter.
 *
 * Dedupe is the consumer's job, by `externalId` (the Unipile message id): delivery is at least once, and a
 * Unipile retry arrives as a NEW delivery (new deliveryId) carrying the same event.
 */
import { parseUnipileEvent, inboundFromMessageNew, accountEventFromEvent, verifyUnipileSignature } from "../channel/webhook.js";
import type { AccountEvent } from "../channel/webhook.js";
import type { InboundMessage } from "../channel/types.js";

/** A pushed request, in the shape given by the AgentRadar plugin dispatcher (header names lower-case). */
export interface EndpointDelivery {
  kind: "endpoint";
  endpoint: string;
  deliveryId: string;
  method: string;
  headers: Record<string, string>;
  /** Base64 of the exact request bytes (needed as-is for the signature check). */
  body: string;
  receivedAt: string;
}

export interface DeliveryDeps {
  ingest(messages: InboundMessage[], meta: { deliveryId: string; eventId: string }): Promise<void>;
  /** Unipile webhook secret the signature is checked with. When empty or absent the check is skipped (the host does not check it, so the plugin's own entry refuses instead). */
  signingSecret?: string;
  /**
   * Called for an account lifecycle event (added, reconnected, status changes) after its signature is checked. These
   * are about accounts that may not be bound yet, so they skip `resolveAccount` and use `signingSecret`.
   */
  onAccountEvent?: (event: AccountEvent) => Promise<void>;
  /**
   * Looks up the Unipile account named in the (still unverified) envelope. Null means the account is not one this
   * install knows: the delivery is ignored. Otherwise its own `signingSecret` (when present and non-empty) is the
   * one the signature is checked with, replacing `signingSecret` above. Called before anything is trusted.
   */
  resolveAccount?: (unipileAccountId: string) => Promise<{ signingSecret?: string | undefined } | null>;
  /** Clock override for the signature tolerance check. */
  now?: () => Date;
}

export type DeliveryOutcome =
  | { status: "ingested"; count: number }
  | { status: "account-event"; kind: AccountEvent["kind"] }
  | { status: "ignored"; reason: "not-post" | "event-type" | "own-or-dropped" | "not-instagram" | "unknown-account" };

/**
 * Handle one pushed delivery. Resolves with the outcome; THROWS when the delivery should fail (bad signature,
 * body that is not a Unipile event, or an ingest error), so the dispatcher can retry or report it.
 */
export async function handleUnipileDelivery(
  delivery: EndpointDelivery,
  deps: DeliveryDeps,
): Promise<DeliveryOutcome> {
  if (delivery.method.toUpperCase() !== "POST") return { status: "ignored", reason: "not-post" };

  const bytes = Buffer.from(delivery.body, "base64");

  // The envelope is parsed first only to learn which account it names (that picks the secret); nothing in it is
  // acted on until the signature has been checked.
  const event = parseUnipileEvent(bytes.toString("utf8"));
  if (event === null) throw new Error("not a Unipile event");

  const accountEvent = accountEventFromEvent(event);

  let secret = deps.signingSecret;
  if (deps.resolveAccount && accountEvent === null) {
    const account = await deps.resolveAccount(event.accountId);
    if (account === null) return { status: "ignored", reason: "unknown-account" };
    secret = account.signingSecret;
  }
  if (typeof secret === "string" && secret !== "") {
    const result = verifyUnipileSignature(bytes, delivery.headers["unipile-signature"], secret, deps.now ? { now: deps.now } : {});
    if (!result.ok) throw new Error(`unipile signature check failed: ${result.reason}`);
  }

  if (accountEvent !== null) {
    await deps.onAccountEvent?.(accountEvent);
    return { status: "account-event", kind: accountEvent.kind };
  }
  if (event.type !== "message.new") return { status: "ignored", reason: "event-type" };
  if (event.accountProvider !== undefined && event.accountProvider.toLowerCase() !== "instagram") {
    return { status: "ignored", reason: "not-instagram" };
  }
  const inbound = inboundFromMessageNew(event);
  if (inbound === null) return { status: "ignored", reason: "own-or-dropped" };

  await deps.ingest([inbound], { deliveryId: delivery.deliveryId, eventId: event.id });
  return { status: "ingested", count: 1 };
}
