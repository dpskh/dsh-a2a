/**
 * Browser A2A connection-graph plugin: one `conversation.view` tab rendering
 * this session and its registered peers with connecting lines, plus a manual
 * disconnect per peer. Pure consumer — data and verbs ride the host a2a
 * domain (`a2a.listPeers` / `a2a.disconnect`) through the shared api client;
 * the node half of `@dpskh/a2a` owns the seams, tools, and command surface.
 */
import type { Context } from 'cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
// Type-only: the 'conversation.view' SlotMap row (declared by the slot's
// owning package) must be in the program for the register calls to type.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { A2aView, type A2aViewInjected } from './A2aView.tsx'
import { en, zh, type A2aViewKey } from './locales.ts'

/** Locale namespace of the A2A view copy. */
const NS = 'a2a' as const

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The A2A connection-graph view's copy. */
    a2a: A2aViewKey
  }
}

/** Required services: the conversation view slot, the api client, and the locale seat. */
export const inject = ['slots', 'connection', 'locale']

/**
 * Client plugin body: register the A2A connection-graph tab. The
 * registration rides the slot service's effect wrapper, so plugin unload
 * removes the tab; the locale dictionaries unwind with the plugin fiber.
 * @param ctx - client root context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-a2a: dictionaries')
  ctx.slots.inject('conversation.view', () => ctx.slots.register({
    name: 'conversation.view',
    id: 'a2a',
    order: 20,
    label: 'A2A',
    locale: NS,
    inject: (): A2aViewInjected => {
      const connection = ctx.get('connection') as ConnectionHandle | undefined
      if (connection === undefined) throw new Error('ui-a2a: connection service unavailable')
      return { api: connection.api }
    },
  }, A2aView))
}
