/**
 * A2A connection-graph view: this session at the center, every registered
 * peer on the right, and one manual disconnect action per peer. Data and
 * verbs ride the host a2a domain (`a2a.listPeers` / `a2a.disconnect`)
 * through the shared api client; the view is a pure consumer of the slot —
 * no service, no host import beyond the inline-safe client seam.
 */

import { useCallback, useEffect, useState } from 'react'
import type { ConvViewProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { IApiClient } from '@deepseek-ai/dsh-host-apiproxy/client'
// Type-only: the wire view shape, from the a2a package's cordis-free view
// outlet (erased before the bundle purity gate).
import type { A2aPeerView } from '@dpskh/a2a/view'
import css from './A2aView.module.css'

/** Business face injected into the A2A view: the shared api client. */
export interface A2aViewInjected {
  readonly api: IApiClient
}

export function A2aView({
  sessionId, api, t,
}: ConvViewProps & InjectFace<A2aViewInjected> & PropsLocale<'a2a'>) {
  const [peers, setPeers] = useState<readonly A2aPeerView[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    const response = await api.a2a.listPeers({})
    if (!response.result.ok) {
      setError(response.result.error.message)
      return
    }
    setError(null)
    setPeers(response.result.value.peers)
    setLoaded(true)
  }, [api])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const disconnect = useCallback(async (id: string) => {
    const response = await api.a2a.disconnect({ id })
    if (!response.result.ok) {
      setError(response.result.error.message)
      return
    }
    setError(null)
    setPeers(current => current.filter(peer => peer.id !== id))
  }, [api])

  return (
    <div className={css.root}>
      <div className={css.header}>
        <span className={css.title}>{t('view.title')}</span>
        <button type="button" className={css.refresh} onClick={() => { void refresh() }}>
          {t('view.refresh')}
        </button>
      </div>
      {error !== null && <div className={css.error}>{error}</div>}
      {!loaded
        ? <div className={css.placeholder}>{t('view.loading')}</div>
        : peers.length === 0
          ? <div className={css.placeholder}>{t('view.empty')}</div>
          : (
            <div className={css.graph}>
              <div className={css.spine} aria-hidden="true" />
              <div className={css.center}>
                <span className={css.centerLabel}>{t('view.self')}</span>
                <span className={css.centerId} title={sessionId}>{sessionId}</span>
              </div>
              <ul className={css.peers}>
                {peers.map(peer => (
                  <li key={peer.id} className={css.peer}>
                    <div className={css.peerCard}>
                      <span className={css.badge}>{peer.transport}</span>
                      <span className={css.peerName}>{peer.name}</span>
                      <span className={css.peerTarget} title={peer.target}>{peer.target}</span>
                      <button
                        type="button"
                        className={css.disconnect}
                        onClick={() => { void disconnect(peer.id) }}
                      >
                        {t('view.disconnect')}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
    </div>
  )
}
