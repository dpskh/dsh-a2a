import { describe, expect, it } from 'vitest'
import {
  A2aContextId,
  parseDeleteTaskPushNotificationConfigRequest,
  parseGetTaskPushNotificationConfigRequest,
  parseListTaskPushNotificationConfigsRequest,
  parseListTaskPushNotificationConfigsResponse,
  parseTaskPushNotificationConfig,
  A2aMessageId,
  A2aTaskId,
  DSH_EXTENSION_URI,
  a2aErrorNameForCode,
  parseAgentCard,
  parseArtifact,
  parseCancelTaskRequest,
  parseDshExtension,
  parseGetTaskRequest,
  parseJsonRpcMessage,
  parseMessage,
  parsePart,
  parseSendMessageRequest,
  parseSendMessageResponse,
  parseStreamResponse,
  parseSubscribeToTaskRequest,
  parseTask,
  parseTaskArtifactUpdateEvent,
  parseTaskStatus,
  parseTaskStatusUpdateEvent,
  serializeJsonRpcError,
  serializeJsonRpcRequest,
  serializeJsonRpcSuccess,
} from '../src/index.ts'

/** Assert that a synchronous parse throws the expected a2a code. */
function expectCode(fn: () => unknown, code: string): void {
  expect(fn).toThrow(expect.objectContaining({ code }))
}

describe('a2aErrorNameForCode', () => {
  it('maps A2A-specific codes to their error names', () => {
    expect(a2aErrorNameForCode(-32001)).toBe('TaskNotFoundError')
    expect(a2aErrorNameForCode(-32002)).toBe('TaskNotCancelableError')
    expect(a2aErrorNameForCode(-32003)).toBe('PushNotificationNotSupportedError')
    expect(a2aErrorNameForCode(-32004)).toBe('UnsupportedOperationError')
    expect(a2aErrorNameForCode(-32005)).toBe('ContentTypeNotSupportedError')
    expect(a2aErrorNameForCode(-32006)).toBe('InvalidAgentResponseError')
    expect(a2aErrorNameForCode(-32007)).toBe('ExtendedAgentCardNotConfiguredError')
    expect(a2aErrorNameForCode(-32008)).toBe('ExtensionSupportRequiredError')
    expect(a2aErrorNameForCode(-32009)).toBe('VersionNotSupportedError')
  })

  it('returns undefined for standard and unknown codes', () => {
    expect(a2aErrorNameForCode(-32700)).toBeUndefined()
    expect(a2aErrorNameForCode(-1)).toBeUndefined()
  })
})

describe('parseTaskStatus', () => {
  it('parses a minimal status', () => {
    expect(parseTaskStatus({ state: 'TASK_STATE_WORKING' })).toEqual({ state: 'TASK_STATE_WORKING' })
  })

  it('parses a status with a message and timestamp', () => {
    const status = parseTaskStatus({
      state: 'TASK_STATE_INPUT_REQUIRED',
      message: { messageId: 'm1', role: 'ROLE_AGENT', parts: [{ text: 'more?' }] },
      timestamp: '2026-01-01T00:00:00Z',
    })
    expect(status.state).toBe('TASK_STATE_INPUT_REQUIRED')
    expect(status.message?.messageId).toBe(A2aMessageId('m1'))
    expect(status.timestamp).toBe('2026-01-01T00:00:00Z')
  })

  it('rejects malformed statuses', () => {
    expectCode(() => parseTaskStatus('nope'), 'A2A_INVALID_TASK')
    expectCode(() => parseTaskStatus({}), 'A2A_INVALID_TASK')
    expectCode(() => parseTaskStatus({ state: 42 }), 'A2A_INVALID_TASK')
    expectCode(() => parseTaskStatus({ state: 'PAUSED' }), 'A2A_INVALID_TASK')
    expectCode(() => parseTaskStatus({ state: 'TASK_STATE_WORKING', timestamp: 1 }), 'A2A_INVALID_TASK')
    expectCode(() => parseTaskStatus({ state: 'TASK_STATE_WORKING', message: { messageId: 1 } }), 'A2A_INVALID_MESSAGE')
  })
})

