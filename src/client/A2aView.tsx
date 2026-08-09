/**
 * A2A view: the register-name list plus the connection graph. The list
 * renders every persisted session↔name binding (online rows carry the live
 * member status; offline rows are the remembered names of closed sessions),
 * with inline rename and delete; the graph shows online members on the
 * orbit with offline bindings greyed out. Data and verbs ride the host a2a
 * domain (`a2a.listPeers` / `a2a.bindingsList` / `a2a.bindingsRename` /
 * `a2a.bindingsDelete` / `a2a.disconnect`) through the shared api client.
 */

import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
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

/** One binding row as the list renders it. */
interface BindingRow {
  /** Registry key: the register name (hub agent id). */
  readonly id: string
  /** Display name when the UI set one, else the register name. */
  readonly name: string
  /** Live member status when the name is occupied, else offline. */
  readonly status: A2aPeerView['status']
  /** The bound session (the one that last registered under the name). */
  readonly lastSessionId?: string
  /** Live activity of the occupying member, when online. */
  readonly lastActivityAt?: number
}

/** One hub project as the projects tab renders it. */
interface ProjectRow {
  readonly name: string
  readonly displayName?: string
  readonly createdAt: number
}

/** One in-flight delivery animation. */
interface Flight {
  readonly fromId: string
  readonly toId: string
  readonly key: number
}

/** Center of the graph in percent-of-container coordinates (the SVG viewBox). */
const CENTER_X = 50
const CENTER_Y = 50
/** Ellipse radii (percent) on which peer nodes sit around the center. */
const ORBIT_X = 41
const ORBIT_Y = 43
/** A member with activity within this window renders as actively talking. */
const ACTIVE_MS = 10_000
/** Graph refresh cadence; also drives the delivery-animation diff. */
const POLL_MS = 2_000
/** How long one delivery animation stays on screen (fly + ring + margin). */
const FLIGHT_MS = 800

/** Stable per-name accent: one of the palette entries, by name hash. */
const PALETTE = [
  'tintGreen', 'tintBlue', 'tintAmber', 'tintRed', 'tintDeepseek',
] as const

/** Pick a stable palette class for a register name. */
function tintClass(name: string): string {
  let hash = 7
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  /* v8 ignore next 1 -- defensive: the modulo always lands in the palette */
  return PALETTE[hash % PALETTE.length] ?? PALETTE[0]
}

/**
 * One node's position on the orbit, starting above the center and spreading
 * clockwise evenly.
 * @param index - the node's index.
 * @param count - the number of nodes.
 * @returns the percent coordinates of the node center.
 */
