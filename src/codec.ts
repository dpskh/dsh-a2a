/**
 * Wire-boundary codec for the A2A protocol (spec 1.0.0, JSON-RPC binding).
 * Every parse function validates unknown JSON into the typed seam vocabulary
 * and throws {@link A2aError} with a stable code on malformed input; unknown
 * fields are ignored for forward compatibility. Enums are validated against
 * the uppercase wire forms. Nested parse failures keep their shape-family code
 * (`A2A_INVALID_TASK`, `A2A_INVALID_MESSAGE`, ...) and report a dotted path.
 * @module @dpskh/a2a/codec
 */

import {
  A2A_ERROR_CONTENT_TYPE_NOT_SUPPORTED,
  A2A_ERROR_EXTENDED_AGENT_CARD_NOT_CONFIGURED,
  A2A_ERROR_EXTENSION_SUPPORT_REQUIRED,
  A2A_ERROR_INVALID_AGENT_RESPONSE,
  A2A_ERROR_PUSH_NOTIFICATION_NOT_SUPPORTED,
  A2A_ERROR_TASK_NOT_CANCELABLE,
  A2A_ERROR_TASK_NOT_FOUND,
  A2A_ERROR_UNSUPPORTED_OPERATION,
  A2A_ERROR_VERSION_NOT_SUPPORTED,
  DSH_EXTENSION_URI,
} from './constants.ts'
import type { A2aErrorCode } from './error.ts'
import { A2aError } from './error.ts'
import { A2aContextId, A2aMessageId, A2aTaskId } from './brand.ts'
import type {
  A2aAgentCapabilities,
  A2aAgentCard,
  A2aAgentExtension,
  A2aAgentInterface,
  A2aAgentProvider,
  A2aAgentSkill,
  A2aApiKeySecurityScheme,
  A2aArtifact,
  A2aAuthenticationInfo,
  A2aAuthorizationCodeOAuthFlow,
  A2aCancelTaskRequest,
  A2aClientCredentialsOAuthFlow,
  A2aDeleteTaskPushNotificationConfigRequest,
  A2aGetTaskPushNotificationConfigRequest,
  A2aListTaskPushNotificationConfigsRequest,
  A2aListTaskPushNotificationConfigsResponse,
  A2aDeviceCodeOAuthFlow,
  A2aErrorName,
  A2aGetTaskRequest,
  A2aHttpAuthSecurityScheme,
  A2aJsonRpcErrorResponse,
  A2aJsonRpcMessage,
  A2aJsonRpcRequestMessage,
  A2aJsonRpcSuccessResponse,
  A2aMessage,
  A2aMutualTlsSecurityScheme,
  A2aOAuth2SecurityScheme,
  A2aOAuthFlows,
  A2aOpenIdConnectSecurityScheme,
  A2aPart,
  A2aRole,
  A2aSecurityRequirement,
  A2aSecurityScheme,
  A2aSendMessageConfiguration,
  A2aSendMessageRequest,
  A2aSendMessageResponse,
  A2aStreamResponse,
  A2aSubscribeToTaskRequest,
  A2aTask,
  A2aTaskArtifactUpdateEvent,
  A2aTaskPushNotificationConfig,
  A2aTaskState,
  A2aTaskStatus,
  A2aTaskStatusUpdateEvent,
  DshExtension,
} from './types.ts'

/** Known `TaskState` wire values. */
const TASK_STATES: readonly A2aTaskState[] = [
  'TASK_STATE_UNSPECIFIED',
  'TASK_STATE_SUBMITTED',
  'TASK_STATE_WORKING',
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_INPUT_REQUIRED',
  'TASK_STATE_REJECTED',
  'TASK_STATE_AUTH_REQUIRED',
]

/** Known `Role` wire values. */
const ROLES: readonly A2aRole[] = ['ROLE_USER', 'ROLE_AGENT']

/** A2A-specific error names, indexed by their JSON-RPC code (spec §5.4). */
const ERROR_NAMES_BY_CODE: Readonly<Record<number, A2aErrorName>> = {
  [A2A_ERROR_TASK_NOT_FOUND]: 'TaskNotFoundError',
  [A2A_ERROR_TASK_NOT_CANCELABLE]: 'TaskNotCancelableError',
  [A2A_ERROR_PUSH_NOTIFICATION_NOT_SUPPORTED]: 'PushNotificationNotSupportedError',
  [A2A_ERROR_UNSUPPORTED_OPERATION]: 'UnsupportedOperationError',
  [A2A_ERROR_CONTENT_TYPE_NOT_SUPPORTED]: 'ContentTypeNotSupportedError',
  [A2A_ERROR_INVALID_AGENT_RESPONSE]: 'InvalidAgentResponseError',
  [A2A_ERROR_EXTENDED_AGENT_CARD_NOT_CONFIGURED]: 'ExtendedAgentCardNotConfiguredError',
  [A2A_ERROR_EXTENSION_SUPPORT_REQUIRED]: 'ExtensionSupportRequiredError',
  [A2A_ERROR_VERSION_NOT_SUPPORTED]: 'VersionNotSupportedError',
}

/**
 * Map a JSON-RPC error code to its A2A error name.
 * @param code - the numeric code from an error response.
 * @returns the A2A error name, or `undefined` for standard JSON-RPC or unknown codes.
 */
export function a2aErrorNameForCode(code: number): A2aErrorName | undefined {
  return ERROR_NAMES_BY_CODE[code]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean'
}

/** Throw a codec failure for one field. */
function invalid(code: A2aErrorCode, path: string, detail: string): never {
  throw new A2aError(`${path}: ${detail}`, code)
}

function fieldString(record: Record<string, unknown>, field: string, path: string, code: A2aErrorCode): string | undefined {
  const value = record[field]
  if (value === undefined) return undefined
  if (!isString(value)) invalid(code, path, `"${field}" must be a string`)
  return value
}

function requiredString(record: Record<string, unknown>, field: string, path: string, code: A2aErrorCode): string {
  const value = record[field]
  if (value === undefined) invalid(code, path, `missing required "${field}"`)
  if (!isString(value)) invalid(code, path, `"${field}" must be a string`)
  return value
}

function fieldNumber(record: Record<string, unknown>, field: string, path: string, code: A2aErrorCode): number | undefined {
  const value = record[field]
  if (value === undefined) return undefined
  if (!isNumber(value)) invalid(code, path, `"${field}" must be a number`)
  return value
}

function fieldBoolean(record: Record<string, unknown>, field: string, path: string, code: A2aErrorCode): boolean | undefined {
  const value = record[field]
  if (value === undefined) return undefined
  if (!isBoolean(value)) invalid(code, path, `"${field}" must be a boolean`)
  return value
}

function fieldRecord(
  record: Record<string, unknown>,
  field: string,
  path: string,
  code: A2aErrorCode,
): Record<string, unknown> | undefined {
  const value = record[field]
  if (value === undefined) return undefined
  if (!isRecord(value)) invalid(code, path, `"${field}" must be an object`)
  return value
}

