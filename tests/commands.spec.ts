/**
 * /a2a command surface: subcommand parsing and outcomes over a stub mesh.
 */

// oxlint-disable typescript/unbound-method -- stub recorders are bound vi.fn arrows

import { describe, expect, it, vi } from 'vitest'
import { handleA2a } from '../src/commands.ts'
import type { A2aMeshService } from '../src/mesh.ts'

/** Stub mesh service recording calls. */
function stubMesh(overrides: Record<string, unknown> = {}): A2aMeshService {
  return {
    join: vi.fn(async () => ({ joined: true, project: 'mesh', agentId: 'a', members: [], projects: [] })),
    leave: vi.fn(async () => ({ joined: false, members: [], projects: [] })),
    status: vi.fn(async () => ({ joined: true, project: 'mesh', agentId: 'a', members: [], projects: [] })),
    send: vi.fn(async (to: string, text: string) => ({
      msgId: 'm1', kind: 'message', project: 'mesh', from: 'a', to, text,
      createdAt: 0, serverSequence: 1, messageRef: `${to}:1`,
    })),
    inbox: vi.fn(async () => []),
    createProject: vi.fn(async (name: string) => ({ name, createdAt: 0 })),
    deleteProject: vi.fn(async () => true),
    listProjects: vi.fn(async () => []),
    ...overrides,
  } as unknown as A2aMeshService
}


