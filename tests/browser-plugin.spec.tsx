// @vitest-environment jsdom
/**
 * ui-a2a browser half on a real cordis Context with fake slots/connection/
 * locale faces: apply registers the A2A tab into the conversation.view ring
 * (disposal rides the plugin fiber — HMR safety), the inject face hands the
 * view the shared api client and fails loud without the connection service,
 * and the view renders the register-name list (online/offline rows with
 * inline rename and confirm-delete) plus the connection graph (online
 * members on the orbit, offline bindings greyed out). The node half and the
 * invariant companion are exercised over the same Context.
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
  { id: 'hub-main', name: 'Hub main', transport: 'hub', target: 'demo', status: 'online', caps: ['shell'] },
  { id: 'caller-main', name: 'caller-main', transport: 'hub', target: 'demo', status: 'stale', caps: [] },
]

/** One binding row as the wire serves it (the a2a.bindingsList value). */
interface WireBinding {
  readonly hubAgentId: string
  readonly displayName?: string
  readonly lastSessionId?: string
  readonly updatedAt: number
}

const BINDINGS: readonly WireBinding[] = [
  { hubAgentId: 'hub-main', displayName: 'Hub main', lastSessionId: 's-1', updatedAt: 10 },
  { hubAgentId: 'build', updatedAt: 5 },
]

