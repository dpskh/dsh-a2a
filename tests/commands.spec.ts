import { describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import { SessionId, type Session, type SessionEvent, type UserMessage } from '@deepseek-ai/dsh-session'
import * as A2aPlugin from '../src/index.ts'
import { A2aPeerId } from '../src/index.ts'
import CommandService from '@deepseek-ai/dsh-commands'
import ToolsService from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TasksLocal from '@deepseek-ai/dsh-tasks-local'
import * as ToolTasks from '@deepseek-ai/dsh-tool-tasks'
import { A2A_LOCAL_CARD_PREFIX } from '../src/local.ts'
import { applyCommands, decodeJoinCodeForTest, encodeJoinCodeForTest, isJoinError } from '../src/commands.ts'
import * as joinCodeModule from '../src/join-code.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandInvocation } from '@deepseek-ai/dsh-commands'

/** A stub agent with a session id and recorded steer. */
function stubAgent(id: string): { agent: Agent; steer: (message: UserMessage) => void } {
  const steer = (message: UserMessage): void => {
    messages.set(id, [...(messages.get(id) ?? []), message])
  }
  const agent = { id: SessionId(id), steer, cancel: () => {} } as unknown as Agent
  return { agent, steer }
}

const messages = new Map<string, UserMessage[]>()

/** A fake session object the bridge matches on; only `id` is read. */
function fakeSession(id: string): Session {
  return { id: SessionId(id) } as unknown as Session
}

function emit(ctx: Context, id: string, event: SessionEvent): void {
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

function turnEnd(turn: number): SessionEvent {
  return {
    type: 'turn/end',
    seq: turn,
    time: Date.now(),
    data: { turn, reason: { kind: 'completed' } },
  }
}

function assistant(turn: number, text: string): SessionEvent {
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

/** Build a CommandInvocation for one agent with the given raw input. */
function invoke(agent: Agent, rawInput: string): CommandInvocation {
  return { agent, rawInput, signal: new AbortController().signal }
}

/** Boot a context with one agent, the a2a seams, commands, and the tool plugin. */
async function boot(
  agentId: string,
  config: Record<string, unknown> = {},
  extraAgents: Array<{ id: string; agent: Agent }> = [],
): Promise<{ ctx: Context; agent: Agent }> {
  messages.set(agentId, [])
  const ctx = new Context()
  const stub = stubAgent(agentId)
  const byId = new Map<string, Agent>([[agentId, stub.agent]])
  for (const extra of extraAgents) byId.set(extra.id, extra.agent)
  ctx.provide('agents', { get: (id: SessionId) => byId.get(String(id)) } as unknown as Context['agents'])
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolsService)
  await ctx.plugin(TasksLocal)
  await ctx.plugin(ToolTasks)
  await ctx.plugin(CommandService)
  await ctx.plugin(A2aPlugin, { peers: [], ...config })
  return { ctx, agent: stub.agent }
}

/** Drive one command through the registry and return its result. */
async function run(ctx: Context, agent: Agent, rawInput: string): Promise<{ kind: string; text?: string }> {
  const definition = ctx.commands.find(agent, 'a2a')
  if (definition === undefined) throw new Error('a2a command is not registered')
  const result = await (definition as { handler: (invocation: CommandInvocation) => unknown }).handler(invoke(agent, rawInput))
  return result as { kind: string; text?: string }
}

describe('a2a commands', () => {
  it('shows usage when invoked without a verb', async () => {
    const { ctx, agent } = await boot('main')
    const result = await run(ctx, agent, '')
    expect(result.kind).toBe('success')
    expect((result.text ?? '').toLowerCase()).toContain('join')
    expect((result.text ?? '').toLowerCase()).toContain('start')
  })

  it('rejects an unknown verb', async () => {
    const { ctx, agent } = await boot('main')
    const result = await run(ctx, agent, 'frobnicate')
    expect(result.kind).toBe('error')
    expect(result.text).toContain('unknown a2a verb')
  })

  it('rejects join without a code', async () => {
    const { ctx, agent } = await boot('main')
    const result = await run(ctx, agent, 'join')
    expect(result.kind).toBe('error')
    expect(result.text).toContain('requires a join code')
  })

  it('rejects a malformed join code with a stable error text', async () => {
    const { ctx, agent } = await boot('main')
    const result = await run(ctx, agent, 'join ###')
    expect(result.kind).toBe('error')
    expect(result.text).toMatch(/invalid a2a join code/)
  })

  it('starts the local server and prints a decodable join code', async () => {
    const { ctx, agent } = await boot('main', { serverHost: '127.0.0.1', serverPort: 0 })
    const result = await run(ctx, agent, 'start')
    expect(result.kind).toBe('success')
    const text = result.text ?? ''
    expect(text).toContain('a2a endpoint ready')
    const code = text.split('join code:\n')[1]?.trim()
    expect(code).toBeDefined()
    const payload = decodeJoinCodeForTest(code as string)
    expect(payload.agentId).toBe('main')
    expect(payload.port).toBeGreaterThan(0)
    await ctx.fiber.dispose()
  })

  it('embeds the configured apiKey in the join code', async () => {
    const { ctx, agent } = await boot('main', {
      serverHost: '127.0.0.1',
      serverPort: 0,
      serverApiKey: 'k123',
    })
    const result = await run(ctx, agent, 'start')
    expect(result.kind).toBe('success')
    const code = (result.text ?? '').split('join code:\n')[1]?.trim()
    const payload = decodeJoinCodeForTest(code as string)
    expect(payload.apiKey).toBe('k123')
    await ctx.fiber.dispose()
  })

  it('repeats /a2a start without remounting the server', async () => {
    const { ctx, agent } = await boot('main', { serverHost: '127.0.0.1', serverPort: 0 })
    const first = await run(ctx, agent, 'start')
    const code = (first.text ?? '').split('join code:\n')[1]?.trim()
    const second = await run(ctx, agent, 'start')
    expect(second.kind).toBe('success')
    expect(second.text).toContain('join code')
    // The same endpoint is reused; the code still decodes.
    const code2 = (second.text ?? '').split('join code:\n')[1]?.trim()
    expect(decodeJoinCodeForTest(code2 as string).port).toBe(decodeJoinCodeForTest(code as string).port)
    await ctx.fiber.dispose()
  })

  it('joins two local peers reusing the local provider', async () => {
    const backendA = stubAgent('backendA')
    const backendB = stubAgent('backendB')
    const { ctx, agent } = await boot('caller', { serverHost: '127.0.0.1', serverPort: 0 }, [
      { id: 'backendA', agent: backendA.agent },
      { id: 'backendB', agent: backendB.agent },
    ])
    const startA = await run(ctx, backendA.agent, 'start')
    const codeA = (startA.text ?? '').split('join code:\n')[1]?.trim()
    const startB = await run(ctx, backendB.agent, 'start')
    const codeB = (startB.text ?? '').split('join code:\n')[1]?.trim()
    const first = await run(ctx, agent, `join ${codeA}`)
    expect(first.kind).toBe('success')
    const second = await run(ctx, agent, `join ${codeB}`)
    expect(second.kind).toBe('success')
    expect(ctx.a2aPeers.get(A2aPeerId('backendA'))?.transport).toBe('local')
    expect(ctx.a2aPeers.get(A2aPeerId('backendB'))?.transport).toBe('local')
    await ctx.fiber.dispose()
  })

  it('surfaces non-Error join failures verbatim', async () => {
    const { ctx, agent } = await boot('main', { serverHost: '127.0.0.1', serverPort: 0 })
    const spy = vi.spyOn(joinCodeModule, 'decodeJoinCode').mockImplementation(() => {
      throw 'plain failure'
    })
    try {
      const result = await run(ctx, agent, 'join whatever')
      expect(result.kind).toBe('error')
      expect(result.text).toBe('plain failure')
    } finally {
      spy.mockRestore()
    }
    await ctx.fiber.dispose()
  })

  it('applyCommands tolerates a missing commands service', () => {
    const ctx = new Context()
    const dispose = applyCommands(ctx, { host: '127.0.0.1', port: 0 })
    dispose()
  })

  it('joins a local peer when the code matches this process', async () => {
    const backend = stubAgent('backend')
    const { ctx, agent } = await boot('caller', { serverHost: '127.0.0.1', serverPort: 0 }, [
      { id: 'backend', agent: backend.agent },
    ])

    // The backend exposes itself; its code carries the backend agent id.
    const start = await run(ctx, backend.agent, 'start')
    const code = (start.text ?? '').split('join code:\n')[1]?.trim()
    const result = await run(ctx, agent, `join ${code}`)
    expect(result.kind).toBe('success')
    expect(result.text).toContain('local agent backend')

    const peer = ctx.a2aPeers.get(A2aPeerId('backend'))
    expect(peer?.transport).toBe('local')
    expect(peer?.cardUrl).toBe(`${A2A_LOCAL_CARD_PREFIX}backend`)
    // The join is bidirectional: the caller is registered as a local peer
    // too, so the backend can initiate conversations back.
    const self = ctx.a2aPeers.get(A2aPeerId('caller'))
    expect(self?.transport).toBe('local')
    expect(self?.cardUrl).toBe(`${A2A_LOCAL_CARD_PREFIX}caller`)
    await ctx.fiber.dispose()
  })

  it('lets the joined agent initiate a conversation back (bidirectional)', async () => {
    const backend = stubAgent('backend')
    const { ctx, agent } = await boot('caller', { serverHost: '127.0.0.1', serverPort: 0 }, [
      { id: 'backend', agent: backend.agent },
    ])
    const start = await run(ctx, backend.agent, 'start')
    const code = (start.text ?? '').split('join code:\n')[1]?.trim()
    await run(ctx, agent, `join ${code}`)

    // The backend's side sends a message to the caller peer; the local
    // transport routes it to the caller agent's bridge, which injects it
    // into the caller's session.
    const { serializeJsonRpcRequest } = await import('../src/index.ts')
    const response = await ctx.a2aClients.request(
      ctx.a2aPeers.get(A2aPeerId('caller')) as never,
      serializeJsonRpcRequest(1, 'SendMessage', {
        message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'backend wants to know: ping?' }] },
        configuration: { returnImmediately: true },
      }),
    )
    if ('error' in response || !('result' in response)) throw new Error('unexpected envelope')
    // The caller agent's steer received the injected message.
    const injected = messages.get('caller')?.at(-1)
    expect(injected?.content).toMatchObject([{ type: 'text', text: 'backend wants to know: ping?' }])
    expect(injected?.source).toMatchObject({ kind: 'a2a' })
    await ctx.fiber.dispose()
  })

  it('joins a remote peer when the code points elsewhere', async () => {
    const { ctx, agent } = await boot('caller', { serverHost: '127.0.0.1', serverPort: 0 })
    const code = encodeJoinCodeForTest({ agentId: 'other', host: '10.1.2.3', port: 9000 })
    const result = await run(ctx, agent, `join ${code}`)
    expect(result.kind).toBe('success')
    expect(result.text).toContain('http 10.1.2.3:9000')
    const peer = ctx.a2aPeers.get(A2aPeerId('other'))
    expect(peer?.transport).toBe('http')
    expect(peer?.cardUrl).toBe('http://10.1.2.3:9000/.well-known/agent-card.json')
    await ctx.fiber.dispose()
  })

  it('joins a remote peer with the code apiKey as a direct token', async () => {
    const { ctx, agent } = await boot('caller', { serverHost: '127.0.0.1', serverPort: 0 })
    const code = encodeJoinCodeForTest({ agentId: 'other', host: '10.1.2.3', port: 9000, apiKey: 'k123' })
    await run(ctx, agent, `join ${code}`)
    const peer = ctx.a2aPeers.get(A2aPeerId('other'))
    expect(peer?.token).toBe('k123')
    await ctx.fiber.dispose()
  })

  it('refuses to join a local agent that is not registered', async () => {
    const { ctx, agent } = await boot('caller', { serverHost: '127.0.0.1', serverPort: 0 })
    // A code claiming the same endpoint (so it routes local) but an agent
    // that does not exist in this process.
    const start = await run(ctx, agent, 'start')
    const ownCode = (start.text ?? '').split('join code:\n')[1]?.trim()
    const ownPayload = decodeJoinCodeForTest(ownCode as string)
    const code = encodeJoinCodeForTest({
      agentId: 'ghost',
      host: ownPayload.host,
      port: ownPayload.port,
    })
    const result = await run(ctx, agent, `join ${code}`)
    expect(result.kind).toBe('error')
    expect(result.text).toContain('not registered in this process')
    await ctx.fiber.dispose()
  })

  it('end-to-end: join local and delegate through a2a_send', async () => {
    const backend = stubAgent('backend')
    const { ctx, agent } = await boot('caller', { serverHost: '127.0.0.1', serverPort: 0 }, [
      { id: 'backend', agent: backend.agent },
    ])

    const start = await run(ctx, backend.agent, 'start')
    const code = (start.text ?? '').split('join code:\n')[1]?.trim()
    await run(ctx, agent, `join ${code}`)

    // The join registered the a2a-local provider; requests through the peer
    // now route in-process to the backend agent's bridge.
    const { serializeJsonRpcRequest } = await import('../src/index.ts')
    const peer = ctx.a2aPeers.get(A2aPeerId('backend'))
    const response = await ctx.a2aClients.request(peer as never, serializeJsonRpcRequest(1, 'SendMessage', {
      message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'delegate this' }] },
      configuration: { returnImmediately: true },
    }))
    if ('error' in response || !('result' in response)) throw new Error('unexpected envelope')
    const taskId = (response.result as { task: { id: string } }).task.id
    emit(ctx, 'backend', turnStart(1))
    emit(ctx, 'backend', admission(taskId))
    emit(ctx, 'backend', turnEnd(1))
    emit(ctx, 'backend', assistant(1, 'done locally'))
    const get = await ctx.a2aClients.request(peer as never, serializeJsonRpcRequest(2, 'GetTask', { id: taskId }))
    if ('error' in get || !('result' in get)) throw new Error('unexpected envelope')
    expect((get.result as { status: { state: string } }).status.state).toBe('TASK_STATE_COMPLETED')
    await ctx.fiber.dispose()
  })
})

describe('join error classification', () => {
  it('recognizes join-code errors', () => {
    try {
      decodeJoinCodeForTest('###')
    } catch (error) {
      expect(isJoinError(error)).toBe(true)
      return
    }
    throw new Error('expected a join error')
  })
})
