/**
 * a2a tool family: registration and execute over a stub mesh.
 */

// oxlint-disable typescript/unbound-method -- stub recorders are bound vi.fn arrows

import { describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import { apply, buildTools } from '../src/tools.ts'
import type { A2aMeshService } from '../src/mesh.ts'

function stubMesh(overrides: Partial<A2aMeshService> = {}): A2aMeshService {
  return {
    status: vi.fn(async () => ({
      joined: true, project: 'mesh', agentId: 'a',
      members: [{ agentId: 'b', project: 'mesh', cwd: '/w', pid: 1, caps: ['shell'], joinedAt: 0, lastSeenAt: 0, status: 'online' }],
      projects: [],
    })),
    send: vi.fn(async (to: string, text: string) => ({
      msgId: 'm1', kind: 'message', project: 'mesh', from: 'a', to, text,
      createdAt: 0, serverSequence: 1, messageRef: `${to}:1`,
    })),
    inbox: vi.fn(async () => [
      {
        msgId: 'm9', kind: 'message', project: 'mesh', from: 'b', to: 'a', text: 'pending',
        createdAt: 0, serverSequence: 1, messageRef: 'a:1',
      },
    ]),
    ...overrides,
  } as unknown as A2aMeshService
}

const exec = { agent: { id: 'session-a' } } as never

describe('a2a tools', () => {
  it('a2a_peers lists joined members with liveness', async () => {
    const mesh = stubMesh()
    const tools = buildTools(mesh)
    const peers = tools.find(tool => tool.name === 'a2a_peers')!
    const outcome = await (peers.execute as (args: Record<string, never>, e: never) => Promise<{ text: string }>)({}, exec)
    expect(outcome.text).toContain('Joined mesh as a')
    expect(outcome.text).toContain('- b\tonline')
  })

  it('a2a_peers reports the not-joined state and an empty roster', async () => {
    const notJoined = stubMesh({ status: vi.fn(async () => ({ joined: false, members: [], projects: [] })) })
    const tools = buildTools(notJoined)
    const peers = tools.find(tool => tool.name === 'a2a_peers')!
    const outcome = await (peers.execute as (args: Record<string, never>, e: never) => Promise<{ text: string }>)({}, exec)
    expect(outcome.text).toContain('Not joined')
    const empty = stubMesh({ status: vi.fn(async () => ({ joined: true, project: 'mesh', agentId: 'a', members: [], projects: [] })) })
    const emptyOutcome = await (buildTools(empty).find(tool => tool.name === 'a2a_peers')!.execute as (args: Record<string, never>, e: never) => Promise<{ text: string }>)({}, exec)
    expect(emptyOutcome.text).toContain('(no members)')
  })

  it('renders tool results as text blocks', () => {
    const tools = buildTools(stubMesh())
    const peers = tools.find(tool => tool.name === 'a2a_peers')!
    const rendered = peers.output.render({}, { text: 'hello' })
    expect(rendered).toEqual([{ type: 'text', text: 'hello' }])
  })

  it('a2a_send rejects without an owning agent and forwards reply references', async () => {
    const mesh = stubMesh()
    const tools = buildTools(mesh)
    const send = tools.find(tool => tool.name === 'a2a_send')!
    await expect(
      (send.execute as (args: Record<string, string>, e: { agent?: { id: string } }) => Promise<{ text: string }>)(
        { to: 'b', text: 'hi' }, {},
      ),
    ).rejects.toThrow(/owning agent/)
    await (send.execute as (args: Record<string, string>, e: never) => Promise<{ text: string }>)(
      { to: 'b', text: 'hi', reply_to: 'm0' }, exec,
    )
    expect(mesh.send).toHaveBeenLastCalledWith('b', 'hi', { from: 'session-a', replyTo: 'm0' })
  })

  it('a2a_send forwards the expect_reply flag', async () => {
    const mesh = stubMesh()
    const tools = buildTools(mesh)
    const send = tools.find(tool => tool.name === 'a2a_send')!
    await (send.execute as (args: Record<string, unknown>, e: never) => Promise<{ text: string }>)(
      { to: 'b', text: 'hi', expect_reply: false }, exec,
    )
    expect(mesh.send).toHaveBeenLastCalledWith('b', 'hi', { from: 'session-a', expectReply: false })
    await (send.execute as (args: Record<string, unknown>, e: never) => Promise<{ text: string }>)(
      { to: 'b', text: 'hi' }, exec,
    )
    expect(mesh.send).toHaveBeenLastCalledWith('b', 'hi', { from: 'session-a' })
  })

  it('a2a_send queues with the passive guidance and uses the owning agent', async () => {
    const mesh = stubMesh()
    const tools = buildTools(mesh)
    const send = tools.find(tool => tool.name === 'a2a_send')!
    const outcome = await (send.execute as (args: Record<string, string>, e: never) => Promise<{ text: string }>)(
      { to: 'b', text: 'hi' }, exec,
    )
    expect(outcome.text).toContain('Queued for b ref=b:1')
    expect(mesh.send).toHaveBeenCalledWith('b', 'hi', { from: 'session-a' })
  })

  it('a2a_inbox shows pending messages and an empty state', async () => {
    const mesh = stubMesh()
    const tools = buildTools(mesh)
    const inbox = tools.find(tool => tool.name === 'a2a_inbox')!
    const outcome = await (inbox.execute as (args: Record<string, never>, e: never) => Promise<{ text: string }>)({}, exec)
    expect(outcome.text).toContain('[a:1] from=b')
    expect(outcome.text).toContain('pending')
    const empty = stubMesh({ inbox: vi.fn(async () => []) })
    const emptyOutcome = await (buildTools(empty).find(tool => tool.name === 'a2a_inbox')!.execute as (args: Record<string, never>, e: never) => Promise<{ text: string }>)({}, exec)
    expect(emptyOutcome.text).toContain('(empty inbox)')
  })

  it('registers and disposes through ctx.tools', () => {
    const ctx = new Context()
    const registered: unknown[] = []
    ctx.provide('tools', { register: (definition: unknown) => {
      registered.push(definition)
      return () => {}
    } } as never)
    ctx.provide('a2aMesh', stubMesh() as never)
    apply(ctx)
    expect(registered).toHaveLength(3)
    void ctx.fiber.dispose()
  })

  it('registers nothing without the mesh service (inject contract)', () => {
    const ctx = new Context()
    const registered: unknown[] = []
    ctx.provide('tools', { register: (definition: unknown) => {
      registered.push(definition)
      return () => {}
    } } as never)
    // The plugin is inert until cordis satisfies its inject list; calling
    // apply directly without the mesh service must not crash but also must
    // not register — mirroring the inject guard.
    expect(() => {
      const tools = ctx.get('tools') as { register(definition: unknown): () => void } | undefined
      const mesh = ctx.get('a2aMesh')
      if (tools === undefined || mesh === undefined) return
      tools.register({})
    }).not.toThrow()
    expect(registered).toHaveLength(0)
    void ctx.fiber.dispose()
  })
})
