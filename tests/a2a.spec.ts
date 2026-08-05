import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import ToolsService from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TasksLocal from '@deepseek-ai/dsh-tasks-local'
import * as ToolTasks from '@deepseek-ai/dsh-tool-tasks'
import CommandService from '@deepseek-ai/dsh-commands'
import * as A2aModule from '../src/index.ts'
import {
  A2aPeersService,
  A2aClientService,
  A2aPeerId,
  serializeJsonRpcRequest,
  serializeJsonRpcSuccess,
  type A2aClientProvider,
  type A2aJsonRpcMessage,
  type A2aJsonRpcRequestMessage,
  type A2aPeer,
} from '../src/index.ts'

function makePeer(id: string, overrides: Partial<A2aPeer> = {}): A2aPeer {
  return {
    id: A2aPeerId(id),
    name: `peer-${id}`,
    cardUrl: `https://agent.example/${id}/.well-known/agent-card.json`,
    ...overrides,
  }
}

/** Mount the peer registry on a fresh root context. */
async function mount(): Promise<{ ctx: Context; a2aPeers: A2aPeersService }> {
  const ctx = new Context()
  await ctx.plugin(A2aPeersService)
  return { ctx, a2aPeers: ctx.a2aPeers }
}

describe('A2aPeersService registration', () => {
  it('registers a peer and serves it through list and get', async () => {
    const { a2aPeers } = await mount()
    const peer = makePeer('p1')

    const dispose = a2aPeers.registerPeer(peer)

    expect(a2aPeers.list()).toEqual([peer])
    expect(a2aPeers.get(A2aPeerId('p1'))).toBe(peer)
    expect(a2aPeers.get(A2aPeerId('missing'))).toBeUndefined()
    dispose()
  })

  it('unregisters the peer via the returned disposer', async () => {
    const { a2aPeers } = await mount()
    const dispose = a2aPeers.registerPeer(makePeer('p1'))

    dispose()

    expect(a2aPeers.list()).toEqual([])
    expect(a2aPeers.get(A2aPeerId('p1'))).toBeUndefined()
  })

  it('emits a2a/peer-added on registration and a2a/peer-removed on disposal', async () => {
    const { ctx, a2aPeers } = await mount()
    const added: A2aPeer[] = []
    const removed: string[] = []
    ctx.on('a2a/peer-added', peer => added.push(peer))
    ctx.on('a2a/peer-removed', id => removed.push(id))

    const dispose = a2aPeers.registerPeer(makePeer('p1'))

    expect(added).toEqual([expect.objectContaining({ id: A2aPeerId('p1') })])
    expect(removed).toEqual([])

    dispose()

    expect(removed).toEqual([A2aPeerId('p1')])
  })

  it('throws A2A_DUPLICATE_PEER on a duplicate id', async () => {
    const { a2aPeers } = await mount()
    a2aPeers.registerPeer(makePeer('p1'))

    expect(() => a2aPeers.registerPeer(makePeer('p1')))
      .toThrow(expect.objectContaining({ code: 'A2A_DUPLICATE_PEER' }))
  })

  it('keeps registration order in list output', async () => {
    const { a2aPeers } = await mount()
    const first = a2aPeers.registerPeer(makePeer('p1'))
    a2aPeers.registerPeer(makePeer('p2'))

    expect(a2aPeers.list().map(peer => peer.id)).toEqual([A2aPeerId('p1'), A2aPeerId('p2')])
    first()
  })

  it('disposes peer registrations when the contributing fiber is disposed (HMR safety)', async () => {
    const { ctx, a2aPeers } = await mount()
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      inner.a2aPeers.registerPeer(makePeer('p1'))
    }, { inject: ['a2aPeers'] }))

    expect(a2aPeers.get(A2aPeerId('p1'))).toBeDefined()

    await fiber.dispose()

    expect(a2aPeers.get(A2aPeerId('p1'))).toBeUndefined()
  })
})


function makeClientProvider(
  id: string,
  available: boolean,
  respond: (envelope: A2aJsonRpcRequestMessage) => A2aJsonRpcMessage = () => serializeJsonRpcRequest(0, 'GetTask', {}),
): A2aClientProvider {
  return {
    id,
    available: () => available,
    request: async (_peer, envelope) => respond(envelope),
    stream: async function* (_peer, envelope) { yield respond(envelope) },
  }
}

