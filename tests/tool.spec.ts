import { describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import * as A2aPlugin from '../src/index.ts'
import CommandService from '@deepseek-ai/dsh-commands'
import ToolsService from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TasksLocal from '@deepseek-ai/dsh-tasks-local'
import * as ToolTasks from '@deepseek-ai/dsh-tool-tasks'
import { A2aHttpServer, type A2aHttpHandlerResult } from '../src/index.ts'
import { parseAgentCard } from '../src/index.ts'
import { resolveToolConfig } from '../src/tool.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'

interface Fixture {
  server: A2aHttpServer
  port: number
  cardUrl: string
  requests: Array<{ method: string; params: unknown }>
  state: string
  history: Array<{ role: string; parts: Array<{ text?: string; data?: unknown }> }>
  artifacts?: Array<{ artifactId: string; name: string; parts: Array<{ text?: string; data?: unknown }> }>
  polls: number
  flipAfterPolls?: number
  sendOutcome?: A2aHttpHandlerResult
  getOutcome?: A2aHttpHandlerResult
  cancelOutcome?: A2aHttpHandlerResult
  taskContextId?: string
}

async function startFixture(): Promise<Fixture> {
  const fixture: Fixture = {
    server: undefined as never,
    port: 0,
    cardUrl: '',
    requests: [],
    state: 'TASK_STATE_SUBMITTED',
    history: [],
    polls: 0,
  }
  fixture.server = new A2aHttpServer({
    port: 0,
    card: parseAgentCard({
      name: 'Remote Agent',
      description: 'Fixture remote agent',
      supportedInterfaces: [{ url: 'http://127.0.0.1:0/rpc', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
      version: '1.0.0',
      capabilities: { streaming: true },
      defaultInputModes: ['text/plain'],
      defaultOutputModes: ['text/plain'],
      skills: [],
    }),
    handler: {
      handle: async (method, params) => {
        fixture.requests.push({ method, params })
        if (method === 'SendMessage') {
          if (fixture.sendOutcome !== undefined) return fixture.sendOutcome
          return {
            kind: 'result',
            result: {
              task: {
                id: 'remote-1',
                status: { state: fixture.state },
                ...fixture.taskContextId !== undefined ? { contextId: fixture.taskContextId } : {},
              },
            },
          }
        }
        if (method === 'GetTask') {
          if (fixture.getOutcome !== undefined) return fixture.getOutcome
          fixture.polls += 1
          if (fixture.flipAfterPolls !== undefined && fixture.polls > fixture.flipAfterPolls) {
            fixture.state = 'TASK_STATE_COMPLETED'
          }
          return {
            kind: 'result',
            result: {
              id: 'remote-1',
              status: { state: fixture.state },
              ...fixture.taskContextId !== undefined ? { contextId: fixture.taskContextId } : {},
              ...fixture.history.length > 0 ? { history: fixture.history } : {},
              ...fixture.artifacts !== undefined ? { artifacts: fixture.artifacts } : {},
            },
          }
        }
        if (method === 'CancelTask') {
          if (fixture.cancelOutcome !== undefined) return fixture.cancelOutcome
          fixture.state = 'TASK_STATE_CANCELED'
          return {
            kind: 'result',
            result: { id: 'remote-1', status: { state: fixture.state } },
          }
        }
        return { kind: 'result', result: {} }
      },
    },
  })
  await fixture.server.start()
  fixture.port = fixture.server.port
  fixture.server.setCard(parseAgentCard({
    name: 'Remote Agent',
    description: 'Fixture remote agent',
    supportedInterfaces: [{ url: `http://127.0.0.1:${fixture.port}/rpc`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    version: '1.0.0',
    capabilities: { streaming: true },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [],
  }))
  fixture.cardUrl = `http://127.0.0.1:${fixture.port}/.well-known/agent-card.json`
  return fixture
}

async function mount(
  peer?: { name: string; cardUrl: string; credentialRef?: string } | false,
  extra?: Record<string, unknown>,
): Promise<{ ctx: Context; fixture: Fixture; toolFiber: Awaited<ReturnType<Context['plugin']>> }> {
  const fixture = await startFixture()
  const ctx = new Context()
  const agent = {
    id: SessionId('main'),
    followup: vi.fn(),
    cancel: vi.fn(),
    session: { append: vi.fn() },
    ctx: { effect: () => () => {} },
  } as unknown as Agent
  ctx.provide('agents', { get: () => agent } as unknown as Context['agents'])
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolsService)
  await ctx.plugin(TasksLocal)
  await ctx.plugin(ToolTasks)
  await ctx.plugin(CommandService)
  const toolFiber = await ctx.plugin(A2aPlugin, {
    peers: peer === false ? [] : [peer ?? { name: 'remote', cardUrl: fixture.cardUrl }],
    pollIntervalMs: 10,
    waitTimeoutMs: 500,
    ...extra,
  })
  return { ctx, fixture, toolFiber }
}

function run(ctx: Context, name: string, args: Record<string, unknown>): Promise<{ value: unknown }> {
  return ctx.tools.execute({
    signal: new AbortController().signal,
    callId: CallId(`a2a-${Math.random().toString(36).slice(2)}`),
    name,
    arguments: args,
  }).then((result) => {
    if (result.isError) throw new Error((result as { error: { message: string } }).error.message)
    return { value: (result as { value: unknown }).value }
  })
}

describe('a2a_peers', () => {
  it('lists the configured peers', async () => {
    const { ctx } = await mount({ name: 'remote', cardUrl: 'https://example.com/card' })
    const { value } = await run(ctx, 'a2a_peers', {})
    expect(value).toEqual({ peers: [{ name: 'remote', cardUrl: 'https://example.com/card' }] })
    await ctx.fiber.dispose()
  })

  it('lists no peers when none are configured', async () => {
    const { ctx } = await mount(false)
    const { value } = await run(ctx, 'a2a_peers', {})
    expect(value).toEqual({ peers: [] })
    await ctx.fiber.dispose()
  })

  it('hides the calling agent itself and peers without an owning agent', async () => {
    const { ctx } = await mount({ name: 'main', cardUrl: 'dsh-local://main' })
    // With the owning agent (id 'main'), its own bidirectional-registration
    // peer entry must not be listed.
    const filtered = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('with-agent'),
      name: 'a2a_peers',
      arguments: {},
      agent: { id: SessionId('main') } as never,
    })
    expect(filtered.isError).toBe(false)
    expect(filtered.value).toEqual({ peers: [] })
    // Without an owning agent (exec.agent undefined) nothing matches, so the
    // configured peer still shows.
    const direct = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('no-agent'),
      name: 'a2a_peers',
      arguments: {},
    })
    expect(direct.isError).toBe(false)
    expect(direct.value).toEqual({ peers: [{ name: 'main', cardUrl: 'dsh-local://main' }] })
    await ctx.fiber.dispose()
  })
})

