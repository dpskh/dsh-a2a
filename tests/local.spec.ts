import { describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import { SessionId, type Session, type SessionEvent, type UserMessage } from '@deepseek-ai/dsh-session'
import * as A2aPlugin from '../src/index.ts'
import {
  A2aClientService,
  A2aPeersService,
  A2aPeerId,
  A2A_LOCAL_CLIENT_PROVIDER_ID,
  serializeJsonRpcRequest,
} from '../src/index.ts'
import ToolsService from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TasksLocal from '@deepseek-ai/dsh-tasks-local'
import * as ToolTasks from '@deepseek-ai/dsh-tool-tasks'
import CommandService from '@deepseek-ai/dsh-commands'
import { A2A_LOCAL_CARD_PREFIX, A2aLocalClientProvider } from '../src/local.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'

/** One stub agent in the shared context; `steer` records injected messages. */
interface StubAgent {
  agent: Agent
  steer: ReturnType<typeof vi.fn>
  cancel: ReturnType<typeof vi.fn>
}

function stubAgent(id: string): StubAgent {
  const steer = vi.fn()
  const cancel = vi.fn()
  const agent = { id: SessionId(id), steer, cancel } as unknown as Agent
  return { agent, steer, cancel }
}

/** A fake session object the bridge matches on; only `id` is read. */
function fakeSession(id: string): Session {
  return { id: SessionId(id) } as unknown as Session
}

/** Emit a session event for one stub agent through the shared context. */
function emitSession(ctx: Context, id: string, event: SessionEvent): void {
  ctx.emit('session/event', fakeSession(id), event)
}

function turnStart(turn: number): SessionEvent {
  return {
    type: 'turn/start',
    seq: turn,
    time: Date.now(),
    data: { turn },
  }
}

/** The a2a-sourced admission that binds the thread to the current turn. */
function admission(taskId: string): SessionEvent {
  return {
    type: 'user/message',
    seq: 0,
    time: Date.now(),
    data: {
      id: 'm-admitted',
      content: [{ type: 'text', text: 'inbound' }],
      source: { kind: 'a2a', taskId },
    },
  } as SessionEvent
}

function turnEvent(turn: number, reason: { kind: string }): SessionEvent {
  return {
    type: 'turn/end',
    seq: turn,
    time: Date.now(),
    data: { turn, reason },
  } as SessionEvent
}

function assistantMessage(turn: number, text: string): SessionEvent {
  return {
    type: 'assistant/message',
    seq: turn,
    time: Date.now(),
    data: {
      turn,
      step: 0,
      message: { id: `a${turn}`, role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model' } },
    },
  } as SessionEvent
}

/** Mount the local provider on a fresh context with two stub agents. */
function setup(): { ctx: Context; caller: StubAgent; target: StubAgent; provider: A2aLocalClientProvider } {
  const ctx = new Context()
  const caller = stubAgent('caller')
  const target = stubAgent('backend')
  const provider = new A2aLocalClientProvider({
    ctx,
    resolveAgent: (agentId) => {
      if (agentId === 'caller') return caller.agent
      if (agentId === 'backend') return target.agent
      return undefined
    },
  })
  ctx.a2aClients = new A2aClientService(ctx)
  ctx.a2aPeers = new A2aPeersService(ctx)
  return { ctx, caller, target, provider }
}

/** The local peer descriptor for one target agent. */
function localPeer(name: string, agentId: string): Parameters<A2aPeersService['registerPeer']>[0] {
  return {
    id: A2aPeerId(name),
    name,
    cardUrl: `${A2A_LOCAL_CARD_PREFIX}${agentId}`,
    transport: 'local',
  }
}

describe('a2a local transport', () => {
  it('routes SendMessage to the in-process agent through the bridge', async () => {
    const { ctx, target, provider } = setup()
    ctx.a2aClients.registerClientProvider(provider)
    const peer = localPeer('backend', 'backend')
    const envelope = serializeJsonRpcRequest(1, 'SendMessage', {
      message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'hello from caller' }] },
      configuration: { returnImmediately: true },
    })

    const response = await ctx.a2aClients.request(peer, envelope)
    expect('error' in response).toBe(false)
    if ('error' in response || !('result' in response)) return
    const task = (response.result as { task: { id: string; status: { state: string } } }).task
    expect(task.status.state).toBe('TASK_STATE_SUBMITTED')

    // The target agent received the threaded message with an a2a source.
    const message = target.steer.mock.calls.at(-1)?.[0] as UserMessage | undefined
    expect(message?.content).toMatchObject([{ type: 'text', text: 'hello from caller' }])
    const source = message?.source
    expect(source !== undefined && source.kind === 'a2a').toBe(true)
    expect(source !== undefined && source.kind === 'a2a' ? source.taskId : '').toBe(task.id)
  })

  it('settles the task when the target agent completes its turn', async () => {
    const { ctx, provider } = setup()
    ctx.a2aClients.registerClientProvider(provider)
    const peer = localPeer('backend', 'backend')
    const envelope = serializeJsonRpcRequest(1, 'SendMessage', {
      message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'work please' }] },
      configuration: { returnImmediately: true },
    })

    const response = await ctx.a2aClients.request(peer, envelope)
    if ('error' in response || !('result' in response)) throw new Error('unexpected envelope')
    const taskId = (response.result as { task: { id: string } }).task.id

    // The target's session turn starts (maps the a2a task) and completes.
    emitSession(ctx, 'backend', turnStart(1))
    emitSession(ctx, 'backend', admission(taskId))
    emitSession(ctx, 'backend', turnEvent(1, { kind: 'completed' }))
    emitSession(ctx, 'backend', assistantMessage(1, 'the result'))

    const get = await ctx.a2aClients.request(peer, serializeJsonRpcRequest(2, 'GetTask', { id: taskId }))
    if ('error' in get || !('result' in get)) throw new Error('unexpected envelope')
    const task = get.result as { status: { state: string }; history?: Array<{ parts: Array<{ text: string }> }> }
    expect(task.status.state).toBe('TASK_STATE_COMPLETED')
    expect(task.history?.at(-1)?.parts).toMatchObject([{ text: 'the result' }])
  })

  it('rejects local peers without a dsh-local cardUrl', async () => {
    const { ctx, provider } = setup()
    ctx.a2aClients.registerClientProvider(provider)
    const peer = {
      ...localPeer('broken', 'other'),
      cardUrl: 'http://127.0.0.1:1/.well-known/agent-card.json',
    }
    await expect(ctx.a2aClients.request(
      peer,
      serializeJsonRpcRequest(1, 'GetTask', { id: 't1' }),
    )).rejects.toMatchObject({ code: 'A2A_CLIENT_TRANSPORT' })
  })

  it('registers under the a2a-local provider id and reports usable', () => {
    const { ctx, provider } = setup()
    ctx.a2aClients.registerClientProvider(provider)
    expect(provider.id).toBe(A2A_LOCAL_CLIENT_PROVIDER_ID)
    expect(provider.available()).toBe(true)
  })

  it('disposes its bridges with the provider', async () => {
    const { ctx, provider } = setup()
    const unregister = ctx.a2aClients.registerClientProvider(provider)
    const peer = localPeer('backend', 'backend')
    await ctx.a2aClients.request(peer, serializeJsonRpcRequest(1, 'GetTask', { id: 'x' }))
    // Dispose is idempotent and clears the bridge map; the registry entry is
    // released through its disposer, after which a fresh provider can serve.
    provider.dispose()
    provider.dispose()
    unregister()
    const again = new A2aLocalClientProvider({
      ctx,
      resolveAgent: () => undefined,
    })
    ctx.a2aClients.registerClientProvider(again)
    const response = await ctx.a2aClients.request(
      peer,
      serializeJsonRpcRequest(1, 'GetTask', { id: 'x' }),
    )
    expect('error' in response).toBe(true)
    again.dispose()
  })

  it('works through the tool family with the plugin wiring', async () => {
    const ctx = new Context()
    const target = stubAgent('backend')
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolsService)
    await ctx.plugin(TasksLocal)
    await ctx.plugin(ToolTasks)
    await ctx.plugin(CommandService)
    const toolFiber = await ctx.plugin(A2aPlugin, {
      peers: [],
      pollIntervalMs: 10,
      waitTimeoutMs: 1000,
    })
    // Register the local provider the same way the command surface does.
    const provider = new A2aLocalClientProvider({
      ctx,
      resolveAgent: agentId => agentId === 'backend' ? target.agent : undefined,
    })
    ctx.a2aClients.registerClientProvider(provider)
    ctx.a2aPeers.registerPeer(localPeer('backend', 'backend'))

    const result = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('local-send'),
      name: 'a2a_send',
      arguments: { peer: 'backend', message: 'delegate this' },
    })
    expect(result.isError).toBe(false)
    const value = result.value as { kind: string; taskId: string; state: string }
    expect(value.kind).toBe('task')
    expect(value.state).toBe('TASK_STATE_SUBMITTED')

    // Complete the target's turn so a2a_wait can settle.
    const message = target.steer.mock.calls.at(-1)?.[0] as UserMessage | undefined
    const taskId = message !== undefined && message.source.kind === 'a2a' ? message.source.taskId : undefined
    expect(taskId).toBeDefined()
    emitSession(ctx, 'backend', turnStart(1))
    emitSession(ctx, 'backend', admission(taskId as string))
    emitSession(ctx, 'backend', turnEvent(1, { kind: 'completed' }))
    emitSession(ctx, 'backend', assistantMessage(1, 'done locally'))

    const wait = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('local-wait'),
      name: 'a2a_wait',
      arguments: { peer: 'backend', task_id: taskId },
    })
    expect(wait.isError).toBe(false)
    expect(wait.value).toMatchObject({ state: 'TASK_STATE_COMPLETED', history: 'done locally' })
    await toolFiber.dispose()
  })
})

