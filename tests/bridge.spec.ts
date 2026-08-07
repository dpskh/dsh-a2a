import { describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Context } from 'cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import { SessionId, type Session, type SessionEvent, type UserMessage } from '@deepseek-ai/dsh-session'
import { A2aBridge, type A2aBridgeOptions } from '../src/bridge.ts'
import { A2aTaskId } from '../src/index.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'

const MAIN = SessionId('main')

interface Harness {
  ctx: Context
  agent: Agent
  bridge: A2aBridge
  steer: ReturnType<typeof vi.fn>
  cancel: ReturnType<typeof vi.fn>
}

function setup(options: Partial<A2aBridgeOptions> = {}): Harness {
  const ctx = new Context()
  const steer = vi.fn()
  const cancel = vi.fn()
  const agent = { id: MAIN, steer, cancel } as unknown as Agent
  const bridge = new A2aBridge({
    ctx,
    resolveAgent: () => agent,
    ...options,
  })
  return { ctx, agent, bridge, steer, cancel }
}

function sessionEvent(type: string, data: unknown): SessionEvent {
  return { type, seq: 1, time: Date.now(), data } as SessionEvent
}

/** The fake session object the bridge matches on; only `id` is read. */
const FAKE_SESSION = { id: MAIN } as unknown as Session

function emitSession(harness: Harness, event: SessionEvent): void {
  harness.ctx.emit('session/event', FAKE_SESSION, event)
}

function sendParams(taskId?: string, opts: { contextId?: string; configuration?: Record<string, unknown> } = {}): Record<string, unknown> {
  return {
    message: {
      messageId: 'm1',
      role: 'ROLE_USER',
      parts: [{ text: 'hello agent' }],
      ...taskId !== undefined ? { taskId } : {},
      ...opts.contextId !== undefined ? { contextId: opts.contextId } : {},
    },
    ...opts.configuration !== undefined ? { configuration: opts.configuration } : {},
  }
}

/** Unwrap a SendMessage result (`SendMessageResponse.task`) for assertions. */
function resultTask(outcome: Awaited<ReturnType<A2aBridge['handle']>>): { id: string } {
  if (outcome.kind !== 'result') throw new Error('expected a result outcome')
  return (outcome.result as { task: { id: string } }).task
}

function sentTaskId(harness: Harness): string {
  const message = harness.steer.mock.calls.at(-1)?.[0] as UserMessage | undefined
  const source = message?.source
  return source !== undefined && source.kind === 'a2a' ? source.taskId : ''
}

/** Emit the turn lifecycle for one a2a task: start + admission + end. */
function emitTurn(harness: Harness, turn: number, taskId: string, reason: string): void {
  emitSession(harness, sessionEvent('turn/start', { turn }))
  emitSession(harness, sessionEvent('user/message', {
    id: 'm-admitted',
    content: [{ type: 'text', text: 'inbound' }],
    source: { kind: 'a2a', taskId: A2aTaskId(taskId) },
  }))
  emitSession(harness, sessionEvent('turn/end', { turn, reason: { kind: reason } }))
}

/** Send a message and drive the task to a settled state, returning the task id. */
async function sendAndSettle(harness: Harness, params: Record<string, unknown>): Promise<{ taskId: string }> {
  const pending = harness.bridge.handle('SendMessage', params)
  const taskId = sentTaskId(harness)
  emitTurn(harness, 1, taskId, 'completed')
  await pending
  return { taskId }
}

