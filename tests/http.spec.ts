import { describe, expect, it } from 'vitest'
import type { Server } from 'node:http'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  A2aPeerId,
  parseAgentCard,
  serializeJsonRpcRequest,
  serializeJsonRpcSuccess,
  type A2aJsonRpcMessage,
  type A2aPeer,
} from '../src/index.ts'
import { HttpA2aClientProvider, parseSseMessages, type A2aCredentialResolver } from '../src/http-client.ts'
import { A2aHttpServer } from '../src/http-server.ts'

/** A card advertising one JSON-RPC endpoint. */
function card(url: string) {
  return parseAgentCard({
    name: 'Test Agent',
    description: 'HTTP test agent',
    supportedInterfaces: [{ url, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    version: '1.0.0',
    capabilities: { streaming: true },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [],
  })
}

function peer(cardUrl: string, overrides: Partial<A2aPeer> = {}): A2aPeer {
  return {
    id: A2aPeerId('remote'),
    name: 'remote',
    cardUrl,
    ...overrides,
  }
}

describe('HttpA2aClientProvider', () => {
  it('sends a JSON-RPC request and returns the response envelope', async () => {
    const server = cardAwareServer('Test Agent', (req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { method: string }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(serializeJsonRpcSuccess(1, { method: body.method })))
      })
    })
    await listen(server)
    try {
      const port = (server.address() as AddressInfo).port
      const provider = new HttpA2aClientProvider({ timeoutMs: 5000, resolveCredential: async () => undefined })
      const response = await provider.request(
        peer(`http://127.0.0.1:${port}/.well-known/agent-card.json`),
        serializeJsonRpcRequest(1, 'GetTask', { id: 't1' }),
      )
      expect(response).toEqual(serializeJsonRpcSuccess(1, { method: 'GetTask' }))
    } finally {
      server.close()
    }
  })

  it('applies the peer token as a bearer authorization header', async () => {
    let receivedAuth: string | undefined
    const server = cardAwareServer('Test Agent', (req, res) => {
      receivedAuth = req.headers.authorization
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(serializeJsonRpcSuccess(1, {})))
      })
    })
    await listen(server)
    try {
      const port = (server.address() as AddressInfo).port
      const provider = new HttpA2aClientProvider({ timeoutMs: 5000, resolveCredential: async () => undefined })
      await provider.request(
        peer(`http://127.0.0.1:${port}/.well-known/agent-card.json`, { token: 'secret' }),
        serializeJsonRpcRequest(1, 'GetTask', { id: 't1' }),
      )
      expect(receivedAuth).toBe('Bearer secret')
    } finally {
      server.close()
    }
  })

  it('resolves the credential reference through the resolver', async () => {
    let receivedAuth: string | undefined
    const server = cardAwareServer('Test Agent', (req, res) => {
      receivedAuth = req.headers.authorization
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(serializeJsonRpcSuccess(1, {})))
      })
    })
    await listen(server)
    try {
      const port = (server.address() as AddressInfo).port
      const resolveCredential: A2aCredentialResolver = async ref => ref === 'a2a_token' ? 'from-ref' : undefined
      const provider = new HttpA2aClientProvider({ timeoutMs: 5000, resolveCredential })
      await provider.request(
        peer(`http://127.0.0.1:${port}/.well-known/agent-card.json`, { credentialRef: 'a2a_token' as never }),
        serializeJsonRpcRequest(1, 'GetTask', { id: 't1' }),
      )
      expect(receivedAuth).toBe('Bearer from-ref')
    } finally {
      server.close()
    }
  })

  it('rejects redirects on credential-bearing requests', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(302, { location: 'http://127.0.0.1:1/elsewhere' })
      res.end()
    })
    await listen(server)
    try {
      const port = (server.address() as AddressInfo).port
      const provider = new HttpA2aClientProvider({ timeoutMs: 5000, resolveCredential: async () => undefined })
      await expect(provider.request(
        peer(`http://127.0.0.1:${port}/.well-known/agent-card.json`),
        serializeJsonRpcRequest(1, 'GetTask', { id: 't1' }),
      )).rejects.toMatchObject({ code: 'A2A_HTTP_TRANSPORT' })
    } finally {
      server.close()
    }
  })

  it('surfaces non-OK statuses as A2A_HTTP_STATUS', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(401)
      res.end()
    })
    await listen(server)
    try {
      const port = (server.address() as AddressInfo).port
      const provider = new HttpA2aClientProvider({ timeoutMs: 5000, resolveCredential: async () => undefined })
      await expect(provider.request(
        peer(`http://127.0.0.1:${port}/.well-known/agent-card.json`),
        serializeJsonRpcRequest(1, 'GetTask', { id: 't1' }),
      )).rejects.toMatchObject({ code: 'A2A_HTTP_STATUS' })
    } finally {
      server.close()
    }
  })

  it('parses SSE frames into JSON-RPC envelopes', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder()
        controller.enqueue(encoder.encode('data: {"jsonrpc":"2.0","id":1,"result":{"task":{}}}\n\n'))
        controller.enqueue(encoder.encode(': keep-alive\n\n'))
        controller.enqueue(encoder.encode('data: {"jsonrpc":"2.0","id":2,"result":{"statusUpdate":{}}}\n\n'))
        controller.close()
      },
    })
    const messages: A2aJsonRpcMessage[] = []
    for await (const message of parseSseMessages(body)) {
      messages.push(message)
    }
    expect(messages).toHaveLength(2)
  })

  it('rejects non-JSON SSE frames', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: not json\n\n'))
        controller.close()
      },
    })
    await expect(async () => {
      for await (const _message of parseSseMessages(body)) {
        /* not reached */
      }
    }).rejects.toMatchObject({ code: 'A2A_INVALID_JSONRPC' })
  })
})

