// @vitest-environment jsdom
/**
 * ui-a2a browser half on a real cordis Context with fake slots/connection/
 * locale faces: apply registers the A2A tab into the conversation.view ring
 * (disposal rides the plugin fiber — HMR safety), the inject face hands the
 * view the shared api client and fails loud without the connection service,
 * and the view renders the live roster (online members) plus the connection
 * graph, with a connect form when the session is not present. The node half
 * and the invariant companion are exercised over the same Context.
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
import { A2aBadge } from '../src/client/A2aBadge.tsx'
import { A2aPanel } from '../src/client/A2aPanel.tsx'
import { createA2aSessionStore } from '../src/client/stores.ts'
import { zh } from '../src/client/locales.ts'
import { apply as nodeApply } from '../src/index.ts'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-web-react'

afterEach(cleanup)

const SID = 'session-a2a-test' as SessionId

const PEERS: readonly A2aPeerView[] = [
  { id: 'presence-hub', name: 'hub-main', transport: 'hub', target: 'demo', status: 'online' },
  { id: 'presence-caller', name: 'caller-main', transport: 'hub', target: 'demo', status: 'online' },
]

/** Scripted api client over the a2a domain only (the view touches nothing else). */
function apiClient(script: {
  peers?: readonly A2aPeerView[]
  connected?: boolean
  project?: string | undefined
  name?: string | undefined
  listFailsWith?: { code: string; message: string }
  disconnectFailsWith?: { code: string; message: string }
  connectFailsWith?: { code: string; message: string }
  onList?: () => void
  onListPayload?: (payload: unknown) => void
  onDisconnectPayload?: (payload: unknown) => void
  onConnectPayload?: (payload: unknown) => void
  onProjectsList?: () => void
  onProjectCreatePayload?: (payload: unknown) => void
  projectsListFailsWith?: { code: string; message: string }
  projectCreateFailsWith?: { code: string; message: string }
  projects?: readonly { name: string; displayName?: string; createdAt: number }[]
} = {}): IApiClient {
  return {
    a2a: {
      listPeers: async (payload: unknown) => {
        script.onList?.()
        script.onListPayload?.(payload)
        if (script.listFailsWith !== undefined) {
          return {
            rpcId: 'rpc-1' as never,
            result: { ok: false as const, error: { ...script.listFailsWith, details: {} } },
          }
        }
        return {
          rpcId: 'rpc-1' as never,
          result: {
            ok: true as const,
            value: {
              connected: script.connected ?? true,
              ...(script.project === undefined ? {} : { project: script.project }),
              ...(script.name === undefined ? {} : { name: script.name }),
              peers: script.peers ?? PEERS,
            },
          },
        }
      },
      connect: async (payload: unknown) => {
        script.onConnectPayload?.(payload)
        if (script.connectFailsWith !== undefined) {
          return {
            rpcId: 'rpc-6' as never,
            result: { ok: false as const, error: { ...script.connectFailsWith, details: {} } },
          }
        }
        return {
          rpcId: 'rpc-6' as never,
          result: { ok: true as const, value: { connected: true, name: 'hub-main' } },
        }
      },
      projectsList: async () => {
        script.onProjectsList?.()
        if (script.projectsListFailsWith !== undefined) {
          return {
            rpcId: 'rpc-7' as never,
            result: { ok: false as const, error: { ...script.projectsListFailsWith, details: {} } },
          }
        }
        return {
          rpcId: 'rpc-7' as never,
          result: { ok: true as const, value: { projects: script.projects ?? [] } },
        }
      },
      projectCreate: async (payload: unknown) => {
        script.onProjectCreatePayload?.(payload)
        if (script.projectCreateFailsWith !== undefined) {
          return {
            rpcId: 'rpc-8' as never,
            result: { ok: false as const, error: { ...script.projectCreateFailsWith, details: {} } },
          }
        }
        return {
          rpcId: 'rpc-8' as never,
          result: { ok: true as const, value: { project: { name: 'demo', createdAt: 3 } } },
        }
      },
      disconnect: async (payload: unknown) => {
        script.onDisconnectPayload?.(payload)
        if (script.disconnectFailsWith !== undefined) {
          return {
            rpcId: 'rpc-5' as never,
            result: { ok: false as const, error: { ...script.disconnectFailsWith, details: {} } },
          }
        }
        return {
          rpcId: 'rpc-5' as never,
          result: { ok: true as const, value: { removed: true } },
        }
      },
    },
  } as unknown as IApiClient
}