describe('A2aBridge task mapping', () => {
  it('creates a task and injects the message with an a2a source', async () => {
    const harness = setup()
    const pending = harness.bridge.handle('SendMessage', sendParams())
    const taskId = sentTaskId(harness)
    expect(taskId).not.toBe('')
    const message = harness.steer.mock.calls.at(-1)?.[0] as UserMessage | undefined
    expect(message?.content).toMatchObject([{ type: 'text', text: 'hello agent' }])
    const source = message?.source
    expect(source !== undefined && source.kind === 'a2a').toBe(true)
    expect(source !== undefined && source.kind === 'a2a' ? source.taskId : '').toBe(taskId)
    emitTurn(harness, 1, taskId, 'completed')
    await pending
  })

  it('returns the task wrapped in a SendMessageResponse', async () => {
    const harness = setup()
    const pending = harness.bridge.handle('SendMessage', sendParams(undefined, { configuration: { returnImmediately: true } }))
    const taskId = sentTaskId(harness)
    const outcome = await pending
    const task = resultTask(outcome)
    expect(task.id).toBe(taskId)
  })

  it('continues a submitted task via taskId', async () => {
    const harness = setup()
    const first = await harness.bridge.handle('SendMessage', sendParams(undefined, { configuration: { returnImmediately: true } }))
    const taskId = resultTask(first).id
    const pending = harness.bridge.handle('SendMessage', sendParams(taskId, { configuration: { returnImmediately: true } }))
    const outcome = await pending
    const task = resultTask(outcome)
    expect(task.id).toBe(taskId)
    // The steer carries the same task id in its a2a source.
    const message = harness.steer.mock.calls.at(-1)?.[0] as UserMessage | undefined
    const source = message?.source
    expect(source !== undefined && source.kind === 'a2a' ? source.taskId : '').toBe(taskId)
  })

  it('rejects continuation of a terminal task', async () => {
    const harness = setup()
    const { taskId } = await sendAndSettle(harness, sendParams())
    const outcome = await harness.bridge.handle('SendMessage', sendParams(taskId))
    expect(outcome).toMatchObject({ kind: 'error', code: -32004 })
  })

  it('creates a new task sharing the contextId for a conversation continuation', async () => {
    const harness = setup()
    const first = await harness.bridge.handle('SendMessage', sendParams(undefined, { configuration: { returnImmediately: true } }))
    const firstTask = resultTask(first)
    const second = await harness.bridge.handle('SendMessage', sendParams(undefined, {
      contextId: ((firstTask as { contextId?: string }).contextId ?? ''),
      configuration: { returnImmediately: true },
    }))
    const secondTask = resultTask(second)
    expect(secondTask.id).not.toBe(firstTask.id)
  })

  it('returns -32001 for an unknown task id', async () => {
    const harness = setup()
    const outcome = await harness.bridge.handle('GetTask', { id: 'missing' })
    expect(outcome).toMatchObject({ kind: 'error', code: -32001 })
  })

  it('rejects malformed requests with -32602', async () => {
    const harness = setup()
    const outcome = await harness.bridge.handle('SendMessage', {})
    expect(outcome).toMatchObject({ kind: 'error', code: -32602 })
  })

  it('ignores session events from other sessions', async () => {
    const harness = setup()
    const pending = harness.bridge.handle('SendMessage', sendParams())
    const taskId = sentTaskId(harness)
    const otherSession = { id: SessionId('other') } as unknown as Session
    harness.ctx.emit('session/event', otherSession, sessionEvent('turn/start', { turn: 1 }))
    harness.ctx.emit('session/event', otherSession, sessionEvent('user/message', {
      id: 'm-other',
      content: [{ type: 'text', text: 'inbound' }],
      source: { kind: 'a2a', taskId: A2aTaskId(taskId) },
    }))
    harness.ctx.emit('session/event', otherSession, sessionEvent('turn/end', {
      turn: 1,
      reason: { kind: 'completed' },
    }))
    let settled = false
    void pending.then(() => { settled = true })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(settled).toBe(false)
    emitTurn(harness, 1, taskId, 'completed')
    await pending
  })
})