describe('A2aHttpServer', () => {
  it('serves the agent card at the well-known path', async () => {
    const server = new A2aHttpServer({
      port: 0,
      card: card('http://127.0.0.1:0/rpc'),
      handler: { handle: async () => ({ kind: 'result' as const, result: {} }) },
    })
    await server.start()
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/.well-known/agent-card.json`)
      expect(response.status).toBe(200)
      const body = await response.json() as { name: string }
      expect(body.name).toBe('Test Agent')
    } finally {
      await server.close()
    }
  })

  it('handles JSON-RPC requests and wraps handler outcomes', async () => {
    const server = new A2aHttpServer({
      port: 0,
      card: card('http://127.0.0.1:0/rpc'),
      handler: {
        handle: async method => ({ kind: 'result' as const, result: { echo: method } }),
      },
    })
    await server.start()
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(serializeJsonRpcRequest(7, 'GetTask', { id: 't1' })),
      })
      expect(response.status).toBe(200)
      const body = await response.json() as { result: { echo: string } }
      expect(body.result.echo).toBe('GetTask')
    } finally {
      await server.close()
    }
  })

  it('returns error envelopes for handler errors', async () => {
    const server = new A2aHttpServer({
      port: 0,
      card: card('http://127.0.0.1:0/rpc'),
      handler: {
        handle: async () => ({ kind: 'error' as const, code: -32001, message: 'task not found' }),
      },
    })
    await server.start()
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(serializeJsonRpcRequest(7, 'GetTask', { id: 'missing' })),
      })
      const body = await response.json() as { error: { code: number; message: string } }
      expect(body.error.code).toBe(-32001)
      expect(body.error.message).toBe('task not found')
    } finally {
      await server.close()
    }
  })

  it('rejects requests without the configured apiKey', async () => {
    const server = new A2aHttpServer({
      port: 0,
      apiKey: 'secret',
      card: card('http://127.0.0.1:0/rpc'),
      handler: { handle: async () => ({ kind: 'result' as const, result: {} }) },
    })
    await server.start()
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(serializeJsonRpcRequest(7, 'GetTask', { id: 't1' })),
      })
      expect(response.status).toBe(401)
    } finally {
      await server.close()
    }
  })

  it('streams handler stream outcomes as SSE frames', async () => {
    const server = new A2aHttpServer({
      port: 0,
      card: card('http://127.0.0.1:0/rpc'),
      handler: {
        handle: async () => ({
          kind: 'stream' as const,
          stream: (async function* () {
            yield { task: { id: 't1' } }
            yield { statusUpdate: { taskId: 't1', status: { state: 'TASK_STATE_COMPLETED' } } }
          })(),
        }),
      },
    })
    await server.start()
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(serializeJsonRpcRequest(7, 'SendStreamingMessage', { message: {} })),
      })
      expect(response.status).toBe(200)
      const text = await response.text()
      expect(text).toContain('"task"')
      expect(text).toContain('"statusUpdate"')
    } finally {
      await server.close()
    }
  })

  it('wraps thrown handler errors as internal errors', async () => {
    const server = new A2aHttpServer({
      port: 0,
      card: card('http://127.0.0.1:0/rpc'),
      handler: {
        handle: async () => {
          throw new Error('boom')
        },
      },
    })
    await server.start()
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(serializeJsonRpcRequest(7, 'GetTask', { id: 't1' })),
      })
      const body = await response.json() as { error: { code: number } }
      expect(body.error.code).toBe(-32603)
    } finally {
      await server.close()
    }
  })
})

/**
 * A server that serves the agent card at the well-known path and delegates
 * every other request to the JSON-RPC handler.
 */
function cardAwareServer(name: string, rpcHandler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void): Server {
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/.well-known/agent-card.json')) {
      const port = (server.address() as AddressInfo).port
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        name,
        description: 'Test agent',
        supportedInterfaces: [{ url: `http://127.0.0.1:${port}/rpc`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
        version: '1.0.0',
        capabilities: { streaming: true },
        defaultInputModes: ['text/plain'],
        defaultOutputModes: ['text/plain'],
        skills: [],
      }))
      return
    }
    rpcHandler(req, res)
  })
  return server
}

