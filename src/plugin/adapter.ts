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
 * An inbound message as the host inbox takes it. The channel id is the host's id for the account (it defaults to
 * the Unipile account id, for callers without a host account), the thread key is the Unipile chat id, and the
 * delivery id is the Unipile message id (a retry of the same event is stored once).
 */
export function toIngestInput(m: InboundMessage, channelId: string = m.accountId): HostIngestInput {
  const text =
    m.text !== undefined && m.text !== ""
      ? m.text
      : m.attachmentsCount > 0
        ? `[${m.attachmentsCount} attachment${m.attachmentsCount === 1 ? "" : "s"}]`
        : "";
  const input: HostIngestInput = {
    channelId,
    deliveryId: m.externalId,
    text,
    from: m.senderId,
    threadKey: m.threadId,
    occurredAt: m.sentAt,
  };
  if (m.isFromMe) input.own = true;
  return input;
}

/** One account of this install, as the host lists it. `fields` holds only the non-secret connect fields. */
export interface HostAccount {
  channelId: string;
  fields: Record<string, string>;
}

/**
 * The install's accounts and their stored keys. `list` is the host's `accounts.list()`; `key` is its
 * `secrets.get(key, { account: channelId })` (one declared field of one account; undefined when not set).
 * `fields.account_id` is the Unipile account id.
 */
export interface HostAccounts {
  list(): Promise<HostAccount[]>;
  key(channelId: string, key: string): Promise<string | undefined>;
}

/**
 * Run one stored-key lookup and turn "no value set" into undefined. The host answers 404 for a field the account
 * has no value for; that is told apart structurally (an error carrying `status === 404`), so no toolkit class is
 * needed here. Every other failure (403 not yours or undeclared, 502 unreadable, a network error) is rethrown.
 */
export async function keyOrUndefined(get: () => Promise<string>): Promise<string | undefined> {
  try {
    return await get();
  } catch (err) {
    if (typeof err === "object" && err !== null && (err as { status?: unknown }).status === 404) return undefined;
    throw err;
  }
}

export interface EndpointWiring {
  ingest(input: HostIngestInput): Promise<HostIngestResult>;
  accounts: HostAccounts;
  warn?(message: string): Promise<void>;
  now?: () => Date;
}

function unipileAccountId(a: HostAccount): string | undefined {
  const id = a.fields["account_id"];
  return typeof id === "string" && id !== "" ? id : undefined;
}

/**
 * Run one pushed delivery through the plugin's handler and into the host inbox. The Unipile account named by the
 * event is matched to one of the install's accounts (by its account_id field); the message is ingested under that
 * account's channel id and the signature is checked with that account's webhook_secret when it has one. An event
 * for an account this install does not have is logged and dropped, not an error. Throws when the delivery should
 * fail (bad signature, not an event, host errors).
 */
export async function handleHostDelivery(d: HostDelivery, wiring: EndpointWiring): Promise<DeliveryOutcome> {
  const channels = new Map<string, string>();
  const outcome = await handleUnipileDelivery(toEndpointDelivery(d), {
    ...(wiring.now ? { now: wiring.now } : {}),
    async resolveAccount(unipileId) {
      const account = (await wiring.accounts.list()).find((a) => unipileAccountId(a) === unipileId);
      if (!account) {
        await wiring.warn?.("a Unipile event came for an account that is not added to this install; skipped");
        return null;
      }
      channels.set(unipileId, account.channelId);
      return { signingSecret: await wiring.accounts.key(account.channelId, "webhook_secret") };
    },
    async ingest(messages) {
      for (const m of messages) {
        const channelId = channels.get(m.accountId);
        if (channelId === undefined) throw new Error("no host account for the message");
        const result = await wiring.ingest(toIngestInput(m, channelId));
        if (result.ingested === false && wiring.warn) {
          // The host's own rules refused it (for example an unknown channel): a retry cannot help, so log it only.
          await wiring.warn(`inbox refused a message: ${result.reason ?? "no reason given"}`);
        }
      }
    },
  });
  return outcome;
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
 * Pull waiting replies, send each with Unipile and acknowledge. A reply's channel id is the host's id for one of
 * the install's accounts: that account gives the Unipile account id (its account_id field) and the API key
 * (`accounts.key(channelId, "api_key")`); `clientFor` builds a client for a key, once per channel per run. The
 * thread key is the Unipile chat id (see toIngestInput). A reply that cannot be sent (no such account, no key, no
 * thread, a Unipile error) is acknowledged as failed with a short reason, never thrown. Only the text is sent
 * (attachments are not supported yet). Up to 5 pages of 20 per run.
 */
export async function runOutbox(
  outbox: HostOutbox,
  accounts: HostAccounts,
  clientFor: (apiKey: string) => UnipileClient,
): Promise<OutboxRunResult> {
  const totals: OutboxRunResult = { sent: 0, failed: 0 };
  let known: HostAccount[] | undefined;
  const senders = new Map<string, { accountId: string; client: UnipileClient } | { error: string }>();

  async function senderFor(channelId: string) {
    const cached = senders.get(channelId);
    if (cached) return cached;
    known ??= await accounts.list();
    const account = known.find((a) => a.channelId === channelId);
    const accountId = account && unipileAccountId(account);
    let entry: { accountId: string; client: UnipileClient } | { error: string };
    if (!account || !accountId) {
      entry = { error: "this account is not set up in the plugin" };
    } else {
      const apiKey = await accounts.key(channelId, "api_key");
      entry = apiKey ? { accountId, client: clientFor(apiKey) } : { error: "the Unipile API key is missing for this account" };
    }
    senders.set(channelId, entry);
    return entry;
  }

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const { items } = await outbox.pull({ limit: PAGE });
    if (items.length === 0) break;
    const ids: string[] = [];
    const failed: Array<{ id: string; reason: string }> = [];
    for (const item of items) {
      const result = await sendItem(senderFor, item);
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

async function sendItem(
  senderFor: (channelId: string) => Promise<{ accountId: string; client: UnipileClient } | { error: string }>,
  item: HostOutboxItem,
): Promise<SendResult> {
  if (item.threadKey === undefined || item.threadKey === "") return { id: item.id, ok: false, error: "no thread to reply in" };
  const sender = await senderFor(item.channelId);
  if ("error" in sender) return { id: item.id, ok: false, error: sender.error };
  return sendOutbound(sender.client, { id: item.id, accountId: sender.accountId, threadId: item.threadKey, text: item.text });
}

function reason(text: string | undefined): string {
  const t = (text ?? "").trim();
  return (t === "" ? "send failed" : t).slice(0, MAX_REASON);
}