describe('A2aBridge settlement', () => {
  it('settles completed turns as TASK_STATE_COMPLETED with history', async () => {
    const harness = setup()
    const { taskId } = await sendAndSettle(harness, sendParams())
    emitSession(harness, sessionEvent('assistant/message', {
      turn: 1, step: 0,
      message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'the result' }], source: { kind: 'model' } },
    }))
    const all = await harness.bridge.handle('GetTask', { id: taskId })
    expect(all).toMatchObject({
      kind: 'result',
      result: { status: { state: 'TASK_STATE_COMPLETED' } },
    })
  })

  it('settles failed turns as TASK_STATE_FAILED', async () => {
    const harness = setup()
    const pending = harness.bridge.handle('SendMessage', sendParams())
    const taskId = sentTaskId(harness)
    emitTurn(harness, 1, taskId, 'error')
    await pending
    const all = await harness.bridge.handle('GetTask', { id: taskId })
    const result = all.kind === 'result' ? all.result : undefined
    expect((result as { status?: { state: string } }).status?.state).toBe('TASK_STATE_FAILED')
  })

  it('settles aborted turns as TASK_STATE_CANCELED', async () => {
    const harness = setup()
    const pending = harness.bridge.handle('SendMessage', sendParams())
    const taskId = sentTaskId(harness)
    emitTurn(harness, 1, taskId, 'aborted')
    await pending
    const all = await harness.bridge.handle('GetTask', { id: taskId })
    const result = all.kind === 'result' ? all.result : undefined
    expect((result as { status?: { state: string } }).status?.state).toBe('TASK_STATE_CANCELED')
  })

  it('cancels a queued task outright', async () => {
    const harness = setup()
    const first = await harness.bridge.handle('SendMessage', sendParams(undefined, { configuration: { returnImmediately: true } }))
    const taskId = resultTask(first).id
    const outcome = await harness.bridge.handle('CancelTask', { id: taskId })
    expect(outcome).toMatchObject({ kind: 'result', result: { status: { state: 'TASK_STATE_CANCELED' } } })
  })

  it('rejects cancel of a task in a terminal state', async () => {
    const harness = setup()
    const { taskId } = await sendAndSettle(harness, sendParams())
    const outcome = await harness.bridge.handle('CancelTask', { id: taskId })
    expect(outcome).toMatchObject({ kind: 'error', code: -32002 })
  })
})

