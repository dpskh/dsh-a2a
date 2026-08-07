/**
 * The inbound A2A bridge: maps A2A tasks onto the main agent's session, where
 * one task is a message thread (the confirmed reuse-main-session direction).
 * The bridge owns the task state machine, the conversation budget, and the
 * A2A→session and session→A2A projections, and implements the transport
 * handler consumed by `A2aHttpServer`.
 * @module @dpskh/a2a/bridge
 */

import type { Context } from 'cordis'
import { randomUUID } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, UserMessage } from '@deepseek-ai/dsh-session'
import {
  A2aContextId,
  A2aMessageId,
  A2aTaskId,
} from './brand.ts'
import {
  JSON_RPC_INVALID_PARAMS,
  JSON_RPC_METHOD_NOT_FOUND,
  A2A_ERROR_TASK_NOT_CANCELABLE,
  A2A_ERROR_TASK_NOT_FOUND,
  A2A_ERROR_UNSUPPORTED_OPERATION,
} from './constants.ts'
import {
  parseCancelTaskRequest,
  parseDeleteTaskPushNotificationConfigRequest,
  parseGetTaskPushNotificationConfigRequest,
  parseGetTaskRequest,
  parseListTaskPushNotificationConfigsRequest,
  parseListTaskPushNotificationConfigsResponse,
  parseSendMessageRequest,
  parseSubscribeToTaskRequest,
  parseTaskPushNotificationConfig,
} from './codec.ts'
import type {
  A2aArtifact,
  A2aCancelTaskRequest,
  A2aGetTaskRequest,
  A2aMessage,
  A2aPart,
  A2aSendMessageRequest,
  A2aTask,
  A2aTaskPushNotificationConfig,
  A2aTaskState,
  A2aTaskStatusUpdateEvent,
} from './types.ts'
import type { A2aHttpHandler, A2aHttpHandlerResult } from './http-server.ts'

/** Conversation-budget limits for one task thread. */
export interface A2aBudget {
  /** Maximum message rounds per task; a continuation beyond it is rejected. */
  readonly maxRoundsPerTask?: number
  /** Maximum task lifetime in milliseconds; expiry fails the task. */
  readonly maxTaskDurationMs?: number
}

/** Options for the inbound bridge. */
export interface A2aBridgeOptions {
  /** Cordis context carrying the target agent's `session/event` stream. */
  readonly ctx: Context
  /** Resolve the main agent at request time; `undefined` means not registered. */
  readonly resolveAgent: () => Agent | undefined
  /** Conversation-budget limits. */
  readonly budget?: A2aBudget
  /** Webhook POST timeout in milliseconds. */
  readonly webhookTimeoutMs?: number
}

/** One A2A task: a message thread on the main agent's session. */
interface TaskThread {
  readonly id: A2aTaskId
  readonly contextId: A2aContextId
  readonly createdAt: number
  rounds: number
  state: A2aTaskState
  settledAt?: number
  failure?: string
  /** The turn currently (or most recently) processing this thread. */
  turn?: number
  /** Turns that processed this thread, in order (history projection). */
  readonly turnHistory: number[]
  /** Thread history: user messages in and assistant replies, in order. */
  readonly messages: A2aMessage[]
  /** Assistant replies surfaced as task artifacts (results, per spec §3.7). */
  readonly artifacts: A2aArtifact[]
  /** Push notification configurations registered for this task. */
  readonly pushConfigs: Map<string, A2aTaskPushNotificationConfig>
  /** Settlement and update subscribers (blocking waits, SSE streams). */
  readonly listeners: Set<(state: A2aTaskState) => void>
}

/** Immutable task snapshot handed to blocking waits and streams. */
type ThreadListener = (state: A2aTaskState) => void

const TERMINAL_STATES: readonly A2aTaskState[] = [
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_REJECTED',
]

function isTerminal(state: A2aTaskState): boolean {
  return TERMINAL_STATES.includes(state)
}

/**
 * The A2A task bridge over one agent's session. Threads live in memory for the
 * process lifetime; task state derives from the session event stream
 * (`turn/start` maps the a2a-sourced trigger to its task, `turn/end` settles
 * it, `user/message` and `assistant/message` build thread history).
 */
