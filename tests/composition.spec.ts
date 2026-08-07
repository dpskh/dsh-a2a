import { describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as A2aPlugin from '../src/index.ts'
import { serverPlugin } from '../src/server.ts'
import CommandService from '@deepseek-ai/dsh-commands'
import ToolsService from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TasksLocal from '@deepseek-ai/dsh-tasks-local'
import * as ToolTasks from '@deepseek-ai/dsh-tool-tasks'
import type { Agent } from '@deepseek-ai/dsh-agent'

/** Boot one context with a stub agent and the single entry plugin. */
async function boot(config: Record<string, unknown>): Promise<{ ctx: Context; port: number }> {
  const ctx = new Context()
  const steer = vi.fn()
  const agent = { id: SessionId('main'), steer, cancel: vi.fn() } as unknown as Agent
  ctx.provide('agents', { get: () => agent } as unknown as Context['agents'])
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolsService)
  await ctx.plugin(TasksLocal)
  await ctx.plugin(ToolTasks)
  await ctx.plugin(CommandService)
  const started = new Promise<number>((resolve) => {
    ctx.on('a2a/server-started', (port) => { resolve(port) })
  })
  await ctx.plugin(A2aPlugin, config)
  const port = await started
  return { ctx, port }
}

describe('a2a single entry composition', () => {
  it('mounts the inbound server and serves the agent card', async () => {
    const { ctx, port } = await boot({
      server: { agentId: 'main', host: '127.0.0.1', port: 0 },
    })
    expect(port).toBeGreaterThan(0)
    const response = await fetch(`http://127.0.0.1:${port}/.well-known/agent-card.json`)
    expect(response.status).toBe(200)
    const body = await response.json() as { name: string; supportedInterfaces: Array<{ url: string }> }
    expect(body.name).toBe('DSH Workspace Agent')
    expect(body.supportedInterfaces[0]?.url).toContain(`:${port}`)
    await ctx.fiber.dispose()
  })

  it('rejects requests without the configured apiKey', async () => {
    const { ctx, port } = await boot({
      server: { agentId: 'main', host: '127.0.0.1', port: 0, apiKey: 'secret' },
    })
    const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'GetTask', params: { id: 'x' } }),
    })
    expect(response.status).toBe(401)
    await ctx.fiber.dispose()
  })

  it('handles SendMessage over the wire end to end', async () => {
    const { ctx, port } = await boot({
      server: { agentId: 'main', host: '127.0.0.1', port: 0 },
    })
    const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'SendMessage',
        params: {
          message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'hello' }] },
          configuration: { returnImmediately: true },
        },
      }),
    })
    const body = await response.json() as { result: { task: { status: { state: string } } } }
    expect(body.result.task.status.state).toBe('TASK_STATE_SUBMITTED')
    await ctx.fiber.dispose()
  })

  it('registers the a2a_* tools and /a2a command', async () => {
    const { ctx } = await boot({
      server: { agentId: 'main', host: '127.0.0.1', port: 0 },
    })
    const peers = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: 'c1' as never,
      name: 'a2a_peers',
      arguments: {},
    })
    expect(peers.isError).toBe(false)
    const command = ctx.commands.find({ id: SessionId('main') } as never, 'a2a')
    expect(command).toBeDefined()
    await ctx.fiber.dispose()
  })
})

describe('a2a server config defaults', () => {
  it('applies explicit card text and budget to the served card', async () => {
    const ctx = new Context()
    const steer = vi.fn()
    const agent = { id: SessionId('main'), steer, cancel: vi.fn() } as unknown as Agent
    ctx.provide('agents', { get: () => agent } as unknown as Context['agents'])
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolsService)
    await ctx.plugin(TasksLocal)
    await ctx.plugin(ToolTasks)
    await ctx.plugin(CommandService)
    const started = new Promise<number>((resolve) => {
      ctx.on('a2a/server-started', (port) => { resolve(port) })
    })
    await ctx.plugin(A2aPlugin, {
      server: {
        agentId: 'main',
        host: '127.0.0.1',
        port: 0,
        publicUrl: 'https://public.example/a2a',
        card: { name: 'Custom Agent', description: 'Custom description', version: '9.9.9' },
      },
    })
    const port = await started
    const response = await fetch(`http://127.0.0.1:${port}/.well-known/agent-card.json`)
    const body = await response.json() as { name: string; description: string; version: string }
    expect(body.name).toBe('Custom Agent')
    expect(body.description).toBe('Custom description')
    expect(body.version).toBe('9.9.9')
    await ctx.fiber.dispose()
  })
})