describe('A2aBridge push notifications and artifacts', () => {
  it('registers, lists, and deletes push notification configs', async () => {
    const harness = setup()
    const first = await harness.bridge.handle('SendMessage', sendParams(undefined, { configuration: { returnImmediately: true } }))
    const taskId = resultTask(first).id

    const created = await harness.bridge.handle('CreateTaskPushNotificationConfig', {
      url: 'https://webhook.example/h',
      taskId,
      token: 'tok',
    })
    expect(created).toMatchObject({ kind: 'result', result: { url: 'https://webhook.example/h', taskId, token: 'tok' } })
    const configId = (created as { result: { id: string } }).result.id
    expect(configId).not.toBe('')

    const listed = await harness.bridge.handle('ListTaskPushNotificationConfigs', { taskId })
    expect(listed).toMatchObject({ kind: 'result', result: { configs: [{ id: configId }], nextPageToken: '' } })

    const got = await harness.bridge.handle('GetTaskPushNotificationConfig', { taskId, id: configId })
    expect(got).toMatchObject({ kind: 'result', result: { id: configId } })
    expect(await harness.bridge.handle('GetTaskPushNotificationConfig', { taskId, id: 'missing' }))
      .toMatchObject({ kind: 'error', code: -32001 })

    const deleted = await harness.bridge.handle('DeleteTaskPushNotificationConfig', { taskId, id: configId })
    expect(deleted).toMatchObject({ kind: 'result', result: {} })
    // Deletion is idempotent.
    expect(await harness.bridge.handle('DeleteTaskPushNotificationConfig', { taskId, id: configId }))
      .toMatchObject({ kind: 'result', result: {} })
    expect(await harness.bridge.handle('GetTaskPushNotificationConfig', { taskId, id: configId }))
      .toMatchObject({ kind: 'error', code: -32001 })
  })

  it('rejects malformed push config operations', async () => {
    const harness = setup()
    expect(await harness.bridge.handle('CreateTaskPushNotificationConfig', {}))
      .toMatchObject({ kind: 'error', code: -32602 })
    expect(await harness.bridge.handle('CreateTaskPushNotificationConfig', { url: 'https://h', taskId: 'missing' }))
      .toMatchObject({ kind: 'error', code: -32001 })
    expect(await harness.bridge.handle('GetTaskPushNotificationConfig', { taskId: 'missing', id: 'x' }))
      .toMatchObject({ kind: 'error', code: -32001 })
    expect(await harness.bridge.handle('DeleteTaskPushNotificationConfig', { taskId: 'missing', id: 'x' }))
      .toMatchObject({ kind: 'error', code: -32001 })
    expect(await harness.bridge.handle('ListTaskPushNotificationConfigs', { taskId: 'missing' }))
      .toMatchObject({ kind: 'error', code: -32001 })
    expect(await harness.bridge.handle('ListTaskPushNotificationConfigs', {}))
      .toMatchObject({ kind: 'error', code: -32602 })
  })

  it('exposes assistant replies as task artifacts', async () => {
    const harness = setup()
    const { taskId } = await sendAndSettle(harness, sendParams())
    emitSession(harness, sessionEvent('assistant/message', {
      turn: 1, step: 0,
      message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'the result' }], source: { kind: 'model' } },
    }))
    const all = await harness.bridge.handle('GetTask', { id: taskId })
    expect(all).toMatchObject({
      kind: 'result',
      result: { artifacts: [{ artifactId: 'a1', name: 'reply', parts: [{ text: 'the result' }] }] },
    })
  })

  it('stores non-text assistant blocks as data artifacts', async () => {
    const harness = setup()
    const { taskId } = await sendAndSettle(harness, sendParams())
    emitSession(harness, sessionEvent('assistant/message', {
      turn: 1, step: 0,
      message: {
        id: 'a2',
        role: 'assistant',
        content: [{ type: 'tool-call', id: CallId('c1'), name: 'demo', arguments: '{"key":"value"}' }],
        source: { kind: 'model' },
      },
    }))
    const all = await harness.bridge.handle('GetTask', { id: taskId })
    expect(all).toMatchObject({
      kind: 'result',
      result: {
        artifacts: [{ artifactId: 'a2', name: 'reply', parts: [{ data: { type: 'tool-call', name: 'demo' } }] }],
      },
    })
  })

  it('delivers push updates to registered webhooks', async () => {
    const received: Array<{ body: unknown; auth?: string }> = []
    const webhook = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        received.push({
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown,
          ...req.headers.authorization !== undefined ? { auth: req.headers.authorization } : {},
        })
        res.writeHead(200)
        res.end()
      })
    })
    await new Promise<void>((resolve) => {
      webhook.listen(0, '127.0.0.1', () => { resolve() })
    })
    const port = (webhook.address() as AddressInfo).port
    try {
      const harness = setup()
      const first = await harness.bridge.handle('SendMessage', sendParams(undefined, { configuration: { returnImmediately: true } }))
      const taskId = resultTask(first).id
      await harness.bridge.handle('CreateTaskPushNotificationConfig', {
        url: `http://127.0.0.1:${port}/hook`,
        taskId,
        token: 'tok',
      })
      await harness.bridge.handle('CreateTaskPushNotificationConfig', {
        url: `http://127.0.0.1:${port}/hook2`,
        taskId,
        authentication: { scheme: 'Basic', credentials: 'abc' },
      })
      // A config whose authentication scheme carries no credentials.
      await harness.bridge.handle('CreateTaskPushNotificationConfig', {
        url: `http://127.0.0.1:${port}/hook4`,
        taskId,
        authentication: { scheme: 'Bearer' },
      })
      // A config without credentials: deliveries carry no Authorization header.
      await harness.bridge.handle('CreateTaskPushNotificationConfig', {
        url: `http://127.0.0.1:${port}/hook3`,
        taskId,
      })

      const pending = harness.bridge.handle('SendMessage', sendParams(taskId, { configuration: { returnImmediately: true } }))
      emitTurn(harness, 1, taskId, 'completed')
      await pending
      // Webhook deliveries are best-effort async POSTs; poll until the
      // terminal update arrives (the CI concurrency can delay them).
      await vi.waitFor(() => {
        expect(received.some(entry => (entry.body as { statusUpdate?: { status?: { state?: string } } })
          .statusUpdate?.status?.state === 'TASK_STATE_COMPLETED')).toBe(true)
      }, { timeout: 5000, interval: 20 })

      expect(received.length).toBeGreaterThanOrEqual(4)
      // Delivery order is not guaranteed across the best-effort POSTs.
      expect(received.some(entry => entry.auth === 'Bearer tok')).toBe(true)
      expect(received.some(entry => entry.auth === 'Basic abc')).toBe(true)
      // The credential-less config delivered without an Authorization header.
      expect(received.some(entry => entry.auth === undefined)).toBe(true)
    } finally {
      await new Promise<void>((resolve) => {
        webhook.close(() => { resolve() })
      })
    }
  })

  it('stops reacting after disposal', async () => {
    const harness = setup()
    const pending = harness.bridge.handle('SendMessage', sendParams())
    const taskId = sentTaskId(harness)
    harness.bridge.dispose()
    emitTurn(harness, 1, taskId, 'completed')
    let settled = false
    void pending.then(() => { settled = true })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(settled).toBe(false)
  })
})

