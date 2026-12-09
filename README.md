# agentradar-plugin-unipile

A third-party [AgentRadar](https://agentradar.com) plugin that connects an inbox to [Unipile](https://developer.unipile.com/). Instagram first, LinkedIn later. Built only with public docs and the public plugin SDK.

> Status: early. `plugin/manifest.draft.json` is a **draft** until the AgentRadar plugin SDK / manifest schema lands.

## What's here

- `src/unipile/client.ts` — small typed Unipile client (built-in `fetch`, no runtime deps): list accounts, list chats, list/send messages. `outboundHosts()` returns the host list to declare in the manifest.
- `scripts/smoke.ts` — live check against your Unipile workspace; prints only counts and statuses (no ids, hosts, message text or names: CI logs are public).
- `plugin/manifest.draft.json` — placeholder manifest.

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
export UNIPILE_DSN=https://apiX.unipile.com:PORT   # your workspace DSN, shown in the dashboard
npm run smoke
```

## CI and release

- `ci.yml`: every push and PR — `npm ci`, typecheck, test, build. An optional smoke job runs only if the repo secrets `UNIPILE_API_KEY` and `UNIPILE_DSN` both exist.
- `release.yml`: pushing a tag `v*` builds, tests, packs `dist` + `plugin` + `package.json` into `agentradar-plugin-unipile-<tag>.tar.gz` and attaches it to a GitHub Release. AgentRadar installs from that stable release.

```sh
npm version patch && git push --follow-tags
```

## Secrets policy

- `UNIPILE_API_KEY` is read only from the environment (or the plugin's saved keys at runtime). Never commit it, log it, or paste it in issues.
- `.env` is gitignored. The client sends the key only in the `X-API-KEY` header and redacts it from error messages.
- Every host the client calls comes from `UNIPILE_DSN`; declare it as the plugin's outbound host.
