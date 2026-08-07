/**
 * `@dpskh/a2a` — Agent2Agent interop for the DeepSeek Harness, in one package
 * with one entry plugin. Mounting the plugin provides the A2A seams
 * (`ctx.a2aPeers` / `ctx.a2aClients`), the HTTP client transport, the
 * model-facing `a2a_*` tool family, and the `/a2a` command surface; an
 * optional `server` config additionally exposes this workspace's main agent
 * over the inbound A2A HTTP server. Transport routing is decided per peer:
 * join codes pointing at this process use the in-process bridge through
 * `ctx.agents`, anything else goes over HTTP.
 * @module @dpskh/a2a
 */

import { Context, Service } from 'cordis'
import z from 'schemastery'
import { A2aError } from './error.ts'
import { A2A_HTTP_CLIENT_PROVIDER_ID, A2A_LOCAL_CLIENT_PROVIDER_ID } from './constants.ts'
import type { A2aPeerId } from './brand.ts'
import type {
  A2aClientProvider,
  A2aJsonRpcMessage,
  A2aJsonRpcRequestMessage,
  A2aPeer,
} from './types.ts'
import { httpClientPlugin } from './http-client.ts'
import { serverPlugin, type A2aServerConfig } from './server.ts'
import { toolPlugin, type ToolConfig } from './tool.ts'

export { A2aError } from './error.ts'
export type { A2aErrorCode } from './error.ts'
export * from './brand.ts'
export * from './constants.ts'
export * from './codec.ts'
export type {
  A2aAgentCapabilities,
  A2aClientProvider,
  A2aAgentCard,
  A2aAgentCardSignature,
  A2aAgentExtension,
  A2aAgentInterface,
  A2aAgentProvider,
  A2aAgentSkill,
  A2aApiKeySecurityScheme,
  A2aArtifact,
  A2aAuthenticationInfo,
  A2aAuthorizationCodeOAuthFlow,
  A2aCancelTaskRequest,
  A2aClientCredentialsOAuthFlow,
  A2aDeviceCodeOAuthFlow,
  A2aErrorName,
  A2aGetTaskRequest,
  A2aHttpAuthSecurityScheme,
  A2aInterruptedTaskState,
  A2aJsonRpcError,
  A2aJsonRpcErrorResponse,
  A2aJsonRpcMessage,
  A2aJsonRpcRequestMessage,
  A2aJsonRpcSuccessResponse,
  A2aMessage,
  A2aMessageSource,
  A2aMutualTlsSecurityScheme,
  A2aOAuth2SecurityScheme,
  A2aOAuthFlows,
  A2aOpenIdConnectSecurityScheme,
  A2aPart,
  A2aPeer,
  A2aRole,
  A2aSecurityRequirement,
  A2aSecurityScheme,
  A2aSendMessageConfiguration,
  A2aSendMessageRequest,
  A2aSendMessageResponse,
  A2aStreamResponse,
  A2aSubscribeToTaskRequest,
  A2aTask,
  A2aTaskArtifactUpdateEvent,
  A2aTaskPushNotificationConfig,
  A2aTaskState,
  A2aTaskStatus,
  A2aTaskStatusUpdateEvent,
  A2aTerminalTaskState,
  A2aPeerTransport,
  DshExtension,
} from './types.ts'

export { A2aBridge, serverPlugin } from './server.ts'
export type { A2aBudget, A2aBridgeOptions, A2aServerConfig } from './server.ts'
export { A2aHttpServer } from './http-server.ts'
export { HttpA2aClientProvider, parseSseMessages } from './http-client.ts'
export type {
  A2aHttpHandler,
  A2aHttpHandlerResult,
  A2aHttpServerOptions,
} from './http-server.ts'
export { A2aLocalClientProvider, A2A_LOCAL_CARD_PREFIX } from './local.ts'
export { peerView } from './view.ts'
export type { A2aPeerView } from './view.ts'
export { encodeJoinCode, decodeJoinCode } from './join-code.ts'
export type { A2aJoinCodePayload } from './join-code.ts'
export { mountTools, toolPlugin } from './tool.ts'
export type { ToolConfig } from './tool.ts'

