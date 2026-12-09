# agentradar-plugin-unipile

A third-party [AgentRadar](https://agentradar.com) plugin that connects an inbox to [Unipile](https://developer.unipile.com/). Instagram first, LinkedIn later. Built only with public docs and the public plugin SDK.

> Status: early. `plugin/manifest.draft.json` is a **draft** until the AgentRadar plugin SDK / manifest schema lands.

## What's here

- `src/unipile/client.ts` — small typed Unipile v2 client (built-in `fetch`, no runtime deps) for the fixed base URL `https://api.unipile.com/v2/`: list accounts, list chats, list/send messages. `outboundHosts()` returns the host list to declare in the manifest.
- `src/channel/` — Instagram channel layer, independent of the (unpublished) plugin SDK; see "Channel layer" below.
- `scripts/smoke.ts` — live check against your Unipile account; prints only counts and statuses (no ids, hosts, message text or names: CI logs are public).
- `plugin/manifest.draft.json` — placeholder manifest.

## Channel layer

`src/channel/instagram.ts` turns the Unipile client into plain inbox primitives, so the future SDK bridge (`inbox.ingest`, `inbox.outbox.pull()/ack`) only has to wire them up:

- `toInbound(accountId, message)` — maps a Unipile message to an `InboundMessage`; `null` for deleted messages; `isFromMe` comes from `is_sender`.
- `pollInbound(client, accountId, state, opts)` — lists recent chats, skips chats whose `last_message_timestamp` is not newer than `state.since`, and returns new messages oldest first, deduped by `externalId`, plus `nextState` to persist. Bounded by `opts.maxChats` (default 20) and `opts.maxPages` (default 3); `truncated` tells you when a bound cut the poll short.
- `sendOutbound(client, msg)` — sends one message; never throws, returns `{ id, ok, providerMessageId?, error? }`.
- `findInstagramAccount(client)` — the Instagram account to use, preferring status `running`.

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

- `UNIPILE_API_KEY` is read only from the environment (or the plugin's saved keys at runtime). Never commit it, log it, or paste it in issues.
- `.env` is gitignored. The client sends the key only in the `X-API-KEY` header and redacts it from error messages.
- The client calls only `api.unipile.com` (port 443, `/v2/`); declare it as the plugin's outbound host.
