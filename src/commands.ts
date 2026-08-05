/**
 * The A2A command surface: `/a2a` (usage), `/a2a start` (expose this agent as
 * an A2A endpoint and print a join code), and `/a2a join <code>` (register the
 * peer described by a join code). Joining decides the transport by comparing
 * the code's host/port with the local server's: identical means the peer is an
 * agent in this process (`local`, routed through `ctx.agents`), anything else
 * means another process (`http`).
 * @module @dpskh/a2a/commands
 */

import type { Context } from 'cordis'
import { A2aError } from './error.ts'
import { A2aPeerId } from './brand.ts'
import { A2A_AGENT_CARD_PATH, A2A_LOCAL_CLIENT_PROVIDER_ID } from './constants.ts'
import type { A2aPeer } from './types.ts'
import { serverPlugin } from './server.ts'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { CommandInvocation } from '@deepseek-ai/dsh-commands'
import { A2A_LOCAL_CARD_PREFIX, A2aLocalClientProvider } from './local.ts'
import { decodeJoinCode, encodeJoinCode, type A2aJoinCodePayload } from './join-code.ts'

/** One bound A2A endpoint of this process. */
interface LocalEndpoint {
  /** Bind host of the local server. */
  readonly host: string
  /** Bound TCP port of the local server. */
  readonly port: number
}

/** Plugin config for the command surface. */
export interface A2aCommandsConfig {
  /** Bind host used when `/a2a start` auto-mounts the local server. */
  readonly host?: string
  /** Bind port for auto-mount; `0` asks the OS for an ephemeral port. */
  readonly port?: number
  /** Bearer apiKey for an auto-mounted local server. */
  readonly apiKey?: string
}

/** Command handler outcome; the UI renders `text` directly. */
export type A2aCommandResult = { readonly kind: 'success'; readonly text: string } | { readonly kind: 'error'; readonly text: string }

/**
 * Register `/a2a`, `/a2a start`, and `/a2a join` on `ctx.commands`.
 * @param ctx - Cordis context carrying the a2a seams and command registry.
 * @param config - command-surface config.
 * @returns the disposer that unregisters the command and its dynamic peers.
 */
export function applyCommands(ctx: Context, config: A2aCommandsConfig): () => void {
  const resolved = {
    host: config.host ?? '127.0.0.1',
    port: config.port ?? 0,
    ...config.apiKey !== undefined ? { apiKey: config.apiKey } : {},
  }
  let local: LocalEndpoint | undefined
  let localProvider: A2aLocalClientProvider | undefined
  let providerDisposer: (() => void) | undefined
  const peerDisposers: Array<() => void> = []

  // Record the server's bound port whenever one starts, so `/a2a start`
  // reuses a configured server instead of mounting a second one.
  const onServerStarted = ctx.on('a2a/server-started', (port) => {
    local = { host: resolved.host, port }
  })

  const ensureProvider = (): A2aLocalClientProvider => {
    if (localProvider !== undefined) return localProvider
    const provider = new A2aLocalClientProvider({
      ctx,
      // `agents` is optional (a workspace may use A2A without any agent);
      // `ctx.get` reads the global store instead of the inject proxy.
      resolveAgent: agentId => ctx.get('agents')?.get(SessionId(agentId)),
    })
    providerDisposer = ctx.a2aClients.registerClientProvider(provider)
    localProvider = provider
    return provider
  }

  const commands = ctx.get('commands')
  const unregister = commands === undefined
    ? () => {}
    : commands.register({
      name: 'a2a',
      description: 'Expose this workspace as an A2A agent or join another one',
      input: { hint: 'start | join <code>' },
      handler: invocation => handleA2a(invocation, {
        ctx,
        resolved,
        local: () => local,
        setLocal: (endpoint) => { local = endpoint },
        ensureProvider,
        registerPeer: (peer) => {
          peerDisposers.push(ctx.a2aPeers.registerPeer(peer))
        },
      }),
    })
  return () => {
    onServerStarted()
    unregister()
    for (const dispose of peerDisposers.splice(0)) dispose()
    providerDisposer?.()
    providerDisposer = undefined
    localProvider = undefined
  }
}

