/**
 * Browser A2A plugin: the connection-graph tab plus the composer-adjacent
 * identity badge and register-name panel. Pure consumer — data and verbs
 * ride the host a2a domain (`a2a.listPeers` / `a2a.join` /
 * `a2a.bindingsList` / `a2a.bindingsRename` / `a2a.bindingsDelete` /
 * `a2a.disconnect`) through the shared api client; the node half of
 * `@dpskh/a2a` owns the seams, tools, and command surface.
 */
import type { Context } from 'cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
// Type-only: the slot rows (declared by the owning packages) must be in the
// program for the register calls to type.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { A2aView, type A2aViewInjected } from './A2aView.tsx'
import { A2aBadge } from './A2aBadge.tsx'
import { A2aPanel } from './A2aPanel.tsx'
import { createA2aSessionStore } from './stores.ts'
import { en, zh, type A2aViewKey } from './locales.ts'

/** Locale namespace of the A2A copy. */
const NS = 'a2a' as const

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The A2A views' copy. */
    a2a: A2aViewKey
  }
}

/** Required services: the slots, the api client, and the locale seat. */
export const inject = ['slots', 'connection', 'locale']

/**
 * Client plugin body: register the A2A tab and the composer-adjacent
 * identity surface. Registrations ride the slot service's effect wrapper,
 * so plugin unload removes them; the locale dictionaries unwind with the
 * plugin fiber.
 * @param ctx - client root context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-a2a: dictionaries')
  // One per-session identity store shared by the badge and the panel.
  const sessionStore = createA2aSessionStore()
  const apiFace = (): A2aViewInjected => {
    const connection = ctx.get('connection') as ConnectionHandle | undefined
    if (connection === undefined) throw new Error('ui-a2a: connection service unavailable')
    return { api: connection.api }
  }
  ctx.slots.inject('conversation.view', () => ctx.slots.register({
    name: 'conversation.view',
    id: 'a2a',
    order: 20,
    label: 'A2A',
    locale: NS,
    inject: apiFace,
  }, A2aView))
  ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
    name: 'conversation.input.left',
    id: 'a2a-identity',
    order: 10,
    locale: NS,
    store: sessionStore,
    inject: apiFace,
  }, A2aBadge))
  ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
    name: 'conversation.input.overlay',
    id: 'a2a-identity-panel',
    order: 10,
    locale: NS,
    store: sessionStore,
    inject: apiFace,
  }, A2aPanel))
}
