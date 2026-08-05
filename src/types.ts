/**
 * Wire vocabulary for the A2A protocol (spec 1.0.0, JSON-RPC binding). Field
 * names mirror the camelCase JSON serialization mandated by spec §5.5; enum
 * values are the uppercase proto enum names serialized on the wire. The codec
 * owns parse/serialize at the wire boundary; this module holds types only.
 * @module @dpskh/a2a/types
 */

import type { A2aContextId, A2aMessageId, A2aPeerId, A2aTaskId } from './brand.ts'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    a2a: A2aMessageSource
  }
}

/** Producer provenance of a user message the inbound A2A bridge injects into the shared main-agent session. */
export interface A2aMessageSource {
  kind: 'a2a'
  /** The remote A2A task (message thread) this message continues. */
  taskId: A2aTaskId
}

/** Lifecycle state of an A2A task (proto `TaskState`, uppercase wire form). */
export type A2aTaskState =
  | 'TASK_STATE_UNSPECIFIED'
  | 'TASK_STATE_SUBMITTED'
  | 'TASK_STATE_WORKING'
  | 'TASK_STATE_COMPLETED'
  | 'TASK_STATE_FAILED'
  | 'TASK_STATE_CANCELED'
  | 'TASK_STATE_INPUT_REQUIRED'
  | 'TASK_STATE_REJECTED'
  | 'TASK_STATE_AUTH_REQUIRED'

/** Terminal task states; the stream closes and no further messages are accepted. */
export type A2aTerminalTaskState =
  | 'TASK_STATE_COMPLETED'
  | 'TASK_STATE_FAILED'
  | 'TASK_STATE_CANCELED'
  | 'TASK_STATE_REJECTED'

/** Interrupted task states; processing pauses waiting for input or credentials. */
export type A2aInterruptedTaskState = 'TASK_STATE_INPUT_REQUIRED' | 'TASK_STATE_AUTH_REQUIRED'

/** Sender of an A2A message (proto `Role`, uppercase wire form). */
export type A2aRole = 'ROLE_USER' | 'ROLE_AGENT'

/**
 * One section of message or artifact content (proto `Part`). The wire carries
 * at most one of `text`/`raw`/`url`/`data`; the codec enforces exactly one.
 * `raw` is base64-encoded byte content; `data` is an arbitrary JSON value.
 */
export interface A2aPart {
  /** String content of a text part. */
  readonly text?: string
  /** Base64-encoded byte content of a file part. */
  readonly raw?: string
  /** URL pointing to the part's content. */
  readonly url?: string
  /** Arbitrary structured JSON value. */
  readonly data?: unknown
  /** Part metadata (extension data lives under extension URIs here). */
  readonly metadata?: Readonly<Record<string, unknown>>
  /** Optional filename for file parts. */
  readonly filename?: string
  /** MIME type of the part content. */
  readonly mediaType?: string
}

/** One unit of communication between client and agent (proto `Message`). */
export interface A2aMessage {
  /** Client-created unique message identifier. */
  readonly messageId: A2aMessageId
  /** Context grouping this message; must match the referenced task when both are set. */
  readonly contextId?: A2aContextId
  /** Task this message continues, when set. */
  readonly taskId?: A2aTaskId
  /** Identifies the sender. */
  readonly role: A2aRole
  /** The message content; at least one part. */
  readonly parts: readonly A2aPart[]
  /** Message metadata. */
  readonly metadata?: Readonly<Record<string, unknown>>
  /** URIs of extensions present or contributed to this message. */
  readonly extensions?: readonly string[]
  /** Task ids this message references for additional context. */
  readonly referenceTaskIds?: readonly A2aTaskId[]
}

/** A task output (proto `Artifact`); results are delivered as artifacts, not messages. */
export interface A2aArtifact {
  /** Unique identifier within the task. */
  readonly artifactId: string
  /** Human-readable name. */
  readonly name?: string
  /** Human-readable description. */
  readonly description?: string
  /** The artifact content; at least one part. */
  readonly parts: readonly A2aPart[]
  /** Artifact metadata. */
  readonly metadata?: Readonly<Record<string, unknown>>
  /** URIs of extensions present or contributed to this artifact. */
  readonly extensions?: readonly string[]
}