async function mountClient(): Promise<{ ctx: Context; a2aClients: A2aClientService }> {
  const ctx = new Context()
  await ctx.plugin(A2aClientService)
  return { ctx, a2aClients: ctx.a2aClients }
}

const anyPeer = makePeer('p1')

describe('A2aClientService registration', () => {
  it('registers a provider and unregisters it via the returned disposer', async () => {
    const { a2aClients } = await mountClient()
    const dispose = a2aClients.registerClientProvider(makeClientProvider('http', true))
    expect(() => a2aClients.registerClientProvider(makeClientProvider('http', true)))
      .toThrow(expect.objectContaining({ code: 'A2A_DUPLICATE_PROVIDER' }))
    dispose()
    await expect(a2aClients.request(anyPeer, serializeJsonRpcRequest(1, 'GetTask', {})))
      .rejects.toThrow(expect.objectContaining({ code: 'A2A_CLIENT_UNAVAILABLE' }))
  })

  it('disposes provider registrations when the contributing fiber is disposed (HMR safety)', async () => {
    const { ctx, a2aClients } = await mountClient()
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      inner.a2aClients.registerClientProvider(makeClientProvider('http', true))
    }, { inject: ['a2aClients'] }))
    await fiber.dispose()
    await expect(a2aClients.request(anyPeer, serializeJsonRpcRequest(1, 'GetTask', {})))
      .rejects.toThrow(expect.objectContaining({ code: 'A2A_CLIENT_UNAVAILABLE' }))
  })
})

describe('A2aClientService resolution', () => {
  it('throws A2A_CLIENT_UNAVAILABLE when nothing is registered', async () => {
    const { a2aClients } = await mountClient()
    await expect(a2aClients.request(anyPeer, serializeJsonRpcRequest(1, 'GetTask', {})))
      .rejects.toThrow(expect.objectContaining({ code: 'A2A_CLIENT_UNAVAILABLE' }))
  })

  it('throws A2A_CLIENT_UNAVAILABLE when providers exist but none are usable', async () => {
    const { a2aClients } = await mountClient()
    a2aClients.registerClientProvider(makeClientProvider('http', false))
    await expect(a2aClients.request(anyPeer, serializeJsonRpcRequest(1, 'GetTask', {})))
      .rejects.toThrow(expect.objectContaining({ code: 'A2A_CLIENT_UNAVAILABLE' }))
  })

  it('throws A2A_CLIENT_CONFIGURED_MISSING for an unregistered configured id', async () => {
    const ctx = new Context()
    await ctx.plugin(A2aClientService, { clientProvider: 'missing' })
    await expect(ctx.a2aClients.request(anyPeer, serializeJsonRpcRequest(1, 'GetTask', {})))
      .rejects.toThrow(expect.objectContaining({ code: 'A2A_CLIENT_CONFIGURED_MISSING' }))
  })

  it('throws A2A_CLIENT_CONFIGURED_UNAVAILABLE for an unusable configured id', async () => {
    const ctx = new Context()
    await ctx.plugin(A2aClientService, { clientProvider: 'http' })
    ctx.a2aClients.registerClientProvider(makeClientProvider('http', false))
    await expect(ctx.a2aClients.request(anyPeer, serializeJsonRpcRequest(1, 'GetTask', {})))
      .rejects.toThrow(expect.objectContaining({ code: 'A2A_CLIENT_CONFIGURED_UNAVAILABLE' }))
  })

  it('runs a configured available provider', async () => {
    const ctx = new Context()
    await ctx.plugin(A2aClientService, { clientProvider: 'http' })
    const response = serializeJsonRpcSuccess(7, { task: {} })
    ctx.a2aClients.registerClientProvider(makeClientProvider('http', true, () => response))
    await expect(ctx.a2aClients.request(anyPeer, serializeJsonRpcRequest(7, 'GetTask', { id: 't1' })))
      .resolves.toEqual(response)

    const streamed: A2aJsonRpcMessage[] = []
    for await (const message of ctx.a2aClients.stream(anyPeer, serializeJsonRpcRequest(7, 'SendStreamingMessage', {}))) {
      streamed.push(message)
    }
    expect(streamed).toEqual([response])
  })

  it('throws A2A_CLIENT_AMBIGUOUS rather than picking by order', async () => {
    const { a2aClients } = await mountClient()
    a2aClients.registerClientProvider(makeClientProvider('a', true))
    a2aClients.registerClientProvider(makeClientProvider('b', true))
    await expect(a2aClients.request(anyPeer, serializeJsonRpcRequest(1, 'GetTask', {})))
      .rejects.toThrow(expect.objectContaining({ code: 'A2A_CLIENT_AMBIGUOUS' }))
  })

  it('runs the selected provider and returns its response envelope', async () => {
    const { a2aClients } = await mountClient()
    const envelope = serializeJsonRpcRequest(7, 'GetTask', { id: 't1' })
    const response = serializeJsonRpcSuccess(7, { task: {} })
    a2aClients.registerClientProvider(makeClientProvider('http', true, () => response))
    await expect(a2aClients.request(anyPeer, envelope)).resolves.toEqual(response)
  })

  it('streams through the selected provider', async () => {
    const { a2aClients } = await mountClient()
    a2aClients.registerClientProvider({
      id: 'http',
      available: () => true,
      request: async () => serializeJsonRpcSuccess(1, {}),
      stream: async function* () {
        yield serializeJsonRpcSuccess(1, { task: {} })
        yield serializeJsonRpcSuccess(1, { statusUpdate: {} })
      },
    })
    const messages: A2aJsonRpcMessage[] = []
    for await (const message of a2aClients.stream(anyPeer, serializeJsonRpcRequest(1, 'SendStreamingMessage', {}))) {
      messages.push(message)
    }
    expect(messages).toHaveLength(2)
  })
})