describe('A2aBridge conversation budget and streaming', () => {
  it('rejects continuations beyond maxRoundsPerTask', async () => {
    const harness = setup({ budget: { maxRoundsPerTask: 1 } })
    const first = await harness.bridge.handle('SendMessage', sendParams(undefined, { configuration: { returnImmediately: true } }))
    const taskId = resultTask(first).id
    const outcome = await harness.bridge.handle('SendMessage', sendParams(taskId, { configuration: { returnImmediately: true } }))
    expect(outcome).toMatchObject({ kind: 'error', code: -32004 })
    const msg = outcome.kind === 'error' ? outcome.message : ''
    expect(msg).toContain('budget exceeded')
  })

  it('fails the task when maxTaskDurationMs elapses', async () => {
    const harness = setup({ budget: { maxTaskDurationMs: -1 } })
    const first = await harness.bridge.handle('SendMessage', sendParams(undefined, { configuration: { returnImmediately: true } }))
    const taskId = resultTask(first).id
    const outcome = await harness.bridge.handle('SendMessage', sendParams(taskId, { configuration: { returnImmediately: true } }))
    expect(outcome).toMatchObject({ kind: 'result', result: { task: { status: { state: 'TASK_STATE_FAILED' } } } })
  })

  it('rejects messages with no sendable parts', async () => {
    const harness = setup()
    const outcome = await harness.bridge.handle('SendMessage', {
      message: { messageId: 'm1', role: 'ROLE_USER', parts: [] },
    })
    expect(outcome).toMatchObject({ kind: 'error', code: -32602 })
  })

  it('rejects messages whose parts are all unsendable (url-only)', async () => {
    const harness = setup()
    const outcome = await harness.bridge.handle('SendMessage', {
      message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ url: 'https://example.com/file' }] },
      configuration: { returnImmediately: true },
    })
    expect(outcome).toMatchObject({ kind: 'error', code: -32602, message: 'message has no sendable parts' })
    expect(harness.steer).not.toHaveBeenCalled()
  })

  it('streams SendStreamingMessage as task and statusUpdate items', async () => {
    const harness = setup()
    const outcome = await harness.bridge.handle('SendStreamingMessage', sendParams())
    expect(outcome.kind).toBe('stream')
    if (outcome.kind !== 'stream') return
    const items: unknown[] = []
    const consume = (async () => {
      for await (const item of outcome.stream) {
        items.push(item)
      }
    })()
    const taskId = sentTaskId(harness)
    // Let the stream yield the initial task before driving the turn to a
    // terminal state, so the status-update branch of the stream is reached.
    await new Promise(resolve => setTimeout(resolve, 10))
    emitTurn(harness, 1, taskId, 'completed')
    await consume
    expect(items.length).toBeGreaterThanOrEqual(1)
    expect(items[0]).toMatchObject({ task: { status: { state: 'TASK_STATE_SUBMITTED' } } })
    expect(items.some(item => (item as { statusUpdate?: unknown }).statusUpdate !== undefined)).toBe(true)
  })

  it('keeps a stream alive across a duplicate send on the same thread', async () => {
    const harness = setup()
    const outcome = await harness.bridge.handle('SendStreamingMessage', sendParams())
    expect(outcome.kind).toBe('stream')
    if (outcome.kind !== 'stream') return
    const iterator = outcome.stream[Symbol.asyncIterator]()
    const first = await iterator.next()
    expect(first.done).toBe(false)
    const taskId = (first.value as { task: { id: string } }).task.id

    // The second send re-states the thread as SUBMITTED while the stream is
    // waiting; the listener resolves undefined and the stream keeps waiting.
    const pendingNext = iterator.next()
    const second = await harness.bridge.handle('SendMessage', sendParams(taskId, { configuration: { returnImmediately: true } }))
    expect(second).toMatchObject({ kind: 'result' })
    emitSession(harness, sessionEvent('turn/start', { turn: 2 }))
    emitSession(harness, sessionEvent('user/message', {
      id: 'm2',
      content: [{ type: 'text', text: 'inbound' }],
      source: { kind: 'a2a', taskId: A2aTaskId(taskId) },
    }))
    const working = await pendingNext
    expect((working.value as { statusUpdate?: { status?: { state?: string } } }).statusUpdate?.status?.state).toBe('TASK_STATE_WORKING')
    // Register the next stream wait before settling, so the terminal update is observed.
    const pendingSettled = iterator.next()
    emitSession(harness, sessionEvent('turn/end', { turn: 2, reason: { kind: 'completed' } }))
    const settled = await pendingSettled
    expect((settled.value as { statusUpdate?: { status?: { state?: string } } }).statusUpdate?.status?.state).toBe('TASK_STATE_COMPLETED')
    expect((await iterator.next()).done).toBe(true)
  })

  it('subscribes to an active task and streams status updates', async () => {
    const harness = setup()
    const first = await harness.bridge.handle('SendMessage', sendParams(undefined, { configuration: { returnImmediately: true } }))
    const taskId = resultTask(first).id
    const outcome = await harness.bridge.handle('SubscribeToTask', { id: taskId })
    expect(outcome.kind).toBe('stream')
    // A terminal task cannot be subscribed.
    const done = await harness.bridge.handle('SubscribeToTask', { id: 'missing' })
    expect(done).toMatchObject({ kind: 'error', code: -32001 })
  })

  it('waits for settlement on blocking sends', async () => {
    const harness = setup()
    const pending = harness.bridge.handle('SendMessage', sendParams())
    const taskId = sentTaskId(harness)
    let settled = false
    void pending.then(() => { settled = true })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(settled).toBe(false)
    emitTurn(harness, 1, taskId, 'completed')
    const outcome = await pending
    expect(outcome).toMatchObject({ kind: 'result', result: { task: { status: { state: 'TASK_STATE_COMPLETED' } } } })
  })

  it('returns a bounded history with historyLength', async () => {
    const harness = setup()
    const { taskId } = await sendAndSettle(harness, sendParams())
    emitSession(harness, sessionEvent('assistant/message', {
      turn: 1, step: 0,
      message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'first' }], source: { kind: 'model' } },
    }))
    const all = await harness.bridge.handle('GetTask', { id: taskId, historyLength: 1 })
    const result = all.kind === 'result' ? all.result : undefined
    expect((result as { history?: unknown[] }).history).toHaveLength(1)
    const zero = await harness.bridge.handle('GetTask', { id: taskId, historyLength: 0 })
    const zeroResult = zero.kind === 'result' ? zero.result : undefined
    expect((zeroResult as { history?: unknown[] }).history).toBeUndefined()
  })

  it('rejects a cancel of an unknown task and handles cancel of a running task', async () => {
    const harness = setup()
    const outcome = await harness.bridge.handle('CancelTask', { id: 'nope' })
    expect(outcome).toMatchObject({ kind: 'error', code: -32001 })
    const first = await harness.bridge.handle('SendMessage', sendParams(undefined, { configuration: { returnImmediately: true } }))
    const taskId = resultTask(first).id
    emitSession(harness, sessionEvent('turn/start', { turn: 1 }))
    emitSession(harness, sessionEvent('user/message', {
      id: 'm1',
      content: [{ type: 'text', text: 'inbound' }],
      source: { kind: 'a2a', taskId: A2aTaskId(taskId) },
    }))
    const cancel = await harness.bridge.handle('CancelTask', { id: taskId })
    expect(cancel.kind).toBe('result')
    // Cancellation interrupts the running turn; settlement follows the turn/end.
    expect(harness.cancel).toHaveBeenCalled()
    emitTurn(harness, 1, taskId, 'aborted')
    const after = await harness.bridge.handle('GetTask', { id: taskId })
    expect(after).toMatchObject({ kind: 'result', result: { status: { state: 'TASK_STATE_CANCELED' } } })
  })
})

