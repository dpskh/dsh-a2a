// @vitest-environment jsdom
/**
 * ui-a2a browser half on a real cordis Context with fake slots/connection/
 * locale faces: apply registers the A2A tab into the conversation.view ring
 * (disposal rides the plugin fiber — HMR safety), the inject face hands the
 * view the shared api client and fails loud without the connection service,
 * and the view renders the connection graph — loading, empty, peers with
 * transport badges, the disconnect verb (optimistic removal + error
 * banner), and refresh. The node half and the invariant companion are
 * exercised over the same Context.
 */
import { Context } from 'cordis'
import { describe, expect, it, vi, afterEach } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { SlotsService, type SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { LocaleService } from '@deepseek-ai/dsh-client-locale/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { IApiClient } from '@deepseek-ai/dsh-host-apiproxy/client'
import type { A2aPeerView } from '@dpskh/a2a/view'
import type { ConvViewProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { apply, inject } from '../src/client/index.ts'
import { A2aView, type A2aViewInjected } from '../src/client/A2aView.tsx'
import { zh } from '../src/client/locales.ts'
import { apply as nodeApply } from '../src/index.ts'

afterEach(cleanup)

const SID = 'session-a2a-test' as SessionId

const PEERS: readonly A2aPeerView[] = [
  { id: 'hub-main', name: 'Hub main', transport: 'hub', target: 'demo', status: 'online', caps: ['shell'] },
  { id: 'caller-main', name: 'caller-main', transport: 'hub', target: 'demo', status: 'stale', caps: [] },
]

/** Scripted api client over the a2a domain only (the view touches nothing else). */
function apiClient(script: {
  peers?: readonly A2aPeerView[]
  joined?: boolean
  project?: string | undefined
  listFailsWith?: { code: string; message: string }
  disconnectFailsWith?: { code: string; message: string }
  onList?: () => void
  onListPayload?: (payload: unknown) => void
  onDisconnectPayload?: (payload: unknown) => void
} = {}): IApiClient {
  return {
    a2a: {
      listPeers: async (payload: unknown) => {
        script.onList?.()
        script.onListPayload?.(payload)
        return script.listFailsWith === undefined
          ? {
            rpcId: 'rpc-1' as never,
            result: {
              ok: true as const,
              value: {
                joined: script.joined ?? true,
                project: 'project' in script ? script.project : 'demo',
                peers: script.peers ?? [],
              },
            },
          }
          : {
            rpcId: 'rpc-1' as never,
            result: { ok: false as const, error: { ...script.listFailsWith, details: {} } },
          }
      },
      disconnect: async (payload: unknown) => {
        script.onDisconnectPayload?.(payload)
        if (script.disconnectFailsWith !== undefined) {
          return {
            rpcId: 'rpc-2' as never,
            result: { ok: false as const, error: { ...script.disconnectFailsWith, details: {} } },
          }
        }
        return {
          rpcId: 'rpc-2' as never,
          result: { ok: true as const, value: { removed: true } },
        }
      },
    },
  } as unknown as IApiClient
}

/** Boot the plugin over fake faces; the connection seat answers per script. */
async function bench(api: IApiClient = apiClient({ peers: PEERS })): Promise<{
  ctx: Context
  slots: SlotsService
  fiber: ReturnType<Context['plugin']>
}> {
  const ctx = new Context()
  const slots = new SlotsService(ctx)
  // The conversation entry's role: declare the ring, then seed the chat entry.
  slots.register({
    name: 'root',
    children: { 'conversation.view': { kind: 'list', scope: 'session' } },
  }, (_p: { renderSlot?: unknown }) => null)
  ctx.provide('connection', { api } as never)
  ctx.provide('locale', new LocaleService(ctx))
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  return { ctx, slots, fiber }
}

/** Standard kit props for a direct component mount (outlet twin). */
function kitProps(): ConvViewProps {
  return { sessionId: SID } as unknown as ConvViewProps
}

describe('ui-a2a plugin', () => {
  it('registers the A2A tab into the conversation.view ring and disposes with the fiber', async () => {
    const { slots, fiber, ctx } = await bench()
    const entries = slots.entries('conversation.view')
    expect(entries.map(entry => entry.options.id)).toContain('a2a')
    const entry = entries.find(candidate => candidate.options.id === 'a2a')
    expect(entry?.options.label).toBe('A2A')
    await fiber.dispose()
    expect(slots.entries('conversation.view').find(candidate => candidate.options.id === 'a2a')).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('injects the shared api client through the connection seat', async () => {
    const api = apiClient()
    const { slots, ctx } = await bench(api)
    const entry = slots.entries('conversation.view').find(candidate => candidate.options.id === 'a2a')
    expect(entry).toBeDefined()
    const injected = (entry?.inject as unknown as (sessionId: SessionId) => A2aViewInjected)(SID)
    expect(injected.api).toBe(api)
    await ctx.fiber.dispose()
  })

  it('fails loud when the connection service is absent', async () => {
    const ctx = new Context()
    const slots = new SlotsService(ctx)
    slots.register({
      name: 'root',
      children: { 'conversation.view': { kind: 'list', scope: 'session' } },
    }, (_p: { renderSlot?: unknown }) => null)
    ctx.provide('locale', new LocaleService(ctx))
    // The plugin's fiber inject lists 'connection'; mount without it to
    // reach the inject face's defensive check (the composed path guarantees
    // the service exists before the fiber activates).
    const fiber = ctx.plugin({ inject: ['slots', 'locale'], apply })
    await fiber.await()
    const entry = slots.entries('conversation.view').find(candidate => candidate.options.id === 'a2a')
    expect(() => (entry?.inject as unknown as (sessionId: SessionId) => A2aViewInjected)(SID)).toThrow(
      'ui-a2a: connection service unavailable',
    )
    await ctx.fiber.dispose()
  })

  it('node apply is an inert loader seat', () => {
    expect(() => { nodeApply() }).not.toThrow()
  })
})

describe('A2aView', () => {
  it('renders the graph with the session node, members, statuses, and SVG edges', async () => {
    const onListPayload = vi.fn()
    const api = apiClient({ peers: PEERS, onListPayload })
    const { container } = render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    expect(screen.getByText('A2A 连接')).toBeTruthy()
    await screen.findByText('Hub main')
    // The graph addresses the host domain with the owning session id.
    expect(onListPayload).toHaveBeenCalledWith({ sessionId: SID })
    expect(screen.getByText('caller-main')).toBeTruthy()
    expect(screen.getByText('本会话')).toBeTruthy()
    expect(screen.getByText('demo')).toBeTruthy()
    expect(screen.getAllByText('断开')).toHaveLength(2)
    expect(screen.getAllByText('online')).toHaveLength(1)
    expect(screen.getAllByText('stale')).toHaveLength(1)
    expect(screen.getByText('离开项目')).toBeTruthy()
    // One edge per member, from the center node to the member's orbit
    // position (n=2: straight up and straight down in the percent viewBox).
    const edges = container.querySelectorAll('svg line')
    expect(edges).toHaveLength(2)
    expect(edges[0]!.getAttribute('x1')).toBe('50')
    expect(edges[0]!.getAttribute('y1')).toBe('50')
    expect(edges[0]!.getAttribute('x2')).toBe('50')
    expect(edges[0]!.getAttribute('y2')).toBe('7')
    expect(edges[1]!.getAttribute('x2')).toBe('50')
    expect(edges[1]!.getAttribute('y2')).toBe('93')
    // Member nodes sit on their edge endpoints.
    const nodes = container.querySelectorAll('[class*="_peer_"]')
    expect(nodes).toHaveLength(2)
    expect((nodes[0] as HTMLElement).style.left).toBe('50%')
    expect((nodes[1] as HTMLElement).style.top).toBe('93%')
  })

  it('shows the loading placeholder, the solo joined state, and the not-joined state', async () => {
    const api = apiClient({ peers: [] })
    const { container } = render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    expect(screen.getByText('加载中…')).toBeTruthy()
    // Joined with no other members: the center node alone, no edges.
    await screen.findByText('本会话')
    expect(container.querySelectorAll('svg line')).toHaveLength(0)
    // Not joined: the empty guidance.
    const notJoined = apiClient({ peers: [], joined: false })
    render(<A2aView {...kitProps()} api={notJoined} t={makeTranslate(zh, commonZh)} />)
    expect(await screen.findByText(/暂无已连接的 agent/)).toBeTruthy()
  })

  it('falls back to the session id and a generic status class on defensive gaps', async () => {
    // A joined listing without a project: the center node falls back to the
    // session id (solo state and peer state alike).
    const solo = apiClient({ peers: [], project: undefined })
    const { container: soloContainer } = render(<A2aView {...kitProps()} api={solo} t={makeTranslate(zh, commonZh)} />)
    expect(await screen.findByText('本会话')).toBeTruthy()
    // The center node falls back to the session id as its visible text.
    expect(soloContainer.querySelector('[class*="_centerId_"]')?.textContent).toBe('session-a2a-test')
    const withPeers = apiClient({ peers: PEERS, project: undefined })
    render(<A2aView {...kitProps()} api={withPeers} t={makeTranslate(zh, commonZh)} />)
    expect(await screen.findByText('Hub main')).toBeTruthy()
    expect(screen.getAllByText('session-a2a-test')).not.toHaveLength(0)
    // A status without a dedicated class still renders; the badge keeps its
    // base class (the fallback arm is defensive — the css module proxy
    // answers every key, so it is covered by the v8 ignore above).
    const oddStatus = apiClient({ peers: [{ ...PEERS[0]!, status: 'unknown' as never }] })
    const { container: oddContainer } = render(<A2aView {...kitProps()} api={oddStatus} t={makeTranslate(zh, commonZh)} />)
    expect(await screen.findByText('unknown')).toBeTruthy()
    expect(oddContainer.querySelector('[class*="_badge_"]')).not.toBeNull()
  })

  it('leaves the project through the wire verb and clears the graph', async () => {
    const onDisconnectPayload = vi.fn()
    const api = apiClient({ peers: PEERS, onDisconnectPayload })
    const { container } = render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    const buttons = await screen.findAllByText('断开')
    fireEvent.click(buttons[1]!)
    await waitFor(() => {
      expect(screen.queryByText('Hub main')).toBeNull()
    })
    // The leave verb carries the owning session id.
    expect(onDisconnectPayload).toHaveBeenCalledWith({ sessionId: SID })
    // Leaving clears every node and edge.
    expect(container.querySelectorAll('svg line')).toHaveLength(0)
    expect(container.querySelectorAll('[class*="_peer_"]')).toHaveLength(0)
  })

  it('leaves via the dedicated leave button', async () => {
    const api = apiClient({ peers: PEERS })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findByText('Hub main')
    fireEvent.click(screen.getByText('离开项目'))
    await waitFor(() => {
      expect(screen.queryByText('Hub main')).toBeNull()
    })
  })

  it('keeps the graph and surfaces a banner when leaving is rejected', async () => {
    const api = apiClient({ peers: PEERS, disconnectFailsWith: { code: 'internal', message: 'nope' } })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    const buttons = await screen.findAllByText('断开')
    fireEvent.click(buttons[0]!)
    expect(await screen.findByText('nope')).toBeTruthy()
    expect(screen.getByText('Hub main')).toBeTruthy()
  })

  it('surfaces a banner when the listing fails and refreshes on demand', async () => {
    const failingApi = apiClient({ peers: PEERS, listFailsWith: { code: 'internal', message: 'registry absent' } })
    render(<A2aView {...kitProps()} api={failingApi} t={makeTranslate(zh, commonZh)} />)
    expect(await screen.findByText('registry absent')).toBeTruthy()
    const onList = vi.fn()
    const healthy = apiClient({ peers: PEERS, onList })
    const { container } = render(<A2aView {...kitProps()} api={healthy} t={makeTranslate(zh, commonZh)} />)
    await screen.findByText('Hub main')
    // Mount already listed once; the refresh button re-lists on demand.
    expect(onList).toHaveBeenCalledTimes(1)
    const refreshButton = container.querySelector('button')
    expect(refreshButton).not.toBeNull()
    fireEvent.click(refreshButton!)
    expect(onList).toHaveBeenCalledTimes(2)
  })
})
