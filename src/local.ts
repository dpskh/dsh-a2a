/**
 * The in-process A2A transport: routes JSON-RPC envelopes to an agent living
 * in the same Cordis context through a per-agent {@link A2aBridge}, so two
 * workspaces loaded into one process talk A2A without HTTP. Registered as
 * `ctx.a2aClients` provider `a2a-local`; peers whose `transport` is `local`
 * (decided at join time by comparing host/port with the local server) route
 * here, others keep the HTTP wire.
 * @module @dpskh/a2a/local
 */

import type { Context } from 'cordis'
import { A2aError } from './error.ts'
import { A2A_LOCAL_CLIENT_PROVIDER_ID } from './constants.ts'
import { serializeJsonRpcError, serializeJsonRpcSuccess } from './codec.ts'
import type {
  A2aClientProvider,
  A2aJsonRpcMessage,
  A2aJsonRpcRequestMessage,
  A2aPeer,
} from './types.ts'
import { A2aBridge, type A2aBudget, type A2aBridgeOptions } from './bridge.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'

/** Stable provider id registered on `ctx.a2aClients`. */
export const A2A_LOCAL_PROVIDER_ID = A2A_LOCAL_CLIENT_PROVIDER_ID

/** The target agent id encoded in a local peer's `cardUrl` (`dsh-local://<agentId>`). */
export const A2A_LOCAL_CARD_PREFIX = 'dsh-local://'

/** Options for the in-process transport provider. */
export interface A2aLocalClientOptions {
  /** Cordis context carrying the target agents' session event streams. */
  readonly ctx: Context
  /** Resolve the target agent for one peer; `undefined` means not registered. */
  readonly resolveAgent: (agentId: string) => Agent | undefined
  /** Conversation-budget limits for local task threads. */
  readonly budget?: A2aBudget
}

/**
 * The in-process A2A client transport. Each local peer gets a dedicated
 * {@link A2aBridge} bound to its target agent; requests are handled directly
 * through the bridge (task ↔ message-thread state machine) and the handler
 * outcome is wrapped back into a JSON-RPC envelope — the same conversion the
 * HTTP server applies, minus the wire.
 */
export class A2aLocalClientProvider implements A2aClientProvider {
  readonly id = A2A_LOCAL_PROVIDER_ID
  private readonly ctx: Context
  private readonly resolveAgent: A2aLocalClientOptions['resolveAgent']
  private readonly budget: A2aBudget
  private readonly bridges = new Map<string, A2aBridge>()

  constructor(options: A2aLocalClientOptions) {
    this.ctx = options.ctx
    this.resolveAgent = options.resolveAgent
    this.budget = options.budget ?? {}
  }

  /** The local transport is always usable; it needs no external process. */
  available(): boolean {
    return true
  }

  /**
   * Send one JSON-RPC request to the peer's in-process agent.
   * @param peer - the registered local peer; its `transport` must be `local`.
   * @param envelope - the JSON-RPC request envelope.
   * @returns the success or error response envelope.
   */
  async request(
    peer: A2aPeer,
    envelope: A2aJsonRpcRequestMessage,
  ): Promise<A2aJsonRpcMessage> {
    const target = localTarget(peer)
    const bridge = this.bridgeFor(target)
    let outcome: Awaited<ReturnType<A2aBridge['handle']>>
    try {
      outcome = await bridge.handle(envelope.method, envelope.params)
    } catch (error) {
      return serializeJsonRpcError(envelope.id, -32603, String(error))
    }
    return outcomeToEnvelope(envelope.id, outcome)
  }

  /**
   * Open a streaming method against the peer's in-process agent. The bridge
   * streams `{ task, statusUpdate }` items; each item is wrapped as a
   * successful JSON-RPC envelope, matching the HTTP SSE shape.
   * @param peer - the registered local peer.
   * @param envelope - the JSON-RPC request envelope for a streaming method.
   * @returns the stream of response envelopes.
   */
  async *stream(
    peer: A2aPeer,
    envelope: A2aJsonRpcRequestMessage,
  ): AsyncIterable<A2aJsonRpcMessage> {
    const target = localTarget(peer)
    const bridge = this.bridgeFor(target)
    let outcome: Awaited<ReturnType<A2aBridge['handle']>>
    try {
      outcome = await bridge.handle(envelope.method, envelope.params)
    } catch (error) {
      yield serializeJsonRpcError(envelope.id, -32603, String(error))
      return
    }
    if (outcome.kind !== 'stream') {
      yield outcomeToEnvelope(envelope.id, outcome)
      return
    }
    for await (const item of outcome.stream) {
      yield serializeJsonRpcSuccess(envelope.id, item)
    }
  }

  /** Dispose every bridge bound by this provider. */
  dispose(): void {
    for (const bridge of this.bridges.values()) bridge.dispose()
    this.bridges.clear()
  }

  /** Get or create the bridge serving one local peer's target agent. */
  private bridgeFor(agentId: string): A2aBridge {
    const existing = this.bridges.get(agentId)
    if (existing !== undefined) return existing
    const options: A2aBridgeOptions = {
      ctx: this.ctx,
      resolveAgent: () => this.resolveAgent(agentId),
      budget: this.budget,
    }
    const bridge = new A2aBridge(options)
    this.bridges.set(agentId, bridge)
    return bridge
  }
}

/** Read the in-process target agent id off a peer, rejecting non-local peers. */
function localTarget(peer: A2aPeer): string {
  if (peer.transport !== 'local') {
    throw new A2aError(`peer "${peer.name}" is not a local transport peer`, 'A2A_CLIENT_TRANSPORT')
  }
  const prefix = A2A_LOCAL_CARD_PREFIX
  if (!peer.cardUrl.startsWith(prefix) || peer.cardUrl.length === prefix.length) {
    throw new A2aError(`local peer cardUrl must be "${prefix}<agentId>", got "${peer.cardUrl}"`, 'A2A_CLIENT_TRANSPORT')
  }
  return peer.cardUrl.slice(prefix.length)
}

/** Convert a bridge handler outcome into a JSON-RPC response envelope. */
function outcomeToEnvelope(
  id: number | string,
  outcome: Awaited<ReturnType<A2aBridge['handle']>>,
): A2aJsonRpcMessage {
  if (outcome.kind === 'error') {
    return serializeJsonRpcError(id, outcome.code, outcome.message, outcome.data)
  }
  if (outcome.kind === 'result') {
    return serializeJsonRpcSuccess(id, outcome.result)
  }
  return serializeJsonRpcError(id, -32603, 'streaming outcome in a non-streaming request')
}
