import type { DescMessage, MessageInitShape } from '@bufbuild/protobuf'
import type { RunInferenceServerMessage } from '../gen/runInference_v1_pb'
import { createHash, randomUUID } from 'node:crypto'
import { gzipSync, zstdCompressSync } from 'node:zlib'
import { create, fromBinary, fromJson, toBinary } from '@bufbuild/protobuf'
import { ValueSchema } from '@bufbuild/protobuf/wkt'
import { Code, createClient, createRouterTransport } from '@connectrpc/connect'
import { fastifyConnectPlugin } from '@connectrpc/connect-fastify'
import { createConnectTransport, Http2SessionManager } from '@connectrpc/connect-node'
import Fastify from 'fastify'
import { afterEach, expect, it, vi } from 'vitest'
import { addKnowledgeItem } from '../config/knowledgeBaseStore'
import { setProvidersForTests } from '../config/providersStore'
import { AgentClientMessageSchema } from '../gen/agent_v1_pb'
import { BidiService } from '../gen/aiserver_v1_pb'
import { ErrorDetailsSchema } from '../gen/aiserver_v1_shared_pb'
import {
  InferenceAgentToolSchema,
  InferenceService,
  InferenceStreamRequestSchema,
  InferenceAssistantPartKind as Part,
  InferenceMessageRole as Role,
  RunInferenceClientMessageSchema,
  RunInferenceImagePrecaptionOutcome,
  RunInferenceInvokeModelSchema,
  RunInferenceRequestEncoding,
  RunInferenceServerMessageSchema,
} from '../gen/runInference_v1_pb'
import { closeSession, getOrCreateSession, waitForMessage } from '../handlers/agent/session'
import { decodeInvocation, decodeMessages } from '../handlers/inference/codec'
import { buildRunReady, findSubagentModel, getSubagentModelPolicies, NATIVE_IDE_FEATURE_FLAGS, resolveInferenceModel } from '../handlers/inference/promptMetadata'
import { resolveProviderRuntime } from '../handlers/llm'
import registerBidi from '../services/core/BidiService'
import registerInference from '../services/core/InferenceService'
import { recordUsage } from '../stats/usageStore'

vi.mock('../stats/usageStore', () => ({ recordUsage: vi.fn() }))

const transport = createRouterTransport((router) => {
  registerBidi(router)
  registerInference(router)
})
const bidi = createClient(BidiService, transport)
const inference = createClient(InferenceService, transport)
const modelId = 'proxy-default'
const apiModel = 'gpt-5.4-medium'

setProvidersForTests({
  $schemaVersion: 1,
  providers: [{
    id: 'test-inference',
    name: 'Inference Test',
    type: 'openai-chat',
    baseUrl: '',
    auth: { kind: 'apiKey', value: 'test-key' },
    models: [
      { id: modelId, apiModel, displayName: 'Main', thinking: false, contextTokenLimit: 400_000, defaultOn: true },
      { id: 'proxy-child', apiModel: 'gpt-5-mini', displayName: 'Child', thinking: false, defaultOn: true },
    ],
  }],
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.mocked(recordUsage).mockClear()
})

type ClientMessage = NonNullable<MessageInitShape<typeof RunInferenceClientMessageSchema>['message']>

function frame(message: ClientMessage, appendSeq = 0n) {
  return create(RunInferenceClientMessageSchema, { message, appendSeq })
}

async function append(requestId: string, seq: bigint, msg: ClientMessage, legacyHex = false) {
  const dataBinary = toBinary(RunInferenceClientMessageSchema, frame(msg, seq + 1n))
  await bidi.bidiAppend({
    requestId: { requestId },
    appendSeqno: seq,
    ...(legacyHex ? { data: Buffer.from(dataBinary).toString('hex') } : { dataBinary }),
  })
}

