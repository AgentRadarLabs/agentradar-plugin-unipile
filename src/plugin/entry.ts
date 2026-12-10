/**
 * The plugin's entry file: the only file that imports the AgentRadar community toolkit. It is excluded from the
 * main typecheck and tested through the bundle step (see scripts/bundle-plugin.mjs); the logic lives in
 * adapter.ts, which does not import the toolkit.
 */
import { defineCommunityPlugin, runLambda } from "@agentradar/community-sdk";
import type { EndpointContext, OutboxContext, PluginDelivery } from "@agentradar/community-sdk";
import manifest from "../../plugin/manifest.json" with { type: "json" };
import { clientFetch, handleHostDelivery, runOutbox } from "./adapter.js";
import { UnipileClient } from "../unipile/client.js";

/** The install's connect fields, as the manifest names them. */
interface ConnectFields {
  api_key?: string;
  webhook_secret?: string;
}

/**
 * GAP: the toolkit gives a handler no way to read the install's connect fields (no ctx.secrets, no bridge call,
 * and the environment carries no secrets), although the manifest declares them and the secrets:own scope.
 * This is the one place to change when it does. Until then it yields nothing: the endpoint falls back to the
 * server's own signature check, and the outbox refuses to run (replies stay waiting).
 */
async function readConnectFields(_ctx: EndpointContext | OutboxContext): Promise<ConnectFields> {
  return {};
}

export const plugin = defineCommunityPlugin({
  manifest,
  endpoints: {
    events: async (delivery: PluginDelivery, ctx: EndpointContext) => {
      const { webhook_secret: signingSecret } = await readConnectFields(ctx);
      await handleHostDelivery(delivery, {
        ingest: (input) => ctx.bridge.inbox.ingest(input),
        warn: (message) => ctx.log.warn(message),
        signingSecret,
      });
    },
  },
  outbox: async (ctx: OutboxContext) => {
    const { api_key: apiKey } = await readConnectFields(ctx);
    if (!apiKey) throw new Error("the Unipile API key is not available to the plugin");
    const client = new UnipileClient({ apiKey, fetch: clientFetch(ctx.http.fetch), timeoutMs: 9_000, maxRetries: 0 });
    const result = await runOutbox(ctx.bridge.inbox.outbox, client);
    await ctx.log.info(`outbox: sent ${result.sent}, failed ${result.failed}`);
  },
});

export const handler = runLambda(plugin);