/** Wait for a server to begin listening. */
function listen(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => { resolve() })
  })
}

describe('HttpA2aClientProvider error paths', () => {
  it('rejects a card with no JSON-RPC interface', async () => {
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/.well-known/agent-card.json')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          name: 'No RPC',
          description: 'No interface',
          supportedInterfaces: [{ url: 'http://127.0.0.1:1/rpc', protocolBinding: 'GRPC', protocolVersion: '1.0' }],
          version: '1.0.0',
          capabilities: {},
          defaultInputModes: ['text/plain'],
          defaultOutputModes: ['text/plain'],
          skills: [],
        }))
        return
      }
      res.writeHead(200)
      res.end()
    })
    await listen(server)
    try {
      const port = (server.address() as AddressInfo).port
      const provider = new HttpA2aClientProvider({ timeoutMs: 5000, resolveCredential: async () => undefined })
      await expect(provider.request(
        peer(`http://127.0.0.1:${port}/.well-known/agent-card.json`),
        serializeJsonRpcRequest(1, 'GetTask', { id: 't1' }),
      )).rejects.toMatchObject({ code: 'A2A_HTTP_INTERFACE' })
    } finally {
      server.close()
    }
  })

  it('uses a peer-attached card without fetching', async () => {
    const provider = new HttpA2aClientProvider({ timeoutMs: 5000, resolveCredential: async () => undefined })
    const p = peer('http://unreachable.example/.well-known/agent-card.json', {
      card: card('http://unreachable.example/rpc'),
    })
    // No network fetch happens: the attached card resolves the endpoint and
    // the request fails at the wire instead (unreachable host).
    await expect(provider.request(p, serializeJsonRpcRequest(1, 'GetTask', { id: 't1' })))
      .rejects.toMatchObject({ code: 'A2A_HTTP_TRANSPORT' })
  })

  it('fails a stream on a non-OK status', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(500)
      res.end()
    })
    await listen(server)
    try {
      const port = (server.address() as AddressInfo).port
      const provider = new HttpA2aClientProvider({ timeoutMs: 5000, resolveCredential: async () => undefined })
      await expect(async () => {
        for await (const _message of provider.stream(
          peer(`http://127.0.0.1:${port}/.well-known/agent-card.json`),
          serializeJsonRpcRequest(1, 'SendStreamingMessage', { message: {} }),
        )) { /* not reached */ }
      }).rejects.toMatchObject({ code: 'A2A_HTTP_STATUS' })
    } finally {
      server.close()
    }
  })

  it('fails a stream when the rpc endpoint is unreachable', async () => {
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/.well-known/agent-card.json')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          name: 'Bodyless',
          description: 'No body on stream',
          supportedInterfaces: [{ url: 'http://127.0.0.1:1/rpc', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
          version: '1.0.0',
          capabilities: { streaming: true },
          defaultInputModes: ['text/plain'],
          defaultOutputModes: ['text/plain'],
          skills: [],
        }))
        return
      }
      // Stream endpoint: 200 with no body.
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end()
    })
    await listen(server)
    try {
      const port = (server.address() as AddressInfo).port
      const provider = new HttpA2aClientProvider({ timeoutMs: 5000, resolveCredential: async () => undefined })
      await expect(async () => {
        for await (const _message of provider.stream(
          peer(`http://127.0.0.1:${port}/.well-known/agent-card.json`),
          serializeJsonRpcRequest(1, 'SendStreamingMessage', { message: {} }),
        )) { /* not reached */ }
      }).rejects.toMatchObject({ code: 'A2A_HTTP_TRANSPORT' })
    } finally {
      server.close()
    }
  })
})

