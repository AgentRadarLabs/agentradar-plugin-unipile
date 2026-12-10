/**
 * The plugin's entry file: the only file that imports the AgentRadar plugin toolkit. The main typecheck sees the
 * toolkit through the types-only stub in types/plugin-sdk.d.ts; the bundle and `typecheck:plugin` use the real
 * toolkit (see scripts/bundle-plugin.mjs). The logic lives in adapter.ts, which does not import the toolkit.
 */
import { defineCommunityPlugin, runLambda } from "@agentradar/plugin-sdk";
import type { EndpointContext, OutboxContext, PluginDelivery } from "@agentradar/plugin-sdk";
import manifest from "../../plugin/manifest.json" with { type: "json" };
import { clientFetch, handleHostDelivery, runOutbox } from "./adapter.js";
import type { HostAccount, HostAccounts } from "./adapter.js";
import { UnipileClient } from "../unipile/client.js";

/** The two calls of the accounts bridge, declared here so this file typechecks with or without them in the toolkit. */
interface AccountsBridge {
  list(): Promise<HostAccount[]>;
}
interface SecretsBridge {
  get(key: string, opts: { account: string }): Promise<string>;
}

/**
 * SEAM: the install's accounts and their keys. The platform's accounts bridge (`ctx.accounts.list()` and
 * `ctx.secrets.get(key, { account })`) is being added to the toolkit: when the context has both, they are mapped
 * onto HostAccounts here; until then this refuses. Errors from `secrets.get` are not interpreted: they propagate.
 */
function hostAccounts(ctx: EndpointContext | OutboxContext): HostAccounts {
  const { accounts, secrets } = ctx as { accounts?: AccountsBridge; secrets?: SecretsBridge };
  if (!accounts || !secrets) throw new Error("accounts bridge not available yet");
  return {
    list: async () => accounts.list(),
    key: async (channelId, key) => secrets.get(key, { account: channelId }),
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
