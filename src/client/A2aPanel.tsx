/**
 * A2A presence panel in `conversation.input.overlay`: the session's current
 * connection (project + roster name), a connect form when disconnected
 * (project and name claimed through the host `a2a.connect` verb), and a
 * disconnect action when connected. The overlay floats above the composer
 * (absolute, like the slash menu), so the panel never widens or pushes the
 * input. Renders nothing while collapsed; the badge controls visibility
 * through the session store.
 */

import { useCallback, useState } from 'react'
import type { PropsLocale, PropsRuntime, PropsStore, InjectFace } from '@deepseek-ai/dsh-client-ui-slots'
import type { A2aViewInjected } from './A2aView.tsx'
import type { createA2aSessionStore } from './stores.ts'
import css from './A2aPanel.module.css'

type PanelProps =
  & PropsRuntime<'conversation.input.overlay'>
  & InjectFace<A2aViewInjected>
  & PropsStore<ReturnType<typeof createA2aSessionStore>>
  & PropsLocale<'a2a'>

/** Maximum name length (mirrors the hub name rule). */
const MAX_NAME_LENGTH = 64

export function A2aPanel({
  sessionId, api, useStore, actions, t,
}: PanelProps) {
  const panelOpen = useStore(state => state.panelOpen)
  const connected = useStore(state => state.connected)
  const name = useStore(state => state.name)
  const project = useStore(state => state.project)
  const [projectDraft, setProjectDraft] = useState('')
  const [nameDraft, setNameDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  /** Connect under the typed project and name; on success re-resolve the presence. */
  const connect = useCallback(async () => {
    const projectName = projectDraft.trim()
    const rosterName = nameDraft.trim()
    if (
      projectName.length === 0
      || rosterName.length === 0
      || projectName.length > MAX_NAME_LENGTH
      || rosterName.length > MAX_NAME_LENGTH
    ) {
      setError(t('panel.invalidName'))
      return
    }
    setBusy(true)
    const response = await api.a2a.connect({ sessionId, project: projectName, name: rosterName })
    setBusy(false)
    if (!response.result.ok) {
      setError(response.result.error.message)
      return
    }
    setError(null)
    setProjectDraft('')
    setNameDraft('')
    const peersResponse = await api.a2a.listPeers({ sessionId })
    if (peersResponse.result.ok) {
      const value = peersResponse.result.value
      actions.setPresence({
        connected: value.connected,
        name: value.name ?? null,
        project: value.project ?? null,
      })
    }
  }, [api, sessionId, actions, projectDraft, nameDraft, t])

  /** Disconnect the session's presence. */
  const disconnect = useCallback(async () => {
    setBusy(true)
    const response = await api.a2a.disconnect({ sessionId })
    setBusy(false)
    if (!response.result.ok) {
      setError(response.result.error.message)
      return
    }
    setError(null)
    actions.setPresence({ connected: false, name: null, project: null })
  }, [api, sessionId, actions])

  if (!panelOpen) return null

  return (
    <div className={css.panel}>
      <div className={css.row}>
        <span className={css.current} title={connected ? `${project ?? ''}/${name ?? ''}` : undefined}>
          {connected
            ? t('panel.connected', { project: project ?? '', name: name ?? '' })
            : t('panel.unset')}
        </span>
      </div>
      {connected
        ? (
          <div className={css.row}>
            <button type="button" className={css.save} disabled={busy} onClick={() => { void disconnect() }}>
              {t('panel.disconnect')}
            </button>
          </div>
        )
        : (
          <>
            <div className={css.row}>
              <input
                className={css.input}
                value={projectDraft}
                maxLength={MAX_NAME_LENGTH}
                placeholder={t('panel.project')}
                onChange={(event) => { setProjectDraft(event.target.value) }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void connect()
                }}
              />
            </div>
            <div className={css.row}>
              <input
                className={css.input}
                value={nameDraft}
                maxLength={MAX_NAME_LENGTH}
                placeholder={t('panel.placeholder')}
                onChange={(event) => { setNameDraft(event.target.value) }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void connect()
                }}
              />
              <button type="button" className={css.save} disabled={busy} onClick={() => { void connect() }}>
                {t('panel.connect')}
              </button>
            </div>
          </>
        )}
      {error !== null && <div className={css.error}>{error}</div>}
      <p className={css.hint}>{t('panel.hint')}</p>
    </div>
  )
}
