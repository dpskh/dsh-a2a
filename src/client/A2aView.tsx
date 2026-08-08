/**
 * A2A connection-graph view: this session at the center, every registered
 * peer arranged around it, and one SVG edge per link with a manual
 * disconnect action on each peer node. Data and verbs ride the host a2a
 * domain (`a2a.listPeers` / `a2a.disconnect`) through the shared api
 * client; the view is a pure consumer of the slot — no service, no host
 * import beyond the inline-safe client seam.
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

/** One mesh member as the graph renders it. */
interface MemberNode {
  readonly id: string
  readonly name: string
  readonly project: string
  readonly status: A2aPeerView['status']
  readonly caps: readonly string[]
}

/** Center of the graph in percent-of-container coordinates (the SVG viewBox). */
const CENTER_X = 50
const CENTER_Y = 50
/** Ellipse radii (percent) on which peer nodes sit around the center. */
const ORBIT_X = 41
const ORBIT_Y = 43

/**
 * One peer's node position on the orbit, starting above the center and
 * spreading clockwise evenly.
 * @param index - the peer's index.
 * @param count - the number of peers.
 * @returns the percent coordinates of the node center.
 */
function peerPosition(index: number, count: number): { x: number; y: number } {
  const angle = (index / count) * Math.PI * 2 - Math.PI / 2
  return {
    x: CENTER_X + Math.cos(angle) * ORBIT_X,
    y: CENTER_Y + Math.sin(angle) * ORBIT_Y,
  }
}

export function A2aView({
  sessionId, api, t,
}: ConvViewProps & InjectFace<A2aViewInjected> & PropsLocale<'a2a'>) {
  const [joined, setJoined] = useState(false)
  const [project, setProject] = useState<string | undefined>(undefined)
  const [members, setMembers] = useState<readonly MemberNode[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    const response = await api.a2a.listPeers({ sessionId })
    if (!response.result.ok) {
      setError(response.result.error.message)
      return
    }
    setError(null)
    setJoined(response.result.value.joined)
    setProject(response.result.value.project)
    setMembers(response.result.value.peers.map(peer => ({
      id: peer.id,
      name: peer.name,
      project: peer.target,
      status: peer.status,
      caps: peer.caps,
    })))
    setLoaded(true)
  }, [api, sessionId])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const leave = useCallback(async () => {
    const response = await api.a2a.disconnect({ sessionId })
    if (!response.result.ok) {
      setError(response.result.error.message)
      return
    }
    setError(null)
    setJoined(false)
    setMembers([])
  }, [api, sessionId])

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
        : !joined
          ? <div className={css.placeholder}>{t('view.empty')}</div>
          : members.length === 0
            ? (
              <div className={css.graph}>
                <div className={css.center}>
                  <span className={css.centerLabel}>{t('view.self')}</span>
                  {/* v8 ignore start -- defensive: joined listings always carry the project */}
                  <span className={css.centerId} title={project}>{project ?? sessionId}</span>
                  {/* v8 ignore stop */}
                </div>
              </div>
            )
            : (
              <div className={css.graph}>
                <svg
                  className={css.edges}
                  viewBox="0 0 100 100"
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  {members.map((member, index) => {
                    const { x, y } = peerPosition(index, members.length)
                    return (
                      <line
                        key={member.id}
                        x1={CENTER_X}
                        y1={CENTER_Y}
                        x2={x}
                        y2={y}
                      />
                    )
                  })}
                </svg>
                <div className={css.center}>
                  <span className={css.centerLabel}>{t('view.self')}</span>
                  {/* v8 ignore start -- defensive: joined listings always carry the project */}
                  <span className={css.centerId} title={project}>{project ?? sessionId}</span>
                  {/* v8 ignore stop */}
                </div>
                {members.map((member, index) => {
                  const { x, y } = peerPosition(index, members.length)
                  return (
                    <div
                      key={member.id}
                      className={css.peer}
                      style={{ left: `${x}%`, top: `${y}%` }}
                    >
                      <div className={css.peerCard}>
                        {/* v8 ignore start -- defensive: every wire status has a class */}
                        <span className={`${css.badge} ${css[`status${member.status}`] ?? ''}`}>
                          {member.status}
                        </span>
                        {/* v8 ignore stop */}
                        <span className={css.peerName}>{member.name}</span>
                        <span className={css.peerTarget} title={member.caps.join(',')}>
                          {member.caps.join(',') || '-'}
                        </span>
                        <button
                          type="button"
                          className={css.disconnect}
                          onClick={() => { void leave() }}
                        >
                          {t('view.disconnect')}
                        </button>
                      </div>
                    </div>
                  )
                })}
                <button
                  type="button"
                  className={css.leave}
                  onClick={() => { void leave() }}
                >
                  {t('view.leave')}
                </button>
              </div>
            )}
    </div>
  )
}
