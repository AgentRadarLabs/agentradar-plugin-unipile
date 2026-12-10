/**
 * Plugin-side handler for a Unipile webhook pushed by the AgentRadar plugin dispatcher: decodes the request,
 * optionally verifies the Unipile signature, and hands new Instagram messages to `ingest`. The delivery and
 * ingest shapes are defined locally (the AgentRadar SDK is not published yet), so this stays a thin adapter.
 *
 * Dedupe is the consumer's job, by `externalId` (the Unipile message id): delivery is at least once, and a
 * Unipile retry arrives as a NEW delivery (new deliveryId) carrying the same event.
 */
import { parseUnipileEvent, inboundFromMessageNew, verifyUnipileSignature } from "../channel/webhook.js";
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
  /** Unipile webhook secret. When empty or absent the signature check is skipped (the dispatcher authenticated the call). */
  signingSecret?: string;
  /** Clock override for the signature tolerance check. */
  now?: () => Date;
}

export type DeliveryOutcome =
  | { status: "ingested"; count: number }
  | { status: "ignored"; reason: "not-post" | "event-type" | "own-or-dropped" | "not-instagram" };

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

  if (typeof deps.signingSecret === "string" && deps.signingSecret !== "") {
    const result = verifyUnipileSignature(
      bytes,
      delivery.headers["unipile-signature"],
      deps.signingSecret,
      deps.now ? { now: deps.now } : {},
    );
    if (!result.ok) throw new Error(`unipile signature check failed: ${result.reason}`);
  }

  const event = parseUnipileEvent(bytes.toString("utf8"));
  if (event === null) throw new Error("not a Unipile event");

  if (event.type !== "message.new") return { status: "ignored", reason: "event-type" };
  if (event.accountProvider !== undefined && event.accountProvider.toLowerCase() !== "instagram") {
    return { status: "ignored", reason: "not-instagram" };
  }
  const inbound = inboundFromMessageNew(event);
  if (inbound === null) return { status: "ignored", reason: "own-or-dropped" };

  await deps.ingest([inbound], { deliveryId: delivery.deliveryId, eventId: event.id });
  return { status: "ingested", count: 1 };
}
