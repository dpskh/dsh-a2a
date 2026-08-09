/**
 * Hub core: payload codec, message refs, the durable domain, registry
 * (lease-guarded membership), inbox (idempotent send / ordered ack /
 * receipts), and the real HTTP server ⇄ client round trip over SQLite.
 */

import { describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import { Context } from 'cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { decodeTextPayload, encodeTextPayload, DECODED_TEXT_LIMIT, TEXT_PLAIN_LIMIT } from '../src/hub/payload.ts'
import { formatMessageRef, parseMessageRef } from '../src/hub/message-ref.ts'
import { a2aHubDomainSpec } from '../src/hub/spec.ts'
import {
  A2aHubRegistry, HEARTBEAT_MS, OFFLINE_MS, STALE_MS, LeaseMismatchError, MemberConflictError, UnknownProjectError,
} from '../src/hub/registry.ts'
import {
  A2aHubInbox, MessageIdConflictError, OutOfOrderAcknowledgmentError, UnknownMessageError,
} from '../src/hub/inbox.ts'
import { A2aHubServer } from '../src/hub/server.ts'
import { A2aHubClient } from '../src/hub/client.ts'

/** Boot a context with the storage hub, a real SQLite backend, and the a2a domain. */
async function harness() {
  const ctx = new Context()
  await ctx.plugin(Storage)
  const backend = new SqliteStorageBackend({ path: ':memory:', journalMode: 'wal' })
  ctx.storage.backend.register('sqlite', backend)
  const facility = new DomainFacility(ctx, { backend: 'sqlite' })
  ctx.storage.mount('domain', facility)
  const domain = await facility.open(a2aHubDomainSpec)
  const registry = new A2aHubRegistry(domain)
  const inbox = new A2aHubInbox(domain)
  return { ctx, domain, registry, inbox }
}

/** Ensure one project exists. */
async function ensureProject(registry: A2aHubRegistry, project: string): Promise<void> {
  if (registry.listProjects().some(p => p.name === project)) return
  await registry.createProject(project)
}

/** Register a member helper. */
async function join(registry: A2aHubRegistry, project: string, agentId: string, cwd = '/w') {
  await ensureProject(registry, project)
  return registry.register({ project, agentId, cwd, pid: 1 })
}

describe('payload', () => {
  it('passes small texts through verbatim', () => {
    const text = 'x'.repeat(TEXT_PLAIN_LIMIT)
    expect(encodeTextPayload(text)).toEqual({
      encoding: 'identity',
      data: text,
      uncompressedBytes: TEXT_PLAIN_LIMIT,
    })
    expect(decodeTextPayload(encodeTextPayload('hello'))).toBe('hello')
  })

  it('gzip-compresses large texts and decodes them back', () => {
    const text = 'repeat '.repeat(TEXT_PLAIN_LIMIT)
    const encoded = encodeTextPayload(text)
    expect(encoded.encoding).toBe('gzip+base64')
    expect(encoded.uncompressedBytes).toBe(text.length)
    expect(decodeTextPayload(encoded)).toBe(text)
  })

  it('rejects decoded text beyond the hard cap', () => {
    expect(() => decodeTextPayload({
      encoding: 'gzip+base64',
      data: encodeTextPayload('z'.repeat(DECODED_TEXT_LIMIT + 1)).data,
      uncompressedBytes: DECODED_TEXT_LIMIT + 1,
    })).toThrow(RangeError)
  })
})

describe('message-ref', () => {
  it('formats and parses friendly references', () => {
    expect(formatMessageRef('api', 42)).toBe('api:42')
    expect(parseMessageRef('api:42')).toEqual({ recipient: 'api', sequence: 42 })
  })

  it('rejects malformed references', () => {
    expect(parseMessageRef('')).toBeNull()
    expect(parseMessageRef(':42')).toBeNull()
    expect(parseMessageRef('api:')).toBeNull()
    expect(parseMessageRef('api:0')).toBeNull()
    expect(parseMessageRef('api:abc')).toBeNull()
  })
})

describe('registry', () => {
  it('creates, lists, and deletes projects', async () => {
    const { registry, ctx } = await harness()
    const project = await registry.createProject('mesh', { displayName: 'Mesh' })
    expect(project.name).toBe('mesh')
    await registry.createProject('zeta')
    expect(registry.listProjects().map(p => p.name)).toEqual(['mesh', 'zeta'])
    expect(await registry.deleteProject('mesh')).toBe(true)
    expect(registry.listProjects().map(p => p.name)).toEqual(['zeta'])
    expect(await registry.deleteProject('mesh')).toBe(false)
    expect(await registry.deleteProject('zeta')).toBe(true)
    expect(registry.listProjects()).toEqual([])
    await ctx.fiber.dispose()
  })

  it('deletes only the named project\'s state', async () => {
    const { registry, inbox, ctx } = await harness()
    await join(registry, 'mesh', 'a')
    await join(registry, 'other', 'b')
    await inbox.send({ msgId: 'm1', project: 'mesh', from: 'a', to: 'a', text: 'self' })
    await inbox.send({ msgId: 'm2', project: 'other', from: 'b', to: 'b', text: 'self' })
    expect(await registry.deleteProject('mesh')).toBe(true)
    expect(registry.listProjects().map(p => p.name)).toEqual(['other'])
    expect(inbox.read('other', 'b').envelopes).toHaveLength(1)
    await ctx.fiber.dispose()
  })

  it('rejects duplicate projects and unknown-project registration', async () => {
    const { registry, ctx } = await harness()
    await registry.createProject('mesh')
    await expect(registry.createProject('mesh')).rejects.toThrow(MemberConflictError)
    await expect(registry.register({ project: 'nope', agentId: 'a', cwd: '/w', pid: 1 }))
      .rejects.toThrow(UnknownProjectError)
    await ctx.fiber.dispose()
  })

  it('registers members, rejects duplicates, and guards the lease', async () => {
    const { registry, ctx } = await harness()
    const { member, leaseToken } = await join(registry, 'mesh', 'a')
    expect(member.status).toBe('online')
    expect(leaseToken).not.toBe('')
    await expect(registry.register({ project: 'mesh', agentId: 'a', cwd: '/w', pid: 1 }))
      .rejects.toThrow(MemberConflictError)
    // Stale token cannot heartbeat or unregister.
    await expect(registry.heartbeat('mesh', 'a', 'wrong-token')).rejects.toThrow(LeaseMismatchError)
    await expect(registry.unregister('mesh', 'a', 'wrong-token')).rejects.toThrow(LeaseMismatchError)
    expect(await registry.unregister('mesh', 'a', leaseToken)).toBe(true)
    // Re-registration after leaving works.
    await registry.register({ project: 'mesh', agentId: 'a', cwd: '/w', pid: 2 })
    await ctx.fiber.dispose()
  })

  it('re-registers an offline member under a fresh lease', async () => {
    const { registry, domain, ctx } = await harness()
    await join(registry, 'mesh', 'a')
    const members = domain.table('members')
    const key = 'mesh/a'
    await members.update(key, current => ({ ...current, lastSeenAt: Date.now() - OFFLINE_MS - 1 }))
    const again = await registry.register({ project: 'mesh', agentId: 'a', cwd: '/w', pid: 9 })
    expect(again.leaseToken).not.toBe('')
    await ctx.fiber.dispose()
  })

  it('stores optional registration metadata', async () => {
    const { registry, ctx } = await harness()
    await registry.createProject('mesh', { displayName: 'Mesh', description: 'demo' })
    const { member } = await registry.register({
      project: 'mesh', agentId: 'a', cwd: '/w', pid: 3, sessionId: 's-1', caps: ['shell'], displayName: 'Agent A',
    })
    expect(member.displayName).toBe('Agent A')
    expect(registry.listProjects()[0]!.description).toBe('demo')
    expect(registry.listMembers('mesh')[0]!.sessionId).toBe('s-1')
    await ctx.fiber.dispose()
  })

  it('derives stale and offline liveness from lastSeenAt', async () => {
    const { registry, domain, ctx } = await harness()
    await join(registry, 'mesh', 'a')
    const members = domain.table('members')
    const key = 'mesh/a'
    const record = members.get(key)!
    await members.put(key, { ...record, lastSeenAt: Date.now() - STALE_MS - 1 })
    expect(registry.listMembers('mesh').find(m => m.agentId === 'a')?.status).toBe('stale')
    await members.put(key, { ...record, lastSeenAt: Date.now() - OFFLINE_MS - 1 })
    expect(registry.listMembers('mesh').find(m => m.agentId === 'a')).toBeUndefined()
    expect(registry.listMembers('mesh', true).find(m => m.agentId === 'a')?.status).toBe('offline')
    // Heartbeat refreshes back to online.
    await members.put(key, { ...record, lastSeenAt: Date.now() })
    expect(registry.listMembers('mesh').find(m => m.agentId === 'a')?.status).toBe('online')
    expect(HEARTBEAT_MS).toBeGreaterThan(0)
    await ctx.fiber.dispose()
  })
})

describe('bindings', () => {
  it('upserts a session↔name binding on registration and lists it', async () => {
    const { registry, domain, ctx } = await harness()
    await ensureProject(registry, 'mesh')
    await registry.register({ project: 'mesh', agentId: 'worker', cwd: '/w', pid: 1, sessionId: 's-1' })
    const bindings = registry.listBindings('mesh')
    expect(bindings).toHaveLength(1)
    expect(bindings[0]!.hubAgentId).toBe('worker')
    expect(bindings[0]!.lastSessionId).toBe('s-1')
    // A registration without a sessionId records no binding; a second
    // session-bound name exercises the sorted listing.
    await registry.register({ project: 'mesh', agentId: 'anon', cwd: '/w', pid: 2 })
    await registry.register({ project: 'mesh', agentId: 'zora', cwd: '/w', pid: 3, sessionId: 's-2' })
    expect(registry.listBindings('mesh').map(b => b.hubAgentId)).toEqual(['worker', 'zora'])
    // A binding without a session memory renders without lastSessionId.
    await domain.table('bindings').put('mesh/nosession', { createdAt: 1, updatedAt: 1 })
    const noSession = registry.listBindings('mesh').find(b => b.hubAgentId === 'nosession')!
    expect(noSession.lastSessionId).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('resolves the most recently updated binding per session', async () => {
    const { registry, ctx } = await harness()
    await ensureProject(registry, 'mesh')
    // Three registrations for one session: an early name refreshed later
    // (T3) must win over a name registered in between (T2), even though the
    // refreshed row sits earlier in storage order — the resolver keeps the
    // newest updatedAt and must reject the older one it meets afterwards.
    const { leaseToken } = await registry.register({
      project: 'mesh', agentId: 'second', cwd: '/w', pid: 1, sessionId: 's-1',
    })
    await new Promise(resolve => setTimeout(resolve, 2))
    await registry.register({ project: 'mesh', agentId: 'first', cwd: '/w', pid: 1, sessionId: 's-1' })
    await new Promise(resolve => setTimeout(resolve, 2))
    await registry.unregister('mesh', 'second', leaseToken)
    await registry.register({ project: 'mesh', agentId: 'second', cwd: '/w', pid: 1, sessionId: 's-1' })
    expect(registry.resolveBinding('mesh', 's-1')).toBe('second')
    expect(registry.resolveBinding('mesh', 'stranger')).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('keeps bindings after unregistration and restores them on rejoin', async () => {
    const { registry, ctx } = await harness()
    await ensureProject(registry, 'mesh')
    const { leaseToken } = await registry.register({
      project: 'mesh', agentId: 'worker', cwd: '/w', pid: 1, sessionId: 's-1',
    })
    await registry.unregister('mesh', 'worker', leaseToken)
    // The member is gone; the binding survives.
    expect(registry.listMembers('mesh')).toHaveLength(0)
    expect(registry.resolveBinding('mesh', 's-1')).toBe('worker')
    await ctx.fiber.dispose()
  })

  it('renames and deletes bindings', async () => {
    const { registry, ctx } = await harness()
    await ensureProject(registry, 'mesh')
    const { leaseToken } = await registry.register({
      project: 'mesh', agentId: 'worker', cwd: '/w', pid: 1, sessionId: 's-1',
    })
    const renamed = await registry.renameBinding('mesh', 'worker', 'Worker Display')
    expect(renamed.displayName).toBe('Worker Display')
    expect(registry.listBindings('mesh')[0]!.displayName).toBe('Worker Display')
    // Re-registration preserves the UI-owned display name while updating
    // the session memory (the old lease is unregistered first).
    await registry.unregister('mesh', 'worker', leaseToken)
    await registry.register({ project: 'mesh', agentId: 'worker', cwd: '/w', pid: 2, sessionId: 's-2' })
    expect(registry.listBindings('mesh')[0]!.displayName).toBe('Worker Display')
    expect(registry.listBindings('mesh')[0]!.lastSessionId).toBe('s-2')
    await expect(registry.renameBinding('mesh', 'ghost', 'X')).rejects.toThrow(/unknown binding/)
    expect(await registry.deleteBinding('mesh', 'worker')).toBe(true)
    expect(await registry.deleteBinding('mesh', 'worker')).toBe(false)
    expect(registry.listBindings('mesh')).toHaveLength(0)
    await ctx.fiber.dispose()
  })

  it('clears bindings with the project', async () => {
    const { registry, ctx } = await harness()
    await ensureProject(registry, 'mesh')
    await registry.register({ project: 'mesh', agentId: 'worker', cwd: '/w', pid: 1, sessionId: 's-1' })
    await registry.deleteProject('mesh')
    expect(registry.listBindings('mesh')).toHaveLength(0)
    await ctx.fiber.dispose()
  })
})

describe('inbox', () => {
  it('sends idempotently and rejects content reuse', async () => {
    const { inbox, registry, ctx } = await harness()
    await join(registry, 'mesh', 'a')
    await join(registry, 'mesh', 'b')
    const draft = { msgId: 'm1', project: 'mesh', from: 'a', to: 'b', text: 'hello' }
    const first = await inbox.send(draft)
    expect(first.serverSequence).toBe(1)
    expect(first.messageRef).toBe('b:1')
    const retry = await inbox.send(draft)
    expect(retry.msgId).toBe('m1')
    expect(retry.serverSequence).toBe(1)
    await expect(inbox.send({ ...draft, text: 'different' })).rejects.toThrow(MessageIdConflictError)
    await ctx.fiber.dispose()
  })

  it('skips other streams on read and answers a missing stream with cursor 0', async () => {
    const { inbox, registry, ctx } = await harness()
    await join(registry, 'mesh', 'a')
    await join(registry, 'mesh', 'b')
    await inbox.send({ msgId: 'm1', project: 'mesh', from: 'a', to: 'b', text: 'one' })
    await inbox.send({ msgId: 'm2', project: 'mesh', from: 'b', to: 'a', text: 'back' })
    expect(inbox.read('mesh', 'b').envelopes.map(e => e.text)).toEqual(['one'])
    expect(inbox.read('mesh', 'c').cursor).toBe(0)
    await ctx.fiber.dispose()
  })

  it('accepts an empty ack batch', async () => {
    const { inbox, registry, ctx } = await harness()
    await join(registry, 'mesh', 'a')
    await join(registry, 'mesh', 'b')
    expect(await inbox.ack('mesh', 'b', [])).toEqual({ acknowledgments: [] })
    await ctx.fiber.dispose()
  })

  it('reads pending after a cursor without advancing it', async () => {
    const { inbox, registry, ctx } = await harness()
    await join(registry, 'mesh', 'a')
    await join(registry, 'mesh', 'b')
    await inbox.send({ msgId: 'm1', project: 'mesh', from: 'a', to: 'b', text: 'one' })
    await inbox.send({ msgId: 'm2', project: 'mesh', from: 'a', to: 'b', text: 'two' })
    const batch = inbox.read('mesh', 'b')
    expect(batch.envelopes.map(e => e.serverSequence)).toEqual([1, 2])
    expect(batch.cursor).toBe(0)
    const partial = inbox.read('mesh', 'b', 1)
    expect(partial.envelopes.map(e => e.serverSequence)).toEqual([2])
    await ctx.fiber.dispose()
  })

  it('acknowledges in order, rejects out-of-order, and reports repeats', async () => {
    const { inbox, registry, ctx } = await harness()
    await join(registry, 'mesh', 'a')
    await join(registry, 'mesh', 'b')
    await inbox.send({ msgId: 'm1', project: 'mesh', from: 'a', to: 'b', text: 'one' })
    await inbox.send({ msgId: 'm2', project: 'mesh', from: 'a', to: 'b', text: 'two' })
    await expect(inbox.ack('mesh', 'b', ['m2'])).rejects.toThrow(OutOfOrderAcknowledgmentError)
    await expect(inbox.ack('mesh', 'b', ['m9'])).rejects.toThrow(UnknownMessageError)
    const first = await inbox.ack('mesh', 'b', ['m1'])
    expect(first.acknowledgments).toEqual([{ messageId: 'm1', serverSequence: 1, status: 'acknowledged' }])
    const second = await inbox.ack('mesh', 'b', ['m2'])
    expect(second.acknowledgments).toEqual([{ messageId: 'm2', serverSequence: 2, status: 'acknowledged' }])
    const repeat = await inbox.ack('mesh', 'b', ['m1'])
    expect(repeat.acknowledgments).toEqual([{ messageId: 'm1', serverSequence: 1, status: 'already_acknowledged' }])
    // The sender's inbox now holds delivery receipts.
    const receipts = inbox.read('mesh', 'a').envelopes
    expect(receipts.map(e => e.kind)).toEqual(['delivery_receipt', 'delivery_receipt'])
    expect(receipts[0]!.receiptFor).toBe('m1')
    // Receipts are never receipted themselves.
    await inbox.ack('mesh', 'a', receipts.map(r => r.msgId))
    expect(inbox.read('mesh', 'b').envelopes).toHaveLength(0)
    await ctx.fiber.dispose()
  })

  it('round-trips replyTo references and restores them from the ledger', async () => {
    const { inbox, registry, ctx } = await harness()
    await join(registry, 'mesh', 'a')
    await join(registry, 'mesh', 'b')
    const first = await inbox.send({ msgId: 'm1', project: 'mesh', from: 'a', to: 'b', text: 'hello' })
    const reply = await inbox.send({
      msgId: 'm2', project: 'mesh', from: 'b', to: 'a', text: 'back', replyTo: 'm1', replyToRef: first.messageRef,
    })
    expect(reply.replyTo).toBe('m1')
    expect(reply.replyToRef).toBe(first.messageRef)
    await inbox.ack('mesh', 'b', ['m1'])
    await inbox.ack('mesh', 'a', ['m2'])
    const retry = await inbox.send({
      msgId: 'm2', project: 'mesh', from: 'b', to: 'a', text: 'back', replyTo: 'm1',
    })
    expect(retry.replyTo).toBe('m1')
    await ctx.fiber.dispose()
  })

  it('returns the original envelope after acknowledgment on retry', async () => {
    const { inbox, registry, ctx } = await harness()
    await join(registry, 'mesh', 'a')
    await join(registry, 'mesh', 'b')
    await inbox.send({ msgId: 'm1', project: 'mesh', from: 'a', to: 'b', text: 'hello' })
    await inbox.ack('mesh', 'b', ['m1'])
    const retry = await inbox.send({ msgId: 'm1', project: 'mesh', from: 'a', to: 'b', text: 'hello' })
    expect(retry.serverSequence).toBe(1)
    expect(retry.text).toBe('hello')
    await ctx.fiber.dispose()
  })

  it('stores and restores the expectReply flag across send, read, and ledger', async () => {
    const { inbox, registry, ctx } = await harness()
    await join(registry, 'mesh', 'a')
    await join(registry, 'mesh', 'b')
    const plain = await inbox.send({ msgId: 'm1', project: 'mesh', from: 'a', to: 'b', text: 'hello' })
    expect(plain.expectReply).toBeUndefined()
    const flagged = await inbox.send({
      msgId: 'm2', project: 'mesh', from: 'a', to: 'b', text: 'question', expectReply: false,
    })
    expect(flagged.expectReply).toBe(false)
    const batch = inbox.read('mesh', 'b')
    expect(batch.envelopes.find(envelope => envelope.msgId === 'm1')!.expectReply).toBeUndefined()
    expect(batch.envelopes.find(envelope => envelope.msgId === 'm2')!.expectReply).toBe(false)
    // The ledger keeps the flag so a retried send restores the original envelope.
    await inbox.ack('mesh', 'b', ['m1', 'm2'])
    const retry = await inbox.send({
      msgId: 'm2', project: 'mesh', from: 'a', to: 'b', text: 'question', expectReply: false,
    })
    expect(retry.expectReply).toBe(false)
    await ctx.fiber.dispose()
  })

  it('records send and ack activity on member rows', async () => {
    const { inbox, registry, domain, ctx } = await harness()
    await join(registry, 'mesh', 'a')
    await join(registry, 'mesh', 'b')
    const before = Date.now()
    await inbox.send({ msgId: 'm1', project: 'mesh', from: 'a', to: 'b', text: 'one' })
    const aRecord = domain.table('members').get('mesh/a')!
    expect(aRecord.lastSendAt).toBeGreaterThanOrEqual(before)
    expect(aRecord.lastActivityAt).toBeGreaterThanOrEqual(before)
    expect(aRecord.lastSendTo).toBe('b')
    expect(domain.table('members').get('mesh/b')!.lastActivityAt).toBeUndefined()
    await inbox.ack('mesh', 'b', ['m1'])
    const bRecord = domain.table('members').get('mesh/b')!
    expect(bRecord.lastActivityAt).toBeGreaterThanOrEqual(before)
    // The wire view carries both activity fields.
    const view = registry.listMembers('mesh').find(m => m.agentId === 'a')!
    expect(view.lastSendAt).toBeGreaterThanOrEqual(before)
    expect(view.lastActivityAt).toBeGreaterThanOrEqual(before)
    await ctx.fiber.dispose()
  })

  it('tolerates send from and ack for unregistered names', async () => {
    const { inbox, registry, domain, ctx } = await harness()
    await ensureProject(registry, 'mesh')
    // The wire does not require the sender to be a registered member; the
    // activity update simply skips when there is no member row.
    await inbox.send({ msgId: 'm1', project: 'mesh', from: 'ghost', to: 'ghost', text: 'hi' })
    expect(domain.table('members').get('mesh/ghost')).toBeUndefined()
    // Nor does acking require the recipient row.
    await inbox.ack('mesh', 'ghost', ['m1'])
    expect(domain.table('members').get('mesh/ghost')).toBeUndefined()
    await ctx.fiber.dispose()
  })
})

describe('hub server ⇄ client', () => {
  it('round-trips projects, membership, send, read, and ack over HTTP', async () => {
    const { registry, inbox, ctx } = await harness()
    const server = new A2aHubServer({ port: 0, registry, inbox })
    const port = await server.listen()
    const client = new A2aHubClient({ baseUrl: `http://127.0.0.1:${port}` })
    try {
      const health = await fetch(`http://127.0.0.1:${port}/healthz`).then(r => r.json() as Promise<{ ok: boolean }>)
      expect(health.ok).toBe(true)
      await client.createProject('mesh', { displayName: 'Mesh', description: 'demo' })
      const leaseA = await client.register({
        project: 'mesh', agentId: 'a', cwd: '/w', pid: 7, caps: ['shell'], sessionId: 's-a', displayName: 'A',
      })
      expect(leaseA.leaseToken).not.toBe('')
      const leaseB = await client.register({ project: 'mesh', agentId: 'b', cwd: '/w', pid: 8 })
      expect((await client.listMembers('mesh')).map(m => m.agentId)).toEqual(['a', 'b'])
      expect((await client.listProjects())[0]!.name).toBe('mesh')
      const sent = await client.send({
        msgId: 'm1', project: 'mesh', from: 'a', to: 'b', text: 'hi', replyTo: 'r0', replyToRef: 'b:0',
      })
      expect(sent.messageRef).toBe('b:1')
      expect(sent.replyTo).toBe('r0')
      expect(sent.replyToRef).toBe('b:0')
      const batch = await client.readInbox('mesh', 'b', 0)
      expect(batch.envelopes[0]!.text).toBe('hi')
      const acked = await client.ack('mesh', 'b', ['m1'])
      expect(acked.acknowledgments[0]!.status).toBe('acknowledged')
      const senderInbox = await client.readInbox('mesh', 'a')
      expect(senderInbox.envelopes[0]!.kind).toBe('delivery_receipt')
      // Unregistering a with b's token fails; its own token works.
      await expect(client.unregister('mesh', 'a', leaseB.leaseToken)).rejects.toThrow(/lease/)
      expect(await client.unregister('mesh', 'a', leaseA.leaseToken)).toBe(true)
      await expect(client.deleteProject('mesh')).resolves.toBe(true)
    } finally {
      await server.close()
      // Closing twice is idempotent.
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('round-trips bindings over HTTP', async () => {
    const { registry, inbox, ctx } = await harness()
    const server = new A2aHubServer({ port: 0, registry, inbox })
    const port = await server.listen()
    const client = new A2aHubClient({ baseUrl: `http://127.0.0.1:${port}` })
    try {
      await client.createProject('mesh')
      const lease = await client.register({
        project: 'mesh', agentId: 'worker', cwd: '/w', pid: 7, sessionId: 's-1',
      })
      expect((await client.listBindings('mesh')).map(b => b.hubAgentId)).toEqual(['worker'])
      expect((await client.listBindings('mesh'))[0]!.lastSessionId).toBe('s-1')
      expect(await client.resolveBinding('mesh', 's-1')).toBe('worker')
      expect(await client.resolveBinding('mesh', 'stranger')).toBeUndefined()
      const renamed = await client.renameBinding('mesh', 'worker', 'Worker Display')
      expect(renamed.displayName).toBe('Worker Display')
      await expect(client.renameBinding('mesh', 'ghost', 'X')).rejects.toThrow(/unknown binding/)
      await client.unregister('mesh', 'worker', lease.leaseToken)
      expect(await client.deleteBinding('mesh', 'worker')).toBe(true)
      expect(await client.deleteBinding('mesh', 'worker')).toBe(false)
      expect(await client.listBindings('mesh')).toHaveLength(0)
    } finally {
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('fails loud on unknown routes, bad JSON, and hub-side errors', async () => {
    const { registry, inbox, ctx } = await harness()
    const server = new A2aHubServer({ port: 0, registry, inbox })
    const port = await server.listen()
    const base = `http://127.0.0.1:${port}`
    try {
      const unknown = await fetch(`${base}/api/nope`, { method: 'POST', body: '{}' }).then(r => r.json() as Promise<{ error: { code: string } }>)
      expect(unknown.error.code).toBe('not-found')
      const getRoute = await fetch(`${base}/api/projects.list`).then(r => r.json() as Promise<{ error: { code: string } }>)
      expect(getRoute.error.code).toBe('not-found')
      const emptyBody = await fetch(`${base}/api/projects.list`, { method: 'POST' }).then(r => r.json() as Promise<{ result: { projects: unknown[] } }>)
      expect(emptyBody.result.projects).toEqual([])
      // Oversized bodies are refused: the server destroys the connection
      // mid-body, so the client either reads the wire error or sees the
      // transport die (EPIPE) — both are the refusal working.
      try {
        const tooLarge = await fetch(`${base}/api/projects.list`, {
          method: 'POST',
          body: JSON.stringify({ pad: 'x'.repeat(3 * 1024 * 1024) }),
        }).then(r => r.json() as Promise<{ error: { code: string } }>)
        expect(tooLarge.error.code).toBe('A2A_BAD_REQUEST')
      } catch {
        // transport-level refusal (EPIPE): acceptable
      }
      const badJson = await fetch(`${base}/api/projects.list`, { method: 'POST', body: '{' }).then(r => r.json() as Promise<{ error: { code: string } }>)
      expect(badJson.error.code).toBe('bad-json')
      const missing = await fetch(`${base}/api/projects.create`, {
        method: 'POST',
        body: JSON.stringify({}),
      }).then(r => r.json() as Promise<{ error: { code: string } }>)
      expect(missing.error.code).toBe('A2A_BAD_REQUEST')
      const badName = await fetch(`${base}/api/projects.create`, {
        method: 'POST',
        body: JSON.stringify({ name: 'a/b' }),
      }).then(r => r.json() as Promise<{ error: { code: string } }>)
      expect(badName.error.code).toBe('A2A_BAD_REQUEST')
      const badPid = await fetch(`${base}/api/members.register`, {
        method: 'POST',
        body: JSON.stringify({ project: 'mesh', agentId: 'a', cwd: '/w', pid: 'x' }),
      }).then(r => r.json() as Promise<{ error: { code: string } }>)
      expect(badPid.error.code).toBe('A2A_BAD_REQUEST')
      const badCaps = await fetch(`${base}/api/members.register`, {
        method: 'POST',
        body: JSON.stringify({ project: 'mesh', agentId: 'a', cwd: '/w', pid: 1, caps: 'x' }),
      }).then(r => r.json() as Promise<{ error: { code: string } }>)
      expect(badCaps.error.code).toBe('A2A_BAD_REQUEST')
      const badAll = await fetch(`${base}/api/members.list`, {
        method: 'POST',
        body: JSON.stringify({ project: 'mesh', all: 'x' }),
      }).then(r => r.json() as Promise<{ error: { code: string } }>)
      expect(badAll.error.code).toBe('A2A_BAD_REQUEST')
      const badCursor = await fetch(`${base}/api/inbox.read`, {
        method: 'POST',
        body: JSON.stringify({ project: 'mesh', recipient: 'a', cursor: 'x' }),
      }).then(r => r.json() as Promise<{ error: { code: string } }>)
      expect(badCursor.error.code).toBe('A2A_BAD_REQUEST')
      const badDisplay = await fetch(`${base}/api/projects.create`, {
        method: 'POST',
        body: JSON.stringify({ name: 'mesh', displayName: 123 }),
      }).then(r => r.json() as Promise<{ error: { code: string } }>)
      expect(badDisplay.error.code).toBe('A2A_BAD_REQUEST')
      const noDraft = await fetch(`${base}/api/messages.send`, {
        method: 'POST',
        body: JSON.stringify({}),
      }).then(r => r.json() as Promise<{ error: { code: string } }>)
      expect(noDraft.error.code).toBe('A2A_BAD_REQUEST')
      const badExpectReply = await fetch(`${base}/api/messages.send`, {
        method: 'POST',
        body: JSON.stringify({ draft: { msgId: 'm1', project: 'mesh', from: 'a', to: 'b', text: 'hi', expectReply: 'yes' } }),
      }).then(r => r.json() as Promise<{ error: { code: string } }>)
      expect(badExpectReply.error.code).toBe('A2A_BAD_REQUEST')
      const noCursor = await fetch(`${base}/api/inbox.read`, {
        method: 'POST',
        body: JSON.stringify({ project: 'mesh', recipient: 'a' }),
      }).then(r => r.json() as Promise<{ result: { batch: { cursor: number } } }>)
      expect(noCursor.result.batch.cursor).toBe(0)
      const conflict = await clientError(
        () => new A2aHubClient({ baseUrl: base }).send({ msgId: 'x', project: 'ghost', from: 'a', to: 'b', text: 'hi' }),
      )
      expect(conflict).toMatch(/unknown project|invalid/i)
    } finally {
      await server.close()
      await ctx.fiber.dispose()
    }
  })

  it('walks up the port range on EADDRINUSE and fails when exhausted', async () => {
    const { registry, inbox, ctx } = await harness()
    // Occupy one port, then let the hub walk past it to a free neighbor.
    const blocker = createServer()
    await new Promise<void>(resolve => blocker.listen(0, '127.0.0.1', resolve))
    const blockedPort = (blocker.address() as { port: number }).port
    try {
      const server = new A2aHubServer({ port: blockedPort, maxPort: blockedPort + 2, registry, inbox })
      const port = await server.listen()
      expect(port).toBeGreaterThan(blockedPort)
      const health = await fetch(`http://127.0.0.1:${port}/healthz`).then(r => r.json() as Promise<{ ok: boolean }>)
      expect(health.ok).toBe(true)
      await server.close()

      // A range that is fully occupied fails loud instead of hanging.
      const second = new A2aHubServer({ port: blockedPort, maxPort: blockedPort, registry, inbox })
      await expect(second.listen()).rejects.toThrow(/EADDRINUSE/)
    } finally {
      await new Promise<void>(resolve => blocker.close(() => { resolve() }))
      await ctx.fiber.dispose()
    }
  })

  it('rejects a maxPort below the bind port', async () => {
    const { registry, inbox, ctx } = await harness()
    expect(() => new A2aHubServer({ port: 5000, maxPort: 4999, registry, inbox })).toThrow(/maxPort/)
    await ctx.fiber.dispose()
  })
})

it('maps a route programming error to internal', async () => {
  const { ctx } = await harness()
  let calls = 0
  const throwing = {
    createProject: async () => {
      calls += 1
      if (calls === 1) throw new Error('boom-err')
      throw 'boom-str'
    },
  } as unknown as A2aHubRegistry
  const server = new A2aHubServer({ port: 0, registry: throwing, inbox: {} as never })
  const port = await server.listen()
  try {
    const call = () => fetch(`http://127.0.0.1:${port}/api/projects.create`, {
      method: 'POST',
      body: JSON.stringify({ name: 'mesh' }),
    }).then(r => r.json() as Promise<{ error: { code: string; message: string } }>)
    expect((await call()).error).toEqual({ code: 'internal', message: 'boom-err' })
    expect((await call()).error).toEqual({ code: 'internal', message: 'boom-str' })
  } finally {
    await server.close()
    await ctx.fiber.dispose()
  }
})

it('client failure paths: timeout, HTTP status, and missing result', async () => {
  const { ctx } = await harness()
  // A bare server that answers slowly / wrongly, exercising the client's
  // transport guards without the hub routes.
  const { createServer } = await import('node:http')
  const slow = createServer((_req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    }, 200)
  })
  await new Promise<void>(resolve => slow.listen(0, '127.0.0.1', resolve))
  const address = slow.address() as { port: number }
  const base = `http://127.0.0.1:${address.port}`
  try {
    const impatient = new A2aHubClient({ baseUrl: base, timeoutMs: 20 })
    await expect(impatient.listProjects()).rejects.toThrow(/timed out/)
    const statusServer = createServer((_req, res) => {
      res.writeHead(500)
      res.end()
    })
    await new Promise<void>(resolve => statusServer.listen(0, '127.0.0.1', resolve))
    const statusAddress = statusServer.address() as { port: number }
    try {
      const statusClient = new A2aHubClient({ baseUrl: `http://127.0.0.1:${statusAddress.port}` })
      await expect(statusClient.listProjects()).rejects.toThrow(/HTTP 500/)
    } finally {
      await new Promise<void>(resolve => statusServer.close(() =>{  resolve() }))
    }
    const emptyClient = new A2aHubClient({ baseUrl: base })
    await expect(emptyClient.listProjects()).rejects.toThrow(/without a result/)
  } finally {
    await new Promise<void>(resolve => slow.close(() =>{  resolve() }))
    await ctx.fiber.dispose()
  }
})

it('reports non-abort transport failures', async () => {
  const client = new A2aHubClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000 })
  await expect(client.listProjects()).rejects.toThrow(/hub request failed/)
})

it('heartbeat keeps a membership alive over the wire', async () => {
  const { registry, inbox, ctx } = await harness()
  const server = new A2aHubServer({ port: 0, registry, inbox })
  const port = await server.listen()
  const client = new A2aHubClient({ baseUrl: `http://127.0.0.1:${port}` })
  try {
    await client.createProject('mesh')
    const lease = await client.register({ project: 'mesh', agentId: 'a', cwd: '/w', pid: 1 })
    const member = await client.heartbeat('mesh', 'a', lease.leaseToken)
    expect(member.status).toBe('online')
    await expect(client.heartbeat('mesh', 'a', 'wrong')).rejects.toThrow(/lease/)
  } finally {
    await server.close()
    await ctx.fiber.dispose()
  }
})

/** Await one client call and return its error message. */
async function clientError(call: () => Promise<unknown>): Promise<string> {
  try {
    await call()
    throw new Error('expected the call to fail')
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}
