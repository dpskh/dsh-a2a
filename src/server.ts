/**
 * The inbound A2A server: builds the agent card, wires the {@link A2aBridge}
 * onto the configured main agent, and hosts the A2A HTTP transport. The card's
 * interface URL derives from `publicUrl`, or from the actual bound address
 * when only `host`/`port` are configured. Mounted by the package's single
 * entry plugin when `server` config is present.
 * @module @dpskh/a2a/server
 */

import type { Context } from 'cordis'
import { A2A_JSONRPC_BINDING, A2A_PROTOCOL_VERSION } from './constants.ts'
import { parseAgentCard } from './codec.ts'
import type { A2aAgentCard } from './types.ts'
import { A2aHttpServer } from './http-server.ts'
import { SessionId } from '@deepseek-ai/dsh-session'
import { A2aBridge, type A2aBudget } from './bridge.ts'

export { A2aBridge } from './bridge.ts'
export type { A2aBudget, A2aBridgeOptions } from './bridge.ts'

declare module 'cordis' {
  interface Events {
    /**
     * The inbound A2A HTTP server began listening.
     * @param port - the bound TCP port.
     * @mode emit
     */
    'a2a/server-started'(port: number): void
  }
}

/** Inbound server config: target agent, transport, card text, and budget. */
export interface A2aServerConfig {
  /** Session id of the main agent whose session receives the A2A task threads. */
  agentId: string
  /** Bearer apiKey guarding `/rpc`; requests must send `Authorization: Bearer <apiKey>`. */
  apiKey?: string
  /** Bind host. */
  host?: string
  /** Bind port; `0` asks the OS for an ephemeral port. */
  port?: number
  /** Public base URL advertised in the agent card; defaults to the bound address. */
  publicUrl?: string
  /** Agent-card text overrides. */
  card?: {
    /** Human-readable agent name in the served card. */
    name?: string
    /** Human-readable description in the served card. */
    description?: string
    /** Agent version in the served card. */
    version?: string
  }
  /** Maximum message rounds per task; continuations beyond it are rejected. */
  budgetMaxRoundsPerTask?: number
  /** Maximum task lifetime in milliseconds; expiry fails the task. */
  budgetMaxTaskDurationMs?: number
}

/** Defaults applied at mount time, never inline in consumers. */
interface ResolvedServerConfig {
  agentId: string
  apiKey?: string
  host: string
  port: number
  publicUrl?: string
  card: Required<NonNullable<A2aServerConfig['card']>>
  budget: A2aBudget
}

/** Resolve the server spec from raw config; defaults are explicit here. */
function resolveServerConfig(config: A2aServerConfig): ResolvedServerConfig {
  return {
    agentId: config.agentId,
    ...config.apiKey !== undefined ? { apiKey: config.apiKey } : {},
    host: config.host ?? '127.0.0.1',
    port: config.port ?? 0,
    ...config.publicUrl !== undefined ? { publicUrl: config.publicUrl } : {},
    card: {
      name: config.card?.name ?? 'DSH Workspace Agent',
      description: config.card?.description
        ?? 'DeepSeek Harness workspace agent exposed over the Agent2Agent protocol',
      version: config.card?.version ?? '0.0.1',
    },
    budget: {
      ...config.budgetMaxRoundsPerTask !== undefined
        ? { maxRoundsPerTask: config.budgetMaxRoundsPerTask }
        : {},
      ...config.budgetMaxTaskDurationMs !== undefined
        ? { maxTaskDurationMs: config.budgetMaxTaskDurationMs }
        : {},
    },
  }
}

/** Build the agent card for one deployment. */
function buildCard(resolved: ResolvedServerConfig, rpcUrl: string): A2aAgentCard {
  return parseAgentCard({
    name: resolved.card.name,
    description: resolved.card.description,
    supportedInterfaces: [{
      url: rpcUrl,
      protocolBinding: A2A_JSONRPC_BINDING,
      protocolVersion: A2A_PROTOCOL_VERSION,
    }],
    version: resolved.card.version,
    capabilities: { streaming: true, pushNotifications: true },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [],
  })
}

/**
 * The inbound A2A server plugin: builds the agent card, wires the
 * {@link A2aBridge} onto the configured main agent, and hosts the A2A HTTP
 * transport. The card's interface URL derives from `publicUrl`, or from the
 * actual bound address when only `host`/`port` are configured. The plugin
 * declares `agents` because the bridge resolves the target agent from it.
 */
export const serverPlugin = {
  /** Cordis plugin name used by loader diagnostics. */
  name: 'a2a-server',
  /** The agent registry the bridge resolves the target agent from. */
  inject: ['agents'],
  apply(ctx: Context, config: A2aServerConfig): void {
    const resolved = resolveServerConfig(config)
    const bridge = new A2aBridge({
      ctx,
      resolveAgent: () => ctx.agents.get(SessionId(resolved.agentId)),
      budget: resolved.budget,
    })
    ctx.effect(async () => {
      const server = new A2aHttpServer({
        host: resolved.host,
        port: resolved.port,
        ...resolved.apiKey !== undefined ? { apiKey: resolved.apiKey } : {},
        card: buildCard(resolved, resolved.publicUrl ?? `${resolved.host}:${resolved.port}`),
        handler: bridge,
      })
      await server.start()
      ctx.emit('a2a/server-started', server.port)
      if (resolved.publicUrl === undefined) {
        const rpcUrl = `http://${resolved.host}:${server.port}`
        server.setCard(buildCard(resolved, `${rpcUrl}/rpc`))
      }
      return async () => {
        bridge.dispose()
        await server.close()
      }
    }, 'a2a.server()')
  },
}