describe('A2aBridge request parsing and edge cases', () => {
  it('rejects malformed SendStreamingMessage params', async () => {
    const harness = setup()
    const outcome = await harness.bridge.handle('SendStreamingMessage', {})
    expect(outcome).toMatchObject({ kind: 'error', code: -32602 })
  })

  it('rejects malformed GetTask and CancelTask params', async () => {
    const harness = setup()
    expect(await harness.bridge.handle('GetTask', {})).toMatchObject({ kind: 'error', code: -32602 })
    expect(await harness.bridge.handle('CancelTask', {})).toMatchObject({ kind: 'error', code: -32602 })
  })

  it('rejects malformed SubscribeToTask params', async () => {
    const harness = setup()
    expect(await harness.bridge.handle('SubscribeToTask', {})).toMatchObject({ kind: 'error', code: -32602 })
  })

  it('returns task-not-found for continuations of unknown tasks', async () => {
    const harness = setup()
    const outcome = await harness.bridge.handle('SendMessage', sendParams('ghost-task'))
    expect(outcome).toMatchObject({ kind: 'error', code: -32001 })
  })

  it('throws when the resolved agent is missing', async () => {
    const ctx = new Context()
    const bridge = new A2aBridge({
      ctx,
      resolveAgent: () => undefined,
    })
    await expect(bridge.handle('SendMessage', sendParams(undefined, { configuration: { returnImmediately: true } })))
      .rejects.toThrow(/agent is not registered/)
  })

  it('returns unsupported-operation for unimplemented methods', async () => {
    const harness = setup()
    expect(await harness.bridge.handle('ListTasks', {}))
      .toMatchObject({ kind: 'error', code: -32004 })
    expect(await harness.bridge.handle('GetExtendedAgentCard', {}))
      .toMatchObject({ kind: 'error', code: -32004 })
  })

  it('rejects unknown methods with method-not-found', async () => {
    const harness = setup()
    expect(await harness.bridge.handle('Frobnicate', {}))
      .toMatchObject({ kind: 'error', code: -32601 })
  })

  it('rejects subscribing to a terminal task', async () => {
    const harness = setup()
    const { taskId } = await sendAndSettle(harness, sendParams())
    const outcome = await harness.bridge.handle('SubscribeToTask', { id: taskId })
    expect(outcome).toMatchObject({ kind: 'error', code: -32004 })
  })
})

