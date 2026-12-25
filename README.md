# agentradar-plugin-unipile

A third-party [AgentRadar](https://agentradar.com) plugin that connects an inbox to [Unipile](https://developer.unipile.com/). Instagram first, LinkedIn later. Built only with public docs and the public plugin SDK.

> Status: 0.2.3. Runs on the developer's own Unipile key; customers only sign in to Instagram. Messages arrive by Unipile push (`message.new`); see CHANGELOG.md.

## What's here

- `src/unipile/client.ts` — small typed Unipile v2 client (built-in `fetch`, no runtime deps) for the fixed base URL `https://api.unipile.com/v2/`: list accounts, list chats, get one chat, list/send messages. `outboundHosts()` returns the hosts it calls; the manifest also declares `auth.unipile.com`, the host of the hosted sign-in page (see "Notes").
- `src/channel/` — Instagram channel layer, independent of the (unpublished) plugin SDK; see "Channel layer" below.
- `scripts/smoke.ts` — live check against your Unipile account; prints only counts and statuses (no ids, hosts, message text or names: CI logs are public).
- `manifest.json` — the plugin manifest (repo root: the reviewed manifest is the one the code imports).
- `index.mjs` → `src/plugin/entry.ts` — the plugin entry built by AgentRadar's builder; `src/plugin/adapter.ts` and `src/plugin/endpoint.ts` hold the push and outbox logic.
- `types/plugin-sdk.d.ts` — types-only stub of `@agentradar/plugin-sdk`, so CI can typecheck the entry.

## Setup

The plugin developer (not the customer) sets two secrets once, declared in `manifest.json` under `developerSecrets`:

- `UNIPILE_API_KEY`: the Unipile API key, used for every call (sending replies and creating sign-in links).
- `UNIPILE_WEBHOOK_SECRET`: the signing secret of the Unipile webhook, used by the plugin to check the `unipile-signature` header (the manifest names the header, but AgentRadar only routes the request and hands the plugin the raw body and headers; it does not check the signature, and the plugin refuses every delivery while this secret is missing). Create the webhook in the Unipile dashboard for the events `message.new`, `account.add`, `account.reconnect` and `account.status.*`, pointed at the plugin's single events endpoint.

A customer taps Connect and signs in to Instagram on Unipile's hosted page; Reconnect does the same for an account that needs it. The customer never enters a key, an account id or a secret. When Unipile reports the new account (`account.add`, with the `state` AgentRadar issued for the install), the plugin binds it to the customer's company; an account that Unipile reports as disconnected or errored shows "Needs reconnect".

## Replies and sender names

- Outbox: one reply is pulled, sent and acknowledged before the next, and no new one is pulled after 15 s, so a run cut off by the function timeout has reported what it sent. A failed ack is retried once, then the run stops.
- Sender name (`fromName`): taken from the `sender` of the `message.new` payload. When that is missing, one `GET /v2/{account_id}/chats/{chat_id}` with a 5 s limit reads it from the 1:1 chat; on any error the message is delivered without a name.

## Channel layer

`src/channel/instagram.ts` turns the Unipile client into plain inbox primitives, so the future SDK bridge (`inbox.ingest`, `inbox.outbox.pull()/ack`) only has to wire them up:

- `toInbound(accountId, message)` — maps a Unipile message to an `InboundMessage`; `null` for deleted, hidden and event messages (reactions etc.); `isFromMe` comes from `is_sender`.
- `pollInbound(client, accountId, state, opts)` — Unipile pages chats and messages by cursor, newest first, so the poll stops paging a chat (and walking chats) as soon as it reaches data older than `state.since`. Returns new messages oldest first, deduped by `externalId`, plus `nextState` to persist. Bounded by `opts.maxChats` (default 20, per inbox) and `opts.maxPages` (default 3).
  - Inboxes: an Instagram account has three inboxes — primary (`INBOX`), message requests (`PENDING`) and partnership messages (`PARTNERSHIP`) — and the default chat list shows only the primary one. The poll lists the inboxes once, then reads the chats of every non-disabled inbox. A chat listed in several inboxes is read once. If the account has no inbox listing (`/inboxes` answers 404 or 501, or returns none), the poll falls back to the default chat list.
  - Message requests: a first DM from someone new lands in `PENDING`. Its messages are read like any other, and come back with `isRequest: true`. Reading never marks it seen or accepts it. Replying with `sendOutbound` accepts it, as in the Instagram app; there is no separate accept call.
  - First poll: with no `state.since`, the poll reads no history and returns `nextState.since` = now (no chat or message requests are made), so a freshly connected account does not replay old conversations. Pass `opts.backfillSince` (ISO timestamp) to read history from that point instead; it is ignored once `state.since` is set. `opts.now` is an injectable clock for tests.
  - State: `since` is the newest `sentAt` returned and `seenAtSince` the ids of the returned messages at exactly that timestamp, so messages sharing a millisecond are not lost (a missing `seenAtSince` means none). Nothing new = state unchanged.
  - Truncation: when a bound cuts the poll short (in any inbox), or Unipile still answers 429/503 after the client's retries, `truncated` is `true`, `nextState` is the **old** state unchanged (it is not safe to advance), and the messages fetched so far are still returned. The next poll returns them again, so the consumer must dedupe by `externalId`. Other errors throw.
- `sendOutbound(client, msg)` — sends one message; never throws, returns `{ id, ok, providerMessageId?, error? }`.
- `findInstagramAccount(client)` — the Instagram account to use, preferring status `running`.

The client also has `listInboxes`, `listInboxChats`, `startChat` (first message to a user id) and `deleteMessage` (own messages).

Retry policy (client): a GET answered with 429 or 503 is retried up to 3 times, waiting `Retry-After` (seconds or HTTP date) or else 1s, 2s, 4s plus a little jitter; a retry that would push the total wait past ~30s is not attempted. POSTs (`sendMessage`, `startChat`) and `deleteMessage` (DELETE) are never retried, to avoid double-sending.

Types live in `src/channel/types.ts`. Everything is covered by mocked-fetch tests.

## Dev setup

Node 20+.

```sh
npm ci
npm run typecheck
npm test        # mocked fetch, no network
npm run build   # -> dist/
```

Smoke test (live, read-only):

```sh
export UNIPILE_API_KEY=...   # from the Unipile dashboard
npm run smoke
```

## CI and release

- `ci.yml`: every push and PR — `npm ci`, typecheck, test, build. An optional smoke job runs only if the repo secret `UNIPILE_API_KEY` exists.
- `release.yml`: pushing a tag `v*` builds, tests, packs `dist` + `plugin` + `package.json` into `agentradar-plugin-unipile-<tag>.tar.gz` and attaches it to a GitHub Release. AgentRadar installs from that stable release.

```sh
npm version patch && git push --follow-tags
```

## Secrets policy

- `UNIPILE_API_KEY` is read only from the environment (smoke test) or from the plugin's developer secrets at runtime. Never commit it, log it, or paste it in issues.
- `.env` is gitignored. The client sends the key only in the `X-API-KEY` header and redacts it from error messages.
- The client calls only `api.unipile.com` (port 443, `/v2/`). The manifest egress also lists `auth.unipile.com`: the plugin never calls it, but the Connect link it returns points there, and AgentRadar opens a Connect link only when its host is in the egress list.