/** Scripted api client over the a2a domain only (the view touches nothing else). */
function apiClient(script: {
  peers?: readonly A2aPeerView[]
  joined?: boolean
  project?: string | undefined
  bindings?: readonly WireBinding[]
  listFailsWith?: { code: string; message: string }
  disconnectFailsWith?: { code: string; message: string }
  renameFailsWith?: { code: string; message: string }
  deleteFailsWith?: { code: string; message: string }
  bindingsListFailsWith?: { code: string; message: string }
  onList?: () => void
  onListPayload?: (payload: unknown) => void
  onDisconnectPayload?: (payload: unknown) => void
  onRenamePayload?: (payload: unknown) => void
  onDeletePayload?: (payload: unknown) => void
  onJoinPayload?: (payload: unknown) => void
  joinFailsWith?: { code: string; message: string }
  onProjectsList?: () => void
  onProjectCreatePayload?: (payload: unknown) => void
  projectsListFailsWith?: { code: string; message: string }
  projectCreateFailsWith?: { code: string; message: string }
  projects?: readonly { name: string; displayName?: string; createdAt: number }[]
  onSettingsUpdate?: (payload: unknown) => void
  settingsUpdateFailsWith?: { code: string; message: string }
  settingsDescribeFailsWith?: { code: string; message: string }
  settingsSectionValue?: Record<string, unknown> | undefined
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
      bindingsList: async () => {
        if (script.bindingsListFailsWith !== undefined) {
          return {
            rpcId: 'rpc-2' as never,
            result: { ok: false as const, error: { ...script.bindingsListFailsWith, details: {} } },
          }
        }
        return {
          rpcId: 'rpc-2' as never,
          result: { ok: true as const, value: { bindings: script.bindings ?? BINDINGS } },
        }
      },
      join: async (payload: unknown) => {
        script.onJoinPayload?.(payload)
        if (script.joinFailsWith !== undefined) {
          return {
            rpcId: 'rpc-6' as never,
            result: { ok: false as const, error: { ...script.joinFailsWith, details: {} } },
          }
        }
        return {
          rpcId: 'rpc-6' as never,
          result: { ok: true as const, value: { joined: true, agentId: 'hub-main' } },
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
      bindingsRename: async (payload: unknown) => {
        script.onRenamePayload?.(payload)
        if (script.renameFailsWith !== undefined) {
          return {
            rpcId: 'rpc-3' as never,
            result: { ok: false as const, error: { ...script.renameFailsWith, details: {} } },
          }
        }
        return {
          rpcId: 'rpc-3' as never,
          result: {
            ok: true as const,
            value: {
              binding: { hubAgentId: 'hub-main', displayName: 'New name', updatedAt: 11 },
            },
          },
        }
      },
      bindingsDelete: async (payload: unknown) => {
        script.onDeletePayload?.(payload)
        if (script.deleteFailsWith !== undefined) {
          return {
            rpcId: 'rpc-4' as never,
            result: { ok: false as const, error: { ...script.deleteFailsWith, details: {} } },
          }
        }
        return {
          rpcId: 'rpc-4' as never,
          result: { ok: true as const, value: { deleted: true } },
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
    settings: {
      describe: async () => {
        if (script.settingsDescribeFailsWith !== undefined) {
          return {
            rpcId: 'rpc-7' as never,
            result: { ok: false as const, error: { ...script.settingsDescribeFailsWith, details: {} } },
          }
        }
        return {
          rpcId: 'rpc-7' as never,
          result: {
            ok: true as const,
            value: {
              writable: true,
              hasDocument: false,
              namespaces: [
                {
                  ns: 'a2a',
                  schema: {},
                  value: script.settingsSectionValue ?? { persistBindings: true, autoRejoin: true },
                  applies: 'live',
                },
              ],
            },
          },
        }
      },
      update: async (payload: unknown) => {
        script.onSettingsUpdate?.(payload)
        if (script.settingsUpdateFailsWith !== undefined) {
          return {
            rpcId: 'rpc-8' as never,
            result: { ok: false as const, error: { ...script.settingsUpdateFailsWith, details: {} } },
          }
        }
        return {
          rpcId: 'rpc-8' as never,
          result: { ok: true as const, value: { ns: 'a2a', value: {}, applies: 'live' as const, secrets: [], revision: 0 } },
        }
      },
      replace: async () => ({ rpcId: 'rpc-9' as never, result: { ok: true as const, value: {} } }),
      mutate: async () => ({ rpcId: 'rpc-10' as never, result: { ok: true as const, value: {} } }),
      openDocument: async () => ({ rpcId: 'rpc-11' as never, result: { ok: true as const, value: { opened: true as const } } }),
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
  it('renders the binding list and the graph with online members and offline bindings', async () => {
    const onListPayload = vi.fn()
    const api = apiClient({ peers: PEERS, onListPayload })
    const { container } = render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    expect(screen.getByText('A2A')).toBeTruthy()
    await screen.findAllByText('Hub main')
    // The graph addresses the host domain with the owning session id.
    expect(onListPayload).toHaveBeenCalledWith({ sessionId: SID })
    // The list renders every binding: the online row and the offline one.
    expect(screen.getByText('注册名')).toBeTruthy()
    expect(screen.getAllByText('Hub main').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('build').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('在线').length).toBeGreaterThan(0)
    expect(screen.getAllByText('离线')).not.toHaveLength(0)
    expect(screen.getByText('本会话')).toBeTruthy()
    expect(screen.getByText('离开项目')).toBeTruthy()
    // One edge per node: both peers plus the offline binding (greyed).
    const edges = container.querySelectorAll('svg line')
    expect(edges).toHaveLength(3)
    expect(edges[0]!.getAttribute('x1')).toBe('50')
    expect(edges[0]!.getAttribute('y1')).toBe('50')
  })

  it('marks a binding without a session as never used', async () => {
    const api = apiClient({ peers: [], bindings: [{ hubAgentId: 'ghost', updatedAt: 1 }] })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    expect(await screen.findAllByText('ghost')).toBeTruthy()
    expect(screen.getByText('从未使用')).toBeTruthy()
  })

  it('shows the empty-bindings guidance when no name exists yet', async () => {
    const api = apiClient({ peers: [], bindings: [] })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    expect(await screen.findByText(/暂无注册名/)).toBeTruthy()
  })

  it('renames a binding inline and refreshes the list', async () => {
    const onRenamePayload = vi.fn()
    const api = apiClient({ peers: PEERS, onRenamePayload })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findAllByText('build')
    const renameButtons = screen.getAllByText('改名')
    fireEvent.click(renameButtons[0]!)
    const input = await screen.findByRole('textbox')
    fireEvent.change(input, { target: { value: 'New name' } })
    fireEvent.click(screen.getByText('保存'))
    await waitFor(() => {
      expect(onRenamePayload).toHaveBeenCalledWith({ hubAgentId: 'hub-main', displayName: 'New name' })
    })
  })

  it('surfaces a banner when the rename is rejected', async () => {
    const api = apiClient({ peers: PEERS, renameFailsWith: { code: 'internal', message: 'unknown binding' } })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findAllByText('build')
    fireEvent.click(screen.getAllByText('改名')[0]!)
    await screen.findByRole('textbox')
    fireEvent.click(screen.getByText('保存'))
    expect(await screen.findByText('unknown binding')).toBeTruthy()
  })

  it('commits the rename with Enter and cancels with Escape', async () => {
    const onRenamePayload = vi.fn()
    const api = apiClient({ peers: PEERS, onRenamePayload })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findAllByText('build')
    fireEvent.click(screen.getAllByText('改名')[0]!)
    const input = await screen.findByRole('textbox')
    fireEvent.change(input, { target: { value: 'Entered' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => {
      expect(onRenamePayload).toHaveBeenCalledWith({ hubAgentId: 'hub-main', displayName: 'Entered' })
    })
    // Escape leaves the inline editor without committing.
    fireEvent.click(screen.getAllByText('改名')[0]!)
    const again = await screen.findByRole('textbox')
    fireEvent.keyDown(again, { key: 'Escape' })
    expect(screen.queryByRole('textbox')).toBeNull()
    // The cancel buttons (editor and delete confirmation) exit their modes.
    fireEvent.click(screen.getAllByText('改名')[0]!)
    await screen.findByRole('textbox')
    fireEvent.click(screen.getByText('取消'))
    expect(screen.queryByRole('textbox')).toBeNull()
    fireEvent.click(screen.getAllByText('删除')[0]!)
    fireEvent.click(screen.getAllByText('取消')[0]!)
    expect(screen.queryByText(/删除该注册名/)).toBeNull()
  })

  it('keeps the row and surfaces a banner when the delete is rejected', async () => {
    const api = apiClient({ peers: PEERS, deleteFailsWith: { code: 'internal', message: 'gone' } })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findAllByText('build')
    fireEvent.click(screen.getAllByText('删除')[0]!)
    fireEvent.click(screen.getAllByText('删除')[0]!)
    expect(await screen.findByText('gone')).toBeTruthy()
    expect(screen.getAllByText('Hub main').length).toBeGreaterThan(0)
  })

  it('applies the active and idle animation classes from lastActivityAt', async () => {
    const now = Date.now()
    const api = apiClient({
      peers: [
        { ...PEERS[0]!, status: 'online', lastActivityAt: now },
        { ...PEERS[1]!, status: 'online', lastActivityAt: now - 60_000 },
        // A peer without activity data falls back to the idle class.
        { id: 'quiet', name: 'quiet', transport: 'hub', target: 'demo', status: 'online', caps: [] },
      ],
    })
    const { container } = render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findAllByText('Hub main')
    const badges = container.querySelectorAll('[class*="_badge_"]')
    expect(badges[0]!.className).toContain('dotActive')
    expect(badges[1]!.className).toContain('dotIdle')
    expect(badges[2]!.className).toContain('dotIdle')
    // The offline binding row keeps a plain dot (no animation class).
    const offlineDot = [...container.querySelectorAll('[class*="_dot_"]')]
      .find(el => el.className.includes('_dot_') && !el.className.includes('dotActive') && !el.className.includes('dotIdle'))
    expect(offlineDot).toBeDefined()
  })

  it('flies a delivery dot toward the last recipient when a peer sends', async () => {
    const mutablePeers: A2aPeerView[] = [
      {
        id: 'hub-main', name: 'Hub main', transport: 'hub', target: 'demo', status: 'online', caps: [],
        lastActivityAt: Date.now(), lastSendAt: 100, lastSendTo: 'caller-main',
      },
      { id: 'caller-main', name: 'caller-main', transport: 'hub', target: 'demo', status: 'online', caps: [], lastActivityAt: Date.now() },
    ]
    const api = apiClient({ peers: mutablePeers })
    const { container } = render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findAllByText('Hub main')
    // A send observed on the first poll flies the dot and rings the target.
    expect(container.querySelector('[class*="_flyDot_"]')).not.toBeNull()
    expect(container.querySelector('[class*="_receiverRing_"]')).not.toBeNull()
    // A re-send without a known recipient flies toward the sender itself,
    // still within the first flight's budget: the first flight's expiry
    // timer must not clear the newer flight.
    const { lastSendTo: _drop, ...noTarget } = mutablePeers[0]!
    mutablePeers[0] = { ...noTarget, lastSendAt: 200 }
    fireEvent.click(container.querySelector('button')!)
    await waitFor(() => {
      expect(container.querySelector('[class*="_flyDot_"]')).not.toBeNull()
    })
    // Once the second flight's own budget expires, everything clears.
    await new Promise(resolve => setTimeout(resolve, 900))
    expect(container.querySelector('[class*="_flyDot_"]')).toBeNull()
  })

  it('renders no delivery dot when the send target is not a known node', async () => {
    const api = apiClient({
      peers: [
        {
          id: 'hub-main', name: 'Hub main', transport: 'hub', target: 'demo', status: 'online', caps: [],
          lastActivityAt: Date.now(), lastSendAt: 100, lastSendTo: 'ghost',
        },
      ],
    })
    const { container } = render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findAllByText('Hub main')
    // The flight is scheduled, but the recipient is not on the graph: no
    // dot and no ring render (defensive arm).
    expect(container.querySelector('[class*="_flyDot_"]')).toBeNull()
    expect(container.querySelector('[class*="_receiverRing_"]')).toBeNull()
  })

  it('surfaces a banner when the bindings listing fails', async () => {
    const api = apiClient({ peers: PEERS, bindingsListFailsWith: { code: 'internal', message: 'bindings absent' } })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    expect(await screen.findByText('bindings absent')).toBeTruthy()
  })

  it('deletes a binding after the inline confirmation', async () => {
    const onDeletePayload = vi.fn()
    const api = apiClient({ peers: PEERS, onDeletePayload })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findAllByText('build')
    // The first delete button belongs to the first binding row (hub-main).
    fireEvent.click(screen.getAllByText('删除')[0]!)
    expect(screen.getByText(/删除该注册名/)).toBeTruthy()
    fireEvent.click(screen.getAllByText('删除')[0]!)
    await waitFor(() => {
      expect(onDeletePayload).toHaveBeenCalledWith({ hubAgentId: 'hub-main' })
    })
  })

  it('shows the loading placeholder and the not-joined state', async () => {
    const api = apiClient({ peers: [] })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    expect(screen.getByText('加载中…')).toBeTruthy()
    await screen.findByText('本会话')
    // Not joined: the empty guidance.
    const notJoined = apiClient({ peers: [], joined: false })
    render(<A2aView {...kitProps()} api={notJoined} t={makeTranslate(zh, commonZh)} />)
    expect(await screen.findByText(/尚未加入项目/)).toBeTruthy()
  })

  it('leaves via the dedicated leave button', async () => {
    const api = apiClient({ peers: PEERS })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findAllByText('Hub main')
    fireEvent.click(screen.getByText('离开项目'))
    await waitFor(() => {
      expect(screen.queryByText('Hub main')).toBeNull()
    })
  })

  it('keeps the graph and surfaces a banner when leaving is rejected', async () => {
    const api = apiClient({ peers: PEERS, disconnectFailsWith: { code: 'internal', message: 'nope' } })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findAllByText('Hub main')
    fireEvent.click(screen.getByText('离开项目'))
    expect(await screen.findByText('nope')).toBeTruthy()
    expect(screen.getAllByText('Hub main').length).toBeGreaterThan(0)
  })

  it('surfaces a banner when the listing fails and refreshes on demand', async () => {
    const failingApi = apiClient({ peers: PEERS, listFailsWith: { code: 'internal', message: 'registry absent' } })
    render(<A2aView {...kitProps()} api={failingApi} t={makeTranslate(zh, commonZh)} />)
    expect(await screen.findByText('registry absent')).toBeTruthy()
    const onList = vi.fn()
    const healthy = apiClient({ peers: PEERS, onList })
    const { container } = render(<A2aView {...kitProps()} api={healthy} t={makeTranslate(zh, commonZh)} />)
    await screen.findAllByText('Hub main')
    // Mount already listed once; the refresh button re-lists on demand.
    expect(onList).toHaveBeenCalledTimes(1)
    const refreshButton = container.querySelector('button')
    expect(refreshButton).not.toBeNull()
    fireEvent.click(refreshButton!)
    expect(onList).toHaveBeenCalledTimes(2)
  })
})

describe('A2aBadge', () => {
  it('renders the session register name with its live status', async () => {
    const api = apiClient({
      peers: [{ id: 'hub-main', name: 'Hub main', transport: 'hub', target: 'demo', status: 'online', caps: [], lastActivityAt: Date.now() }],
      bindings: [{ hubAgentId: 'hub-main', lastSessionId: SID, updatedAt: 10 }],
    })
    render(<A2aBadge {...identityProps()} api={api} {...sessionStore()} t={makeTranslate(zh, commonZh)} />)
    expect(await screen.findByText('hub-main')).toBeTruthy()
  })

  it('shows the unset placeholder when the session has no binding', async () => {
    const api = apiClient({ peers: [], bindings: [] })
    render(<A2aBadge {...identityProps()} api={api} {...sessionStore()} t={makeTranslate(zh, commonZh)} />)
    expect(await screen.findByText('未设置')).toBeTruthy()
  })

  it('shows the offline dot when the bound name has no live member', async () => {
    const api = apiClient({
      peers: [],
      bindings: [{ hubAgentId: 'hub-main', lastSessionId: SID, updatedAt: 10 }],
    })
    const { container } = render(<A2aBadge {...identityProps()} api={api} {...sessionStore()} t={makeTranslate(zh, commonZh)} />)
    await screen.findByText('hub-main')
    expect(container.querySelector('[class*="_dotoffline_"]')).not.toBeNull()
  })

  it('marks a refresh failure on the badge', async () => {
    const api = apiClient({ peers: [], bindings: [], listFailsWith: { code: 'internal', message: 'gone' } })
    const { container } = render(<A2aBadge {...identityProps()} api={api} {...sessionStore()} t={makeTranslate(zh, commonZh)} />)
    await waitFor(() => {
      expect(container.querySelector('[class*="_errorDot_"]')).not.toBeNull()
    })
  })

  it('breathes idle when the bound member is online but quiet', async () => {
    const api = apiClient({
      peers: [{ id: 'hub-main', name: 'Hub main', transport: 'hub', target: 'demo', status: 'online', caps: [], lastActivityAt: Date.now() - 60_000 }],
      bindings: [{ hubAgentId: 'hub-main', lastSessionId: SID, updatedAt: 10 }],
    })
    const { container } = render(<A2aBadge {...identityProps()} api={api} {...sessionStore()} t={makeTranslate(zh, commonZh)} />)
    await screen.findByText('hub-main')
    expect(container.querySelector('[class*="_dotIdle_"]')).not.toBeNull()
  })

  it('renders an online peer without activity data', async () => {
    const api = apiClient({
      peers: [{ id: 'hub-main', name: 'Hub main', transport: 'hub', target: 'demo', status: 'online', caps: [] }],
      bindings: [{ hubAgentId: 'hub-main', lastSessionId: SID, updatedAt: 10 }],
    })
    const { container } = render(<A2aBadge {...identityProps()} api={api} {...sessionStore()} t={makeTranslate(zh, commonZh)} />)
    await screen.findByText('hub-main')
    expect(container.querySelector('[class*="_dotIdle_"]')).not.toBeNull()
  })

  it('toggles the shared panel through the store', async () => {
    const api = apiClient({
      peers: [],
      bindings: [{ hubAgentId: 'hub-main', lastSessionId: SID, updatedAt: 10 }],
    })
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
    const api = apiClient({ peers: [] })
    const { container } = render(<A2aPanel {...overlayProps()} api={api} {...sessionStore()} t={makeTranslate(zh, commonZh)} />)
    expect(container.querySelector('*')).toBeNull()
  })

  it('shows the current name and joins under a typed name', async () => {
    const onJoinPayload = vi.fn()
    const api = apiClient({
      peers: [{ id: 'hub-main', name: 'Hub main', transport: 'hub', target: 'demo', status: 'online', caps: [] }],
      bindings: [{ hubAgentId: 'hub-main', lastSessionId: SID, updatedAt: 10 }],
      onJoinPayload,
    })
    const store = sessionStore()
    store.actions.togglePanel()
    store.actions.setIdentity({ registerName: 'hub-main', status: 'online' })
    render(<A2aPanel {...overlayProps()} api={api} {...store} t={makeTranslate(zh, commonZh)} />)
    expect(await screen.findByText('hub-main')).toBeTruthy()
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'worker' } })
    fireEvent.click(screen.getByText('保存'))
    await waitFor(() => {
      expect(onJoinPayload).toHaveBeenCalledWith({ sessionId: SID, as: 'worker' })
    })
  })

  it('rejects an over-long name locally', async () => {
    const api = apiClient({ peers: [], bindings: [] })
    const store = sessionStore()
    store.actions.togglePanel()
    render(<A2aPanel {...overlayProps()} api={api} {...store} t={makeTranslate(zh, commonZh)} />)
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'x'.repeat(65) } })
    fireEvent.click(screen.getByText('保存'))
    expect(await screen.findByText(/1-64 个字符/)).toBeTruthy()
  })

  it('commits the join with Enter', async () => {
    const onJoinPayload = vi.fn()
    const api = apiClient({ peers: [], bindings: [], onJoinPayload })
    const store = sessionStore()
    store.actions.togglePanel()
    render(<A2aPanel {...overlayProps()} api={api} {...store} t={makeTranslate(zh, commonZh)} />)
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'worker' } })
    // Any other key does not commit.
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onJoinPayload).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => {
      expect(onJoinPayload).toHaveBeenCalledWith({ sessionId: SID, as: 'worker' })
    })
  })

  it('renders and toggles the mesh-behavior preferences', async () => {
    const onSettingsUpdate = vi.fn()
    const api = apiClient({ peers: [], bindings: [], onSettingsUpdate })
    const store = sessionStore()
    store.actions.togglePanel()
    render(<A2aPanel {...overlayProps()} api={api} {...store} t={makeTranslate(zh, commonZh)} />)
    const persistSwitch = await screen.findByLabelText('持久化保存注册名')
    fireEvent.click(persistSwitch)
    await waitFor(() => {
      expect(onSettingsUpdate).toHaveBeenCalledWith({ ns: 'a2a', patch: { persistBindings: false } })
    })
    expect(screen.getByLabelText('打开会话时自动加入 mesh')).toBeTruthy()
  })

  it('tolerates a settings describe failure and partial sections', async () => {
    // Describe fails: no switches render, no crash.
    const failing = apiClient({ peers: [], bindings: [], settingsDescribeFailsWith: { code: 'internal', message: 'gone' } })
    const failingStore = sessionStore()
    failingStore.actions.togglePanel()
    const { unmount } = render(<A2aPanel {...overlayProps()} api={failing} {...failingStore} t={makeTranslate(zh, commonZh)} />)
    await waitFor(() => {
      expect(screen.queryByLabelText('持久化保存注册名')).toBeNull()
    })
    unmount()
    // A partial section defaults the missing switches to on.
    const partial = apiClient({ peers: [], bindings: [], settingsSectionValue: {} })
    const partialStore = sessionStore()
    partialStore.actions.togglePanel()
    render(<A2aPanel {...overlayProps()} api={partial} {...partialStore} t={makeTranslate(zh, commonZh)} />)
    const switches = await screen.findAllByRole('checkbox')
    expect(switches).toHaveLength(2)
    expect((switches[0] as HTMLInputElement).checked).toBe(true)
  })

  it('toggles the auto-rejoin preference too', async () => {
    const onSettingsUpdate = vi.fn()
    const api = apiClient({ peers: [], bindings: [], onSettingsUpdate })
    const store = sessionStore()
    store.actions.togglePanel()
    render(<A2aPanel {...overlayProps()} api={api} {...store} t={makeTranslate(zh, commonZh)} />)
    const rejoinSwitch = await screen.findByLabelText('打开会话时自动加入 mesh')
    fireEvent.click(rejoinSwitch)
    await waitFor(() => {
      expect(onSettingsUpdate).toHaveBeenCalledWith({ ns: 'a2a', patch: { autoRejoin: false } })
    })
  })

  it('surfaces a settings write rejection', async () => {
    const api = apiClient({ peers: [], bindings: [], settingsUpdateFailsWith: { code: 'settings-rejected', message: 'nope' } })
    const store = sessionStore()
    store.actions.togglePanel()
    render(<A2aPanel {...overlayProps()} api={api} {...store} t={makeTranslate(zh, commonZh)} />)
    const persistSwitch = await screen.findByLabelText('持久化保存注册名')
    fireEvent.click(persistSwitch)
    expect(await screen.findByText('nope')).toBeTruthy()
  })

  it('tolerates a failed refresh after a successful join', async () => {
    const api = apiClient({
      peers: [],
      bindings: [{ hubAgentId: 'hub-main', lastSessionId: SID, updatedAt: 10 }],
      bindingsListFailsWith: { code: 'internal', message: 'bindings absent' },
    })
    const store = sessionStore()
    store.actions.togglePanel()
    render(<A2aPanel {...overlayProps()} api={api} {...store} t={makeTranslate(zh, commonZh)} />)
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'worker' } })
    fireEvent.click(screen.getByText('保存'))
    // The join itself succeeds; the follow-up refresh fails and leaves the
    // store's identity as it was.
    await waitFor(() => {
      expect(store.instance.getSnapshot().registerName).toBeNull()
    })
  })

  it('resolves the fresh identity after a successful join', async () => {
    const api = apiClient({
      peers: [{ id: 'hub-main', name: 'Hub main', transport: 'hub', target: 'demo', status: 'online', caps: [], lastActivityAt: 5 }],
      bindings: [{ hubAgentId: 'hub-main', lastSessionId: SID, updatedAt: 10 }],
    })
    const store = sessionStore()
    store.actions.togglePanel()
    render(<A2aPanel {...overlayProps()} api={api} {...store} t={makeTranslate(zh, commonZh)} />)
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'worker' } })
    fireEvent.click(screen.getByText('保存'))
    await waitFor(() => {
      expect(store.instance.getSnapshot().registerName).toBe('hub-main')
    })
  })

  it('rejects an empty name and surfaces join failures', async () => {
    const api = apiClient({ peers: [], bindings: [], joinFailsWith: { code: 'internal', message: 'conflict' } })
    const store = sessionStore()
    store.actions.togglePanel()
    render(<A2aPanel {...overlayProps()} api={api} {...store} t={makeTranslate(zh, commonZh)} />)
    // Empty name: the local validation refuses before any wire call.
    fireEvent.click(screen.getByText('保存'))
    expect(await screen.findByText(/1-64 个字符/)).toBeTruthy()
    // A real join failure surfaces the hub message.
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'worker' } })
    fireEvent.click(screen.getByText('保存'))
    expect(await screen.findByText('conflict')).toBeTruthy()
  })
})

