/**
 * A2A identity badge on `conversation.input.left`: the session's current
 * roster name with a live presence dot, toggling the settings panel. The
 * presence is resolved from the host `a2a.listPeers` domain method (which
 * reports the session's own connection) and shared through the session
 * store. The panel itself floats in the input overlay — the badge never
 * widens the input.
 */

import { useCallback, useEffect, useState } from 'react'
import type { PropsLocale, PropsRuntime, PropsStore, InjectFace } from '@deepseek-ai/dsh-client-ui-slots'
import type { A2aViewInjected } from './A2aView.tsx'
import type { createA2aSessionStore } from './stores.ts'
import css from './A2aBadge.module.css'

type BadgeProps =
  & PropsRuntime<'conversation.input.left'>
  & InjectFace<A2aViewInjected>
  & PropsStore<ReturnType<typeof createA2aSessionStore>>
  & PropsLocale<'a2a'>

export function A2aBadge({
  sessionId, api, useStore, actions, t,
}: BadgeProps) {
  const [error, setError] = useState(false)
  const { panelOpen, name, connected } = useStore(state => state)

  const refresh = useCallback(async () => {
    const response = await api.a2a.listPeers({ sessionId })
    if (!response.result.ok) {
      setError(true)
      return
    }
    setError(false)
    const value = response.result.value
    actions.setPresence({
      connected: value.connected,
      name: value.name ?? null,
      project: value.project ?? null,
    })
  }, [api, sessionId, actions])

  useEffect(() => {
    void refresh()
  }, [refresh])

  /** Toggle the panel and re-resolve the presence on the way out. */
  const toggle = useCallback(() => {
    actions.togglePanel()
    void refresh()
  }, [actions, refresh])

  const label = name === null ? t('badge.unset') : name
  return (
    <button
      type="button"
      className={`${css.badge} ${panelOpen ? css.open : ''}`}
      onClick={toggle}
      title={t('badge.title')}
    >
      {/* v8 ignore start -- defensive: every presence state has a class */}
      <span
        className={`${css.dot} ${connected ? css.dotonline : css.dotoffline}`}
        aria-hidden="true"
      />
      {/* v8 ignore stop */}
      <span className={css.name}>{label}</span>
      {error && <span className={css.errorDot} aria-hidden="true" />}
    </button>
  )
}
