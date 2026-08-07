/**
 * Connection-graph projection of mesh members.
 */

import { describe, expect, it } from 'vitest'
import { peerView } from '../src/view.ts'
import type { A2aMember } from '../src/hub/types.ts'

function member(overrides: Partial<A2aMember> = {}): A2aMember {
  return {
    agentId: 'agent-a',
    project: 'mesh',
    cwd: '/w',
    pid: 1,
    caps: [],
    joinedAt: 0,
    lastSeenAt: 0,
    status: 'online',
    ...overrides,
  }
}

describe('peerView', () => {
  it('projects a member with display name and caps', () => {
    expect(peerView(member({ displayName: 'Agent A', caps: ['shell'], status: 'stale' }))).toEqual({
      id: 'agent-a',
      name: 'Agent A',
      transport: 'hub',
      target: 'mesh',
      status: 'stale',
      caps: ['shell'],
    })
  })

  it('falls back to the agent id as the display name', () => {
    expect(peerView(member()).name).toBe('agent-a')
  })
})
