/**
 * Project and member registry over the a2a hub domain. Member liveness is
 * derived at read time from `lastSeenAt` (online/stale/offline, never
 * client-claimed); every heartbeat and unregister must present the lease
 * token issued at registration, so a stale process cannot refresh or
 * unregister a replacement lease (the flaw is prevented
 * here by construction).
 * @module @dpskh/a2a/hub/registry
 */

import { randomUUID } from 'node:crypto'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { A2aError } from '../error.ts'
import { compositeKey } from './spec.ts'
import type { a2aBindingRecord, a2aHubDomainSpec, a2aMemberRecord } from './spec.ts'
import type { A2aBinding, A2aMember, A2aMemberStatus, A2aProject, A2aRegistration } from './types.ts'

/** Heartbeat interval (ms); members refresh this often while joined. */
export const HEARTBEAT_MS = 5_000

/** A member with no heartbeat for this long reads as `stale`. */
export const STALE_MS = 15_000

/** A member with no heartbeat for this long reads as `offline`. */
export const OFFLINE_MS = 60_000

/** Registry errors with stable codes. */
export class RegistryError extends A2aError {
  /** @param message - human-readable failure. */
  constructor(message: string) {
    super(message, 'A2A_REGISTRY')
  }
}

/** The project does not exist (create it first). */
export class UnknownProjectError extends RegistryError {}

/** The agent id is already an online member of the project. */
export class MemberConflictError extends RegistryError {}

/** Not a member, or the lease token does not match the registration. */
export class LeaseMismatchError extends RegistryError {}

/** The binding does not exist (rename/delete of a never-registered name). */
export class UnknownBindingError extends RegistryError {}

type HubDomain = Domain<typeof a2aHubDomainSpec>

/** Resolve one member's liveness from its last heartbeat. */
function statusOf(lastSeenAt: number, now: number): A2aMemberStatus {
  const age = now - lastSeenAt
  if (age > OFFLINE_MS) return 'offline'
  if (age > STALE_MS) return 'stale'
  return 'online'
}

/** The registry over one opened a2a domain. */
export class A2aHubRegistry {
  /** @param domain - the opened a2a hub domain. */
  constructor(private readonly domain: HubDomain) {}

  /**
   * Create one project.
   * @param name - project name.
   * @param meta - display name and description.
   * @returns the created project.
   * @throws {MemberConflictError} when the project already exists.
   */
  async createProject(name: string, meta: { displayName?: string; description?: string } = {}): Promise<A2aProject> {
    if (this.domain.table('projects').get(name) !== undefined) {
      throw new MemberConflictError(`project already exists: ${name}`)
    }
    const createdAt = Date.now()
    const record = {
      ...(meta.displayName === undefined ? {} : { displayName: meta.displayName }),
      ...(meta.description === undefined ? {} : { description: meta.description }),
      createdAt,
    }
    await this.domain.table('projects').put(name, record)
    return { name, ...record }
  }

  /**
   * Delete one project and all of its state (members, streams, messages,
   * acks). The metadata tables are purged in one chain slot each; an
   * interrupted deletion leaves the project metadata gone and the message
   * state orphaned — recreate the project and clear the old state before
   * reuse (mirrors the omp boundary note).
   * @param name - project name.
   * @returns true when the project existed.
   */
  async deleteProject(name: string): Promise<boolean> {
    const projects = this.domain.table('projects')
    if (projects.get(name) === undefined) return false
    await projects.delete(name)
    const tables = [
      this.domain.table('members'),
      this.domain.table('bindings'),
      this.domain.table('streams'),
      this.domain.table('messages'),
      this.domain.table('acks'),
    ] as const
    for (const table of tables) {
      // Composite keys are "<project>/..."; the server's name validation
      // rejects project names containing the separator, so the prefix match
      // is exact.
      for (const [key] of table.entries()) {
        if (key.startsWith(`${name}/`)) await table.delete(key)
      }
    }
    return true
  }

