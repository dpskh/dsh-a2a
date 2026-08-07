/**
 * a2a invariant companion: the mesh-changed stream must stay well-formed.
 */

import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import InvariantService from '@deepseek-ai/dsh-invariants'
import * as A2aInvariant from '../src/invariant.ts'

async function setup(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(InvariantService)
  await ctx.plugin(A2aInvariant)
  return ctx
}

describe('a2a invariants', () => {
  it('accepts join/leave lifecycle pairs per membership', async () => {
    const ctx = await setup()
    ctx.emit('a2a/mesh-changed', { project: 'mesh', agentId: 'a', joined: true })
    ctx.emit('a2a/mesh-changed', { project: 'mesh', agentId: 'a', joined: false })
    ctx.emit('a2a/mesh-changed', { project: 'mesh', agentId: 'b', joined: true })
    ctx.emit('a2a/mesh-changed', { project: 'mesh', agentId: 'b', joined: false })
    await ctx.fiber.dispose()
  })

  it('rejects empty identity fields', async () => {
    const ctx = await setup()
    expect(() => {
      ctx.emit('a2a/mesh-changed', { project: '', agentId: 'a', joined: true })
    }).toThrow(/non-empty project and agentId/)
    expect(() => {
      ctx.emit('a2a/mesh-changed', { project: 'mesh', agentId: '', joined: true })
    }).toThrow(/non-empty project and agentId/)
    await ctx.fiber.dispose()
  })

  it('rejects repeated join or leave states', async () => {
    const ctx = await setup()
    expect(() => {
      ctx.emit('a2a/mesh-changed', { project: 'mesh', agentId: 'a', joined: true })
      ctx.emit('a2a/mesh-changed', { project: 'mesh', agentId: 'a', joined: true })
    }).toThrow(/repeated join/)
    expect(() => {
      ctx.emit('a2a/mesh-changed', { project: 'mesh', agentId: 'b', joined: true })
      ctx.emit('a2a/mesh-changed', { project: 'mesh', agentId: 'b', joined: false })
      ctx.emit('a2a/mesh-changed', { project: 'mesh', agentId: 'b', joined: false })
    }).toThrow(/repeated leave/)
    await ctx.fiber.dispose()
  })
})