const runRequest: ClientMessage = {
  case: 'runRequest',
  value: {
    conversationId: 'native-conversation',
    requestedModel: { modelId, parameters: [{ id: 'reasoning_effort', value: 'high' }, { id: 'fast', value: 'true' }] },
    subagentModelOverrides: [{ subagentType: 'explore', selection: { case: 'model', value: { modelId: 'gpt-5-mini' } } }],
  },
}

function invoke(invocationId: string) {
  return {
    case: 'invokeModel' as const,
    value: {
      invocationId,
      request: {
        messages: [{ role: Role.USER, content: { case: 'text' as const, value: invocationId } }],
        tools: [{
          name: 'NativeTool',
          description: 'Native tool from Cursor',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
        }],
        modelConfig: { maxTokens: 200 },
      },
    },
  }
}

function wireManifest(schema: DescMessage): string {
  const { proto } = schema
  const fields = proto.field.map((field) => {
    const type = field.typeName?.slice(1) || field.type
    const map = proto.nestedType.find(entry => entry.options?.mapEntry && type === `${schema.typeName}.${entry.name}`)
    const oneof = schema.fields.find(item => item.number === field.number)?.oneof?.name
    const kind = map
      ? `map:${map.field[0].type}:${map.field[1].typeName?.slice(1) || map.field[1].type}`
      : [
          type,
          field.label === 3 ? '*' : '',
          field.proto3Optional ? '?' : oneof ? `:${oneof}` : '',
        ].join('')
    return `${field.number}:${field.name}:${kind}`
  })
  return `${schema.typeName}|${fields.join('|')}`
}

it('matches the Cursor 3.32.24 wire fields and round-trips protobuf frames', () => {
  const file = InferenceService.file
  const ruleFile = file.dependencies.find(file => file.proto.package === 'agent.v1')
  expect(ruleFile).toBeDefined()
  const manifest = [...file.messages, ...ruleFile!.messages].map(wireManifest).sort().join('\n')
  // Modules 8844 (inference), 43955 (rules), and 82537 (BidiRequestId) in agent-host/dist/main.js.
  expect(createHash('sha256').update(manifest).digest('hex')).toBe('86373ded662701edeadeb64a9cfeb69961d00456da7d80c892751769f2cf1e7c')

  const cancelFixture = Buffer.from('1a030a0169a0069601', 'hex')
  const cancel = fromBinary(RunInferenceClientMessageSchema, cancelFixture)
  expect(cancel).toMatchObject({ appendSeq: 150n, message: { case: 'cancelInvocation', value: { invocationId: 'i' } } })
  expect(Buffer.from(toBinary(RunInferenceClientMessageSchema, cancel))).toEqual(cancelFixture)

  const heartbeatFixture = Buffer.from('0a021801a00601', 'hex')
  const heartbeat = fromBinary(RunInferenceServerMessageSchema, heartbeatFixture)
  expect(heartbeat).toMatchObject({ seq: 1n, message: { case: 'heartbeat', value: { clientSeqAcked: 1n } } })
  expect(Buffer.from(toBinary(RunInferenceServerMessageSchema, heartbeat))).toEqual(heartbeatFixture)
  expect(InferenceService.method.runInferenceSSE.methodKind).toBe('server_streaming')
  expect(InferenceService.method.runInference.methodKind).toBe('bidi_streaming')
})