describe('a2a local provider id constant', () => {
  it('matches the seam constant', () => {
    expect(A2A_LOCAL_CLIENT_PROVIDER_ID).toBe('a2a-local')
  })
})

describe('tool plugin wiring', () => {
  it('registers tools without the commands service (commands are optional)', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolsService)
    await ctx.plugin(TasksLocal)
    await ctx.plugin(ToolTasks)
    // No CommandService: the tools still register; only `/a2a` is absent.
    const fiber = await ctx.plugin(A2aPlugin, { peers: [] })
    const result = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('probe'),
      name: 'a2a_peers',
      arguments: {},
    })
    expect(result.isError).toBe(false)
    await fiber.dispose()
  })
})

describe('a2a local transport stream', () => {
  it('streams bridge outcomes as envelopes', async () => {
    const { ctx, provider, target } = setup()
    ctx.a2aClients.registerClientProvider(provider)
    const peer = localPeer('backend', 'backend')
    const messages: unknown[] = []
    const consume = (async () => {
      for await (const message of ctx.a2aClients.stream(
        peer,
        serializeJsonRpcRequest(1, 'SendStreamingMessage', {
          message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'go' }] },
        }),
      )) {
        messages.push(message)
      }
    })()
    await new Promise(resolve => setTimeout(resolve, 10))
    const source = target.steer.mock.calls.at(-1)?.[0] as UserMessage | undefined
    const taskId = source !== undefined && source.source.kind === 'a2a' ? source.source.taskId : undefined
    expect(taskId).toBeDefined()
    emitSession(ctx, 'backend', turnStart(1))
    emitSession(ctx, 'backend', admission(taskId as string))
    emitSession(ctx, 'backend', turnEvent(1, { kind: 'completed' }))
    await consume
    expect(messages.length).toBeGreaterThanOrEqual(1)
  })

  it('yields an error envelope when the bridge throws', async () => {
    const { ctx, provider, target } = setup()
    ctx.a2aClients.registerClientProvider(provider)
    target.steer.mockImplementation(() => {
      throw new Error('boom')
    })
    const peer = localPeer('backend', 'backend')
    const messages: unknown[] = []
    for await (const message of ctx.a2aClients.stream(
      peer,
      serializeJsonRpcRequest(1, 'SendMessage', {
        message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'go' }] },
      }),
    )) {
      messages.push(message)
    }
    expect(messages.length).toBe(1)
    expect(messages[0]).toMatchObject({ error: { code: -32603 } })
  })

  it('yields a single envelope for non-stream outcomes', async () => {
    const { ctx, provider } = setup()
    ctx.a2aClients.registerClientProvider(provider)
    const peer = localPeer('backend', 'backend')
    const messages: unknown[] = []
    for await (const message of ctx.a2aClients.stream(
      peer,
      serializeJsonRpcRequest(1, 'GetTask', { id: 'x' }),
    )) {
      messages.push(message)
    }
    expect(messages.length).toBe(1)
  })

})

