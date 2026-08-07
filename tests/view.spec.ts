/**
 * Connection-graph projection: explicit transports map 1:1, a legacy peer
 * without one falls back to its card-url scheme, local peers expose the
 * in-process agent id, http peers expose host:port, and a malformed http
 * endpoint stays visible instead of failing the listing.
 */

import { describe, expect, it } from 'vitest'
import { A2aPeerId } from '../src/brand.ts'
import { peerView } from '../src/view.ts'
import type { A2aPeer } from '../src/types.ts'

function peer(overrides: Partial<A2aPeer> & Pick<A2aPeer, 'cardUrl'>): A2aPeer {
  return {
    id: A2aPeerId('peer-1'),
    name: 'tarkio',
    ...overrides,
  }
}

describe('peerView', () => {
  it('projects a local peer to its in-process agent id', () => {
    expect(peerView(peer({ cardUrl: 'dsh-local://main', transport: 'local' }))).toEqual({
      id: 'peer-1',
      name: 'tarkio',
      transport: 'local',
      target: 'main',
    })
  })

  it('projects an http peer to its endpoint host:port', () => {
    expect(peerView(peer({ cardUrl: 'http://127.0.0.1:4319/', transport: 'http' }))).toEqual({
      id: 'peer-1',
      name: 'tarkio',
      transport: 'http',
      target: '127.0.0.1:4319',
    })
  })

  it('derives the transport from the card-url scheme when it is not explicit', () => {
    expect(peerView(peer({ cardUrl: 'dsh-local://main' })).transport).toBe('local')
    expect(peerView(peer({ cardUrl: 'https://agent.example.com' })).transport).toBe('http')
  })

  it('keeps a malformed http endpoint visible as the raw card url', () => {
    expect(peerView(peer({ cardUrl: 'not a url', transport: 'http' }))).toEqual({
      id: 'peer-1',
      name: 'tarkio',
      transport: 'http',
      target: 'not a url',
    })
  })
})
