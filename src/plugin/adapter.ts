/**
 * Glue between the plugin's own logic and the host toolkit, written WITHOUT importing the toolkit so that
 * normal CI can test it. Every shape below is declared here, structurally: the toolkit's objects fit them,
 * and entry.ts (the only file that imports the toolkit) does the wiring.
 */
import { handleUnipileDelivery } from "./endpoint.js";
import type { DeliveryOutcome } from "./endpoint.js";
import { sendOutbound } from "../channel/instagram.js";
import { cleanName, userName } from "../channel/name.js";
import type { AccountEvent } from "../channel/webhook.js";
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
  /** The sender's name, 1 to 80 characters: shown to the human who approves a new sender. */
  fromName?: string;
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
  if (m.senderName !== undefined) input.fromName = m.senderName;
  if (m.isFromMe) input.own = true;
  return input;
}

/** The developer secrets the manifest declares. */
export const SECRET_API_KEY = "UNIPILE_API_KEY";
export const SECRET_WEBHOOK_SECRET = "UNIPILE_WEBHOOK_SECRET";

/** One Unipile account bound to this install's company, as the host lists it. */
export interface HostAccount {
  externalAccountId: string;
  label?: string | undefined;
}

/**
 * The company's bound accounts. `list` is the host's `accounts.list()`, `bind` its `accounts.bind` (`state` is the
 * value the server issued for the install, echoed by Unipile in the account-added event), `setStatus` the host's
 * "Needs reconnect" surface. The channel id the inbox and outbox use for an account is its Unipile account id.
 */
export interface HostAccounts {
  list(): Promise<HostAccount[]>;
  bind(input: { externalAccountId: string; label?: string; state?: string }): Promise<void>;
  setStatus(input: { externalAccountId: string; status: "ok" | "needs_reconnect" }): Promise<void>;
}

/** True when `bind` was refused because the id is already bound to another company (an error with `status` 409). */
export function isBindRefused(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { status?: unknown }).status === 409;
}

export interface EndpointWiring {
  ingest(input: HostIngestInput): Promise<HostIngestResult>;
  accounts: HostAccounts;
  /** The developer's Unipile webhook secret (UNIPILE_WEBHOOK_SECRET). Without it every delivery is refused. */
  webhookSecret: string | undefined;
  warn?(message: string): Promise<void>;
  /** A client with a short timeout, asked for only when a message carries no sender name. */
  lookupClient?(): Promise<UnipileClient | undefined>;
  now?: () => Date;
}

/**
 * Handle one account lifecycle event. Added with a `state`: bind the account to the install's company with it, or, when it is already bound (a
 * redelivery or a second sign-in), mark it working; a refusal because another company holds the id is logged and dropped, a retry cannot help). Added without a
 * `state`: nothing to bind with, skipped with a warning. Disconnected or errored: the account shows "Needs
 * reconnect"; running and reconnected clear it. Status changes only touch accounts that are bound.
 */
export async function handleAccountEvent(event: AccountEvent, wiring: Pick<EndpointWiring, "accounts" | "warn">): Promise<void> {
  const { accounts, warn } = wiring;
  const externalAccountId = event.accountId;
  if (event.kind === "added") {
    if (event.state === undefined) {
      await warn?.("a Unipile account was added without a state value; not bound");
      return;
    }
    // Already bound to this company: a redelivered event (its single-use state is spent) or a fresh sign-in of the
    // same account through Connect. Either way it works now, so clear any "Needs reconnect" instead of binding again.
    if ((await accounts.list()).some((a) => a.externalAccountId === externalAccountId)) {
      await accounts.setStatus({ externalAccountId, status: "ok" });
      return;
    }
    try {
      await accounts.bind({ externalAccountId, ...(event.label !== undefined ? { label: event.label } : {}), state: event.state });
    } catch (err) {
      if (!isBindRefused(err)) throw err;
      await warn?.("a Unipile account could not be bound: it is already bound to another company");
    }
    return;
  }
  if (!(await accounts.list()).some((a) => a.externalAccountId === externalAccountId)) return;
  if (event.kind === "disconnected" || event.kind === "errored") {
    await accounts.setStatus({ externalAccountId, status: "needs_reconnect" });
  } else {
    await accounts.setStatus({ externalAccountId, status: "ok" });
  }
}

/**
 * The sender's name from their 1:1 chat, one GET. Best effort: any failure, a group chat or no key means no name, and
 * the message goes on without it.
 */
async function lookupSenderName(m: InboundMessage, wiring: Pick<EndpointWiring, "lookupClient" | "warn">): Promise<string | undefined> {
  try {
    const client = await wiring.lookupClient?.();
    if (client === undefined) return undefined;
    const chat = await client.getChat(m.accountId, m.threadId);
    if (chat?.is_1to1 !== true) return undefined;
    return userName(chat.user) ?? cleanName(chat.name);
  } catch {
    await wiring.warn?.("the sender's name could not be looked up; the message goes on without it").catch(() => {});
    return undefined;
  }
}

/**
 * Run one pushed delivery through the plugin's handler and into the host inbox. The signature is checked with the
 * developer's webhook secret (a delivery is refused when it is not set). A message is ingested under the Unipile
 * account id as channel id, only when that account is bound to the company; an event for any other account is
 * logged and dropped, not an error. Account events bind or flag accounts (see handleAccountEvent). Throws when the
 * delivery should fail (bad signature, not an event, host errors).
 */