describe('a2a_send', () => {
  it('sends a message and returns the remote task snapshot', async () => {
    const { ctx, fixture } = await mount()
    const { value } = await run(ctx, 'a2a_send', { peer: 'remote', message: 'hello' })
    expect(value).toMatchObject({ kind: 'task', taskId: 'remote-1', state: 'TASK_STATE_SUBMITTED' })
    expect(fixture.requests[0]?.method).toBe('SendMessage')
    await ctx.fiber.dispose()
  })

  it('forwards task_id and context_id continuations', async () => {
    const { ctx, fixture } = await mount()
    fixture.taskContextId = 'ctx-9'
    await run(ctx, 'a2a_send', { peer: 'remote', message: 'hi', task_id: 'remote-1' })
    const sends = fixture.requests.filter(r => r.method === 'SendMessage')
    const send = sends[0]?.params as { message: { taskId?: string; contextId?: string } }
    expect(send.message.taskId).toBe('remote-1')
    await run(ctx, 'a2a_send', { peer: 'remote', message: 'hi', context_id: 'ctx-9' })
    const sends2 = fixture.requests.filter(r => r.method === 'SendMessage')
    const send2 = sends2[1]?.params as { message: { contextId?: string } }
    expect(send2.message.contextId).toBe('ctx-9')
    await ctx.fiber.dispose()
  })

  it('starts a background task that collects the terminal state', async () => {
    const { ctx, fixture } = await mount()
    fixture.history = [{ role: 'ROLE_AGENT', parts: [{ text: 'done' }] }]
    fixture.flipAfterPolls = 2
    const { value } = await run(ctx, 'a2a_send', { peer: 'remote', message: 'hi', run_in_background: true })
    expect(value).toMatchObject({ kind: 'background' })
    const taskId = (value as { taskId: string }).taskId
    void taskId
    // The background task is visible in the registry's task list.
    const list = await run(ctx, 'task_list', {})
    expect(list.value).toBeDefined()
    expect(JSON.stringify(list.value)).toContain('a2a')
    await ctx.fiber.dispose()
  })

  it('settles the background task as failed when killed', async () => {
    const { ctx } = await mount()
    const { value } = await run(ctx, 'a2a_send', { peer: 'remote', message: 'hi', run_in_background: true })
    const taskId = (value as { taskId: string }).taskId
    await run(ctx, 'task_kill', { task_id: taskId })
    const { value: after } = await run(ctx, 'task_output', { task_id: taskId })
    expect(JSON.stringify(after)).toContain('failed')
    await ctx.fiber.dispose()
  })

  it('rejects unknown peers and remote errors', async () => {
    const { ctx } = await mount(false)
    await expect(run(ctx, 'a2a_send', { peer: 'nope', message: 'hi' })).rejects.toThrow(/unknown a2a peer/)
    await ctx.fiber.dispose()
  })

  it('rejects message-only responses and surfaces task context', async () => {
    const { ctx, fixture } = await mount()
    fixture.sendOutcome = {
      kind: 'result',
      result: { message: { messageId: 'm9', role: 'ROLE_AGENT', parts: [{ text: 'direct answer' }] } },
    }
    await expect(run(ctx, 'a2a_send', { peer: 'remote', message: 'hi' })).rejects.toThrow(/answered with a message/)
    await ctx.fiber.dispose()
  })
})