/** Handler context shared by the command branches. */
interface CommandEnv {
  readonly ctx: Context
  readonly resolved: { host: string; port: number; apiKey?: string }
  readonly local: () => LocalEndpoint | undefined
  readonly setLocal: (endpoint: LocalEndpoint) => void
  readonly ensureProvider: () => A2aLocalClientProvider
  readonly registerPeer: (peer: A2aPeer) => void
}

/** Dispatch one `/a2a ...` invocation. */
async function handleA2a(invocation: CommandInvocation, env: CommandEnv): Promise<A2aCommandResult> {
  const [verb, ...rest] = invocation.rawInput.trim().split(/\s+/)
  if (verb === '') {
    return {
      kind: 'success',
      text: 'a2a — agent-to-agent collaboration\n\n'
        + '  /a2a start         expose this workspace and print a join code\n'
        + '  /a2a join <code>    join the workspace described by a join code',
    }
  }
  if (verb === 'start') return startA2a(invocation, env)
  if (verb === 'join') {
    const code = rest.join('').trim()
    if (code === '') {
      return { kind: 'error', text: '/a2a join requires a join code: /a2a join <code>' }
    }
    return joinA2a(code, env, String(invocation.agent.id))
  }
  return { kind: 'error', text: `unknown a2a verb "${verb}"; try /a2a start or /a2a join <code>` }
}

/** `/a2a start`: ensure the local server is up and print its join code. */
async function startA2a(invocation: CommandInvocation, env: CommandEnv): Promise<A2aCommandResult> {
  const known = env.local()
  if (known !== undefined) {
    return joinCodeMessage(invocation, env.resolved, known)
  }
  const mounted = await mountLocalServer(invocation, env)
  /* v8 ignore next 1 -- defensive: cordis never propagates async effect startup errors */
  if (mounted.kind === 'error') return mounted
  return joinCodeMessage(invocation, env.resolved, mounted.endpoint)
}

/** Mount the inbound a2a-server for the invoking agent and wait for its port. */
async function mountLocalServer(
  invocation: CommandInvocation,
  env: CommandEnv,
): Promise<{ kind: 'success'; endpoint: LocalEndpoint } | { kind: 'error'; text: string }> {
  const agentId = String(invocation.agent.id)
  let timer: NodeJS.Timeout | undefined
  const started = new Promise<number>((resolve, reject) => {
    /* v8 ignore next 4 -- defensive: the server plugin always reports its port */
    timer = setTimeout(() => {
      reject(new Error('a2a server did not report a port within 10s'))
    }, 10_000)
    env.ctx.on('a2a/server-started', (port) => {
      clearTimeout(timer)
      resolve(port)
    })
  })
  try {
    await env.ctx.plugin(serverPlugin, {
      agentId,
      host: env.resolved.host,
      port: env.resolved.port,
      ...env.resolved.apiKey !== undefined ? { apiKey: env.resolved.apiKey } : {},
    })
  }
  /* v8 ignore next 3 -- defensive: cordis logs async effect failures instead of rejecting ctx.plugin */
  catch (error) {
    clearTimeout(timer)
    return { kind: 'error', text: `failed to start the a2a server: ${String(error)}` }
  }
  let port: number | undefined
  /* v8 ignore next 5 -- defensive: the started promise only rejects on the timeout above */
  try {
    port = await started
  } catch {
    return { kind: 'error', text: 'the a2a server did not report a bound port' }
  }
  const endpoint = { host: env.resolved.host, port }
  env.setLocal(endpoint)
  return { kind: 'success', endpoint }
}

/** Render the join code for the current endpoint. */
function joinCodeMessage(
  invocation: CommandInvocation,
  resolved: { host: string; port: number; apiKey?: string },
  endpoint: LocalEndpoint,
): { kind: 'success'; text: string } {
  const payload: A2aJoinCodePayload = {
    agentId: String(invocation.agent.id),
    host: endpoint.host,
    port: endpoint.port,
    ...resolved.apiKey !== undefined ? { apiKey: resolved.apiKey } : {},
  }
  const code = encodeJoinCode(payload)
  return {
    kind: 'success',
    text: `a2a endpoint ready: ${endpoint.host}:${endpoint.port} (agent ${payload.agentId})\n\njoin code:\n${code}`,
  }
}

