/**
 * The plugin's entry file: the only file that imports the AgentRadar plugin toolkit. It is excluded from the
 * main typecheck and tested through the bundle step (see scripts/bundle-plugin.mjs); the logic lives in
 * adapter.ts, which does not import the toolkit.
 */
import { defineCommunityPlugin, runLambda } from "@agentradar/plugin-sdk";
import type { EndpointContext, OutboxContext, PluginDelivery } from "@agentradar/plugin-sdk";
import manifest from "../../plugin/manifest.json" with { type: "json" };
import { clientFetch, handleHostDelivery, runOutbox } from "./adapter.js";
import type { HostAccounts } from "./adapter.js";
import { UnipileClient } from "../unipile/client.js";

/**
 * SEAM: the install's accounts and their keys. The platform's accounts bridge (`accounts.list()` and
 * `secrets.get(key, { account })`) is not in the toolkit yet, so this refuses. When the toolkit's context exposes
 * it, return an object that maps those two calls onto HostAccounts and this is the only line to change.
 */
function hostAccounts(_ctx: EndpointContext | OutboxContext): HostAccounts {
  const unavailable = async (): Promise<never> => {
    throw new Error("accounts bridge not available yet");
  };
  return { list: unavailable, key: unavailable };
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