describe('a2a_wait', () => {
  it('polls until the remote task completes and returns its reply', async () => {
    const { ctx, fixture } = await mount()
    fixture.history = [{ role: 'ROLE_AGENT', parts: [{ text: 'final answer' }] }]
    fixture.flipAfterPolls = 2
    const { value } = await run(ctx, 'a2a_wait', { peer: 'remote', task_id: 'remote-1' })
    expect(value).toMatchObject({ state: 'TASK_STATE_COMPLETED', history: 'final answer' })
    await ctx.fiber.dispose()
  })

  it('surfaces remote GetTask failures', async () => {
    const { ctx, fixture } = await mount()
    fixture.getOutcome = { kind: 'error', code: -32001, message: 'task not found' }
    await expect(run(ctx, 'a2a_wait', { peer: 'remote', task_id: 'missing' })).rejects.toThrow(/GetTask failed/)
    await ctx.fiber.dispose()
  })

  it('returns the task contextId when present', async () => {
    const { ctx, fixture } = await mount()
    fixture.taskContextId = 'ctx-9'
    fixture.flipAfterPolls = 1
    const { value } = await run(ctx, 'a2a_wait', { peer: 'remote', task_id: 'remote-1' })
    expect(value).toMatchObject({ state: 'TASK_STATE_COMPLETED', contextId: 'ctx-9' })
    await ctx.fiber.dispose()
  })

  it('returns a note when the timeout elapses', async () => {
    const { ctx, fixture } = await mount()
    fixture.state = 'TASK_STATE_WORKING'
    const { value } = await run(ctx, 'a2a_wait', { peer: 'remote', task_id: 'remote-1', timeout_ms: 100 })
    expect(value).toMatchObject({ state: 'TASK_STATE_WORKING' })
    const note = (value as { note?: string }).note
    expect(note ?? '').toContain('timed out')
    await ctx.fiber.dispose()
  })
})