export async function handleHostDelivery(d: HostDelivery, wiring: EndpointWiring): Promise<DeliveryOutcome> {
  const signingSecret = wiring.webhookSecret;
  if (signingSecret === undefined || signingSecret === "") throw new Error(`${SECRET_WEBHOOK_SECRET} is not set for this plugin`);
  return handleUnipileDelivery(toEndpointDelivery(d), {
    ...(wiring.now ? { now: wiring.now } : {}),
    signingSecret,
    onAccountEvent: (event) => handleAccountEvent(event, wiring),
    async resolveAccount(unipileId) {
      if (!(await wiring.accounts.list()).some((a) => a.externalAccountId === unipileId)) {
        await wiring.warn?.("a Unipile event came for an account that is not bound to this company; skipped");
        return null;
      }
      return { signingSecret };
    },
    async ingest(messages) {
      for (const m of messages) {
        // The chat names the other person, so an own message is never looked up.
        const senderName = m.senderName ?? (m.isFromMe ? undefined : await lookupSenderName(m, wiring));
        const result = await wiring.ingest(toIngestInput(senderName === undefined ? m : { ...m, senderName }));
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
/** No new reply is pulled once a run is this old: a 9 s send then still ends inside the 30 s function limit. */
const PULL_BUDGET_MS = 15_000;

export interface OutboxRunResult {
  sent: number;
  failed: number;
}

/**
 * Pull one waiting reply, send it with Unipile and acknowledge it at once, until none is left or 15 s have passed, so
 * a run cut off by the function timeout has reported everything it sent. A reply's channel id is the Unipile account id;
 * it must be one of the company's bound accounts. `client` is built from the developer's key (undefined when the key is
 * not set: nothing is pulled, so replies stay queued). The thread key is the Unipile chat id (see toIngestInput). A
 * reply that cannot be sent (account not bound, no thread, a Unipile error) is acknowledged as failed with a short
 * reason, never thrown. An ack that fails is tried once more; if that fails too the run stops with its error and pulls
 * nothing more. Only the text is sent (attachments are not supported yet).
 */
export async function runOutbox(
  outbox: HostOutbox,
  accounts: Pick<HostAccounts, "list">,
  client: UnipileClient | undefined,
  warn?: (message: string) => Promise<void>,
  now: () => Date = () => new Date(),
): Promise<OutboxRunResult> {
  const totals: OutboxRunResult = { sent: 0, failed: 0 };
  // Without the key nothing can be sent: leave every reply queued for when the key is set, rather than fail it.
  if (client === undefined) {
    await warn?.(`${SECRET_API_KEY} is not set: replies stay queued until it is`);
    return totals;
  }
  const startedAt = now().getTime();
  let bound: Set<string> | undefined;

  async function isBound(channelId: string): Promise<boolean> {
    bound ??= new Set((await accounts.list()).map((a) => a.externalAccountId));
    return bound.has(channelId);
  }

  async function ack(input: Parameters<HostOutbox["ack"]>[0]): Promise<void> {
    try {
      await outbox.ack(input);
    } catch {
      await outbox.ack(input);
    }
  }

  while (now().getTime() - startedAt < PULL_BUDGET_MS) {
    const { items } = await outbox.pull({ limit: 1 });
    if (items.length === 0) break;
    for (const item of items) {
      const result = await sendItem(client, isBound, item);
      if (result.ok) {
        await ack({ ids: [item.id] });
        totals.sent++;
      } else {
        await ack({ ids: [], failed: [{ id: item.id, reason: reason(result.error) }] });
        totals.failed++;
      }
    }
  }
  return totals;
}

async function sendItem(
  client: UnipileClient,
  isBound: (channelId: string) => Promise<boolean>,
  item: HostOutboxItem,
): Promise<SendResult> {
  if (item.threadKey === undefined || item.threadKey === "") return { id: item.id, ok: false, error: "no thread to reply in" };
  if (!(await isBound(item.channelId))) return { id: item.id, ok: false, error: "this account is not connected" };
  return sendOutbound(client, { id: item.id, accountId: item.channelId, threadId: item.threadKey, text: item.text });
}

function reason(text: string | undefined): string {
  const t = (text ?? "").trim();
  return (t === "" ? "send failed" : t).slice(0, MAX_REASON);
}

/** How long a hosted sign-in link works. */
const AUTH_LINK_TTL_MS = 30 * 60 * 1000;

export interface ConnectStartInput {
  /** The value the server issued for this install; Unipile echoes it in the account-added event. */
  state: string;
  /** Where the user lands after signing in on the hosted page; passed by the server and used as given. */
  redirectUri: string;
  /** Set to reconnect that account instead of adding a new one. */
  reconnectAccountId?: string | undefined;
}

/**
 * Make the hosted Instagram sign-in link. With `reconnectAccountId` it is a reconnect of that account, which must be
 * one of the company's bound accounts (no link is made for anyone else's account). Throws when the Unipile key is not
 * set. `client` is built from the developer's key.
 */
export async function startConnect(
  input: ConnectStartInput,
  client: UnipileClient | undefined,
  accounts: Pick<HostAccounts, "list">,
  now: () => Date = () => new Date(),
): Promise<{ url: string }> {
  if (client === undefined) throw new Error(`the plugin has no Unipile key (${SECRET_API_KEY})`);
  const common = {
    state: input.state,
    redirectUri: input.redirectUri,
    expiresOn: new Date(now().getTime() + AUTH_LINK_TTL_MS),
  };
  if (input.reconnectAccountId === undefined) {
    return { url: (await client.createAuthLink({ ...common, providers: ["instagram"] })).link };
  }
  if (!(await accounts.list()).some((a) => a.externalAccountId === input.reconnectAccountId)) {
    throw new Error("this account is not connected to this company");
  }
  return { url: (await client.createAuthLink({ ...common, accountId: input.reconnectAccountId })).link };
}