function stringArray(record: Record<string, unknown>, field: string, path: string, code: A2aErrorCode): readonly string[] {
  const value = record[field]
  if (value === undefined) invalid(code, path, `missing required "${field}"`)
  if (!Array.isArray(value)) invalid(code, path, `"${field}" must be an array`)
  const strings: string[] = []
  value.forEach((entry, index) => {
    if (!isString(entry)) {
      invalid(code, path, `"${field}[${index}]" must be a string`)
    }
    strings.push(entry)
  })
  return strings
}

function optionalStringArray(
  record: Record<string, unknown>,
  field: string,
  path: string,
  code: A2aErrorCode,
): readonly string[] | undefined {
  const value = record[field]
  if (value === undefined) return undefined
  return stringArray(record, field, path, code)
}

/**
 * Pick the single present key of a oneof object.
 * @param input - the wire object.
 * @param kinds - the oneof member names.
 * @param path - dotted field path used in failure messages.
 * @param code - the failure code for the enclosing shape family.
 * @returns the one present member name.
 */
function pickOneof<K extends string>(input: Record<string, unknown>, kinds: readonly K[], path: string, code: A2aErrorCode): K {
  const present = kinds.filter(kind => input[kind] !== undefined)
  const kind = present.length === 1 ? present[0] : undefined
  if (kind === undefined) {
    invalid(code, path, `exactly one of ${kinds.join('/')} must be present`)
  }
  return kind
}

/** Parse a task status object.
 * @param input - unknown JSON from the wire.
 * @param path - dotted field path used in failure messages; defaults to the canonical shape name.
 * @returns the typed task status.
 * @throws {@link A2aError} `A2A_INVALID_TASK` on malformed input.
 */
export function parseTaskStatus(input: unknown, path = 'task.status'): A2aTaskStatus {
  if (!isRecord(input)) invalid('A2A_INVALID_TASK', path, 'must be an object')
  const state = requiredString(input, 'state', path, 'A2A_INVALID_TASK')
  if (!TASK_STATES.includes(state as A2aTaskState)) {
    invalid('A2A_INVALID_TASK', path, `"state" must be one of ${TASK_STATES.join(', ')}`)
  }
  const messageValue = input.message
  const timestamp = fieldString(input, 'timestamp', path, 'A2A_INVALID_TASK')
  return {
    state: state as A2aTaskState,
    ...messageValue !== undefined ? { message: parseMessage(messageValue, `${path}.message`) } : {},
    ...timestamp !== undefined ? { timestamp } : {},
  }
}

/** Parse one message part. Exactly one of `text`/`raw`/`url`/`data` must be present.
 * @param input - unknown JSON from the wire.
 * @param path - dotted field path used in failure messages; defaults to the canonical shape name.
 * @returns the typed part.
 * @throws {@link A2aError} `A2A_INVALID_MESSAGE` on malformed input.
 */
export function parsePart(input: unknown, path = 'part'): A2aPart {
  if (!isRecord(input)) invalid('A2A_INVALID_MESSAGE', path, 'must be an object')
  const contentFields = ['text', 'raw', 'url', 'data'] as const
  const content = pickOneof(input, contentFields, path, 'A2A_INVALID_MESSAGE')
  const value = input[content]
  if (content !== 'data' && !isString(value)) {
    invalid('A2A_INVALID_MESSAGE', path, `"${content}" must be a string`)
  }
  const metadata = fieldRecord(input, 'metadata', path, 'A2A_INVALID_MESSAGE')
  const filename = fieldString(input, 'filename', path, 'A2A_INVALID_MESSAGE')
  const mediaType = fieldString(input, 'mediaType', path, 'A2A_INVALID_MESSAGE')
  return {
    ...(content === 'text' ? { text: value as string }
      : content === 'raw' ? { raw: value as string }
        : content === 'url' ? { url: value as string }
          : { data: value }),
    ...metadata !== undefined ? { metadata } : {},
    ...filename !== undefined ? { filename } : {},
    ...mediaType !== undefined ? { mediaType } : {},
  }
}

/** Parse a message object.
 * @param input - unknown JSON from the wire.
 * @param path - dotted field path used in failure messages; defaults to the canonical shape name.
 * @returns the typed message.
 * @throws {@link A2aError} `A2A_INVALID_MESSAGE` on malformed input.
 */
export function parseMessage(input: unknown, path = 'message'): A2aMessage {
  if (!isRecord(input)) invalid('A2A_INVALID_MESSAGE', path, 'must be an object')
  const messageId = requiredString(input, 'messageId', path, 'A2A_INVALID_MESSAGE')
  const role = requiredString(input, 'role', path, 'A2A_INVALID_MESSAGE')
  if (!ROLES.includes(role as A2aRole)) {
    invalid('A2A_INVALID_MESSAGE', path, `"role" must be one of ${ROLES.join(', ')}`)
  }
  const partsValue = input.parts
  if (!Array.isArray(partsValue) || partsValue.length === 0) {
    invalid('A2A_INVALID_MESSAGE', path, '"parts" must be a non-empty array')
  }
  const parts = partsValue.map((part, index) => parsePart(part, `${path}.parts[${index}]`))
  const contextId = fieldString(input, 'contextId', path, 'A2A_INVALID_MESSAGE')
  const taskId = fieldString(input, 'taskId', path, 'A2A_INVALID_MESSAGE')
  const metadata = fieldRecord(input, 'metadata', path, 'A2A_INVALID_MESSAGE')
  const extensions = optionalStringArray(input, 'extensions', path, 'A2A_INVALID_MESSAGE')
  const referenceTaskIds = optionalStringArray(input, 'referenceTaskIds', path, 'A2A_INVALID_MESSAGE')
  return {
    messageId: A2aMessageId(messageId),
    role: role as A2aRole,
    parts,
    ...contextId !== undefined ? { contextId: A2aContextId(contextId) } : {},
    ...taskId !== undefined ? { taskId: A2aTaskId(taskId) } : {},
    ...metadata !== undefined ? { metadata } : {},
    ...extensions !== undefined ? { extensions } : {},
    ...referenceTaskIds !== undefined ? { referenceTaskIds: referenceTaskIds.map(A2aTaskId) } : {},
  }
}

/** Parse an artifact object.
 * @param input - unknown JSON from the wire.
 * @param path - dotted field path used in failure messages; defaults to the canonical shape name.
 * @returns the typed artifact.
 * @throws {@link A2aError} `A2A_INVALID_MESSAGE` on malformed input.
 */