describe('A2aBridge turn settlement reasons', () => {
  it.each(['disposed', 'interrupted', 'surprising-reason'] as const)(
    'settles a %s turn end as failed',
    async (reason) => {
      const harness = setup()
      const pending = harness.bridge.handle('SendMessage', sendParams())
      const taskId = sentTaskId(harness)
      emitTurn(harness, 1, taskId, reason)
      await pending
      const all = await harness.bridge.handle('GetTask', { id: taskId })
      const result = all.kind === 'result' ? all.result : undefined
      expect((result as { status?: { state: string } }).status?.state).toBe('TASK_STATE_FAILED')
    },
  )
})

describe('A2aBridge push config parsing and event filtering', () => {
  it('rejects malformed push config params and missing taskId', async () => {
    const harness = setup()
    expect(await harness.bridge.handle('GetTaskPushNotificationConfig', {}))
      .toMatchObject({ kind: 'error', code: -32602 })
    expect(await harness.bridge.handle('DeleteTaskPushNotificationConfig', {}))
      .toMatchObject({ kind: 'error', code: -32602 })
    expect(await harness.bridge.handle('CreateTaskPushNotificationConfig', { url: 'https://h' }))
      .toMatchObject({ kind: 'error', code: -32602 })
  })

  it('renders data parts as text blocks when sending', async () => {
    const harness = setup()
    const pending = harness.bridge.handle('SendMessage', {
      message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ data: { key: 'value' } }] },
      configuration: { returnImmediately: true },
    })
    const message = harness.steer.mock.calls.at(-1)?.[0] as UserMessage | undefined
    expect(message?.content).toMatchObject([{ type: 'text', text: '{"key":"value"}' }])
    const outcome = await pending
    expect(outcome).toMatchObject({ kind: 'result' })
  })

  it('ignores non-a2a user messages and unknown task ids', async () => {
    const harness = setup()
    emitSession(harness, sessionEvent('user/message', {
      turn: 1, step: 0,
      source: { kind: 'user' },
      message: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'local' }] },
    }))
    emitSession(harness, sessionEvent('user/message', {
      turn: 1, step: 0,
      source: { kind: 'a2a', taskId: A2aTaskId('ghost') },
      message: { id: 'u2', role: 'user', content: [{ type: 'text', text: 'ghost' }] },
    }))
    // No throw; unknown sources are simply ignored.
    expect(harness.steer).not.toHaveBeenCalled()
  })

  it('records a2a-sourced user messages into the thread history', async () => {
    const harness = setup()
    const pending = harness.bridge.handle('SendMessage', sendParams(undefined, { configuration: { returnImmediately: true } }))
    const taskId = resultTask(await pending).id
    emitSession(harness, sessionEvent('user/message', {
      id: 'u1',
      role: 'user',
      content: [{ type: 'text', text: 'extra input' }],
      source: { kind: 'a2a', taskId: A2aTaskId(taskId) },
    }))
    emitSession(harness, sessionEvent('user/message', {
      id: 'u2',
      role: 'user',
      content: [{ type: 'tool_call', name: 'f', arguments: '{}' }],
      source: { kind: 'a2a', taskId: A2aTaskId(taskId) },
    }))
    const get = await harness.bridge.handle('GetTask', { id: taskId })
    expect(get.kind).toBe('result')
    if (get.kind !== 'result') return
    const history = (get.result as { history?: Array<{ role: string; parts: unknown[] }> }).history
    expect(history).toMatchObject([
      { role: 'ROLE_USER', parts: [{ text: 'extra input' }] },
      { role: 'ROLE_USER', parts: [{ data: { type: 'tool_call', name: 'f', arguments: '{}' } }] },
    ])
  })

  it('ignores session events of unknown types', () => {
    const harness = setup()
    emitSession(harness, sessionEvent('turn/unknown', { turn: 1 }))
    expect(harness.steer).not.toHaveBeenCalled()
  })

  it('does not bind a thread to a turn whose admitted message is not a2a', async () => {
    const harness = setup()
    // Blocking send: the settlement promise resolves only via the turn/end.
    const pending = harness.bridge.handle('SendMessage', sendParams())
    const taskId = sentTaskId(harness)
    // A user-origin admission in turn 1 must not move the a2a thread; the
    // turn/end then finds no bound thread and the task stays submitted.
    emitSession(harness, sessionEvent('turn/start', { turn: 1 }))
    emitSession(harness, sessionEvent('user/message', {
      id: 'm-user',
      content: [{ type: 'text', text: 'user prompt' }],
      source: { kind: 'user', rpcId: 'r-1' },
    }))
    emitSession(harness, sessionEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }))
    let settled = false
    void pending.then(() => { settled = true })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(settled).toBe(false)
    // The a2a admission binds the thread, and the closing turn/end settles it.
    emitTurn(harness, 2, taskId, 'completed')
    await pending
    expect(settled).toBe(true)
  })
})