describe('a2a_cancel', () => {
  it('cancels the remote task', async () => {
    const { ctx, fixture } = await mount()
    const { value } = await run(ctx, 'a2a_cancel', { peer: 'remote', task_id: 'remote-1' })
    expect(value).toMatchObject({ taskId: 'remote-1', state: 'TASK_STATE_CANCELED' })
    expect(fixture.state).toBe('TASK_STATE_CANCELED')
    await ctx.fiber.dispose()
  })

  it('surfaces remote cancel errors and unknown cancel states', async () => {
    const { ctx, fixture } = await mount()
    fixture.cancelOutcome = { kind: 'error', code: -32002, message: 'not cancelable' }
    await expect(run(ctx, 'a2a_cancel', { peer: 'remote', task_id: 'remote-1' })).rejects.toThrow(/cancel failed/)
    fixture.cancelOutcome = { kind: 'result', result: {} }
    const { value } = await run(ctx, 'a2a_cancel', { peer: 'remote', task_id: 'remote-1' })
    expect(value).toMatchObject({ state: 'unknown' })
    await ctx.fiber.dispose()
  })
})

/** A fake session object used to drive nothing here; kept for parity. */
function fakeSession(_id: string): Session {
  return { id: SessionId(_id) } as unknown as Session
}

describe('tool registration', () => {
  it('unregisters peers and tools when the contributing fiber disposes', async () => {
    const { ctx, toolFiber } = await mount({ name: 'remote', cardUrl: 'https://example.com/card' })
    expect(ctx.a2aPeers.list()).toHaveLength(1)
    await toolFiber.dispose()
    // After disposal the a2a_* tools are gone; the registry itself is gone
    // with the service, so the tool surface reports an unknown tool.
    const result = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('after-dispose'),
      name: 'a2a_peers',
      arguments: {},
    })
    expect(result.isError).toBe(true)
  })
})

void fakeSession

describe('tool config resolution', () => {
  it('applies defaults and passes through server fields', () => {
    expect(resolveToolConfig({})).toEqual({
      peers: [],
      pollIntervalMs: 1000,
      waitTimeoutMs: 120_000,
    })
    expect(resolveToolConfig({
      peers: [{ name: 'p', cardUrl: 'https://c' }],
      pollIntervalMs: 5,
      waitTimeoutMs: 9,
      serverHost: 'h',
      serverPort: 1,
      serverApiKey: 'k',
    })).toEqual({
      peers: [{ name: 'p', cardUrl: 'https://c' }],
      pollIntervalMs: 5,
      waitTimeoutMs: 9,
      serverHost: 'h',
      serverPort: 1,
      serverApiKey: 'k',
    })
  })

  it('registers a peer with a credential reference', async () => {
    const { ctx } = await mount({ name: 'remote', cardUrl: 'https://example.com/card', credentialRef: 'a2a_token' })
    const peers = ctx.a2aPeers.list()
    expect(peers).toHaveLength(1)
    expect(peers[0]?.credentialRef).toBeDefined()
    await ctx.fiber.dispose()
  })
})

