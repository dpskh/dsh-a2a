/**
 * The mesh client service (`ctx.a2aMesh`): one workspace's membership in a
 * hub project. Join registers the agent and starts the heartbeat and inbox
 * poll; the poll injects pending envelopes into the agent's session
 * (idle-aware: a follow-up turn when idle, plain context injection when
 * busy), deduplicates by msgId, and acknowledges each delivered envelope so
 * the hub's at-least-once delivery advances. Leaving stops both timers and
 * unregisters the lease.
 * @module @dpskh/a2a/mesh
 */

import { Service, type Context } from 'cordis'
import { randomUUID } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { A2aError } from './error.ts'
import { A2aHubClient } from './hub/client.ts'
import type { A2aEnvelope, A2aMember, A2aProject } from './hub/types.ts'
import { HEARTBEAT_MS } from './hub/registry.ts'

declare module 'cordis' {
  interface Events {
    /**
     * Membership changed on the mesh (join or leave).
     * @param payload - project, agent id, and the new joined state.
     * @mode emit
     */
    'a2a/mesh-changed'(payload: { project: string; agentId: string; joined: boolean }): void
  }
}

/** Mesh client configuration. */
export interface MeshConfig {
  /** Hub base URL, e.g. `http://127.0.0.1:4173`; omit to follow the
   * in-process hub host's bound address. */
  readonly hubUrl?: string
  /** Project to join. */
  readonly project: string
  /** Membership agent id (defaults to the owning session's agent id). */
  readonly agentId?: string
  /** Capability flags advertised to other members. */
  readonly caps?: string[]
  /** Inbox poll cadence in ms. */
  readonly pollIntervalMs?: number
  /** Heartbeat cadence in ms. */
  readonly heartbeatMs?: number
}

/** Default inbox poll cadence. */
const DEFAULT_POLL_MS = 1_000

/** The outbound reply guidance shared by the send tool and commands. */
export const ASYNC_REPLY_GUIDANCE =
  'Inbound messages and replies are injected automatically. '
  + 'Never wait, sleep, or poll the inbox for a reply after send. '
  + 'Continue independent work; the reply will arrive as a future turn or context.'

/** One member view plus its connection metadata. */
export interface A2aMeshStatus {
  readonly joined: boolean
  readonly project?: string
  readonly agentId?: string
  readonly members: readonly A2aMember[]
  readonly projects: readonly A2aProject[]
}

/**
 * The mesh client. Membership and delivery ride the hub; this service owns
 * the local lease, the timers, and the injection pipeline.
 */
export class A2aMeshService extends Service {
  static inject = ['agents']

  private readonly config: MeshConfig
  private client: A2aHubClient | undefined
  private leaseToken: string | undefined
  private joinedAgentId: string | undefined
  private cursor = 0
  private readonly injected = new Set<string>()
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined
  private pollTimer: ReturnType<typeof setInterval> | undefined
  private polling = false

  /**
   * @param ctx - Cordis context with the agent registry.
   * @param config - mesh membership configuration.
   */
  constructor(ctx: Context, config: MeshConfig) {
    super(ctx, 'a2aMesh')
    this.config = config
  }

  /**
   * The hub client, created on first use: `hubUrl` may be omitted to follow
   * an in-process hub host, whose port is only known after its async bind —
   * hence the lazy resolution instead of a constructor-time client.
   */
  private hubClient(): A2aHubClient {
    if (this.client === undefined) {
      const configured = this.config.hubUrl
      if (configured === undefined) {
        const hub = this.ctx.get('a2aHub')
        const url = hub?.url
        if (url === undefined) {
          throw new A2aError('mesh has no hubUrl and no in-process hub is listening', 'A2A_CLIENT_JOIN')
        }
        this.client = new A2aHubClient({ baseUrl: url })
      } else {
        this.client = new A2aHubClient({ baseUrl: configured })
      }
    }
    return this.client
  }

  /**
   * Whether this workspace is currently joined.
   * @returns true when a lease is held.
   */
  get joined(): boolean {
    return this.leaseToken !== undefined
  }