export function parseArtifact(input: unknown, path = 'artifact'): A2aArtifact {
  if (!isRecord(input)) invalid('A2A_INVALID_MESSAGE', path, 'must be an object')
  const artifactId = requiredString(input, 'artifactId', path, 'A2A_INVALID_MESSAGE')
  const partsValue = input.parts
  if (!Array.isArray(partsValue) || partsValue.length === 0) {
    invalid('A2A_INVALID_MESSAGE', path, '"parts" must be a non-empty array')
  }
  const parts = partsValue.map((part, index) => parsePart(part, `${path}.parts[${index}]`))
  const name = fieldString(input, 'name', path, 'A2A_INVALID_MESSAGE')
  const description = fieldString(input, 'description', path, 'A2A_INVALID_MESSAGE')
  const metadata = fieldRecord(input, 'metadata', path, 'A2A_INVALID_MESSAGE')
  const extensions = optionalStringArray(input, 'extensions', path, 'A2A_INVALID_MESSAGE')
  return {
    artifactId,
    parts,
    ...name !== undefined ? { name } : {},
    ...description !== undefined ? { description } : {},
    ...metadata !== undefined ? { metadata } : {},
    ...extensions !== undefined ? { extensions } : {},
  }
}

/** Parse a task object.
 * @param input - unknown JSON from the wire.
 * @param path - dotted field path used in failure messages; defaults to the canonical shape name.
 * @returns the typed task.
 * @throws {@link A2aError} `A2A_INVALID_TASK` on malformed input.
 */
export function parseTask(input: unknown, path = 'task'): A2aTask {
  if (!isRecord(input)) invalid('A2A_INVALID_TASK', path, 'must be an object')
  const id = requiredString(input, 'id', path, 'A2A_INVALID_TASK')
  const statusValue = input.status
  if (statusValue === undefined) invalid('A2A_INVALID_TASK', path, 'missing required "status"')
  const contextId = fieldString(input, 'contextId', path, 'A2A_INVALID_TASK')
  const metadata = fieldRecord(input, 'metadata', path, 'A2A_INVALID_TASK')
  const artifacts = input.artifacts
  const history = input.history
  return {
    id: A2aTaskId(id),
    status: parseTaskStatus(statusValue, `${path}.status`),
    ...contextId !== undefined ? { contextId: A2aContextId(contextId) } : {},
    ...metadata !== undefined ? { metadata } : {},
    ...artifacts !== undefined ? {
      artifacts: (Array.isArray(artifacts)
        ? artifacts.map((artifact, index) => parseArtifact(artifact, `${path}.artifacts[${index}]`))
        : invalid('A2A_INVALID_TASK', path, '"artifacts" must be an array')),
    } : {},
    ...history !== undefined ? {
      history: (Array.isArray(history)
        ? history.map((message, index) => parseMessage(message, `${path}.history[${index}]`))
        : invalid('A2A_INVALID_TASK', path, '"history" must be an array')),
    } : {},
  }
}

/** Parse a status-update event.
 * @param input - unknown JSON from the wire.
 * @param path - dotted field path used in failure messages; defaults to the canonical shape name.
 * @returns the typed status-update event.
 * @throws {@link A2aError} `A2A_INVALID_PAYLOAD` on malformed input.
 */
export function parseTaskStatusUpdateEvent(input: unknown, path = 'statusUpdate'): A2aTaskStatusUpdateEvent {
  if (!isRecord(input)) invalid('A2A_INVALID_PAYLOAD', path, 'must be an object')
  const taskId = requiredString(input, 'taskId', path, 'A2A_INVALID_PAYLOAD')
  const contextId = requiredString(input, 'contextId', path, 'A2A_INVALID_PAYLOAD')
  const statusValue = input.status
  if (statusValue === undefined) invalid('A2A_INVALID_PAYLOAD', path, 'missing required "status"')
  const metadata = fieldRecord(input, 'metadata', path, 'A2A_INVALID_PAYLOAD')
  return {
    taskId: A2aTaskId(taskId),
    contextId: A2aContextId(contextId),
    status: parseTaskStatus(statusValue, `${path}.status`),
    ...metadata !== undefined ? { metadata } : {},
  }
}

/** Parse an artifact-update event.
 * @param input - unknown JSON from the wire.
 * @param path - dotted field path used in failure messages; defaults to the canonical shape name.
 * @returns the typed artifact-update event.
 * @throws {@link A2aError} `A2A_INVALID_PAYLOAD` on malformed input.
 */
export function parseTaskArtifactUpdateEvent(input: unknown, path = 'artifactUpdate'): A2aTaskArtifactUpdateEvent {
  if (!isRecord(input)) invalid('A2A_INVALID_PAYLOAD', path, 'must be an object')
  const taskId = requiredString(input, 'taskId', path, 'A2A_INVALID_PAYLOAD')
  const contextId = requiredString(input, 'contextId', path, 'A2A_INVALID_PAYLOAD')
  const artifactValue = input.artifact
  if (artifactValue === undefined) invalid('A2A_INVALID_PAYLOAD', path, 'missing required "artifact"')
  const append = fieldBoolean(input, 'append', path, 'A2A_INVALID_PAYLOAD')
  const lastChunk = fieldBoolean(input, 'lastChunk', path, 'A2A_INVALID_PAYLOAD')
  const metadata = fieldRecord(input, 'metadata', path, 'A2A_INVALID_PAYLOAD')
  return {
    taskId: A2aTaskId(taskId),
    contextId: A2aContextId(contextId),
    artifact: parseArtifact(artifactValue, `${path}.artifact`),
    ...append !== undefined ? { append } : {},
    ...lastChunk !== undefined ? { lastChunk } : {},
    ...metadata !== undefined ? { metadata } : {},
  }
}

/** Parse one element of a streaming response.
 * @param input - unknown JSON from the wire.
 * @param path - dotted field path used in failure messages; defaults to the canonical shape name.
 * @returns the typed stream response element.
 * @throws {@link A2aError} `A2A_INVALID_PAYLOAD` on malformed input.
 */
export function parseStreamResponse(input: unknown, path = 'streamResponse'): A2aStreamResponse {
  if (!isRecord(input)) invalid('A2A_INVALID_PAYLOAD', path, 'must be an object')
  const payloads = ['task', 'message', 'statusUpdate', 'artifactUpdate'] as const
  const payload = pickOneof(input, payloads, path, 'A2A_INVALID_PAYLOAD')
  const value = input[payload]
  switch (payload) {
    case 'task': return { task: parseTask(value, `${path}.task`) }
    case 'message': return { message: parseMessage(value, `${path}.message`) }
    case 'statusUpdate': return { statusUpdate: parseTaskStatusUpdateEvent(value, `${path}.statusUpdate`) }
    case 'artifactUpdate': return { artifactUpdate: parseTaskArtifactUpdateEvent(value, `${path}.artifactUpdate`) }
  }
}

/** Parse a `SendMessage` result.
 * @param input - unknown JSON from the wire.
 * @param path - dotted field path used in failure messages; defaults to the canonical shape name.
 * @returns the typed send-message response.
 * @throws {@link A2aError} `A2A_INVALID_PAYLOAD` on malformed input.
 */