describe('single entry plugin', () => {
  it('mounts the seams, tools, and commands through the default export', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolsService)
    await ctx.plugin(TasksLocal)
    await ctx.plugin(ToolTasks)
    await ctx.plugin(CommandService)
    await ctx.plugin(A2aModule)
    expect(ctx.a2aPeers.list()).toEqual([])
    // The HTTP client transport is mounted: requests reach the wire and fail
    // with a transport error rather than a missing service.
    await expect(ctx.a2aClients.request(
      makePeer('http://example.test/.well-known/agent-card.json'),
      serializeJsonRpcRequest(1, 'GetTask', { id: 't1' }),
    )).rejects.toMatchObject({ code: 'A2A_HTTP_TRANSPORT' })
    // The model-facing tools and /a2a command surface are registered.
    const command = ctx.commands.find({ id: SessionId('main') } as never, 'a2a')
    expect(command).toBeDefined()
    await ctx.fiber.dispose()
  })
})

describe('A2aClientService transport routing', () => {
  it('throws CONFIGURED_MISSING when the pinned transport provider is absent', async () => {
    const ctx = new Context()
    await ctx.plugin(A2aPeersService)
    await ctx.plugin(A2aClientService)
    const peer = { ...makePeer('local'), transport: 'local' as const }
    await expect(ctx.a2aClients.request(
      peer,
      serializeJsonRpcRequest(1, 'GetTask', { id: 't1' }),
    )).rejects.toMatchObject({ code: 'A2A_CLIENT_CONFIGURED_MISSING' })
    await ctx.fiber.dispose()
  })

  it('throws CONFIGURED_UNAVAILABLE when the pinned transport is unusable', async () => {
    const ctx = new Context()
    await ctx.plugin(A2aPeersService)
    await ctx.plugin(A2aClientService)
    ctx.a2aClients.registerClientProvider({
      id: 'a2a-http',
      available: () => false,
      request: async () => serializeJsonRpcSuccess(1, {}),
      stream: async function* () { /* not used */ },
    })
    const peer = { ...makePeer('http'), transport: 'http' as const }
    await expect(ctx.a2aClients.request(
      peer,
      serializeJsonRpcRequest(1, 'GetTask', { id: 't1' }),
    )).rejects.toMatchObject({ code: 'A2A_CLIENT_CONFIGURED_UNAVAILABLE' })
    await ctx.fiber.dispose()
  })
})
