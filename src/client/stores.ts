/**
 * Per-session A2A identity store shared by the composer-adjacent badge and
 * its settings panel. The plugin creates the handle at apply time so
 * identity follows the fiber; the panel's open state and the session's
 * current register name cross the two entries through it.
 */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-runtime/client'

/** The session's register-name identity as the badge and panel share it. */
export interface A2aSessionState {
  /** Whether the register-name settings panel is expanded. */
  panelOpen: boolean
  /** The session's current register name; null when not set. */
  registerName: string | null
  /** Live status of the register name; 'unset' when the session has none. */
  status: 'online' | 'stale' | 'offline' | 'unset'
  /** Live activity of the occupying member, when online. */
  lastActivityAt?: number
}

/** Declared action shape of the A2A session store. */
type A2aSessionActions = {
  togglePanel: (state: A2aSessionState) => void
  setIdentity: (
    state: A2aSessionState,
    identity: { registerName: string | null; status: A2aSessionState['status']; lastActivityAt?: number },
  ) => void
}

/**
 * Declares the per-session A2A identity state.
 * @returns the store handle.
 */
export function createA2aSessionStore(): EngineStoreHandle<A2aSessionState, A2aSessionActions> {
  return defineStore({
    init: (): A2aSessionState => ({ panelOpen: false, registerName: null, status: 'unset' }),
    actions: {
      togglePanel: (d) => { d.panelOpen = !d.panelOpen },
      setIdentity: (d, identity) => {
        d.registerName = identity.registerName
        d.status = identity.status
        if (identity.lastActivityAt === undefined) {
          delete d.lastActivityAt
        } else {
          d.lastActivityAt = identity.lastActivityAt
        }
      },
    },
  })
}