it('routes interleaved Agent and Inference appends, including frames received before either stream opens', async () => {
  const agent = randomUUID()
  const requestId = randomUUID()
  const agentHeartbeat = toBinary(AgentClientMessageSchema, create(AgentClientMessageSchema, { message: { case: 'clientHeartbeat', value: {} } }))
  const controller = new AbortController()
  try {
    await append(requestId, 1n, { case: 'clientHeartbeat', value: {} })
    await bidi.bidiAppend({ requestId: { requestId: agent }, appendSeqno: 1n, dataBinary: agentHeartbeat })
    await append(requestId, 0n, runRequest, true)
    await bidi.bidiAppend({ requestId: { requestId: agent }, dataBinary: agentHeartbeat })
    const session = getOrCreateSession(agent)
    expect(await waitForMessage(session, 5)).toEqual({ clientHeartbeat: {} })
    expect(await waitForMessage(session, 5)).toEqual({ clientHeartbeat: {} })
    const stream = inference.runInferenceSSE({ requestId }, { signal: controller.signal })[Symbol.asyncIterator]()
    expect((await stream.next()).value).toMatchObject({ seq: 1n, message: { case: 'runReady' } })
    expect((await stream.next()).value).toMatchObject({ seq: 2n, message: { case: 'heartbeat', value: { clientSeqAcked: 2n } } })
    await append(requestId, 3n, { case: 'finishRun', value: {} })
    await append(requestId, 2n, { case: 'clientHeartbeat', value: {} })
    expect((await stream.next()).value).toMatchObject({ seq: 3n, message: { case: 'heartbeat', value: { clientSeqAcked: 3n } } })
    expect((await stream.next()).done).toBe(true)
    expect(getOrCreateSession(requestId).messages).toEqual([])
  }
  finally {
    controller.abort()
    closeSession(agent)
    closeSession(requestId)
  }
})

