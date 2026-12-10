# Changelog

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
