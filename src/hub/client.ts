/**
 * The mesh hub client: typed fetch wrapper over one hub's `/api` routes.
 * The hub is a trusted-network peer (no caller authentication), mirroring
 * the omp trust model — never expose a hub URL to an untrusted network.
 * @module @dpskh/a2a/hub/client
 */

import { A2aError } from '../error.ts'
import type {
  A2aAckBatch,
  A2aBinding,
  A2aEnvelope,
  A2aInboxBatch,
  A2aMember,
  A2aMessageDraft,
  A2aProject,
} from './types.ts'

/** Wire envelope of one route call. */
type WireEnvelope = { result?: unknown; error?: { code: string; message: string } }

/** One registered lease (the token is returned exactly once, at register). */
export interface A2aLease {
  readonly member: A2aMember
  readonly leaseToken: string
}

/** Constructor options. */
export interface A2aHubClientOptions {
  /** Hub base URL, e.g. `http://127.0.0.1:4173`. */
  readonly baseUrl: string
  /** Per-request timeout in ms. */
  readonly timeoutMs?: number
}

/** Default per-request timeout. */
const DEFAULT_TIMEOUT_MS = 10_000

/**
 * The mesh hub client. One instance per joined workspace; every method maps
 * to one `/api` route on the hub.
 */
export class A2aHubClient {
  private readonly baseUrl: string
  private readonly timeoutMs: number

  /**
   * @param options - hub base URL and request timeout.
   */
  constructor(options: A2aHubClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  }

  /**
   * Create one project.
   * @param name - project name.
   * @param meta - display name and description.
   * @returns the created project.
   */
  async createProject(name: string, meta: { displayName?: string; description?: string } = {}): Promise<A2aProject> {
    const { project } = await this.call<{ project: A2aProject }>('projects.create', { name, ...meta })
    return project
  }

  /**
   * List projects.
   * @returns projects sorted by name.
   */
  async listProjects(): Promise<A2aProject[]> {
    const { projects } = await this.call<{ projects: A2aProject[] }>('projects.list', {})
    return projects
  }

  /**
   * Delete one project and its state.
   * @param name - project name.
   * @returns true when the project existed.
   */
  async deleteProject(name: string): Promise<boolean> {
    const { deleted } = await this.call<{ deleted: boolean }>('projects.delete', { name })
    return deleted
  }

  /**
   * Register this workspace as a member.
   * @param input - registration details.
   * @returns the member and its lease token.
   */
  async register(input: {
    project: string
    agentId: string
    cwd: string
    pid: number
    sessionId?: string
    caps?: readonly string[]
    displayName?: string
  }): Promise<A2aLease> {
    return this.call<A2aLease>('members.register', input)
  }

  /**
   * Refresh the membership lease.
   * @param project - project name.
   * @param agentId - member agent id.
   * @param leaseToken - the token from registration.
   * @returns the refreshed member.
   */
  async heartbeat(project: string, agentId: string, leaseToken: string): Promise<A2aMember> {
    const { member } = await this.call<{ member: A2aMember }>('members.heartbeat', { project, agentId, leaseToken })
    return member
  }

  /**
   * Leave the project.
   * @param project - project name.
   * @param agentId - member agent id.
   * @param leaseToken - the token from registration.
   * @returns true when the member was removed.
   */
  async unregister(project: string, agentId: string, leaseToken: string): Promise<boolean> {
    const { removed } = await this.call<{ removed: boolean }>('members.unregister', { project, agentId, leaseToken })
    return removed
  }

  /**
   * List project members.
   * @param project - project name.
   * @param all - include offline members.
   * @returns members sorted by agent id.
   */
  async listMembers(project: string, all = false): Promise<A2aMember[]> {
    const { members } = await this.call<{ members: A2aMember[] }>('members.list', { project, all })
    return members
  }

  /**
   * List the project's persistent session↔name bindings (offline names
   * included — bindings survive unregistration).
   * @param project - project name.
   * @returns bindings sorted by name.
   */
  async listBindings(project: string): Promise<A2aBinding[]> {
    const { bindings } = await this.call<{ bindings: A2aBinding[] }>('bindings.list', { project })
    return bindings
  }

  /**
   * Resolve the register name a session should restore.
   * @param project - project name.
   * @param sessionId - the local session id.
   * @returns the bound register name, or undefined when the session has none.
   */
  async resolveBinding(project: string, sessionId: string): Promise<string | undefined> {
    const { hubAgentId } = await this.call<{ hubAgentId?: string }>('bindings.resolve', { project, sessionId })
    return hubAgentId
  }

  /**
   * Set a binding's display name.
   * @param project - project name.
   * @param hubAgentId - the register name.
   * @param displayName - the new display name.
   * @returns the updated binding.
   */
  async renameBinding(project: string, hubAgentId: string, displayName: string): Promise<A2aBinding> {
    const { binding } = await this.call<{ binding: A2aBinding }>('bindings.rename', { project, hubAgentId, displayName })
    return binding
  }

  /**
   * Delete a binding (forgets the session↔name memory; an online member
   * under that name is untouched).
   * @param project - project name.
   * @param hubAgentId - the register name.
   * @returns true when the binding existed.
   */
  async deleteBinding(project: string, hubAgentId: string): Promise<boolean> {
    const { deleted } = await this.call<{ deleted: boolean }>('bindings.delete', { project, hubAgentId })
    return deleted
  }

  /**
   * Send one message draft.
   * @param draft - the message draft.
   * @returns the stored envelope.
   */
  async send(draft: A2aMessageDraft): Promise<A2aEnvelope> {
    const { envelope } = await this.call<{ envelope: A2aEnvelope }>('messages.send', { draft })
    return envelope
  }

  /**
   * Read pending envelopes after the cursor (does not advance it).
   * @param project - project name.
   * @param recipient - the receiving member.
   * @param cursor - last acknowledged sequence.
   * @returns the ordered batch.
   */
  async readInbox(project: string, recipient: string, cursor = 0): Promise<A2aInboxBatch> {
    const { batch } = await this.call<{ batch: A2aInboxBatch }>('inbox.read', { project, recipient, cursor })
    return batch
  }

  /**
   * Acknowledge delivered messages in stream order.
   * @param project - project name.
   * @param recipient - the acknowledging member.
   * @param messageIds - delivered message ids.
   * @returns per-message outcomes.
   */
  async ack(project: string, recipient: string, messageIds: readonly string[]): Promise<A2aAckBatch> {
    return this.call<A2aAckBatch>('inbox.ack', { project, recipient, messageIds })
  }

  /** Call one route with a timeout; transport and business errors fold into A2aError. */
  private async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort() }, this.timeoutMs)
    let response: Response
    try {
      response = await fetch(`${this.baseUrl}/api/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...params }),
        signal: controller.signal,
      })
    } catch (error) {
      const aborted = error instanceof DOMException && error.name === 'AbortError'
      throw new A2aError(
        aborted ? `hub request timed out: ${method}` : `hub request failed: ${method}`,
        'A2A_HTTP_TRANSPORT',
        { cause: error },
      )
    } finally {
      clearTimeout(timer)
    }
    if (!response.ok) {
      throw new A2aError(`hub route ${method} answered HTTP ${response.status}`, 'A2A_HTTP_STATUS')
    }
    const envelope = await response.json() as WireEnvelope
    if (envelope.error !== undefined) {
      throw new A2aError(envelope.error.message, 'A2A_REGISTRY')
    }
    if (envelope.result === undefined) {
      throw new A2aError(`hub route ${method} answered without a result`, 'A2A_HTTP_TRANSPORT')
    }
    return envelope.result as T
  }
}
