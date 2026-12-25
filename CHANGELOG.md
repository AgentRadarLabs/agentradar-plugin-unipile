# Changelog

## 0.2.3

- Messages the account's owner sends (for example from the Instagram app) are now handed to AgentRadar, marked as the
  account's own, so an agent can see that a person has answered already. They were dropped before. AgentRadar stores them
  without waking an agent, and does not store an agent's own reply a second time when Unipile reports it back.

## 0.2.2

- Replies are pulled, sent and acknowledged one at a time, so a run cut off by the function timeout no longer leaves
  sent replies unreported. No new reply is pulled after 15 s. A failed ack is retried once, then the run stops.
- A failed reply now says why in plain words (for example "Unipile answered 403 Forbidden"), with no ids or request
  path, and says when the message may have been sent anyway.
- Messages now carry the sender's name, so approving a new sender shows more than a number. It comes from the pushed
  message, or else from one lookup of the 1:1 chat (5 s limit; without it the message is delivered as before).

## 0.2.1

No code change: the same source as 0.2.0 under a new number, so AgentRadar builds it again. The 0.2.0 build failed on
AgentRadar's side, and a plugin version number can be submitted only once.

## 0.2.0

The plugin now runs on the developer's own Unipile key. The customer no longer pastes a key, an account id or a
webhook secret: they tap Connect and sign in to Instagram.
- Developer secrets (set once by the plugin developer): `UNIPILE_API_KEY` and `UNIPILE_WEBHOOK_SECRET`. The three
  per-account connect fields (`api_key`, `account_id`, `webhook_secret`) are gone; connect kind is `hosted_link`.
- Hosted sign-in: `connect.start({ state, redirectUri, reconnectAccountId? })` creates a Unipile v2 hosted auth link
  (`POST /v2/auth/link`, providers `["instagram"]` (lowercase: Unipile refuses `"INSTAGRAM"`), the server's `state`, and the server's `redirectUri` as given)
  and returns its URL. With `reconnectAccountId` it is a reconnect of that account (only one the company has bound).
- Accounts: Unipile's `account.add` event carries the `state`; the plugin binds the new account with it
  (`accounts.bind`). A bind refused (status 409, another company holds the id) is logged and dropped. Account ids for
  messages and replies come from `accounts.list()`; events for accounts that are not bound are skipped.
- Account status: `account.status.disconnected` and `account.status.errored` show "Needs reconnect";
  `account.status.running` and `account.reconnect` clear it.
- Events: one `events` endpoint per listing. The host routes an event by its signed, single-use `state` (30-minute
  lifetime) to the install it was issued for, or by its account id to the install that owns it, and drops anything
  else. The manifest endpoint names the `unipile-signature` header (the toolkit asks every endpoint for an `auth`
  block), but at the listing address the host does not check it: it hands the header and raw body to the plugin.
- Signature check: the plugin checks `unipile-signature` itself, on every delivery (messages and account events),
  with `UNIPILE_WEBHOOK_SECRET`; a delivery is refused when that secret is not set.
- Egress: `api.unipile.com` and `auth.unipile.com`. The plugin never calls the second; it is the host of the hosted
  sign-in page, and AgentRadar opens a Connect link only when its host is in the egress list.
- Retries and gaps: a redelivered `account.add` for an account already bound to the company is skipped (its state is
  single use). An account event without a `payload` is read as an empty one. Without `UNIPILE_API_KEY` the outbox is
  not pulled, so replies stay queued until the key is set (they used to be acknowledged as failed).
- Client: `createAuthLink`. The key stays in the `X-API-KEY` header and is redacted from errors.
- Message send and receive logic is unchanged. The Unipile account id is the channel id.

## 0.1.0

The first stable release, for install on AgentRadar staging. The code is the same as 0.1.0-rc.2; AgentRadar installs
only stable versions, so the pushed-DM check on staging runs on this one.
- The catalogue name is "Unipile" (was "Unipile Instagram").

## 0.1.0-rc.2 (pre-release, staging review only)