describe('A2aView projects tab', () => {
  it('switches to the projects tab and lists the hub projects', async () => {
    const onProjectsList = vi.fn()
    const api = apiClient({
      peers: [],
      projects: [
        { name: 'main', createdAt: 1 },
        { name: 'demo', displayName: 'Demo', createdAt: 2 },
      ],
      onProjectsList,
    })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findAllByText('本会话')
    fireEvent.click(screen.getByText('项目'))
    expect(await screen.findByText('Demo')).toBeTruthy()
    expect(screen.getAllByText('main').length).toBeGreaterThan(0)
    expect(onProjectsList).toHaveBeenCalledTimes(1)
  })

  it('creates a project from the form and refreshes the list', async () => {
    const onProjectCreatePayload = vi.fn()
    const api = apiClient({ peers: [], projects: [], onProjectCreatePayload })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findAllByText('本会话')
    fireEvent.click(screen.getByText('项目'))
    await screen.findByText('创建项目')
    const inputs = screen.getAllByRole('textbox')
    fireEvent.change(inputs[0]!, { target: { value: 'demo' } })
    fireEvent.change(inputs[1]!, { target: { value: 'Demo' } })
    fireEvent.click(screen.getByText('创建'))
    await waitFor(() => {
      expect(onProjectCreatePayload).toHaveBeenCalledWith({ name: 'demo', displayName: 'Demo' })
    })
  })

  it('joins the configured project when not joined', async () => {
    const onJoinPayload = vi.fn()
    const api = apiClient({ peers: [], joined: false, onJoinPayload })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findByText(/尚未加入项目/)
    fireEvent.click(screen.getByText('项目'))
    await screen.findByText('加入')
    fireEvent.click(screen.getByText('加入'))
    await waitFor(() => {
      expect(onJoinPayload).toHaveBeenCalledWith({ sessionId: SID, as: SID })
    })
  })

  it('surfaces a banner when the project listing fails', async () => {
    const api = apiClient({ peers: [], projectsListFailsWith: { code: 'internal', message: 'hub absent' } })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findAllByText('本会话')
    fireEvent.click(screen.getByText('项目'))
    expect(await screen.findByText('hub absent')).toBeTruthy()
  })
})

