/**
 * Glue between the plugin's own logic and the host toolkit, written WITHOUT importing the toolkit so that
 * normal CI can test it. Every shape below is declared here, structurally: the toolkit's objects fit them,
 * and entry.ts (the only file that imports the toolkit) does the wiring.
 */
import { handleUnipileDelivery } from "./endpoint.js";
import type { DeliveryOutcome } from "./endpoint.js";
import { sendOutbound } from "../channel/instagram.js";
import type { InboundMessage, SendResult } from "../channel/types.js";
import type { UnipileClient } from "../unipile/client.js";

/** What the host hands an endpoint handler (only the fields this plugin reads). */
export interface HostDelivery {
  id: string;
  endpoint: string;
  method: string;
  headers: Readonly<Record<string, string>>;
  /** The exact request bytes: the signature is checked against these. */
  rawBody: Uint8Array;
  receivedAt: string;
}

/** The message shape the host's inbox accepts for one inbound message. */
export interface HostIngestInput {
  channelId: string;
  deliveryId: string;
  text: string;
  from: string;
  threadKey?: string;
  oneToOne?: boolean;
  own?: boolean;
  occurredAt?: string;
}

export interface HostIngestResult {
  ok: true;
  duplicate?: boolean;
  ingested?: false;
  reason?: string;
}

/** One waiting reply, as the host's outbox hands it over. */
export interface HostOutboxItem {
  id: string;
  channelId: string;
  threadKey?: string | undefined;
  text: string;
  attachments?: readonly unknown[];
}

export interface HostOutbox {
  pull(input?: { limit?: number }): Promise<{ items: HostOutboxItem[] }>;
  ack(input: { ids: string[]; failed?: Array<{ id: string; reason: string }> }): Promise<void>;
}

/** Host delivery -> the plugin's own delivery shape (body as base64 of the exact bytes). */
export function toEndpointDelivery(d: HostDelivery) {
  return {
    kind: "endpoint" as const,
    endpoint: d.endpoint,
    deliveryId: d.id,
    method: d.method,
    headers: { ...d.headers },
    body: Buffer.from(d.rawBody).toString("base64"),
    receivedAt: d.receivedAt,
  };
}

/**
 * An inbound message as the host inbox takes it. The channel id is the Unipile account id (so a reply can find
 * its account again), the thread key is the Unipile chat id, and the delivery id is the Unipile message id (a
 * retry of the same event is stored once).
 */
export function toIngestInput(m: InboundMessage): HostIngestInput {
  const text =
    m.text !== undefined && m.text !== ""
      ? m.text
      : m.attachmentsCount > 0
        ? `[${m.attachmentsCount} attachment${m.attachmentsCount === 1 ? "" : "s"}]`
        : "";
  const input: HostIngestInput = {
    channelId: m.accountId,
    deliveryId: m.externalId,
    text,
    from: m.senderId,
    threadKey: m.threadId,
    occurredAt: m.sentAt,
  };
  if (m.isFromMe) input.own = true;
  return input;
}

export interface EndpointWiring {
  ingest(input: HostIngestInput): Promise<HostIngestResult>;
  warn?(message: string): Promise<void>;
  signingSecret?: string | undefined;
  now?: () => Date;
}

/** Run one pushed delivery through the plugin's handler and into the host inbox. Throws when the delivery should fail. */
export async function handleHostDelivery(d: HostDelivery, wiring: EndpointWiring): Promise<DeliveryOutcome> {
  return handleUnipileDelivery(toEndpointDelivery(d), {
    ...(wiring.signingSecret !== undefined ? { signingSecret: wiring.signingSecret } : {}),
    ...(wiring.now ? { now: wiring.now } : {}),
    async ingest(messages) {
      for (const m of messages) {
        const result = await wiring.ingest(toIngestInput(m));
        if (result.ingested === false && wiring.warn) {
          // The host's own rules refused it (for example an unknown channel): a retry cannot help, so log it only.
          await wiring.warn(`inbox refused a message: ${result.reason ?? "no reason given"}`);
        }
      }
    },
  });
}

/** A `fetch` for UnipileClient that goes through the host's checked fetch (which takes the address as a string). */
export function clientFetch(hostFetch: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return hostFetch(url, init);
  }) as typeof fetch;
}

const MAX_REASON = 500;
const PAGE = 20;
const MAX_ROUNDS = 5;

export interface OutboxRunResult {
  sent: number;
  failed: number;
}

/**
 * Pull waiting replies, send each with Unipile and acknowledge. The channel id of a reply is the Unipile account
 * id and its thread key the Unipile chat id (see toIngestInput). A reply that cannot be sent is acknowledged as
 * failed with a short reason; a missing thread key or empty text never reaches Unipile. Only the text is sent
 * (attachments are not supported yet). Up to 5 pages of 20 per run.
 */
export async function runOutbox(outbox: HostOutbox, client: UnipileClient): Promise<OutboxRunResult> {
  const totals: OutboxRunResult = { sent: 0, failed: 0 };
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const { items } = await outbox.pull({ limit: PAGE });
    if (items.length === 0) break;
    const ids: string[] = [];
    const failed: Array<{ id: string; reason: string }> = [];
    for (const item of items) {
      const result = await sendItem(client, item);
      if (result.ok) ids.push(item.id);
      else failed.push({ id: item.id, reason: reason(result.error) });
    }
    totals.sent += ids.length;
    totals.failed += failed.length;
    await outbox.ack(failed.length > 0 ? { ids, failed } : { ids });
    if (items.length < PAGE) break;
  }
  return totals;
}

async function sendItem(client: UnipileClient, item: HostOutboxItem): Promise<SendResult> {
  if (item.threadKey === undefined || item.threadKey === "") return { id: item.id, ok: false, error: "no thread to reply in" };
  return sendOutbound(client, { id: item.id, accountId: item.channelId, threadId: item.threadKey, text: item.text });
}

function reason(text: string | undefined): string {
  const t = (text ?? "").trim();
  return (t === "" ? "send failed" : t).slice(0, MAX_REASON);
}
