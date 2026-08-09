/**
 * `@dpskh/a2a` 0.2 — the hub-based A2A mesh for the DeepSeek Harness, in one
 * package with one entry plugin. Mounting the plugin provides the mesh hub
 * host (`ctx.a2aHub`: durable registry/inbox over the storage domain, with
 * an optional listening hub server) and the mesh client (`ctx.a2aMesh`:
 * join/heartbeat/idle-aware injection/ack), plus the `a2a_*` tools and the
 * `/a2a` command surface. Delivery is at-least-once with idempotent sends,
 * ordered acknowledgment, and delivery receipts — hub-mesh reliability on
 * a trusted private network.
 * @module @dpskh/a2a
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import { installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings'
import { A2aHubHostService, type A2aHubHostConfig } from './hub/host.ts'
import { A2aMeshService, type MeshConfig } from './mesh.ts'

/** Settings section over the mesh behavior switches (user overrides). */
const MeshBehaviorSchema = z.object({
  persistBindings: z.boolean().default(true),
  autoRejoin: z.boolean().default(true),
})
import * as toolsPlugin from './tools.ts'
import * as commandsPlugin from './commands.ts'

export { A2aError } from './error.ts'
export type { A2aErrorCode } from './error.ts'
export * from './constants.ts'
export * from './hub/types.ts'
export { a2aHubDomainSpec, compositeKey, KEY_SEP } from './hub/spec.ts'
export { A2aHubRegistry, HEARTBEAT_MS, OFFLINE_MS, STALE_MS } from './hub/registry.ts'
export { A2aHubInbox } from './hub/inbox.ts'
export { A2aHubServer, NAME_RE } from './hub/server.ts'
export { A2aHubClient } from './hub/client.ts'
export { A2aHubHostService } from './hub/host.ts'
export type { A2aHubHostConfig } from './hub/host.ts'
export { A2aMeshService } from './mesh.ts'
export type { MeshConfig, A2aMeshStatus } from './mesh.ts'
export { ASYNC_REPLY_GUIDANCE } from './mesh.ts'
export { peerView } from './view.ts'
export type { A2aPeerView } from './view.ts'
export { encodeTextPayload, decodeTextPayload, TEXT_PLAIN_LIMIT, DECODED_TEXT_LIMIT } from './hub/payload.ts'
export { formatMessageRef, parseMessageRef } from './hub/message-ref.ts'
export { handleA2a } from './commands.ts'
export { buildTools } from './tools.ts'

declare module 'cordis' {
  interface Context {
    a2aHub: A2aHubHostService
    a2aMesh: A2aMeshService
  }
}

/** Cordis plugin name used by loader diagnostics. */
export const name = 'a2a'

/** Services the entry plugin itself consumes (children declare their own). */
export const inject: string[] = []

/** One plugin configuration: hub host, mesh client, and tool caps. */
export interface Config {
  /** Optional hub host: run the mesh hub (registry + inbox + HTTP server). */
  readonly hub?: A2aHubHostConfig
  /** Optional mesh client: join a hub project on mount. */
  readonly mesh?: MeshConfig
  /** Capability flags advertised on join. */
  readonly caps?: string[]
}

/** Config validator. */
export const Config: z<Config> = z.object({
  // schemastery object schemas default to `{}` when absent; the explicit
  // `default(undefined)` keeps the optional fields truly absent.
  hub: z.object({
    host: z.string().default('127.0.0.1'),
    port: z.number().required(),
    maxPort: z.number(),
  }).default(undefined as never),
  mesh: z.object({
    hubUrl: z.string(),
    project: z.string().required(),
    agentId: z.string(),
    caps: z.array(z.string()).default([]),
    persistBindings: z.boolean().default(true),
    autoRejoin: z.boolean().default(true),
    pollIntervalMs: z.number(),
    heartbeatMs: z.number(),
  }).default(undefined as never),
  caps: z.array(z.string()).default([]),
})

/**
 * Mount the whole A2A mesh: the hub host (when configured), the mesh
 * client (when configured), and the tool/command surfaces. Each child
 * plugin declares its own `inject`, so cordis activates them in dependency
 * order and owns their disposers (HMR-safe).
 * @param ctx - Cordis context.
 * @param config - plugin config.
 */
export function apply(ctx: Context, config: Config): void {
  if (config.hub !== undefined) {
    ctx.plugin(A2aHubHostService, config.hub)
  }
  if (config.mesh !== undefined) {
    ctx.plugin(A2aMeshService, config.mesh)
    // The tool and command plugins declare the mesh service and their
    // registries as inject dependencies, so cordis activates them in the
    // right order with no timing coupling (the module object carries the
    // `inject` metadata the fiber resolves).
    ctx.plugin(toolsPlugin)
    ctx.plugin(commandsPlugin)
    // User-facing switches over the mesh behavior: the settings section
    // resolves on top of the composition entry, so a user can override
    // persistBindings/autoRejoin per deployment without touching cordis.yml.
    const entry = {
      persistBindings: config.mesh.persistBindings ?? true,
      autoRejoin: config.mesh.autoRejoin ?? true,
    }
    installSettingsSection(ctx, settingsNamespace('a2a'), MeshBehaviorSchema, entry, {
      // The mesh service reads the resolved value through ctx.settings on
      // each join; nothing derives at registration time.
      /* v8 ignore next 4 -- empty hooks: the consumer reads the section lazily */
      setSource: () => {},
      onChange: () => {},
    })
  }
}
