/**
 * The model-facing A2A tool family: `a2a_peers`, `a2a_send`, `a2a_wait`, and
 * `a2a_cancel` over `ctx.a2aClients`. Peers are configured at load and
 * registered into `ctx.a2aPeers`; remote replies reach the model through tool
 * results, so every A2A exchange is reconstructable from the session log.
 * @module @dpskh/a2a/tool
 */

import type { Context } from 'cordis'
import { randomUUID } from 'node:crypto'
import { A2aMessageId, A2aPeerId } from './brand.ts'
import { parseSendMessageResponse, serializeJsonRpcRequest } from './codec.ts'
import type { A2aJsonRpcMessage, A2aPeer, A2aTask } from './types.ts'
import type {} from '@deepseek-ai/dsh-tasks'
import type { TaskOutcome } from '@deepseek-ai/dsh-tasks'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { applyCommands } from './commands.ts'

declare module '@deepseek-ai/dsh-tasks' {
  interface TaskKindMap {
    a2a: 'a2a'
  }
}

/** One configured remote agent peer. */
export interface PeerConfig {
  /** Human-readable peer name; also the registry id. */
  name: string
  /** Agent-card endpoint of the remote agent. */
  cardUrl: string
  /** Credential reference resolved for authenticated requests. */
  credentialRef?: string
}

/** Tool-family config (mounted through the single entry plugin). */
export interface ToolConfig {
  /** Remote agents the model may talk to. */
  peers?: PeerConfig[]
  /** Poll interval for `a2a_wait` and background tasks, in milliseconds. */
  pollIntervalMs?: number
  /** Default `a2a_wait` timeout, in milliseconds. */
  waitTimeoutMs?: number
  /** Bind host used by `/a2a start` when auto-mounting the local server. */
  serverHost?: string
  /** Bind port for `/a2a start` auto-mount; `0` asks the OS for an ephemeral port. */
  serverPort?: number
  /** Bearer apiKey for an auto-mounted local server. */
  serverApiKey?: string
}

/** The shape after defaults are applied at mount time. */
export interface ResolvedToolConfig {
  peers: PeerConfig[]
  pollIntervalMs: number
  waitTimeoutMs: number
  serverHost?: string
  serverPort?: number
  serverApiKey?: string
}

/** Resolve the tool config with explicit defaults (never inline in run paths).
 * @param config - raw tool-family config.
 * @returns the resolved config with every default applied.
 */
export function resolveToolConfig(config: ToolConfig): ResolvedToolConfig {
  return {
    peers: config.peers ?? [],
    pollIntervalMs: config.pollIntervalMs ?? 1000,
    waitTimeoutMs: config.waitTimeoutMs ?? 120_000,
    ...config.serverHost !== undefined ? { serverHost: config.serverHost } : {},
    ...config.serverPort !== undefined ? { serverPort: config.serverPort } : {},
    ...config.serverApiKey !== undefined ? { serverApiKey: config.serverApiKey } : {},
  }
}

/** Correlation ids for outbound JSON-RPC requests. */
let nextRequestId = 1

/** A terminal remote task snapshot rendered for the model. */
interface TaskView {
  readonly taskId: string
  readonly state: string
  readonly contextId?: string
  readonly history?: string
  readonly note?: string
}

/** The last assistant text of a task, if any. */
function lastAssistantText(task: A2aTask): string | undefined {
  for (const message of [...(task.history ?? [])].reverse()) {
    if (message.role !== 'ROLE_AGENT') {
      continue
    }
    const text = message.parts.map(part => part.text ?? '').join('')
    if (text.length > 0) {
      return text
    }
  }
  return undefined
}

/** The latest reply text: thread history first, then artifacts (results per spec §3.7). */
function lastReplyText(task: A2aTask): string | undefined {
  const historyText = lastAssistantText(task)
  if (historyText !== undefined) return historyText
  for (const artifact of [...(task.artifacts ?? [])].reverse()) {
    const text = artifact.parts.map(part => part.text ?? '').join('')
    if (text.length > 0) {
      return text
    }
  }
  return undefined
}