/** The current status of a task (proto `TaskStatus`). */
export interface A2aTaskStatus {
  /** The current lifecycle state. */
  readonly state: A2aTaskState
  /** Message associated with the status. */
  readonly message?: A2aMessage
  /** ISO 8601 timestamp when the status was recorded. */
  readonly timestamp?: string
}

/** The core unit of action for A2A (proto `Task`). */
export interface A2aTask {
  /** Server-generated unique task identifier. */
  readonly id: A2aTaskId
  /** Context this task belongs to. */
  readonly contextId?: A2aContextId
  /** The current status. */
  readonly status: A2aTaskStatus
  /** Output artifacts produced so far. */
  readonly artifacts?: readonly A2aArtifact[]
  /** Message history of the task. */
  readonly history?: readonly A2aMessage[]
  /** Custom task metadata. */
  readonly metadata?: Readonly<Record<string, unknown>>
}

/** Status-change notification streamed to clients (proto `TaskStatusUpdateEvent`). */
export interface A2aTaskStatusUpdateEvent {
  /** The task that changed. */
  readonly taskId: A2aTaskId
  /** The context the task belongs to. */
  readonly contextId: A2aContextId
  /** The new status. */
  readonly status: A2aTaskStatus
  /** Update metadata. */
  readonly metadata?: Readonly<Record<string, unknown>>
}

/** Artifact delta streamed to clients (proto `TaskArtifactUpdateEvent`). */
export interface A2aTaskArtifactUpdateEvent {
  /** The task producing the artifact. */
  readonly taskId: A2aTaskId
  /** The context the task belongs to. */
  readonly contextId: A2aContextId
  /** The artifact generated or updated. */
  readonly artifact: A2aArtifact
  /** True when the artifact content appends to a previously sent artifact with the same id. */
  readonly append?: boolean
  /** True when this is the final chunk of the artifact. */
  readonly lastChunk?: boolean
  /** Update metadata. */
  readonly metadata?: Readonly<Record<string, unknown>>
}

/**
 * One element of a streaming operation (proto `StreamResponse`). Exactly one
 * payload key is present on the wire; the codec enforces that.
 */
export type A2aStreamResponse =
  | { readonly task: A2aTask }
  | { readonly message: A2aMessage }
  | { readonly statusUpdate: A2aTaskStatusUpdateEvent }
  | { readonly artifactUpdate: A2aTaskArtifactUpdateEvent }

/** Result of the `SendMessage` operation (proto `SendMessageResponse`). */
export type A2aSendMessageResponse =
  | { readonly task: A2aTask }
  | { readonly message: A2aMessage }

/** Configuration attached to a send request (proto `SendMessageConfiguration`). */
export interface A2aSendMessageConfiguration {
  /** Media types the client accepts for response parts. */
  readonly acceptedOutputModes?: readonly string[]
  /** Push notification configuration for task updates. */
  readonly taskPushNotificationConfig?: A2aTaskPushNotificationConfig
  /** Maximum recent history messages to include in the response. */
  readonly historyLength?: number
  /** True returns immediately after task creation; false (default) waits for a terminal or interrupted state. */
  readonly returnImmediately?: boolean
}

/** Request for the `SendMessage` / `SendStreamingMessage` operations. */
export interface A2aSendMessageRequest {
  /** Opaque routing identifier matching the selected interface's `tenant`. */
  readonly tenant?: string
  /** The message to send. */
  readonly message: A2aMessage
  /** Send configuration. */
  readonly configuration?: A2aSendMessageConfiguration
  /** Additional context or parameters. */
  readonly metadata?: Readonly<Record<string, unknown>>
}

/** Request for the `GetTask` operation. */
export interface A2aGetTaskRequest {
  /** Opaque routing identifier matching the selected interface's `tenant`. */
  readonly tenant?: string
  /** The task to retrieve. */
  readonly id: A2aTaskId
  /** Maximum recent history messages to include; 0 omits history. */
  readonly historyLength?: number
}