export function parseSendMessageResponse(input: unknown, path = 'sendMessageResponse'): A2aSendMessageResponse {
  if (!isRecord(input)) invalid('A2A_INVALID_PAYLOAD', path, 'must be an object')
  if (input.task !== undefined) return { task: parseTask(input.task, `${path}.task`) }
  if (input.message !== undefined) return { message: parseMessage(input.message, `${path}.message`) }
  invalid('A2A_INVALID_PAYLOAD', path, 'exactly one of task/message must be present')
}

function parseAuthenticationInfo(input: unknown, path: string): A2aAuthenticationInfo {
  if (!isRecord(input)) invalid('A2A_INVALID_PAYLOAD', path, 'must be an object')
  const scheme = requiredString(input, 'scheme', path, 'A2A_INVALID_PAYLOAD')
  const credentials = fieldString(input, 'credentials', path, 'A2A_INVALID_PAYLOAD')
  return {
    scheme,
    ...credentials !== undefined ? { credentials } : {},
  }
}

function parseSendMessageConfiguration(input: unknown, path: string): A2aSendMessageConfiguration {
  if (!isRecord(input)) invalid('A2A_INVALID_PAYLOAD', path, 'must be an object')
  const acceptedOutputModes = optionalStringArray(input, 'acceptedOutputModes', path, 'A2A_INVALID_PAYLOAD')
  const historyLength = fieldNumber(input, 'historyLength', path, 'A2A_INVALID_PAYLOAD')
  const returnImmediately = fieldBoolean(input, 'returnImmediately', path, 'A2A_INVALID_PAYLOAD')
  const taskPushNotificationConfig = input.taskPushNotificationConfig
  return {
    ...acceptedOutputModes !== undefined ? { acceptedOutputModes } : {},
    ...historyLength !== undefined ? { historyLength } : {},
    ...returnImmediately !== undefined ? { returnImmediately } : {},
    ...taskPushNotificationConfig !== undefined ? { taskPushNotificationConfig: parseTaskPushNotificationConfig(taskPushNotificationConfig, `${path}.taskPushNotificationConfig`) } : {},
  }
}

/** Parse a `SendMessage` request.
 * @param input - unknown JSON from the wire.
 * @param path - dotted field path used in failure messages; defaults to the canonical shape name.
 * @returns the typed send-message request.
 * @throws {@link A2aError} `A2A_INVALID_PAYLOAD` on malformed input.
 */
export function parseSendMessageRequest(input: unknown, path = 'sendMessageRequest'): A2aSendMessageRequest {
  if (!isRecord(input)) invalid('A2A_INVALID_PAYLOAD', path, 'must be an object')
  const messageValue = input.message
  if (messageValue === undefined) invalid('A2A_INVALID_PAYLOAD', path, 'missing required "message"')
  const tenant = fieldString(input, 'tenant', path, 'A2A_INVALID_PAYLOAD')
  const metadata = fieldRecord(input, 'metadata', path, 'A2A_INVALID_PAYLOAD')
  const configuration = input.configuration
  return {
    message: parseMessage(messageValue, `${path}.message`),
    ...tenant !== undefined ? { tenant } : {},
    ...metadata !== undefined ? { metadata } : {},
    ...configuration !== undefined ? { configuration: parseSendMessageConfiguration(configuration, `${path}.configuration`) } : {},
  }
}

/** Parse a `GetTask` request.
 * @param input - unknown JSON from the wire.
 * @param path - dotted field path used in failure messages; defaults to the canonical shape name.
 * @returns the typed get-task request.
 * @throws {@link A2aError} `A2A_INVALID_PAYLOAD` on malformed input.
 */
export function parseGetTaskRequest(input: unknown, path = 'getTaskRequest'): A2aGetTaskRequest {
  if (!isRecord(input)) invalid('A2A_INVALID_PAYLOAD', path, 'must be an object')
  const id = requiredString(input, 'id', path, 'A2A_INVALID_PAYLOAD')
  const tenant = fieldString(input, 'tenant', path, 'A2A_INVALID_PAYLOAD')
  const historyLength = fieldNumber(input, 'historyLength', path, 'A2A_INVALID_PAYLOAD')
  return {
    id: A2aTaskId(id),
    ...tenant !== undefined ? { tenant } : {},
    ...historyLength !== undefined ? { historyLength } : {},
  }
}

/** Parse a `CancelTask` request.
 * @param input - unknown JSON from the wire.
 * @param path - dotted field path used in failure messages; defaults to the canonical shape name.
 * @returns the typed cancel-task request.
 * @throws {@link A2aError} `A2A_INVALID_PAYLOAD` on malformed input.
 */
export function parseCancelTaskRequest(input: unknown, path = 'cancelTaskRequest'): A2aCancelTaskRequest {
  if (!isRecord(input)) invalid('A2A_INVALID_PAYLOAD', path, 'must be an object')
  const id = requiredString(input, 'id', path, 'A2A_INVALID_PAYLOAD')
  const tenant = fieldString(input, 'tenant', path, 'A2A_INVALID_PAYLOAD')
  const metadata = fieldRecord(input, 'metadata', path, 'A2A_INVALID_PAYLOAD')
  return {
    id: A2aTaskId(id),
    ...tenant !== undefined ? { tenant } : {},
    ...metadata !== undefined ? { metadata } : {},
  }
}

/** Parse a `GetTaskPushNotificationConfig` request.
 * @param input - unknown JSON from the wire.
 * @param path - dotted field path used in failure messages; defaults to the canonical shape name.
 * @returns the typed get-task-push-notification-config request.
 * @throws {@link A2aError} `A2A_INVALID_PAYLOAD` on malformed input.
 */
export function parseGetTaskPushNotificationConfigRequest(input: unknown, path = 'getTaskPushNotificationConfigRequest'): A2aGetTaskPushNotificationConfigRequest {
  return parseTaskIdConfigRequest(input, path)
}

/** Parse a `DeleteTaskPushNotificationConfig` request.
 * @param input - unknown JSON from the wire.
 * @param path - dotted field path used in failure messages; defaults to the canonical shape name.
 * @returns the typed delete-task-push-notification-config request.
 * @throws {@link A2aError} `A2A_INVALID_PAYLOAD` on malformed input.
 */
export function parseDeleteTaskPushNotificationConfigRequest(input: unknown, path = 'deleteTaskPushNotificationConfigRequest'): A2aDeleteTaskPushNotificationConfigRequest {
  return parseTaskIdConfigRequest(input, path)
}