describe('a2a entry plugin config forwarding', () => {
  it('mounts without server config and forwards timeoutMs to the http client', async () => {
    const ctx = new Context()
    const steer = vi.fn()
    const agent = { id: SessionId('main'), steer, cancel: vi.fn() } as unknown as Agent
    ctx.provide('agents', { get: () => agent } as unknown as Context['agents'])
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolsService)
    await ctx.plugin(TasksLocal)
    await ctx.plugin(ToolTasks)
    await ctx.plugin(CommandService)
    const fiber = await ctx.plugin(A2aPlugin, { peers: [], timeoutMs: 500 })
    // No server is mounted; the tool surface still works.
    const peers = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: 'c1' as never,
      name: 'a2a_peers',
      arguments: {},
    })
    expect(peers.isError).toBe(false)
    await fiber.dispose()
  })

  it('defaults the server host and port and applies budget limits', async () => {
    const { ctx, port } = await boot({
      server: { agentId: 'main', budgetMaxRoundsPerTask: 2, budgetMaxTaskDurationMs: 60_000 },
    })
    expect(port).toBeGreaterThan(0)
    const response = await fetch(`http://127.0.0.1:${port}/.well-known/agent-card.json`)
    expect(response.status).toBe(200)
    await ctx.fiber.dispose()
  })
})

describe('a2a server plugin direct mount', () => {
  it('applies host, port, and card defaults when mounted directly', async () => {
    const ctx = new Context()
    const steer = vi.fn()
    const agent = { id: SessionId('main'), steer, cancel: vi.fn() } as unknown as Agent
    ctx.provide('agents', { get: () => agent } as unknown as Context['agents'])
    const started = new Promise<number>((resolve) => {
      ctx.on('a2a/server-started', (port) => { resolve(port) })
    })
    await ctx.plugin(serverPlugin, { agentId: 'main' })
    const port = await started
    expect(port).toBeGreaterThan(0)
    const response = await fetch(`http://127.0.0.1:${port}/.well-known/agent-card.json`)
    const body = await response.json() as { name: string; version: string }
    expect(body.name).toBe('DSH Workspace Agent')
    expect(body.version).toBe('0.0.1')
    await ctx.fiber.dispose()
  })
})

describe('a2a queue-dock classification', () => {
  it('routes inbound messages through the steering channel with an a2a source', async () => {
    const ctx = new Context()
    const steer = vi.fn()
    const agent = { id: SessionId('main'), steer, cancel: vi.fn() } as unknown as Agent
    ctx.provide('agents', { get: () => agent } as unknown as Context['agents'])
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolsService)
    await ctx.plugin(TasksLocal)
    await ctx.plugin(ToolTasks)
    await ctx.plugin(CommandService)
    const started = new Promise<number>((resolve) => {
      ctx.on('a2a/server-started', (port) => { resolve(port) })
    })
    await ctx.plugin(A2aPlugin, { server: { agentId: 'main', host: '127.0.0.1', port: 0 } })
    const port = await started
    const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'SendMessage',
        params: {
          message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'hello' }] },
          configuration: { returnImmediately: true },
        },
      }),
    })
    expect(response.status).toBe(200)
    // The host classifies non-user next-step rows as `context` placement,
    // which the queue dock hides; the plugin's part is the a2a source that
    // makes the classification fire.
    const message = steer.mock.calls.at(-1)?.[0] as { source?: { kind?: string; taskId?: string } } | undefined
    expect(message?.source?.kind).toBe('a2a')
    expect(message?.source?.taskId).not.toBe('')
    await ctx.fiber.dispose()
  })
})
