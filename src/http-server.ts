/**
 * The A2A JSON-RPC HTTP server transport: agent-card endpoint, bearer apiKey
 * check, JSON-RPC dispatch, and SSE streaming for streaming methods. Transport
 * only — the method handler is supplied by the composing package.
 * @module @dpskh/a2a/http-server
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  A2A_AGENT_CARD_PATH,
  JSON_RPC_INTERNAL_ERROR,
  JSON_RPC_INVALID_REQUEST,
  JSON_RPC_PARSE_ERROR,
} from './constants.ts'
import { parseJsonRpcMessage, serializeJsonRpcError, serializeJsonRpcSuccess } from './codec.ts'
import type { A2aAgentCard } from './types.ts'

/** One JSON-RPC method dispatch outcome. */
export type A2aHttpHandlerResult =
  | { kind: 'result'; result: unknown }
  | { kind: 'stream'; stream: AsyncIterable<unknown> }
  | { kind: 'error'; code: number; message: string; data?: readonly unknown[] }

/** Business boundary of the transport: translate one method call into an outcome. */
export interface A2aHttpHandler {
  /**
   * Handle one JSON-RPC method invocation.
   * @param method - the PascalCase A2A method name.
   * @param params - the raw request params object.
   * @returns a result, a stream, or an error outcome.
   */
  handle(method: string, params: unknown): Promise<A2aHttpHandlerResult>
}

/** Constructor options for the A2A HTTP server. */
export interface A2aHttpServerOptions {
  /** Bind host; defaults to `127.0.0.1`. */
  readonly host?: string
  /** Bind port; `0` asks the OS for an ephemeral port. */
  readonly port: number
  /** When set, `/rpc` requests must carry `Authorization: Bearer <apiKey>`. */
  readonly apiKey?: string
  /** The agent card served at `/.well-known/agent-card.json`. */
  readonly card: A2aAgentCard
  /** The JSON-RPC method handler. */
  readonly handler: A2aHttpHandler
  /** Maximum accepted request body bytes; defaults to 1 MiB. */
  readonly maxBodyBytes?: number
}

/** Default accepted request body cap. */
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024

/** The JSON-RPC endpoint path of this binding. */
const RPC_PATH = '/rpc'

/**
 * The A2A JSON-RPC transport server. Serves the agent card on
 * `/.well-known/agent-card.json`, accepts JSON-RPC 2.0 POSTs on `/rpc`, and
 * streams streaming methods as Server-Sent Events with full `jsonrpc`
 * envelopes. Malformed JSON yields `-32700`, non-request envelopes yield
 * `-32600`, and handler failures yield the handler's error outcome.
 */
export class A2aHttpServer {
  private readonly host: string
  private readonly bindPort: number
  private readonly apiKey: string | undefined
  private card: A2aAgentCard
  private readonly handler: A2aHttpHandler
  private readonly maxBodyBytes: number
  private server: Server | undefined
  private actualPort = 0

  constructor(options: A2aHttpServerOptions) {
    this.host = options.host ?? '127.0.0.1'
    this.bindPort = options.port
    this.apiKey = options.apiKey
    this.card = options.card
    this.handler = options.handler
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  }

  /** The actual listening port; meaningful after {@link start} resolves. */
  get port(): number {
    return this.actualPort
  }

  /**
   * Bind and start listening. Rejects on bind failure.
   * @returns a promise resolving once the server accepts connections.
   */
  start(): Promise<void> {
    if (this.server !== undefined) {
      return Promise.reject(new Error('a2a http server is already started'))
    }
    const server = createServer((req, res) => {
      void this.handleRequest(req, res)
    })
    this.server = server
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.bindPort, this.host, () => {
        server.off('error', reject)
        this.actualPort = (server.address() as AddressInfo).port
        resolve()
      })
    })
  }

  /**
   * Replace the served agent card (used when the advertised interface URL
   * becomes known only after binding, e.g. an ephemeral port).
   * @param card - the replacement card.
   */
  setCard(card: A2aAgentCard): void {
    this.card = card
  }

  /**
   * Stop listening and await connection drain.
   * @returns a promise resolving once the server closed.
   */
  close(): Promise<void> {
    const server = this.server
    this.server = undefined
    if (server === undefined) return Promise.resolve()
    return new Promise((resolve) => {
      server.close(() => { resolve() })
    })
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // A client disconnect mid-write surfaces as an 'error' event on the
    // response; the destroyed guards below skip writes after a disconnect,
    // and this listener absorbs the race between guard and write.
    /* v8 ignore next 1 -- defensive: disconnect tests skip the mid-write error by design */
    res.on('error', () => {})
    /* v8 ignore next 1 -- defensive: node:http always sets req.url for server requests */
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (req.method === 'GET' && url.pathname === A2A_AGENT_CARD_PATH) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(this.card))
      return
    }
    if (req.method === 'POST' && url.pathname === RPC_PATH) {
      await this.handleRpc(req, res)
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify(serializeJsonRpcError(null, JSON_RPC_INVALID_REQUEST, 'not found')))
  }

  private async handleRpc(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.apiKey !== undefined) {
      const authorization = req.headers.authorization
      if (authorization !== `Bearer ${this.apiKey}`) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify(serializeJsonRpcError(null, JSON_RPC_INVALID_REQUEST, 'unauthorized')))
        return
      }
    }
    let body: string
    try {
      body = await readBody(req, this.maxBodyBytes)
    } catch (error) {
      res.writeHead(413, { 'content-type': 'application/json' })
      res.end(JSON.stringify(serializeJsonRpcError(null, JSON_RPC_INVALID_REQUEST, String(error))))
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(body) as unknown
    } catch {
      this.respond(res, serializeJsonRpcError(null, JSON_RPC_PARSE_ERROR, 'Invalid JSON payload'))
      return
    }
    let envelope: ReturnType<typeof parseJsonRpcMessage>
    try {
      envelope = parseJsonRpcMessage(parsed)
    } catch {
      this.respond(res, serializeJsonRpcError(null, JSON_RPC_INVALID_REQUEST, 'Request payload validation error'))
      return
    }
    if (!('method' in envelope)) {
      this.respond(res, serializeJsonRpcError(null, JSON_RPC_INVALID_REQUEST, 'Request payload validation error'))
      return
    }
    const { id, method, params } = envelope
    let outcome: A2aHttpHandlerResult
    try {
      outcome = await this.handler.handle(method, params)
    } catch (error) {
      this.respond(res, serializeJsonRpcError(id, JSON_RPC_INTERNAL_ERROR, String(error)))
      return
    }
    if (outcome.kind === 'error') {
      this.respond(res, serializeJsonRpcError(id, outcome.code, outcome.message, outcome.data))
      return
    }
    if (outcome.kind === 'result') {
      this.respond(res, serializeJsonRpcSuccess(id, outcome.result))
      return
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      'connection': 'keep-alive',
    })
    try {
      for await (const item of outcome.stream) {
        if (res.destroyed) break
        res.write(`data: ${JSON.stringify(serializeJsonRpcSuccess(id, item))}\n\n`)
      }
    } catch (error) {
      if (!res.destroyed) {
        res.write(`data: ${JSON.stringify(serializeJsonRpcError(id, JSON_RPC_INTERNAL_ERROR, String(error)))}\n\n`)
      }
    }
    res.end()
  }

  private respond(res: ServerResponse, envelope: unknown): void {
    if (res.destroyed) return
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(envelope))
  }
}

/** Read the request body up to a byte cap. */
function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error('request body too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', reject)
  })
}
