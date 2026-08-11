/**
 * Per-session A2A identity store shared by the composer-adjacent badge and
 * its settings panel. The plugin creates the handle at apply time so
 * identity follows the fiber; the panel's open state and the session's
 * current presence cross the two entries through it.
 */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-runtime/client'

/** The session's presence as the badge and panel share it. */
export interface A2aSessionState {
  /** Whether the presence settings panel is expanded. */
  panelOpen: boolean
  /** The session's roster name; null when not connected. */
  name: string | null
  /** The connected project; null when not connected. */
  project: string | null
  /** Whether a presence is currently connected. */
  connected: boolean
}

/** Declared action shape of the A2A session store. */
type A2aSessionActions = {
  togglePanel: (state: A2aSessionState) => void
  setPresence: (
    state: A2aSessionState,
    presence: { connected: boolean; name: string | null; project: string | null },
  ) => void
}

/**
 * Declares the per-session A2A identity state.
 * @returns the store handle.
 */
export function createA2aSessionStore(): EngineStoreHandle<A2aSessionState, A2aSessionActions> {
  return defineStore({
    init: (): A2aSessionState => ({ panelOpen: false, name: null, project: null, connected: false }),
    actions: {
      togglePanel: (d) => { d.panelOpen = !d.panelOpen },
      setPresence: (d, presence) => {
        d.connected = presence.connected
        d.name = presence.name
        d.project = presence.project
      },
    },
  })
}
