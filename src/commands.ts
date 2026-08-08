/**
 * The A2A command surface (0.2 mesh): `/a2a` subcommands for the hub,
 * projects, membership, sending, and one-off inbox inspection. Every
 * delivery path is passive — replies arrive as injected turns, never by
 * polling after send.
 * @module @dpskh/a2a/commands
 */

import type { Context } from 'cordis'
import type { A2aMeshService } from './mesh.ts'
import { ASYNC_REPLY_GUIDANCE } from './mesh.ts'

/** One registered command's outcome; the UI renders `text` directly. */
export type A2aCommandResult = { readonly kind: 'success'; readonly text: string } | { readonly kind: 'error'; readonly text: string }

/** Parse `--flag` / `--flag=value` / `--flag value` style arguments. */
function parseArgs(raw: string): { positional: string[]; flags: Record<string, string | true> } {
  const tokens = raw.trim().length === 0 ? [] : raw.trim().split(/\s+/)
  const positional: string[] = []
  const flags: Record<string, string | true> = {}
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    /* v8 ignore next 1 -- defensive: split never yields undefined elements */
    if (token === undefined) break
    if (!token.startsWith('--')) {
      positional.push(token)
      continue
    }
    const equals = token.indexOf('=')
    if (equals > 2) {
      flags[token.slice(2, equals)] = token.slice(equals + 1)
      continue
    }
    const key = token.slice(2)
    const next = tokens[index + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next
      index++
    } else {
      flags[key] = true
    }
  }
  return { positional, flags }
}

/** One string flag or `undefined`. */
function flagValue(flags: Record<string, string | true>, name: string): string | undefined {
  const value = flags[name]
  return typeof value === 'string' ? value : undefined
}

function usage(): string {
  return [
    'A2A mesh (hub-based):',
    '/a2a hub status',
    '/a2a project create <name> [--display <text>] [--desc <text>]',
    '/a2a project list',
    '/a2a project delete <name>',
    '/a2a join <project> [--as <agentId>]',
    '/a2a leave',
    '/a2a list [--all]',
    '/a2a send <agentId> <text...> [--reply-to <msgId>]',
    '/a2a inbox',
  ].join('\n')
}

interface MemberRow {
  readonly agentId: string
  readonly status: string
  readonly pid: number
  readonly cwd: string
  readonly caps: readonly string[]
  readonly displayName?: string
}

function formatMembers(members: readonly MemberRow[]): string {
  if (members.length === 0) return '(no members)'
  return members
    .map(member => `- ${member.agentId}\t${member.status}\tpid=${member.pid}\tcwd=${member.cwd}\t${member.displayName ?? '-'}\tcaps=${member.caps.join(',') || '-'}`)
    .join('\n')
}

/**
 * Handle one `/a2a` invocation against the mesh service.
 * @param mesh - the mesh client service.
 * @param agentId - the invoking agent's session id.
 * @param rawInput - the subcommand line.
 * @returns the command outcome.
 */