/** Render a task snapshot for the model. */
function taskView(task: A2aTask, note?: string): TaskView {
  const view: TaskView = {
    taskId: task.id,
    state: task.status.state,
    ...task.contextId !== undefined ? { contextId: task.contextId } : {},
    ...note !== undefined ? { note } : {},
  }
  const reply = lastReplyText(task)
  return {
    ...view,
    ...reply !== undefined ? { history: reply } : {},
  }
}

/** Resolve a peer by name from the registry. */
function requirePeer(peers: readonly A2aPeer[], peerName: string): A2aPeer {
  const peer = peers.find(candidate => candidate.id === A2aPeerId(peerName))
  if (peer === undefined) {
    throw new Error(`unknown a2a peer "${peerName}"`)
  }
  return peer
}

/** Ask the remote agent for the current task snapshot. */
async function getTask(
  clients: Context['a2aClients'],
  peer: A2aPeer,
  taskId: string,
  signal?: AbortSignal,
): Promise<A2aTask> {
  const envelope = serializeJsonRpcRequest(nextRequestId++, 'GetTask', { id: taskId })
  const response = await clients.request(peer, envelope, signal)
  if ('error' in response) {
    throw new Error(`a2a GetTask failed: ${response.error.message}`)
  }
  /* v8 ignore next 3 -- defensive: the HTTP transport only returns envelopes */
  if (!('result' in response)) {
    throw new Error('a2a GetTask returned an unexpected envelope')
  }
  return response.result as A2aTask
}

/**
 * Register the four A2A tools plus the `/a2a` command surface. Cleanup is
 * owned by the inner `ctx.effect`, so this function contributes nothing to
 * dispose and returns no disposer.
 * @param ctx - Cordis context carrying the a2a seams and tool registry.
 * @param config - tool-family config with defaulted fields.
 */
