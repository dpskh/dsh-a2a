/**
 * Package-owned invariant companion for `@dpskh/a2a`.
 * @module @dpskh/a2a/invariant
 */

/* jscpd:ignore-start */
import type { Context } from 'cordis'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type { A2aPeer } from './types.ts'
import type { A2aPeerId } from './brand.ts'

const PACKAGE_NAME = '@dpskh/a2a'

/** Cordis companion plugin name. */
export const name = 'a2a-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/** Assert that a peer event payload satisfies the registry contract. */
function validatePeer(peer: A2aPeer, fail: InvariantFailure): void {
  if (peer.id.length === 0 || peer.name.length === 0 || peer.cardUrl.length === 0) {
    fail('a2a peers must carry non-empty id, name, and cardUrl')
  }
}

/**
 * Assert the peer event stream stays consistent with the registry contract:
 * every `a2a/peer-added` advertises a well-formed, previously unknown id, and
 * every `a2a/peer-removed` retires an advertised id exactly once.
 */
const install: InvariantInstaller = (ctx: Context, fail: InvariantFailure) => {
  const peerIds = new Set<string>()
  ctx.on('a2a/peer-added', (peer) => {
    validatePeer(peer, fail)
    if (peerIds.has(peer.id)) fail(`a2a/peer-added repeated peer id ${JSON.stringify(peer.id)}`)
    peerIds.add(peer.id)
  }, { global: true })
  ctx.on('a2a/peer-removed', (id: A2aPeerId) => {
    if (!peerIds.has(id)) fail(`a2a/peer-removed names unknown peer id ${JSON.stringify(id)}`)
    peerIds.delete(id)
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
