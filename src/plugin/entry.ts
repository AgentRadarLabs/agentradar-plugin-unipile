/**
 * The plugin's entry file: the only file that imports the AgentRadar plugin toolkit. The main typecheck sees the
 * toolkit through the types-only stub in types/plugin-sdk.d.ts; the bundle and `typecheck:plugin` use the real
 * toolkit (see scripts/bundle-plugin.mjs). The logic lives in adapter.ts, which does not import the toolkit.
 */
import { defineCommunityPlugin, runLambda } from "@agentradar/plugin-sdk";
import type { EndpointContext, OutboxContext, PluginDelivery } from "@agentradar/plugin-sdk";
import manifest from "../../plugin/manifest.json" with { type: "json" };
import { clientFetch, handleHostDelivery, keyOrUndefined, runOutbox } from "./adapter.js";
import type { HostAccounts } from "./adapter.js";
import { UnipileClient } from "../unipile/client.js";

/**
 * The install's accounts and their keys, straight from the toolkit's `ctx.accounts` and `ctx.secrets`. A field the
 * account has no value for (the host answers 404) reads as undefined; any other error propagates.
 */
function hostAccounts(ctx: EndpointContext | OutboxContext): HostAccounts {
  const { accounts, secrets } = ctx;
  return {
    list: async () => accounts.list(),
    key: (channelId, key) => keyOrUndefined(() => secrets.get(key, { account: channelId })),
  };
}

export const plugin = defineCommunityPlugin({
  manifest,
  endpoints: {
    events: async (delivery: PluginDelivery, ctx: EndpointContext) => {
      await handleHostDelivery(delivery, {
        ingest: (input) => ctx.bridge.inbox.ingest(input),
        warn: (message) => ctx.log.warn(message),
        accounts: hostAccounts(ctx),
      });
    },
  },
  outbox: async (ctx: OutboxContext) => {
    const fetch = clientFetch(ctx.http.fetch);
    const result = await runOutbox(
      ctx.bridge.inbox.outbox,
      hostAccounts(ctx),
      (apiKey) => new UnipileClient({ apiKey, fetch, timeoutMs: 9_000, maxRetries: 0 }),
    );
    await ctx.log.info(`outbox: sent ${result.sent}, failed ${result.failed}`);
  },
});

export const handler = runLambda(plugin);
export default handler;