export function mountTools(ctx: Context, config: ToolConfig): void {
  const resolved = resolveToolConfig(config)
  const disposers: Array<() => void> = []
  for (const peerConfig of resolved.peers) {
    const peer: A2aPeer = {
      id: A2aPeerId(peerConfig.name),
      name: peerConfig.name,
      cardUrl: peerConfig.cardUrl,
      ...peerConfig.credentialRef !== undefined
        ? { credentialRef: credentialRef(peerConfig.credentialRef) }
        : {},
    }
    disposers.push(ctx.a2aPeers.registerPeer(peer))
  }
  // The command surface registers `/a2a` and cleans up its dynamic peers; it
  // is optional (a workspace without `commands` still gets the tools).
  const commands = ctx.get('commands')
  if (commands !== undefined) {
    disposers.push(applyCommands(ctx, {
      ...resolved.serverHost !== undefined ? { host: resolved.serverHost } : {},
      ...resolved.serverPort !== undefined ? { port: resolved.serverPort } : {},
      ...resolved.serverApiKey !== undefined ? { apiKey: resolved.serverApiKey } : {},
    }))
  }
  ctx.effect(() => {
    disposers.push(ctx.tools.register(defineTool({
      name: 'a2a_peers',
      description: 'List the configured remote A2A agent peers the workspace can talk to.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            peers: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  name: { type: 'string', required: true },
                  cardUrl: { type: 'string', required: true },
                },
              },
            },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: (value as { peers: Array<{ name: string; cardUrl: string }> }).peers
            .map(peer => `${peer.name} — ${peer.cardUrl}`)
            .join('\n') || 'no peers configured',
        }],
      },
      execute: (_args, exec) => Promise.resolve({
        // The registry is shared across in-process agents and a bidirectional
        // join registers the caller itself, so hide the caller's own entry:
        // an agent must never address itself as a peer (self-tasks deadlock
        // the followup wait chain).
        peers: ctx.a2aPeers.list()
          .filter(peer => peer.id !== A2aPeerId(String(exec.agent?.id)))
          .map(peer => ({ name: peer.name, cardUrl: peer.cardUrl })),
      }),
    })))
    disposers.push(ctx.tools.register(defineTool({
      name: 'a2a_send',
      description: 'Send a message to a remote A2A agent, starting a task or continuing a submitted task. '
        + 'The reply is delivered passively: a background watcher injects the peer\'s answer into this session as '
        + 'context (an "a2a" sourced message), so there is NO need to call `a2a_wait` — the reply arrives on its own '
        + 'and the next turn sees it. Set `run_in_background: true` to return a background task id instead '
        + '(collect with `task_output`). `a2a_wait` remains only for explicitly checking a task state.',
      parameters: {
        peer: {
          type: 'string',
          required: true,
          description: 'The configured peer name, from `a2a_peers`.',
        },
        message: {
          type: 'string',
          required: true,
          description: 'The message to send to the remote agent.',
        },
        task_id: {
          type: 'string',
          description: 'Continue a submitted (not terminal) task with this id.',
        },
        context_id: {
          type: 'string',
          description: 'Continue a conversation context; the server creates a new task within it.',
        },
        run_in_background: {
          type: 'boolean',
          description: 'Return a background task id instead of the task snapshot; collect with task_output.',
        },
      },
      /* jscpd:ignore-start -- background-task schema mirrors dsh-tool-subagent by contract */
      output: {
        schema: {
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true, const: 'background' },
                taskId: { type: 'string', required: true },
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true, const: 'task' },
                taskId: { type: 'string', required: true },
                state: { type: 'string', required: true },
                contextId: { type: 'string' },
                history: { type: 'string' },
              },
            },
          ],
        },
        /* jscpd:ignore-end */
        render: (_args, value) => {
          const view = value as { kind: string; taskId: string; state?: string; history?: string; note?: string }
          if (view.kind === 'background') {
            return [{ type: 'text', text: `background a2a task ${view.taskId} started` }]
          }
          // The task id is the continuation handle a2a_wait/a2a_cancel need,
          // so it leads the model-visible line even when the value is clipped.
          const lines: string[] = []
          lines.push(`taskId: ${view.taskId}`)
          lines.push(`state: ${view.state}`)
          if (view.history !== undefined) {
            lines.push(view.history)
          }
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      execute: async (args, exec) => {
        const input = args
        const peer = requirePeer(ctx.a2aPeers.list(), input.peer)
        const envelope = serializeJsonRpcRequest(nextRequestId++, 'SendMessage', {
          message: {
            messageId: A2aMessageId(randomUUID()),
            role: 'ROLE_USER',
            parts: [{ text: input.message }],
            ...input.task_id !== undefined ? { taskId: input.task_id } : {},
            ...input.context_id !== undefined ? { contextId: input.context_id } : {},
          },
          configuration: { returnImmediately: true },
        })
        const response = await ctx.a2aClients.request(peer, envelope, exec.signal)
        const task = unwrapSend(response)
        if (input.run_in_background === true) {
          return startBackgroundTask(ctx, exec.agent, exec.signal, peer, task.id, input.message, resolved.pollIntervalMs)
        }
        // Passive reply delivery: watch the task in the background and inject
        // the peer's answer into this session when it settles, so the model
        // never needs to actively a2a_wait (and never blocks its own turn on
        // the peer's reply turn).
        startReplyWatcher(ctx, exec.agent, peer, task.id, resolved.pollIntervalMs, resolved.waitTimeoutMs)
        const view = taskView(task)
        return {
          kind: 'task' as const,
          taskId: view.taskId,
          state: view.state,
          ...view.contextId !== undefined ? { contextId: view.contextId } : {},
          ...view.history !== undefined ? { history: view.history } : {},
        }
      },
    })))
    disposers.push(ctx.tools.register(defineTool({
      name: 'a2a_wait',
      description: 'Wait for a remote A2A task to reach a terminal state, polling the remote agent. '
        + 'Returns the final state and the latest assistant reply. '
        + 'Set `timeout_ms` to bound the wait; a timeout returns the current state with a note. '
        + 'The wait occupies this turn, so inbound A2A messages are processed only after it returns; '
        + 'keep timeout_ms modest (30s or less) so the peer can answer and this agent stays responsive.',
      parameters: {
        peer: {
          type: 'string',
          required: true,
          description: 'The configured peer name, from `a2a_peers`.',
        },
        task_id: {
          type: 'string',
          required: true,
          description: 'The task id returned by `a2a_send`.',
        },
        timeout_ms: {
          type: 'number',
          description: 'Maximum wait in milliseconds; defaults to the configured wait timeout.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            taskId: { type: 'string', required: true },
            state: { type: 'string', required: true },
            contextId: { type: 'string' },
            history: { type: 'string' },
            note: { type: 'string' },
          },
        },
        render: (_args, value) => {
          const view = value as TaskView
          return [{
            type: 'text',
            text: [
              `state: ${view.state}`,
              ...view.note !== undefined ? [view.note] : [],
              ...view.history !== undefined ? [view.history] : [],
            ].join('\n'),
          }]
        },
      },
      execute: async (args, exec) => {
        const input = args
        const peer = requirePeer(ctx.a2aPeers.list(), input.peer)
        const timeoutMs = input.timeout_ms ?? resolved.waitTimeoutMs
        const deadline = Date.now() + timeoutMs
        for (;;) {
          const task = await getTask(ctx.a2aClients, peer, input.task_id, exec.signal)
          if (isTerminalState(task.status.state)) return taskView(task)
          if (Date.now() >= deadline) {
            return taskView(task, `timed out after ${timeoutMs}ms`)
          }
          await delay(resolved.pollIntervalMs, exec.signal)
        }
      },
    })))
    disposers.push(ctx.tools.register(defineTool({
      name: 'a2a_cancel',
      description: 'Cancel a remote A2A task. The remote agent interrupts the turn processing the task; '
        + 'with main-session reuse this may interrupt other queued work on that agent.',
      parameters: {
        peer: {
          type: 'string',
          required: true,
          description: 'The configured peer name, from `a2a_peers`.',
        },
        task_id: {
          type: 'string',
          required: true,
          description: 'The task id returned by `a2a_send`.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            taskId: { type: 'string', required: true },
            state: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: `a2a task ${(value as TaskView).taskId}: ${(value as TaskView).state}`,
        }],
      },
      execute: async (args, exec) => {
        const input = args
        const peer = requirePeer(ctx.a2aPeers.list(), input.peer)
        const envelope = serializeJsonRpcRequest(nextRequestId++, 'CancelTask', { id: input.task_id })
        const response = await ctx.a2aClients.request(peer, envelope, exec.signal)
        if ('error' in response) {
          throw new Error(`a2a cancel failed: ${response.error.message}`)
        }
        /* v8 ignore next 3 -- defensive: the HTTP transport only returns envelopes */
        if (!('result' in response)) {
          throw new Error('a2a cancel returned an unexpected envelope')
        }
        return { taskId: input.task_id, state: (response.result as { status?: { state?: string } }).status?.state ?? 'unknown' }
      },
    })))
    return () => {
      for (const dispose of disposers.splice(0)) dispose()
    }
  }, 'tool-a2a.tools()')
}