describe('A2aView projects tab edge cases', () => {
  it('joins under the bound register name when one exists', async () => {
    const onJoinPayload = vi.fn()
    const api = apiClient({
      peers: [],
      joined: false,
      bindings: [{ hubAgentId: 'hub-main', lastSessionId: SID, updatedAt: 10 }],
      onJoinPayload,
    })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findByText(/尚未加入项目/)
    fireEvent.click(screen.getByText('项目'))
    await screen.findByText('加入')
    fireEvent.click(screen.getByText('加入'))
    await waitFor(() => {
      expect(onJoinPayload).toHaveBeenCalledWith({ sessionId: SID, as: 'hub-main' })
    })
  })

  it('rejects an empty project name locally', async () => {
    const api = apiClient({ peers: [], projects: [] })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findAllByText('本会话')
    fireEvent.click(screen.getByText('项目'))
    await screen.findByText('创建项目')
    fireEvent.click(screen.getByText('创建'))
    expect(await screen.findByText(/项目名不能为空/)).toBeTruthy()
  })
})

describe('A2aView projects tab failures', () => {
  it('creates without a display name and surfaces create failures', async () => {
    const onProjectCreatePayload = vi.fn()
    const api = apiClient({
      peers: [],
      projects: [],
      projectCreateFailsWith: { code: 'internal', message: 'already exists' },
      onProjectCreatePayload,
    })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findAllByText('本会话')
    fireEvent.click(screen.getByText('项目'))
    await screen.findByText('创建项目')
    const inputs = screen.getAllByRole('textbox')
    fireEvent.change(inputs[0]!, { target: { value: 'demo' } })
    fireEvent.click(screen.getByText('创建'))
    await waitFor(() => {
      expect(onProjectCreatePayload).toHaveBeenCalledWith({ name: 'demo' })
    })
    expect(await screen.findByText('already exists')).toBeTruthy()
  })

  it('surfaces a banner when the join is rejected', async () => {
    const api = apiClient({
      peers: [],
      joined: false,
      joinFailsWith: { code: 'internal', message: 'conflict' },
    })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findByText(/尚未加入项目/)
    fireEvent.click(screen.getByText('项目'))
    await screen.findByText('加入')
    fireEvent.click(screen.getByText('加入'))
    expect(await screen.findByText('conflict')).toBeTruthy()
  })
})

describe('A2aView projects tab extras', () => {
  it('switches back to the connect tab and shows the joined project card', async () => {
    const onDisconnectPayload = vi.fn()
    const api = apiClient({
      peers: [],
      project: undefined,
      projects: [{ name: 'main', createdAt: 1 }],
      onDisconnectPayload,
    })
    render(<A2aView {...kitProps()} api={api} t={makeTranslate(zh, commonZh)} />)
    await screen.findAllByText('本会话')
    fireEvent.click(screen.getByText('项目'))
    // Joined without a project name: the card falls back to the session id.
    expect(await screen.findByText(SID)).toBeTruthy()
    // The card's leave verb disconnects.
    fireEvent.click(screen.getByText('离开项目'))
    await waitFor(() => {
      expect(onDisconnectPayload).toHaveBeenCalledWith({ sessionId: SID })
    })
    // Switching back to the connect tab shows the (now left) empty state.
    fireEvent.click(screen.getByText('连接'))
    expect(await screen.findByText(/尚未加入项目/)).toBeTruthy()
  })
})