  /**
   * Join the configured project: register, then start heartbeat and poll.
   * Idempotent — joining while joined refreshes the heartbeat. The agent id
   * is the owning session's agent id (the session the replies inject into).
   * @param agentId - the session agent id to register as; defaults to the
   * configured `agentId`.
   * @returns the membership status.
   */
  async join(agentId?: string): Promise<A2aMeshStatus> {
    const resolved = this.resolveAgentId(agentId)
    this.joinedAgentId = resolved
    if (this.leaseToken !== undefined) {
      await this.heartbeatOnce()
    } else {
      const lease = await this.hubClient().register({
        project: this.config.project,
        agentId: resolved,
        cwd: process.cwd(),
        pid: process.pid,
        sessionId: resolved,
        caps: this.config.caps ?? [],
      })
      this.leaseToken = lease.leaseToken
      this.cursor = 0
      this.startTimers()
      this.ctx.emit('a2a/mesh-changed', { project: this.config.project, agentId: resolved, joined: true })
    }
    return this.status()
  }

  /**
   * Leave the project: stop timers and unregister the lease. Idempotent.
   * @returns the final status.
   */
  async leave(): Promise<A2aMeshStatus> {
    this.stopTimers()
    const token = this.leaseToken
    this.leaseToken = undefined
    if (token !== undefined) {
      try {
        await this.hubClient().unregister(this.config.project, this.resolveAgentId(undefined), token)
      } catch {
        // The hub may be gone; the lease expires on its own then.
      }
      this.ctx.emit('a2a/mesh-changed', { project: this.config.project, agentId: this.resolveAgentId(undefined), joined: false })
    }
    return this.status()
  }

  /**
   * Send one message to a member.
   * @param to - recipient member agent id.
   * @param text - message text.
   * @param options - optional sender (defaults to the membership agent id)
   * and the raw message id being replied to.
   * @returns the stored envelope.
   */
  async send(to: string, text: string, options: { from?: string; replyTo?: string } = {}): Promise<A2aEnvelope> {
    this.requireJoined()
    return this.hubClient().send({
      msgId: randomUUID(),
      project: this.config.project,
      from: options.from ?? this.resolveAgentId(undefined),
      to,
      text,
      ...(options.replyTo === undefined ? {} : { replyTo: options.replyTo }),
    })
  }

  /**
   * Read pending inbox envelopes without acknowledging them (one-off
   * inspection; the poll pipeline acknowledges what it delivers).
   * @returns the pending batch.
   */
  async inbox(): Promise<readonly A2aEnvelope[]> {
    this.requireJoined()
    return this.hubClient().readInbox(this.config.project, this.resolveAgentId(undefined), this.cursor).then(batch => batch.envelopes)
  }

  /**
   * Create one project on the hub.
   * @param name - project name.
   * @param meta - display name and description.
   * @returns the created project.
   */
  async createProject(name: string, meta: { displayName?: string; description?: string } = {}): Promise<A2aProject> {
    return this.hubClient().createProject(name, meta)
  }

  /**
   * Delete one project and its state.
   * @param name - project name.
   * @returns true when the project existed.
   */
  async deleteProject(name: string): Promise<boolean> {
    return this.hubClient().deleteProject(name)
  }

  /** List hub projects. */
  async listProjects(): Promise<A2aProject[]> {
    return this.hubClient().listProjects()
  }

  /** Current status: membership, members, and projects. */
  async status(): Promise<A2aMeshStatus> {
    const joined = this.joined
    if (!joined) {
      return { joined: false, members: [], projects: await this.hubClient().listProjects() }
    }
    const project = this.config.project
    const agentId = this.resolveAgentId(undefined)
    const [members, projects] = await Promise.all([
      this.hubClient().listMembers(project),
      this.hubClient().listProjects(),
    ])
    return { joined: true, project, agentId, members, projects }
  }

  /** The membership agent id: the joined id, the caller's, else config. */
  private resolveAgentId(fallback: string | undefined): string {
    const agentId = this.joinedAgentId ?? fallback ?? this.config.agentId
    if (agentId === undefined) {
      throw new A2aError('mesh join needs an agentId (the owning session agent id)', 'A2A_CLIENT_JOIN')
    }
    return agentId
  }

  private requireJoined(): void {
    if (this.leaseToken === undefined) {
      throw new A2aError('not joined: run /a2a join first', 'A2A_CLIENT_JOIN')
    }
  }