/** Request for the `CancelTask` operation. */
export interface A2aCancelTaskRequest {
  /** Opaque routing identifier matching the selected interface's `tenant`. */
  readonly tenant?: string
  /** The task to cancel. */
  readonly id: A2aTaskId
  /** Additional context or parameters. */
  readonly metadata?: Readonly<Record<string, unknown>>
}

/** Request for the `SubscribeToTask` operation. */
export interface A2aSubscribeToTaskRequest {
  /** Opaque routing identifier matching the selected interface's `tenant`. */
  readonly tenant?: string
  /** The task to subscribe to. */
  readonly id: A2aTaskId
}

/** Request for `GetTaskPushNotificationConfig`. */
export interface A2aGetTaskPushNotificationConfigRequest {
  /** Opaque routing identifier matching the selected interface's `tenant`. */
  readonly tenant?: string
  /** The task owning the configuration. */
  readonly taskId: A2aTaskId
  /** The configuration to retrieve. */
  readonly id: string
}

/** Request for `DeleteTaskPushNotificationConfig`. */
export interface A2aDeleteTaskPushNotificationConfigRequest {
  /** Opaque routing identifier matching the selected interface's `tenant`. */
  readonly tenant?: string
  /** The task owning the configuration. */
  readonly taskId: A2aTaskId
  /** The configuration to delete. */
  readonly id: string
}

/** Request for `ListTaskPushNotificationConfigs`. */
export interface A2aListTaskPushNotificationConfigsRequest {
  /** Opaque routing identifier matching the selected interface's `tenant`. */
  readonly tenant?: string
  /** The task owning the configurations. */
  readonly taskId: A2aTaskId
}

/** Result of `ListTaskPushNotificationConfigs`. */
export interface A2aListTaskPushNotificationConfigsResponse {
  /** The configurations. */
  readonly configs: readonly A2aTaskPushNotificationConfig[]
  /** Next page token; always present, empty when exhausted. */
  readonly nextPageToken: string
}

/** Push notification configuration associated with a task (proto `TaskPushNotificationConfig`). */
export interface A2aTaskPushNotificationConfig {
  /** Opaque routing identifier matching the selected interface's `tenant`. */
  readonly tenant?: string
  /** Unique identifier of this configuration. */
  readonly id?: string
  /** The task this configuration is associated with. */
  readonly taskId?: A2aTaskId
  /** Webhook URL receiving the notifications. */
  readonly url: string
  /** Token unique for this task or session. */
  readonly token?: string
  /** Authentication information for the webhook call. */
  readonly authentication?: A2aAuthenticationInfo
}

/** HTTP authentication details for push notifications (proto `AuthenticationInfo`). */
export interface A2aAuthenticationInfo {
  /** HTTP authentication scheme from the IANA registry (e.g. `Bearer`). */
  readonly scheme: string
  /** Credentials whose format depends on the scheme. */
  readonly credentials?: string
}

/** One protocol interface of an agent (proto `AgentInterface`). */
export interface A2aAgentInterface {
  /** URL or address where the interface is available. */
  readonly url: string
  /** Protocol binding at this URL; core values `JSONRPC`, `GRPC`, `HTTP+JSON`. */
  readonly protocolBinding: string
  /** Opaque routing value clients must echo in the `tenant` field. */
  readonly tenant?: string
  /** A2A protocol version this interface exposes (e.g. `1.0`). */
  readonly protocolVersion: string
}

/** The agent's service provider (proto `AgentProvider`). */
export interface A2aAgentProvider {
  /** URL for the provider's website or documentation. */
  readonly url: string
  /** Name of the provider's organization. */
  readonly organization: string
}

/** A protocol extension declaration (proto `AgentExtension`). */
export interface A2aAgentExtension {
  /** Unique URI identifying the extension. */
  readonly uri: string
  /** How this agent uses the extension. */
  readonly description?: string
  /** True when clients must understand and comply with the extension. */
  readonly required?: boolean
  /** Extension-specific configuration parameters. */
  readonly params?: Readonly<Record<string, unknown>>
}

