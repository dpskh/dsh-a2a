/**
 * Connection-graph projection of the peer registry: the wire view the host
 * gateway serves to the web A2A page. Pure function over {@link A2aPeer} —
 * cordis-free so the browser half can type-share it without loading the
 * host plugin.
 * @module @dpskh/a2a/view
 */

import { A2A_LOCAL_CARD_PREFIX } from './constants.ts'
import type { A2aPeer, A2aPeerTransport } from './types.ts'

/** Wire view of one registered peer for the connection graph. */
export interface A2aPeerView {
  /** Registry key of the peer. */
  readonly id: string
  /** Human-readable peer name surfaced to tool consumers. */
  readonly name: string
  /** Transport the peer routes through (`local` = in-process, `http` = remote). */
  readonly transport: A2aPeerTransport
  /** Display target: local agent id after `dsh-local://`, else the endpoint host:port. */
  readonly target: string
}

/**
 * Project one registered peer to its connection-graph view. Transport is
 * explicit on command-registered peers; a legacy peer without one falls back
 * to its card-url scheme, mirroring the client transport's auto-selection.
 * @param peer - the registered peer.
 * @returns the wire view.
 */
export function peerView(peer: A2aPeer): A2aPeerView {
  const transport = peer.transport ?? (peer.cardUrl.startsWith(A2A_LOCAL_CARD_PREFIX) ? 'local' : 'http')
  return {
    id: peer.id,
    name: peer.name,
    transport,
    target: transport === 'local'
      ? peer.cardUrl.slice(A2A_LOCAL_CARD_PREFIX.length)
      : httpTarget(peer.cardUrl),
  }
}

/**
 * Read the display host:port off an http peer's card url.
 * @param cardUrl - the http agent-card endpoint.
 * @returns the url's host (with port), or the raw url when it does not parse
 * (a malformed endpoint stays visible in the graph instead of failing the
 * whole listing).
 */
function httpTarget(cardUrl: string): string {
  try {
    return new URL(cardUrl).host
  } catch {
    return cardUrl
  }
}