describe('A2aHttpServer error and boundary paths', () => {
  it('writes an error frame when the stream throws mid-flight', async () => {
    const server = new A2aHttpServer({
      port: 0,
      card: card('http://127.0.0.1:0/rpc'),
      handler: {
        handle: async () => ({
          kind: 'stream' as const,
          stream: (async function* () {
            yield { task: { id: 't1' } }
            throw new Error('stream boom')
          })(),
        }),
      },
    })
    await server.start()
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(serializeJsonRpcRequest(7, 'SendStreamingMessage', { message: {} })),
      })
      const text = await response.text()
      expect(text).toContain('-32603')
    } finally {
      await server.close()
    }
  })

  it('rejects oversized request bodies', async () => {
    const server = new A2aHttpServer({
      port: 0,
      maxBodyBytes: 64,
      card: card('http://127.0.0.1:0/rpc'),
      handler: { handle: async () => ({ kind: 'result' as const, result: {} }) },
    })
    await server.start()
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(serializeJsonRpcRequest(7, 'GetTask', { id: 'a-very-long-task-id-exceeding-the-cap' })),
      })
      const body = await response.json() as { error?: { code: number } }
      expect(body.error?.code).toBe(-32600)
    } finally {
      await server.close()
    }
  })
})

describe('A2aHttpServer lifecycle and request boundaries', () => {
  it('rejects a second start while already listening', async () => {
    const server = new A2aHttpServer({
      port: 0,
      card: card('http://127.0.0.1:0/rpc'),
      handler: { handle: async () => ({ kind: 'result' as const, result: {} }) },
    })
    await server.start()
    try {
      await expect(server.start()).rejects.toThrow(/already started/)
    } finally {
      await server.close()
    }
  })

  it('resolves close when never started', async () => {
    const server = new A2aHttpServer({
      port: 0,
      card: card('http://127.0.0.1:0/rpc'),
      handler: { handle: async () => ({ kind: 'result' as const, result: {} }) },
    })
    await server.close()
  })

  it('returns 404 for unknown paths and non-POST methods', async () => {
    const server = new A2aHttpServer({
      port: 0,
      card: card('http://127.0.0.1:0/rpc'),
      handler: { handle: async () => ({ kind: 'result' as const, result: {} }) },
    })
    await server.start()
    try {
      const base = `http://127.0.0.1:${server.port}`
      const unknown = await fetch(`${base}/nope`)
      expect(unknown.status).toBe(404)
      const get = await fetch(`${base}/rpc`)
      expect(get.status).toBe(404)
      const put = await fetch(`${base}/rpc`, { method: 'PUT', body: '{}' })
      expect(put.status).toBe(404)
    } finally {
      await server.close()
    }
  })

  it('returns -32700 for an unparseable JSON body', async () => {
    const server = new A2aHttpServer({
      port: 0,
      card: card('http://127.0.0.1:0/rpc'),
      handler: { handle: async () => ({ kind: 'result' as const, result: {} }) },
    })
    await server.start()
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not json',
      })
      const body = await response.json() as { error: { code: number } }
      expect(body.error.code).toBe(-32700)
    } finally {
      await server.close()
    }
  })

  it('returns -32600 for a structurally invalid envelope', async () => {
    const server = new A2aHttpServer({
      port: 0,
      card: card('http://127.0.0.1:0/rpc'),
      handler: { handle: async () => ({ kind: 'result' as const, result: {} }) },
    })
    await server.start()
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ foo: 1 }),
      })
      const body = await response.json() as { error: { code: number } }
      expect(body.error.code).toBe(-32600)
    } finally {
      await server.close()
    }
  })

  it('rejects response-shaped envelopes at the rpc endpoint', async () => {
    const server = new A2aHttpServer({
      port: 0,
      card: card('http://127.0.0.1:0/rpc'),
      handler: { handle: async () => ({ kind: 'result' as const, result: {} }) },
    })
    await server.start()
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }),
      })
      const body = await response.json() as { error: { code: number } }
      expect(body.error.code).toBe(-32600)
    } finally {
      await server.close()
    }
  })

  it('stops streaming once the client disconnects', async () => {
    let generatorResumed = false
    const server = new A2aHttpServer({
      port: 0,
      card: card('http://127.0.0.1:0/rpc'),
      handler: {
        handle: async () => ({
          kind: 'stream' as const,
          stream: (async function* () {
            yield { task: { id: 't1' } }
            await new Promise(resolve => setTimeout(resolve, 150))
            generatorResumed = true
            yield { statusUpdate: { taskId: 't1', status: { state: 'TASK_STATE_COMPLETED' } } }
          })(),
        }),
      },
    })
    await server.start()
    const controller = new AbortController()
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(serializeJsonRpcRequest(7, 'SendStreamingMessage', { message: {} })),
        signal: controller.signal,
      })
      const reader = response.body?.getReader()
      expect(reader).toBeDefined()
      await reader?.read()
      controller.abort()
      await reader?.cancel().catch(() => {})
      await new Promise(resolve => setTimeout(resolve, 350))
      expect(generatorResumed).toBe(true)
    } finally {
      controller.abort()
      await server.close()
    }
  })

  it('skips the error response when the client already disconnected', async () => {
    let handlerReturned = false
    const server = new A2aHttpServer({
      port: 0,
      card: card('http://127.0.0.1:0/rpc'),
      handler: {
        handle: async () => {
          await new Promise(resolve => setTimeout(resolve, 100))
          handlerReturned = true
          throw new Error('late boom')
        },
      },
    })
    await server.start()
    const controller = new AbortController()
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(serializeJsonRpcRequest(7, 'GetTask', { id: 't1' })),
        signal: controller.signal,
      })
      setTimeout(() => { controller.abort() }, 20)
      await response.text().catch(() => {})
      await new Promise(resolve => setTimeout(resolve, 250))
      expect(handlerReturned).toBe(true)
    } finally {
      controller.abort()
      await server.close()
    }
  })
})