export async function handleA2a(mesh: A2aMeshService, agentId: string, rawInput: string): Promise<A2aCommandResult> {
  const { positional, flags } = parseArgs(rawInput)
  const command = positional[0] ?? ''
  try {
    switch (command) {
      case 'hub': {
        if (positional[1] === 'status') {
          const status = await mesh.status(agentId)
          return {
            kind: 'success',
            text: status.joined
              ? `Joined ${status.project} as ${status.agentId}\n${formatMembers(status.members)}`
              : 'Not joined. Use /a2a join <project> to join a mesh project.',
          }
        }
        return { kind: 'error', text: usage() }
      }
      case 'project': {
        const name = positional[2]
        if (positional[1] === 'create') {
          if (name === undefined) return { kind: 'error', text: 'usage: /a2a project create <name>' }
          const displayName = flagValue(flags, 'display')
          const description = flagValue(flags, 'desc')
          const project = await mesh.createProject(name, {
            ...(displayName === undefined ? {} : { displayName }),
            ...(description === undefined ? {} : { description }),
          })
          return { kind: 'success', text: `Created A2A project ${project.name}` }
        }
        if (positional[1] === 'delete') {
          if (name === undefined) return { kind: 'error', text: 'usage: /a2a project delete <name>' }
          const deleted = await mesh.deleteProject(name)
          return { kind: 'success', text: deleted ? `Deleted A2A project ${name}` : `A2A project ${name} does not exist` }
        }
        if (positional[1] === 'list') {
          const projects = await mesh.listProjects()
          return { kind: 'success', text: projects.length === 0 ? 'No A2A projects.' : projects.map(project => `- ${project.name}`).join('\n') }
        }
        return { kind: 'error', text: usage() }
      }
      case 'join': {
        const project = positional[1]
        if (project === undefined) return { kind: 'error', text: 'usage: /a2a join <project> [--as <agentId>]' }
        const status = await mesh.join(flagValue(flags, 'as') ?? agentId)
        return {
          kind: 'success',
          text: `Joined ${status.project} as ${status.agentId}\n${formatMembers(status.members)}`,
        }
      }
      case 'leave': {
        const status = await mesh.leave(agentId)
        return { kind: 'success', text: status.joined ? 'Left the project.' : 'Not joined.' }
      }
      case 'list': {
        const status = await mesh.status(agentId)
        if (!status.joined) return { kind: 'error', text: 'Not joined. Use /a2a join <project> first.' }
        return { kind: 'success', text: formatMembers(status.members) }
      }
      case 'send': {
        const to = positional[1]
        const text = positional.slice(2).join(' ')
        if (to === undefined || text.trim() === '') {
          return { kind: 'error', text: 'usage: /a2a send <agentId> <text...>' }
        }
        const replyTo = flagValue(flags, 'reply-to')
        const envelope = await mesh.send(to, text, {
          from: agentId,
          ...(replyTo === undefined ? {} : { replyTo }),
        })
        return {
          kind: 'success',
          text: `Queued for ${envelope.to} ref=${envelope.messageRef} msg=${envelope.msgId}\n${ASYNC_REPLY_GUIDANCE}`,
        }
      }
      case 'inbox': {
        const envelopes = await mesh.inbox(agentId)
        if (envelopes.length === 0) return { kind: 'success', text: '(empty inbox)' }
        return {
          kind: 'success',
          text: envelopes
            .map(envelope => `[${envelope.kind}] ref=${envelope.messageRef} from=${envelope.from} msg=${envelope.msgId}\n${envelope.text}`)
            .join('\n'),
        }
      }
      default:
        return { kind: 'error', text: usage() }
    }
  } catch (error) {
    return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
  }
}

/** Cordis plugin name of the command surface. */
export const name = 'a2a-commands'

/** The mesh service and command registry must be present before activation. */
export const inject = ['a2aMesh', 'commands']

/**
 * Register `/a2a` on `ctx.commands`. Cordis activates this plugin only after
 * both the mesh service and the command registry exist.
 * @param ctx - Cordis context carrying the command registry and mesh service.
 */
export function apply(ctx: Context): void {
  const commands = ctx.get('commands') as { register(definition: {
    name: string
    description: string
    input?: { hint: string }
    handler: (invocation: { agent: { id: string }; rawInput: string }) => unknown
  }): () => void }
  const mesh = ctx.get('a2aMesh') as A2aMeshService
  const dispose = commands.register({
    name: 'a2a',
    description: 'A2A mesh: hub, projects, membership, and messaging',
    input: { hint: '<subcommand>' },
    handler: (invocation: { agent: { id: string }; rawInput: string }) => {
      return handleA2a(mesh, invocation.agent.id, invocation.rawInput)
    },
  })
  ctx.effect(() => () => { dispose() }, 'a2a-commands.disposer')
}