it('serves a native SSE turn with concurrent generation, usage, errors, cancellation, and model resolution', async () => {
  await addKnowledgeItem({ title: 'Local rule', knowledge: 'Use native inference.' })
  let canceledSignal: AbortSignal | undefined
  const generate = vi.spyOn(resolveProviderRuntime(modelId).provider, 'stream').mockImplementation(async function* (request) {
    const label = request.messages[0].content
    if (label === 'cancel-me') {
      canceledSignal = request.signal
      await new Promise<void>((resolve) => {
        if (request.signal?.aborted)
          resolve()
        else
          request.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
      return
    }
    if (label === 'failure')
      throw new Error('Provider 429')
    yield { type: 'thinking_delta', text: 'thinking' }
    yield { type: 'thinking_done', signature: 'signature' }
    yield { type: 'text_delta', text: 'first' }
    yield { type: 'tool_use_start', id: 'tool', name: 'NativeTool' }
    yield { type: 'tool_use_delta', id: 'tool', input: '{"path":' }
    yield { type: 'tool_use_delta', id: 'tool', input: '"example"}' }
    yield { type: 'tool_use_done', id: 'tool' }
    yield { type: 'text_delta', text: 'last' }
    yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 60, outputTokens: 7, cacheReadTokens: 10 } }
  })
  const requestId = randomUUID()
  const controller = new AbortController()
  try {
    await append(requestId, 0n, runRequest)
    const iterator = inference.runInferenceSSE({ requestId }, { signal: controller.signal })[Symbol.asyncIterator]()
    const ready = (await iterator.next()).value
    expect(ready).toMatchObject({
      seq: 1n,
      message: {
        case: 'runReady',
        value: {
          resolvedModel: { modelId },
          acceptsClientHeartbeat: true,
          acceptsAbortedFinish: true,
          acceptsDeltaInvocations: false,
          summarization: { isFallbackToMainModel: true, model: { modelId } },
          nonFileRules: [{ content: 'Use native inference.', type: { type: { case: 'global' } } }],
          promptModelMetadata: {
            vendor: 'openai',
            isGpt54: true,
            isGpt5Family: true,
            agentTokenLimit: 400_000,
            askQuestionConfig: { toolName: 'AskQuestion' },
            agentModeConfigs: expect.arrayContaining([
              expect.objectContaining({ modeId: 'chat', enableAskQuestionTool: true }),
              expect.objectContaining({ modeId: 'agent', switchModeToolConfig: expect.objectContaining({ targetModes: ['plan', 'chat', 'debug'] }) }),
            ]),
            subagentModelConfig: {
              forcePolicy: 'none',
              overrides: [{ subagentType: 'explore', kind: 'model', modelId: 'proxy-child' }],
            },
          },
        },
      },
    })
    await append(requestId, 1n, invoke('cancel-me'))
    await append(requestId, 2n, invoke('success'))
    await append(requestId, 3n, invoke('failure'))
    await append(requestId, 4n, {
      case: 'resolveSubagentModels',
      value: { resolutionId: 'models', requestedModels: ['gpt-5-mini', 'missing'] },
    })
    await append(requestId, 5n, { case: 'cancelInvocation', value: { invocationId: 'cancel-me' } })
    const messages: RunInferenceServerMessage['message'][] = []
    let nextSeq = 2n
    while (messages.filter(message => message.case === 'invocationEnd').length < 3 || !messages.some(message => message.case === 'subagentModelsResolved')) {
      const { value, done } = await iterator.next()
      expect(done).toBe(false)
      expect(value.seq).toBe(nextSeq++)
      messages.push(value.message)
    }
    const responses = messages.flatMap(message => message.case === 'invocationResponse' && message.value.invocationId === 'success'
      ? [message.value.response?.response]
      : [])
    expect(responses).toMatchObject([
      { case: 'thinkingPart', value: { text: 'thinking', modelName: apiModel } },
      { case: 'thinkingPart', value: { signature: 'signature', isFinal: true } },
      { case: 'textPart', value: { text: 'first' } },
      { case: 'toolCallPart', value: { toolName: 'NativeTool', isComplete: false } },
      { case: 'toolCallPart', value: { toolName: '', args: '{"path":' } },
      { case: 'toolCallPart', value: { toolName: '', args: '"example"}' } },
      { case: 'toolCallPart', value: { toolName: 'NativeTool', args: '{"path":"example"}', isComplete: true } },
      { case: 'textPart', value: { text: 'last' } },
      { case: 'usage', value: { promptTokens: 60, completionTokens: 7, totalTokens: 67 } },
      { case: 'extendedUsage', value: { cacheReadTokens: 10, contextInputTokens: 60 } },
      { case: 'invocationId', value: { invocationId: 'success' } },
      { case: 'responseInfo', value: { messages: [{
        content: 'firstlast',
        assistantTextParts: ['first', 'last'],
        assistantPartOrder: [Part.REASONING, Part.TEXT, Part.TOOL_CALL, Part.TEXT],
        toolCalls: [{ toolCallId: 'tool', toolName: 'NativeTool', args: { path: 'example' } }],
        reasoningParts: [{ text: 'thinking', signature: 'signature' }],
      }] } },
      { case: 'textPart', value: { text: '', isFinal: true } },
    ])
    const ends = new Map(messages.flatMap(message => message.case === 'invocationEnd' ? [[message.value.invocationId, message.value]] : []))
    expect(ends.get('success')?.error).toBeUndefined()
    expect(ends.get('cancel-me')?.error?.code).toBe(Code.Canceled)
    expect(canceledSignal?.aborted).toBe(true)
    const error = ends.get('failure')?.error
    expect(error).toMatchObject({ code: Code.Unavailable, details: [{ type: ErrorDetailsSchema.typeName }] })
    expect(fromBinary(ErrorDetailsSchema, error!.details[0].value).details).toMatchObject({ detail: 'Provider 429', isRetryable: true })
    expect(messages.find(message => message.case === 'subagentModelsResolved')).toMatchObject({
      value: { resolutionId: 'models', models: [{ resolvedSlug: 'proxy-child', policy: { valid: true } }, { requested: 'missing' }] },
    })
    expect(generate.mock.calls[0][0]).toMatchObject({
      tools: [{ name: 'NativeTool', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }],
      model: apiModel,
      maxTokens: 200,
      thinking: true,
      thinkingLevel: 'high',
      conversationId: 'native-conversation',
      serviceTier: 'priority',
    })
    expect(generate.mock.calls[0][0].tools).toHaveLength(1)
    expect(recordUsage).toHaveBeenCalledWith(expect.objectContaining({ model: apiModel, promptTokens: 60, outputTokens: 7 }))
    await append(requestId, 6n, { case: 'finishRun', value: {} })
    expect((await iterator.next()).done).toBe(true)
  }
  finally {
    controller.abort()
  }
})

