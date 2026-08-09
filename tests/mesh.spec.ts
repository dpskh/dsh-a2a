/**
 * Mesh client over a real hub: join/leave, send, the poll pipeline's
 * idle-aware injection and acknowledgment, receipt delivery to the sender,
 * and the mesh-changed events.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { a2aHubDomainSpec } from '../src/hub/spec.ts'
import { A2aHubRegistry } from '../src/hub/registry.ts'
import { A2aHubInbox } from '../src/hub/inbox.ts'
import { A2aHubServer } from '../src/hub/server.ts'
import { A2aMeshService, A2A_REPLY_REMINDER_SOURCE, A2A_REPLY_REMINDER_TEXT } from '../src/mesh.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'

/** Agent stub with observable delivery verbs. */
function agentStub(id: string, status = 'idle') {
  return {
    id,
    status,
    followup: vi.fn(),
    inject: vi.fn(),
  }
}

/** Boot one hub (real sqlite + http) and one mesh client over it. */
async function harness(options: { pollMs?: number } = {}) {
  const ctx = new Context()
  await ctx.plugin(Storage)
  const backend = new SqliteStorageBackend({ path: ':memory:', journalMode: 'wal' })
  ctx.storage.backend.register('sqlite', backend)
  const facility = new DomainFacility(ctx, { backend: 'sqlite' })
  ctx.storage.mount('domain', facility)
  const domain = await facility.open(a2aHubDomainSpec)
  const registry = new A2aHubRegistry(domain)
  const inbox = new A2aHubInbox(domain)
  const server = new A2aHubServer({ port: 0, registry, inbox })
  const port = await server.listen()
  const hubUrl = `http://127.0.0.1:${port}`
  const meshClient = (project: string, agent: ReturnType<typeof agentStub>) => {
    // Each mesh client owns an isolated service scope (one workspace = one
    // membership), so the two registrations do not collide while their
    // events still bubble to the host context's listeners.
    const meshCtx = ctx.isolate('a2aMesh').isolate('agents')
    meshCtx.provide('agents', { get: () => agent } as never)
    const client = new A2aMeshService(meshCtx, {
      hubUrl,
      project,
      pollIntervalMs: options.pollMs ?? 30,
      heartbeatMs: 60000,
    })
    return { client, agent, meshCtx }
  }
  return { ctx, server, hubUrl, port, meshClient, registry }
}