/** Parse the `{ taskId, id, tenant }` shape shared by the per-config request types. */
function parseTaskIdConfigRequest(input: unknown, path: string): { taskId: A2aTaskId; id: string; tenant?: string } {
  if (!isRecord(input)) invalid('A2A_INVALID_PAYLOAD', path, 'must be an object')
  const taskId = requiredString(input, 'taskId', path, 'A2A_INVALID_PAYLOAD')
  const id = requiredString(input, 'id', path, 'A2A_INVALID_PAYLOAD')
  const tenant = fieldString(input, 'tenant', path, 'A2A_INVALID_PAYLOAD')
  return {
    taskId: A2aTaskId(taskId),
    id,
    ...tenant !== undefined ? { tenant } : {},
  }
}

/** Parse a `ListTaskPushNotificationConfigs` request.
 * @param input - unknown JSON from the wire.
 * @param path - dotted field path used in failure messages; defaults to the canonical shape name.
 * @returns the typed list-task-push-notification-configs request.
 * @throws {@link A2aError} `A2A_INVALID_PAYLOAD` on malformed input.
 */
export function parseListTaskPushNotificationConfigsRequest(input: unknown, path = 'listTaskPushNotificationConfigsRequest'): A2aListTaskPushNotificationConfigsRequest {
  if (!isRecord(input)) invalid('A2A_INVALID_PAYLOAD', path, 'must be an object')
  const taskId = requiredString(input, 'taskId', path, 'A2A_INVALID_PAYLOAD')
  const tenant = fieldString(input, 'tenant', path, 'A2A_INVALID_PAYLOAD')
  return {
    taskId: A2aTaskId(taskId),
    ...tenant !== undefined ? { tenant } : {},
  }
}

/** Parse a `TaskPushNotificationConfig` object.
 * @param input - unknown JSON from the wire.
 * @param path - dotted field path used in failure messages; defaults to the canonical shape name.
 * @returns the typed task push notification config.
 * @throws {@link A2aError} `A2A_INVALID_PAYLOAD` on malformed input.
 */
export function parseTaskPushNotificationConfig(input: unknown, path = 'taskPushNotificationConfig'): A2aTaskPushNotificationConfig {
  if (!isRecord(input)) invalid('A2A_INVALID_PAYLOAD', path, 'must be an object')
  const url = requiredString(input, 'url', path, 'A2A_INVALID_PAYLOAD')
  const tenant = fieldString(input, 'tenant', path, 'A2A_INVALID_PAYLOAD')
  const id = fieldString(input, 'id', path, 'A2A_INVALID_PAYLOAD')
  const taskId = fieldString(input, 'taskId', path, 'A2A_INVALID_PAYLOAD')
  const token = fieldString(input, 'token', path, 'A2A_INVALID_PAYLOAD')
  const authenticationValue = input.authentication
  return {
    url,
    ...tenant !== undefined ? { tenant } : {},
    ...id !== undefined ? { id } : {},
    ...taskId !== undefined ? { taskId: A2aTaskId(taskId) } : {},
    ...token !== undefined ? { token } : {},
    ...authenticationValue !== undefined
      ? { authentication: parseAuthenticationInfo(authenticationValue, `${path}.authentication`) }
      : {},
  }
}

/** Parse a `ListTaskPushNotificationConfigs` result.
 * @param input - unknown JSON from the wire.
 * @param path - dotted field path used in failure messages; defaults to the canonical shape name.
 * @returns the typed list-task-push-notification-configs response.
 * @throws {@link A2aError} `A2A_INVALID_PAYLOAD` on malformed input.
 */
export function parseListTaskPushNotificationConfigsResponse(input: unknown, path = 'listTaskPushNotificationConfigsResponse'): A2aListTaskPushNotificationConfigsResponse {
  if (!isRecord(input)) invalid('A2A_INVALID_PAYLOAD', path, 'must be an object')
  const configsValue = input.configs
  if (!Array.isArray(configsValue)) invalid('A2A_INVALID_PAYLOAD', path, '"configs" must be an array')
  const configs = configsValue.map((config, index) => parseTaskPushNotificationConfig(config, `${path}.configs[${index}]`))
  const nextPageToken = requiredString(input, 'nextPageToken', path, 'A2A_INVALID_PAYLOAD')
  return { configs, nextPageToken }
}

/** Parse a `SubscribeToTask` request.
 * @param input - unknown JSON from the wire.
 * @param path - dotted field path used in failure messages; defaults to the canonical shape name.
 * @returns the typed subscribe-to-task request.
 * @throws {@link A2aError} `A2A_INVALID_PAYLOAD` on malformed input.
 */
export function parseSubscribeToTaskRequest(input: unknown, path = 'subscribeToTaskRequest'): A2aSubscribeToTaskRequest {
  if (!isRecord(input)) invalid('A2A_INVALID_PAYLOAD', path, 'must be an object')
  const id = requiredString(input, 'id', path, 'A2A_INVALID_PAYLOAD')
  const tenant = fieldString(input, 'tenant', path, 'A2A_INVALID_PAYLOAD')
  return {
    id: A2aTaskId(id),
    ...tenant !== undefined ? { tenant } : {},
  }
}

function parseSecurityRequirement(input: unknown, path: string): A2aSecurityRequirement {
  if (!isRecord(input)) invalid('A2A_INVALID_AGENT_CARD', path, 'must be an object')
  const schemesValue = input.schemes
  if (!isRecord(schemesValue)) invalid('A2A_INVALID_AGENT_CARD', path, '"schemes" must be an object')
  const schemes: Record<string, { readonly list: readonly string[] }> = {}
  for (const [name, scopes] of Object.entries(schemesValue)) {
    if (!isRecord(scopes) || !Array.isArray(scopes.list)) {
      invalid('A2A_INVALID_AGENT_CARD', path, `"schemes.${name}" must be an object with a "list" array`)
    }
    const list: string[] = []
    scopes.list.forEach((scope, index) => {
      if (!isString(scope)) invalid('A2A_INVALID_AGENT_CARD', path, `"schemes.${name}.list[${index}]" must be a string`)
      list.push(scope)
    })
    schemes[name] = { list }
  }
  return { schemes }
}