/**
 * `/a2a join <code>`: decode, decide the transport, and register the peer.
 * Local joins are bidirectional: besides registering the peer, the invoking
 * agent is registered as a local peer of its own, so the joined agent can
 * initiate conversations back (both directions share this process's peer
 * registry and the a2a-local transport routes through `ctx.agents`).
 * @param code - the join code from the peer's `/a2a start`.
 * @param env - the command environment.
 * @param callerAgentId - id of the invoking agent, registered as the local
 *   peer the joined agent can reach this side with.
 */
function joinA2a(
  code: string,
  env: CommandEnv,
  callerAgentId: string,
): A2aCommandResult {
  let payload: A2aJoinCodePayload
  try {
    payload = decodeJoinCode(code)
  } catch (error) {
    return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
  }
  const endpoint = env.local()
  const isLocal = endpoint !== undefined
    && endpoint.host === payload.host
    && endpoint.port === payload.port
  if (isLocal) {
    return joinLocal(payload, env, callerAgentId)
  }
  return joinHttp(payload, env)
}

/**
 * Register an in-process peer routed through `ctx.agents`. The invoking
 * agent is registered alongside (idempotently), so the joined agent's
 * `a2a_peers` lists this side and it can start conversations back.
 * @param payload - the decoded join-code endpoint.
 * @param env - the command environment.
 * @param callerAgentId - id of the invoking agent; registered as the local
 *   peer the joined agent can reach this side with.
 */
function joinLocal(payload: A2aJoinCodePayload, env: CommandEnv, callerAgentId: string): A2aCommandResult {
  // `agents` is optional; `ctx.get` reads the global store instead of the
  // inject proxy, so a workspace without agents fails with a clear message.
  const agent = env.ctx.get('agents')?.get(SessionId(payload.agentId))
  if (agent === undefined) {
    return { kind: 'error', text: `agent "${payload.agentId}" is not registered in this process` }
  }
  env.ensureProvider()
  const name = payload.workspace ?? payload.agentId
  env.registerPeer({
    id: A2aPeerId(name),
    name,
    cardUrl: `${A2A_LOCAL_CARD_PREFIX}${payload.agentId}`,
    transport: 'local',
  })
  // The joined agent can answer back only if this side is a peer too; skip
  // when the caller already registered itself (idempotent repeat joins).
  if (env.ctx.a2aPeers.get(A2aPeerId(callerAgentId)) === undefined) {
    env.registerPeer({
      id: A2aPeerId(callerAgentId),
      name: callerAgentId,
      cardUrl: `${A2A_LOCAL_CARD_PREFIX}${callerAgentId}`,
      transport: 'local',
    })
  }
  return { kind: 'success', text: `joined ${name} (local agent ${payload.agentId}); ${name} can now reach you back as ${callerAgentId}` }
}

/** Register a remote peer over the HTTP wire. */
function joinHttp(payload: A2aJoinCodePayload, env: CommandEnv): A2aCommandResult {
  const name = payload.workspace ?? payload.agentId
  env.registerPeer({
    id: A2aPeerId(name),
    name,
    cardUrl: `http://${payload.host}:${payload.port}${A2A_AGENT_CARD_PATH}`,
    transport: 'http',
    ...payload.apiKey !== undefined ? { token: payload.apiKey } : {},
  })
  return { kind: 'success', text: `joined ${name} (http ${payload.host}:${payload.port})` }
}

/** Re-exported for tests.
 * @param code - a join code string.
 * @returns the decoded endpoint payload.
 */
export function decodeJoinCodeForTest(code: string): A2aJoinCodePayload {
  return decodeJoinCode(code)
}

/** Re-exported for tests.
 * @param payload - the endpoint descriptor.
 * @returns the encoded join code string.
 */
export function encodeJoinCodeForTest(payload: A2aJoinCodePayload): string {
  return encodeJoinCode(payload)
}

/** Error helper used by tests.
 * @param error - a thrown value.
 * @returns whether the error is an `A2A_CLIENT_JOIN` failure.
 */
export function isJoinError(error: unknown): boolean {
  return error instanceof A2aError && error.code === 'A2A_CLIENT_JOIN'
}

/** Provider id constant re-exported for tests. */
export const LOCAL_PROVIDER_ID = A2A_LOCAL_CLIENT_PROVIDER_ID
