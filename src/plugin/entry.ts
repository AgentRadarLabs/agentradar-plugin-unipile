/**
 * The plugin's entry file: the only file that imports the AgentRadar plugin toolkit. The main typecheck sees the
 * toolkit through the types-only stub in types/plugin-sdk.d.ts; the bundle and `typecheck:plugin` use the real
 * toolkit (see scripts/bundle-plugin.mjs). The logic lives in adapter.ts, which does not import the toolkit.
 */
import { defineCommunityPlugin, runLambda } from "@agentradar/plugin-sdk";
import type { ConnectStartInput as HostConnectStartInput, EndpointContext, OutboxContext, PluginContext, PluginDelivery } from "@agentradar/plugin-sdk";
import manifest from "../../manifest.json" with { type: "json" };
import { SECRET_API_KEY, SECRET_WEBHOOK_SECRET, clientFetch, handleHostDelivery, runOutbox, startConnect } from "./adapter.js";
import type { HostAccount, HostAccounts } from "./adapter.js";
import { UnipileClient } from "../unipile/client.js";

/** The one place a listed account becomes a Unipile account id: channelId is taken as the bound Unipile account id. */
function toHostAccount(account: { channelId: string }): HostAccount {
  return { externalAccountId: account.channelId };
}

/**
 * The company's bound accounts, straight from the toolkit's `ctx.accounts`. `setStatus` is the toolkit's minimal
 * "Needs reconnect" surface (see types/plugin-sdk.d.ts).
 */
function hostAccounts(ctx: PluginContext): HostAccounts {
  const { accounts } = ctx;
  return {
    list: async () => (await accounts.list()).map(toHostAccount),
    bind: async (input) => {
      await accounts.bind(input);
    },
    setStatus: (input) => accounts.setStatus(input),
  };
}

/** A Unipile client on the developer's own key (a developer secret), or undefined when the key is not set. */
async function developerClient(ctx: PluginContext, timeoutMs: number): Promise<UnipileClient | undefined> {
  const apiKey = await ctx.developerSecrets.get(SECRET_API_KEY);
  if (apiKey === undefined || apiKey === "") return undefined;
  return new UnipileClient({ apiKey, fetch: clientFetch(ctx.http.fetch), timeoutMs, maxRetries: 0 });
}

/** The hosted sign-in link for the Connect button (and Reconnect, when an account id is given). */
export const connectStart = async (input: HostConnectStartInput, ctx: PluginContext): Promise<{ url: string }> =>
  startConnect(input, await developerClient(ctx, 9_000), hostAccounts(ctx));

export const plugin = defineCommunityPlugin({
  manifest,
  endpoints: {
    events: async (delivery: PluginDelivery, ctx: EndpointContext) => {
      await handleHostDelivery(delivery, {
        ingest: (input) => ctx.bridge.inbox.ingest(input),
        warn: (message) => ctx.log.warn(message),
        accounts: hostAccounts(ctx),
        webhookSecret: await ctx.developerSecrets.get(SECRET_WEBHOOK_SECRET),
        lookupClient: () => developerClient(ctx, 5_000),
      });
    },
  },
  outbox: async (ctx: OutboxContext) => {
    const result = await runOutbox(ctx.bridge.inbox.outbox, hostAccounts(ctx), await developerClient(ctx, 9_000), (message) => ctx.log.warn(message));
    await ctx.log.info(`outbox: sent ${result.sent}, failed ${result.failed}`);
  },
  connect: { start: connectStart },
});

export const handler = runLambda(plugin);
export default handler;