declare module 'cordis' {
  interface Context {
    a2aPeers: A2aPeersService
    a2aClients: A2aClientService
  }
  interface Events {
    /**
     * A peer entered the registry; the registry owns the emitted peer object.
     * @param peer - the registered peer.
     * @mode emit
     */
    'a2a/peer-added'(peer: A2aPeer): void
    /**
     * A peer left the registry.
     * @param id - the branded id of the removed peer.
     * @mode emit
     */
    'a2a/peer-removed'(id: A2aPeerId): void
  }
}

/**
 * The remote-agent peer registry. Registered as `ctx.a2aPeers` (one instance
 * per context). Duplicate ids are rejected with {@link A2aError}
 * `A2A_DUPLICATE_PEER`; every registration commits before its `a2a/peer-added`
 * event and every disposal pairs it with `a2a/peer-removed`.
 */
export class A2aPeersService extends Service {
  private readonly peers = new Map<string, A2aPeer>()
  private readonly peerDisposers = new Map<string, () => void>()

  constructor(ctx: Context) {
    super(ctx, 'a2aPeers')
  }

  /**
   * Register one peer. Throws {@link A2aError} `A2A_DUPLICATE_PEER` when its
   * id is already registered. Returns a disposer; disposed with the calling
   * fiber.
   * @param peer - the peer; its `id` is the registry key.
   * @returns the disposer that unregisters the peer.
   */
  registerPeer(peer: A2aPeer): () => void {
    if (this.peers.has(peer.id)) {
      throw new A2aError(`an a2a peer with id "${peer.id}" is already registered`, 'A2A_DUPLICATE_PEER')
    }
    const peers = this.peers
    const ctx = this.ctx
    const disposers = this.peerDisposers
    const dispose = ctx.effect(function* () {
      peers.set(peer.id, peer)
      ctx.emit('a2a/peer-added', peer)
      yield () => {
        peers.delete(peer.id)
        disposers.delete(peer.id)
        ctx.emit('a2a/peer-removed', peer.id)
      }
    }, 'a2aPeers.registerPeer()')
    // ctx.effect's disposer returns Promise<void>; our disposer API is
    // synchronous fire-and-forget — discard the (always-resolved) promise.
    const remove = () => void dispose()
    disposers.set(peer.id, remove)
    return remove
  }

  /**
   * Disconnect one registered peer by id (the connection-graph surface calls
   * this from the A2A view's disconnect action).
   * @param id - the branded peer id.
   * @returns true when the peer existed and was disconnected.
   */
  unregisterPeer(id: A2aPeerId): boolean {
    const dispose = this.peerDisposers.get(id)
    if (dispose === undefined) return false
    dispose()
    return true
  }

  /**
   * Enumerate registered peers in registration order.
   * @returns a snapshot array of the current peers.
   */
  list(): readonly A2aPeer[] {
    return [...this.peers.values()]
  }

  /**
   * Look up one peer by id.
   * @param id - the branded peer id.
   * @returns the peer, or `undefined` when not registered.
   */
  get(id: A2aPeerId): A2aPeer | undefined {
    return this.peers.get(id)
  }
}

/** Selection inputs for execution-time client-provider resolution. */
interface ClientSelection {
  /** The configured provider id, if any. */
  readonly configuredId?: string
  /** Providers registered for client transport. */
  readonly providers: ReadonlyMap<string, A2aClientProvider>
}

/**
 * The A2A client-transport registry. Registered as `ctx.a2aClients` (one
 * instance per context). Providers register named transports (the HTTP
 * implementation lives in this package); `request`/`stream` resolve the
 * provider at call time with the same rules as the web seam: a configured id
 * must be registered and usable, otherwise exactly one usable provider is
 * required, so selection never depends on registration order.
 */