/** Boot the plugin over fake faces; the connection seat answers per script. */
async function bench(api: IApiClient = apiClient()): Promise<{
  ctx: Context
  slots: SlotsService
  fiber: ReturnType<Context['plugin']>
}> {
  const ctx = new Context()
  const slots = new SlotsService(ctx)
  // The conversation entry's role: declare the ring and the input zones,
  // then seed the chat entry.
  slots.register({
    name: 'root',
    children: {
      'conversation.view': { kind: 'list', scope: 'session' },
      'conversation.input.left': { kind: 'list', scope: 'session' },
      'conversation.input.overlay': { kind: 'list', scope: 'session' },
    },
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

/** Identity-slot props twin: the owner shares are render-site concerns. */
function identityProps(): React.ComponentProps<typeof A2aBadge> {
  return { sessionId: SID } as unknown as React.ComponentProps<typeof A2aBadge>
}

/** Overlay-slot props twin for the floating panel. */
function overlayProps(): React.ComponentProps<typeof A2aPanel> {
  return { sessionId: SID } as unknown as React.ComponentProps<typeof A2aPanel>
}

/** One per-session store instance with its hook binder (test twin of the
 * render machinery's binding). */
function sessionStore() {
  const instance = createA2aSessionStore().create()
  return { useStore: bindSnapshotSelector(instance), actions: instance.actions, instance }
}

describe('ui-a2a plugin', () => {
  it('registers the A2A tab into the conversation.view ring and disposes with the fiber', async () => {
    const { slots, fiber, ctx } = await bench()
    const entries = slots.entries('conversation.view')
    expect(entries.map(entry => entry.options.id)).toContain('a2a')
    const entry = entries.find(candidate => candidate.options.id === 'a2a')
    expect(entry?.options.label).toBe('A2A')
    // The badge rides the input's left rail; the panel floats in the
    // overlay — nothing widens the input itself.
    const left = slots.entries('conversation.input.left')
    expect(left.map(candidate => candidate.options.id)).toContain('a2a-identity')
    const overlay = slots.entries('conversation.input.overlay')
    expect(overlay.map(candidate => candidate.options.id)).toContain('a2a-identity-panel')
    await fiber.dispose()
    expect(slots.entries('conversation.view').find(candidate => candidate.options.id === 'a2a')).toBeUndefined()
    expect(slots.entries('conversation.input.left').find(candidate => candidate.options.id === 'a2a-identity')).toBeUndefined()
    expect(slots.entries('conversation.input.overlay').find(candidate => candidate.options.id === 'a2a-identity-panel')).toBeUndefined()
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
  it('renders the roster list and the graph with the online members', async () => {
    const onListPayload = vi.fn()
    const api = apiClient({ peers: PEERS, project: 'demo', name: 'self-main', onListPayload })
    const { container } = render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    expect(screen.getByText('A2A')).toBeTruthy()
    await screen.findAllByText('hub-main')
    // The graph addresses the host domain with the owning session id.
    expect(onListPayload).toHaveBeenCalledWith({ sessionId: SID })
    // The roster renders every online member, and the connection summary
    // names this session's presence.
    expect(screen.getByText('在线成员')).toBeTruthy()
    expect(screen.getAllByText('hub-main').length).toBeGreaterThan(0)
    expect(screen.getAllByText('caller-main').length).toBeGreaterThan(0)
    expect(screen.getByText('已以 self-main 连接 demo')).toBeTruthy()
    expect(screen.getByText('本会话')).toBeTruthy()
    // Both the roster list and the graph carry a disconnect verb.
    expect(screen.getAllByText('断开连接').length).toBeGreaterThan(0)
    // One edge per node, all from the center.
    const edges = container.querySelectorAll('svg line')
    expect(edges).toHaveLength(2)
    expect(edges[0]!.getAttribute('x1')).toBe('50')
    expect(edges[0]!.getAttribute('y1')).toBe('50')
  })

  it('shows the empty-roster guidance when no peers are present', async () => {
    const api = apiClient({ peers: [], project: 'demo', name: 'self-main' })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    expect(await screen.findByText(/暂无其他在线成员/)).toBeTruthy()
  })

  it('shows the loading placeholder and the disconnected connect form', async () => {
    const api = apiClient({ peers: [] })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    expect(screen.getByText('加载中…')).toBeTruthy()
    const notConnected = apiClient({ connected: false, peers: [] })
    render(<A2aView {...kitProps()} api={notConnected} t={makeTranslate(zh, commonZh)} />)
    expect(await screen.findByText(/尚未连接/)).toBeTruthy()
  })

  it('connects through the form and reports the payload', async () => {
    const onConnectPayload = vi.fn()
    const api = apiClient({ connected: false, peers: [], onConnectPayload })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findByText(/尚未连接/)
    const inputs = screen.getAllByRole('textbox')
    fireEvent.change(inputs[0]!, { target: { value: 'demo' } })
    fireEvent.change(inputs[1]!, { target: { value: 'api' } })
    // The connect-form button is the last 连接 control (the tab first).
    fireEvent.click(screen.getAllByText('连接').at(-1)!)
    await waitFor(() => {
      expect(onConnectPayload).toHaveBeenCalledWith({ sessionId: SID, project: 'demo', name: 'api' })
    })
  })

  it('disconnects via the dedicated button', async () => {
    const onDisconnectPayload = vi.fn()
    const api = apiClient({ peers: PEERS, project: 'demo', name: 'self-main', onDisconnectPayload })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findAllByText('hub-main')
    fireEvent.click(screen.getByText('断开连接'))
    await waitFor(() => {
      expect(onDisconnectPayload).toHaveBeenCalledWith({ sessionId: SID })
    })
  })

  it('keeps the graph and surfaces a banner when disconnecting is rejected', async () => {
    const api = apiClient({ peers: PEERS, project: 'demo', name: 'self-main', disconnectFailsWith: { code: 'internal', message: 'nope' } })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findAllByText('hub-main')
    fireEvent.click(screen.getByText('断开连接'))
    expect(await screen.findByText('nope')).toBeTruthy()
    expect(screen.getAllByText('hub-main').length).toBeGreaterThan(0)
  })

  it('surfaces a banner when the listing fails and refreshes on demand', async () => {
    const failingApi = apiClient({ peers: PEERS, listFailsWith: { code: 'internal', message: 'registry absent' } })
    render(<A2aView {...kitProps()} api={failingApi} t={makeTranslate(zh, commonZh)} />)
    expect(await screen.findByText('registry absent')).toBeTruthy()
    const onList = vi.fn()
    const healthy = apiClient({ peers: PEERS, project: 'demo', name: 'self-main', onList })
    const { container } = render(<A2aView {...kitProps()} api={healthy} t={makeTranslate(zh, commonZh)} />)
    await screen.findAllByText('hub-main')
    // Mount already listed once; the refresh button re-lists on demand.
    expect(onList).toHaveBeenCalledTimes(1)
    const refreshButton = container.querySelector('button')
    expect(refreshButton).not.toBeNull()
    fireEvent.click(refreshButton!)
    expect(onList).toHaveBeenCalledTimes(2)
  })
})

describe('A2aBadge', () => {
  it('renders the session roster name when connected', async () => {
    const api = apiClient({ peers: [], project: 'demo', name: 'hub-main' })
    render(<A2aBadge {...identityProps()} api={api} {...sessionStore()} t={makeTranslate(zh, commonZh)} />)
    expect(await screen.findByText('hub-main')).toBeTruthy()
  })

  it('shows the unset placeholder when the session is not connected', async () => {
    const api = apiClient({ connected: false, peers: [] })
    render(<A2aBadge {...identityProps()} api={api} {...sessionStore()} t={makeTranslate(zh, commonZh)} />)
    expect(await screen.findByText('未连接')).toBeTruthy()
  })

  it('marks a refresh failure on the badge', async () => {
    const api = apiClient({ connected: false, peers: [], listFailsWith: { code: 'internal', message: 'gone' } })
    const { container } = render(<A2aBadge {...identityProps()} api={api} {...sessionStore()} t={makeTranslate(zh, commonZh)} />)
    await waitFor(() => {
      expect(container.querySelector('[class*="_errorDot_"]')).not.toBeNull()
    })
  })

  it('toggles the shared panel through the store', async () => {
    const api = apiClient({ peers: [], project: 'demo', name: 'hub-main' })
    const store = sessionStore()
    render(<A2aBadge {...identityProps()} api={api} {...store} t={makeTranslate(zh, commonZh)} />)
    const badge = await screen.findByText('hub-main')
    fireEvent.click(badge)
    // The badge click flipped the store's panelOpen through the action.
    expect(store.instance.getSnapshot().panelOpen).toBe(true)
  })
})

describe('A2aPanel', () => {
  it('renders nothing while collapsed', () => {
    const api = apiClient({ connected: false, peers: [] })
    const { container } = render(<A2aPanel {...overlayProps()} api={api} {...sessionStore()} t={makeTranslate(zh, commonZh)} />)
    expect(container.querySelector('*')).toBeNull()
  })

  it('connects under a typed project and name', async () => {
    const onConnectPayload = vi.fn()
    const api = apiClient({ connected: false, peers: [], onConnectPayload })
    const store = sessionStore()
    store.actions.togglePanel()
    render(<A2aPanel {...overlayProps()} api={api} {...store} t={makeTranslate(zh, commonZh)} />)
    const inputs = screen.getAllByRole('textbox')
    fireEvent.change(inputs[0]!, { target: { value: 'demo' } })
    fireEvent.change(inputs[1]!, { target: { value: 'worker' } })
    fireEvent.click(screen.getByText('连接'))
    await waitFor(() => {
      expect(onConnectPayload).toHaveBeenCalledWith({ sessionId: SID, project: 'demo', name: 'worker' })
    })
  })

  it('rejects an empty name locally', async () => {
    const api = apiClient({ connected: false, peers: [] })
    const store = sessionStore()
    store.actions.togglePanel()
    render(<A2aPanel {...overlayProps()} api={api} {...store} t={makeTranslate(zh, commonZh)} />)
    fireEvent.click(screen.getByText('连接'))
    expect(await screen.findByText(/1-64 个字符/)).toBeTruthy()
  })

  it('commits the connect with Enter', async () => {
    const onConnectPayload = vi.fn()
    const api = apiClient({ connected: false, peers: [], onConnectPayload })
    const store = sessionStore()
    store.actions.togglePanel()
    render(<A2aPanel {...overlayProps()} api={api} {...store} t={makeTranslate(zh, commonZh)} />)
    const inputs = screen.getAllByRole('textbox')
    fireEvent.change(inputs[0]!, { target: { value: 'demo' } })
    fireEvent.change(inputs[1]!, { target: { value: 'worker' } })
    // Any other key does not commit.
    fireEvent.keyDown(inputs[1]!, { key: 'Escape' })
    expect(onConnectPayload).not.toHaveBeenCalled()
    fireEvent.keyDown(inputs[1]!, { key: 'Enter' })
    await waitFor(() => {
      expect(onConnectPayload).toHaveBeenCalledWith({ sessionId: SID, project: 'demo', name: 'worker' })
    })
  })

  it('shows the current connection and disconnects', async () => {
    const onDisconnectPayload = vi.fn()
    const api = apiClient({ peers: [], project: 'demo', name: 'api', onDisconnectPayload })
    const store = sessionStore()
    store.actions.togglePanel()
    store.actions.setPresence({ connected: true, name: 'api', project: 'demo' })
    render(<A2aPanel {...overlayProps()} api={api} {...store} t={makeTranslate(zh, commonZh)} />)
    expect(screen.getByText('已连接 demo 为 api')).toBeTruthy()
    fireEvent.click(screen.getByText('断开'))
    await waitFor(() => {
      expect(onDisconnectPayload).toHaveBeenCalledWith({ sessionId: SID })
    })
  })

  it('surfaces connect failures', async () => {
    const api = apiClient({ connected: false, peers: [], connectFailsWith: { code: 'internal', message: 'name already in use' } })
    const store = sessionStore()
    store.actions.togglePanel()
    render(<A2aPanel {...overlayProps()} api={api} {...store} t={makeTranslate(zh, commonZh)} />)
    const inputs = screen.getAllByRole('textbox')
    fireEvent.change(inputs[0]!, { target: { value: 'demo' } })
    fireEvent.change(inputs[1]!, { target: { value: 'worker' } })
    fireEvent.click(screen.getByText('连接'))
    expect(await screen.findByText('name already in use')).toBeTruthy()
  })
})

describe('A2aView projects tab', () => {
  it('switches to the projects tab and lists the hub projects', async () => {
    const onProjectsList = vi.fn()
    const api = apiClient({
      peers: [],
      connected: false,
      projects: [
        { name: 'main', createdAt: 1 },
        { name: 'demo', displayName: 'Demo', createdAt: 2 },
      ],
      onProjectsList,
    })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findByText(/尚未连接/)
    fireEvent.click(screen.getByText('项目'))
    expect(await screen.findByText('Demo')).toBeTruthy()
    expect(screen.getAllByText('main').length).toBeGreaterThan(0)
    expect(onProjectsList).toHaveBeenCalledTimes(1)
  })

  it('creates a project from the form and refreshes the list', async () => {
    const onProjectCreatePayload = vi.fn()
    const api = apiClient({ connected: false, peers: [], projects: [], onProjectCreatePayload })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findByText(/尚未连接/)
    fireEvent.click(screen.getByText('项目'))
    await screen.findByText('创建项目')
    // The create form's name input is the last 项目名… field (the connect
    // card above also carries one); the display placeholder is unique.
    const nameInput = screen.getAllByPlaceholderText('项目名…').at(-1)!
    fireEvent.change(nameInput, { target: { value: 'demo' } })
    fireEvent.change(screen.getByPlaceholderText('显示名（可选）…'), { target: { value: 'Demo' } })
    fireEvent.click(screen.getByText('创建'))
    await waitFor(() => {
      expect(onProjectCreatePayload).toHaveBeenCalledWith({ name: 'demo', displayName: 'Demo' })
    })
  })

  it('connects from the project card when not connected', async () => {
    const onConnectPayload = vi.fn()
    const api = apiClient({ connected: false, peers: [], onConnectPayload })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findByText(/尚未连接/)
    fireEvent.click(screen.getByText('项目'))
    await screen.findByText('未连接')
    const inputs = screen.getAllByRole('textbox')
    fireEvent.change(inputs[0]!, { target: { value: 'demo' } })
    fireEvent.change(inputs[1]!, { target: { value: 'api' } })
    // The card's connect button is the last 连接 control (the tab first).
    fireEvent.click(screen.getAllByText('连接').at(-1)!)
    await waitFor(() => {
      expect(onConnectPayload).toHaveBeenCalledWith({ sessionId: SID, project: 'demo', name: 'api' })
    })
  })

  it('surfaces a banner when the project listing fails', async () => {
    const api = apiClient({ connected: false, peers: [], projectsListFailsWith: { code: 'internal', message: 'hub absent' } })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findByText(/尚未连接/)
    fireEvent.click(screen.getByText('项目'))
    expect(await screen.findByText('hub absent')).toBeTruthy()
  })

  it('rejects an empty project name locally', async () => {
    const api = apiClient({ connected: false, peers: [], projects: [] })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findByText(/尚未连接/)
    fireEvent.click(screen.getByText('项目'))
    await screen.findByText('创建项目')
    fireEvent.click(screen.getByText('创建'))
    expect(await screen.findByText(/项目名不能为空/)).toBeTruthy()
  })

  it('creates without a display name and surfaces create failures', async () => {
    const onProjectCreatePayload = vi.fn()
    const api = apiClient({
      connected: false,
      peers: [],
      projects: [],
      projectCreateFailsWith: { code: 'internal', message: 'already exists' },
      onProjectCreatePayload,
    })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findByText(/尚未连接/)
    fireEvent.click(screen.getByText('项目'))
    await screen.findByText('创建项目')
    const nameInput = screen.getAllByPlaceholderText('项目名…').at(-1)!
    fireEvent.change(nameInput, { target: { value: 'demo' } })
    fireEvent.click(screen.getByText('创建'))
    await waitFor(() => {
      expect(onProjectCreatePayload).toHaveBeenCalledWith({ name: 'demo' })
    })
    expect(await screen.findByText('already exists')).toBeTruthy()
  })

  it('shows the connected project card and disconnects from it', async () => {
    const onDisconnectPayload = vi.fn()
    const api = apiClient({
      peers: [],
      project: 'demo',
      name: 'api',
      projects: [{ name: 'main', createdAt: 1 }],
      onDisconnectPayload,
    })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findAllByText('本会话')
    fireEvent.click(screen.getByText('项目'))
    expect(await screen.findByText('demo')).toBeTruthy()
    fireEvent.click(screen.getAllByText('断开连接')[0]!)
    await waitFor(() => {
      expect(onDisconnectPayload).toHaveBeenCalledWith({ sessionId: SID })
    })
    // Switching back to the connect tab shows the (now left) empty state.
    fireEvent.click(screen.getAllByRole('tab')[0]!)
    expect(await screen.findByText(/尚未连接/)).toBeTruthy()
  })
})
