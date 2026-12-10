// Types-only stand-in for the AgentRadar community plugin toolkit, so this repo typechecks without it.
// The real toolkit is used for the bundle and for `npm run typecheck:plugin` (see scripts/lib-sdk.mjs).
declare module "@agentradar/plugin-sdk" {
  export type PluginDelivery = {
    readonly id: string;
    readonly endpoint: string;
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
    readonly rawBody: Uint8Array;
    readonly receivedAt: string;
  };

  export type BridgeLogLevel = "debug" | "info" | "warn" | "error";

  export type BridgeIngestInput = {
    channelId: string;
    deliveryId: string;
    text: string;
    from: string;
    threadKey?: string | undefined;
    fromName?: string | undefined;
    oneToOne?: boolean | undefined;
    own?: boolean | undefined;
    occurredAt?: string | undefined;
  };

  export type BridgeIngestResult = { ok: true; duplicate: boolean } | { ok: true; ingested: false; reason: string };

  export type BridgeOutboxAttachment = { name: string; contentType: string; size: number; url: string };

  export type BridgeOutboxItem = {
    id: string;
    channelId: string;
    threadKey: string | undefined;
    text: string;
    attachments: BridgeOutboxAttachment[];
  };

  export type BridgeOutboxPullInput = { limit?: number | undefined };
  export type BridgeOutboxPullResult = { items: BridgeOutboxItem[] };
  export type BridgeOutboxAckInput = { ids: string[]; failed?: Array<{ id: string; reason: string }> | undefined };

  export type BridgeClient = {
    log(input: { level?: BridgeLogLevel | undefined; message: string }): Promise<void>;
    inbox: {
      ingest(input: BridgeIngestInput): Promise<BridgeIngestResult>;
      outbox: {
        pull(input?: BridgeOutboxPullInput): Promise<BridgeOutboxPullResult>;
        ack(input: BridgeOutboxAckInput): Promise<void>;
      };
    };
  };

  export type PluginLog = Record<BridgeLogLevel, (message: string) => Promise<void>>;

  export type PluginHttp = {
    fetch(url: string, init?: RequestInit): Promise<Response>;
  };

  /** The install's accounts (non-secret connect fields only). */
  export type PluginAccounts = {
    list(): Promise<Array<{ channelId: string; fields: Record<string, string> }>>;
  };

  /** One stored secret field of one account. Rejects with an error carrying a numeric `status` (404: no value set). */
  export type PluginSecrets = {
    get(key: string, opts: { account: string }): Promise<string>;
  };

  export type PluginContext = {
    readonly bridge: BridgeClient;
    readonly log: PluginLog;
    readonly signal: AbortSignal;
    readonly invocationId: string;
    readonly installId: string;
    readonly http: PluginHttp;
  };

  export type EndpointContext = PluginContext & {
    readonly delivery: { readonly id: string };
    readonly accounts: PluginAccounts;
    readonly secrets: PluginSecrets;
  };

  export type OutboxContext = PluginContext & {
    readonly accounts: PluginAccounts;
    readonly secrets: PluginSecrets;
  };

  export type EndpointHandler = (delivery: PluginDelivery, ctx: EndpointContext) => void | Promise<void>;
  export type OutboxHandler = (ctx: OutboxContext) => void | Promise<void>;

  export type ChannelPluginDefinition = {
    manifest: unknown;
    endpoints: Record<string, EndpointHandler>;
    outbox?: OutboxHandler;
  };

  export type ChannelPlugin = {
    readonly manifest: unknown;
    readonly endpoints: Readonly<Record<string, EndpointHandler>>;
    readonly outbox: OutboxHandler | null;
  };

  export type LambdaContextLike = { getRemainingTimeInMillis?: () => number };

  export function defineCommunityPlugin(definition: ChannelPluginDefinition): ChannelPlugin;

  export function runLambda(
    plugin: ChannelPlugin,
    options?: object,
  ): (payload: unknown, context?: LambdaContextLike) => Promise<{ ok: true } | { ok: true; result: unknown } | { ok: false; error: string }>;
}