/** Start a background task polling the remote task to completion. */
function startBackgroundTask(
  ctx: Context,
  owner: { readonly id: string } | undefined,
  callerSignal: AbortSignal,
  peer: A2aPeer,
  taskId: string,
  message: string,
  pollIntervalMs: number,
): { kind: 'background'; taskId: string } {
  const controller = new AbortController()
  callerSignal.addEventListener('abort', () => { controller.abort() }, { once: true })
  const registryTaskId = ctx.root.tasks.start({
    kind: 'a2a',
    label: `a2a: ${peer.name} — ${message.slice(0, 80)}`,
    owner: owner as never,
    run: () => {
      let latest = 'working'
      const poll = async (): Promise<void> => {
        for (;;) {
          const task = await getTask(ctx.a2aClients, peer, taskId, controller.signal)
          latest = task.status.state
          if (isTerminalState(latest)) break
          await delay(pollIntervalMs, controller.signal)
        }
      }
      const done = poll().then<TaskOutcome>(() => ({
        status: latest === 'TASK_STATE_COMPLETED' ? 'completed' : 'failed',
      })).catch<TaskOutcome>(() => ({ status: 'failed' }))
      return {
        cancel: () => { controller.abort() },
        done,
        readOutput: () => latest,
      }
    },
  })
  return { kind: 'background' as const, taskId: registryTaskId }
}