/** Optional capabilities of an agent (proto `AgentCapabilities`). */
export interface A2aAgentCapabilities {
  /** Streaming responses are supported. */
  readonly streaming?: boolean
  /** Push notifications are supported. */
  readonly pushNotifications?: boolean
  /** Protocol extensions supported by the agent. */
  readonly extensions?: readonly A2aAgentExtension[]
  /** An authenticated extended agent card is available. */
  readonly extendedAgentCard?: boolean
}

/** A distinct capability of an agent (proto `AgentSkill`). */
export interface A2aAgentSkill {
  /** Unique skill identifier. */
  readonly id: string
  /** Human-readable skill name. */
  readonly name: string
  /** Detailed skill description. */
  readonly description: string
  /** Keywords describing the skill. */
  readonly tags: readonly string[]
  /** Example prompts or scenarios. */
  readonly examples?: readonly string[]
  /** Input media types overriding the agent defaults. */
  readonly inputModes?: readonly string[]
  /** Output media types overriding the agent defaults. */
  readonly outputModes?: readonly string[]
  /** Security schemes necessary for this skill. */
  readonly securityRequirements?: readonly A2aSecurityRequirement[]
}

/** A JWS signature of an agent card (proto `AgentCardSignature`). */
export interface A2aAgentCardSignature {
  /** Base64url-encoded protected JWS header. */
  readonly protected: string
  /** Base64url-encoded signature. */
  readonly signature: string
  /** Unprotected JWS header values. */
  readonly header?: Readonly<Record<string, unknown>>
}

/** Security scheme name → required scopes (proto `SecurityRequirement`). */
export interface A2aSecurityRequirement {
  /** Map of security scheme names to the scopes they require. */
  readonly schemes: Readonly<Record<string, { readonly list: readonly string[] }>>
}

/** Security scheme discriminated on the one present payload key (proto `SecurityScheme`). */
export type A2aSecurityScheme =
  | { readonly apiKeySecurityScheme: A2aApiKeySecurityScheme }
  | { readonly httpAuthSecurityScheme: A2aHttpAuthSecurityScheme }
  | { readonly oauth2SecurityScheme: A2aOAuth2SecurityScheme }
  | { readonly openIdConnectSecurityScheme: A2aOpenIdConnectSecurityScheme }
  | { readonly mtlsSecurityScheme: A2aMutualTlsSecurityScheme }

/** API key security scheme (proto `APIKeySecurityScheme`). */
export interface A2aApiKeySecurityScheme {
  /** Optional description. */
  readonly description?: string
  /** Location of the key: `query`, `header`, or `cookie`. */
  readonly location: string
  /** Name of the header, query, or cookie parameter. */
  readonly name: string
}

/** HTTP authentication security scheme (proto `HTTPAuthSecurityScheme`). */
export interface A2aHttpAuthSecurityScheme {
  /** Optional description. */
  readonly description?: string
  /** IANA-registered HTTP authentication scheme (e.g. `Bearer`). */
  readonly scheme: string
  /** Hint identifying how the bearer token is formatted (e.g. `JWT`). */
  readonly bearerFormat?: string
}

/** OAuth 2.0 security scheme (proto `OAuth2SecurityScheme`). */
export interface A2aOAuth2SecurityScheme {
  /** Optional description. */
  readonly description?: string
  /** Configuration of the supported OAuth 2.0 flows. */
  readonly flows: A2aOAuthFlows
  /** URL to the OAuth2 authorization server metadata. */
  readonly oauth2MetadataUrl?: string
}

/** OAuth 2.0 flows discriminated on the one present payload key (proto `OAuthFlows`). */
export type A2aOAuthFlows =
  | { readonly authorizationCode: A2aAuthorizationCodeOAuthFlow }
  | { readonly clientCredentials: A2aClientCredentialsOAuthFlow }
  | { readonly deviceCode: A2aDeviceCodeOAuthFlow }

