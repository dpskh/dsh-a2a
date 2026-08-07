/**
 * Package-owned invariant companion for `@dpskh/a2a`.
 * @module @dpskh/a2a/invariant
 */

/* jscpd:ignore-start */
import type { Context } from 'cordis'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@dpskh/a2a'

/** Cordis companion plugin name. */
export const name = 'a2a-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * Assert the mesh membership stream stays well-formed: every
 * `a2a/mesh-changed` carries a non-empty project and agent id, and the
 * joined state never flips twice in a row (join when joined, or leave when
 * not, both indicate a membership bookkeeping bug).
 */
const install: InvariantInstaller = (ctx: Context, fail: InvariantFailure) => {
  // Per-membership state: one process may host several memberships.
  const joined = new Map<string, boolean>()
  ctx.on('a2a/mesh-changed', (payload) => {
    if (payload.project.length === 0 || payload.agentId.length === 0) {
      fail('a2a/mesh-changed must carry non-empty project and agentId')
    }
    const key = `${payload.project}/${payload.agentId}`
    if (payload.joined === joined.get(key)) {
      fail(`a2a/mesh-changed repeated ${payload.joined ? 'join' : 'leave'} state for ${key}`)
    }
    joined.set(key, payload.joined)
  }, { global: true })
}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
/* jscpd:ignore-end */