export class A2aBridge implements A2aHttpHandler {
  private readonly ctx: Context
  private readonly resolveAgent: () => Agent | undefined
  private readonly budget: A2aBudget
  private readonly webhookTimeoutMs: number
  private readonly threads = new Map<string, TaskThread>()
  private readonly disposers: Array<() => void> = []
  /** The latest `turn/start` seq seen on the session stream. */
  private currentTurn = 0

  constructor(options: A2aBridgeOptions) {
    this.ctx = options.ctx
    this.resolveAgent = options.resolveAgent
    this.budget = options.budget ?? {}
    this.webhookTimeoutMs = options.webhookTimeoutMs ?? 10_000
    this.disposers.push(this.ctx.on('session/event', (session, event) => {
      if (session.id !== this.resolveAgent()?.id) return
      this.handleSessionEvent(event)
    }))
  }

  /** Release the session-event subscription. */
  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose()
  }

  async handle(method: string, params: unknown): Promise<A2aHttpHandlerResult> {
    switch (method) {
      case 'SendMessage': {
        const request = this.parse(params, parseSendMessageRequest)
        if ('error' in request) return request.error
        return this.sendMessage(request.value, false)
      }
      case 'SendStreamingMessage': {
        const request = this.parse(params, parseSendMessageRequest)
        if ('error' in request) return request.error
        return this.sendMessage(request.value, true)
      }
      case 'GetTask': {
        const request = this.parse(params, parseGetTaskRequest)
        if ('error' in request) return request.error
        return this.getTask(request.value)
      }
      case 'CancelTask': {
        const request = this.parse(params, parseCancelTaskRequest)
        if ('error' in request) return request.error
        return this.cancelTask(request.value)
      }
      case 'SubscribeToTask': {
        const request = this.parse(params, parseSubscribeToTaskRequest)
        if ('error' in request) return request.error
        return this.subscribeToTask(request.value.id)
      }
      case 'CreateTaskPushNotificationConfig': {
        const request = this.parse(params, parseTaskPushNotificationConfig)
        if ('error' in request) return request.error
        return this.createPushConfig(request.value)
      }
      case 'GetTaskPushNotificationConfig': {
        const request = this.parse(params, parseGetTaskPushNotificationConfigRequest)
        if ('error' in request) return request.error
        return this.getPushConfig(request.value.taskId, request.value.id)
      }
      case 'ListTaskPushNotificationConfigs': {
        const request = this.parse(params, parseListTaskPushNotificationConfigsRequest)
        if ('error' in request) return request.error
        return this.listPushConfigs(request.value.taskId)
      }
      case 'DeleteTaskPushNotificationConfig': {
        const request = this.parse(params, parseDeleteTaskPushNotificationConfigRequest)
        if ('error' in request) return request.error
        return this.deletePushConfig(request.value.taskId, request.value.id)
      }
      case 'ListTasks':
      case 'GetExtendedAgentCard':
        return { kind: 'error', code: A2A_ERROR_UNSUPPORTED_OPERATION, message: 'operation is not implemented by this agent' }
      default:
        return { kind: 'error', code: JSON_RPC_METHOD_NOT_FOUND, message: 'Method not found' }
    }
  }

  private parse<T>(params: unknown, parser: (input: unknown) => T): { value: T } | { error: A2aHttpHandlerResult } {
    try {
      return { value: parser(params) }
    } catch (error) {
      return { error: { kind: 'error', code: JSON_RPC_INVALID_PARAMS, message: String(error) } }
    }
  }

  private agent(): Agent {
    const agent = this.resolveAgent()
    if (agent === undefined) {
      throw new Error('configured a2a target agent is not registered')
    }
    return agent
  }

  private sendMessage(request: A2aSendMessageRequest, streaming: boolean): Promise<A2aHttpHandlerResult> {
    const agent = this.agent()
    let thread: TaskThread
    if (request.message.taskId !== undefined) {
      const existing = this.threads.get(request.message.taskId)
      if (existing === undefined) {
        return Promise.resolve(taskNotFound(request.message.taskId))
      }
      if (isTerminal(existing.state)) {
        return Promise.resolve({
          kind: 'error',
          code: A2A_ERROR_UNSUPPORTED_OPERATION,
          message: 'messages cannot be sent to a task in a terminal state',
        })
      }
      if (this.budget.maxRoundsPerTask !== undefined && existing.rounds >= this.budget.maxRoundsPerTask) {
        return Promise.resolve({
          kind: 'error',
          code: A2A_ERROR_UNSUPPORTED_OPERATION,
          message: `task conversation budget exceeded (maxRoundsPerTask=${this.budget.maxRoundsPerTask})`,
        })
      }
      if (this.budget.maxTaskDurationMs !== undefined
        && Date.now() - existing.createdAt > this.budget.maxTaskDurationMs) {
        this.failThread(existing, 'task duration budget exceeded')
        return Promise.resolve(this.sendResult(existing))
      }
      thread = existing
    } else {
      thread = this.createThread(request.message.contextId)
    }

    const blocks = messageBlocks(request.message.parts)
    if (blocks.length === 0) {
      return Promise.resolve({ kind: 'error', code: JSON_RPC_INVALID_PARAMS, message: 'message has no sendable parts' })
    }
    thread.rounds += 1
    this.setState(thread, 'TASK_STATE_SUBMITTED')
    // Inbound A2A messages are context injection, not user queue rows: the
    // steering channel wakes the agent while the host classifies non-user
    // next-step rows as `context` placement, which the queue dock hides.
    agent.steer(createUserMessage({
      content: blocks,
      source: { kind: 'a2a', taskId: thread.id },
    }))

    if (streaming) {
      // Spec §3.2.2: return_immediately has no effect on streaming operations.
      return Promise.resolve(this.threadStream(thread))
    }
    const blocking = request.configuration?.returnImmediately !== true
    if (blocking) {
      return this.awaitSettlement(thread).then(() => this.sendResult(thread))
    }
    return Promise.resolve(this.sendResult(thread))
  }

  private getTask(request: A2aGetTaskRequest): A2aHttpHandlerResult {
    const thread = this.threads.get(request.id)
    if (thread === undefined) return taskNotFound(request.id)
    return { kind: 'result', result: this.taskView(thread, request.historyLength) }
  }

  private cancelTask(request: A2aCancelTaskRequest): A2aHttpHandlerResult {
    const thread = this.threads.get(request.id)
    if (thread === undefined) return taskNotFound(request.id)
    if (isTerminal(thread.state)) {
      return { kind: 'error', code: A2A_ERROR_TASK_NOT_CANCELABLE, message: 'task is not in a cancelable state' }
    }
    if (thread.turn === undefined) {
      // Queued but never turned: settle the thread directly; the queued
      // steer still runs later and its turn/start finds a terminal thread.
      this.setState(thread, 'TASK_STATE_CANCELED')
      return { kind: 'result', result: this.taskView(thread) }
    }
    // Main-session reuse: cancellation interrupts the agent's current turn and
    // preserves all queued work, so unrelated senders are not wiped out.
    this.agent().cancel({ kind: 'user' }, { keepInbox: true })
    return { kind: 'result', result: this.taskView(thread) }
  }

  private createPushConfig(config: A2aTaskPushNotificationConfig): A2aHttpHandlerResult {
    if (config.taskId === undefined) {
      return { kind: 'error', code: JSON_RPC_INVALID_PARAMS, message: 'taskPushNotificationConfig requires a taskId' }
    }
    const thread = this.threads.get(config.taskId)
    if (thread === undefined) return taskNotFound(config.taskId)
    const stored: A2aTaskPushNotificationConfig = {
      ...config,
      taskId: thread.id,
      id: config.id ?? randomUUID(),
    }
    thread.pushConfigs.set(stored.id as string, stored)
    // Spec §3.8: creation immediately reports the task's current state, so
    // configurations registered after settlement still deliver a final update.
    this.deliverPushUpdates(thread, thread.state)
    return { kind: 'result', result: stored }
  }

  private getPushConfig(taskId: string, id: string): A2aHttpHandlerResult {
    const thread = this.threads.get(taskId)
    if (thread === undefined) return taskNotFound(taskId)
    const config = thread.pushConfigs.get(id)
    if (config === undefined) return taskNotFound(id)
    return { kind: 'result', result: config }
  }

  private listPushConfigs(taskId: string): A2aHttpHandlerResult {
    const thread = this.threads.get(taskId)
    if (thread === undefined) return taskNotFound(taskId)
    const response = parseListTaskPushNotificationConfigsResponse({
      configs: [...thread.pushConfigs.values()],
      nextPageToken: '',
    })
    return { kind: 'result', result: response }
  }

  private deletePushConfig(taskId: string, id: string): A2aHttpHandlerResult {
    const thread = this.threads.get(taskId)
    if (thread === undefined) return taskNotFound(taskId)
    thread.pushConfigs.delete(id)
    return { kind: 'result', result: {} }
  }

  private subscribeToTask(id: string): A2aHttpHandlerResult {
    const thread = this.threads.get(id)
    if (thread === undefined) return taskNotFound(id)
    if (isTerminal(thread.state)) {
      return {
        kind: 'error',
        code: A2A_ERROR_UNSUPPORTED_OPERATION,
        message: 'cannot subscribe to a task in a terminal state',
      }
    }
    return this.threadStream(thread)
  }

  private createThread(contextId: string | undefined): TaskThread {
    const id = A2aTaskId(randomUUID())
    const thread: TaskThread = {
      id,
      contextId: contextId === undefined ? A2aContextId(randomUUID()) : A2aContextId(contextId),
      createdAt: Date.now(),
      rounds: 0,
      state: 'TASK_STATE_SUBMITTED',
      turnHistory: [],
      messages: [],
      artifacts: [],
      pushConfigs: new Map(),
      listeners: new Set(),
    }
    this.threads.set(id, thread)
    return thread
  }

  private setState(thread: TaskThread, state: A2aTaskState): void {
    thread.state = state
    // Notify on every transition; listeners filter for the states they await.
    for (const listener of [...thread.listeners]) {
      listener(state)
    }
    this.deliverPushUpdates(thread, state)
    if (isTerminal(state)) {
      thread.settledAt = Date.now()
      thread.listeners.clear()
    }
  }

  /** POST a status update to every push configuration of the thread (best-effort). */
  private deliverPushUpdates(thread: TaskThread, state: A2aTaskState): void {
    if (thread.pushConfigs.size === 0) return
    const payload = JSON.stringify({ statusUpdate: this.statusUpdate(thread, state) })
    for (const config of thread.pushConfigs.values()) {
      void this.postWebhook(config, payload)
    }
  }

  private async postWebhook(config: A2aTaskPushNotificationConfig, payload: string): Promise<void> {
    try {
      const authorization = config.authentication !== undefined
        ? `${config.authentication.scheme} ${config.authentication.credentials ?? ''}`.trimEnd()
        : config.token !== undefined ? `Bearer ${config.token}` : undefined
      await fetch(config.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...authorization !== undefined ? { authorization } : {},
        },
        body: payload,
        redirect: 'error',
        signal: AbortSignal.timeout(this.webhookTimeoutMs),
      })
    } catch (error) {
      this.ctx.logger.warn(`a2a webhook delivery to ${config.url} failed: ${String(error)}`)
    }
  }

  private failThread(thread: TaskThread, failure: string): void {
    thread.failure = failure
    this.setState(thread, 'TASK_STATE_FAILED')
  }

  private awaitSettlement(thread: TaskThread): Promise<void> {
    /* v8 ignore next 2 -- defensive: sendMessage settles the thread before awaiting */
    if (isTerminal(thread.state)) return Promise.resolve()
    return new Promise((resolve) => {
      const listener: ThreadListener = (state) => {
        if (isTerminal(state)) resolve()
      }
      thread.listeners.add(listener)
    })
  }

  private threadStream(thread: TaskThread): A2aHttpHandlerResult {
    return {
      kind: 'stream',
      stream: (async function* (this: A2aBridge) {
        yield { task: this.taskView(thread) }
        while (!isTerminal(thread.state)) {
          const update = await new Promise<A2aTaskStatusUpdateEvent | undefined>((resolve) => {
            const listener: ThreadListener = () => {
              if (thread.state !== 'TASK_STATE_SUBMITTED' && thread.turn !== undefined) {
                resolve(this.statusUpdate(thread))
              } else {
                resolve(undefined)
              }
            }
            thread.listeners.add(listener)
          })
          if (update !== undefined) yield { statusUpdate: update }
        }
      }).call(this),
    }
  }

  /** The `SendMessage` result shape: a `SendMessageResponse` wrapping the task. */
  private sendResult(thread: TaskThread): A2aHttpHandlerResult {
    return { kind: 'result', result: { task: this.taskView(thread) } }
  }

  /** The wire task snapshot; `historyLength` follows the spec's length semantics. */
  private taskView(thread: TaskThread, historyLength?: number): A2aTask {
    const view: A2aTask = {
      id: thread.id,
      contextId: thread.contextId,
      status: {
        state: thread.state,
        ...thread.settledAt !== undefined ? { timestamp: new Date(thread.settledAt).toISOString() } : {},
        ...thread.failure !== undefined ? { message: { messageId: A2aMessageId(randomUUID()), role: 'ROLE_AGENT', parts: [{ text: thread.failure }] } } : {},
      },
    }
    if (historyLength === 0) return view
    const history = historyLength === undefined ? thread.messages : thread.messages.slice(-historyLength)
    return {
      ...view,
      ...history.length > 0 ? { history } : {},
      ...thread.artifacts.length > 0 ? { artifacts: thread.artifacts } : {},
    }
  }

  private statusUpdate(thread: TaskThread, state: A2aTaskState = thread.state): A2aTaskStatusUpdateEvent {
    return {
      taskId: thread.id,
      contextId: thread.contextId,
      status: { state },
    }
  }

  private handleSessionEvent(event: SessionEvent): void {
    switch (event.type) {
      case 'turn/start': {
        // turn/start no longer carries its trigger; the a2a thread binds to
        // the turn when its admitted user/message arrives below.
        this.currentTurn = event.data.turn
        return
      }
      case 'turn/end': {
        const thread = [...this.threads.values()].find(candidate => candidate.turn === event.data.turn)
        if (thread === undefined) return
        this.settleThread(thread, event.data.reason.kind)
        return
      }
      case 'user/message': {
        const source = event.data.source
        if (source.kind !== 'a2a') return
        const thread = this.threads.get(source.taskId)
        if (thread === undefined) return
        if (thread.turn !== this.currentTurn) {
          thread.turn = this.currentTurn
          thread.turnHistory.push(this.currentTurn)
        }
        if (thread.state === 'TASK_STATE_SUBMITTED') {
          this.setState(thread, 'TASK_STATE_WORKING')
        }
        this.appendThreadMessage(thread, event.data, 'ROLE_USER')
        return
      }
      case 'assistant/message': {
        const thread = [...this.threads.values()].find(candidate => candidate.turn === event.data.turn)
        if (thread === undefined) return
        this.appendAssistantMessage(thread, event.data)
        return
      }
      default:
        return
    }
  }

  private settleThread(thread: TaskThread, reason: string): void {
    switch (reason) {
      case 'completed':
      case 'max-tokens':
        this.setState(thread, 'TASK_STATE_COMPLETED')
        return
      case 'error':
        this.failThread(thread, 'agent turn failed')
        return
      case 'aborted':
        this.setState(thread, 'TASK_STATE_CANCELED')
        return
      case 'disposed':
      case 'interrupted':
        this.failThread(thread, 'agent turn ended without completion')
        return
      default:
        // Merge-extensible reason kinds default to failed so a task never
        // claims success it cannot prove; add a case when a benign family lands.
        this.failThread(thread, 'agent turn ended with an unknown reason')
    }
  }

  private appendThreadMessage(thread: TaskThread, message: UserMessage, role: 'ROLE_USER' | 'ROLE_AGENT'): void {
    thread.messages.push({
      messageId: A2aMessageId(String(message.id)),
      role,
      parts: message.content.map(block => block.type === 'text' ? { text: block.text } : { data: block }),
    })
  }

  private appendAssistantMessage(
    thread: TaskThread,
    event: { message: { id: { toString(): string }; content: readonly ContentBlock[] } },
  ): void {
    const parts = event.message.content.map(block => block.type === 'text' ? { text: block.text } : { data: block })
    const messageId = A2aMessageId(String(event.message.id))
    thread.messages.push({ messageId, role: 'ROLE_AGENT', parts })
    thread.artifacts.push({ artifactId: String(event.message.id), name: 'reply', parts })
  }
}

/** Map wire parts to model-facing text blocks; raw and url parts are skipped in this milestone. */
function messageBlocks(parts: readonly A2aPart[]): ContentBlock[] {
  const blocks: ContentBlock[] = []
  for (const part of parts) {
    if (part.text !== undefined) {
      blocks.push({ type: 'text', text: part.text })
    } else if (part.data !== undefined) {
      blocks.push({ type: 'text', text: JSON.stringify(part.data) })
    }
  }
  return blocks
}

function taskNotFound(id: string): A2aHttpHandlerResult {
  return { kind: 'error', code: A2A_ERROR_TASK_NOT_FOUND, message: `task ${id} not found` }
}