/** OAuth 2.0 Authorization Code flow (proto `AuthorizationCodeOAuthFlow`). */
export interface A2aAuthorizationCodeOAuthFlow {
  /** The authorization URL. */
  readonly authorizationUrl: string
  /** The token URL. */
  readonly tokenUrl: string
  /** URL for obtaining refresh tokens. */
  readonly refreshUrl?: string
  /** Available scopes: scope name → description. */
  readonly scopes: Readonly<Record<string, string>>
  /** True when PKCE (RFC 7636) is required. */
  readonly pkceRequired?: boolean
}

/** OAuth 2.0 Client Credentials flow (proto `ClientCredentialsOAuthFlow`). */
export interface A2aClientCredentialsOAuthFlow {
  /** The token URL. */
  readonly tokenUrl: string
  /** URL for obtaining refresh tokens. */
  readonly refreshUrl?: string
  /** Available scopes: scope name → description. */
  readonly scopes: Readonly<Record<string, string>>
}

/** OAuth 2.0 Device Code flow (proto `DeviceCodeOAuthFlow`). */
export interface A2aDeviceCodeOAuthFlow {
  /** The device authorization endpoint URL. */
  readonly deviceAuthorizationUrl: string
  /** The token URL. */
  readonly tokenUrl: string
  /** URL for obtaining refresh tokens. */
  readonly refreshUrl?: string
  /** Available scopes: scope name → description. */
  readonly scopes: Readonly<Record<string, string>>
}

/** OpenID Connect security scheme (proto `OpenIdConnectSecurityScheme`). */
export interface A2aOpenIdConnectSecurityScheme {
  /** Optional description. */
  readonly description?: string
  /** The OIDC provider's discovery URL. */
  readonly openIdConnectUrl: string
}

/** Mutual TLS security scheme (proto `MutualTlsSecurityScheme`). */
export interface A2aMutualTlsSecurityScheme {
  /** Optional description. */
  readonly description?: string
}

/**
 * The self-describing agent manifest (proto `AgentCard`). Retrieved from
 * `/.well-known/agent-card.json` on the agent origin.
 */
export interface A2aAgentCard {
  /** Human-readable agent name. */
  readonly name: string
  /** Human-readable description of the agent's purpose. */
  readonly description: string
  /** Ordered list of supported interfaces; the first entry is preferred. */
  readonly supportedInterfaces: readonly A2aAgentInterface[]
  /** The service provider. */
  readonly provider?: A2aAgentProvider
  /** Version of the agent. */
  readonly version: string
  /** URL providing additional documentation. */
  readonly documentationUrl?: string
  /** Capability set supported by the agent. */
  readonly capabilities: A2aAgentCapabilities
  /** Security scheme details used for authenticating with this agent. */
  readonly securitySchemes?: Readonly<Record<string, A2aSecurityScheme>>
  /** Security requirements for contacting the agent. */
  readonly securityRequirements?: readonly A2aSecurityRequirement[]
  /** Media types supported as inputs across all skills. */
  readonly defaultInputModes: readonly string[]
  /** Media types supported as outputs. */
  readonly defaultOutputModes: readonly string[]
  /** Skills representing the agent's abilities. */
  readonly skills: readonly A2aAgentSkill[]
  /** JWS signatures computed for this agent card. */
  readonly signatures?: readonly A2aAgentCardSignature[]
  /** URL to an icon for the agent. */
  readonly iconUrl?: string
}

/**
 * The DSH extension block carried in `metadata[DSH_EXTENSION_URI]`. Standard
 * peers ignore it; DSH↔DSH peers use it to correlate tasks and sessions across
 * workspaces.
 */
export interface DshExtension {
  /** The sending workspace's identifier, when known. */
  readonly workspaceId?: string
  /** The sending session identifier, when known. */
  readonly sessionId?: string
  /** The sending agent identifier, when known. */
  readonly agentId?: string
  /** DSH extension format version, independent of the A2A protocol version. */
  readonly protocolVersion: string
}

/** How a peer's requests are transported; `undefined` keeps legacy auto-selection. */
export type A2aPeerTransport = 'local' | 'http'