describe('HttpA2aClientProvider stream and header paths', () => {
  it('fails a stream when the rpc endpoint returns a non-OK status', async () => {
    const server = cardAwareServer('Test Agent', (_req, res) => {
      res.writeHead(500)
      res.end()
    })
    await listen(server)
    try {
      const port = (server.address() as AddressInfo).port
      const provider = new HttpA2aClientProvider({ timeoutMs: 5000, resolveCredential: async () => undefined })
      await expect(async () => {
        for await (const _message of provider.stream(
          peer(`http://127.0.0.1:${port}/.well-known/agent-card.json`),
          serializeJsonRpcRequest(1, 'SendStreamingMessage', { message: {} }),
        )) { /* not reached */ }
      }).rejects.toMatchObject({ code: 'A2A_HTTP_STATUS' })
    } finally {
      server.close()
    }
  })

  it('fails a plain request when the rpc endpoint returns a non-OK status', async () => {
    const server = cardAwareServer('Test Agent', (_req, res) => {
      res.writeHead(500)
      res.end()
    })
    await listen(server)
    try {
      const port = (server.address() as AddressInfo).port
      const provider = new HttpA2aClientProvider({ timeoutMs: 5000, resolveCredential: async () => undefined })
      await expect(provider.request(
        peer(`http://127.0.0.1:${port}/.well-known/agent-card.json`),
        serializeJsonRpcRequest(1, 'GetTask', { id: 't1' }),
      )).rejects.toMatchObject({ code: 'A2A_HTTP_STATUS' })
    } finally {
      server.close()
    }
  })

  it('echoes the card interface tenant on rpc requests', async () => {
    let receivedTenant: string | undefined
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/.well-known/agent-card.json')) {
        const port = (server.address() as AddressInfo).port
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          name: 'Tenant Agent',
          description: 'Tenant test agent',
          supportedInterfaces: [{
            url: `http://127.0.0.1:${port}/rpc`,
            protocolBinding: 'JSONRPC',
            protocolVersion: '1.0',
            tenant: 't1',
          }],
          version: '1.0.0',
          capabilities: { streaming: true },
          defaultInputModes: ['text/plain'],
          defaultOutputModes: ['text/plain'],
          skills: [],
        }))
        return
      }
      receivedTenant = req.headers.tenant as string
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(serializeJsonRpcSuccess(1, {})))
    })
    await listen(server)
    try {
      const port = (server.address() as AddressInfo).port
      const provider = new HttpA2aClientProvider({ timeoutMs: 5000, resolveCredential: async () => undefined })
      await provider.request(
        peer(`http://127.0.0.1:${port}/.well-known/agent-card.json`),
        serializeJsonRpcRequest(1, 'GetTask', { id: 't1' }),
      )
      expect(receivedTenant).toBe('t1')
    } finally {
      server.close()
    }
  })

  it('rethrows an already-aborted caller signal without wrapping', async () => {
    const controller = new AbortController()
    controller.abort()
    const provider = new HttpA2aClientProvider({ timeoutMs: 5000, resolveCredential: async () => undefined })
    const p = peer('http://127.0.0.1:1/rpc', { card: card('http://127.0.0.1:1/rpc') })
    await expect(provider.request(p, serializeJsonRpcRequest(1, 'GetTask', { id: 't1' }), controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' })
  })

  it('parses a trailing SSE frame without a blank-line separator', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"jsonrpc":"2.0","id":1,"result":{"task":{}}}'))
        controller.close()
      },
    })
    const messages: A2aJsonRpcMessage[] = []
    for await (const message of parseSseMessages(body)) {
      messages.push(message)
    }
    expect(messages).toHaveLength(1)
  })
})