describe('parsePart', () => {
  it('parses each content kind', () => {
    expect(parsePart({ text: 'hi' })).toEqual({ text: 'hi' })
    expect(parsePart({ raw: 'aGk=' })).toEqual({ raw: 'aGk=' })
    expect(parsePart({ url: 'https://example.com/f' })).toEqual({ url: 'https://example.com/f' })
    expect(parsePart({ data: { answer: 42 } })).toEqual({ data: { answer: 42 } })
    expect(parsePart({ data: null })).toEqual({ data: null })
  })

  it('parses a fully decorated file part', () => {
    expect(parsePart({ raw: 'aGk=', filename: 'hi.txt', mediaType: 'text/plain', metadata: { x: 1 } }))
      .toEqual({ raw: 'aGk=', filename: 'hi.txt', mediaType: 'text/plain', metadata: { x: 1 } })
  })

  it('rejects malformed parts', () => {
    expectCode(() => parsePart('x'), 'A2A_INVALID_MESSAGE')
    expectCode(() => parsePart({}), 'A2A_INVALID_MESSAGE')
    expectCode(() => parsePart({ text: 'a', url: 'b' }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parsePart({ text: 42 }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parsePart({ raw: 42 }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parsePart({ text: 'a', metadata: [] }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parsePart({ text: 'a', filename: 1 }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parsePart({ text: 'a', mediaType: 1 }), 'A2A_INVALID_MESSAGE')
  })
})

describe('parseMessage', () => {
  const valid = () => ({
    messageId: 'm1',
    role: 'ROLE_USER',
    parts: [{ text: 'hi' }],
  })

  it('parses a minimal message', () => {
    const message = parseMessage(valid())
    expect(message.messageId).toBe(A2aMessageId('m1'))
    expect(message.role).toBe('ROLE_USER')
    expect(message.parts).toEqual([{ text: 'hi' }])
  })

  it('parses a fully decorated message', () => {
    const message = parseMessage({
      ...valid(),
      contextId: 'ctx-1',
      taskId: 'task-1',
      metadata: { note: 'n' },
      extensions: ['https://deepseek.com/a2a/extensions/dsh/v1'],
      referenceTaskIds: ['task-0'],
    })
    expect(message.contextId).toBe(A2aContextId('ctx-1'))
    expect(message.taskId).toBe(A2aTaskId('task-1'))
    expect(message.metadata).toEqual({ note: 'n' })
    expect(message.extensions).toEqual(['https://deepseek.com/a2a/extensions/dsh/v1'])
    expect(message.referenceTaskIds).toEqual([A2aTaskId('task-0')])
  })

  it('rejects malformed messages', () => {
    expectCode(() => parseMessage('x'), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseMessage({}), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseMessage({ ...valid(), messageId: 1 }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseMessage({ ...valid(), role: 'admin' }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseMessage({ ...valid(), parts: [] }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseMessage({ ...valid(), parts: 'x' }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseMessage({ ...valid(), parts: [{}] }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseMessage({ ...valid(), contextId: 1 }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseMessage({ ...valid(), taskId: 1 }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseMessage({ ...valid(), metadata: 1 }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseMessage({ ...valid(), extensions: 'x' }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseMessage({ ...valid(), extensions: [1] }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseMessage({ ...valid(), referenceTaskIds: [1] }), 'A2A_INVALID_MESSAGE')
  })
})

describe('parseArtifact', () => {
  const valid = () => ({ artifactId: 'a1', parts: [{ text: 'result' }] })

  it('parses a minimal and a decorated artifact', () => {
    const artifact = parseArtifact(valid())
    expect(artifact.artifactId).toBe('a1')
    expect(artifact.parts).toEqual([{ text: 'result' }])

    const decorated = parseArtifact({
      ...valid(),
      name: 'Report',
      description: 'd',
      metadata: { k: 'v' },
      extensions: ['https://deepseek.com/a2a/extensions/dsh/v1'],
    })
    expect(decorated.name).toBe('Report')
    expect(decorated.description).toBe('d')
    expect(decorated.metadata).toEqual({ k: 'v' })
    expect(decorated.extensions).toEqual(['https://deepseek.com/a2a/extensions/dsh/v1'])
  })

  it('rejects malformed artifacts', () => {
    expectCode(() => parseArtifact('x'), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseArtifact({}), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseArtifact({ artifactId: 'a1' }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseArtifact({ artifactId: 'a1', parts: [] }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseArtifact({ ...valid(), parts: [{}] }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseArtifact({ ...valid(), name: 1 }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseArtifact({ ...valid(), metadata: 1 }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseArtifact({ ...valid(), extensions: 'x' }), 'A2A_INVALID_MESSAGE')
  })
})

describe('parseTask', () => {
  const valid = () => ({ id: 'task-1', status: { state: 'TASK_STATE_WORKING' } })

  it('parses a minimal task', () => {
    const task = parseTask(valid())
    expect(task.id).toBe(A2aTaskId('task-1'))
    expect(task.status.state).toBe('TASK_STATE_WORKING')
  })

  it('parses a fully decorated task', () => {
    const task = parseTask({
      ...valid(),
      contextId: 'ctx-1',
      metadata: { k: 'v' },
      artifacts: [{ artifactId: 'a1', parts: [{ text: 'out' }] }],
      history: [{ messageId: 'm1', role: 'ROLE_AGENT', parts: [{ text: 'thinking' }] }],
    })
    expect(task.contextId).toBe(A2aContextId('ctx-1'))
    expect(task.metadata).toEqual({ k: 'v' })
    expect(task.artifacts?.[0]?.artifactId).toBe('a1')
    expect(task.history?.[0]?.messageId).toBe(A2aMessageId('m1'))
  })

  it('rejects malformed tasks', () => {
    expectCode(() => parseTask('x'), 'A2A_INVALID_TASK')
    expectCode(() => parseTask({}), 'A2A_INVALID_TASK')
    expectCode(() => parseTask({ id: 1, status: { state: 'TASK_STATE_WORKING' } }), 'A2A_INVALID_TASK')
    expectCode(() => parseTask({ id: 't1' }), 'A2A_INVALID_TASK')
    expectCode(() => parseTask({ ...valid(), status: 'x' }), 'A2A_INVALID_TASK')
    expectCode(() => parseTask({ ...valid(), status: { state: 'NOPE' } }), 'A2A_INVALID_TASK')
    expectCode(() => parseTask({ ...valid(), contextId: 1 }), 'A2A_INVALID_TASK')
    expectCode(() => parseTask({ ...valid(), artifacts: 'x' }), 'A2A_INVALID_TASK')
    expectCode(() => parseTask({ ...valid(), artifacts: [{}] }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseTask({ ...valid(), history: 'x' }), 'A2A_INVALID_TASK')
    expectCode(() => parseTask({ ...valid(), history: [{}] }), 'A2A_INVALID_MESSAGE')
  })
})

describe('parseTaskStatusUpdateEvent', () => {
  const valid = () => ({
    taskId: 'task-1',
    contextId: 'ctx-1',
    status: { state: 'TASK_STATE_COMPLETED' },
  })

  it('parses a valid status update, with and without metadata', () => {
    const bare = parseTaskStatusUpdateEvent(valid())
    expect(bare.status.state).toBe('TASK_STATE_COMPLETED')
    expect(bare.metadata).toBeUndefined()

    const event = parseTaskStatusUpdateEvent({ ...valid(), metadata: { k: 'v' } })
    expect(event.taskId).toBe(A2aTaskId('task-1'))
    expect(event.contextId).toBe(A2aContextId('ctx-1'))
    expect(event.status.state).toBe('TASK_STATE_COMPLETED')
    expect(event.metadata).toEqual({ k: 'v' })
  })

  it('rejects malformed status updates', () => {
    expectCode(() => parseTaskStatusUpdateEvent('x'), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseTaskStatusUpdateEvent({}), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseTaskStatusUpdateEvent({ ...valid(), taskId: 1 }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseTaskStatusUpdateEvent({ ...valid(), contextId: 1 }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseTaskStatusUpdateEvent({ ...valid(), status: 'x' }), 'A2A_INVALID_TASK')
    expectCode(() => parseTaskStatusUpdateEvent({ taskId: 'task-1', contextId: 'ctx-1' }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseTaskStatusUpdateEvent({ ...valid(), metadata: 1 }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseTaskStatusUpdateEvent({ ...valid(), status: {} }), 'A2A_INVALID_TASK')
  })
})

describe('parseTaskArtifactUpdateEvent', () => {
  const valid = () => ({
    taskId: 'task-1',
    contextId: 'ctx-1',
    artifact: { artifactId: 'a1', parts: [{ text: 'chunk' }] },
  })

  it('parses a valid artifact update with append flags and metadata', () => {
    const event = parseTaskArtifactUpdateEvent({ ...valid(), append: true, lastChunk: false, metadata: { k: 'v' } })
    expect(event.taskId).toBe(A2aTaskId('task-1'))
    expect(event.artifact.artifactId).toBe('a1')
    expect(event.append).toBe(true)
    expect(event.lastChunk).toBe(false)
    expect(event.metadata).toEqual({ k: 'v' })
  })

  it('rejects malformed artifact updates', () => {
    expectCode(() => parseTaskArtifactUpdateEvent('x'), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseTaskArtifactUpdateEvent({}), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseTaskArtifactUpdateEvent({ ...valid(), taskId: 1 }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseTaskArtifactUpdateEvent({ ...valid(), contextId: 1 }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseTaskArtifactUpdateEvent({ ...valid(), artifact: 'x' }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseTaskArtifactUpdateEvent({ taskId: 'task-1', contextId: 'ctx-1' }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseTaskArtifactUpdateEvent({ ...valid(), append: 1 }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseTaskArtifactUpdateEvent({ ...valid(), lastChunk: 1 }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseTaskArtifactUpdateEvent({ ...valid(), artifact: {} }), 'A2A_INVALID_MESSAGE')
  })
})

describe('parseStreamResponse', () => {
  it('parses each payload arm', () => {
    const task = parseStreamResponse({ task: { id: 't1', status: { state: 'TASK_STATE_WORKING' } } })
    expect(task).toMatchObject({ task: { id: A2aTaskId('t1') } })

    const message = parseStreamResponse({ message: { messageId: 'm1', role: 'ROLE_AGENT', parts: [{ text: 'hi' }] } })
    expect('message' in message).toBe(true)

    const statusUpdate = parseStreamResponse({
      statusUpdate: { taskId: 't1', contextId: 'c1', status: { state: 'TASK_STATE_COMPLETED' } },
    })
    expect('statusUpdate' in statusUpdate).toBe(true)

    const artifactUpdate = parseStreamResponse({
      artifactUpdate: { taskId: 't1', contextId: 'c1', artifact: { artifactId: 'a1', parts: [{ text: 'x' }] } },
    })
    expect('artifactUpdate' in artifactUpdate).toBe(true)
  })

  it('rejects malformed stream responses', () => {
    expectCode(() => parseStreamResponse('x'), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseStreamResponse({}), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseStreamResponse({ task: {}, message: {} }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseStreamResponse({ task: {} }), 'A2A_INVALID_TASK')
    expectCode(() => parseStreamResponse({ statusUpdate: {} }), 'A2A_INVALID_PAYLOAD')
  })
})

describe('parseSendMessageResponse', () => {
  it('parses both payload arms', () => {
    const task = parseSendMessageResponse({ task: { id: 't1', status: { state: 'TASK_STATE_COMPLETED' } } })
    expect('task' in task).toBe(true)
    const message = parseSendMessageResponse({ message: { messageId: 'm1', role: 'ROLE_AGENT', parts: [{ text: 'hi' }] } })
    expect('message' in message).toBe(true)
  })

  it('rejects malformed responses', () => {
    expectCode(() => parseSendMessageResponse('x'), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseSendMessageResponse({}), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseSendMessageResponse({ task: {} }), 'A2A_INVALID_TASK')
    expectCode(() => parseSendMessageResponse({ message: {} }), 'A2A_INVALID_MESSAGE')
  })
})

describe('parseSendMessageRequest', () => {
  const valid = () => ({ message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'hi' }] } })

  it('parses a minimal request', () => {
    const request = parseSendMessageRequest(valid())
    expect(request.message.messageId).toBe(A2aMessageId('m1'))
  })

  it('parses a request with tenant, metadata, and full configuration', () => {
    const request = parseSendMessageRequest({
      ...valid(),
      tenant: 't1',
      metadata: { k: 'v' },
      configuration: {
        acceptedOutputModes: ['text/plain'],
        historyLength: 5,
        returnImmediately: true,
        taskPushNotificationConfig: {
          url: 'https://webhook.example/h',
          tenant: 't1',
          id: 'cfg-1',
          taskId: 'task-1',
          token: 'tok',
          authentication: { scheme: 'Bearer', credentials: 'abc' },
        },
      },
    })
    expect(request.tenant).toBe('t1')
    expect(request.metadata).toEqual({ k: 'v' })
    expect(request.configuration?.acceptedOutputModes).toEqual(['text/plain'])
    expect(request.configuration?.historyLength).toBe(5)
    expect(request.configuration?.returnImmediately).toBe(true)
    expect(request.configuration?.taskPushNotificationConfig?.url).toBe('https://webhook.example/h')
    expect(request.configuration?.taskPushNotificationConfig?.taskId).toBe(A2aTaskId('task-1'))
    expect(request.configuration?.taskPushNotificationConfig?.authentication?.credentials).toBe('abc')
  })

  it('rejects malformed requests', () => {
    expectCode(() => parseSendMessageRequest('x'), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseSendMessageRequest({}), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseSendMessageRequest({ message: {} }), 'A2A_INVALID_MESSAGE')
    expectCode(() => parseSendMessageRequest({ ...valid(), tenant: 1 }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseSendMessageRequest({ ...valid(), metadata: 1 }), 'A2A_INVALID_PAYLOAD')
    const configOnly = parseSendMessageRequest({ ...valid(), configuration: { historyLength: 1 } })
    expect(configOnly.configuration?.historyLength).toBe(1)

    const noAuth = parseSendMessageRequest({
      ...valid(),
      configuration: { taskPushNotificationConfig: { url: 'https://webhook.example/h2' } },
    })
    expect(noAuth.configuration?.taskPushNotificationConfig?.authentication).toBeUndefined()

    const schemeOnlyAuth = parseSendMessageRequest({
      ...valid(),
      configuration: { taskPushNotificationConfig: { url: 'https://webhook.example/h3', authentication: { scheme: 'Bearer' } } },
    })
    expect(schemeOnlyAuth.configuration?.taskPushNotificationConfig?.authentication).toEqual({ scheme: 'Bearer' })

    expectCode(() => parseSendMessageRequest({ ...valid(), configuration: 'x' }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseSendMessageRequest({ ...valid(), configuration: { acceptedOutputModes: 'x' } }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseSendMessageRequest({ ...valid(), configuration: { acceptedOutputModes: [1] } }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseSendMessageRequest({ ...valid(), configuration: { historyLength: 'x' } }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseSendMessageRequest({ ...valid(), configuration: { returnImmediately: 'x' } }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseSendMessageRequest({ ...valid(), configuration: { taskPushNotificationConfig: 'x' } }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseSendMessageRequest({ ...valid(), configuration: { taskPushNotificationConfig: {} } }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseSendMessageRequest({ ...valid(), configuration: { taskPushNotificationConfig: { url: 1 } } }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseSendMessageRequest({
      ...valid(),
      configuration: { taskPushNotificationConfig: { url: 'https://h', authentication: 'x' } },
    }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseSendMessageRequest({
      ...valid(),
      configuration: { taskPushNotificationConfig: { url: 'https://h', authentication: {} } },
    }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseSendMessageRequest({
      ...valid(),
      configuration: { taskPushNotificationConfig: { url: 'https://h', authentication: { scheme: 1 } } },
    }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseSendMessageRequest({
      ...valid(),
      configuration: { taskPushNotificationConfig: { url: 'https://h', authentication: { scheme: 'Bearer', credentials: 1 } } },
    }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseSendMessageRequest({
      ...valid(),
      configuration: { taskPushNotificationConfig: { url: 'https://h', taskId: 1 } },
    }), 'A2A_INVALID_PAYLOAD')
  })
})

describe('parseGetTaskRequest', () => {
  it('parses a valid request', () => {
    const request = parseGetTaskRequest({ id: 't1', tenant: 'x', historyLength: 3 })
    expect(request.id).toBe(A2aTaskId('t1'))
    expect(request.tenant).toBe('x')
    expect(request.historyLength).toBe(3)

    const minimal = parseGetTaskRequest({ id: 't2' })
    expect(minimal.historyLength).toBeUndefined()
  })

  it('rejects malformed requests', () => {
    expectCode(() => parseGetTaskRequest('x'), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseGetTaskRequest({}), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseGetTaskRequest({ id: 1 }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseGetTaskRequest({ id: 't1', historyLength: 'x' }), 'A2A_INVALID_PAYLOAD')
  })
})

describe('parseCancelTaskRequest', () => {
  it('parses a valid request', () => {
    const request = parseCancelTaskRequest({ id: 't1', tenant: 'x', metadata: { why: 'stop' } })
    expect(request.id).toBe(A2aTaskId('t1'))
    expect(request.metadata).toEqual({ why: 'stop' })

    const minimal = parseCancelTaskRequest({ id: 't2' })
    expect(minimal.metadata).toBeUndefined()
  })

  it('rejects malformed requests', () => {
    expectCode(() => parseCancelTaskRequest('x'), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseCancelTaskRequest({}), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseCancelTaskRequest({ id: 1 }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseCancelTaskRequest({ id: 't1', metadata: 1 }), 'A2A_INVALID_PAYLOAD')
  })
})

describe('parseSubscribeToTaskRequest', () => {
  it('parses a valid request', () => {
    const request = parseSubscribeToTaskRequest({ id: 't1', tenant: 'x' })
    expect(request.id).toBe(A2aTaskId('t1'))
    expect(request.tenant).toBe('x')

    const minimal = parseSubscribeToTaskRequest({ id: 't2' })
    expect(minimal.tenant).toBeUndefined()
  })

  it('rejects malformed requests', () => {
    expectCode(() => parseSubscribeToTaskRequest('x'), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseSubscribeToTaskRequest({}), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseSubscribeToTaskRequest({ id: 1 }), 'A2A_INVALID_PAYLOAD')
  })
})

describe('parseAgentCard', () => {
  const validCard = () => ({
    name: 'Peer Agent',
    description: 'A test agent',
    supportedInterfaces: [
      { url: 'https://agent.example/rpc', protocolBinding: 'JSONRPC', protocolVersion: '1.0', tenant: 't1' },
    ],
    provider: { url: 'https://deepseek.com', organization: 'DeepSeek' },
    version: '1.0.0',
    documentationUrl: 'https://agent.example/docs',
    capabilities: {
      streaming: true,
      pushNotifications: false,
      extendedAgentCard: true,
      extensions: [
        { uri: DSH_EXTENSION_URI, description: 'dsh', required: false, params: { a: 1 } },
      ],
    },
    securitySchemes: {
      apiKeyScheme: { apiKeySecurityScheme: { location: 'header', name: 'X-Api-Key', description: 'd' } },
      bearerScheme: { httpAuthSecurityScheme: { scheme: 'Bearer', bearerFormat: 'JWT' } },
      oauthScheme: {
        oauth2SecurityScheme: {
          flows: {
            authorizationCode: {
              authorizationUrl: 'https://a.example',
              tokenUrl: 'https://t.example',
              scopes: { read: 'read access' },
              refreshUrl: 'https://r.example',
              pkceRequired: true,
            },
          },
          oauth2MetadataUrl: 'https://m.example',
        },
      },
      oidcScheme: { openIdConnectSecurityScheme: { openIdConnectUrl: 'https://oidc.example' } },
      mtlsScheme: { mtlsSecurityScheme: {} },
    },
    securityRequirements: [{ schemes: { apiKeyScheme: { list: ['scope1'] } } }],
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [
      {
        id: 's1',
        name: 'Skill',
        description: 'd',
        tags: ['t'],
        examples: ['e'],
        inputModes: ['text/plain'],
        outputModes: ['text/plain'],
        securityRequirements: [{ schemes: { extra: { list: ['s'] } } }],
      },
    ],
    signatures: [{ protected: 'eyJ', signature: 'abc', header: { alg: 'none' } }],
    iconUrl: 'https://agent.example/icon.png',
  })

  it('parses a fully decorated card', () => {
    const card = parseAgentCard(validCard())
    expect(card.name).toBe('Peer Agent')
    expect(card.supportedInterfaces[0]?.protocolBinding).toBe('JSONRPC')
    expect(card.supportedInterfaces[0]?.tenant).toBe('t1')
    expect(card.provider?.organization).toBe('DeepSeek')
    expect(card.capabilities.streaming).toBe(true)
    expect(card.capabilities.extensions?.[0]?.uri).toBe(DSH_EXTENSION_URI)
    expect(card.securitySchemes?.apiKeyScheme).toMatchObject({
      apiKeySecurityScheme: { location: 'header', name: 'X-Api-Key' },
    })
    expect(card.securitySchemes?.bearerScheme).toMatchObject({
      httpAuthSecurityScheme: { scheme: 'Bearer', bearerFormat: 'JWT' },
    })
    expect(card.securitySchemes?.oauthScheme).toMatchObject({
      oauth2SecurityScheme: { flows: { authorizationCode: { pkceRequired: true } } },
    })
    expect(card.securitySchemes?.oidcScheme).toMatchObject({
      openIdConnectSecurityScheme: { openIdConnectUrl: 'https://oidc.example' },
    })
    expect(card.securitySchemes?.mtlsScheme).toEqual({ mtlsSecurityScheme: {} })
    expect(card.securityRequirements).toEqual([{ schemes: { apiKeyScheme: { list: ['scope1'] } } }])
    expect(card.skills[0]?.id).toBe('s1')
    expect(card.skills[0]?.securityRequirements).toEqual([{ schemes: { extra: { list: ['s'] } } }])
    expect(card.signatures?.[0]?.signature).toBe('abc')
    expect(card.iconUrl).toBe('https://agent.example/icon.png')
    expect(card.documentationUrl).toBe('https://agent.example/docs')
  })

  it('parses a minimal card', () => {
    const card = parseAgentCard({
      name: 'N',
      description: 'D',
      supportedInterfaces: [{ url: 'https://a.example', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
      version: '1.0.0',
      capabilities: {},
      defaultInputModes: ['text/plain'],
      defaultOutputModes: ['text/plain'],
      skills: [],
    })
    expect(card.skills).toEqual([])
    expect(card.capabilities).toEqual({})
  })

  it('parses every oauth flow kind', () => {
    const base = validCard()
    const withClientCredentials = parseAgentCard({
      ...base,
      securitySchemes: {
        s: { oauth2SecurityScheme: { flows: { clientCredentials: { tokenUrl: 'https://t', scopes: {} } } } },
      },
    })
    expect(withClientCredentials.securitySchemes?.s).toMatchObject({
      oauth2SecurityScheme: { flows: { clientCredentials: { tokenUrl: 'https://t' } } },
    })
    const withDeviceCode = parseAgentCard({
      ...base,
      securitySchemes: {
        s: {
          oauth2SecurityScheme: {
            flows: { deviceCode: { deviceAuthorizationUrl: 'https://d', tokenUrl: 'https://t', scopes: {} } },
          },
        },
      },
    })
    expect(withDeviceCode.securitySchemes?.s).toMatchObject({
      oauth2SecurityScheme: { flows: { deviceCode: { deviceAuthorizationUrl: 'https://d' } } },
    })
  })

  it('parses security schemes and flows with and without optional fields', () => {
    const base = validCard()

    const apiKeyBare = parseAgentCard({ ...base, securitySchemes: { s: { apiKeySecurityScheme: { location: 'header', name: 'X' } } } })
    expect(apiKeyBare.securitySchemes?.s).toMatchObject({ apiKeySecurityScheme: { location: 'header', name: 'X' } })

    const httpBare = parseAgentCard({ ...base, securitySchemes: { s: { httpAuthSecurityScheme: { scheme: 'Basic' } } } })
    expect(httpBare.securitySchemes?.s).toMatchObject({ httpAuthSecurityScheme: { scheme: 'Basic' } })

    const httpDesc = parseAgentCard({ ...base, securitySchemes: { s: { httpAuthSecurityScheme: { description: 'd', scheme: 'Digest' } } } })
    expect(httpDesc.securitySchemes?.s).toMatchObject({ httpAuthSecurityScheme: { description: 'd', scheme: 'Digest' } })

    const oauthDesc = parseAgentCard({
      ...base,
      securitySchemes: {
        s: { oauth2SecurityScheme: { description: 'd', flows: { authorizationCode: { authorizationUrl: 'https://a', tokenUrl: 'https://t', scopes: {} } } } },
      },
    })
    expect(oauthDesc.securitySchemes?.s).toMatchObject({ oauth2SecurityScheme: { description: 'd' } })

    const authCodeBare = parseAgentCard({
      ...base,
      securitySchemes: { s: { oauth2SecurityScheme: { flows: { authorizationCode: { authorizationUrl: 'https://a', tokenUrl: 'https://t', scopes: {} } } } } },
    })
    expect(authCodeBare.securitySchemes?.s).toMatchObject({
      oauth2SecurityScheme: { flows: { authorizationCode: { authorizationUrl: 'https://a' } } },
    })

    const clientCredsRefresh = parseAgentCard({
      ...base,
      securitySchemes: { s: { oauth2SecurityScheme: { flows: { clientCredentials: { tokenUrl: 'https://t', scopes: {}, refreshUrl: 'https://r' } } } } },
    })
    expect(clientCredsRefresh.securitySchemes?.s).toMatchObject({
      oauth2SecurityScheme: { flows: { clientCredentials: { refreshUrl: 'https://r' } } },
    })

    const deviceRefresh = parseAgentCard({
      ...base,
      securitySchemes: { s: { oauth2SecurityScheme: { flows: { deviceCode: { deviceAuthorizationUrl: 'https://d', tokenUrl: 'https://t', scopes: {}, refreshUrl: 'https://r' } } } } },
    })
    expect(deviceRefresh.securitySchemes?.s).toMatchObject({
      oauth2SecurityScheme: { flows: { deviceCode: { refreshUrl: 'https://r' } } },
    })

    const oidcDesc = parseAgentCard({ ...base, securitySchemes: { s: { openIdConnectSecurityScheme: { description: 'd', openIdConnectUrl: 'https://o' } } } })
    expect(oidcDesc.securitySchemes?.s).toMatchObject({ openIdConnectSecurityScheme: { description: 'd' } })

    const mtlsDesc = parseAgentCard({ ...base, securitySchemes: { s: { mtlsSecurityScheme: { description: 'd' } } } })
    expect(mtlsDesc.securitySchemes?.s).toEqual({ mtlsSecurityScheme: { description: 'd' } })
  })

  it('parses extension, skill, and signature optional fields as absent', () => {
    const base = validCard()

    const uriOnly = parseAgentCard({ ...base, capabilities: { extensions: [{ uri: 'https://u' }] } })
    expect(uriOnly.capabilities.extensions).toEqual([{ uri: 'https://u' }])

    const skillBare = parseAgentCard({ ...base, skills: [{ id: 'i', name: 'n', description: 'd', tags: [] }] })
    expect(skillBare.skills[0]?.tags).toEqual([])
    expect(skillBare.skills[0]?.securityRequirements).toBeUndefined()

    const sigBare = parseAgentCard({ ...base, signatures: [{ protected: 'p', signature: 's' }] })
    expect(sigBare.signatures?.[0]).toEqual({ protected: 'p', signature: 's' })
  })

  it('rejects malformed cards', () => {
    expectCode(() => parseAgentCard('x'), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({}), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), name: 1 }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), description: 1 }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), version: 1 }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), supportedInterfaces: [] }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), supportedInterfaces: 'x' }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), supportedInterfaces: ['x'] }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), supportedInterfaces: [{}] }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), supportedInterfaces: [{ url: 'u', protocolBinding: 'JSONRPC' }] }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), defaultInputModes: 'x' }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), defaultInputModes: [1] }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), defaultOutputModes: [1] }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), skills: 'x' }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), skills: ['x'] }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), skills: [{}] }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), capabilities: 'x' }), 'A2A_INVALID_AGENT_CARD')
    const missingCapabilities: Record<string, unknown> = { ...validCard() }
    delete missingCapabilities.capabilities
    expectCode(() => parseAgentCard(missingCapabilities), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), capabilities: { streaming: 'x' } }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), capabilities: { extensions: 'x' } }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), capabilities: { extensions: ['x'] } }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), capabilities: { extensions: [{}] } }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), documentationUrl: 1 }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), iconUrl: 1 }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), provider: 'x' }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), provider: { url: 'u' } }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securitySchemes: 'x' }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securitySchemes: { s: 'x' } }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securitySchemes: { s: {} } }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securitySchemes: { s: { apiKeySecurityScheme: {}, mtlsSecurityScheme: {} } } }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securitySchemes: { s: { apiKeySecurityScheme: 'x' } } }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securitySchemes: { s: { apiKeySecurityScheme: { location: 'header' } } } }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securitySchemes: { s: { httpAuthSecurityScheme: {} } } }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securitySchemes: { s: { oauth2SecurityScheme: { flows: 'x' } } } }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securitySchemes: { s: { oauth2SecurityScheme: { flows: {} } } } }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securitySchemes: { s: { oauth2SecurityScheme: { flows: { authorizationCode: 'x' } } } } }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securitySchemes: { s: { oauth2SecurityScheme: { flows: { authorizationCode: { tokenUrl: 'https://t', scopes: {} } } } } } }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securitySchemes: { s: { oauth2SecurityScheme: { flows: { authorizationCode: { authorizationUrl: 'https://a', tokenUrl: 'https://t', scopes: 'x' } } } } } }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securitySchemes: { s: { oauth2SecurityScheme: { flows: { authorizationCode: { authorizationUrl: 'https://a', tokenUrl: 'https://t', scopes: { a: 1 } } } } } } }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securitySchemes: { s: { oauth2SecurityScheme: { flows: { clientCredentials: {} } } } } }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securitySchemes: { s: { oauth2SecurityScheme: { flows: { deviceCode: {} } } } } }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securitySchemes: { s: { openIdConnectSecurityScheme: {} } } }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securityRequirements: 'x' }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securityRequirements: ['x'] }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securityRequirements: [{}] }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securityRequirements: [{ schemes: 'x' }] }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securityRequirements: [{ schemes: { s: 'x' } }] }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), securityRequirements: [{ schemes: { s: { list: [1] } } }] }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), signatures: 'x' }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), signatures: ['x'] }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), signatures: [{}] }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), signatures: [{ protected: 'p' }] }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...validCard(), signatures: [{ protected: 'p', signature: 's', header: 'x' }] }), 'A2A_INVALID_AGENT_CARD')
  })

  it('rejects malformed skill entries', () => {
    const base = validCard()
    expectCode(() => parseAgentCard({ ...base, skills: [{ name: 'n', description: 'd', tags: [] }] }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...base, skills: [{ id: 'i', description: 'd', tags: [] }] }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...base, skills: [{ id: 'i', name: 'n', tags: [] }] }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...base, skills: [{ id: 'i', name: 'n', description: 'd' }] }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...base, skills: [{ id: 'i', name: 'n', description: 'd', tags: [1] }] }), 'A2A_INVALID_AGENT_CARD')
    expectCode(() => parseAgentCard({ ...base, skills: [{ id: 'i', name: 'n', description: 'd', tags: [], securityRequirements: 'x' }] }), 'A2A_INVALID_AGENT_CARD')
  })
})

