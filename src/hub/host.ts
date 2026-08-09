/**
 * The hub host service: opens the a2a storage domain, exposes the registry
 * and inbox, and — when configured — listens as the mesh hub. The domain
 * needs a routed storage backend from the composition (the deployment
 * decides the medium); a missing storage form fails the service init loud.
 * @module @dpskh/a2a/hub/host
 */

import { Service, type Context } from 'cordis'
import { A2aHubInbox } from './inbox.ts'
import { A2aHubRegistry } from './registry.ts'
import { A2aHubServer } from './server.ts'
import { a2aHubDomainSpec } from './spec.ts'

/** Hub host configuration. */
export interface A2aHubHostConfig {
  /** Bind host of the mesh hub; defaults to `127.0.0.1`. */
  readonly host?: string
  /** Bind port; `0` asks the OS for an ephemeral port. */
  readonly port: number
  /** Inclusive upper port bound; `EADDRINUSE` walks up to it before failing. */
  readonly maxPort?: number
}

/**
 * The mesh hub host (`ctx.a2aHub`): one open a2a domain with the registry,
 * inbox, and an optional listening hub server. Everything rides the service
 * fiber's effect: the domain closes and the server stops with the fiber
 * (HMR-safe).
 */
export class A2aHubHostService extends Service {
  static inject = ['storageDomain']

  private readonly serverConfig: A2aHubHostConfig | undefined
  private readonly bindHost: string
  private registry: A2aHubRegistry | undefined
  private inbox: A2aHubInbox | undefined
  private server: A2aHubServer | undefined
  private actualPort = 0

  /**
   * @param ctx - Cordis context with a mounted storage-domain facility.
   * @param config - hub bind configuration; omit to run registry/inbox
   * without a listening server (pure client deployments).
   */
  constructor(ctx: Context, config?: A2aHubHostConfig) {
    super(ctx, 'a2aHub')
    this.serverConfig = config
    this.bindHost = config?.host ?? '127.0.0.1'
    this.ctx.effect(async () => {
      let domain: Awaited<ReturnType<typeof this.openDomain>>
      try {
        domain = await this.openDomain()
      } catch (error) {
        // Cordis logs async-effect startup failures without failing the
        // composition, which would leave the mesh silently hub-less; make
        // the refusal loud and actionable here (a version-mismatched
        // medium, an unmounted storage backend, …).
        this.ctx.logger.error(`a2aHub: failed to open the a2a storage domain: ${String(error)}`)
        throw error
      }
      this.registry = new A2aHubRegistry(domain)
      this.inbox = new A2aHubInbox(domain)
      const serverConfig = this.serverConfig
      if (serverConfig !== undefined) {
        const server = new A2aHubServer({
          host: this.bindHost,
          port: serverConfig.port,
          ...(serverConfig.maxPort === undefined ? {} : { maxPort: serverConfig.maxPort }),
          registry: this.registry,
          inbox: this.inbox,
        })
        this.actualPort = await server.listen()
        this.server = server
      }
      return async () => {
        if (this.server !== undefined) await this.server.close()
        await domain.close()
      }
    }, 'a2aHub.lifetime')
  }

  /** The member/project registry. */
  get registryService(): A2aHubRegistry {
    const registry = this.registry
    /* v8 ignore next 2 -- defensive: the lifetime effect assigns before any external call */
    if (registry === undefined) {
      throw new Error('a2aHub registry is not ready (service fiber did not activate)')
    }
    return registry
  }

  /** The inbox. */
  get inboxService(): A2aHubInbox {
    const inbox = this.inbox
    /* v8 ignore next 2 -- defensive: the lifetime effect assigns before any external call */
    if (inbox === undefined) {
      throw new Error('a2aHub inbox is not ready (service fiber did not activate)')
    }
    return inbox
  }

  /**
   * The bound hub port once listening.
   * @returns the port, or `undefined` before start or without a server.
   */
  get port(): number | undefined {
    return this.server === undefined ? undefined : this.actualPort
  }

  /**
   * The hub's base URL once listening — the address in-process mesh clients
   * follow when they do not configure their own `hubUrl`.
   * @returns `http://<bindHost>:<port>`, or `undefined` before start or
   * without a server.
   */
  get url(): string | undefined {
    return this.server === undefined ? undefined : `http://${this.bindHost}:${this.actualPort}`
  }

  /** Open the a2a storage domain. */
  private async openDomain() {
    return this.ctx.storageDomain.open(a2aHubDomainSpec)
  }
}
