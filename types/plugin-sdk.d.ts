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

  /** One live account of the install: its channel id and its non-secret connect fields. */
  export type PluginBoundAccount = { channelId: string; fields: Record<string, string> };

  /**
   * The accounts bound to the install's company. `bind` is refused with an error carrying `status` 409 and a plain
   * reason (for example that id is already bound to another company). `state` is the value the server issued for
   * the install (signed, single use, 30 minutes) and the provider echoed back in its account-added event.
   */
  export type PluginAccounts = {
    bind(input: { externalAccountId: string; label?: string | undefined; state?: string | undefined }): Promise<{ created: boolean }>;
    unbind(input: { externalAccountId: string }): Promise<{ removed: number }>;
    list(): Promise<PluginBoundAccount[]>;
    setStatus(input: { externalAccountId: string; status: "ok" | "needs_reconnect" }): Promise<void>;
  };

  /** The developer's own secrets, declared in the manifest's `developerSecrets`. An empty string when no value is set. */
  export type PluginDeveloperSecrets = {
    get(key: string): Promise<string>;
  };

  export type PluginContext = {
    readonly bridge: BridgeClient;
    readonly log: PluginLog;
    readonly signal: AbortSignal;
    readonly invocationId: string;
    readonly installId: string;
    readonly http: PluginHttp;
    readonly accounts: PluginAccounts;
    readonly developerSecrets: PluginDeveloperSecrets;
  };

  export type EndpointContext = PluginContext & {
    readonly delivery: { readonly id: string };
  };

  export type OutboxContext = PluginContext;

  /**
   * What the connect handler is given when a customer taps Connect. The server creates `state` and passes
   * `redirectUri`. `reconnectAccountId` is set (to a bound account) for a reconnect.
   */
  export type ConnectStartInput = {
    readonly state: string;
    readonly redirectUri: string;
    readonly reconnectAccountId?: string;
  };

  /** The handler for the manifest's `connect: { kind: "hosted_link" }`: returns the sign-in address. */
  export type ConnectStartHandler = (
    input: ConnectStartInput,
    ctx: PluginContext,
  ) => { url: string } | Promise<{ url: string }>;

  export type EndpointHandler = (delivery: PluginDelivery, ctx: EndpointContext) => void | Promise<void>;
  export type OutboxHandler = (ctx: OutboxContext) => void | Promise<void>;

  export type ChannelPluginDefinition = {
    manifest: unknown;
    endpoints: Record<string, EndpointHandler>;
    outbox?: OutboxHandler;
    connect?: { start: ConnectStartHandler };
  };

  export type ChannelPlugin = {
    readonly manifest: unknown;
    readonly endpoints: Readonly<Record<string, EndpointHandler>>;
    readonly outbox: OutboxHandler | null;
    readonly connect: { readonly start: ConnectStartHandler } | null;
  };

  export type LambdaContextLike = { getRemainingTimeInMillis?: () => number };

  export function defineCommunityPlugin(definition: ChannelPluginDefinition): ChannelPlugin;

  export function runLambda(
    plugin: ChannelPlugin,
    options?: object,
  ): (payload: unknown, context?: LambdaContextLike) => Promise<{ ok: true } | { ok: true; result: unknown } | { ok: false; error: string }>;
}
