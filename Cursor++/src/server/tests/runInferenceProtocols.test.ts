import type { MessageInitShape } from '@bufbuild/protobuf'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { InferenceAgentToolSchema, RunInferenceClientMessageSchema, RunInferenceServerMessage } from '../gen/runInference_v1_pb'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { create, fromBinary, fromJson, toBinary } from '@bufbuild/protobuf'
import { ValueSchema } from '@bufbuild/protobuf/wkt'
import { Code, createClient, createRouterTransport } from '@connectrpc/connect'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { setProvidersForTests } from '../config/providersStore'
import { BidiService } from '../gen/aiserver_v1_pb'
import { ErrorDetailsSchema } from '../gen/aiserver_v1_shared_pb'
import {
  RunInferenceClientMessageSchema as ClientMsgSchema,
  InferenceService,
  InferenceAssistantPartKind as Part,
  InferenceMessageRole as Role,
} from '../gen/runInference_v1_pb'
import { closeSession } from '../handlers/agent/session'
import registerBidi from '../services/core/BidiService'
import registerInference from '../services/core/InferenceService'

vi.mock('../stats/usageStore', () => ({ recordUsage: vi.fn() }))

type ClientMsg = NonNullable<MessageInitShape<typeof RunInferenceClientMessageSchema>['message']>

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=='

const NATIVE_TOOLS: MessageInitShape<typeof InferenceAgentToolSchema>[] = [
  {
    name: 'Read',
    description: 'Read file or image',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'StrReplace',
    description: 'Edit file',
    parameters: { type: 'object', properties: { path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } }, required: ['path', 'old_string', 'new_string'] },
  },
]

interface RecordedRequest {
  url: string
  body: any
}

let mockServer: Server
let mockBaseUrl = ''
const recordedRequests: RecordedRequest[] = []
let activeHandler: (req: IncomingMessage, res: ServerResponse, body: any) => void = (_req, res) => {
  res.writeHead(404)
  res.end()
}

function readJsonBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      }
      catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

const transport = createRouterTransport((router) => {
  registerBidi(router)
  registerInference(router)
})
const bidi = createClient(BidiService, transport)
const inference = createClient(InferenceService, transport)

async function sendFrame(requestId: string, seq: bigint, message: ClientMsg) {
  await bidi.bidiAppend({
    requestId: { requestId },
    appendSeqno: seq,
    dataBinary: toBinary(ClientMsgSchema, create(ClientMsgSchema, { appendSeq: seq + 1n, message })),
  })
}

async function runTurn(
  iter: AsyncIterator<RunInferenceServerMessage>,
  requestId: string,
  seq: bigint,
  invoke: Extract<ClientMsg, { case: 'invokeModel' }>['value'],
) {
  await sendFrame(requestId, seq, { case: 'invokeModel', value: invoke })
  const responses: Array<NonNullable<NonNullable<Extract<RunInferenceServerMessage['message'], { case: 'invocationResponse' }>['value']['response']>['response']>> = []
  let endError: Extract<RunInferenceServerMessage['message'], { case: 'invocationEnd' }>['value']['error']
  while (true) {
    const next = await iter.next()
    expect(next.done).toBe(false)
    const msg = next.value.message
    if (msg.case === 'invocationResponse' && msg.value.response?.response)
      responses.push(msg.value.response.response)
    if (msg.case === 'invocationEnd') {
      endError = msg.value.error
      break
    }
  }
  const responseInfo = responses.find(r => r.case === 'responseInfo')?.value
  const text = responses.flatMap(r => r.case === 'textPart' && !r.value.isFinal ? [r.value.text] : []).join('')
  return { responses, responseInfo, text, endError }
}