function parseSecurityScheme(input: unknown, path: string): A2aSecurityScheme {
  if (!isRecord(input)) invalid('A2A_INVALID_AGENT_CARD', path, 'must be an object')
  const kinds = [
    'apiKeySecurityScheme',
    'httpAuthSecurityScheme',
    'oauth2SecurityScheme',
    'openIdConnectSecurityScheme',
    'mtlsSecurityScheme',
  ] as const
  const kind = pickOneof(input, kinds, path, 'A2A_INVALID_AGENT_CARD')
  const body = input[kind]
  if (!isRecord(body)) invalid('A2A_INVALID_AGENT_CARD', path, `"${kind}" must be an object`)
  const description = fieldString(body, 'description', path, 'A2A_INVALID_AGENT_CARD')
  switch (kind) {
    case 'apiKeySecurityScheme': {
      const location = requiredString(body, 'location', `${path}.apiKey`, 'A2A_INVALID_AGENT_CARD')
      const name = requiredString(body, 'name', `${path}.apiKey`, 'A2A_INVALID_AGENT_CARD')
      const scheme: A2aApiKeySecurityScheme = {
        location,
        name,
        ...description !== undefined ? { description } : {},
      }
      return { apiKeySecurityScheme: scheme }
    }
    case 'httpAuthSecurityScheme': {
      const schemeName = requiredString(body, 'scheme', `${path}.httpAuth`, 'A2A_INVALID_AGENT_CARD')
      const bearerFormat = fieldString(body, 'bearerFormat', `${path}.httpAuth`, 'A2A_INVALID_AGENT_CARD')
      const scheme: A2aHttpAuthSecurityScheme = {
        scheme: schemeName,
        ...description !== undefined ? { description } : {},
        ...bearerFormat !== undefined ? { bearerFormat } : {},
      }
      return { httpAuthSecurityScheme: scheme }
    }
    case 'oauth2SecurityScheme': {
      const flowsValue = body.flows
      if (!isRecord(flowsValue)) invalid('A2A_INVALID_AGENT_CARD', `${path}.oauth2`, '"flows" must be an object')
      const oauth2MetadataUrl = fieldString(body, 'oauth2MetadataUrl', `${path}.oauth2`, 'A2A_INVALID_AGENT_CARD')
      const scheme: A2aOAuth2SecurityScheme = {
        flows: parseOAuthFlows(flowsValue, `${path}.oauth2.flows`),
        ...description !== undefined ? { description } : {},
        ...oauth2MetadataUrl !== undefined ? { oauth2MetadataUrl } : {},
      }
      return { oauth2SecurityScheme: scheme }
    }
    case 'openIdConnectSecurityScheme': {
      const openIdConnectUrl = requiredString(body, 'openIdConnectUrl', `${path}.oidc`, 'A2A_INVALID_AGENT_CARD')
      const scheme: A2aOpenIdConnectSecurityScheme = {
        openIdConnectUrl,
        ...description !== undefined ? { description } : {},
      }
      return { openIdConnectSecurityScheme: scheme }
    }
    case 'mtlsSecurityScheme': {
      const scheme: A2aMutualTlsSecurityScheme = description === undefined ? {} : { description }
      return { mtlsSecurityScheme: scheme }
    }
  }
}

function scopeMap(input: unknown, path: string): Readonly<Record<string, string>> {
  if (!isRecord(input)) invalid('A2A_INVALID_AGENT_CARD', path, 'must be an object')
  const scopes: Record<string, string> = {}
  for (const [name, description] of Object.entries(input)) {
    if (!isString(description)) invalid('A2A_INVALID_AGENT_CARD', path, `"${name}" must be a string`)
    scopes[name] = description
  }
  return scopes
}

function parseOAuthFlows(input: Record<string, unknown>, path: string): A2aOAuthFlows {
  const kinds = ['authorizationCode', 'clientCredentials', 'deviceCode'] as const
  const kind = pickOneof(input, kinds, path, 'A2A_INVALID_AGENT_CARD')
  const body = input[kind]
  if (!isRecord(body)) invalid('A2A_INVALID_AGENT_CARD', path, `"${kind}" must be an object`)
  switch (kind) {
    case 'authorizationCode': {
      const authorizationUrl = requiredString(body, 'authorizationUrl', `${path}.authorizationCode`, 'A2A_INVALID_AGENT_CARD')
      const tokenUrl = requiredString(body, 'tokenUrl', `${path}.authorizationCode`, 'A2A_INVALID_AGENT_CARD')
      const refreshUrl = fieldString(body, 'refreshUrl', `${path}.authorizationCode`, 'A2A_INVALID_AGENT_CARD')
      const pkceRequired = fieldBoolean(body, 'pkceRequired', `${path}.authorizationCode`, 'A2A_INVALID_AGENT_CARD')
      const flow: A2aAuthorizationCodeOAuthFlow = {
        authorizationUrl,
        tokenUrl,
        scopes: scopeMap(body.scopes, `${path}.authorizationCode.scopes`),
        ...refreshUrl !== undefined ? { refreshUrl } : {},
        ...pkceRequired !== undefined ? { pkceRequired } : {},
      }
      return { authorizationCode: flow }
    }
    case 'clientCredentials': {
      const tokenUrl = requiredString(body, 'tokenUrl', `${path}.clientCredentials`, 'A2A_INVALID_AGENT_CARD')
      const refreshUrl = fieldString(body, 'refreshUrl', `${path}.clientCredentials`, 'A2A_INVALID_AGENT_CARD')
      const flow: A2aClientCredentialsOAuthFlow = {
        tokenUrl,
        scopes: scopeMap(body.scopes, `${path}.clientCredentials.scopes`),
        ...refreshUrl !== undefined ? { refreshUrl } : {},
      }
      return { clientCredentials: flow }
    }
    case 'deviceCode': {
      const deviceAuthorizationUrl = requiredString(body, 'deviceAuthorizationUrl', `${path}.deviceCode`, 'A2A_INVALID_AGENT_CARD')
      const tokenUrl = requiredString(body, 'tokenUrl', `${path}.deviceCode`, 'A2A_INVALID_AGENT_CARD')
      const refreshUrl = fieldString(body, 'refreshUrl', `${path}.deviceCode`, 'A2A_INVALID_AGENT_CARD')
      const flow: A2aDeviceCodeOAuthFlow = {
        deviceAuthorizationUrl,
        tokenUrl,
        scopes: scopeMap(body.scopes, `${path}.deviceCode.scopes`),
        ...refreshUrl !== undefined ? { refreshUrl } : {},
      }
      return { deviceCode: flow }
    }
  }
}

function parseAgentExtension(input: unknown, path: string): A2aAgentExtension {
  if (!isRecord(input)) invalid('A2A_INVALID_AGENT_CARD', path, 'must be an object')
  const uri = requiredString(input, 'uri', path, 'A2A_INVALID_AGENT_CARD')
  const description = fieldString(input, 'description', path, 'A2A_INVALID_AGENT_CARD')
  const required = fieldBoolean(input, 'required', path, 'A2A_INVALID_AGENT_CARD')
  const params = fieldRecord(input, 'params', path, 'A2A_INVALID_AGENT_CARD')
  return {
    uri,
    ...description !== undefined ? { description } : {},
    ...required !== undefined ? { required } : {},
    ...params !== undefined ? { params } : {},
  }
}

