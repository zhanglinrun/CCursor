import type {
  InferenceAgentTool,
  InferenceContentPart,
  InferenceCoreMessage,
  InferenceToolCall,
  InferenceToolResultPart,
  RunInferenceInvokeModel,
} from '../../gen/runInference_v1_pb'
import type { LLMContentBlock, LLMMessage, LLMTool } from '../llm'
import type { InferenceModel } from './promptMetadata'
import * as zlib from 'node:zlib'
import { create, fromBinary, toJson } from '@bufbuild/protobuf'
import { ValueSchema } from '@bufbuild/protobuf/wkt'
import { Code, ConnectError } from '@connectrpc/connect'
import {
  InferenceAssistantPartKind,
  InferenceMessageRole,
  InferenceRequestedModelSchema,
  InferenceStreamRequestSchema,
  RunInferenceRequestEncoding,
} from '../../gen/runInference_v1_pb'
import { estimateRequestTokens } from '../agent/compactionStrategy'
import { capRequestOutput } from '../agent/usage'
import { resolveInferenceModel } from './promptMetadata'

const MAX_DECODED_REQUEST_BYTES = 32 * 1024 * 1024

function readRequest(invoke: RunInferenceInvokeModel) {
  const packed = invoke.compressedRequest
  if (invoke.deltaBase)
    throw new ConnectError('Delta requests are disabled for this run', Code.InvalidArgument)
  if (!packed && invoke.request)
    return invoke.request
  if (!packed || invoke.request || packed.decodedSize > MAX_DECODED_REQUEST_BYTES)
    throw new ConnectError('Invalid inference request envelope', Code.InvalidArgument)

  const decompress = packed.encoding === RunInferenceRequestEncoding.GZIP
    ? zlib.gunzipSync
    : packed.encoding === RunInferenceRequestEncoding.ZSTD ? zlib.zstdDecompressSync : undefined
  if (!decompress)
    throw new ConnectError('Unsupported inference request compression', Code.InvalidArgument)
  try {
    const decoded = decompress(packed.data, { maxOutputLength: MAX_DECODED_REQUEST_BYTES })
    if (packed.decodedSize && packed.decodedSize !== decoded.length)
      throw new Error('Decoded size does not match')
    return fromBinary(InferenceStreamRequestSchema, decoded)
  }
  catch (error) {
    throw new ConnectError('Invalid compressed inference request', Code.InvalidArgument, undefined, undefined, error)
  }
}

function image(data: string, mimeType?: string): Extract<LLMContentBlock, { type: 'image' }> {
  const url = /^data:([^;,]+);base64,/i.exec(data)
  return { type: 'image', data: url ? data.slice(url[0].length) : data, mimeType: mimeType || url?.[1] || 'image/png' }
}

function contentPart({ part }: InferenceContentPart): LLMContentBlock[] {
  switch (part.case) {
    case 'text':
      return [{ type: 'text', text: part.value.text }]
    case 'image':
      return [image(part.value.data, part.value.mimeType)]
    case 'file': {
      const { data, mediaType, filename } = part.value
      if (mediaType.startsWith('image/'))
        return [image(data, mediaType)]
      const textUri = /^data:[^,]*;base64,/i.exec(data)
      const text = mediaType.startsWith('text/') && textUri
        ? Buffer.from(data.slice(textUri[0].length), 'base64').toString('utf8')
        : data
      return [{ type: 'text', text: `[File: ${filename || 'unnamed'} (${mediaType})]\n${text}` }]
    }
    default:
      return []
  }
}

export function parseToolArguments(raw: string): Record<string, unknown> {
  if (!raw)
    return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { input: parsed }
  }
  catch {
    return { input: raw }
  }
}

function toolCall(call: InferenceToolCall): LLMContentBlock {
  const block = {
    type: 'tool_use' as const,
    id: call.toolCallId,
    name: call.toolName,
    input: call.args ? call.args as Record<string, unknown> : parseToolArguments(call.rawToolCallArgs ?? ''),
    ...(call.geminiThoughtSignature && {
      providerOptions: {
        cursor: {
          geminiThoughtSignature: call.geminiThoughtSignature,
          geminiThoughtSignatureModelName: call.geminiThoughtSignatureModelName,
        },
      },
    }),
  }
  return block
}

function toolResult(part: InferenceToolResultPart): LLMMessage {
  const raw = part.result ? toJson(ValueSchema, part.result) : undefined
  const media = part.experimentalContent.flatMap(contentPart)
  const images = media.filter(block => block.type === 'image')
  const text = media.flatMap(block => block.type === 'text' ? [block.text] : [])
  const result = typeof raw === 'string' ? raw : JSON.stringify(raw)
  return {
    role: 'tool',
    toolCallId: part.toolCallId,
    toolName: part.toolName,
    isError: part.cursorToolCallIsError ?? part.isError,
    content: [result, ...text].filter(Boolean).join('\n'),
    toolResult: { raw, ...(images.length > 0 && { images }) },
  }
}