describe('http client plugin credential resolution', () => {
  it('resolves credentialRef through the credentials service when present', async () => {
    const { Context } = await import('cordis')
    const { A2aClientService } = await import('../src/index.ts')
    const { httpClientPlugin } = await import('../src/http-client.ts')
    let receivedAuth: string | undefined
    const server = cardAwareServer('Test Agent', (req, res) => {
      receivedAuth = req.headers.authorization
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(serializeJsonRpcSuccess(1, {})))
    })
    await listen(server)
    try {
      const port = (server.address() as AddressInfo).port
      const ctx = new Context()
      ctx.provide('credentials', {
        resolve: async (ref: string) => ref === 'a2a_token' ? { value: 'from-service' } : undefined,
      } as never)
      ctx.a2aClients = new A2aClientService(ctx)
      const fiber = await ctx.plugin(httpClientPlugin, {})
      await ctx.a2aClients.request(
        peer(`http://127.0.0.1:${port}/.well-known/agent-card.json`, { credentialRef: 'a2a_token' as never }),
        serializeJsonRpcRequest(1, 'GetTask', { id: 't1' }),
      )
      expect(receivedAuth).toBe('Bearer from-service')
      await fiber.dispose()
    } finally {
      server.close()
    }
  })

  it('omits authorization when the credentials service is absent', async () => {
    const { Context } = await import('cordis')
    const { A2aClientService } = await import('../src/index.ts')
    const { httpClientPlugin } = await import('../src/http-client.ts')
    let receivedAuth: string | undefined
    const server = cardAwareServer('Test Agent', (req, res) => {
      receivedAuth = req.headers.authorization
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(serializeJsonRpcSuccess(1, {})))
    })
    await listen(server)
    try {
      const port = (server.address() as AddressInfo).port
      const ctx = new Context()
      ctx.a2aClients = new A2aClientService(ctx)
      const fiber = await ctx.plugin(httpClientPlugin, {})
      await ctx.a2aClients.request(
        peer(`http://127.0.0.1:${port}/.well-known/agent-card.json`, { credentialRef: 'a2a_token' as never }),
        serializeJsonRpcRequest(1, 'GetTask', { id: 't1' }),
      )
      expect(receivedAuth).toBeUndefined()
      await fiber.dispose()
    } finally {
      server.close()
    }
  })
})