function parseAgentCapabilities(input: unknown, path: string): A2aAgentCapabilities {
  if (!isRecord(input)) invalid('A2A_INVALID_AGENT_CARD', path, 'must be an object')
  const streaming = fieldBoolean(input, 'streaming', path, 'A2A_INVALID_AGENT_CARD')
  const pushNotifications = fieldBoolean(input, 'pushNotifications', path, 'A2A_INVALID_AGENT_CARD')
  const extendedAgentCard = fieldBoolean(input, 'extendedAgentCard', path, 'A2A_INVALID_AGENT_CARD')
  const extensions = input.extensions
  return {
    ...streaming !== undefined ? { streaming } : {},
    ...pushNotifications !== undefined ? { pushNotifications } : {},
    ...extendedAgentCard !== undefined ? { extendedAgentCard } : {},
    ...extensions !== undefined ? {
      extensions: (Array.isArray(extensions)
        ? extensions.map((extension, index) => parseAgentExtension(extension, `${path}.extensions[${index}]`))
        : invalid('A2A_INVALID_AGENT_CARD', path, '"extensions" must be an array')),
    } : {},
  }
}

function parseAgentSkill(input: unknown, path: string): A2aAgentSkill {
  if (!isRecord(input)) invalid('A2A_INVALID_AGENT_CARD', path, 'must be an object')
  const id = requiredString(input, 'id', path, 'A2A_INVALID_AGENT_CARD')
  const name = requiredString(input, 'name', path, 'A2A_INVALID_AGENT_CARD')
  const description = requiredString(input, 'description', path, 'A2A_INVALID_AGENT_CARD')
  const tags = stringArray(input, 'tags', path, 'A2A_INVALID_AGENT_CARD')
  const examples = optionalStringArray(input, 'examples', path, 'A2A_INVALID_AGENT_CARD')
  const inputModes = optionalStringArray(input, 'inputModes', path, 'A2A_INVALID_AGENT_CARD')
  const outputModes = optionalStringArray(input, 'outputModes', path, 'A2A_INVALID_AGENT_CARD')
  const securityRequirements = input.securityRequirements
  return {
    id,
    name,
    description,
    tags,
    ...examples !== undefined ? { examples } : {},
    ...inputModes !== undefined ? { inputModes } : {},
    ...outputModes !== undefined ? { outputModes } : {},
    ...securityRequirements !== undefined ? {
      securityRequirements: (Array.isArray(securityRequirements)
        ? securityRequirements.map((requirement, index) => (
          parseSecurityRequirement(requirement, `${path}.securityRequirements[${index}]`)
        ))
        : invalid('A2A_INVALID_AGENT_CARD', path, '"securityRequirements" must be an array')),
    } : {},
  }
}

function parseAgentInterface(input: unknown, path: string): A2aAgentInterface {
  if (!isRecord(input)) invalid('A2A_INVALID_AGENT_CARD', path, 'must be an object')
  const url = requiredString(input, 'url', path, 'A2A_INVALID_AGENT_CARD')
  const protocolBinding = requiredString(input, 'protocolBinding', path, 'A2A_INVALID_AGENT_CARD')
  const protocolVersion = requiredString(input, 'protocolVersion', path, 'A2A_INVALID_AGENT_CARD')
  const tenant = fieldString(input, 'tenant', path, 'A2A_INVALID_AGENT_CARD')
  return {
    url,
    protocolBinding,
    protocolVersion,
    ...tenant !== undefined ? { tenant } : {},
  }
}

function parseAgentProvider(input: unknown, path: string): A2aAgentProvider {
  if (!isRecord(input)) invalid('A2A_INVALID_AGENT_CARD', path, 'must be an object')
  const url = requiredString(input, 'url', path, 'A2A_INVALID_AGENT_CARD')
  const organization = requiredString(input, 'organization', path, 'A2A_INVALID_AGENT_CARD')
  return { url, organization }
}

/** Parse an agent card. Required fields follow the proto `field_behavior` REQUIRED marks; unknown fields are ignored.
 * @param input - unknown JSON from the wire.
 * @param path - dotted field path used in failure messages; defaults to the canonical shape name.
 * @returns the typed agent card.
 * @throws {@link A2aError} `A2A_INVALID_AGENT_CARD` on malformed input.
 */
export function parseAgentCard(input: unknown, path = 'agentCard'): A2aAgentCard {
  if (!isRecord(input)) invalid('A2A_INVALID_AGENT_CARD', path, 'must be an object')
  const name = requiredString(input, 'name', path, 'A2A_INVALID_AGENT_CARD')
  const description = requiredString(input, 'description', path, 'A2A_INVALID_AGENT_CARD')
  const version = requiredString(input, 'version', path, 'A2A_INVALID_AGENT_CARD')
  if (!Array.isArray(input.supportedInterfaces) || input.supportedInterfaces.length === 0) {
    invalid('A2A_INVALID_AGENT_CARD', path, '"supportedInterfaces" must be a non-empty array')
  }
  const supportedInterfaces = input.supportedInterfaces.map((iface, index) => (
    parseAgentInterface(iface, `${path}.supportedInterfaces[${index}]`)
  ))
  const defaultInputModes = stringArray(input, 'defaultInputModes', path, 'A2A_INVALID_AGENT_CARD')
  const defaultOutputModes = stringArray(input, 'defaultOutputModes', path, 'A2A_INVALID_AGENT_CARD')
  if (!Array.isArray(input.skills)) invalid('A2A_INVALID_AGENT_CARD', path, '"skills" must be an array')
  const skills = input.skills.map((skill, index) => parseAgentSkill(skill, `${path}.skills[${index}]`))
  const capabilitiesValue = input.capabilities
  if (capabilitiesValue === undefined) invalid('A2A_INVALID_AGENT_CARD', path, 'missing required "capabilities"')
  const capabilities = parseAgentCapabilities(capabilitiesValue, `${path}.capabilities`)
  const documentationUrl = fieldString(input, 'documentationUrl', path, 'A2A_INVALID_AGENT_CARD')
  const iconUrl = fieldString(input, 'iconUrl', path, 'A2A_INVALID_AGENT_CARD')
  const provider = input.provider
  const securitySchemesValue = input.securitySchemes
  const securityRequirementsValue = input.securityRequirements
  const signaturesValue = input.signatures
  return {
    name,
    description,
    supportedInterfaces,
    version,
    capabilities,
    defaultInputModes,
    defaultOutputModes,
    skills,
    ...documentationUrl !== undefined ? { documentationUrl } : {},
    ...iconUrl !== undefined ? { iconUrl } : {},
    ...provider !== undefined ? { provider: parseAgentProvider(provider, `${path}.provider`) } : {},
    ...securitySchemesValue !== undefined ? {
      securitySchemes: (isRecord(securitySchemesValue)
        ? Object.fromEntries(Object.entries(securitySchemesValue).map(([schemeName, scheme]) => [
          schemeName,
          parseSecurityScheme(scheme, `${path}.securitySchemes.${schemeName}`),
        ]))
        : invalid('A2A_INVALID_AGENT_CARD', path, '"securitySchemes" must be an object')),
    } : {},
    ...securityRequirementsValue !== undefined ? {
      securityRequirements: (Array.isArray(securityRequirementsValue)
        ? securityRequirementsValue.map((requirement, index) => (
          parseSecurityRequirement(requirement, `${path}.securityRequirements[${index}]`)
        ))
        : invalid('A2A_INVALID_AGENT_CARD', path, '"securityRequirements" must be an array')),
    } : {},
    ...signaturesValue !== undefined ? {
      signatures: (Array.isArray(signaturesValue)
        ? signaturesValue.map((signature, index) => {
          const signaturePath = `${path}.signatures[${index}]`
          if (!isRecord(signature)) invalid('A2A_INVALID_AGENT_CARD', signaturePath, 'must be an object')
          const protectedHeader = requiredString(signature, 'protected', signaturePath, 'A2A_INVALID_AGENT_CARD')
          const signatureValue = requiredString(signature, 'signature', signaturePath, 'A2A_INVALID_AGENT_CARD')
          const header = fieldRecord(signature, 'header', signaturePath, 'A2A_INVALID_AGENT_CARD')
          return {
            protected: protectedHeader,
            signature: signatureValue,
            ...header !== undefined ? { header } : {},
          }
        })
        : invalid('A2A_INVALID_AGENT_CARD', path, '"signatures" must be an array')),
    } : {},
  }
}