describe('parseJsonRpcMessage', () => {
  it('parses a request envelope', () => {
    const message = parseJsonRpcMessage({ jsonrpc: '2.0', id: 7, method: 'GetTask', params: { id: 't1' } })
    expect(message).toMatchObject({ jsonrpc: '2.0', id: 7, method: 'GetTask' })
  })

  it('parses a request with string id and no params', () => {
    const message = parseJsonRpcMessage({ jsonrpc: '2.0', id: 'req-1', method: 'GetExtendedAgentCard' })
    expect(message).toMatchObject({ id: 'req-1' })
  })

  it('parses a success envelope, with and without an id', () => {
    const message = parseJsonRpcMessage({ jsonrpc: '2.0', id: 7, result: { task: {} } })
    expect('result' in message).toBe(true)
    const noId = parseJsonRpcMessage({ jsonrpc: '2.0', result: {} })
    expect(noId).toMatchObject({ id: null })
  })

  it('parses an error envelope with and without data', () => {
    const withData = parseJsonRpcMessage({
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32001, message: 'Task not found', data: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo' }] },
    })
    expect(withData).toMatchObject({ id: 7, error: { code: -32001, message: 'Task not found' } })
    const withoutData = parseJsonRpcMessage({ jsonrpc: '2.0', id: null, error: { code: -32601, message: 'Method not found' } })
    expect(withoutData).toMatchObject({ id: null, error: { code: -32601 } })
  })

  it('rejects malformed envelopes', () => {
    expectCode(() => parseJsonRpcMessage('x'), 'A2A_INVALID_JSONRPC')
    expectCode(() => parseJsonRpcMessage({}), 'A2A_INVALID_JSONRPC')
    expectCode(() => parseJsonRpcMessage({ jsonrpc: '1.0', id: 1, method: 'GetTask' }), 'A2A_INVALID_JSONRPC')
    expectCode(() => parseJsonRpcMessage({ jsonrpc: '2.0', method: 'GetTask' }), 'A2A_INVALID_JSONRPC')
    expectCode(() => parseJsonRpcMessage({ jsonrpc: '2.0', id: {}, method: 'GetTask' }), 'A2A_INVALID_JSONRPC')
    expectCode(() => parseJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: '' }), 'A2A_INVALID_JSONRPC')
    expectCode(() => parseJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'GetTask', params: 5 }), 'A2A_INVALID_JSONRPC')
    expectCode(() => parseJsonRpcMessage({ jsonrpc: '2.0', id: 1, result: {}, error: {} }), 'A2A_INVALID_JSONRPC')
    expectCode(() => parseJsonRpcMessage({ jsonrpc: '2.0', id: 1 }), 'A2A_INVALID_JSONRPC')
    expectCode(() => parseJsonRpcMessage({ jsonrpc: '2.0', id: 1, error: 'x' }), 'A2A_INVALID_JSONRPC')
    expectCode(() => parseJsonRpcMessage({ jsonrpc: '2.0', id: 1, error: { code: 'x', message: 'm' } }), 'A2A_INVALID_JSONRPC')
    expectCode(() => parseJsonRpcMessage({ jsonrpc: '2.0', id: 1, error: { code: 1, message: 2 } }), 'A2A_INVALID_JSONRPC')
    expectCode(() => parseJsonRpcMessage({ jsonrpc: '2.0', id: 1, error: { code: 1, message: 'm', data: {} } }), 'A2A_INVALID_JSONRPC')
    expectCode(() => parseJsonRpcMessage({ jsonrpc: '2.0', id: true, result: {} }), 'A2A_INVALID_JSONRPC')
  })
})