export class A2aClientService extends Service {
  static Config: z<A2aClientServiceConfig> = z.object({
    clientProvider: z.string(),
  })

  private readonly providers = new Map<string, A2aClientProvider>()
  private readonly clientProviderId: string | undefined

  constructor(ctx: Context, config: A2aClientServiceConfig = {}) {
    super(ctx, 'a2aClients')
    this.clientProviderId = config.clientProvider
  }

  /**
   * Register a client transport provider. Throws {@link A2aError}
   * `A2A_DUPLICATE_PROVIDER` when its id is already registered. Returns a
   * disposer; disposed with the calling fiber.
   * @param provider - the provider; its `id` is the registry key.
   * @returns the disposer that unregisters the provider.
   */
  registerClientProvider(provider: A2aClientProvider): () => void {
    if (this.providers.has(provider.id)) {
      throw new A2aError(`an a2a client provider with id "${provider.id}" is already registered`, 'A2A_DUPLICATE_PROVIDER')
    }
    const providers = this.providers
    const dispose = this.ctx.effect(function* () {
      providers.set(provider.id, provider)
      yield () => providers.delete(provider.id)
    }, 'a2aClients.registerClientProvider()')
    // ctx.effect's disposer returns Promise<void>; our disposer API is
    // synchronous fire-and-forget — discard the (always-resolved) promise.
    return () => void dispose()
  }

  /**
   * Send one JSON-RPC request through the selected provider.
   * @param peer - the registered remote agent.
   * @param envelope - the JSON-RPC request envelope.
   * @param signal - optional cancellation signal.
   * @returns the success or error response envelope.
   */
  async request(
    peer: A2aPeer,
    envelope: A2aJsonRpcRequestMessage,
    signal?: AbortSignal,
  ): Promise<A2aJsonRpcMessage> {
    return this.providerFor(peer).request(peer, envelope, signal)
  }

  /**
   * Open a streaming method through the selected provider.
   * @param peer - the registered remote agent.
   * @param envelope - the JSON-RPC request envelope for a streaming method.
   * @param signal - optional cancellation signal closing the stream.
   * @returns the stream of response envelopes.
   */
  async *stream(
    peer: A2aPeer,
    envelope: A2aJsonRpcRequestMessage,
    signal?: AbortSignal,
  ): AsyncIterable<A2aJsonRpcMessage> {
    const provider = this.providerFor(peer)
    for await (const message of provider.stream(peer, envelope, signal)) {
      yield message
    }
  }

  /**
   * Resolve the transport provider for one peer: an explicit `peer.transport`
   * pins the provider id (`a2a-local` / `a2a-http`), otherwise the legacy
   * auto-selection applies (a configured id wins, then the single usable one).
   * @param peer - the registered remote agent.
   * @returns the transport provider.
   */
  private providerFor(peer: A2aPeer): A2aClientProvider {
    const selection = {
      providers: this.providers,
      ...this.clientProviderId !== undefined ? { configuredId: this.clientProviderId } : {},
    }
    if (peer.transport === undefined) {
      return resolveClientProvider(selection)
    }
    const providerId = peer.transport === 'local' ? A2A_LOCAL_CLIENT_PROVIDER_ID : A2A_HTTP_CLIENT_PROVIDER_ID
    const provider = this.providers.get(providerId)
    if (provider === undefined) {
      throw new A2aError(`a2a client provider "${providerId}" is not registered (needed by peer "${peer.name}")`, 'A2A_CLIENT_CONFIGURED_MISSING')
    }
    if (!provider.available()) {
      throw new A2aError(`a2a client provider "${providerId}" is registered but unavailable (needed by peer "${peer.name}")`, 'A2A_CLIENT_CONFIGURED_UNAVAILABLE')
    }
    return provider
  }
}