/** One remote agent peer registered with the a2a seam. */
export interface A2aPeer {
  /** Stable registry key, unique per context. */
  readonly id: A2aPeerId
  /** Human-readable peer name surfaced to tool consumers. */
  readonly name: string
  /** Agent-card endpoint of the remote agent. */
  readonly cardUrl: string
  /** Discovered or configured agent card, when available. */
  readonly card?: A2aAgentCard
  /**
   * Credential reference resolved by transports for authenticated requests;
   * the registry stores the reference, never the secret.
   */
  readonly credentialRef?: CredentialRef
  /**
   * Direct bearer token for authenticated requests, taken verbatim from a
   * join code. Prefer `credentialRef` for static configuration; join codes
   * carry the secret inline because they are decoded from the code itself.
   */
  readonly token?: string
  /**
   * Explicit transport routing: `local` addresses an agent in this process
   * (resolved through `ctx.agents`), `http` uses the HTTP wire. Omitted peers
   * keep the registry's provider auto-selection (backwards compatible).
   */
  readonly transport?: A2aPeerTransport
}

/** JSON-RPC request envelope (spec §9.3). Method names are PascalCase (spec §9.4). */
export interface A2aJsonRpcRequestMessage {
  readonly jsonrpc: '2.0'
  readonly id: number | string
  readonly method: string
  readonly params: unknown
}

/** JSON-RPC success envelope; `id` is `null` when the request id was absent or unparseable. */
export interface A2aJsonRpcSuccessResponse {
  readonly jsonrpc: '2.0'
  readonly id: number | string | null
  readonly result: unknown
}

/** JSON-RPC error envelope (spec §9.5). */
export interface A2aJsonRpcErrorResponse {
  readonly jsonrpc: '2.0'
  readonly id: number | string | null
  readonly error: A2aJsonRpcError
}

/** JSON-RPC error object (spec §9.5); `data` entries carry a `@type` key. */
export interface A2aJsonRpcError {
  readonly code: number
  readonly message: string
  readonly data?: readonly unknown[]
}

/** Any JSON-RPC message the codec parses. */
export type A2aJsonRpcMessage =
  | A2aJsonRpcRequestMessage
  | A2aJsonRpcSuccessResponse
  | A2aJsonRpcErrorResponse

/** One of the A2A-specific JSON-RPC error codes (spec §5.4), by error name. */
export type A2aErrorName =
  | 'TaskNotFoundError'
  | 'TaskNotCancelableError'
  | 'PushNotificationNotSupportedError'
  | 'UnsupportedOperationError'
  | 'ContentTypeNotSupportedError'
  | 'InvalidAgentResponseError'
  | 'ExtendedAgentCardNotConfiguredError'
  | 'ExtensionSupportRequiredError'
  | 'VersionNotSupportedError'

/**
 * A transport that speaks the A2A JSON-RPC binding to a remote agent.
 * Registered with `ctx.a2aClients.registerClientProvider`; the seam resolves
 * the selected provider at call time.
 */
export interface A2aClientProvider {
  /** Stable id, unique within the client-provider registry. */
  readonly id: string
  /** Cheap local usability check; must not make network calls. */
  available(): boolean
  /**
   * Send one JSON-RPC request and await the response envelope. The provider
   * resolves the peer's JSON-RPC interface from its agent card, applies any
   * credential the peer references, and returns the success or error envelope.
   * @param peer - the registered remote agent.
   * @param envelope - the JSON-RPC request envelope.
   * @param signal - optional cancellation signal.
   * @returns the success or error response envelope.
   */
  request(peer: A2aPeer, envelope: A2aJsonRpcRequestMessage, signal?: AbortSignal): Promise<A2aJsonRpcMessage>
  /**
   * Open a streaming method and yield each response envelope as it arrives.
   * @param peer - the registered remote agent.
   * @param envelope - the JSON-RPC request envelope for a streaming method.
   * @param signal - optional cancellation signal closing the stream.
   * @returns the stream of response envelopes.
   */
  stream(peer: A2aPeer, envelope: A2aJsonRpcRequestMessage, signal?: AbortSignal): AsyncIterable<A2aJsonRpcMessage>
}