  /** One lease refresh. */
  private async heartbeatOnce(): Promise<void> {
    const token = this.leaseToken
    /* v8 ignore next 1 -- defensive: the timer only runs while joined */
    if (token === undefined) return
    await this.hubClient().heartbeat(this.config.project, this.resolveAgentId(undefined), token)
  }

  /** Start the heartbeat and poll timers (idempotent). */
  private startTimers(): void {
    /* v8 ignore next 1 -- defensive: join starts timers exactly once */
    if (this.heartbeatTimer !== undefined) return
    // The timer callbacks are thin forwards into the covered methods; the
    // real-clock cadence means v8 coverage never observes them at test
    // boundaries, so they carry the ignore alongside the reason.
    /* v8 ignore start -- real-clock timer callbacks, covered via the methods they call */
    const heartbeatMs = this.config.heartbeatMs ?? HEARTBEAT_MS
    this.heartbeatTimer = setInterval(() => {
      void this.heartbeatOnce().catch(() => {})
    }, heartbeatMs)
    const pollMs = this.config.pollIntervalMs ?? DEFAULT_POLL_MS
    this.pollTimer = setInterval(() => {
      void this.pollNow()
    }, pollMs)
    /* v8 ignore stop */
  }

  /** Stop both timers (idempotent). */
  private stopTimers(): void {
    if (this.heartbeatTimer !== undefined) clearInterval(this.heartbeatTimer)
    if (this.pollTimer !== undefined) clearInterval(this.pollTimer)
    this.heartbeatTimer = undefined
    this.pollTimer = undefined
  }

  /**
   * Run one poll cycle immediately: read pending envelopes, inject them
   * (idle-aware), and acknowledge the delivered batch. The background timer
   * calls this on its cadence; callers may also invoke it directly to drain
   * the inbox on demand.
   * @returns resolution after the cycle (delivery + acknowledgment).
   */
  async pollNow(): Promise<void> {
    /* v8 ignore next 1 -- defensive: concurrent poll re-entry, the timer plus a manual drain */
    if (this.polling || this.leaseToken === undefined) return
    this.polling = true
    try {
      const agent = this.owningAgent()
      if (agent === undefined) return
      const batch = await this.hubClient().readInbox(this.config.project, this.resolveAgentId(undefined), this.cursor)
      const delivered: string[] = []
      for (const envelope of batch.envelopes) {
        if (envelope.kind === 'delivery_receipt') continue
        /* v8 ignore next 4 -- redelivery guard: fires only when an ack failed after injection (hub ack idempotency covers it end to end) */
        if (this.injected.has(envelope.msgId)) {
          delivered.push(envelope.msgId)
          continue
        }
        this.injectEnvelope(agent, envelope)
        this.injected.add(envelope.msgId)
        delivered.push(envelope.msgId)
      }
      if (delivered.length > 0) {
        const acked = await this.hubClient().ack(this.config.project, this.resolveAgentId(undefined), delivered)
        const cursor = acked.acknowledgments
          .map(ack => ack.serverSequence)
          .reduce((max, seq) => Math.max(max, seq), this.cursor)
        this.cursor = cursor
      }
    } catch {
      // Transient hub failures leave the cursor untouched; the next poll
      // retries the same batch (at-least-once semantics).
      /* v8 ignore next 1 -- defensive: transient-failure swallow, covered by design */
    } finally {
      this.polling = false
    }
  }

  /** The owning agent for injection, when registered. */
  private owningAgent(): Agent | undefined {
    return this.ctx.agents.get(SessionId(this.resolveAgentId(undefined)))
  }

  /** Deliver one envelope to the owning agent, idle-aware. */
  private injectEnvelope(agent: Agent, envelope: A2aEnvelope): void {
    const message = createUserMessage({
      content: [{ type: 'text', text: envelope.text }],
      source: { kind: 'a2a', msgId: envelope.msgId },
    })
    if (agent.status === 'idle') {
      // A follow-up turn wakes the driver and processes the reply now.
      agent.followup(message)
    } else {
      // Plain context injection: the running turn keeps the floor.
      agent.inject(message)
    }
  }
}
