/**
 * The mesh hub HTTP server: plain JSON routes for projects, members, and
 * inbox operations. Transport only — registry and inbox are supplied by the
 * composing package; every failure folds into `{error: {code, message}}`.
 * The standard A2A interop face (agent card + /rpc) mounts on the same port
 * in a later layer.
 * @module @dpskh/a2a/hub/server
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { A2aError } from '../error.ts'
import type { A2aHubInbox } from './inbox.ts'
import type { A2aHubRegistry } from './registry.ts'
import type { A2aMessageDraft } from './types.ts'

/** Name validation: printable ASCII, no `/` (composite keys depend on it). */
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/

/** Maximum accepted request body bytes. */
const MAX_BODY_BYTES = 2 * 1024 * 1024

/** One route outcome. */
type RouteResult = { result: unknown } | { error: { code: string; message: string } }

/** Route table: method name → handler. */
type RouteTable = Record<string, (params: Record<string, unknown>) => Promise<RouteResult>>

/** Constructor options for the mesh hub server. */
export interface A2aHubServerOptions {
  /** Bind host; defaults to `127.0.0.1`. */
  readonly host?: string
  /** Bind port; `0` asks the OS for an ephemeral port. */
  readonly port: number
  /** Inclusive upper port bound; `EADDRINUSE` walks up to it before failing. */
  readonly maxPort?: number
  /** The project/member registry. */
  readonly registry: A2aHubRegistry
  /** The inbox. */
  readonly inbox: A2aHubInbox
}

type Params = Record<string, unknown>

function paramString(params: Params, name: string): string {
  const value = params[name]
  if (typeof value !== 'string' || value.length === 0) {
    throw new A2aError(`missing or invalid parameter: ${name}`, 'A2A_BAD_REQUEST')
  }
  return value
}

function paramOptionalString(params: Params, name: string): string | undefined {
  const value = params[name]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new A2aError(`invalid parameter: ${name}`, 'A2A_BAD_REQUEST')
  return value
}

function paramNumber(params: Params, name: string): number {
  const value = params[name]
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new A2aError(`missing or invalid parameter: ${name}`, 'A2A_BAD_REQUEST')
  }
  return value
}

function paramStringArray(params: Params, name: string): string[] {
  const value = params[name]
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new A2aError(`invalid parameter: ${name}`, 'A2A_BAD_REQUEST')
  }
  return value as string[]
}

function paramBoolean(params: Params, name: string): boolean {
  const value = params[name]
  if (value !== undefined && typeof value !== 'boolean') {
    throw new A2aError(`invalid parameter: ${name}`, 'A2A_BAD_REQUEST')
  }
  return value === true
}

function paramOptionalBoolean(params: Params, name: string): boolean | undefined {
  const value = params[name]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new A2aError(`invalid parameter: ${name}`, 'A2A_BAD_REQUEST')
  return value
}

/** Validate a name against the mesh name rule. */
function assertName(name: string): string {
  if (!NAME_RE.test(name)) {
    throw new A2aError(`invalid name (must match ${NAME_RE}): ${name}`, 'A2A_BAD_REQUEST')
  }
  return name
}

/** Read one draft's fields off the wire. */
function draftOf(params: Params): A2aMessageDraft {
  const raw = params.draft
  if (raw === undefined || typeof raw !== 'object' || raw === null) {
    throw new A2aError('missing or invalid parameter: draft', 'A2A_BAD_REQUEST')
  }
  const draft = raw as Params
  return {
    msgId: assertName(paramString(draft, 'msgId')),
    project: assertName(paramString(draft, 'project')),
    from: assertName(paramString(draft, 'from')),
    to: assertName(paramString(draft, 'to')),
    text: paramString(draft, 'text'),
    ...(paramOptionalString(draft, 'replyTo') === undefined
      ? {}
      : { replyTo: paramOptionalString(draft, 'replyTo') as string }),
    ...(paramOptionalString(draft, 'replyToRef') === undefined
      ? {}
      : { replyToRef: paramOptionalString(draft, 'replyToRef') as string }),
    ...(paramOptionalBoolean(draft, 'expectReply') === undefined
      ? {}
      : { expectReply: paramOptionalBoolean(draft, 'expectReply') as boolean }),
  }
}

/**
 * The mesh hub transport. Serves `/healthz` and the `/api/<method>` routes
 * over one HTTP server; the caller owns the registry and inbox lifetimes.
 */