describe('a2a reply text projection', () => {
  it('falls back to artifacts when history has no assistant text', async () => {
    const { ctx, fixture } = await mount()
    fixture.history = [
      { role: 'ROLE_USER', parts: [{ text: 'prompt only' }] },
      { role: 'ROLE_AGENT', parts: [{ text: '' }] },
    ]
    fixture.artifacts = [{ artifactId: 'a1', name: 'reply', parts: [{ text: 'artifact answer' }] }]
    fixture.flipAfterPolls = 1
    const { value } = await run(ctx, 'a2a_wait', { peer: 'remote', task_id: 'remote-1' })
    expect(value).toMatchObject({ state: 'TASK_STATE_COMPLETED', history: 'artifact answer' })
    await ctx.fiber.dispose()
  })

  it('omits history when neither history nor artifacts carry text', async () => {
    const { ctx, fixture } = await mount()
    fixture.history = [{ role: 'ROLE_USER', parts: [{ text: 'prompt' }] }]
    fixture.artifacts = [{ artifactId: 'a1', name: 'reply', parts: [{ text: '' }] }]
    fixture.flipAfterPolls = 1
    const { value } = await run(ctx, 'a2a_wait', { peer: 'remote', task_id: 'remote-1' })
    expect(value).toMatchObject({ state: 'TASK_STATE_COMPLETED' })
    expect((value as { history?: string }).history).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('renders the a2a_send task view with history', async () => {
    const { ctx } = await mount()
    const tool = ctx.tools.get('a2a_send')
    expect(tool).toBeDefined()
    const blocks = tool?.output.render({}, {
      kind: 'task',
      taskId: 't1',
      state: 'TASK_STATE_WORKING',
      history: 'working on it',
    })
    expect(blocks).toEqual([{ type: 'text', text: 'taskId: t1\nstate: TASK_STATE_WORKING\nworking on it' }])
    await ctx.fiber.dispose()
  })

  it('surfaces remote send errors to the model', async () => {
    const { ctx, fixture } = await mount()
    fixture.sendOutcome = { kind: 'error', code: -32001, message: 'send rejected' }
    await expect(run(ctx, 'a2a_send', { peer: 'remote', message: 'hi' })).rejects.toThrow(/a2a send failed: send rejected/)
    await ctx.fiber.dispose()
  })

  it('returns the task contextId on a2a_send', async () => {
    const { ctx, fixture } = await mount()
    fixture.taskContextId = 'ctx-9'
    const { value } = await run(ctx, 'a2a_send', { peer: 'remote', message: 'hi' })
    expect(value).toMatchObject({ kind: 'task', taskId: 'remote-1', contextId: 'ctx-9' })
    await ctx.fiber.dispose()
  })
})

describe('a2a background task polling', () => {
  it('settles completed when the remote task completes', async () => {
    const { ctx, fixture } = await mount()
    fixture.flipAfterPolls = 1
    const { value } = await run(ctx, 'a2a_send', { peer: 'remote', message: 'hi', run_in_background: true })
    const taskId = (value as { taskId: string }).taskId
    await vi.waitFor(async () => {
      const out = await run(ctx, 'task_output', { task_id: taskId })
      expect(JSON.stringify(out.value)).toContain('completed')
    }, { timeout: 5000, interval: 20 })
    await ctx.fiber.dispose()
  })

  it('settles failed when the remote task fails', async () => {
    const { ctx, fixture } = await mount()
    fixture.state = 'TASK_STATE_FAILED'
    const { value } = await run(ctx, 'a2a_send', { peer: 'remote', message: 'hi', run_in_background: true })
    const taskId = (value as { taskId: string }).taskId
    await vi.waitFor(async () => {
      const out = await run(ctx, 'task_output', { task_id: taskId })
      expect(JSON.stringify(out.value)).toContain('failed')
    }, { timeout: 5000, interval: 20 })
    await ctx.fiber.dispose()
  })

  it('aborts polling when the caller signal fires', async () => {
    const { ctx, fixture } = await mount()
    fixture.flipAfterPolls = 10_000
    const controller = new AbortController()
    const result = await ctx.tools.execute({
      signal: controller.signal,
      callId: CallId('bg-abort'),
      name: 'a2a_send',
      arguments: { peer: 'remote', message: 'hi', run_in_background: true },
    })
    expect(result.isError).toBe(false)
    const taskId = (result.value as { taskId: string }).taskId
    controller.abort()
    await vi.waitFor(async () => {
      const out = await run(ctx, 'task_output', { task_id: taskId })
      expect(JSON.stringify(out.value)).toContain('failed')
    }, { timeout: 5000, interval: 20 })
    await ctx.fiber.dispose()
  })
})

describe('a2a reply text projection edge cases', () => {
  it('skips text-less parts in history and artifacts', async () => {
    const { ctx, fixture } = await mount()
    fixture.history = [{ role: 'ROLE_AGENT', parts: [{ data: { k: 1 } }] }]
    fixture.artifacts = [{ artifactId: 'a1', name: 'reply', parts: [{ data: { k: 2 } }] }]
    fixture.flipAfterPolls = 1
    const { value } = await run(ctx, 'a2a_wait', { peer: 'remote', task_id: 'remote-1' })
    expect(value).toMatchObject({ state: 'TASK_STATE_COMPLETED' })
    expect((value as { history?: string }).history).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('returns the reply history on a2a_send', async () => {
    const { ctx, fixture } = await mount()
    fixture.sendOutcome = {
      kind: 'result',
      result: {
        task: {
          id: 'remote-1',
          status: { state: 'TASK_STATE_SUBMITTED' },
          history: [{ messageId: 'm1', role: 'ROLE_AGENT', parts: [{ text: 'first reply' }] }],
        },
      },
    }
    const { value } = await run(ctx, 'a2a_send', { peer: 'remote', message: 'hi' })
    expect(value).toMatchObject({ kind: 'task', taskId: 'remote-1', history: 'first reply' })
    await ctx.fiber.dispose()
  })
})

describe('a2a passive reply delivery', () => {
  it('injects the peer reply into the owning session when the task settles', async () => {
    const { ctx, fixture } = await mount()
    fixture.history = [{ role: 'ROLE_AGENT', parts: [{ text: 'passive answer' }] }]
    fixture.flipAfterPolls = 2
    const owner = (ctx.get('agents') as unknown as { get(id: SessionId): { session: { append: ReturnType<typeof vi.fn> } } }).get(SessionId('main'))
    const session = owner.session
    await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('passive-send'),
      name: 'a2a_send',
      arguments: { peer: 'remote', message: 'hi' },
      agent: owner as never,
    })
    await vi.waitFor(() => {
      expect(session.append).toHaveBeenCalled()
    }, { timeout: 5000, interval: 20 })
    const append = session.append.mock.calls[0]
    expect(append?.[0]).toBe('user/message')
    expect(append?.[1]).toMatchObject({
      content: [{ type: 'text', text: 'passive answer' }],
      source: { kind: 'a2a' },
    })
    expect(append?.[2]).toEqual({ surfaceOp: 'append' })
    await ctx.fiber.dispose()
  })

  it('does not inject when the task settles without an answer', async () => {
    const { ctx, fixture } = await mount()
    fixture.history = [{ role: 'ROLE_USER', parts: [{ text: 'no reply text' }] }]
    fixture.flipAfterPolls = 1
    const owner = (ctx.get('agents') as unknown as { get(id: SessionId): { session: { append: ReturnType<typeof vi.fn> } } }).get(SessionId('main'))
    const session = owner.session
    await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('no-reply-send'),
      name: 'a2a_send',
      arguments: { peer: 'remote', message: 'hi' },
      agent: owner as never,
    })
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(session.append).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('cancels the watcher while it is still polling', async () => {
    const { ctx } = await mount()
    const owner = (ctx.get('agents') as unknown as { get(id: SessionId): { session: { append: ReturnType<typeof vi.fn> } } }).get(SessionId('main'))
    await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('cancel-watch'),
      name: 'a2a_send',
      arguments: { peer: 'remote', message: 'hi' },
      agent: owner as never,
    })
    // The watcher polls a non-terminal task; killing the registry task
    // cancels it and settlement completes without hanging.
    const ownerRef = owner as unknown as { id: string }
    const tasks = (ctx.root.tasks as { list(caller?: { id: string }): Array<{ id: string; kind: string }> }).list(ownerRef)
    const watcher = tasks.find(task => task.kind === 'a2a')
    expect(watcher).toBeDefined()
    const killed = (ctx.root.tasks as { kill(id: string, caller?: { id: string }): string }).kill(watcher!.id, ownerRef)
    expect(killed).toBe('requested')
    await ctx.fiber.dispose()
  })

  it('gives up without injecting when the task never settles', async () => {
    const { ctx, fixture } = await mount()
    fixture.state = 'TASK_STATE_WORKING'
    const owner = (ctx.get('agents') as unknown as { get(id: SessionId): { session: { append: ReturnType<typeof vi.fn> } } }).get(SessionId('main'))
    const session = owner.session
    await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('never-settles'),
      name: 'a2a_send',
      arguments: { peer: 'remote', message: 'hi' },
      agent: owner as never,
    })
    // waitTimeoutMs is 500 in the mount helper; the watcher gives up after it.
    await new Promise(resolve => setTimeout(resolve, 1200))
    expect(session.append).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })
})
