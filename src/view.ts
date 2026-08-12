/**
 * Connection-graph projection of the mesh: the wire view the host gateway
 * serves to the web A2A page. Pure function over {@link A2aPeer} —
 * cordis-free so the browser half can type-share it without loading the
 * host plugin. Presence is binary: a peer is either live or gone.
 * @module @dpskh/a2a/view
 */

import type { A2aPeer } from './hub/types.ts'

export { AGENT_NAME_RE, PROJECT_NAME_RE } from './hub/message-ref.ts'
/** Wire view of one mesh peer for the connection graph. */
export interface A2aPeerView {
  /** Graph node id: the presence id (unique per live connection). */
  readonly id: string
  /** Roster name of the peer. */
  readonly name: string
  /** Transport badge: mesh peers always ride the hub. */
  readonly transport: 'hub'
  /** Display target: the hub project the peer belongs to. */
  readonly target: string
  /** Derived liveness: live peers are always `online` (presence = socket). */
  readonly status: 'online'
}

/**
 * Project one peer to its connection-graph view.
 * @param peer - the present peer.
 * @param project - the peer's project.
 * @returns the wire view.
 */
export function peerView(peer: A2aPeer, project: string): A2aPeerView {
  return {
    id: peer.presenceId,
    name: peer.name,
    transport: 'hub',
    target: project,
    status: 'online',
  }
}
