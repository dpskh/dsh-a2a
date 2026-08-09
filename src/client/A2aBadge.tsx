/**
 * A2A identity badge on `conversation.input.left`: the session's current
 * register name with a live status dot (the same breath/pulse animation
 * language as the A2A tab), toggling the settings panel. The identity is
 * resolved from the hub (bindings reversed by this session id, live status
 * from the peer list) and shared through the session store. The panel
 * itself floats in the input overlay — the badge never widens the input.
 */

import { useCallback, useEffect, useState } from 'react'
import type { PropsLocale, PropsRuntime, PropsStore, InjectFace } from '@deepseek-ai/dsh-client-ui-slots'
import type { A2aViewInjected } from './A2aView.tsx'
import type { A2aSessionState } from './stores.ts'
import type { createA2aSessionStore } from './stores.ts'
import css from './A2aBadge.module.css'

type BadgeProps =
  & PropsRuntime<'conversation.input.left'>
  & InjectFace<A2aViewInjected>
  & PropsStore<ReturnType<typeof createA2aSessionStore>>
  & PropsLocale<'a2a'>

/** Resolve this session's identity from the wire and share it. */
function resolveIdentity(
  sessionId: string,
  peers: readonly { id: string; status: 'online' | 'stale' | 'offline'; lastActivityAt?: number }[],
  bindings: readonly { hubAgentId: string; lastSessionId?: string }[],
): { registerName: string | null; status: A2aSessionState['status']; lastActivityAt?: number } {
  const binding = bindings.find(candidate => candidate.lastSessionId === sessionId)
  if (binding === undefined) return { registerName: null, status: 'unset' }
  const peer = peers.find(candidate => candidate.id === binding.hubAgentId)
  if (peer === undefined) return { registerName: binding.hubAgentId, status: 'offline' }
  return {
    registerName: binding.hubAgentId,
    status: peer.status,
    ...(peer.lastActivityAt === undefined ? {} : { lastActivityAt: peer.lastActivityAt }),
  }
}

export function A2aBadge({
  sessionId, api, useStore, actions, t,
}: BadgeProps) {
  const [error, setError] = useState(false)
  const { panelOpen, registerName, status, lastActivityAt } = useStore(state => state)

  const refresh = useCallback(async () => {
    const [peersResponse, bindingsResponse] = await Promise.all([
      api.a2a.listPeers({ sessionId }),
      api.a2a.bindingsList({}),
    ])
    if (!peersResponse.result.ok || !bindingsResponse.result.ok) {
      setError(true)
      return
    }
    setError(false)
    actions.setIdentity(resolveIdentity(sessionId, peersResponse.result.value.peers, bindingsResponse.result.value.bindings))
  }, [api, sessionId, actions])

  useEffect(() => {
    void refresh()
  }, [refresh])

  /** Toggle the panel and re-resolve the identity on the way out. */
  const toggle = useCallback(() => {
    actions.togglePanel()
    void refresh()
  }, [actions, refresh])

  const active = status === 'online' && lastActivityAt !== undefined && lastActivityAt > Date.now() - 10_000
  const label = registerName === null ? t('badge.unset') : registerName
  return (
    <button
      type="button"
      className={`${css.badge} ${panelOpen ? css.open : ''}`}
      onClick={toggle}
      title={t('badge.title')}
    >
      {/* v8 ignore start -- defensive: every store status has a class */}
      <span
        className={`${css.dot} ${css[`dot${status}`] ?? ''} ${status === 'online' ? (active ? css.dotActive : css.dotIdle) : ''}`}
        aria-hidden="true"
      />
      {/* v8 ignore stop */}
      <span className={css.name}>{label}</span>
      {error && <span className={css.errorDot} aria-hidden="true" />}
    </button>
  )
}