  /**
   * List projects.
   * @returns projects sorted by name.
   */
  listProjects(): A2aProject[] {
    return [...this.domain.table('projects').entries()]
      .map(([name, record]) => ({
        name,
        ...(record.displayName === undefined ? {} : { displayName: record.displayName }),
        ...(record.description === undefined ? {} : { description: record.description }),
        createdAt: record.createdAt,
      }))
      .sort((left, right) => left.name.localeCompare(right.name))
  }

  /**
   * Register one member. Registration fails when the agent id is already
   * online in the project.
   * @param input - registration details.
   * @returns the member view plus the lease token guarding its lifecycle.
   */
  async register(input: A2aRegistration): Promise<{ member: A2aMember; leaseToken: string }> {
    const projects = this.domain.table('projects')
    if (projects.get(input.project) === undefined) {
      throw new UnknownProjectError(`unknown project: ${input.project} (create it first)`)
    }
    const members = this.domain.table('members')
    const key = compositeKey([input.project, input.agentId])
    const existing = members.get(key)
    if (existing !== undefined && statusOf(existing.lastSeenAt, Date.now()) !== 'offline') {
      throw new MemberConflictError(
        `agentId "${input.agentId}" already online in project "${input.project}" (pid ${existing.pid}, cwd ${existing.cwd})`,
      )
    }
    const now = Date.now()
    const leaseToken = randomUUID()
    const record = {
      cwd: input.cwd,
      pid: input.pid,
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      caps: [...(input.caps ?? [])],
      ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
      joinedAt: now,
      lastSeenAt: now,
      leaseToken,
    }
    await members.put(key, record)
    // Persist the session↔name binding so a later join without an explicit
    // name can restore it. Binding display names are UI-owned; registration
    // never overwrites one.
    if (input.sessionId !== undefined) {
      const bindings = this.domain.table('bindings')
      const bindingKey = compositeKey([input.project, input.agentId])
      const binding = bindings.get(bindingKey)
      await bindings.put(bindingKey, {
        ...(binding === undefined ? {} : { displayName: binding.displayName }),
        lastSessionId: input.sessionId,
        createdAt: binding?.createdAt ?? now,
        updatedAt: now,
      })
    }
    return { member: memberView(input.project, input.agentId, record, now), leaseToken }
  }

  /**
   * Refresh one member's lease.
   * @param project - project name.
   * @param agentId - member agent id.
   * @param leaseToken - the token issued at registration.
   * @returns the refreshed member view.
   * @throws {LeaseMismatchError} for unknown members or token mismatch.
   */
  async heartbeat(project: string, agentId: string, leaseToken: string): Promise<A2aMember> {
    const members = this.domain.table('members')
    const key = compositeKey([project, agentId])
    const record = members.get(key)
    if (record === undefined || record.leaseToken !== leaseToken) {
      throw new LeaseMismatchError(`not a member or lease mismatch: ${agentId}@${project}`)
    }
    const now = Date.now()
    const refreshed = await members.update(key, current => ({ ...current, lastSeenAt: now }))
    return memberView(project, agentId, refreshed, now)
  }

  /**
   * Leave the project: the member row is removed entirely (a later
   * re-registration issues a fresh lease).
   * @param project - project name.
   * @param agentId - member agent id.
   * @param leaseToken - the token issued at registration.
   * @returns true when the member was removed.
   * @throws {LeaseMismatchError} for unknown members or token mismatch.
   */
  async unregister(project: string, agentId: string, leaseToken: string): Promise<boolean> {
    const members = this.domain.table('members')
    const key = compositeKey([project, agentId])
    const record = members.get(key)
    if (record === undefined || record.leaseToken !== leaseToken) {
      throw new LeaseMismatchError(`not a member or lease mismatch: ${agentId}@${project}`)
    }
    return members.delete(key)
  }

  /**
   * List members with derived liveness.
   * @param project - project name.
   * @param all - include offline members (default hides them).
   * @returns members sorted by agent id.
   */
  listMembers(project: string, all: boolean = false): A2aMember[] {
    const now = Date.now()
    return [...this.domain.table('members').entries()]
      .filter(([key]) => key.startsWith(`${project}/`))
      .map(([key, record]) => {
        const agentId = key.slice(project.length + 1)
        return memberView(project, agentId, record, now)
      })
      .filter(member => all || member.status !== 'offline')
      .sort((left, right) => left.agentId.localeCompare(right.agentId))
  }