/** Parse a JSON-RPC envelope (request, success, or error). Requests require a
 * string or number id and object params; responses carry `result` or `error`
 * (never both), with an optional `null` id on error responses.
 * @param input - unknown JSON from the wire.
 * @returns the typed JSON-RPC message.
 * @throws {@link A2aError} `A2A_INVALID_JSONRPC` on malformed input.
 */
export function parseJsonRpcMessage(input: unknown): A2aJsonRpcMessage {
  if (!isRecord(input)) invalid('A2A_INVALID_JSONRPC', 'jsonrpc', 'must be an object')
  if (input.jsonrpc !== '2.0') invalid('A2A_INVALID_JSONRPC', 'jsonrpc', '"jsonrpc" must be "2.0"')
  if (input.method !== undefined) {
    if (!isString(input.method) || input.method.length === 0) {
      invalid('A2A_INVALID_JSONRPC', 'jsonrpc', '"method" must be a non-empty string')
    }
    if (input.id === undefined || (!isString(input.id) && !isNumber(input.id))) {
      invalid('A2A_INVALID_JSONRPC', 'jsonrpc', '"id" must be a string or number')
    }
    if (input.params !== undefined && !isRecord(input.params)) {
      invalid('A2A_INVALID_JSONRPC', 'jsonrpc', '"params" must be an object')
    }
    const request: A2aJsonRpcRequestMessage = {
      jsonrpc: '2.0',
      id: input.id,
      method: input.method,
      params: input.params,
    }
    return request
  }
  if (input.id !== undefined && input.id !== null && !isString(input.id) && !isNumber(input.id)) {
    invalid('A2A_INVALID_JSONRPC', 'jsonrpc', '"id" must be a string, number, or null')
  }
  if (input.result !== undefined && input.error !== undefined) {
    invalid('A2A_INVALID_JSONRPC', 'jsonrpc', 'a response must not carry both "result" and "error"')
  }
  if (input.result !== undefined) {
    const response: A2aJsonRpcSuccessResponse = {
      jsonrpc: '2.0',
      id: input.id ?? null,
      result: input.result,
    }
    return response
  }
  if (input.error === undefined) {
    invalid('A2A_INVALID_JSONRPC', 'jsonrpc', 'must be a request (method) or response (result/error)')
  }
  if (!isRecord(input.error)) invalid('A2A_INVALID_JSONRPC', 'jsonrpc', '"error" must be an object')
  const code = input.error.code
  const message = input.error.message
  if (!isNumber(code) || !isString(message)) {
    invalid('A2A_INVALID_JSONRPC', 'jsonrpc', '"error" must carry a numeric "code" and string "message"')
  }
  const data = input.error.data
  if (data !== undefined && !Array.isArray(data)) invalid('A2A_INVALID_JSONRPC', 'jsonrpc', '"error.data" must be an array')
  const errorResponse: A2aJsonRpcErrorResponse = {
    jsonrpc: '2.0',
    id: input.id ?? null,
    error: {
      code,
      message,
      ...data !== undefined ? { data } : {},
    },
  }
  return errorResponse
}

/**
 * Build a JSON-RPC request envelope.
 * @param id - the request correlation id.
 * @param method - the PascalCase A2A method name.
 * @param params - the method-specific parameter object.
 * @returns the request envelope.
 */
export function serializeJsonRpcRequest(id: number | string, method: string, params: unknown): A2aJsonRpcRequestMessage {
  return { jsonrpc: '2.0', id, method, params }
}

/**
 * Build a JSON-RPC success envelope.
 * @param id - the correlated request id.
 * @param result - the method result.
 * @returns the success envelope.
 */
export function serializeJsonRpcSuccess(id: number | string, result: unknown): A2aJsonRpcSuccessResponse {
  return { jsonrpc: '2.0', id, result }
}

/**
 * Build a JSON-RPC error envelope.
 * @param id - the correlated request id, or `null` when the request was not parseable.
 * @param code - the numeric JSON-RPC or A2A error code.
 * @param message - the human-readable error message.
 * @param data - optional structured error details (`@type`-carrying objects).
 * @returns the error envelope.
 */
export function serializeJsonRpcError(
  id: number | string | null,
  code: number,
  message: string,
  data?: readonly unknown[],
): A2aJsonRpcErrorResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...data !== undefined ? { data } : {},
    },
  }
}

/**
 * Read the DSH extension block from a metadata object. The block lives under
 * `DSH_EXTENSION_URI` (spec §4.6.2). Absence — or a block without a string
 * `protocolVersion` — yields `undefined`, keeping standard peers and older DSH
 * peers interoperable; a present block with malformed optional fields throws
 * {@link A2aError} `A2A_INVALID_PAYLOAD` because a DSH peer sent it.
 * @param metadata - a message, task, or artifact metadata object.
 * @returns the parsed DSH extension block, or `undefined` when not applicable.
 */
export function parseDshExtension(metadata: unknown): DshExtension | undefined {
  if (!isRecord(metadata)) return undefined
  const block = metadata[DSH_EXTENSION_URI]
  if (!isRecord(block)) return undefined
  const protocolVersion = block.protocolVersion
  if (!isString(protocolVersion)) return undefined
  const workspaceId = fieldString(block, 'workspaceId', 'dshExtension', 'A2A_INVALID_PAYLOAD')
  const sessionId = fieldString(block, 'sessionId', 'dshExtension', 'A2A_INVALID_PAYLOAD')
  const agentId = fieldString(block, 'agentId', 'dshExtension', 'A2A_INVALID_PAYLOAD')
  return {
    protocolVersion,
    ...workspaceId !== undefined ? { workspaceId } : {},
    ...sessionId !== undefined ? { sessionId } : {},
    ...agentId !== undefined ? { agentId } : {},
  }
}