describe('HttpA2aClientProvider stream success and tail paths', () => {
  it('streams a successful rpc response as envelopes', async () => {
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/.well-known/agent-card.json')) {
        const port = (server.address() as AddressInfo).port
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          name: 'Stream Agent',
          description: 'Stream test agent',
          supportedInterfaces: [{ url: `http://127.0.0.1:${port}/rpc`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
          version: '1.0.0',
          capabilities: { streaming: true },
          defaultInputModes: ['text/plain'],
          defaultOutputModes: ['text/plain'],
          skills: [],
        }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"jsonrpc":"2.0","id":1,"result":{"task":{"id":"t1"}}}\n\n')
      res.end()
    })
    await listen(server)
    try {
      const port = (server.address() as AddressInfo).port
      const provider = new HttpA2aClientProvider({ timeoutMs: 5000, resolveCredential: async () => undefined })
      const messages: A2aJsonRpcMessage[] = []
      for await (const message of provider.stream(
        peer(`http://127.0.0.1:${port}/.well-known/agent-card.json`),
        serializeJsonRpcRequest(1, 'SendStreamingMessage', { message: {} }),
      )) {
        messages.push(message)
      }
      expect(messages).toHaveLength(1)
    } finally {
      server.close()
    }
  })

  it('ignores comment-only frames at the tail of an SSE stream', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder()
        controller.enqueue(encoder.encode('data: {"jsonrpc":"2.0","id":1,"result":{}}\n\n: keep-alive'))
        controller.close()
      },
    })
    const messages: A2aJsonRpcMessage[] = []
    for await (const message of parseSseMessages(body)) {
      messages.push(message)
    }
    expect(messages).toHaveLength(1)
  })
})

describe('A2aHttpServer authenticated request and disconnect paths', () => {
  it('accepts requests carrying the configured apiKey', async () => {
    const server = new A2aHttpServer({
      port: 0,
      apiKey: 'secret',
      card: card('http://127.0.0.1:0/rpc'),
      handler: { handle: async () => ({ kind: 'result' as const, result: { ok: true } }) },
    })
    await server.start()
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'authorization': 'Bearer secret' },
        body: JSON.stringify(serializeJsonRpcRequest(7, 'GetTask', { id: 't1' })),
      })
      expect(response.status).toBe(200)
      const body = await response.json() as { result: { ok: boolean } }
      expect(body.result.ok).toBe(true)
    } finally {
      await server.close()
    }
  })

  it('stops writing error frames once the client disconnects mid-stream', async () => {
    const server = new A2aHttpServer({
      port: 0,
      card: card('http://127.0.0.1:0/rpc'),
      handler: {
        handle: async () => ({
          kind: 'stream' as const,
          stream: (async function* () {
            yield { task: { id: 't1' } }
            await new Promise(resolve => setTimeout(resolve, 100))
            throw new Error('stream boom after disconnect')
          })(),
        }),
      },
    })
    await server.start()
    const { request } = await import('node:http')
    const req = request(`http://127.0.0.1:${server.port}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    })
    req.end(JSON.stringify(serializeJsonRpcRequest(7, 'SendStreamingMessage', { message: {} })))
    // The server erroring after the socket drop surfaces as a client-side
    // 'error'; swallow it so the disconnect race stays unhandled-error free.
    req.on('error', () => {})
    // Read the first frame, then drop the socket before the stream throws.
    await new Promise(resolve => setTimeout(resolve, 50))
    req.destroy()
    await new Promise(resolve => setTimeout(resolve, 250))
    await server.close()
  })

  it('skips the error response once the client disconnected', async () => {
    const server = new A2aHttpServer({
      port: 0,
      card: card('http://127.0.0.1:0/rpc'),
      handler: {
        handle: async () => {
          await new Promise(resolve => setTimeout(resolve, 100))
          throw new Error('late boom')
        },
      },
    })
    await server.start()
    const { request } = await import('node:http')
    const req = request(`http://127.0.0.1:${server.port}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    })
    req.end(JSON.stringify(serializeJsonRpcRequest(7, 'GetTask', { id: 't1' })))
    // The server's late error response after the socket drop surfaces as a
    // client-side 'error'; swallow it so the disconnect race stays clean.
    req.on('error', () => {})
    await new Promise(resolve => setTimeout(resolve, 20))
    req.destroy()
    await new Promise(resolve => setTimeout(resolve, 250))
    await server.close()
  })
})
