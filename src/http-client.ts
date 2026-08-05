/**
 * The fetch-based A2A JSON-RPC client transport. One instance per plugin
 * registration; the plugin wires credential resolution through `ctx.credentials`
 * when that service is composed.
 * @module @dpskh/a2a/http-client
 */

import { A2A_JSONRPC_BINDING, A2A_PROTOCOL_VERSION } from './constants.ts'
import { A2aError } from './error.ts'
import { parseAgentCard, parseJsonRpcMessage } from './codec.ts'
import type {
  A2aAgentCard,
  A2aClientProvider,
  A2aJsonRpcMessage,
  A2aJsonRpcRequestMessage,
  A2aPeer,
} from './types.ts'
import type { Context } from 'cordis'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'

/** Stable provider id registered on `ctx.a2aClients`. */
export const HTTP_A2A_CLIENT_PROVIDER_ID = 'a2a-http'

/** Resolve one credential reference to its secret value, or `undefined` when unavailable. */
export type A2aCredentialResolver = (ref: CredentialRef) => Promise<string | undefined>

/** Constructor options for the HTTP client provider. */
export interface HttpA2aClientOptions {
  /** Per-request fetch timeout in milliseconds. */
  timeoutMs: number
  /** Resolve a peer's credential reference to a bearer token. */
  resolveCredential: A2aCredentialResolver
}

interface JsonRpcEndpoint {
  readonly url: string
  readonly tenant?: string
}

/**
 * The HTTP(S) A2A client transport. Registered as an `A2aClientProvider` on
 * `ctx.a2aClients`. Every request rejects redirects (credential-bearing),
 * sends the `A2A-Version` service-parameter header, and applies the peer's
 * bearer credential when referenced. The peer's JSON-RPC interface is resolved
 * from its agent card, fetching the card from `peer.cardUrl` when not already
 * attached; cards are re-fetched per request (caching is deferred).
 */
export class HttpA2aClientProvider implements A2aClientProvider {
  readonly id = HTTP_A2A_CLIENT_PROVIDER_ID
  private readonly timeoutMs: number
  private readonly resolveCredential: A2aCredentialResolver

  constructor(options: HttpA2aClientOptions) {
    this.timeoutMs = options.timeoutMs
    this.resolveCredential = options.resolveCredential
  }

  /** Node 22+ exposes the fetch API; absence means the transport cannot run. */
  available(): boolean {
    return typeof fetch === 'function'
  }

  async request(
    peer: A2aPeer,
    envelope: A2aJsonRpcRequestMessage,
    signal?: AbortSignal,
  ): Promise<A2aJsonRpcMessage> {
    const endpoint = await this.resolveEndpoint(peer, signal)
    const authorization = await this.authorization(peer)
    const text = await this.postText(endpoint, JSON.stringify(envelope), authorization, signal)
    return parseJsonRpcMessage(JSON.parse(text) as unknown)
  }

  async *stream(
    peer: A2aPeer,
    envelope: A2aJsonRpcRequestMessage,
    signal?: AbortSignal,
  ): AsyncIterable<A2aJsonRpcMessage> {
    const endpoint = await this.resolveEndpoint(peer, signal)
    const authorization = await this.authorization(peer)
    const response = await this.fetchPost(endpoint, JSON.stringify(envelope), authorization, signal)
    if (!response.ok) {
      throw new A2aError(`a2a http stream failed with status ${response.status}`, 'A2A_HTTP_STATUS')
    }
    /* v8 ignore next 3 -- defensive: undici always yields a (possibly empty) body stream, never null */
    if (response.body === null) {
      throw new A2aError('a2a http stream returned no body', 'A2A_HTTP_TRANSPORT')
    }
    yield* parseSseMessages(response.body)
  }

  private async resolveEndpoint(peer: A2aPeer, signal?: AbortSignal): Promise<JsonRpcEndpoint> {
    const card = peer.card ?? await this.fetchCard(peer.cardUrl, signal)
    const iface = card.supportedInterfaces.find(
      candidate => candidate.protocolBinding === A2A_JSONRPC_BINDING,
    )
    if (iface === undefined) {
      throw new A2aError(
        `agent card at ${peer.cardUrl} declares no ${A2A_JSONRPC_BINDING} interface`,
        'A2A_HTTP_INTERFACE',
      )
    }
    return {
      url: iface.url,
      ...iface.tenant !== undefined ? { tenant: iface.tenant } : {},
    }
  }