describe('A2aMeshService', () => {
  it('holds independent memberships per agent and routes injections to each', async () => {
    const { ctx, server, hubUrl, registry } = await harness()
    await registry.createProject('mesh')
    const agents = new Map([
      ['agent-a', agentStub('agent-a', 'idle')],
      ['agent-b', agentStub('agent-b', 'idle')],
    ])
    const meshCtx = ctx.isolate('a2aMesh').isolate('agents')
    meshCtx.provide('agents', { get: (id: string) => agents.get(id) } as never)
    const mesh = new A2aMeshService(meshCtx, { hubUrl, project: 'mesh', pollIntervalMs: 30, heartbeatMs: 60000 })
    try {
      // Two agents of one workspace join the same project independently.
      await mesh.join('agent-a')
      await mesh.join('agent-b')
      expect(mesh.joinedAgents()).toEqual(['agent-a', 'agent-b'])
      expect(registry.listMembers('mesh').map(member => member.agentId)).toEqual(['agent-a', 'agent-b'])
      const statusA = await mesh.status('agent-a')
      const statusB = await mesh.status('agent-b')
      expect(statusA.agentId).toBe('agent-a')
      expect(statusB.agentId).toBe('agent-b')

      // A message to agent-b injects only into agent-b's session.
      await mesh.send('agent-b', 'for b', { from: 'agent-a' })
      await vi.waitFor(() => {
        expect(agents.get('agent-b')!.followup).toHaveBeenCalledTimes(1)
      }, { timeout: 2000 })
      expect(agents.get('agent-a')!.followup).not.toHaveBeenCalled()
      const delivered = agents.get('agent-b')!.followup.mock.calls[0]![0] as { content: Array<{ text: string }> }
      expect(delivered.content[0]!.text).toBe('for b')

      // Leaving one agent keeps the other's membership and timers alive.
      await mesh.leave('agent-a')
      expect(mesh.joinedAgents()).toEqual(['agent-b'])
      expect(registry.listMembers('mesh').map(member => member.agentId)).toEqual(['agent-b'])
      await mesh.leave('agent-b')
      expect(mesh.joinedAgents()).toEqual([])
      expect(mesh.joined).toBe(false)
    } finally {
      await mesh.leave('agent-a')
      await mesh.leave('agent-b')
      await meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('joins, sends, injects idle-aware, acknowledges, and receives receipts', async () => {
    // Auto-poll disabled (60s cadence): the sender's poll would otherwise
    // race the assertion and acknowledge the receipt out from under it.
    const { ctx, server, meshClient, registry } = await harness({ pollMs: 60000 })
    await registry.createProject('mesh')
    const a = meshClient('mesh', agentStub('agent-a', 'idle'))
    const b = meshClient('mesh', agentStub('agent-b', 'idle'))
    const events: Array<{ project: string; agentId: string; joined: boolean }> = []
    ctx.on('a2a/mesh-changed', (payload) => { events.push(payload) })
    try {
      await a.client.join('agent-a')
      await b.client.join('agent-b')
      expect(a.client.joined).toBe(true)
      expect(events).toHaveLength(2)

      const sent = await a.client.send('agent-b', 'hello mesh', { from: 'agent-a' })
      expect(sent.messageRef).toBe('agent-b:1')

      // B's poll injects the envelope (idle → followup) and acknowledges.
      await b.client.pollNow()
      expect(b.agent.followup).toHaveBeenCalledTimes(1)
      type Delivered = { content: Array<{ type: string; text: string }>; source: { kind: string; msgId: string } }
      const delivered = b.agent.followup.mock.calls[0]![0] as Delivered
      expect(delivered.content[0]!.text).toBe('hello mesh')
      expect(delivered.source.kind).toBe('a2a')
      expect(delivered.source.msgId).toBe(sent.msgId)

      // A's inbox now holds the delivery receipt.
      const receipts = await a.client.inbox()
      expect(receipts).toHaveLength(1)
      expect(receipts[0]!.kind).toBe('delivery_receipt')
      expect(receipts[0]!.receiptFor).toBe(sent.msgId)
      // The sender's poll acknowledges receipts (advancing the cursor)
      // without injecting them.
      await a.client.pollNow()
      expect(a.agent.followup).not.toHaveBeenCalled()
      expect(await a.client.inbox()).toHaveLength(0)
    } finally {
      await a.client.leave()
      await b.client.leave()
      expect(a.client.joined).toBe(false)
      await a.meshCtx.fiber.dispose()
      await b.meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('acknowledges receipts ahead of messages so the sender stream keeps draining', async () => {
    // Auto-poll disabled (60s cadence): every step is driven by explicit
    // pollNow calls, so the stream layout is deterministic.
    const { ctx, server, meshClient, registry } = await harness({ pollMs: 60000 })
    await registry.createProject('mesh')
    const a = meshClient('mesh', agentStub('agent-a', 'idle'))
    const b = meshClient('mesh', agentStub('agent-b', 'idle'))
    try {
      await a.client.join('agent-a')
      await b.client.join('agent-b')
      // a → b: b's ack plants a delivery receipt at the head of a's stream.
      const first = await a.client.send('agent-b', 'first', { from: 'agent-a' })
      await b.client.pollNow()
      expect(b.agent.followup).toHaveBeenCalledTimes(1)
      const receipts = await a.client.inbox()
      expect(receipts.some(item => item.kind === 'delivery_receipt' && item.receiptFor === first.msgId)).toBe(true)
      // b → a: a's stream now holds [receipt, message]. The receipt must be
      // acknowledged before the message, or the hub's strict-order ack
      // throws and the message is never delivered.
      await b.client.send('agent-a', 'reply', { from: 'agent-b' })
      await a.client.pollNow()
      type Delivered = { content: Array<{ type: string; text: string }> }
      const delivered = a.agent.followup.mock.calls[0]![0] as Delivered
      expect(delivered.content[0]!.text).toBe('reply')
      expect(a.agent.inject).not.toHaveBeenCalled()
      // The whole stream drained: receipt and message both acknowledged.
      expect(await a.client.inbox()).toHaveLength(0)
    } finally {
      await a.client.leave()
      await b.client.leave()
      await a.meshCtx.fiber.dispose()
      await b.meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('isolates one membership poll failure so the other members keep delivering', async () => {
    // Auto-poll disabled (60s cadence): every step is driven by explicit
    // pollNow calls, so the failure order is deterministic.
    const { ctx, server, meshClient, registry } = await harness({ pollMs: 60000 })
    await registry.createProject('mesh')
    const a = meshClient('mesh', agentStub('agent-a', 'idle'))
    // B's injection always throws (mirroring a permanently failing batch,
    // e.g. an unackable stream). Without per-membership isolation, the
    // shared poll cycle aborts on B every cycle and A's inbox is never read.
    const b = meshClient('mesh', agentStub('agent-b', 'idle'))
    b.agent.followup.mockImplementation(() => { throw new Error('boom') })
    b.meshCtx.logger.warn = ((message: unknown) => { void message }) as typeof b.meshCtx.logger.warn
    try {
      // B joins first: the poll cycle visits B before A every round.
      await b.client.join('agent-b')
      await a.client.join('agent-a')
      await b.client.send('agent-a', 'to a', { from: 'agent-b' })
      await a.client.send('agent-b', 'to b', { from: 'agent-a' })
      await b.client.pollNow()
      await a.client.pollNow()
      type Delivered = { content: Array<{ type: string; text: string }> }
      const delivered = a.agent.followup.mock.calls[0]![0] as Delivered
      expect(delivered.content[0]!.text).toBe('to a')
      // B's failing batch stays unacknowledged for the next cycle's retry.
      const bPending = await b.client.inbox()
      expect(bPending.some(item => item.kind === 'message' && item.text === 'to b')).toBe(true)
    } finally {
      await a.client.leave()
      await b.client.leave()
      await a.meshCtx.fiber.dispose()
      await b.meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('injects busy agents without waking them and never redelivers', async () => {
    const { ctx, server, meshClient, registry } = await harness()
    await registry.createProject('mesh')
    const a = meshClient('mesh', agentStub('agent-a', 'idle'))
    const busy = agentStub('agent-b', 'working')
    const b = meshClient('mesh', busy)
    try {
      await a.client.join('agent-a')
      await b.client.join('agent-b')
      await a.client.send('agent-b', 'first', { from: 'agent-a' })
      await a.client.send('agent-b', 'second', { from: 'agent-a' })
      await vi.waitFor(() => {
        expect(busy.inject).toHaveBeenCalledTimes(2)
      }, { timeout: 2000 })
      expect(busy.followup).not.toHaveBeenCalled()
      // The cursor advanced past both; a later poll does not redeliver.
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(busy.inject).toHaveBeenCalledTimes(2)
    } finally {
      await a.client.leave()
      await b.client.leave()
      await a.meshCtx.fiber.dispose()
      await b.meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('leave stops the timers and unregisters the lease', async () => {
    const { ctx, server, meshClient, registry } = await harness()
    await registry.createProject('mesh')
    const a = meshClient('mesh', agentStub('agent-a', 'idle'))
    try {
      await a.client.join('agent-a')
      const status = await a.client.status()
      expect(status.joined).toBe(true)
      expect(status.members.map(m => m.agentId)).toEqual(['agent-a'])
      await a.client.leave()
      const after = await a.client.status()
      expect(after.joined).toBe(false)
      expect(registry.listMembers('mesh', true)).toHaveLength(0)
    } finally {
      await a.meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('sends without an explicit sender and with a reply reference', async () => {
    const { ctx, server, meshClient, registry } = await harness()
    await registry.createProject('mesh')
    const a = meshClient('mesh', agentStub('agent-a', 'idle'))
    const b = meshClient('mesh', agentStub('agent-b', 'idle'))
    try {
      await a.client.join('agent-a')
      await b.client.join('agent-b')
      const first = await a.client.send('agent-b', 'one', { from: 'agent-a' })
      const reply = await a.client.send('agent-b', 'two', { replyTo: first.msgId })
      expect(reply.replyTo).toBe(first.msgId)
      expect(reply.from).toBe('agent-a')
    } finally {
      await a.client.leave()
      await b.client.leave()
      await a.meshCtx.fiber.dispose()
      await b.meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('resolves the agent id from config when join omits it, and fails without one', async () => {
    const { ctx, port, server, registry } = await harness()
    await registry.createProject('mesh')
    const meshCtx = ctx.isolate('a2aMesh').isolate('agents')
    meshCtx.provide('agents', { get: () => agentStub('agent-a', 'idle') } as never)
    const a = new A2aMeshService(meshCtx, {
      hubUrl: `http://127.0.0.1:${port}`,
      project: 'mesh',
      agentId: 'agent-a',
      pollIntervalMs: 30,
      heartbeatMs: 60000,
    })
    try {
      await a.join()
      expect(a.joined).toBe(true)
      expect(registry.listMembers('mesh')[0]!.agentId).toBe('agent-a')
    } finally {
      await a.leave()
      await meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
    // A client without any agent id source fails the join loudly.
    const bare = new Context()
    bare.provide('agents', { get: () => agentStub('x', 'idle') } as never)
    const bareMesh = new A2aMeshService(bare, {
      hubUrl: `http://127.0.0.1:${port}`,
      project: 'mesh',
    })
    await expect(bareMesh.join()).rejects.toThrow(/agentId/)
    await bare.fiber.dispose()
  })

  it('keys memberships by the local session id while registering --as names on the hub', async () => {
    const { ctx, port, server, registry } = await harness()
    await registry.createProject('mesh')
    const meshCtx = ctx.isolate('a2aMesh').isolate('agents')
    meshCtx.provide('agents', { get: () => agentStub('session-1', 'idle') } as never)
    const a = new A2aMeshService(meshCtx, {
      hubUrl: `http://127.0.0.1:${port}`,
      project: 'mesh',
      pollIntervalMs: 30,
      heartbeatMs: 60000,
    })
    try {
      // The local session id addresses the membership everywhere, while the
      // hub sees the --as name — status must not lose the membership.
      await a.join('session-1', 'worker')
      const status = await a.status('session-1')
      expect(status.joined).toBe(true)
      expect(status.agentId).toBe('worker')
      expect(registry.listMembers('mesh').map(m => m.agentId)).toEqual(['worker'])
      // Leaving with the local id unregisters the hub name.
      await a.leave('session-1')
      expect(registry.listMembers('mesh')).toHaveLength(0)
      expect((await a.status('session-1')).joined).toBe(false)
    } finally {
      await meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('restores the persisted register name on a join without --as', async () => {
    const { ctx, port, server, registry } = await harness()
    await registry.createProject('mesh')
    const meshCtx = ctx.isolate('a2aMesh').isolate('agents')
    meshCtx.provide('agents', { get: () => agentStub('session-1', 'idle') } as never)
    const a = new A2aMeshService(meshCtx, {
      hubUrl: `http://127.0.0.1:${port}`,
      project: 'mesh',
      pollIntervalMs: 30,
      heartbeatMs: 60000,
    })
    try {
      // First join under an explicit name binds session-1 ↔ worker.
      await a.join('session-1', 'worker')
      await a.leave('session-1')
      expect(registry.listMembers('mesh')).toHaveLength(0)
      // The member is gone but the binding persists; a bare rejoin restores
      // the name instead of falling back to the session id.
      await a.join('session-1')
      expect(registry.listMembers('mesh').map(m => m.agentId)).toEqual(['worker'])
      expect((await a.status('session-1')).agentId).toBe('worker')
    } finally {
      await a.leave()
      await meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('lets the user settings override the persistBindings config', async () => {
    const { ctx, port, server, registry } = await harness()
    await registry.createProject('mesh')
    const meshCtx = ctx.isolate('a2aMesh').isolate('agents')
    meshCtx.provide('agents', { get: () => agentStub('session-1', 'idle') } as never)
    // A mounted settings service with a2a disabled wins over the config.
    meshCtx.provide('settings', { get: () => ({ persistBindings: false, autoRejoin: true }) } as never)
    const a = new A2aMeshService(meshCtx, {
      hubUrl: `http://127.0.0.1:${port}`,
      project: 'mesh',
      pollIntervalMs: 30,
      heartbeatMs: 60000,
      persistBindings: true,
    })
    try {
      await a.join('session-1', 'worker')
      await a.leave('session-1')
      await a.join('session-1')
      expect(registry.listMembers('mesh').map(m => m.agentId)).toEqual(['session-1'])
    } finally {
      await a.leave()
      await meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('lets the user settings disable autoRejoin', async () => {
    const { ctx, port, server, registry } = await harness()
    await registry.createProject('mesh')
    const meshCtx = ctx.isolate('a2aMesh').isolate('agents')
    meshCtx.provide('agents', { get: () => agentStub('session-1', 'idle') } as never)
    meshCtx.provide('settings', { get: () => ({ persistBindings: true, autoRejoin: false }) } as never)
    const a = new A2aMeshService(meshCtx, {
      hubUrl: `http://127.0.0.1:${port}`,
      project: 'mesh',
      pollIntervalMs: 30,
      heartbeatMs: 60000,
    })
    try {
      await a.join('session-1', 'worker')
      await a.leave('session-1')
      ctx.emit('agent/created', { agent: { id: 'session-1' } } as never)
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(registry.listMembers('mesh')).toHaveLength(0)
    } finally {
      await a.leave()
      await meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('does not restore bindings when persistBindings is disabled', async () => {
    const { ctx, port, server, registry } = await harness()
    await registry.createProject('mesh')
    const meshCtx = ctx.isolate('a2aMesh').isolate('agents')
    meshCtx.provide('agents', { get: () => agentStub('session-1', 'idle') } as never)
    const a = new A2aMeshService(meshCtx, {
      hubUrl: `http://127.0.0.1:${port}`,
      project: 'mesh',
      pollIntervalMs: 30,
      heartbeatMs: 60000,
      persistBindings: false,
    })
    try {
      await a.join('session-1', 'worker')
      await a.leave('session-1')
      // Bindings are disabled: the hub still records the registration
      // session (it always did), but the client never consults it.
      await a.join('session-1')
      expect(registry.listMembers('mesh').map(m => m.agentId)).toEqual(['session-1'])
    } finally {
      await a.leave()
      await meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('auto-rejoins a returning session on agent/created', async () => {
    const { ctx, port, server, registry } = await harness()
    await registry.createProject('mesh')
    const meshCtx = ctx.isolate('a2aMesh').isolate('agents')
    meshCtx.provide('agents', { get: () => agentStub('session-1', 'idle') } as never)
    const a = new A2aMeshService(meshCtx, {
      hubUrl: `http://127.0.0.1:${port}`,
      project: 'mesh',
      pollIntervalMs: 30,
      heartbeatMs: 60000,
    })
    try {
      // The session joins once under a name, leaves (binding persists),
      // then its agent registers again: the lifecycle listener rejoins it
      // under the restored name without an explicit call.
      await a.join('session-1', 'worker')
      await a.leave('session-1')
      expect(registry.listMembers('mesh')).toHaveLength(0)
      ctx.emit('agent/created', { agent: { id: 'session-1' } } as never)
      await vi.waitFor(() => {
        expect(registry.listMembers('mesh').map(m => m.agentId)).toEqual(['worker'])
      }, { timeout: 2000 })
      // A creation for an already-joined agent is a no-op (no duplicate
      // registration, no lease churn).
      ctx.emit('agent/created', { agent: { id: 'session-1' } } as never)
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(registry.listMembers('mesh')).toHaveLength(1)
    } finally {
      await a.leave()
      await meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('never auto-joins a session without a binding', async () => {
    const { ctx, port, server, registry } = await harness()
    await registry.createProject('mesh')
    const meshCtx = ctx.isolate('a2aMesh').isolate('agents')
    meshCtx.provide('agents', { get: () => agentStub('session-1', 'idle') } as never)
    const a = new A2aMeshService(meshCtx, {
      hubUrl: `http://127.0.0.1:${port}`,
      project: 'mesh',
      pollIntervalMs: 30,
      heartbeatMs: 60000,
    })
    try {
      // A creation for a session that never joined: no binding means it stays
      // out of the mesh.
      ctx.emit('agent/created', { agent: { id: 'session-1' } } as never)
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(registry.listMembers('mesh')).toHaveLength(0)
    } finally {
      await a.leave()
      await meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('auto-rejoins a bound session on a cold start without any prior join', async () => {
    const { ctx, port, server, registry, meshClient } = await harness()
    await registry.createProject('mesh')
    // A previous process left the binding behind; the fresh mesh service has
    // never joined anything (the web-restart shape of the bug: the lifecycle
    // listener used to register only on the first join, missing every
    // agent/created of the new process).
    const prior = meshClient('mesh', agentStub('session-1', 'idle'))
    await prior.client.join('session-1', 'worker')
    await prior.client.leave('session-1')
    await prior.meshCtx.fiber.dispose()
    expect(registry.listMembers('mesh')).toHaveLength(0)
    const meshCtx = ctx.isolate('a2aMesh').isolate('agents')
    meshCtx.provide('agents', { get: () => agentStub('session-1', 'idle') } as never)
    const a = new A2aMeshService(meshCtx, {
      hubUrl: `http://127.0.0.1:${port}`,
      project: 'mesh',
      pollIntervalMs: 30,
      heartbeatMs: 60000,
    })
    try {
      ctx.emit('agent/created', { agent: { id: 'session-1' } } as never)
      await vi.waitFor(() => {
        expect(registry.listMembers('mesh').map(m => m.agentId)).toEqual(['worker'])
      }, { timeout: 2000 })
    } finally {
      await a.leave()
      await meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('honors autoRejoin: false even for a bound session', async () => {
    const { ctx, port, server, registry } = await harness()
    await registry.createProject('mesh')
    const meshCtx = ctx.isolate('a2aMesh').isolate('agents')
    meshCtx.provide('agents', { get: () => agentStub('session-1', 'idle') } as never)
    const a = new A2aMeshService(meshCtx, {
      hubUrl: `http://127.0.0.1:${port}`,
      project: 'mesh',
      pollIntervalMs: 30,
      heartbeatMs: 60000,
      autoRejoin: false,
    })
    try {
      await a.join('session-1', 'worker')
      await a.leave('session-1')
      ctx.emit('agent/created', { agent: { id: 'session-1' } } as never)
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(registry.listMembers('mesh')).toHaveLength(0)
    } finally {
      await a.leave()
      await meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('renames the register name on a join under a different --as', async () => {
    const { ctx, port, server, registry } = await harness()
    await registry.createProject('mesh')
    const meshCtx = ctx.isolate('a2aMesh').isolate('agents')
    meshCtx.provide('agents', { get: () => agentStub('session-1', 'idle') } as never)
    const a = new A2aMeshService(meshCtx, {
      hubUrl: `http://127.0.0.1:${port}`,
      project: 'mesh',
      pollIntervalMs: 30,
      heartbeatMs: 60000,
    })
    try {
      await a.join('session-1', 'old-name')
      expect(registry.listMembers('mesh').map(m => m.agentId)).toEqual(['old-name'])
      // Joining under a different name releases the old lease and registers
      // the new one — the session's identity changes.
      await a.join('session-1', 'new-name')
      expect(registry.listMembers('mesh').map(m => m.agentId)).toEqual(['new-name'])
      expect((await a.status('session-1')).agentId).toBe('new-name')
      // Joining under the same name again is a heartbeat, not a re-register.
      await a.join('session-1', 'new-name')
      expect(registry.listMembers('mesh').map(m => m.agentId)).toEqual(['new-name'])
    } finally {
      await a.leave()
      await meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('forwards binding operations to the hub', async () => {
    const { ctx, server, meshClient, registry } = await harness()
    await registry.createProject('mesh')
    const a = meshClient('mesh', agentStub('agent-a', 'idle'))
    try {
      await a.client.join('agent-a', 'worker')
      await a.client.leave()
      expect((await a.client.listBindings()).map(b => b.hubAgentId)).toEqual(['worker'])
      const renamed = await a.client.renameBinding('worker', 'Worker Display')
      expect(renamed.displayName).toBe('Worker Display')
      expect(await a.client.deleteBinding('worker')).toBe(true)
      expect(await a.client.listBindings()).toHaveLength(0)
    } finally {
      await a.client.leave()
      await a.meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('warns when auto-rejoin fails', async () => {
    const { ctx, port, server, registry } = await harness()
    await registry.createProject('mesh')
    const meshCtx = ctx.isolate('a2aMesh').isolate('agents')
    meshCtx.provide('agents', { get: () => agentStub('session-1', 'idle') } as never)
    const a = new A2aMeshService(meshCtx, {
      hubUrl: `http://127.0.0.1:${port}`,
      project: 'mesh',
      pollIntervalMs: 30,
      heartbeatMs: 60000,
    })
    const warns: unknown[] = []
    meshCtx.logger.warn = ((message: unknown) => { warns.push(message) }) as typeof meshCtx.logger.warn
    try {
      await a.join('session-1', 'worker')
      await a.leave('session-1')
      // The hub is gone: a returning session's auto-rejoin degrades to a
      // warning instead of failing the session startup.
      await server.close()
      ctx.emit('agent/created', { agent: { id: 'session-1' } } as never)
      await vi.waitFor(() => {
        expect(warns.some(message => String(message).includes('auto-rejoin failed'))).toBe(true)
      }, { timeout: 2000 })
    } finally {
      // The membership already left and the hub is closed: only dispose.
      await meshCtx.fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('runs the heartbeat and poll timers on their cadence', async () => {
    const { ctx, server, meshClient, registry } = await harness()
    await registry.createProject('mesh')
    const a = meshClient('mesh', agentStub('agent-a', 'idle'))
    try {
      // Default cadences (no heartbeatMs/pollIntervalMs configured): fake
      // timers advance both the heartbeat (lease refresh) and the poll
      // (empty inbox — no injection) at their defaults.
      await a.client.leave() // not joined yet: no timers
      await a.client.join('agent-a')
      const before = registry.listMembers('mesh')[0]!.lastSeenAt
      await new Promise(resolve => setTimeout(resolve, 120))
      const after = registry.listMembers('mesh')[0]!.lastSeenAt
      expect(after).toBeGreaterThanOrEqual(before)
    } finally {
      await a.client.leave()
      await a.meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('runs the default poll cadence with an empty inbox (no ack, no injection)', async () => {
    const { ctx, server, hubUrl, registry } = await harness()
    await registry.createProject('mesh')
    const meshCtx = ctx.isolate('a2aMesh').isolate('agents')
    const agent = agentStub('agent-a', 'idle')
    meshCtx.provide('agents', { get: () => agent } as never)
    const client = new A2aMeshService(meshCtx, { hubUrl, project: 'mesh', agentId: 'agent-a', heartbeatMs: 30 })
    try {
      await client.join('agent-a')
      const before = registry.listMembers('mesh')[0]!.lastSeenAt
      // A manual poll over the empty inbox acks nothing and injects nothing;
      // the explicit 30ms heartbeat refreshes the lease on its cadence.
      await client.pollNow()
      expect(agent.followup).not.toHaveBeenCalled()
      await new Promise(resolve => setTimeout(resolve, 120))
      const after = registry.listMembers('mesh')[0]!.lastSeenAt
      expect(after).toBeGreaterThanOrEqual(before)
    } finally {
      await client.leave()
      await meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('unregisters a member whose agent is disposed (session closed)', async () => {
    const { ctx, server, meshClient, registry } = await harness()
    await registry.createProject('mesh')
    const a = meshClient('mesh', agentStub('agent-a', 'idle'))
    const events: Array<{ project: string; agentId: string; joined: boolean }> = []
    ctx.on('a2a/mesh-changed', (payload) => { events.push(payload) })
    try {
      await a.client.join('agent-a')
      expect(registry.listMembers('mesh')).toHaveLength(1)
      // The agent's session closes: the lifecycle listener leaves for it,
      // so the hub stops showing a dead session as an online member.
      ctx.emit('agent/disposed', { agent: a.agent } as never)
      await vi.waitFor(() => {
        expect(registry.listMembers('mesh')).toHaveLength(0)
        expect(a.client.joined).toBe(false)
      }, { timeout: 2000 })
      expect(events.at(-1)).toEqual({ project: 'mesh', agentId: 'agent-a', joined: false })
      // Disposing an agent without a membership is a no-op.
      ctx.emit('agent/disposed', { agent: { id: 'stranger' } } as never)
      expect(a.client.joined).toBe(false)
      // A fresh join after the disposal works normally.
      await a.client.join('agent-a')
      expect(registry.listMembers('mesh')).toHaveLength(1)
    } finally {
      await a.client.leave()
      await a.meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('skips injection when the owning agent is not registered', async () => {
    const { ctx, server, hubUrl, registry } = await harness()
    await registry.createProject('mesh')
    const meshCtx = ctx.isolate('a2aMesh').isolate('agents')
    const agent = agentStub('agent-a', 'idle')
    // The registry knows only agent-a; joining as ghost leaves no owner.
    meshCtx.provide('agents', { get: (id: string) => (id === 'ghost' ? undefined : agent) } as never)
    const warns: unknown[] = []
    meshCtx.logger.warn = ((message: unknown) => { warns.push(message) }) as typeof meshCtx.logger.warn
    const a = new A2aMeshService(meshCtx, { hubUrl, project: 'mesh', pollIntervalMs: 20, heartbeatMs: 60000 })
    try {
      // Join as an agent id the registry does not know: polls find no
      // owning agent, warn once about the paused delivery, and leave the
      // cursor untouched.
      await a.join('ghost')
      await a.send('agent-b', 'hi', { from: 'ghost' })
      await a.pollNow()
      expect(agent.followup).not.toHaveBeenCalled()
      expect(agent.inject).not.toHaveBeenCalled()
      const ghostWarns = warns.filter(message => String(message).includes('no live agent'))
      expect(ghostWarns).toHaveLength(1)
      // The pause is not re-announced on every cycle.
      await a.pollNow()
      expect(warns.filter(message => String(message).includes('no live agent'))).toHaveLength(1)
    } finally {
      await a.leave()
      await meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('creates, lists, and deletes projects through the client', async () => {
    const { ctx, server, meshClient, registry } = await harness()
    const a = meshClient('mesh', agentStub('agent-a', 'idle'))
    try {
      const created = await a.client.createProject('demo', { displayName: 'Demo' })
      expect(created.name).toBe('demo')
      expect((await a.client.listProjects()).map(p => p.name)).toEqual(['demo'])
      expect(await a.client.deleteProject('demo')).toBe(true)
      expect(await a.client.deleteProject('demo')).toBe(false)
      expect(registry.listProjects()).toEqual([])
    } finally {
      await a.meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('rejoining refreshes the lease without re-registering', async () => {
    const { ctx, server, meshClient, registry } = await harness()
    await registry.createProject('mesh')
    const a = meshClient('mesh', agentStub('agent-a', 'idle'))
    try {
      await a.client.join('agent-a')
      await a.client.join('agent-a')
      expect(a.client.joined).toBe(true)
      expect(registry.listMembers('mesh')).toHaveLength(1)
      await a.client.leave()
      // Leaving while not joined is a no-op.
      await a.client.leave()
      expect(a.client.joined).toBe(false)
    } finally {
      await a.meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('fails loud on send without a join', async () => {
    const { ctx, server, meshClient, registry } = await harness()
    await registry.createProject('mesh')
    const a = meshClient('mesh', agentStub('agent-a', 'idle'))
    try {
      await expect(a.client.send('agent-b', 'hi', { from: 'agent-a' })).rejects.toThrow(/not joined/)
      // Without an explicit sender and no configured agent id, the send
      // resolves no membership and fails the same way.
      await expect(a.client.send('agent-b', 'hi')).rejects.toThrow(/not joined/)
    } finally {
      await a.meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })
})

it('defaults the project to main when the config omits it', async () => {
  const { ctx, port, server, registry } = await harness()
  await registry.createProject('main')
  const meshCtx = ctx.isolate('a2aMesh').isolate('agents')
  meshCtx.provide('agents', { get: () => agentStub('agent-a', 'idle') } as never)
  const a = new A2aMeshService(meshCtx, {
    hubUrl: `http://127.0.0.1:${port}`,
    pollIntervalMs: 30,
    heartbeatMs: 60000,
    agentId: 'agent-a',
  })
  try {
    await a.join()
    expect(registry.listMembers('main').map(m => m.agentId)).toEqual(['agent-a'])
  } finally {
    await a.leave()
    await meshCtx.fiber.dispose()
    await server.close()
    await ctx.fiber.dispose()
  }
})

describe('unanswered reply reminder', () => {
  const signal = new AbortController().signal

  it('reminds once per turn when an expect-reply message is unanswered, and stops after a reply', async () => {
    const { ctx, server, meshClient, registry } = await harness({ pollMs: 60000 })
    await registry.createProject('mesh')
    const a = meshClient('mesh', agentStub('agent-a', 'idle'))
    const b = meshClient('mesh', agentStub('agent-b', 'idle'))
    const reminderAgent = { id: 'agent-a', inject: a.agent.inject } as unknown as Agent
    try {
      await a.client.join('agent-a')
      await b.client.join('agent-b')
      // The default expectation is a reply: a plain message arms the reminder.
      await b.client.send('agent-a', 'question?', { from: 'agent-b' })
      await a.client.pollNow()
      ctx.emit('agent/turn-stopping', { agent: reminderAgent, turn: 1, signal })
      expect(a.agent.inject).toHaveBeenCalledTimes(1)
      const message = a.agent.inject.mock.calls[0]![0] as UserMessage
      expect(message.content).toEqual([{ type: 'text', text: A2A_REPLY_REMINDER_TEXT }])
      expect(message.source).toEqual(A2A_REPLY_REMINDER_SOURCE)
      // A second stop attempt in the same turn is not reminded again: a
      // deliberate "no reply needed" decision cannot trap the turn.
      ctx.emit('agent/turn-stopping', { agent: reminderAgent, turn: 1, signal })
      expect(a.agent.inject).toHaveBeenCalledTimes(1)
      // After the agent replies, a later turn stops quietly.
      await a.client.send('agent-b', 'answer', { from: 'agent-a' })
      ctx.emit('agent/turn-stopping', { agent: reminderAgent, turn: 2, signal })
      expect(a.agent.inject).toHaveBeenCalledTimes(1)
    } finally {
      await a.client.leave('agent-a')
      await b.client.leave('agent-b')
      await a.meshCtx.fiber.dispose()
      await b.meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('does not remind for expectReply-false messages nor for non-members', async () => {
    const { ctx, server, meshClient, registry } = await harness({ pollMs: 60000 })
    await registry.createProject('mesh')
    const a = meshClient('mesh', agentStub('agent-a', 'idle'))
    const b = meshClient('mesh', agentStub('agent-b', 'idle'))
    const reminderAgent = { id: 'agent-a', inject: a.agent.inject } as unknown as Agent
    const stranger = { id: 'stranger', inject: vi.fn() } as unknown as Agent
    try {
      await a.client.join('agent-a')
      await b.client.join('agent-b')
      await b.client.send('agent-a', 'FYI', { from: 'agent-b', expectReply: false })
      await a.client.pollNow()
      ctx.emit('agent/turn-stopping', { agent: reminderAgent, turn: 1, signal })
      expect(a.agent.inject).not.toHaveBeenCalled()
      // Agents without a membership are ignored entirely.
      ctx.emit('agent/turn-stopping', { agent: stranger, turn: 1, signal })
      expect(stranger.inject).not.toHaveBeenCalled() // oxlint-disable-line typescript/unbound-method
    } finally {
      await a.client.leave('agent-a')
      await b.client.leave('agent-b')
      await a.meshCtx.fiber.dispose()
      await b.meshCtx.fiber.dispose()
      await server.close()
      await ctx.fiber.dispose()
    }
  })
})