function nodePosition(index: number, count: number): { x: number; y: number } {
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
  const [peers, setPeers] = useState<readonly A2aPeerView[]>([])
  const [bindings, setBindings] = useState<readonly BindingRow[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [flight, setFlight] = useState<Flight | null>(null)
  const [tab, setTab] = useState<'connect' | 'projects'>('connect')
  const [projects, setProjects] = useState<readonly ProjectRow[]>([])
  const [newProjectName, setNewProjectName] = useState('')
  const [newProjectDisplay, setNewProjectDisplay] = useState('')
  const [creating, setCreating] = useState(false)
  /** Last observed lastSendAt per peer, for the delivery-animation diff. */
  const prevSends = useRef<Map<string, number>>(new Map())

  const refresh = useCallback(async () => {
    const [peersResponse, bindingsResponse] = await Promise.all([
      api.a2a.listPeers({ sessionId }),
      api.a2a.bindingsList({}),
    ])
    if (!peersResponse.result.ok) {
      setError(peersResponse.result.error.message)
      return
    }
    if (!bindingsResponse.result.ok) {
      setError(bindingsResponse.result.error.message)
      return
    }
    setError(null)
    setJoined(peersResponse.result.value.joined)
    setProject(peersResponse.result.value.project)
    const peersValue = peersResponse.result.value.peers
    setPeers(peersValue)
    const online = new Map(peersValue.map(peer => [peer.id, peer] as const))
    setBindings(bindingsResponse.result.value.bindings.map((binding) => {
      const peer = online.get(binding.hubAgentId)
      return {
        id: binding.hubAgentId,
        name: binding.displayName ?? binding.hubAgentId,
        status: peer?.status ?? 'offline',
        ...(binding.lastSessionId === undefined ? {} : { lastSessionId: binding.lastSessionId }),
        ...(peer?.lastActivityAt === undefined ? {} : { lastActivityAt: peer.lastActivityAt }),
      }
    }))
    // Delivery animation: a peer whose lastSendAt advanced since the last
    // poll is mid-send — fly a dot toward its last recipient.
    for (const peer of peersValue) {
      const previous = prevSends.current.get(peer.id) ?? 0
      if (peer.lastSendAt !== undefined && peer.lastSendAt > previous) {
        const key = Date.now()
        setFlight({ fromId: peer.id, toId: peer.lastSendTo ?? peer.id, key })
        setTimeout(() => {
          setFlight(current => current?.key === key ? null : current)
        }, FLIGHT_MS)
      }
      prevSends.current.set(peer.id, peer.lastSendAt ?? 0)
    }
    setLoaded(true)
  }, [api, sessionId])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // Live poll: keeps busy-ness current and feeds the animation diff.
  useEffect(() => {
    /* v8 ignore next 2 -- real-clock timer callback: the poll cadence is seconds,
       far beyond test boundaries; the covered refresh() is what it calls */
    const timer = setInterval(() => { void refresh() }, POLL_MS)
    return () => { clearInterval(timer) }
  }, [refresh])

  /** Begin inline rename for one row. */
  const beginRename = useCallback((row: BindingRow) => {
    setEditingId(row.id)
    setDraft(row.name)
    setDeletingId(null)
  }, [])

  /** Commit the inline rename, then refresh. */
  const commitRename = useCallback(async (id: string) => {
    const response = await api.a2a.bindingsRename({ hubAgentId: id, displayName: draft.trim() })
    if (!response.result.ok) {
      setError(response.result.error.message)
      return
    }
    setError(null)
    setEditingId(null)
    await refresh()
  }, [api, draft, refresh])

  /** Confirm-delete one binding, then refresh. */
  const commitDelete = useCallback(async (id: string) => {
    const response = await api.a2a.bindingsDelete({ hubAgentId: id })
    if (!response.result.ok) {
      setError(response.result.error.message)
      return
    }
    setError(null)
    setDeletingId(null)
    await refresh()
  }, [api, refresh])

  const leave = useCallback(async () => {
    const response = await api.a2a.disconnect({ sessionId })
    if (!response.result.ok) {
      setError(response.result.error.message)
      return
    }
    setError(null)
    setJoined(false)
    setPeers([])
  }, [api, sessionId])

  /** Refresh the hub project list (the projects tab). */
  const refreshProjects = useCallback(async () => {
    const response = await api.a2a.projectsList({})
    if (!response.result.ok) {
      setError(response.result.error.message)
      return
    }
    setError(null)
    setProjects(response.result.value.projects)
  }, [api])

  /** Switch tabs, loading the project list on first visit. */
  const switchTab = useCallback((next: 'connect' | 'projects') => {
    setTab(next)
    if (next === 'projects') void refreshProjects()
  }, [refreshProjects])

  /** Create one project, then refresh the list. */
  const createProject = useCallback(async () => {
    const name = newProjectName.trim()
    if (name.length === 0) {
      setError(t('projects.invalidName'))
      return
    }
    setCreating(true)
    const display = newProjectDisplay.trim()
    const response = await api.a2a.projectCreate({
      name,
      ...(display.length === 0 ? {} : { displayName: display }),
    })
    setCreating(false)
    if (!response.result.ok) {
      setError(response.result.error.message)
      return
    }
    setError(null)
    setNewProjectName('')
    setNewProjectDisplay('')
    await refreshProjects()
  }, [api, newProjectName, newProjectDisplay, refreshProjects, t])

  /** Join the configured project under this session's register name. */
  const joinProject = useCallback(async () => {
    const binding = bindings.find(candidate => candidate.lastSessionId === sessionId)
    const response = await api.a2a.join({ sessionId, as: binding?.id ?? sessionId })
    if (!response.result.ok) {
      setError(response.result.error.message)
      return
    }
    setError(null)
    await refresh()
  }, [api, sessionId, bindings, refresh])

  const onlineCount = peers.length

  /** All graph nodes: online members first, then offline bindings. */
  const allNodes = [...peers, ...bindings.filter(b => peers.every(p => p.id !== b.id))]
  /** Live-activity animation class for an online node's badge/dot. */
  const activityClass = (lastActivityAt: number | undefined): string => {
    if (lastActivityAt !== undefined && lastActivityAt > Date.now() - ACTIVE_MS) {
      /* v8 ignore next 1 -- defensive: the css module proxy answers every key */
      return css.dotActive ?? ''
    }
    /* v8 ignore next 1 -- defensive: the css module proxy answers every key */
    return css.dotIdle ?? ''
  }
  /** The in-flight delivery dot and its arrival ring, when animating. */
  const flightElement = (() => {
    if (flight === null) return null
    const fromIndex = allNodes.findIndex(node => node.id === flight.fromId)
    const toIndex = allNodes.findIndex(node => node.id === flight.toId)
    if (fromIndex < 0 || toIndex < 0) return null
    const from = nodePosition(fromIndex, allNodes.length)
    const to = nodePosition(toIndex, allNodes.length)
    return (
      <>
        <div
          key={flight.key}
          className={css.flyDot}
          style={{
            '--dsh-a2a-fly-x0': `${from.x}%`,
            '--dsh-a2a-fly-y0': `${from.y}%`,
            '--dsh-a2a-fly-x1': `${to.x}%`,
            '--dsh-a2a-fly-y1': `${to.y}%`,
          } as CSSProperties}
        />
        <div className={css.receiverRing} style={{ left: `${to.x}%`, top: `${to.y}%` }} />
      </>
    )
  })()

  return (
    <div className={css.root}>
      <div className={css.header}>
        <span className={css.title}>{t('view.title')}</span>
        <span className={css.summary}>
          {t('view.onlineCount', { online: String(onlineCount), bindings: String(bindings.length) })}
        </span>
        <button type="button" className={css.refresh} onClick={() => { void refresh() }}>
          {t('view.refresh')}
        </button>
      </div>
      <div className={css.tabs} role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'connect'}
          className={`${css.tab} ${tab === 'connect' ? css.tabActive : ''}`}
          onClick={() => { switchTab('connect') }}
        >
          {t('view.tabConnect')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'projects'}
          className={`${css.tab} ${tab === 'projects' ? css.tabActive : ''}`}
          onClick={() => { switchTab('projects') }}
        >
          {t('view.tabProjects')}
        </button>
      </div>
      {error !== null && <div className={css.error}>{error}</div>}
      {!loaded
        ? <div className={css.placeholder}>{t('view.loading')}</div>
        : tab === 'projects'
          ? (
            <div className={css.projects}>
              <section className={css.projectCard}>
                <h2 className={css.listTitle}>{t('projects.current')}</h2>
                {joined
                  ? (
                    <>
                      <span className={css.projectName}>{project ?? sessionId}</span>
                      <button type="button" className={css.action} onClick={() => { void leave() }}>
                        {t('view.leave')}
                      </button>
                    </>
                  )
                  : (
                    <>
                      <span className={css.projectName}>{t('projects.notJoined')}</span>
                      <button type="button" className={css.action} onClick={() => { void joinProject() }}>
                        {t('projects.join')}
                      </button>
                    </>
                  )}
              </section>
              <section>
                <h2 className={css.listTitle}>{t('projects.listTitle')}</h2>
                {projects.length === 0
                  ? <p className={css.emptyBindings}>{t('projects.empty')}</p>
                  : (
                    <ul className={css.rows}>
                      {projects.map(projectRow => (
                        <li key={projectRow.name} className={css.row}>
                          <span className={css.rowName}>{projectRow.displayName ?? projectRow.name}</span>
                          <span className={css.rowMeta}>{projectRow.name}</span>
                        </li>
                      ))}
                    </ul>
                  )}
              </section>
              <section>
                <h2 className={css.listTitle}>{t('projects.createTitle')}</h2>
                <div className={css.createRow}>
                  <input
                    className={css.editInput}
                    value={newProjectName}
                    placeholder={t('projects.namePlaceholder')}
                    onChange={(event) => { setNewProjectName(event.target.value) }}
                  />
                  <input
                    className={css.editInput}
                    value={newProjectDisplay}
                    placeholder={t('projects.displayPlaceholder')}
                    onChange={(event) => { setNewProjectDisplay(event.target.value) }}
                  />
                  <button type="button" className={css.action} disabled={creating} onClick={() => { void createProject() }}>
                    {t('projects.create')}
                  </button>
                </div>
              </section>
            </div>
          )
          : !joined
            ? <div className={css.placeholder}>{t('view.empty')}</div>
            : (
              <div className={css.main}>
                <section className={css.list} aria-label={t('view.listTitle')}>
                  <h2 className={css.listTitle}>{t('view.listTitle')}</h2>
                  {bindings.length === 0
                    ? <p className={css.emptyBindings}>{t('view.emptyBindings')}</p>
                    : (
                      <ul className={css.rows}>
                        {bindings.map(row => (
                          <li key={row.id} className={css.row}>
                            {/* v8 ignore start -- defensive: every wire status has a class */}
                            <span className={`${css.tint} ${css[tintClass(row.id)] ?? ''}`} aria-hidden="true" />
                            <span
                              className={`${css.dot} ${css[`dot${row.status}`] ?? ''} ${row.status === 'online' ? activityClass(row.lastActivityAt) : ''}`}
                              aria-hidden="true"
                            />
                            {/* v8 ignore stop */}
                            {editingId === row.id
                              ? (
                                <input
                                  className={css.editInput}
                                  value={draft}
                                  onChange={(event) => { setDraft(event.target.value) }}
                                  onKeyDown={(event) => {
                                    if (event.key === 'Enter') void commitRename(row.id)
                                    if (event.key === 'Escape') setEditingId(null)
                                  }}
                                  autoFocus
                                />
                              )
                              : (
                                <span className={css.rowName} title={row.id}>{row.name}</span>
                              )}
                            <span className={css.rowMeta}>
                              {row.status === 'online'
                                ? t('view.online')
                                : row.lastSessionId === undefined ? t('view.neverUsed') : t('view.offline')}
                            </span>
                            <span className={css.rowActions}>
                              {editingId === row.id
                                ? (
                                  <>
                                    <button type="button" className={css.action} onClick={() => { void commitRename(row.id) }}>
                                      {t('view.save')}
                                    </button>
                                    <button type="button" className={css.action} onClick={() => { setEditingId(null) }}>
                                      {t('view.cancel')}
                                    </button>
                                  </>
                                )
                                : deletingId === row.id
                                  ? (
                                    <>
                                      <span className={css.deletePrompt}>{t('view.deleteConfirm')}</span>
                                      <button type="button" className={css.action} onClick={() => { void commitDelete(row.id) }}>
                                        {t('view.delete')}
                                      </button>
                                      <button type="button" className={css.action} onClick={() => { setDeletingId(null) }}>
                                        {t('view.cancel')}
                                      </button>
                                    </>
                                  )
                                  : (
                                    <>
                                      <button type="button" className={css.action} onClick={() => { beginRename(row) }}>
                                        {t('view.rename')}
                                      </button>
                                      <button type="button" className={css.action} onClick={() => { setDeletingId(row.id) }}>
                                        {t('view.delete')}
                                      </button>
                                    </>
                                  )}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                </section>
                <section className={css.graph} aria-label={t('view.graphTitle')}>
                  <h2 className={css.graphTitle}>{t('view.graphTitle')}</h2>
                  <div className={css.canvas}>
                    <svg
                      className={css.edges}
                      viewBox="0 0 100 100"
                      preserveAspectRatio="none"
                      aria-hidden="true"
                    >
                      {[...peers, ...bindings.filter(b => peers.every(p => p.id !== b.id))].map((node, index, all) => {
                        const { x, y } = nodePosition(index, all.length)
                        return (
                          <line
                            key={node.id}
                            className={node.status === 'offline' ? css.edgeOffline : undefined}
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
                    {flightElement}
                    {allNodes.map((node, index, all) => {
                      const { x, y } = nodePosition(index, all.length)
                      const offline = node.status === 'offline'
                      const activity = !offline && node.status === 'online'
                        ? activityClass(node.lastActivityAt)
                        : ''
                      return (
                        <div
                          key={node.id}
                          className={`${css.peer} ${offline ? css.peerOffline : ''}`}
                          style={{ left: `${x}%`, top: `${y}%` }}
                        >
                          <div className={css.peerCard}>
                            {/* v8 ignore start -- defensive: every wire status has a class */}
                            <span className={`${css.badge} ${css[`status${node.status}`] ?? ''} ${activity}`}>
                              {node.status}
                            </span>
                            {/* v8 ignore stop */}
                            <span className={css.peerName} title={`${node.name} · ${node.status}`}>{node.name}</span>
                            <span className={css.peerTarget}>{offline ? t('view.offline') : t('view.online')}</span>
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
                </section>
              </div>
            )}
    </div>
  )
}
