/**
 * The mesh client service (`ctx.a2aMesh`): one workspace's membership in a
 * hub project. Membership is per agent: each agent id that joins holds its
 * own lease, inbox cursor, and delivery set on the hub, and the shared poll
 * pipeline reads every joined agent's inbox, injects pending messages into
 * that agent's session (idle-aware: a follow-up turn when idle, plain
 * context injection when busy), deduplicating by msgId and acknowledging
 * every pending envelope — delivery receipts included, since the hub's
 * strictly ordered acks would otherwise block any message behind a receipt
 * — so the hub's at-least-once delivery advances. One membership's poll
 * failure is isolated to that membership; the other agents' delivery keeps
 * running and the next cycle retries the failed batch. Leaving stops the
 * timers once empty and unregisters the lease.
 * @module @dpskh/a2a/mesh
 */

import { Service, type Context } from 'cordis'
import { randomUUID } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { A2aError } from './error.ts'
import { A2aHubClient } from './hub/client.ts'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
import type { A2aBinding, A2aEnvelope, A2aMember, A2aProject } from './hub/types.ts'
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
  /** Project to join; defaults to `main`. */
  readonly project?: string
  /** Default membership agent id (each agent may override on join). */
  readonly agentId?: string
  /** Capability flags advertised to other members. */
  readonly caps?: string[]
  /** Inbox poll cadence in ms. */
  readonly pollIntervalMs?: number
  /** Heartbeat cadence in ms. */
  readonly heartbeatMs?: number
  /**
   * Whether session↔register-name bindings persist on the hub. When true
   * (default), a join without an explicit `as` restores the session's last
   * registered name, and registrations upsert the binding. When false, the
   * mesh behaves exactly like the pre-binding version: names are one-shot
   * and forgotten on leave.
   */
  readonly persistBindings?: boolean
  /**
   * Whether a session that has a persisted binding auto-joins back when its
   * agent registers (a returning session reclaims its register name without
   * an explicit join). Defaults to true; fresh sessions without a binding
   * never join uninvited.
   */
  readonly autoRejoin?: boolean
}

/** Default inbox poll cadence. */
const DEFAULT_POLL_MS = 1_000

/** Default project when the config omits one. */
export const DEFAULT_PROJECT = 'main'

/** The outbound reply guidance shared by the send tool and commands. */
export const ASYNC_REPLY_GUIDANCE =
  'Inbound messages and replies are injected automatically. '
  + 'Never wait, sleep, or poll the inbox for a reply after send. '
  + 'Continue independent work; the reply will arrive as a future turn or context.'

/** Canonical source for the injected reply reminder (plugin provenance, same family as the rewind guard). */
export const A2A_REPLY_REMINDER_SOURCE = Object.freeze({ kind: 'plugin', plugin: 'a2a' } as const)

/** The reminder the model sees when it ends a turn with an unanswered expect-reply message. */
export const A2A_REPLY_REMINDER_TEXT = [
  'You have an unanswered mesh message: a peer sent you a message expecting a reply and you have not sent one back yet.',
  'If a reply is warranted, call `a2a_send` to the peer now; if the message genuinely needs no reply, end the turn as usual.',
].join(' ')

/** One member view plus its connection metadata. */
export interface A2aMeshStatus {
  readonly joined: boolean
  readonly project?: string
  readonly agentId?: string
  readonly members: readonly A2aMember[]
  readonly projects: readonly A2aProject[]
}

/** One agent's membership state on the hub. */
interface Membership {
  /** The agent id this membership is registered under on the hub. */
  readonly hubAgentId: string
  readonly leaseToken: string
  cursor: number
  readonly injected: Set<string>
  /** When this member last received an inbound message that expects a reply. */
  lastNeedReplyAt?: number
  /** When this member last sent any mesh message (a reply counts). */
  lastRepliedAt?: number
}