describe('runInferenceSSE end-to-end across all 4 LLM protocols', () => {
  beforeAll(async () => {
    mockServer = createServer(async (req, res) => {
      const body = await readJsonBody(req)
      recordedRequests.push({ url: req.url ?? '', body })
      activeHandler(req, res, body)
    })
    await new Promise<void>(resolve => mockServer.listen(0, '127.0.0.1', () => resolve()))
    const addr = mockServer.address()
    if (!addr || typeof addr === 'string')
      throw new Error('Failed to bind mock HTTP server')
    mockBaseUrl = `http://127.0.0.1:${addr.port}`

    setProvidersForTests({
      $schemaVersion: 1,
      providers: [
        {
          id: 'p-anth',
          name: 'Mock Anthropic',
          type: 'anthropic',
          baseUrl: mockBaseUrl,
          auth: { kind: 'apiKey', value: 'test-anth' },
          models: [{ id: 'm-anth', apiModel: 'claude-sonnet-4-6', displayName: 'Claude', thinking: true, thinkingLevel: 'high', contextTokenLimit: 200_000, defaultOn: true }],
        },
        {
          id: 'p-oai-resp',
          name: 'Mock OpenAI Responses',
          type: 'openai-responses',
          baseUrl: `${mockBaseUrl}/v1`,
          auth: { kind: 'apiKey', value: 'test-oai' },
          models: [{ id: 'm-resp', apiModel: 'gpt-5.4-codex', displayName: 'GPT Resp', thinking: true, thinkingLevel: 'high', contextTokenLimit: 400_000, defaultOn: true }],
        },
        {
          id: 'p-oai-chat',
          name: 'Mock OpenAI Chat',
          type: 'openai-chat',
          baseUrl: `${mockBaseUrl}/v1`,
          auth: { kind: 'apiKey', value: 'test-chat' },
          models: [{ id: 'm-chat', apiModel: 'gpt-4o', displayName: 'GPT Chat', thinking: false, contextTokenLimit: 128_000, defaultOn: true }],
        },
        {
          id: 'p-gem',
          name: 'Mock Gemini',
          type: 'gemini',
          baseUrl: mockBaseUrl,
          auth: { kind: 'apiKey', value: 'test-gem' },
          models: [{ id: 'm-gem', apiModel: 'gemini-3-pro', displayName: 'Gemini 3', thinking: true, thinkingLevel: 'high', contextTokenLimit: 1_000_000, defaultOn: true }],
        },
      ],
    })
  })

  afterAll(async () => {
    await new Promise<void>(resolve => mockServer.close(() => resolve()))
  })

  it('anthropic: round-trips redacted_thinking, thinking signatures, multi-system prompts, StrReplace, and tool-result images', async () => {
    recordedRequests.length = 0
    let turn = 0
    activeHandler = (_req, res) => {
      turn++
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (turn === 1) {
        const events = [
          ['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 0 } } }],
          ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Inspect screenshot' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'anth-sig-1' } }],
          ['content_block_stop', { type: 'content_block_stop', index: 0 }],
          ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'opaque-redacted-payload' } }],
          ['content_block_stop', { type: 'content_block_stop', index: 1 }],
          ['content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'StrReplace', input: {} } }],
          ['content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":"shot.png","old_string":"a","new_string":"b"}' } }],
          ['content_block_stop', { type: 'content_block_stop', index: 2 }],
          ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 25 } }],
          ['message_stop', { type: 'message_stop' }],
        ]
        for (const [name, data] of events)
          res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
        res.end()
        return
      }
      const events = [
        ['message_start', { type: 'message_start', message: { id: 'msg_2', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null, usage: { input_tokens: 120, cache_read_input_tokens: 80, output_tokens: 0 } } }],
        ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ANTH_ROUNDTRIP_OK' } }],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8 } }],
        ['message_stop', { type: 'message_stop' }],
      ]
      for (const [name, data] of events)
        res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
      res.end()
    }

    const requestId = `anth-${randomUUID()}`
    const ac = new AbortController()
    try {
      await sendFrame(requestId, 0n, { case: 'runRequest', value: { conversationId: 'c-anth', requestedModel: { modelId: 'm-anth' } } })
      const iter = inference.runInferenceSSE({ requestId }, { signal: ac.signal })[Symbol.asyncIterator]()
      expect((await iter.next()).value.message.case).toBe('runReady')

      const sysMsgs = [
        { role: Role.SYSTEM, content: { case: 'text' as const, value: 'Primary system prompt' } },
        { role: Role.SYSTEM, content: { case: 'text' as const, value: 'Secondary rules prompt' } },
        { role: Role.USER, content: { case: 'text' as const, value: 'Inspect shot.png' } },
      ]
      const t1 = await runTurn(iter, requestId, 1n, {
        invocationId: 'anth-1',
        request: { messages: sysMsgs, tools: NATIVE_TOOLS, modelConfig: { maxTokens: 1024 } },
      })
      expect(t1.endError).toBeUndefined()
      const msg1 = t1.responseInfo!.messages[0]
      expect(msg1.assistantPartOrder).toEqual([Part.REASONING, Part.REASONING, Part.TOOL_CALL])
      expect(msg1.reasoningParts).toMatchObject([
        { text: 'Inspect screenshot', signature: 'anth-sig-1', isRedacted: false, modelName: 'claude-sonnet-4-6' },
        { isRedacted: true, redactedData: 'opaque-redacted-payload', modelName: 'claude-sonnet-4-6' },
      ])

      const t2 = await runTurn(iter, requestId, 2n, {
        invocationId: 'anth-2',
        request: {
          messages: [
            ...sysMsgs,
            {
              role: Role.ASSISTANT,
              content: { case: 'text', value: '' },
              assistantPartOrder: msg1.assistantPartOrder,
              reasoningParts: msg1.reasoningParts,
              toolCalls: msg1.toolCalls,
            },
            {
              role: Role.TOOL,
              content: {
                case: 'toolContent',
                value: {
                  parts: [{
                    toolCallId: 'toolu_1',
                    toolName: 'StrReplace',
                    result: fromJson(ValueSchema, { status: 'ok' }),
                    experimentalContent: [{ part: { case: 'image', value: { data: TINY_PNG_B64, mimeType: 'image/png' } } }],
                  }],
                },
              },
            },
          ],
          tools: NATIVE_TOOLS,
          modelConfig: { maxTokens: 1024 },
        },
      })
      expect(t2.endError).toBeUndefined()
      expect(t2.text).toBe('ANTH_ROUNDTRIP_OK')

      const req2 = recordedRequests[1].body
      expect(req2.system).toMatchObject([
        { type: 'text', text: 'Primary system prompt' },
        { type: 'text', text: 'Secondary rules prompt' },
      ])
      expect(req2.messages[1].content).toMatchObject([
        { type: 'thinking', thinking: 'Inspect screenshot', signature: 'anth-sig-1' },
        { type: 'redacted_thinking', data: 'opaque-redacted-payload' },
        { type: 'tool_use', id: 'toolu_1', name: 'StrReplace' },
      ])
      expect(req2.messages[2].content[0]).toMatchObject({
        type: 'tool_result',
        tool_use_id: 'toolu_1',
        content: [
          { type: 'text', text: '{"status":"ok"}' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: TINY_PNG_B64 } },
        ],
      })
      await sendFrame(requestId, 3n, { case: 'finishRun', value: {} })
    }
    finally {
      ac.abort()
      closeSession(requestId)
    }
  })

  it('openai-responses: streams reasoning + tool call, replays reasoning item + tool image, and marks HTTP 400 non-retryable', async () => {
    recordedRequests.length = 0
    let turn = 0
    activeHandler = (_req, res) => {
      turn++
      if (turn === 3) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          error: {
            type: 'invalid_request_error',
            code: 'model_not_found',
            message: 'ChatGPT: The \'gpt-6.2-sol\' model is not supported when using Codex with a ChatGPT account. (HTTP 400, model_not_found)',
          },
        }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (turn === 1) {
        const events = [
          ['response.output_item.added', { type: 'response.output_item.added', item: { id: 'rs_1', type: 'reasoning', summary: [] } }],
          ['response.reasoning_summary_text.delta', { type: 'response.reasoning_summary_text.delta', delta: 'Check file' }],
          ['response.output_item.done', { type: 'response.output_item.done', item: { id: 'rs_1', type: 'reasoning', encrypted_content: 'enc-xyz', summary: [{ type: 'summary_text', text: 'Check file' }] } }],
          ['response.output_item.added', { type: 'response.output_item.added', item: { id: 'fc_1', call_id: 'call_resp_1', type: 'function_call', name: 'Read', arguments: '' } }],
          ['response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"path":"img.png"}' }],
          ['response.output_item.done', { type: 'response.output_item.done', item: { id: 'fc_1', call_id: 'call_resp_1', type: 'function_call', name: 'Read', arguments: '{"path":"img.png"}' } }],
          ['response.completed', { type: 'response.completed', response: { id: 'resp_1', status: 'completed', usage: { input_tokens: 90, output_tokens: 20, input_tokens_details: { cached_tokens: 30 } } } }],
        ]
        for (const [name, data] of events)
          res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
        res.end()
        return
      }
      const events = [
        ['response.output_text.delta', { type: 'response.output_text.delta', delta: 'RESP_ROUNDTRIP_OK' }],
        ['response.completed', { type: 'response.completed', response: { id: 'resp_2', status: 'completed', usage: { input_tokens: 110, output_tokens: 6 } } }],
      ]
      for (const [name, data] of events)
        res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
      res.end()
    }

    const requestId = `resp-${randomUUID()}`
    const ac = new AbortController()
    try {
      await sendFrame(requestId, 0n, { case: 'runRequest', value: { conversationId: 'c-resp', requestedModel: { modelId: 'm-resp' } } })
      const iter = inference.runInferenceSSE({ requestId }, { signal: ac.signal })[Symbol.asyncIterator]()
      expect((await iter.next()).value.message.case).toBe('runReady')

      const base = [
        { role: Role.SYSTEM, content: { case: 'text' as const, value: 'Responses sys' } },
        { role: Role.USER, content: { case: 'text' as const, value: 'Read img.png' } },
      ]
      const t1 = await runTurn(iter, requestId, 1n, {
        invocationId: 'resp-1',
        request: { messages: base, tools: NATIVE_TOOLS, modelConfig: { maxTokens: 512 } },
      })
      expect(t1.endError).toBeUndefined()
      const msg1 = t1.responseInfo!.messages[0]
      expect(msg1.toolCalls[0]).toMatchObject({ toolCallId: 'call_resp_1', toolName: 'Read', args: { path: 'img.png' } })

      const t2 = await runTurn(iter, requestId, 2n, {
        invocationId: 'resp-2',
        request: {
          messages: [
            ...base,
            {
              role: Role.ASSISTANT,
              content: { case: 'text', value: '' },
              assistantPartOrder: msg1.assistantPartOrder,
              reasoningParts: msg1.reasoningParts,
              toolCalls: msg1.toolCalls,
            },
            {
              role: Role.TOOL,
              content: {
                case: 'toolContent',
                value: {
                  parts: [{
                    toolCallId: 'call_resp_1',
                    toolName: 'Read',
                    result: fromJson(ValueSchema, 'image loaded'),
                    experimentalContent: [{ part: { case: 'image', value: { data: TINY_PNG_B64, mimeType: 'image/png' } } }],
                  }],
                },
              },
            },
          ],
          tools: NATIVE_TOOLS,
          modelConfig: { maxTokens: 512 },
        },
      })
      expect(t2.endError).toBeUndefined()
      expect(t2.text).toBe('RESP_ROUNDTRIP_OK')

      const req2 = recordedRequests[1].body
      expect(req2.input).toContainEqual(expect.objectContaining({ id: 'rs_1', type: 'reasoning', encrypted_content: 'enc-xyz' }))
      expect(req2.input).toContainEqual({
        type: 'function_call_output',
        call_id: 'call_resp_1',
        output: [
          { type: 'input_text', text: 'image loaded' },
          { type: 'input_image', image_url: `data:image/png;base64,${TINY_PNG_B64}`, detail: 'high' },
        ],
      })

      // Turn 3: HTTP 400 model_not_found must be non-retryable Code.FailedPrecondition
      const t3 = await runTurn(iter, requestId, 3n, {
        invocationId: 'resp-400',
        request: { messages: base, modelConfig: { maxTokens: 128 } },
      })
      expect(t3.endError?.code).toBe(Code.FailedPrecondition)
      const details = fromBinary(ErrorDetailsSchema, t3.endError!.details[0].value).details
      expect(details?.isRetryable).toBe(false)

      await sendFrame(requestId, 4n, { case: 'finishRun', value: {} })
    }
    finally {
      ac.abort()
      closeSession(requestId)
    }
  })

  it('openai-chat: streams parallel tool calls and multi-turn tool results with cached token usage', async () => {
    recordedRequests.length = 0
    let turn = 0
    activeHandler = (_req, res) => {
      turn++
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (turn === 1) {
        const chunks = [
          { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gpt-4o', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'Read', arguments: '{"path":"a.txt"}' } }, { index: 1, id: 'call_b', type: 'function', function: { name: 'Read', arguments: '{"path":"b.txt"}' } }] }, finish_reason: null }] },
          { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gpt-4o', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 70, completion_tokens: 18, prompt_tokens_details: { cached_tokens: 20 } } },
        ]
        for (const chunk of chunks)
          res.write(`data: ${JSON.stringify(chunk)}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      const chunks = [
        { id: 'c2', object: 'chat.completion.chunk', created: 1, model: 'gpt-4o', choices: [{ index: 0, delta: { role: 'assistant', content: 'CHAT_PARALLEL_OK' }, finish_reason: null }] },
        { id: 'c2', object: 'chat.completion.chunk', created: 1, model: 'gpt-4o', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 95, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } } },
      ]
      for (const chunk of chunks)
        res.write(`data: ${JSON.stringify(chunk)}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    }

    const requestId = `chat-${randomUUID()}`
    const ac = new AbortController()
    try {
      await sendFrame(requestId, 0n, { case: 'runRequest', value: { conversationId: 'c-chat', requestedModel: { modelId: 'm-chat' } } })
      const iter = inference.runInferenceSSE({ requestId }, { signal: ac.signal })[Symbol.asyncIterator]()
      expect((await iter.next()).value.message.case).toBe('runReady')

      const base = [{ role: Role.USER, content: { case: 'text' as const, value: 'Read a and b' } }]
      const t1 = await runTurn(iter, requestId, 1n, {
        invocationId: 'chat-1',
        request: { messages: base, tools: NATIVE_TOOLS, modelConfig: { maxTokens: 512 } },
      })
      expect(t1.endError).toBeUndefined()
      const msg1 = t1.responseInfo!.messages[0]
      expect(msg1.toolCalls).toHaveLength(2)

      const t2 = await runTurn(iter, requestId, 2n, {
        invocationId: 'chat-2',
        request: {
          messages: [
            ...base,
            { role: Role.ASSISTANT, content: { case: 'text', value: '' }, assistantPartOrder: msg1.assistantPartOrder, toolCalls: msg1.toolCalls },
            {
              role: Role.TOOL,
              content: {
                case: 'toolContent',
                value: {
                  parts: [
                    { toolCallId: 'call_a', toolName: 'Read', result: fromJson(ValueSchema, '10') },
                    { toolCallId: 'call_b', toolName: 'Read', result: fromJson(ValueSchema, '20') },
                  ],
                },
              },
            },
          ],
          tools: NATIVE_TOOLS,
          modelConfig: { maxTokens: 512 },
        },
      })
      expect(t2.endError).toBeUndefined()
      expect(t2.text).toBe('CHAT_PARALLEL_OK')
      expect(t2.responses.find(r => r.case === 'extendedUsage')?.value).toMatchObject({ cacheReadTokens: 40, contextInputTokens: 95 })
      await sendFrame(requestId, 3n, { case: 'finishRun', value: {} })
    }
    finally {
      ac.abort()
      closeSession(requestId)
    }
  })

  it('gemini: preserves thinking->tool ordering, thoughtSignature round-trip, multi-system instruction, and functionResponse media parts', async () => {
    recordedRequests.length = 0
    let turn = 0
    activeHandler = (_req, res) => {
      turn++
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (turn === 1) {
        const chunks = [
          { candidates: [{ content: { role: 'model', parts: [{ thought: true, text: 'Plan read', thoughtSignature: 'gem-think-sig' }] } }] },
          { candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'gem_call_1', name: 'Read', args: { path: 'pic.png' } }, thoughtSignature: 'gem-tool-sig-xyz' }] } }], usageMetadata: { promptTokenCount: 55, candidatesTokenCount: 12 } },
        ]
        for (const chunk of chunks)
          res.write(`data: ${JSON.stringify(chunk)}\n\n`)
        res.end()
        return
      }
      const chunks = [
        { candidates: [{ content: { role: 'model', parts: [{ text: 'GEMINI_ROUNDTRIP_OK' }] } }], usageMetadata: { promptTokenCount: 88, candidatesTokenCount: 6 } },
      ]
      for (const chunk of chunks)
        res.write(`data: ${JSON.stringify(chunk)}\n\n`)
      res.end()
    }

    const requestId = `gem-${randomUUID()}`
    const ac = new AbortController()
    try {
      await sendFrame(requestId, 0n, { case: 'runRequest', value: { conversationId: 'c-gem', requestedModel: { modelId: 'm-gem' } } })
      const iter = inference.runInferenceSSE({ requestId }, { signal: ac.signal })[Symbol.asyncIterator]()
      expect((await iter.next()).value.message.case).toBe('runReady')

      const base = [
        { role: Role.SYSTEM, content: { case: 'text' as const, value: 'Gem sys 1' } },
        { role: Role.SYSTEM, content: { case: 'text' as const, value: 'Gem sys 2' } },
        { role: Role.USER, content: { case: 'text' as const, value: 'Inspect pic.png' } },
      ]
      const t1 = await runTurn(iter, requestId, 1n, {
        invocationId: 'gem-1',
        request: { messages: base, tools: NATIVE_TOOLS, modelConfig: { maxTokens: 512 } },
      })
      expect(t1.endError).toBeUndefined()
      // thinking_done must arrive BEFORE toolCallPart start!
      const thinkFinalIdx = t1.responses.findIndex(r => r.case === 'thinkingPart' && r.value.isFinal)
      const toolStartIdx = t1.responses.findIndex(r => r.case === 'toolCallPart' && !r.value.isComplete)
      expect(thinkFinalIdx).toBeGreaterThan(-1)
      expect(toolStartIdx).toBeGreaterThan(thinkFinalIdx)

      const msg1 = t1.responseInfo!.messages[0]
      expect(msg1.toolCalls[0]).toMatchObject({
        toolCallId: 'gem_call_1',
        toolName: 'Read',
        geminiThoughtSignature: 'gem-tool-sig-xyz',
        geminiThoughtSignatureModelName: 'gemini-3-pro',
      })

      const t2 = await runTurn(iter, requestId, 2n, {
        invocationId: 'gem-2',
        request: {
          messages: [
            ...base,
            {
              role: Role.ASSISTANT,
              content: { case: 'text', value: '' },
              assistantPartOrder: msg1.assistantPartOrder,
              reasoningParts: msg1.reasoningParts,
              toolCalls: msg1.toolCalls,
            },
            {
              role: Role.TOOL,
              content: {
                case: 'toolContent',
                value: {
                  parts: [{
                    toolCallId: 'gem_call_1',
                    toolName: 'Read',
                    result: fromJson(ValueSchema, { ok: true }),
                    experimentalContent: [{ part: { case: 'image', value: { data: TINY_PNG_B64, mimeType: 'image/png' } } }],
                  }],
                },
              },
            },
          ],
          tools: NATIVE_TOOLS,
          modelConfig: { maxTokens: 512 },
        },
      })
      expect(t2.endError).toBeUndefined()
      expect(t2.text).toBe('GEMINI_ROUNDTRIP_OK')

      const req2 = recordedRequests[1].body
      expect(req2.systemInstruction?.parts?.[0]?.text).toBe('Gem sys 1\n\nGem sys 2')
      expect(req2.contents[1].parts).toContainEqual(expect.objectContaining({
        functionCall: { name: 'Read', args: { path: 'pic.png' } },
        thoughtSignature: 'gem-tool-sig-xyz',
      }))
      expect(req2.contents[2].parts[0].functionResponse).toMatchObject({
        name: 'Read',
        parts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG_B64 } }],
      })
      await sendFrame(requestId, 3n, { case: 'finishRun', value: {} })
    }
    finally {
      ac.abort()
      closeSession(requestId)
    }
  })
})