it('streams through the BiDi RPC over HTTP/2 and supports unary auxiliary calls', async () => {
  vi.spyOn(resolveProviderRuntime(modelId).provider, 'stream').mockImplementation(async function* () {
    yield { type: 'text_delta', text: 'hi' }
    yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }
  })
  async function* input() {
    yield frame(runRequest)
    yield frame(invoke('bidi'))
  }
  const server = Fastify({ http2: true })
  await server.register(fastifyConnectPlugin, { routes: registerInference })
  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 })
  const sessionManager = new Http2SessionManager(baseUrl)
  const client = createClient(InferenceService, createConnectTransport({ baseUrl, httpVersion: '2', sessionManager, defaultTimeoutMs: 2_000 }))
  try {
    const messages = []
    for await (const { message } of client.runInference(input()))
      messages.push(message)
    expect(messages.at(0)?.case).toBe('runReady')
    expect(messages.at(-1)).toMatchObject({ case: 'invocationEnd', value: { invocationId: 'bidi' } })
    expect((await client.recordAgentFollowupClassification({})).$typeName).toBe('google.protobuf.Empty')
    expect((await client.recordAgentPostTurnLabeling({})).$typeName).toBe('google.protobuf.Empty')
    expect((await client.startRunInferenceImagePrecaption({})).outcome).toBe(RunInferenceImagePrecaptionOutcome.SKIPPED)
  }
  finally {
    sessionManager.abort()
    await server.close()
  }
})

it('translates system, user media, ordered assistant parts and tool results', () => {
  const request = create(InferenceStreamRequestSchema, {
    messages: [
      { role: Role.SYSTEM, content: { case: 'text', value: 'system' } },
      { role: Role.USER, content: { case: 'parts', value: { parts: [
        { part: { case: 'text', value: { text: 'look' } } },
        { part: { case: 'image', value: { data: 'data:image/jpeg;base64,YQ==' } } },
        { part: { case: 'file', value: { data: 'data:text/plain;base64,aGk=', mediaType: 'text/plain', filename: 'notes.txt' } } },
      ] } } },
      {
        role: Role.ASSISTANT,
        content: { case: 'text', value: 'beforeafter' },
        assistantPartOrder: [Part.TEXT, Part.REASONING, Part.TOOL_CALL, Part.REASONING, Part.TEXT],
        assistantTextParts: ['before', 'after'],
        reasoningParts: [
          { text: 'thinking', signature: 'signed', modelName: apiModel },
          { isRedacted: true, redactedData: 'opaque' },
        ],
        toolCalls: [{ toolCallId: 'a', toolName: 'NativeTool', args: { path: 'file' }, rawToolCallArgs: '{"path":"file"}', geminiThoughtSignature: 'gemini-signature' }],
      },
      { role: Role.TOOL, content: { case: 'toolContent', value: { parts: [{
        toolCallId: 'a',
        toolName: 'NativeTool',
        result: fromJson(ValueSchema, { status: 'error' }),
        isError: true,
        experimentalContent: [
          { part: { case: 'text', value: { text: 'details' } } },
          { part: { case: 'image', value: { data: 'Yg==', mimeType: 'image/png' } } },
        ],
      }] } } },
    ],
  })
  const decoded = fromBinary(InferenceStreamRequestSchema, toBinary(InferenceStreamRequestSchema, request))
  expect(decodeMessages(decoded.messages)).toMatchObject([
    { role: 'system', content: 'system' },
    { role: 'user', content: [
      { type: 'text', text: 'look' },
      { type: 'image', mimeType: 'image/jpeg', data: 'YQ==' },
      { type: 'text', text: '[File: notes.txt (text/plain)]\nhi' },
    ] },
    { role: 'assistant', content: [
      { type: 'text', text: 'before' },
      { type: 'thinking', text: 'thinking', signature: 'signed', sourceModel: apiModel },
      { type: 'tool_use', id: 'a', name: 'NativeTool', input: { path: 'file' }, providerOptions: { cursor: { geminiThoughtSignature: 'gemini-signature' } } },
      { type: 'thinking', providerOptions: { cursor: { isRedacted: true, redactedData: 'opaque' } } },
      { type: 'text', text: 'after' },
    ] },
    { role: 'tool', toolCallId: 'a', isError: true, content: '{"status":"error"}\ndetails', toolResult: { images: [{ data: 'Yg==' }] } },
  ])
})