export class A2aHubServer {
  private readonly host: string
  private readonly bindPort: number
  private readonly maxPort: number
  private readonly routes: RouteTable
  private server: Server | undefined

  /**
   * @param options - bind address (with an optional port range to walk up on
   * `EADDRINUSE`) plus the registry and inbox backing the routes.
   */
  constructor(options: A2aHubServerOptions) {
    this.host = options.host ?? '127.0.0.1'
    this.bindPort = options.port
    this.maxPort = options.maxPort ?? options.port
    if (this.maxPort < this.bindPort) {
      throw new A2aError(`invalid hub port range: maxPort ${this.maxPort} is below port ${this.bindPort}`, 'A2A_BAD_REQUEST')
    }
    const registry = options.registry
    const inbox = options.inbox
    this.routes = {
      'projects.create': async (params) => {
        const name = assertName(paramString(params, 'name'))
        const project = await registry.createProject(name, {
          ...(paramOptionalString(params, 'displayName') === undefined
            ? {}
            : { displayName: paramOptionalString(params, 'displayName') as string }),
          ...(paramOptionalString(params, 'description') === undefined
            ? {}
            : { description: paramOptionalString(params, 'description') as string }),
        })
        return { result: { project } }
      },
      'projects.list': () => Promise.resolve({ result: { projects: registry.listProjects() } }),
      'projects.delete': async (params) => {
        const name = assertName(paramString(params, 'name'))
        return { result: { deleted: await registry.deleteProject(name) } }
      },
      'members.register': async (params) => {
        const project = assertName(paramString(params, 'project'))
        const agentId = assertName(paramString(params, 'agentId'))
        const registered = await registry.register({
          project,
          agentId,
          cwd: paramString(params, 'cwd'),
          pid: paramNumber(params, 'pid'),
          ...(paramOptionalString(params, 'sessionId') === undefined
            ? {}
            : { sessionId: paramOptionalString(params, 'sessionId') as string }),
          caps: paramStringArray(params, 'caps'),
          ...(paramOptionalString(params, 'displayName') === undefined
            ? {}
            : { displayName: paramOptionalString(params, 'displayName') as string }),
        })
        return { result: registered }
      },
      'members.heartbeat': async (params) => {
        const project = assertName(paramString(params, 'project'))
        const agentId = assertName(paramString(params, 'agentId'))
        const member = await registry.heartbeat(project, agentId, paramString(params, 'leaseToken'))
        return { result: { member } }
      },
      'members.unregister': async (params) => {
        const project = assertName(paramString(params, 'project'))
        const agentId = assertName(paramString(params, 'agentId'))
        const removed = await registry.unregister(project, agentId, paramString(params, 'leaseToken'))
        return { result: { removed } }
      },
      'members.list': (params) => {
        const project = assertName(paramString(params, 'project'))
        return Promise.resolve({ result: { members: registry.listMembers(project, paramBoolean(params, 'all')) } })
      },
      'bindings.list': (params) => {
        const project = assertName(paramString(params, 'project'))
        return Promise.resolve({ result: { bindings: registry.listBindings(project) } })
      },
      'bindings.resolve': (params) => {
        const project = assertName(paramString(params, 'project'))
        const resolved = registry.resolveBinding(project, paramString(params, 'sessionId'))
        return Promise.resolve({ result: { hubAgentId: resolved } })
      },
      'bindings.rename': async (params) => {
        const project = assertName(paramString(params, 'project'))
        const hubAgentId = assertName(paramString(params, 'hubAgentId'))
        const binding = await registry.renameBinding(project, hubAgentId, paramString(params, 'displayName'))
        return { result: { binding } }
      },
      'bindings.delete': async (params) => {
        const project = assertName(paramString(params, 'project'))
        const hubAgentId = assertName(paramString(params, 'hubAgentId'))
        return { result: { deleted: await registry.deleteBinding(project, hubAgentId) } }
      },
      'messages.send': async params => ({ result: { envelope: await inbox.send(draftOf(params)) } }),
      'inbox.read': (params) => {
        const project = assertName(paramString(params, 'project'))
        const recipient = assertName(paramString(params, 'recipient'))
        const cursor = params.cursor === undefined ? 0 : paramNumber(params, 'cursor')
        return Promise.resolve({ result: { batch: inbox.read(project, recipient, cursor) } })
      },
      'inbox.ack': async (params) => {
        const project = assertName(paramString(params, 'project'))
        const recipient = assertName(paramString(params, 'recipient'))
        const batch = await inbox.ack(project, recipient, paramStringArray(params, 'messageIds'))
        return { result: batch }
      },
    }
  }