/**
 * The mesh client. Membership and delivery ride the hub; this service owns
 * the per-agent leases, the timers, and the injection pipeline. Every
 * operation addresses one agent id — the default resolves through the
 * configured `agentId`, and callers that know their session (commands,
 * tools, the web domain) pass it explicitly. The membership table is keyed
 * by the local session agent id; the hub-registered name may differ when
 * the caller joined with `--as`. Memberships track their agent's lifetime:
 * when an agent is disposed (its session closed), its lease is unregistered
 * automatically, so a dead session can never masquerade as an online member.
 */
export class A2aMeshService extends Service {
  static inject = ['agents']

  private readonly config: MeshConfig
  private client: A2aHubClient | undefined
  private readonly memberships = new Map<string, Membership>()
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined
  private pollTimer: ReturnType<typeof setInterval> | undefined
  private polling = false
  private lifecycleListening = false
  /** Ghost memberships (joined for an agent that never registered) warned once. */
  private readonly ghostWarned = new Set<string>()
  /** Agents+turn already shown the reply reminder, so a refused reply cannot trap the turn. */
  private readonly reminded = new Set<string>()

  /**
   * @param ctx - Cordis context with the agent registry.
   * @param config - mesh membership configuration.
   */
  constructor(ctx: Context, config: MeshConfig) {
    super(ctx, 'a2aMesh')
    this.config = config
    // The lifecycle listeners must be live from service activation, not from
    // the first join: a cold start (web restart, GUI opening) creates agents
    // before any join exists, so an auto-rejoin that only listened after the
    // first join would miss every `agent/created` of the new process.
    this.ensureLifecycleListener()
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
   * Whether any agent of this workspace is currently joined.
   * @returns true when at least one lease is held.
   */
  get joined(): boolean {
    return this.memberships.size > 0
  }

  /**
   * The joined agent ids of this workspace.
   * @returns the agent ids in join order.
   */
  joinedAgents(): string[] {
    return [...this.memberships.keys()]
  }

  /**
   * Join the configured project as one agent: register, then start the
   * shared timers. Idempotent per agent — joining an already-joined agent
   * refreshes its heartbeat. The membership is keyed by the local session
   * agent id; `as` overrides the name registered on the hub (defaults to
   * the session agent id, or — when bindings persist — to the session's
   * last registered name).
   * @param agentId - the local session agent id to register as; defaults to
   * the configured `agentId`.
   * @param as - the hub-registered agent id, when it differs from the local
   * session id (`/a2a join --as`).
   * @returns the membership status of that agent.
   */
  async join(agentId?: string, as?: string): Promise<A2aMeshStatus> {
    const resolved = this.resolveAgentId(agentId)
    const hubAgentId = as ?? await this.resolveRegisteredName(resolved)
    const existing = this.memberships.get(resolved)
    if (existing !== undefined && existing.hubAgentId === hubAgentId) {
      await this.heartbeatOnce(resolved)
      return this.status(resolved)
    }
    if (existing !== undefined) {
      // Rename: release the old lease (leave emits the removal, stops the
      // timers when empty), then register under the new name below.
      await this.leave(resolved)
    }
    const lease = await this.hubClient().register({
      project: this.projectName(),
      agentId: hubAgentId,
      cwd: process.cwd(),
      pid: process.pid,
      sessionId: resolved,
      caps: this.config.caps ?? [],
    })
    this.memberships.set(resolved, { hubAgentId, leaseToken: lease.leaseToken, cursor: 0, injected: new Set() })
    this.ghostWarned.delete(resolved)
    this.ensureLifecycleListener()
    this.startTimers()
    this.ctx.emit('a2a/mesh-changed', { project: this.projectName(), agentId: hubAgentId, joined: true })
    return this.status(resolved)
  }

  /**
   * The register name for a join without an explicit `as`: the session's
   * persisted binding when bindings are enabled, else the session id.
   * @param sessionId - the local session agent id.
   * @returns the register name to use.
   */
  private async resolveRegisteredName(sessionId: string): Promise<string> {
    if (!this.preferences().persistBindings) return sessionId
    return (await this.hubClient().resolveBinding(this.projectName(), sessionId)) ?? sessionId
  }

  /** The project name: the configured one, or the default. */
  private projectName(): string {
    return this.config.project ?? DEFAULT_PROJECT
  }

  /**
   * The effective mesh-behavior preferences: the user settings section
   * (when a settings service is mounted) overrides the composition config.
   * @returns the resolved persistBindings/autoRejoin pair.
   */
  private preferences(): { persistBindings: boolean; autoRejoin: boolean } {
    const settings = this.ctx.get('settings')
    const stored = settings === undefined
      ? undefined
      : settings.get(settingsNamespace('a2a')) as { persistBindings?: boolean; autoRejoin?: boolean } | undefined
    return {
      persistBindings: stored?.persistBindings ?? this.config.persistBindings ?? true,
      autoRejoin: stored?.autoRejoin ?? this.config.autoRejoin ?? true,
    }
  }

  /**
   * Leave the project as one agent: stop the shared timers when the last
   * member leaves, and unregister the lease. Idempotent.
   * @param agentId - the agent id to unregister; defaults to the configured
   * `agentId`.
   * @returns the final status of that agent.
   */
  async leave(agentId?: string): Promise<A2aMeshStatus> {
    const resolved = this.resolveOptionalAgentId(agentId)
    if (resolved !== undefined) {
      const membership = this.memberships.get(resolved)
      if (membership !== undefined) {
        this.memberships.delete(resolved)
        try {
          await this.hubClient().unregister(this.projectName(), membership.hubAgentId, membership.leaseToken)
        } catch {
          // The hub may be gone; the lease expires on its own then.
        }
        this.ctx.emit('a2a/mesh-changed', { project: this.projectName(), agentId: membership.hubAgentId, joined: false })
        if (this.memberships.size === 0) this.stopTimers()
      }
    }
    return this.status(resolved)
  }

  /**
   * Register the agent-lifecycle listeners once: a disposed member's agent
   * auto-leaves (deliveries pause, the hub stops showing a dead session as
   * online), and — when `autoRejoin` is enabled — a newly registered agent
   * with a persisted binding auto-joins back (a returning session reclaims
   * its register name without an explicit join). The listeners live on the
   * root context (agent lifecycle emits through the agent's own scope) and
   * are unregistered with this service's fiber.
   */
  private ensureLifecycleListener(): void {
    if (this.lifecycleListening) return
    this.lifecycleListening = true
    this.ctx.effect(() => {
      const offDisposed = this.ctx.root.on('agent/disposed', ({ agent }) => {
        this.handleAgentDisposed(agent.id)
      })
      const offCreated = this.ctx.root.on('agent/created', ({ agent }) => {
        this.handleAgentCreated(agent.id)
      })
      const offReminder = this.ctx.root.on('agent/turn-stopping', ({ agent, turn }) => {
        this.remindUnreplied(agent, turn)
      })
      return () => {
        offDisposed()
        offCreated()
        offReminder()
      }
    })
  }

  /**
   * The reply reminder (rewind-guard style): when a member tries to end a
   * turn with an inbound expect-reply message still unanswered, inject a
   * standing reminder into its next-step inbox so the turn loop keeps
   * running and the model replies with `a2a_send` instead of closing on the
   * peer. One reminder per agent per turn, so a deliberate "no reply needed"
   * decision cannot trap the turn in a reminder loop.
   */
  private remindUnreplied(agent: Agent, turn: number): void {
    const membership = this.memberships.get(agent.id)
    const lastNeedReplyAt = membership?.lastNeedReplyAt
    if (lastNeedReplyAt === undefined) return
    if ((membership?.lastRepliedAt ?? 0) >= lastNeedReplyAt) return
    const key = `${agent.id}:${turn}`
    if (this.reminded.has(key)) return
    this.reminded.add(key)
    agent.inject(createUserMessage({
      content: [{ type: 'text', text: A2A_REPLY_REMINDER_TEXT }],
      source: A2A_REPLY_REMINDER_SOURCE,
    }))
  }

  /** Auto-leave the membership of a disposed agent, if any. */
  private handleAgentDisposed(agentId: string): void {
    if (!this.memberships.has(agentId)) return
    // Defensive: leave() tolerates a vanished hub itself; this guards its
    // remaining surface so the lifecycle listener never rejects.
    /* v8 ignore next 4 -- defensive: see above, the listener never rejects */
    void this.leave(agentId).catch((error: unknown) => {
      this.ctx.logger.warn(`a2a mesh: failed to leave disposed member "${agentId}": ${String(error)}`)
    })
  }

  /**
   * Auto-rejoin a newly registered agent when autoRejoin is enabled and the
   * session has a persisted binding — only returning sessions rejoin, so a
   * fresh session (or one with bindings disabled) never joins uninvited.
   * Failures degrade to a warning: a transient hub or an unknown project
   * must not block session startup.
   */
  private handleAgentCreated(agentId: string): void {
    if (!this.preferences().autoRejoin) return
    if (this.memberships.has(agentId)) return
    void this.resolveRegisteredName(agentId).then((name) => {
      if (name === agentId) return
      return this.join(agentId)
    }).catch((error: unknown) => {
      this.ctx.logger.warn(`a2a mesh: auto-rejoin failed for "${agentId}": ${String(error)}`)
    })
  }

  /**
   * List the project's persistent session↔name bindings (offline names
   * included — bindings survive unregistration). Project-level, not tied to
   * one membership.
   * @returns bindings sorted by name.
   */
  async listBindings(): Promise<A2aBinding[]> {
    return this.hubClient().listBindings(this.projectName())
  }

  /**
   * Set a binding's display name (UI-owned presentation).
   * @param hubAgentId - the register name.
   * @param displayName - the new display name.
   * @returns the updated binding.
   */
  async renameBinding(hubAgentId: string, displayName: string): Promise<A2aBinding> {
    return this.hubClient().renameBinding(this.projectName(), hubAgentId, displayName)
  }

  /**
   * Delete a binding (forgets the session↔name memory; an online member
   * under that name is untouched).
   * @param hubAgentId - the register name.
   * @returns true when the binding existed.
   */
  async deleteBinding(hubAgentId: string): Promise<boolean> {
    return this.hubClient().deleteBinding(this.projectName(), hubAgentId)
  }

  /**
   * Send one message to a member.
   * @param to - recipient member agent id.
   * @param text - message text.
   * @param options - optional sender (defaults to the configured agent id)
   * and the raw message id being replied to.
   * @returns the stored envelope.
   */
  /**
   * Send one message to a mesh member.
   * @param to - the recipient's hub agent id.
   * @param text - the message text.
   * @param options - optional sender (defaults to the configured agent id),
   * the raw message id being replied to, and whether a reply is expected
   * (default true; the recipient's mesh reminds its agent when the message
   * stays unanswered).
   * @returns the stored envelope.
   */
  async send(
    to: string,
    text: string,
    options: { from?: string; replyTo?: string; expectReply?: boolean } = {},
  ): Promise<A2aEnvelope> {
    const sender = this.resolveMembership(options.from)
    const envelope = await this.hubClient().send({
      msgId: randomUUID(),
      project: this.projectName(),
      from: sender.state.hubAgentId,
      to,
      text,
      ...(options.replyTo === undefined ? {} : { replyTo: options.replyTo }),
      ...(options.expectReply === undefined ? {} : { expectReply: options.expectReply }),
    })
    // A successful send answers any pending expect-reply message: the reply
    // reminder must not fire for a member that has already responded.
    sender.state.lastRepliedAt = Date.now()
    return envelope
  }

  /**
   * Read one agent's pending inbox envelopes without acknowledging them
   * (one-off inspection; the poll pipeline acknowledges what it delivers).
   * @param agentId - the agent whose inbox to read; defaults to the
   * configured `agentId`.
   * @returns the pending batch.
   */
  async inbox(agentId?: string): Promise<readonly A2aEnvelope[]> {
    const membership = this.resolveMembership(agentId)
    const { hubAgentId, cursor } = membership.state
    return this.hubClient().readInbox(this.projectName(), hubAgentId, cursor).then(batch => batch.envelopes)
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

  /**
   * List hub projects.
   * @returns projects sorted by name.
   */
  async listProjects(): Promise<A2aProject[]> {
    return this.hubClient().listProjects()
  }

  /**
   * One agent's current status: its membership, the project members, and
   * the hub projects.
   * @param agentId - the agent to report; defaults to the configured
   * `agentId`.
   * @returns the status view.
   */
  async status(agentId?: string): Promise<A2aMeshStatus> {
    const resolved = this.resolveOptionalAgentId(agentId)
    const membership = resolved === undefined ? undefined : this.memberships.get(resolved)
    if (membership === undefined) {
      return { joined: false, members: [], projects: await this.hubClient().listProjects() }
    }
    const project = this.projectName()
    const [members, projects] = await Promise.all([
      this.hubClient().listMembers(project),
      this.hubClient().listProjects(),
    ])
    return { joined: true, project, agentId: membership.hubAgentId, members, projects }
  }

  /** The membership agent id: the caller's, else config. */
  private resolveAgentId(fallback: string | undefined): string {
    const agentId = fallback ?? this.config.agentId
    if (agentId === undefined) {
      throw new A2aError('mesh join needs an agentId (the owning session agent id)', 'A2A_CLIENT_JOIN')
    }
    return agentId
  }

  /** The caller's agent id: the argument, else config, else the sole member. */
  private resolveOptionalAgentId(fallback: string | undefined): string | undefined {
    if (fallback !== undefined) return fallback
    if (this.config.agentId !== undefined) return this.config.agentId
    // Single-member convenience: a service configured without agentId falls
    // back to its only membership, so legacy callers without an explicit id
    // still address the one joined agent.
    if (this.memberships.size === 1) {
      return this.memberships.keys().next().value
    }
    return undefined
  }

  /** Resolve the membership state of an agent that must be joined. */
  private resolveMembership(fallback: string | undefined): { agentId: string; state: Membership } {
    const resolved = this.resolveOptionalAgentId(fallback)
    const state = resolved === undefined ? undefined : this.memberships.get(resolved)
    if (resolved === undefined || state === undefined) {
      throw new A2aError('not joined: run /a2a join first', 'A2A_CLIENT_JOIN')
    }
    return { agentId: resolved, state }
  }

  /** One lease refresh. */
  private async heartbeatOnce(agentId: string): Promise<void> {
    const membership = this.memberships.get(agentId)
    /* v8 ignore next 1 -- defensive: the timer only runs while joined */
    if (membership === undefined) return
    await this.hubClient().heartbeat(this.projectName(), membership.hubAgentId, membership.leaseToken)
  }

  /** Start the shared heartbeat and poll timers (idempotent). */
  private startTimers(): void {
    /* v8 ignore next 1 -- defensive: join starts timers exactly once */
    if (this.heartbeatTimer !== undefined) return
    // The timer callbacks are thin forwards into the covered methods; the
    // real-clock cadence means v8 coverage never observes them at test
    // boundaries, so they carry the ignore alongside the reason.
    /* v8 ignore start -- real-clock timer callbacks, covered via the methods they call */
    const heartbeatMs = this.config.heartbeatMs ?? HEARTBEAT_MS
    this.heartbeatTimer = setInterval(() => {
      for (const agentId of this.memberships.keys()) {
        void this.heartbeatOnce(agentId).catch(() => {})
      }
    }, heartbeatMs)
    const pollMs = this.config.pollIntervalMs ?? DEFAULT_POLL_MS
    this.pollTimer = setInterval(() => {
      void this.pollNow()
    }, pollMs)
    /* v8 ignore stop */
  }

  /** Stop both timers (idempotent). */
  private stopTimers(): void {
    /* v8 ignore start -- defensive: leave/teardown stops timers at most once */
    if (this.heartbeatTimer !== undefined) clearInterval(this.heartbeatTimer)
    if (this.pollTimer !== undefined) clearInterval(this.pollTimer)
    /* v8 ignore stop */
    this.heartbeatTimer = undefined
    this.pollTimer = undefined
  }

  /**
   * Run one poll cycle immediately: read every joined agent's pending
   * envelopes, inject them (idle-aware) into that agent, and acknowledge
   * the delivered batches. The background timer calls this on its cadence;
   * callers may also invoke it directly to drain the inbox on demand. One
   * membership's failure (a transient hub error, an injection throw) is
   * logged and isolated: its cursor stays put for the next cycle's
   * at-least-once retry, while the remaining memberships keep delivering.
   * @returns resolution after the cycle (delivery + acknowledgment).
   */
  async pollNow(): Promise<void> {
    /* v8 ignore next 1 -- defensive: concurrent poll re-entry, the timer plus a manual drain */
    if (this.polling || this.memberships.size === 0) return
    this.polling = true
    try {
      for (const [agentId, membership] of this.memberships) {
        try {
          await this.pollMembership(agentId, membership)
        } catch (error) {
          // Transient hub failures and injection throws leave this
          // membership's cursor untouched; the next poll retries the same
          // batch (at-least-once semantics), and the other memberships are
          // not starved by this one's failure.
          this.ctx.logger.warn(`a2a mesh: poll failed for "${agentId}": ${String(error)}`)
        }
      }
    } finally {
      this.polling = false
    }
  }

  /** Deliver and acknowledge one membership's pending batch. */
  private async pollMembership(agentId: string, membership: Membership): Promise<void> {
    const agent = this.owningAgent(agentId)
    if (agent === undefined) {
      // Disposed agents are unregistered by the lifecycle listener, so this
      // is a membership joined before its agent registered (or a registry
      // race). Pause delivery and surface it once instead of silently
      // accumulating: the next poll resumes as soon as the agent appears.
      if (!this.ghostWarned.has(agentId)) {
        this.ghostWarned.add(agentId)
        this.ctx.logger.warn(`a2a mesh: member "${agentId}" has no live agent; deliveries pause until it registers`)
      }
      return
    }
    const batch = await this.hubClient()
      .readInbox(this.projectName(), membership.hubAgentId, membership.cursor)
    const delivered: string[] = []
    for (const envelope of batch.envelopes) {
      // Delivery receipts are acknowledged like messages — the hub requires
      // strictly in-order acks, so a receipt ahead of a message would block
      // that message forever — but they are never injected.
      if (envelope.kind === 'delivery_receipt') {
        delivered.push(envelope.msgId)
        continue
      }
      /* v8 ignore next 4 -- redelivery guard: an ack failed after injection (hub ack idempotency covers it) */
      if (membership.injected.has(envelope.msgId)) {
        delivered.push(envelope.msgId)
        continue
      }
      this.injectEnvelope(agent, envelope)
      membership.injected.add(envelope.msgId)
      delivered.push(envelope.msgId)
      // An inbound message that expects a reply arms the reply reminder; a
      // later successful send disarms it. Absent flag means "expects a reply".
      if (envelope.expectReply !== false) {
        membership.lastNeedReplyAt = Date.now()
      }
    }
    if (delivered.length > 0) {
      const acked = await this.hubClient().ack(this.projectName(), membership.hubAgentId, delivered)
      membership.cursor = acked.acknowledgments
        .map(ack => ack.serverSequence)
        .reduce((max, seq) => Math.max(max, seq), membership.cursor)
    }
  }

  /** The owning agent for injection, when registered. */
  private owningAgent(agentId: string): Agent | undefined {
    return this.ctx.agents.get(SessionId(agentId))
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