/**
 * Passively deliver one outbound task's reply: poll the remote task in the
 * background (never occupying the calling turn) and, when it settles with an
 * answer, append that answer to the owning agent's session as an a2a-sourced
 * user message — the same injection shape inbound messages use, so the reply
 * reaches the model context and the transcript without any active wait.
 * @param ctx - Cordis context carrying the task registry and a2a seams.
 * @param owner - the owning agent whose session receives the injected reply.
 * @param peer - the peer the task was sent to.
 * @param taskId - the outbound task id.
 * @param pollIntervalMs - background poll cadence.
 * @param waitTimeoutMs - give up after this much wall time.
 */
function startReplyWatcher(
  ctx: Context,
  owner: { readonly id: string; readonly session?: { append(type: unknown, data: unknown, opts?: unknown): unknown } } | undefined,
  peer: A2aPeer,
  taskId: string,
  pollIntervalMs: number,
  waitTimeoutMs: number,
): void {
  const controller = new AbortController()
  // The root task registry: a tool executing under an owning agent runs on a
  // scoped context whose tasks surface is empty, so register on the root.
  ctx.root.tasks.start({
    kind: 'a2a',
    label: `a2a reply: ${peer.name} — ${taskId.slice(0, 8)}`,
    owner: owner as never,
    run: () => {
      const poll = async (): Promise<void> => {
        const deadline = Date.now() + waitTimeoutMs
        for (;;) {
          const task = await getTask(ctx.a2aClients, peer, taskId, controller.signal)
          if (isTerminalState(task.status.state)) {
            const reply = lastReplyText(task)
            if (reply !== undefined && owner?.session !== undefined) {
              owner.session.append('user/message', {
                id: randomUUID(),
                role: 'user',
                content: [{ type: 'text', text: reply }],
                source: { kind: 'a2a', taskId },
              }, { surfaceOp: 'append' })
            }
            return
          }
          if (Date.now() >= deadline) return
          await delay(pollIntervalMs, controller.signal)
        }
      }
      const done = poll().then<TaskOutcome>(() => ({ status: 'completed' }))
        .catch<TaskOutcome>(() => ({ status: 'failed' }))
      return {
        /* v8 ignore next 1 -- defensive: TasksLocal invokes cancel via bind(), which v8 does not map back to this arrow */
        cancel: () => { controller.abort() },
        done,
      }
    },
  })
}

/** Unwrap a SendMessage response or throw a model-facing failure. */
function unwrapSend(response: A2aJsonRpcMessage): A2aTask {
  if ('error' in response) {
    throw new Error(`a2a send failed: ${response.error.message}`)
  }
  /* v8 ignore next 3 -- defensive: the HTTP transport only returns envelopes */
  if (!('result' in response)) {
    throw new Error('a2a send returned an unexpected envelope')
  }
  const parsed = parseSendMessageResponse(response.result)
  if ('message' in parsed) {
    throw new Error('remote agent answered with a message instead of a task')
  }
  return parsed.task
}

/** Whether a wire task state is terminal. */
function isTerminalState(state: string): boolean {
  return state === 'TASK_STATE_COMPLETED'
    || state === 'TASK_STATE_FAILED'
    || state === 'TASK_STATE_CANCELED'
    || state === 'TASK_STATE_REJECTED'
}

/** Delay honoring the caller signal. */
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    /* v8 ignore next 4 -- defensive: cancellation lands mid-poll; the abort path is covered via controller.abort() */
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })
}

/**
 * The A2A tool-family plugin: registers the four `a2a_*` tools and the `/a2a`
 * command surface. Declares every service it consumes so cordis activates it
 * only once the seams, tool registry, and command registry are available.
 */
export const toolPlugin = {
  /** Cordis plugin name used by loader diagnostics. */
  name: 'tool-a2a',
  /** The services the tools drive. */
  inject: ['a2aPeers', 'a2aClients', 'tasks', 'tools'],
  /**
   * Register the tools and command surface.
   * @param ctx - Cordis context carrying the a2a seams and tool registry.
   * @param config - tool-family config with defaulted fields.
   */
  apply(ctx: Context, config: ToolConfig): void {
    mountTools(ctx, config)
  },
}
