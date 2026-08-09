/**
 * Connection-graph projection of the mesh: the wire view the host gateway
 * serves to the web A2A page. Pure function over {@link A2aMember} —
 * cordis-free so the browser half can type-share it without loading the
 * host plugin.
 * @module @dpskh/a2a/view
 */

import type { A2aMember } from './hub/types.ts'

/** Wire view of one mesh member for the connection graph. */
export interface A2aPeerView {
  /** Registry key: the member's agent id. */
  readonly id: string
  /** Member name (agent id, or display name when set). */
  readonly name: string
  /** Transport badge: mesh members always ride the hub. */
  readonly transport: 'hub'
  /** Display target: the hub project the member belongs to. */
  readonly target: string
  /** Derived liveness of the member. */
  readonly status: A2aMember['status']
  /** Capability flags the member registered with. */
  readonly caps: readonly string[]
  /** Last real mesh activity (send/ack), for the busy animation. */
  readonly lastActivityAt?: number
  /** Last outbound send, for the delivery animation. */
  readonly lastSendAt?: number
  /** Recipient of the last send, for the delivery animation. */
  readonly lastSendTo?: string
}

/**
 * Project one member to its connection-graph view.
 * @param member - the registered member.
 * @returns the wire view.
 */
export function peerView(member: A2aMember): A2aPeerView {
  return {
    id: member.agentId,
    name: member.displayName ?? member.agentId,
    transport: 'hub',
    target: member.project,
    status: member.status,
    caps: member.caps,
    ...(member.lastActivityAt === undefined ? {} : { lastActivityAt: member.lastActivityAt }),
    ...(member.lastSendAt === undefined ? {} : { lastSendAt: member.lastSendAt }),
    ...(member.lastSendTo === undefined ? {} : { lastSendTo: member.lastSendTo }),
  }
}
