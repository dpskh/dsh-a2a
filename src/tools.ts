/**
 * The model-facing a2a tool family (0.2 mesh): `a2a_peers` lists hub
 * members, `a2a_send` queues a mesh message, and `a2a_inbox` is a one-off
 * pending check. Replies are delivered passively — the tools never wait.
 * @module @dpskh/a2a/tools
 */

import type { Context } from 'cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { A2aMeshService } from './mesh.ts'
import { ASYNC_REPLY_GUIDANCE } from './mesh.ts'

/** Render one tool result as plain text. */
function textRender(_args: object, value: { text: string }): ContentBlock[] {
  return [{ type: 'text', text: value.text }]
}

/** Member table rows as text. */
function memberLines(members: readonly { agentId: string; status: string; pid: number; cwd: string }[]): string {
  if (members.length === 0) return '(no members)'
  return members.map(member => `- ${member.agentId}	${member.status}	pid=${member.pid}	cwd=${member.cwd}`).join('\n')
}

/**
 * Build the tool definitions over one mesh service.
 * @param mesh - the mesh client service.
 * @returns the tool definitions.
 */
export function buildTools(mesh: A2aMeshService): ToolDefinition[] {
  return [
    defineTool({
      name: 'a2a_peers',
      description: 'List the mesh members of the joined hub project with their liveness, pid, cwd, and capabilities.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            text: { type: 'string', required: true },
          },
        },
        render: textRender,
      },
      execute: async (_args, exec) => {
        const agentId = exec.agent?.id
        const status = await mesh.status(agentId)
        if (!status.joined) {
          return { text: 'Not joined. Use /a2a join <project> first.' }
        }
        return { text: `Joined ${status.project} as ${status.agentId}\n${memberLines(status.members)}` }
      },
    }),
    defineTool({
      name: 'a2a_send',
      description: 'Send a message to a mesh member (agentId from a2a_peers). '
        + `The reply is delivered passively: a background poll injects the answer into this session as context (an "a2a" sourced message), so there is NO need to wait — the reply arrives on its own and the next turn sees it. ${ASYNC_REPLY_GUIDANCE}`,
      parameters: {
        to: { type: 'string', required: true, description: 'Recipient member agentId, from `a2a_peers`.' },
        text: { type: 'string', required: true, description: 'The message text.' },
        reply_to: { type: 'string', description: 'Optional raw msgId this message replies to.' },
        expect_reply: { type: 'boolean', description: 'Whether this message expects a reply (default true). Set false for notifications and confirmations that need no answer.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            text: { type: 'string', required: true },
          },
        },
        render: textRender,
      },
      execute: async (args, exec) => {
        const to = args.to
        const text = args.text
        const replyTo = args.reply_to
        const expectReply = args.expect_reply
        const agentId = exec.agent?.id
        if (agentId === undefined) {
          throw new Error('a2a_send requires an owning agent')
        }
        const envelope = await mesh.send(to, text, {
          from: String(agentId),
          ...(replyTo === undefined ? {} : { replyTo }),
          ...(expectReply === undefined ? {} : { expectReply }),
        })
        return {
          text: `Queued for ${envelope.to} ref=${envelope.messageRef} msg=${envelope.msgId}\n${ASYNC_REPLY_GUIDANCE}`,
        }
      },
    }),
    defineTool({
      name: 'a2a_inbox',
      description: 'One-off inspection of pending inbox messages for this session (recovery only — replies are normally injected automatically, never poll for them).',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            text: { type: 'string', required: true },
          },
        },
        render: textRender,
      },
      execute: async (_args, exec) => {
        const envelopes = await mesh.inbox(exec.agent?.id)
        const messages = envelopes.filter(envelope => envelope.kind === 'message')
        return {
          text: messages.length === 0
            ? '(empty inbox)'
            : messages.map(envelope => `[${envelope.messageRef}] from=${envelope.from}\n${envelope.text}`).join('\n'),
        }
      },
    }),
  ]
}

/** Cordis plugin name of the tool family. */
export const name = 'a2a-tools'

/** The mesh service and tool registry must be present before activation. */
export const inject = ['a2aMesh', 'tools']

/**
 * Register the a2a tool family on `ctx.tools`. Cordis activates this plugin
 * only after both the mesh service and the tool registry exist, so the
 * registration is timing-free.
 * @param ctx - Cordis context carrying the tool registry and mesh service.
 */
export function apply(ctx: Context): void {
  const tools = ctx.get('tools') as { register(definition: ToolDefinition): () => void }
  const mesh = ctx.get('a2aMesh') as A2aMeshService
  const disposers = buildTools(mesh).map(definition => tools.register(definition))
  ctx.effect(() => () => {
    for (const dispose of disposers) dispose()
  }, 'a2a-tools.disposers')
}
