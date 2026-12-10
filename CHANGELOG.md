# Changelog

## 0.1.0 (unreleased)

First release: the Instagram channel layer on Unipile API v2. Not yet wired to the AgentRadar plugin SDK
(that lands in a later release, once the SDK is published).

### Plugin entry (feat/sdk-entry)
- `src/plugin/entry.ts` wires the channel layer to the AgentRadar community toolkit; `src/plugin/adapter.ts` holds the
  testable logic and does not import the toolkit. `plugin/manifest.json` is the real manifest.
- Build it with `AR_SDK_DIR=<folder with the toolkit's index.ts> npm run bundle:plugin` (also `validate:manifest` and
  `typecheck:plugin`). The toolkit is never vendored or referenced by path in this repo.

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