function assistantContent(
  message: InferenceCoreMessage,
  text: string,
  parts: LLMContentBlock[],
  targetContext?: { providerType: string, model: string },
): LLMContentBlock[] {
  const reasoning = message.reasoningParts.map<LLMContentBlock>(part => ({
    type: 'thinking',
    text: part.text,
    signature: part.signature,
    sourceModel: part.modelName
      ? (targetContext && part.modelName === targetContext.model ? `${targetContext.providerType}:${part.modelName}` : part.modelName)
      : undefined,
    ...(part.isRedacted && { providerOptions: { cursor: { isRedacted: true, redactedData: part.redactedData } } }),
  }))
  const tools = message.toolCalls.map(toolCall)
  const textParts = message.assistantTextParts.length ? message.assistantTextParts : text ? [text] : []
  const byKind = new Map<InferenceAssistantPartKind, LLMContentBlock[]>([
    [InferenceAssistantPartKind.REASONING, reasoning],
    [InferenceAssistantPartKind.TEXT, textParts.map(text => ({ type: 'text', text }))],
    [InferenceAssistantPartKind.TOOL_CALL, tools],
  ])
  if (message.assistantPartOrder.length) {
    const positions = new Map<InferenceAssistantPartKind, number>()
    const ordered = message.assistantPartOrder.map((kind) => {
      const index = positions.get(kind) ?? 0
      positions.set(kind, index + 1)
      return byKind.get(kind)?.[index]
    })
    if (ordered.every(block => block !== undefined) && [...byKind].every(([kind, blocks]) => (positions.get(kind) ?? 0) === blocks.length))
      return [...ordered, ...parts]
  }
  return [...reasoning, ...byKind.get(InferenceAssistantPartKind.TEXT)!, ...parts, ...tools]
}

export function decodeMessages(
  messages: InferenceCoreMessage[],
  targetContext?: { providerType: string, model: string },
): LLMMessage[] {
  return messages.flatMap<LLMMessage>((message) => {
    const { content } = message
    const text = content.case === 'text' ? content.value : ''
    const parts = content.case === 'parts' ? content.value.parts.flatMap(contentPart) : []
    switch (message.role) {
      case InferenceMessageRole.SYSTEM:
        return [{ role: 'system', content: text || parts }]
      case InferenceMessageRole.USER:
        return [{ role: 'user', content: content.case === 'parts' ? parts : text }]
      case InferenceMessageRole.ASSISTANT:
        return [{ role: 'assistant', content: assistantContent(message, text, parts, targetContext) }]
      case InferenceMessageRole.TOOL:
        return content.case === 'toolContent' ? content.value.parts.map(toolResult) : []
      default:
        return []
    }
  })
}

function decodeTool(tool: InferenceAgentTool): LLMTool {
  const { name, description, parameters, customToolFormat } = tool
  if (parameters)
    return { name, description, inputSchema: parameters as Record<string, unknown> }
  if (customToolFormat) {
    const { definition, syntax } = customToolFormat
    return {
      name,
      description: [description, definition && `Input format (${syntax || customToolFormat.type}):\n${definition}`].filter(Boolean).join('\n\n'),
      inputSchema: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] },
    }
  }
  return { name, description, inputSchema: { type: 'object', properties: {} } }
}

export function decodeInvocation(invoke: RunInferenceInvokeModel, main: InferenceModel, conversationId: string) {
  const stream = readRequest(invoke)
  const requested = stream.requestedModel
  let selection = main
  if (requested?.modelId && requested.modelId !== main.modelId) {
    selection = resolveInferenceModel(requested)
  }
  else if (requested?.parameters.length) {
    const params = new Map(main.requested.parameters?.map(p => [p.id, p]))
    for (const param of requested.parameters)
      params.set(param.id, param)
    selection = resolveInferenceModel({ ...requested, modelId: main.modelId, parameters: [...params.values()] })
  }
  else if (!requested && stream.modelId && stream.modelId !== main.runtime.model && stream.modelId !== main.modelId) {
    selection = resolveInferenceModel(create(InferenceRequestedModelSchema, { modelId: stream.modelId }))
  }

  const { runtime, model, thinking, fast, contextTokenLimit } = selection
  const messages = decodeMessages(stream.messages, { providerType: runtime.providerType, model: runtime.model })
  const tools = stream.tools.map(decodeTool)
  const requestedMax = stream.modelConfig?.maxTokens ?? 0
  const maxTokens = model.noMaxTokens
    ? undefined
    : requestedMax > 0 ? Math.min(requestedMax, runtime.maxOutputTokens) : runtime.maxOutputTokens
  const { request } = runtime.prepareStreamRequest(
    messages,
    tools,
    maxTokens,
    undefined,
    thinking,
    stream.conversationId || conversationId,
    false,
    fast,
    undefined,
    contextTokenLimit,
    [], // The native loop supplies the entire tool list.
  )
  return {
    selection,
    request: capRequestOutput(request, contextTokenLimit, estimateRequestTokens(request.messages, tools)),
  }
}
