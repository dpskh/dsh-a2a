/**
 * A2A register-name panel in `conversation.input.overlay`: the session's
 * current register name plus an input to set a new one (joined through the
 * host `a2a.join` verb, which persists the binding). The overlay floats
 * above the composer (absolute, like the slash menu), so the panel never
 * widens or pushes the input. Renders nothing while collapsed; the badge
 * controls visibility through the session store.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { PropsLocale, PropsRuntime, PropsStore, InjectFace } from '@deepseek-ai/dsh-client-ui-slots'
import type { A2aViewInjected } from './A2aView.tsx'
import type { createA2aSessionStore } from './stores.ts'
import css from './A2aPanel.module.css'

type PanelProps =
  & PropsRuntime<'conversation.input.overlay'>
  & InjectFace<A2aViewInjected>
  & PropsStore<ReturnType<typeof createA2aSessionStore>>
  & PropsLocale<'a2a'>

/** Maximum register-name length (mirrors the hub name rule). */
const MAX_NAME_LENGTH = 64

/** Mesh-behavior preferences editable from the panel. */
interface Preferences {
  persistBindings: boolean
  autoRejoin: boolean
}

export function A2aPanel({
  sessionId, api, useStore, actions, t,
}: PanelProps) {
  const panelOpen = useStore(state => state.panelOpen)
  const registerName = useStore(state => state.registerName)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [prefs, setPrefs] = useState<Preferences | null>(null)

  // Load the a2a settings section while the panel is open.
  const prefsLoaded = useRef(false)
  useEffect(() => {
    if (!panelOpen || prefsLoaded.current) return
    prefsLoaded.current = true
    void api.settings.describe({}).then((response) => {
      if (!response.result.ok) return
      const section = response.result.value.namespaces.find(ns => ns.ns === 'a2a')
      const value = section?.value as { persistBindings?: boolean; autoRejoin?: boolean } | undefined
      if (value !== undefined) {
        setPrefs({
          persistBindings: value.persistBindings ?? true,
          autoRejoin: value.autoRejoin ?? true,
        })
      }
    })
  }, [panelOpen, api])

  /** Toggle one preference through the settings domain. */
  const togglePref = useCallback(async (key: 'persistBindings' | 'autoRejoin', next: boolean) => {
    const response = await api.settings.update({ ns: 'a2a', patch: { [key]: next } })
    if (!response.result.ok) {
      setError(response.result.error.message)
      return
    }
    setError(null)
    // v8 ignore next 1 -- defensive: the switches render only after prefs load
    setPrefs(current => current === null ? current : { ...current, [key]: next })
  }, [api])

  /** Join under the typed name; on success re-resolve the identity. */
  const save = useCallback(async () => {
    const name = draft.trim()
    if (name.length === 0 || name.length > MAX_NAME_LENGTH) {
      setError(t('panel.invalidName'))
      return
    }
    setBusy(true)
    const response = await api.a2a.join({ sessionId, as: name })
    setBusy(false)
    if (!response.result.ok) {
      setError(response.result.error.message)
      return
    }
    setError(null)
    setDraft('')
    // Re-resolve: the join registered the new name; the badge reads the
    // store, so refresh the identity through the same resolution path by
    // reading the fresh peer/binding listings.
    const [peersResponse, bindingsResponse] = await Promise.all([
      api.a2a.listPeers({ sessionId }),
      api.a2a.bindingsList({}),
    ])
    if (peersResponse.result.ok && bindingsResponse.result.ok) {
      const binding = bindingsResponse.result.value.bindings.find(c => c.lastSessionId === sessionId)
      const peer = binding === undefined
        ? undefined
        : peersResponse.result.value.peers.find(p => p.id === binding.hubAgentId)
      actions.setIdentity({
        registerName: binding?.hubAgentId ?? null,
        status: peer === undefined ? 'offline' : peer.status,
        ...(peer?.lastActivityAt === undefined ? {} : { lastActivityAt: peer.lastActivityAt }),
      })
    }
  }, [api, sessionId, actions, draft, t])

  if (!panelOpen) return null

  return (
    <div className={css.panel}>
      <div className={css.row}>
        <span className={css.label}>{t('panel.name')}</span>
        <span className={css.current} title={registerName ?? undefined}>
          {registerName ?? t('panel.unset')}
        </span>
      </div>
      <div className={css.row}>
        <input
          className={css.input}
          value={draft}
          maxLength={MAX_NAME_LENGTH}
          placeholder={t('panel.placeholder')}
          onChange={(event) => { setDraft(event.target.value) }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void save()
          }}
        />
        <button type="button" className={css.save} disabled={busy} onClick={() => { void save() }}>
          {t('panel.save')}
        </button>
      </div>
      {error !== null && <div className={css.error}>{error}</div>}
      {prefs !== null && (
        <div className={css.prefs}>
          <label className={css.prefRow}>
            <input
              type="checkbox"
              checked={prefs.persistBindings}
              onChange={(event) => { void togglePref('persistBindings', event.target.checked) }}
            />
            <span>{t('panel.persistBindings')}</span>
          </label>
          <label className={css.prefRow}>
            <input
              type="checkbox"
              checked={prefs.autoRejoin}
              onChange={(event) => { void togglePref('autoRejoin', event.target.checked) }}
            />
            <span>{t('panel.autoRejoin')}</span>
          </label>
        </div>
      )}
      <p className={css.hint}>{t('panel.hint')}</p>
    </div>
  )
}