Since rc.1 (tagged, never submitted): the webhook secret is a required field, as the toolkit requires for a
signed endpoint.

First build of the Instagram plugin on Unipile API v2, wired to the AgentRadar community toolkit. Not listed in
the catalogue: 0.1.0 follows once a pushed DM has reached the plugin on staging.

### Push (how messages arrive)
- Unipile pushes `message.new` to the plugin's `events` endpoint. AgentRadar checks Unipile's `unipile-signature`
  (HMAC-SHA256 over `t.body`, 5-minute window) before the plugin runs; the plugin checks it again with the
  account's own webhook secret when one is set.
- Only incoming Instagram messages are handed to the inbox (our own sends, events, hidden and deleted messages are
  skipped), each under the AgentRadar channel of the account it belongs to. Messages for accounts not added to the
  install are skipped with a warning.
- Replies from the outbox are sent as text with each account's own Unipile key; a reply whose account or key is
  missing is marked failed, not retried forever.

### Setup (per Instagram account, in the add-account step)
- `account_id`: the Unipile account id. `api_key`: the Unipile API key. `webhook_secret` (required): the secret Unipile shows
  once when you create the webhook (Unipile dashboard, event "new message", the plugin's endpoint address).

### Build
- `src/plugin/entry.ts` is the only file that imports the toolkit (`@agentradar/plugin-sdk`); `types/plugin-sdk.d.ts`
  is a types-only stub so CI can typecheck it. AgentRadar's builder supplies the toolkit itself.
- Local build: `AR_SDK_DIR=<folder with the toolkit's index.ts> npm run bundle:plugin` (also `validate:manifest`,
  `typecheck:plugin`).

### Polling (library only, not used by the plugin yet)
The poll code below stays in the package for a later catch-up read; the toolkit has no scheduled run yet.

### What it does
- Reads Instagram DMs from every inbox Unipile exposes: the primary inbox, message requests and partnership
  messages. Messages from the requests inbox carry `isRequest: true`.
- The first poll starts from "now" and reads no history; `backfillSince` opts into history.
- Skips deleted, hidden and event messages (reactions and similar).
- Never loses two messages sent in the same millisecond, and never moves the poll state past a poll that was
  cut short (by limits or a rate limit).
- Retries reads on 429/503 with backoff (honours `Retry-After`); sends are never retried, so nothing is sent twice.
- Asks Unipile for uncached lists: Unipile caches GETs for up to an hour, which hid new message requests.
- Sends text replies into an existing chat.

### Message requests
1. Requests are read-only: the plugin never marks anything seen and never accepts anything by reading.
2. Replying to a request through the plugin accepts it, as in the Instagram app.
3. The request list can lag up to an hour on Unipile's side; the plugin asks for fresh copies.

### Read-only check on message requests (live, on two test accounts owned by the same person)
- Polling only lists and reads; a test checks it never calls send, start-chat or delete.
- Reading a chat's messages did not mark them seen: the sender still saw "not seen" after several reads, and
  flipped to "seen" only after an explicit mark-as-read, which the plugin never calls.
- A real message request stayed a request (was not moved to the primary inbox) after being polled.
- Replying to a request accepts it, as in the Instagram app.

### Known limits
- Text only for sending; attachments are counted on incoming messages, not downloaded. Live, an image arrived
  with its type, MIME type and a link, and Unipile's attachment endpoint returned the image, so download can come
  later. Quoted replies arrive with Unipile's `quoted` field, which the plugin does not map yet.
- Unipile rate-limits each route per account: live, 100 calls a day. A poll costs about 4 list calls plus one
  per chat it opens, and it opens every request and partnership chat (up to `maxChats`, 20 by default, each), so
  polling every few minutes runs out within hours; the plugin then reports a cut-short poll and keeps its state
  (nothing is lost, the next poll catches up). Poll sparingly or raise the limits in Unipile's dashboard.
- Only the `maxChats` newest request and partnership chats are read on each poll.
- Unipile cannot delete an Instagram chat (only messages).