  /**
   * Start listening, walking from `port` up to `maxPort` (inclusive) while
   * the port is taken (`EADDRINUSE`). Every other bind error fails
   * immediately.
   * @returns the bound port (useful when `port: 0` or the range walked).
   */
  listen(): Promise<number> {
    return this.tryListen(this.bindPort)
  }

  /** Try one port; on `EADDRINUSE` below `maxPort`, walk to the next. */
  private tryListen(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = createServer((request, response) => {
        void this.dispatch(request, response)
      })
      server.on('error', (error) => {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EADDRINUSE' && port < this.maxPort) {
          void this.tryListen(port + 1).then(resolve, reject)
          return
        }
        reject(error)
      })
      server.listen(port, this.host, () => {
        const address = server.address() as AddressInfo
        this.server = server
        resolve(address.port)
      })
    })
  }

  /**
   * Close the server.
   * @returns resolution after the listener closes.
   */
  close(): Promise<void> {
    const server = this.server
    this.server = undefined
    if (server === undefined) return Promise.resolve()
    return new Promise((resolve, reject) => {
      server.close((error) => {
        // A close error only surfaces with open connections mid-teardown; the
        // tests close idle servers, so the reject branch is defensive.
        /* v8 ignore next 2 -- defensive: idle-server closes never fail */
        if (error !== undefined) reject(error)
        else resolve()
      })
    })
  }

  /** Route one HTTP request. */
  private async dispatch(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      /* v8 ignore next 1 -- defensive: node always provides a request url */
      const url = request.url ?? '/'
      if (request.method === 'GET' && url === '/healthz') {
        this.json(response, 200, { ok: true })
        return
      }
      if (request.method === 'POST' && url.startsWith('/api/')) {
        const method = url.slice('/api/'.length)
        const handler = this.routes[method]
        if (handler === undefined) {
          this.json(response, 404, { error: { code: 'not-found', message: `unknown route: ${method}` } })
          return
        }
        const body = await this.readBody(request)
        const params = body === '' ? {} : JSON.parse(body) as Record<string, unknown>
        const outcome = await handler(params)
        this.json(response, 200, outcome)
        return
      }
      this.json(response, 404, { error: { code: 'not-found', message: `no route for ${request.method} ${url}` } })
    } catch (error) {
      let mapped: { code: string; message: string }
      if (error instanceof SyntaxError) {
        mapped = { code: 'bad-json', message: 'request body is not valid JSON' }
      } else if (error instanceof A2aError) {
        mapped = { code: error.code, message: error.message }
      } else {
        // Only a programming error in a route reaches here; everything
        // caller-shaped folds into A2aError above.
        mapped = { code: 'internal', message: error instanceof Error ? error.message : String(error) }
      }
      this.json(response, 200, { error: mapped })
    }
  }

  /** Read and cap one request body. */
  private readBody(request: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let size = 0
      let settled = false
      request.on('data', (chunk: Buffer) => {
        /* v8 ignore next 1 -- defensive: destroy() can race a buffered chunk */
        if (settled) return
        size += chunk.byteLength
        if (size > MAX_BODY_BYTES) {
          settled = true
          reject(new A2aError('request body too large', 'A2A_BAD_REQUEST'))
          request.destroy()
          return
        }
        chunks.push(chunk)
      })
      request.on('end', () => {
        /* v8 ignore next 1 -- defensive: destroy() suppresses end */
        if (settled) return
        settled = true
        resolve(Buffer.concat(chunks).toString('utf8'))
      })
      // A mid-body disconnect is the caller's problem, not a server bug:
      // fold it into the wire error vocabulary like the other refusals.
      /* v8 ignore next 4 -- defensive: the oversized-body path destroys the socket, which suppresses error events */
      request.on('error', () => {
        if (settled) return
        settled = true
        reject(new A2aError('request body was interrupted', 'A2A_BAD_REQUEST'))
      })
    })
  }

  /** Write one JSON response. */
  private json(response: ServerResponse, status: number, body: unknown): void {
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(body))
  }
}
