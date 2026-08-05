import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import {
  A2aPeersService,
  A2aPeerId,
  type A2aPeer,
} from '../src/index.ts'
import * as A2aInvariant from '../src/invariant.ts'
import InvariantService from '@deepseek-ai/dsh-invariants'

function makePeer(id: string, overrides: Partial<A2aPeer> = {}): A2aPeer {
  return {
    id: A2aPeerId(id),
    name: `peer-${id}`,
    cardUrl: `https://agent.example/${id}/.well-known/agent-card.json`,
    ...overrides,
  }
}

async function setup(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(A2aPeersService)
  await ctx.plugin(InvariantService)
  await ctx.plugin(A2aInvariant)
  return ctx
}

describe('a2a invariants', () => {
  it('accepts peer lifecycle pairs emitted by the registry', async () => {
    const ctx = await setup()
    const dispose = ctx.a2aPeers.registerPeer(makePeer('p1'))
    dispose()
  })

  it('rejects peers with empty identity fields', async () => {
    const ctx = await setup()
    expect(() => { ctx.emit('a2a/peer-added', makePeer('p1', { id: A2aPeerId('') })) })
      .toThrow(/non-empty id, name, and cardUrl/)
    expect(() => { ctx.emit('a2a/peer-added', makePeer('p1', { name: '' })) })
      .toThrow(/non-empty id, name, and cardUrl/)
    expect(() => { ctx.emit('a2a/peer-added', makePeer('p1', { cardUrl: '' })) })
      .toThrow(/non-empty id, name, and cardUrl/)
  })

  it('rejects repeated peer adds', async () => {
    const ctx = await setup()
    ctx.emit('a2a/peer-added', makePeer('p1'))
    expect(() => { ctx.emit('a2a/peer-added', makePeer('p1')) })
      .toThrow(/repeated peer id/)
  })

  it('rejects removals of unknown peers', async () => {
    const ctx = await setup()
    expect(() => { ctx.emit('a2a/peer-removed', A2aPeerId('missing')) })
      .toThrow(/unknown peer id/)
  })
})
