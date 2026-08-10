/**
 * A2A view: the live roster plus the connection graph, with a connect form
 * when the session is not present. The roster renders every currently
 * online member (presence = live socket); the graph shows online members on
 * the orbit around this session's project. Data and verbs ride the host a2a
 * domain (`a2a.listPeers` / `a2a.connect` / `a2a.disconnect`) through the
 * shared api client.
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

/** One hub project as the projects tab renders it. */
interface ProjectRow {
  readonly name: string
  readonly displayName?: string
  readonly createdAt: number
}

/** Center of the graph in percent-of-container coordinates (the SVG viewBox). */
const CENTER_X = 50
const CENTER_Y = 50
/** Ellipse radii (percent) on which peer nodes sit around the center. */
const ORBIT_X = 41
const ORBIT_Y = 43
/** Graph refresh cadence. */
const POLL_MS = 2_000

/** Stable per-name accent: one of the palette entries, by name hash. */
const PALETTE = [
  'tintGreen', 'tintBlue', 'tintAmber', 'tintRed', 'tintDeepseek',
] as const

/** Pick a stable palette class for a roster name. */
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
  const [connected, setConnected] = useState(false)
  const [project, setProject] = useState<string | undefined>(undefined)
  const [name, setName] = useState<string | undefined>(undefined)
  const [peers, setPeers] = useState<readonly A2aPeerView[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [tab, setTab] = useState<'connect' | 'projects'>('connect')
  const [projects, setProjects] = useState<readonly ProjectRow[]>([])
  const [newProjectName, setNewProjectName] = useState('')
  const [newProjectDisplay, setNewProjectDisplay] = useState('')
  const [creating, setCreating] = useState(false)
  const [connectProject, setConnectProject] = useState('')
  const [connectName, setConnectName] = useState('')
  const [connecting, setConnecting] = useState(false)

  const refresh = useCallback(async () => {
    const response = await api.a2a.listPeers({ sessionId })
    if (!response.result.ok) {
      setError(response.result.error.message)
      return
    }
    setError(null)
    const value = response.result.value
    setConnected(value.connected)
    setProject(value.project)
    setName(value.name)
    setPeers(value.peers)
    setLoaded(true)
  }, [api, sessionId])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // Live poll: keeps the roster current (presence = live socket).
  useEffect(() => {
    /* v8 ignore next 2 -- real-clock timer callback: the poll cadence is seconds,
       far beyond test boundaries; the covered refresh() is what it calls */
    const timer = setInterval(() => { void refresh() }, POLL_MS)
    return () => { clearInterval(timer) }
  }, [refresh])

  const disconnect = useCallback(async () => {
    const response = await api.a2a.disconnect({ sessionId })
    if (!response.result.ok) {
      setError(response.result.error.message)
      return
    }
    setError(null)
    setConnected(false)
    setProject(undefined)
    setName(undefined)
    setPeers([])
  }, [api, sessionId])

  /** Connect this session's presence to a project under a roster name. */
  const connect = useCallback(async () => {
    const projectName = connectProject.trim()
    const rosterName = connectName.trim()
    if (projectName.length === 0 || rosterName.length === 0) {
      setError(t('projects.invalidName'))
      return
    }
    setConnecting(true)
    const response = await api.a2a.connect({ sessionId, project: projectName, name: rosterName })
    setConnecting(false)
    if (!response.result.ok) {
      setError(response.result.error.message)
      return
    }
    setError(null)
    setConnectProject('')
    setConnectName('')
    await refresh()
  }, [api, sessionId, connectProject, connectName, refresh, t])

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
    const nameValue = newProjectName.trim()
    if (nameValue.length === 0) {
      setError(t('projects.invalidName'))
      return
    }
    setCreating(true)
    const display = newProjectDisplay.trim()
    const response = await api.a2a.projectCreate({
      name: nameValue,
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

  const onlineCount = peers.length
  const allNodes = peers

  return (
    <div className={css.root}>
      <div className={css.header}>
        <span className={css.title}>{t('view.title')}</span>
        <span className={css.summary}>
          {t('view.onlineCount', { online: String(onlineCount) })}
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
                {connected
                  ? (
                    <>
                      <span className={css.projectName}>{project ?? sessionId}</span>
                      <button type="button" className={css.action} onClick={() => { void disconnect() }}>
                        {t('view.disconnect')}
                      </button>
                    </>
                  )
                  : (
                    <>
                      <span className={css.projectName}>{t('projects.notJoined')}</span>
                      <div className={css.createRow}>
                        <input
                          className={css.editInput}
                          value={connectProject}
                          placeholder={t('view.projectPlaceholder')}
                          onChange={(event) => { setConnectProject(event.target.value) }}
                        />
                        <input
                          className={css.editInput}
                          value={connectName}
                          placeholder={t('view.namePlaceholder')}
                          onChange={(event) => { setConnectName(event.target.value) }}
                        />
                        <button type="button" className={css.action} disabled={connecting} onClick={() => { void connect() }}>
                          {t('projects.join')}
                        </button>
                      </div>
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
          : !connected
            ? (
              <div className={css.placeholder}>
                <div>{t('view.empty')}</div>
                <div className={css.createRow}>
                  <input
                    className={css.editInput}
                    value={connectProject}
                    placeholder={t('view.projectPlaceholder')}
                    onChange={(event) => { setConnectProject(event.target.value) }}
                  />
                  <input
                    className={css.editInput}
                    value={connectName}
                    placeholder={t('view.namePlaceholder')}
                    onChange={(event) => { setConnectName(event.target.value) }}
                  />
                  <button type="button" className={css.action} disabled={connecting} onClick={() => { void connect() }}>
                    {t('view.connect')}
                  </button>
                </div>
              </div>
            )
            : (
              <div className={css.main}>
                <section className={css.list} aria-label={t('view.listTitle')}>
                  <h2 className={css.listTitle}>{t('view.listTitle')}</h2>
                  <p className={css.summary}>{t('view.connectedAs', { project: project ?? '', name: name ?? '' })}</p>
                  {allNodes.length === 0
                    ? <p className={css.emptyBindings}>{t('view.emptyPeers')}</p>
                    : (
                      <ul className={css.rows}>
                        {allNodes.map(row => (
                          <li key={row.id} className={css.row}>
                            {/* v8 ignore start -- defensive: every wire status has a class */}
                            <span className={`${css.tint} ${css[tintClass(row.name)] ?? ''}`} aria-hidden="true" />
                            <span className={`${css.dot} ${css.dotOnline ?? ''}`} aria-hidden="true" />
                            {/* v8 ignore stop */}
                            <span className={css.rowName} title={row.name}>{row.name}</span>
                            <span className={css.rowMeta}>{t('view.online')}</span>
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
                      {allNodes.map((node, index, all) => {
                        const { x, y } = nodePosition(index, all.length)
                        return (
                          <line
                            key={node.id}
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
                      {/* v8 ignore start -- defensive: connected listings always carry the project */}
                      <span className={css.centerId} title={project}>{project ?? sessionId}</span>
                      {/* v8 ignore stop */}
                    </div>
                    {allNodes.map((node, index, all) => {
                      const { x, y } = nodePosition(index, all.length)
                      return (
                        <div
                          key={node.id}
                          className={css.peer}
                          style={{ left: `${x}%`, top: `${y}%` }}
                        >
                          <div className={css.peerCard}>
                            {/* v8 ignore start -- defensive: every wire status has a class */}
                            <span className={`${css.badge} ${css.statusonline ?? ''}`}>
                              {node.status}
                            </span>
                            {/* v8 ignore stop */}
                            <span className={css.peerName} title={`${node.name} · ${node.status}`}>{node.name}</span>
                            <span className={css.peerTarget}>{t('view.online')}</span>
                          </div>
                        </div>
                      )
                    })}
                    <button
                      type="button"
                      className={css.leave}
                      onClick={() => { void disconnect() }}
                    >
                      {t('view.disconnect')}
                    </button>
                  </div>
                </section>
              </div>
            )}
    </div>
  )
}
