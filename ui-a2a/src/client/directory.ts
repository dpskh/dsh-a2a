/**
 * Per-session A2A directory: one host snapshot shared by the page, badge,
 * and composer panel. Host invalidations trigger one refresh; generation
 * tracking prevents stale requests from overwriting a newer mutation.
 */
import type {
  A2aProjectView, A2aSnapshot, IApiClient, RpcError, RpcResponse, SessionId,
} from '@deepseek-ai/dsh-client-connection/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'

/** Shared A2A state rendered by every browser surface. */
export interface A2aDirectoryState {
  snapshot: A2aSnapshot | null
  status: 'idle' | 'loading' | 'ready' | 'mutating' | 'error'
  error: RpcError | null
}

/** One session's A2A controller. */
export class A2aDirectory {
  /** The shared observable snapshot. */
  readonly store: SnapshotStore<A2aDirectoryState> = createSnapshotStore({
    snapshot: null,
    status: 'idle',
    error: null,
  })

  private generation = 0
  private disposed = false
  private refreshQueued = false

  /** React-compatible subscription without exposing an unbound store method. */
  readonly subscribe = (listener: () => void): (() => void) => this.store.subscribe(listener)

  /** Read the current immutable directory snapshot. */
  readonly getSnapshot = (): A2aDirectoryState => this.store.getSnapshot()

  /**
   * @param a2a - host A2A gateway.
   * @param sessionId - owning session.
   */
  constructor(
    private readonly a2a: IApiClient['a2a'],
    private readonly sessionId: SessionId,
  ) {}

  /** Refresh the complete A2A state. */
  async load(): Promise<void> {
    const generation = ++this.generation
    this.store.update((state) => {
      state.status = state.snapshot === null ? 'loading' : 'ready'
      state.error = null
    })
    const { result } = await this.a2a.snapshot({ sessionId: this.sessionId })
    if (this.disposed || generation !== this.generation) return
    if (!result.ok) {
      this.store.update((state) => {
        state.status = 'error'
        state.error = result.error
      })
      return
    }
    this.store.update((state) => {
      state.snapshot = result.value
      state.status = 'ready'
      state.error = null
    })
  }

  /** Coalesce one Host invalidation into one authoritative refresh. */
  invalidate(): void {
    if (this.disposed || this.refreshQueued) return
    this.refreshQueued = true
    if (this.store.getSnapshot().status === 'mutating') return
    queueMicrotask(() => {
      if (this.disposed || !this.refreshQueued) return
      this.refreshQueued = false
      void this.load()
    })
  }

  /**
   * Connect the session, then replace state from the authoritative snapshot.
   * @param project - destination project name.
   * @param name - roster name claimed by the session.
   * @returns whether the mutation completed and the snapshot was refreshed.
   */
  async connect(project: string, name: string): Promise<boolean> {
    return this.mutate(() => this.a2a.connect({ sessionId: this.sessionId, project, name }))
  }

  /**
   * Disconnect the session, then replace state from the authoritative snapshot.
   * @returns whether the mutation completed and the snapshot was refreshed.
   */
  async disconnect(): Promise<boolean> {
    return this.mutate(() => this.a2a.disconnect({ sessionId: this.sessionId }))
  }

  /**
   * Create a project and refresh the complete state.
   * @param name - stable project name.
   * @param displayName - optional display label.
   * @returns the created project, or null when the host rejects the mutation.
   */
  async createProject(name: string, displayName?: string): Promise<A2aProjectView | null> {
    const generation = ++this.generation
    this.store.update((state) => { state.status = 'mutating'; state.error = null })
    const { result } = await this.a2a.projectCreate({
      name,
      ...(displayName === undefined ? {} : { displayName }),
    })
    if (this.disposed || generation !== this.generation) return null
    if (!result.ok) {
      this.store.update((state) => { state.status = 'error'; state.error = result.error })
      if (this.refreshQueued) {
        this.refreshQueued = false
        void this.load()
      }
      return null
    }
    this.refreshQueued = false
    await this.load()
    return result.value.project
  }

  /** Clear one visible error without changing the last good snapshot. */
  clearError(): void {
    this.store.update((state) => {
      state.error = null
      if (state.status === 'error') state.status = state.snapshot === null ? 'idle' : 'ready'
    })
  }

  /** Host generation reset: discard stale state and re-baseline. */
  resetConnected(): void {
    if (this.disposed) return
    ++this.generation
    this.refreshQueued = false
    this.store.update((state) => {
      state.snapshot = null
      state.status = 'idle'
      state.error = null
    })
    void this.load()
  }

  /** Scope teardown prevents late responses from writing. */
  dispose(): void {
    this.refreshQueued = false
    this.disposed = true
    ++this.generation
  }

  private async mutate(
    call: () => Promise<RpcResponse<unknown>>,
  ): Promise<boolean> {
    const generation = ++this.generation
    this.store.update((state) => { state.status = 'mutating'; state.error = null })
    const { result } = await call()
    if (this.disposed || generation !== this.generation) return false
    if (!result.ok) {
      this.store.update((state) => { state.status = 'error'; state.error = result.error })
      if (this.refreshQueued) {
        this.refreshQueued = false
        void this.load()
      }
      return false
    }
    this.refreshQueued = false
    await this.load()
    return true
  }
}