describe('a2a local transport error paths', () => {
  it('surfaces bridge throws as error envelopes on plain requests', async () => {
    const { ctx, provider, target } = setup()
    ctx.a2aClients.registerClientProvider(provider)
    target.steer.mockImplementation(() => {
      throw new Error('boom')
    })
    const response = await ctx.a2aClients.request(
      localPeer('backend', 'backend'),
      serializeJsonRpcRequest(1, 'SendMessage', {
        message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'go' }] },
        configuration: { returnImmediately: true },
      }),
    )
    expect(response).toMatchObject({ error: { code: -32603 } })
  })

  it('rejects peers that do not declare the local transport', async () => {
    const { provider } = setup()
    const peer = { ...localPeer('x', 'y'), transport: 'http' as const }
    await expect(provider.request(
      peer,
      serializeJsonRpcRequest(1, 'GetTask', { id: 't1' }),
    )).rejects.toMatchObject({ code: 'A2A_CLIENT_TRANSPORT' })
  })

  it('rejects streaming outcomes on non-streaming requests', async () => {
    const { ctx, provider } = setup()
    ctx.a2aClients.registerClientProvider(provider)
    const response = await ctx.a2aClients.request(
      localPeer('backend', 'backend'),
      serializeJsonRpcRequest(1, 'SendStreamingMessage', {
        message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'go' }] },
      }),
    )
    expect(response).toMatchObject({ error: { code: -32603, message: /streaming outcome/ } })
  })
})