/** Config for the A2A client seam. */
export interface A2aClientServiceConfig {
  /** Explicit client-provider id. Omitted = auto-select when exactly one usable. */
  readonly clientProvider?: string
}

/** Resolve the selected client provider or throw the matching {@link A2aError}. */
function resolveClientProvider(selection: ClientSelection): A2aClientProvider {
  const { configuredId, providers } = selection
  if (configuredId !== undefined) {
    const provider = providers.get(configuredId)
    if (!provider) {
      throw new A2aError(`configured a2a client provider "${configuredId}" is not registered`, 'A2A_CLIENT_CONFIGURED_MISSING')
    }
    if (!provider.available()) {
      throw new A2aError(`configured a2a client provider "${configuredId}" is registered but unavailable`, 'A2A_CLIENT_CONFIGURED_UNAVAILABLE')
    }
    return provider
  }
  const usable = [...providers.values()].filter(provider => provider.available())
  const [single] = usable
  if (single === undefined) {
    throw new A2aError('no usable a2a client provider is registered', 'A2A_CLIENT_UNAVAILABLE')
  }
  if (usable.length > 1) {
    const ids = usable.map(provider => provider.id).join(', ')
    throw new A2aError(`multiple usable a2a client providers are registered (${ids}); configure one explicitly`, 'A2A_CLIENT_AMBIGUOUS')
  }
  return single
}

/** Cordis plugin name used by loader diagnostics. */
export const name = 'a2a'

/** The services the entry plugin itself consumes (mounting the seams). */
export const inject: string[] = []

/** One plugin configuration: tool family, optional inbound server, transport. */
export interface Config extends ToolConfig {
  /** Inbound A2A server to mount at load; omitted = serve only via `/a2a start`. */
  server?: A2aServerConfig
  /** Per-request fetch timeout for the HTTP client transport, in milliseconds. */
  timeoutMs?: number
}

export const Config: z<Config> = z.object({
  peers: z.array(z.object({
    name: z.string().required(),
    cardUrl: z.string().required(),
    credentialRef: z.string().role('credential-ref'),
  })).default([]),
  pollIntervalMs: z.number().default(1000),
  waitTimeoutMs: z.number().default(120_000),
  serverHost: z.string(),
  serverPort: z.number(),
  serverApiKey: z.string().role('secret'),
  server: z.object({
    agentId: z.string().required(),
    apiKey: z.string().role('secret'),
    host: z.string().default('127.0.0.1'),
    port: z.number().default(0),
    publicUrl: z.string(),
    card: z.object({
      name: z.string().default('DSH Workspace Agent'),
      description: z.string().default('DeepSeek Harness workspace agent exposed over the Agent2Agent protocol'),
      version: z.string().default('0.0.1'),
    }).default({
      name: 'DSH Workspace Agent',
      description: 'DeepSeek Harness workspace agent exposed over the Agent2Agent protocol',
      version: '0.0.1',
    }),
    budgetMaxRoundsPerTask: z.number(),
    budgetMaxTaskDurationMs: z.number(),
  }).default(undefined as never),
  timeoutMs: z.number().default(30_000),
})

/**
 * Mount the whole A2A capability by composing the child plugins: the two seam
 * services, the HTTP client transport, the tool family (and `/a2a` commands),
 * and — when configured — the inbound server. Each child plugin declares its
 * own `inject`, so cordis activates them in dependency order and owns their
 * disposers (HMR-safe); the entry plugin itself consumes nothing directly.
 * @param ctx - Cordis context.
 * @param config - plugin config with defaulted fields.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.plugin(A2aPeersService)
  ctx.plugin(A2aClientService)
  /* v8 ignore next 1 -- defensive: Config defaults timeoutMs, so the undefined branch never fires here */
  ctx.plugin(httpClientPlugin, { ...config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {} })
  if (config.server !== undefined) {
    ctx.plugin(serverPlugin, config.server)
  }
  ctx.plugin(toolPlugin, config)
}