it.each([
  [RunInferenceRequestEncoding.GZIP, gzipSync],
  [RunInferenceRequestEncoding.ZSTD, zstdCompressSync],
] as const)('decodes compressed requests and rejects a bad decoded size for encoding %s', (encoding, compress) => {
  const input = create(InferenceStreamRequestSchema, invoke('packed').value.request)
  input.tools.push(create(InferenceAgentToolSchema, {
    name: 'NativeGrammar',
    customToolFormat: { type: 'grammar', syntax: 'lark', definition: 'start: "a"' },
  }))
  const bytes = toBinary(InferenceStreamRequestSchema, input)
  const invokeModel = create(RunInferenceInvokeModelSchema, {
    invocationId: 'packed',
    compressedRequest: { encoding, data: compress(bytes), decodedSize: bytes.length },
  })
  const selection = resolveInferenceModel()
  const { request } = decodeInvocation(invokeModel, selection, 'conversation')
  expect(request.messages).toEqual([{ role: 'user', content: 'packed' }])
  expect(request.tools?.[1]).toMatchObject({
    name: 'NativeGrammar',
    description: 'Input format (lark):\nstart: "a"',
    inputSchema: { type: 'object', properties: { input: { type: 'string' } } },
  })
  invokeModel.compressedRequest!.decodedSize++
  expect(() => decodeInvocation(invokeModel, selection, 'conversation')).toThrow('Invalid compressed inference request')
})

it('ships native IDE feature flags, fast subagent alias, and DeepSeek harness metadata in RunReady', () => {
  const req = create(RunInferenceClientMessageSchema, { message: runRequest })
  if (req.message.case !== 'runRequest')
    throw new Error('expected runRequest')
  const ready = buildRunReady(req.message.value, resolveInferenceModel(req.message.value.requestedModel))

  const meta = ready.promptModelMetadata!
  expect(meta.useNewPlanModePrompts).toBe(true)
  expect(Object.keys(meta.featureFlags).length).toBe(Object.keys(NATIVE_IDE_FEATURE_FLAGS).length)
  expect(meta.featureFlags.dynamicToolProfile?.value).toEqual({ case: 'stringValue', value: 'minimal' })
  expect(meta.featureFlags.useClientSideSubagent?.value).toEqual({ case: 'boolValue', value: true })
  expect(meta.featureFlags.enableExploreParentModelInheritance?.value).toEqual({ case: 'boolValue', value: true })
  expect(meta.featureFlags.enableShellSubagent?.value).toEqual({ case: 'boolValue', value: true })
  expect(meta.featureFlags.frameSteeredUserTurns?.value).toEqual({ case: 'boolValue', value: true })
  expect(meta.featureFlags.pinEpochToolCatalog?.value).toEqual({ case: 'boolValue', value: true })

  // Heavy parent (gpt-5.4-medium) routes 'fast' alias to fast sibling (gpt-5-mini -> proxy-child).
  const policies = getSubagentModelPolicies(modelId)
  expect(findSubagentModel('fast', policies)?.slug).toBe('proxy-child')
  expect(findSubagentModel('FAST', policies)?.slug).toBe('proxy-child')

  // Fast parent prefers itself for 'fast' alias.
  const fastParentPolicies = getSubagentModelPolicies('proxy-child')
  expect(findSubagentModel('fast', fastParentPolicies)?.slug).toBe('proxy-child')
})