describe('JSON-RPC serializers', () => {
  it('round-trips a request envelope', () => {
    const request = serializeJsonRpcRequest(1, 'SendMessage', { message: {} })
    expect(parseJsonRpcMessage(request)).toEqual(request)
  })

  it('round-trips a success envelope', () => {
    const success = serializeJsonRpcSuccess(1, { task: {} })
    expect(parseJsonRpcMessage(success)).toEqual(success)
  })

  it('serializes error envelopes with and without data', () => {
    const error = serializeJsonRpcError(null, -32600, 'bad', [{ '@type': 't' }])
    expect(parseJsonRpcMessage(error)).toEqual(error)
    const bare = serializeJsonRpcError(1, -32001, 'Task not found')
    expect('data' in bare.error).toBe(false)
  })
})

describe('push notification config codec', () => {
  it('parses task push notification configs', () => {
    expect(parseTaskPushNotificationConfig({ url: 'https://h', tenant: 't', id: 'c1', taskId: 't1', token: 'tok' }))
      .toMatchObject({ url: 'https://h', tenant: 't', id: 'c1', taskId: A2aTaskId('t1'), token: 'tok' })
    expect(parseTaskPushNotificationConfig({ url: 'https://h', authentication: { scheme: 'Bearer', credentials: 'x' } }))
      .toMatchObject({ authentication: { scheme: 'Bearer', credentials: 'x' } })
    expectCode(() => parseTaskPushNotificationConfig('x'), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseTaskPushNotificationConfig({}), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseTaskPushNotificationConfig({ url: 1 }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseTaskPushNotificationConfig({ url: 'https://h', taskId: 1 }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseTaskPushNotificationConfig({ url: 'https://h', authentication: {} }), 'A2A_INVALID_PAYLOAD')
  })

  it('parses push config requests', () => {
    expect(parseGetTaskPushNotificationConfigRequest({ taskId: 't1', id: 'c1', tenant: 'x' }))
      .toMatchObject({ taskId: A2aTaskId('t1'), id: 'c1', tenant: 'x' })
    expect(parseDeleteTaskPushNotificationConfigRequest({ taskId: 't1', id: 'c1', tenant: 'x' }))
      .toMatchObject({ taskId: A2aTaskId('t1'), id: 'c1', tenant: 'x' })
    expect(parseListTaskPushNotificationConfigsRequest({ taskId: 't1', tenant: 'x' }))
      .toMatchObject({ taskId: A2aTaskId('t1'), tenant: 'x' })
    expectCode(() => parseGetTaskPushNotificationConfigRequest('x'), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseDeleteTaskPushNotificationConfigRequest('x'), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseListTaskPushNotificationConfigsRequest('x'), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseGetTaskPushNotificationConfigRequest({}), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseGetTaskPushNotificationConfigRequest({ taskId: 't1' }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseDeleteTaskPushNotificationConfigRequest({ taskId: 't1' }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseListTaskPushNotificationConfigsRequest({}), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseListTaskPushNotificationConfigsRequest({ taskId: 1 }), 'A2A_INVALID_PAYLOAD')
  })

  it('parses the list response', () => {
    expect(parseListTaskPushNotificationConfigsResponse({ configs: [{ url: 'https://h' }], nextPageToken: '' }))
      .toMatchObject({ configs: [{ url: 'https://h' }], nextPageToken: '' })
    expectCode(() => parseListTaskPushNotificationConfigsResponse('x'), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseListTaskPushNotificationConfigsResponse({}), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseListTaskPushNotificationConfigsResponse({ configs: 'x', nextPageToken: '' }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseListTaskPushNotificationConfigsResponse({ configs: [], nextPageToken: 1 }), 'A2A_INVALID_PAYLOAD')
  })
})

describe('parseDshExtension', () => {
  it('parses a full extension block from metadata', () => {
    const extension = parseDshExtension({
      [DSH_EXTENSION_URI]: {
        protocolVersion: '1',
        workspaceId: 'ws-1',
        sessionId: 's-1',
        agentId: 'a-1',
      },
    })
    expect(extension).toEqual({ protocolVersion: '1', workspaceId: 'ws-1', sessionId: 's-1', agentId: 'a-1' })
  })

  it('parses a block with only the required protocolVersion', () => {
    expect(parseDshExtension({ [DSH_EXTENSION_URI]: { protocolVersion: '1' } }))
      .toEqual({ protocolVersion: '1' })
  })

  it('returns undefined for absent or non-object metadata and blocks', () => {
    expect(parseDshExtension(undefined)).toBeUndefined()
    expect(parseDshExtension('x')).toBeUndefined()
    expect(parseDshExtension({})).toBeUndefined()
    expect(parseDshExtension({ [DSH_EXTENSION_URI]: 'x' })).toBeUndefined()
    expect(parseDshExtension({ [DSH_EXTENSION_URI]: {} })).toBeUndefined()
  })

  it('rejects malformed optional fields in a present block', () => {
    expectCode(() => parseDshExtension({ [DSH_EXTENSION_URI]: { protocolVersion: '1', workspaceId: 1 } }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseDshExtension({ [DSH_EXTENSION_URI]: { protocolVersion: '1', sessionId: 1 } }), 'A2A_INVALID_PAYLOAD')
    expectCode(() => parseDshExtension({ [DSH_EXTENSION_URI]: { protocolVersion: '1', agentId: 1 } }), 'A2A_INVALID_PAYLOAD')
  })
})