  /**
   * List the project's persistent session↔name bindings, including names
   * whose member is currently offline (bindings survive unregistration).
   * @param project - project name.
   * @returns bindings sorted by name.
   */
  listBindings(project: string): A2aBinding[] {
    return [...this.domain.table('bindings').entries()]
      .filter(([key]) => key.startsWith(`${project}/`))
      .map(([key, record]) => {
        const hubAgentId = key.slice(project.length + 1)
        return bindingView(project, hubAgentId, record)
      })
      .sort((left, right) => left.hubAgentId.localeCompare(right.hubAgentId))
  }

  /**
   * Resolve the register name a session should restore: the binding most
   * recently updated for that session, if any.
   * @param project - project name.
   * @param sessionId - the local session id.
   * @returns the bound register name, or undefined when the session has none.
   */
  resolveBinding(project: string, sessionId: string): string | undefined {
    let best: { hubAgentId: string; updatedAt: number } | undefined
    for (const [key, record] of this.domain.table('bindings').entries()) {
      if (!key.startsWith(`${project}/`) || record.lastSessionId !== sessionId) continue
      const hubAgentId = key.slice(project.length + 1)
      if (best === undefined || record.updatedAt > best.updatedAt) {
        best = { hubAgentId, updatedAt: record.updatedAt }
      }
    }
    return best?.hubAgentId
  }

  /**
   * Set a binding's display name (UI-owned presentation; the register name
   * itself is immutable — rebinding happens through a new registration).
   * @param project - project name.
   * @param hubAgentId - the register name.
   * @param displayName - the new display name.
   * @returns the updated binding.
   * @throws {UnknownBindingError} when the binding does not exist.
   */
  async renameBinding(project: string, hubAgentId: string, displayName: string): Promise<A2aBinding> {
    const bindings = this.domain.table('bindings')
    const key = compositeKey([project, hubAgentId])
    const record = bindings.get(key)
    if (record === undefined) {
      throw new UnknownBindingError(`unknown binding: ${hubAgentId}@${project}`)
    }
    const updated = await bindings.update(key, current => ({ ...current, displayName, updatedAt: Date.now() }))
    return bindingView(project, hubAgentId, updated)
  }

  /**
   * Delete a binding. The member row (when the name is currently online) is
   * untouched — deletion only forgets the session↔name memory.
   * @param project - project name.
   * @param hubAgentId - the register name.
   * @returns true when the binding existed.
   */
  async deleteBinding(project: string, hubAgentId: string): Promise<boolean> {
    const key = compositeKey([project, hubAgentId])
    return this.domain.table('bindings').delete(key)
  }
}

/** Project one stored member row into its wire view. */
function memberView(
  project: string,
  agentId: string,
  record: z.infer<typeof a2aMemberRecord>,
  now: number,
): A2aMember {
  return {
    agentId,
    project,
    cwd: record.cwd,
    pid: record.pid,
    ...(record.sessionId === undefined ? {} : { sessionId: record.sessionId }),
    caps: record.caps,
    ...(record.displayName === undefined ? {} : { displayName: record.displayName }),
    joinedAt: record.joinedAt,
    lastSeenAt: record.lastSeenAt,
    ...(record.lastActivityAt === undefined ? {} : { lastActivityAt: record.lastActivityAt }),
    ...(record.lastSendAt === undefined ? {} : { lastSendAt: record.lastSendAt }),
    ...(record.lastSendTo === undefined ? {} : { lastSendTo: record.lastSendTo }),
    status: statusOf(record.lastSeenAt, now),
  }
}

/** Project one stored binding row into its wire view. */
function bindingView(
  project: string,
  hubAgentId: string,
  record: z.infer<typeof a2aBindingRecord>,
): A2aBinding {
  return {
    hubAgentId,
    project,
    ...(record.lastSessionId === undefined ? {} : { lastSessionId: record.lastSessionId }),
    ...(record.displayName === undefined ? {} : { displayName: record.displayName }),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}