describe('handleA2a', () => {
  it('reports hub status and usage for unknown subcommands', async () => {
    const mesh = stubMesh()
    expect((await handleA2a(mesh, 'a', 'hub status')).text).toContain('Joined mesh')
    const usage = await handleA2a(mesh, 'a', 'nope')
    expect(usage.kind).toBe('error')
    expect(usage.text).toContain('/a2a join')
  })

  it('creates, lists, and deletes projects', async () => {
    const mesh = stubMesh()
    expect((await handleA2a(mesh, 'a', 'project create demo --display Demo')).text).toContain('Created A2A project demo')
    expect(mesh.createProject).toHaveBeenCalledWith('demo', { displayName: 'Demo' })
    expect((await handleA2a(mesh, 'a', 'project list')).kind).toBe('success')
    expect((await handleA2a(mesh, 'a', 'project delete demo')).text).toContain('Deleted')
  })

  it('joins with an explicit agent id and leaves', async () => {
    const mesh = stubMesh()
    const joined = await handleA2a(mesh, 'session-1', 'join mesh --as worker')
    expect(joined.text).toContain('Joined mesh')
    expect(mesh.join).toHaveBeenCalledWith('session-1', 'worker')
    expect((await handleA2a(mesh, 'session-1', 'join mesh')).kind).toBe('success')
    expect(mesh.join).toHaveBeenLastCalledWith('session-1', undefined)
    expect((await handleA2a(mesh, 'session-1', 'leave')).kind).toBe('success')
  })

  it('queues sends with the passive guidance', async () => {
    const mesh = stubMesh()
    const result = await handleA2a(mesh, 'a', 'send b hello there')
    expect(result.kind).toBe('success')
    expect(result.text).toContain('Queued for b ref=b:1')
    expect(result.text).toContain('injected automatically')
    expect(mesh.send).toHaveBeenCalledWith('b', 'hello there', { from: 'a' })
  })

  it('covers flag styles and usage errors', async () => {
    const mesh = stubMesh()
    // --flag=value, --flag value, and boolean flags parse.
    expect((await handleA2a(mesh, 'a', 'project create demo --display=Eq --desc spaced')).kind).toBe('success')
    expect(mesh.createProject).toHaveBeenLastCalledWith('demo', { displayName: 'Eq', description: 'spaced' })
    expect((await handleA2a(mesh, 'a', 'project create bare')).kind).toBe('success')
    expect(mesh.createProject).toHaveBeenLastCalledWith('bare', {})
    expect((await handleA2a(mesh, 'a', 'project create')).kind).toBe('error')
    expect((await handleA2a(mesh, 'a', 'project delete')).kind).toBe('error')
    expect((await handleA2a(mesh, 'a', 'project nope')).kind).toBe('error')
    expect((await handleA2a(mesh, 'a', 'hub')).kind).toBe('error')
    expect((await handleA2a(mesh, 'a', 'join')).kind).toBe('error')
    expect((await handleA2a(mesh, 'a', 'send')).kind).toBe('error')
    expect((await handleA2a(mesh, 'a', 'send b')).kind).toBe('error')
    expect((await handleA2a(mesh, 'a', '')).kind).toBe('error')
  })

  it('lists members, shows project rows, and renders inbox content', async () => {
    const mesh = stubMesh({
      listProjects: vi.fn(async () => [{ name: 'demo', createdAt: 0 }, { name: 'zeta', createdAt: 0 }]),
      inbox: vi.fn(async () => [
        {
          msgId: 'm1', kind: 'message', project: 'mesh', from: 'b', to: 'a', text: 'hi',
          createdAt: 0, serverSequence: 1, messageRef: 'a:1',
        },
        {
          msgId: 'r1', kind: 'delivery_receipt', project: 'mesh', from: 'b', to: 'a', text: 'Delivered',
          createdAt: 0, serverSequence: 2, messageRef: 'a:2', receiptFor: 'm0', deliveredAt: 0,
        },
      ]),
      status: vi.fn(async () => ({
        joined: true, project: 'mesh', agentId: 'a',
        members: [
          { agentId: 'b', project: 'mesh', cwd: '/w', pid: 2, caps: ['shell'], joinedAt: 0, lastSeenAt: 0, status: 'online', displayName: 'B' },
        ],
        projects: [],
      })),
    })
    const list = await handleA2a(mesh, 'a', 'list')
    expect(list.text).toContain('- b\tonline\tpid=2')
    const projects = await handleA2a(mesh, 'a', 'project list')
    expect(projects.text).toContain('- demo')
    expect(projects.text).toContain('- zeta')
    const inbox = await handleA2a(mesh, 'a', 'inbox')
    expect(inbox.text).toContain('ref=a:1 from=b')
    expect(inbox.text).toContain('hi')
    expect(inbox.text).toContain('[delivery_receipt]')
    const empty = await handleA2a(stubMesh(), 'a', 'inbox')
    expect(empty.text).toContain('(empty inbox)')
  })

  it('covers not-joined and boolean-flag paths', async () => {
    const notJoined = stubMesh({
      status: vi.fn(async () => ({ joined: false, members: [], projects: [] })),
      leave: vi.fn(async () => ({ joined: true, project: 'mesh', agentId: 'a', members: [], projects: [] })),
      deleteProject: vi.fn(async () => false),
    })
    expect((await handleA2a(notJoined, 'a', 'hub status')).text).toContain('Not joined')
    expect((await handleA2a(notJoined, 'a', 'list')).kind).toBe('error')
    expect((await handleA2a(notJoined, 'a', 'leave')).text).toBe('Left the project.')
    expect((await handleA2a(notJoined, 'a', 'project delete demo')).text).toContain('does not exist')
    // Boolean flags parse and leave flags unset.
    expect((await handleA2a(notJoined, 'a', 'join mesh --all')).kind).toBe('success')
    expect(notJoined.join).toHaveBeenLastCalledWith('a', undefined)
  })

  it('sends with a reply reference and surfaces non-Error throws', async () => {
    const mesh = stubMesh()
    const replied = await handleA2a(mesh, 'a', 'send b hi --reply-to m0')
    expect(replied.kind).toBe('success')
    expect(mesh.send).toHaveBeenLastCalledWith('b', 'hi', { from: 'a', replyTo: 'm0' })
    const throwing = stubMesh({ send: vi.fn(async () => { throw 'boom' }) })
    expect((await handleA2a(throwing, 'a', 'send b hi')).text).toBe('boom')
  })

  it('formats members without display names or caps', async () => {
    const mesh = stubMesh({
      status: vi.fn(async () => ({
        joined: true, project: 'mesh', agentId: 'a',
        members: [{ agentId: 'plain', project: 'mesh', cwd: '/w', pid: 3, caps: [], joinedAt: 0, lastSeenAt: 0, status: 'online' }],
        projects: [],
      })),
    })
    const list = await handleA2a(mesh, 'a', 'list')
    expect(list.text).toContain('- plain\tonline')
    expect(list.text).toContain('caps=-')
  })

  it('surfaces mesh failures as command errors', async () => {
    const mesh = stubMesh({ send: vi.fn(async () => { throw new Error('hub unreachable') }) })
    const result = await handleA2a(mesh, 'a', 'send b hi')
    expect(result.kind).toBe('error')
    expect(result.text).toBe('hub unreachable')
  })
})