  private async fetchCard(cardUrl: string, signal?: AbortSignal): Promise<A2aAgentCard> {
    let response: Response
    try {
      response = await fetch(cardUrl, {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: requestSignal(signal, this.timeoutMs),
      })
    } catch (error) {
      if (signal?.aborted === true) throw error
      throw this.transportFailure('fetch agent card', error)
    }
    if (!response.ok) {
      throw new A2aError(`agent card fetch from ${cardUrl} failed with status ${response.status}`, 'A2A_HTTP_STATUS')
    }
    return parseAgentCard(JSON.parse(await response.text()) as unknown)
  }

  private async authorization(peer: A2aPeer): Promise<string | undefined> {
    if (peer.token !== undefined) return `Bearer ${peer.token}`
    if (peer.credentialRef === undefined) return undefined
    const token = await this.resolveCredential(peer.credentialRef)
    return token === undefined ? undefined : `Bearer ${token}`
  }

  private async postText(
    endpoint: JsonRpcEndpoint,
    body: string,
    authorization: string | undefined,
    signal?: AbortSignal,
  ): Promise<string> {
    const response = await this.fetchPost(endpoint, body, authorization, signal)
    if (!response.ok) {
      throw new A2aError(`a2a http request failed with status ${response.status}`, 'A2A_HTTP_STATUS')
    }
    return response.text()
  }

  private async fetchPost(
    endpoint: JsonRpcEndpoint,
    body: string,
    authorization: string | undefined,
    signal?: AbortSignal,
  ): Promise<Response> {
    try {
      return await fetch(endpoint.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'accept': 'application/json, text/event-stream',
          'a2a-version': A2A_PROTOCOL_VERSION,
          ...endpoint.tenant !== undefined ? { tenant: endpoint.tenant } : {},
          ...authorization !== undefined ? { authorization } : {},
        },
        body,
        redirect: 'error',
        signal: requestSignal(signal, this.timeoutMs),
      })
    } catch (error) {
      if (signal?.aborted === true) throw error
      throw this.transportFailure(`POST ${endpoint.url}`, error)
    }
  }

  private transportFailure(what: string, cause: unknown): A2aError {
    return new A2aError(`a2a http transport failure while trying to ${what}: ${String(cause)}`, 'A2A_HTTP_TRANSPORT', { cause })
  }
}

/** Combine a caller signal with the request timeout. */
function requestSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  return signal === undefined
    ? AbortSignal.timeout(timeoutMs)
    : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
}

/**
 * Parse an SSE byte stream into JSON-RPC envelopes. Each event's `data` lines
 * are joined and parsed as one JSON-RPC message; comment and keep-alive frames
 * are skipped.
 * @param body - the fetch response body stream.
 * @returns the parsed envelopes in arrival order.
 */
export async function* parseSseMessages(body: ReadableStream<Uint8Array>): AsyncIterable<A2aJsonRpcMessage> {
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true })
    let boundary = buffer.indexOf('\n\n')
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary)
      buffer = buffer.slice(boundary + 2)
      const message = parseSseFrame(frame)
      if (message !== undefined) yield message
      boundary = buffer.indexOf('\n\n')
    }
  }
  const tail = buffer.trim()
  if (tail.length > 0) {
    const message = parseSseFrame(tail)
    if (message !== undefined) yield message
  }
}

/** Parse one SSE event frame; returns `undefined` for comment or keep-alive frames. */
function parseSseFrame(frame: string): A2aJsonRpcMessage | undefined {
  const data: string[] = []
  for (const line of frame.split('\n')) {
    if (line.startsWith('data:')) {
      data.push(line.slice(5).replace(/^ /, ''))
    }
  }
  if (data.length === 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(data.join('\n')) as unknown
  } catch (cause) {
    throw new A2aError('a2a http sse frame is not valid JSON', 'A2A_INVALID_JSONRPC', { cause })
  }
  return parseJsonRpcMessage(parsed)
}

/** Plugin config: the client's per-request timeout. */
export interface HttpClientConfig {
  /** Per-request fetch timeout in milliseconds. */
  timeoutMs?: number
}

/**
 * The HTTP client transport plugin: registers {@link HttpA2aClientProvider}
 * on `ctx.a2aClients`. Credentials are resolved through `ctx.credentials`
 * when that service is composed.
 */
export const httpClientPlugin = {
  /** Cordis plugin name used by loader diagnostics. */
  name: 'a2a-http-client',
  /** The client seam this provider registers into. */
  inject: ['a2aClients'],
  apply(ctx: Context, config: HttpClientConfig): void {
    const provider = new HttpA2aClientProvider({
      timeoutMs: config.timeoutMs ?? 30_000,
      resolveCredential: async (ref) => {
        const credentials = ctx.get('credentials')
        if (credentials === undefined) return undefined
        return (await credentials.resolve(ref))?.value
      },
    })
    ctx.effect(() => ctx.a2aClients.registerClientProvider(provider), 'a2aClients.registerClientProvider()')
  },
}
