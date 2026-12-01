import type { JsonObject, MessageInitShape } from '@bufbuild/protobuf'
import type {
  InferenceReasoningPartSchema,
  InferenceStreamResponseSchema,
  InferenceToolCallSchema,
  RunInferenceClientMessage,
  RunInferenceInvocationErrorSchema,
  RunInferenceInvokeModel,
  RunInferenceServerMessage,
} from '../../gen/runInference_v1_pb'
import type { InferenceModel } from './promptMetadata'
import { randomUUID } from 'node:crypto'
import { create, toBinary } from '@bufbuild/protobuf'
import { Code, ConnectError } from '@connectrpc/connect'
import { normalizeUsage } from '../../../shared/usageTypes'
import { ErrorDetailsSchema } from '../../gen/aiserver_v1_shared_pb'
import {
  InferenceAssistantPartKind,
  InferenceMessageRole,
  RunInferenceServerMessageSchema,
} from '../../gen/runInference_v1_pb'
import { logger } from '../../logger'
import { recordUsage } from '../../stats/usageStore'
import { makeModelNotFoundError, makeProviderError } from '../errors'
import { openProviderStream } from '../llm/providerStream'
import { ModelNotFoundError } from '../models/mapper'
import { decodeInvocation, parseToolArguments } from './codec'
import { buildRunReady, findSubagentModel, getSubagentModelPolicies, resolveInferenceModel } from './promptMetadata'

type Response = NonNullable<MessageInitShape<typeof InferenceStreamResponseSchema>['response']>
type ServerMessage = NonNullable<MessageInitShape<typeof RunInferenceServerMessageSchema>['message']>

function asConnectError(error: unknown): ConnectError {
  if (error instanceof ModelNotFoundError)
    return makeModelNotFoundError(error.modelId)
  return error instanceof ConnectError ? error : makeProviderError(error)
}

function invocationError(error: unknown): MessageInitShape<typeof RunInferenceInvocationErrorSchema> {
  const normalized = asConnectError(error)
  const details = normalized.findDetails(ErrorDetailsSchema)
  return {
    code: normalized.code,
    message: normalized.rawMessage,
    details: (details.length ? details : makeProviderError(error).findDetails(ErrorDetailsSchema)).map(value => ({
      type: ErrorDetailsSchema.typeName,
      value: toBinary(ErrorDetailsSchema, value),
    })),
  }
}

export class InferenceQueue<T> {
  private items: T[] = []
  private closed = false
  private wake?: () => void

  push(item: T) {
    if (!this.closed) {
      this.items.push(item)
      this.wake?.()
    }
  }

  close() {
    this.closed = true
    this.wake?.()
  }

  async* [Symbol.asyncIterator]() {
    while (!this.closed || this.items.length) {
      const items = this.items
      this.items = []
      yield* items
      if (!this.closed && !this.items.length)
        await new Promise<void>(resolve => this.wake = resolve)
      this.wake = undefined
    }
  }
}

interface StreamedTool {
  name: string
  args: string
  index: number
  thoughtSignature?: string
  complete?: boolean
}

async function streamInvocation(
  invoke: RunInferenceInvokeModel,
  main: InferenceModel,
  conversationId: string,
  signal: AbortSignal,
  emit: (response: Response) => void,
) {
  const start = performance.now()
  const { invocationId } = invoke
  const { selection, request } = decodeInvocation(invoke, main, conversationId)
  const { runtime } = selection
  const responseId = randomUUID()
  const createdAt = BigInt(Date.now())
  const order: InferenceAssistantPartKind[] = []
  const texts: string[] = []
  const reasoning: MessageInitShape<typeof InferenceReasoningPartSchema>[] = []
  const tools = new Map<string, StreamedTool>()
  const calls: MessageInitShape<typeof InferenceToolCallSchema>[] = []
  let thinking: MessageInitShape<typeof InferenceReasoningPartSchema> | undefined
  let ttftMs: number | undefined

  const finishTool = (id: string, tool: StreamedTool, raw = tool.args) => {
    if (tool.complete)
      return
    tool.complete = true
    const parsedArgs = parseToolArguments(raw)
    const args = JSON.stringify(parsedArgs)
    calls[tool.index] = {
      toolCallId: id,
      toolName: tool.name,
      args: parsedArgs as JsonObject,
      rawToolCallArgs: args,
      ...(tool.thoughtSignature
        ? { geminiThoughtSignature: tool.thoughtSignature, geminiThoughtSignatureModelName: runtime.model }
        : {}),
    }
    emit({
      case: 'toolCallPart',
      value: {
        toolCallId: id,
        toolName: tool.name,
        toolIndex: tool.index,
        args,
        isComplete: true,
        ...(tool.thoughtSignature ? { callSignature: tool.thoughtSignature } : {}),
      },
    })
  }

  const beginThinking = () => {
    if (!thinking) {
      thinking = { text: '', modelName: runtime.model }
      reasoning.push(thinking)
      order.push(InferenceAssistantPartKind.REASONING)
    }
    return thinking
  }

  const stream = openProviderStream(runtime.provider, request, signal)
  for await (const event of stream.events) {
    if (ttftMs === undefined && (event.type === 'text_delta' || event.type === 'thinking_delta' || event.type === 'tool_use_start'))
      ttftMs = Math.round(performance.now() - start)
    switch (event.type) {
      case 'thinking_delta': {
        const block = beginThinking()
        block.text = (block.text ?? '') + event.text
        emit({ case: 'thinkingPart', value: { text: event.text, modelName: runtime.model } })
        break
      }
      case 'thinking_done':
        if (event.redactedData !== undefined) {
          reasoning.push({ isRedacted: true, text: '', redactedData: event.redactedData, modelName: runtime.model })
          order.push(InferenceAssistantPartKind.REASONING)
          emit({ case: 'thinkingPart', value: { text: '', redactedData: event.redactedData, isFinal: true, modelName: runtime.model } })
        }
        else if (thinking || event.signature) {
          beginThinking().signature = event.signature
          emit({ case: 'thinkingPart', value: { signature: event.signature, isFinal: true, modelName: runtime.model } })
          thinking = undefined
        }
        break
      case 'text_delta':
        if (order.at(-1) === InferenceAssistantPartKind.TEXT) {
          texts[texts.length - 1] += event.text
        }
        else {
          texts.push(event.text)
          order.push(InferenceAssistantPartKind.TEXT)
        }
        emit({ case: 'textPart', value: { text: event.text } })
        break
      case 'tool_use_start': {
        if (tools.has(event.id))
          break
        const index = tools.size
        tools.set(event.id, { name: event.name, args: '', index, thoughtSignature: event.thoughtSignature })
        order.push(InferenceAssistantPartKind.TOOL_CALL)
        emit({ case: 'toolCallPart', value: { toolCallId: event.id, toolName: event.name, toolIndex: index } })
        break
      }
      case 'tool_use_delta': {
        const tool = tools.get(event.id)
        if (tool && !tool.complete) {
          tool.args += event.input
          // The client distinguishes a delta from a start by the absence of toolName.
          emit({ case: 'toolCallPart', value: { toolCallId: event.id, toolIndex: tool.index, args: event.input } })
        }
        break
      }
      case 'tool_use_done': {
        const tool = tools.get(event.id)
        if (tool) {
          if (event.thoughtSignature && !tool.thoughtSignature)
            tool.thoughtSignature = event.thoughtSignature
          finishTool(event.id, tool, event.arguments)
        }
        break
      }
      case 'done': {
        for (const [id, tool] of tools)
          finishTool(id, tool)
        const usage = normalizeUsage(runtime.providerType, event.usage)
        recordUsage({
          ts: Date.now(),
          provider: runtime.providerName,
          providerId: runtime.providerId,
          providerType: runtime.providerType,
          model: runtime.model,
          ...usage,
        })
        emit({
          case: 'usage',
          value: {
            promptTokens: usage.promptTokens,
            completionTokens: usage.outputTokens,
            totalTokens: usage.promptTokens + usage.outputTokens,
          },
        })
        emit({
          case: 'extendedUsage',
          value: {
            inputTokens: usage.nonCachedInputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens,
            cacheWriteTokens: usage.cacheWriteTokens,
            maxTokens: selection.contextTokenLimit,
            contextInputTokens: usage.promptTokens,
          },
        })
        emit({ case: 'invocationId', value: { invocationId } })
        emit({
          case: 'responseInfo',
          value: {
            id: responseId,
            model: runtime.model,
            createdAt,
            supportsSelfSummary: true,
            messages: [{
              id: responseId,
              role: InferenceMessageRole.ASSISTANT,
              content: texts.join(''),
              assistantTextParts: texts,
              assistantPartOrder: order,
              reasoningParts: reasoning,
              toolCalls: calls,
            }],
          },
        })
        emit({ case: 'textPart', value: { text: '', isFinal: true } })
        logger.info({ conversationId, invocationId, model: runtime.model, ttftMs, durationMs: Math.round(performance.now() - start), ...usage }, '[INFERENCE] invocation finished')
        return
      }
    }
  }
  throw new ConnectError('Model stream ended before reporting completion', Code.Unavailable)
}

export async function* runInference(
  input: AsyncIterable<RunInferenceClientMessage>,
  signal: AbortSignal,
): AsyncGenerator<RunInferenceServerMessage> {
  const output = new InferenceQueue<RunInferenceServerMessage>()
  const active = new Map<string, { controller: AbortController, done: Promise<void> }>()
  const iterator = input[Symbol.asyncIterator]()
  let seq = 0n
  let acked = 0n
  let conversationId = ''
  let model: InferenceModel | undefined
  let terminal: ConnectError | undefined
  let closed = false
  const emit = (message: ServerMessage) => {
    if (!closed)
      output.push(create(RunInferenceServerMessageSchema, { seq: ++seq, message }))
  }
  const close = () => {
    if (closed)
      return
    closed = true
    for (const { controller } of active.values())
      controller.abort()
    active.clear()
    output.close()
  }
  const startTimeout = setTimeout(() => {
    terminal = new ConnectError('Timed out waiting for the inference run request', Code.DeadlineExceeded)
    close()
  }, 30_000).unref()
  signal.addEventListener('abort', close, { once: true })
  if (signal.aborted)
    close()

  void (async () => {
    try {
      for (;;) {
        if (closed)
          break
        const frame = await iterator.next()
        if (closed)
          break
        if (frame.done) {
          await Promise.all([...active.values()].map(({ done }) => done))
          break
        }
        const { message, appendSeq } = frame.value
        if (appendSeq > acked)
          acked = appendSeq
        switch (message.case) {
          case 'runRequest':
            if (!model) {
              clearTimeout(startTimeout)
              conversationId = message.value.conversationId
              model = resolveInferenceModel(message.value.requestedModel)
              emit({ case: 'runReady', value: buildRunReady(message.value, model) })
            }
            break
          case 'invokeModel': {
            const { invocationId } = message.value
            if (!model || !invocationId) {
              emit({
                case: 'invocationEnd',
                value: { invocationId, error: { code: Code.FailedPrecondition, message: 'A run request and invocation ID are required' } },
              })
              break
            }
            if (active.has(invocationId))
              break
            const controller = new AbortController()
            const end = (error?: ReturnType<typeof invocationError>) => {
              if (active.get(invocationId)?.controller === controller) {
                active.delete(invocationId)
                emit({ case: 'invocationEnd', value: { invocationId, error } })
              }
            }
            const done = streamInvocation(message.value, model, conversationId, controller.signal, (response) => {
              if (!controller.signal.aborted)
                emit({ case: 'invocationResponse', value: { invocationId, response: { response } } })
            }).then(() => end(), (error) => {
              if (!controller.signal.aborted) {
                const detail = error instanceof Error ? error.message : String(error)
                logger.warn({ conversationId, invocationId, error: asConnectError(error).rawMessage, detail, stack: error instanceof Error ? error.stack : undefined }, '[INFERENCE] invocation failed')
                end(invocationError(error))
              }
            })
            active.set(invocationId, { controller, done })
            break
          }
          case 'cancelInvocation': {
            const { invocationId } = message.value
            const invocation = active.get(invocationId)
            if (invocation) {
              active.delete(invocationId)
              invocation.controller.abort()
              emit({ case: 'invocationEnd', value: { invocationId, error: { code: Code.Canceled, message: 'Invocation canceled' } } })
            }
            break
          }
          case 'resolveSubagentModels': {
            const { resolutionId, requestedModels } = message.value
            const models = getSubagentModelPolicies(model?.modelId)
            emit({
              case: 'subagentModelsResolved',
              value: {
                resolutionId,
                models: requestedModels.map((requested) => {
                  const policy = findSubagentModel(requested, models)
                  return { requested, resolvedSlug: policy?.slug, policy }
                }),
              },
            })
            break
          }
          case 'clientHeartbeat':
            emit({ case: 'heartbeat', value: { clientSeqAcked: acked } })
            break
          case 'resume':
            throw new ConnectError('Inference stream resumption is disabled', Code.FailedPrecondition)
          case 'finishRun':
            return
        }
      }
    }
    catch (error) {
      terminal = asConnectError(error)
    }
    finally {
      close()
    }
  })()

  try {
    for await (const message of output) {
      if (signal.aborted)
        return
      yield message
    }
    if (terminal && !signal.aborted)
      throw terminal
  }
  finally {
    clearTimeout(startTimeout)
    signal.removeEventListener('abort', close)
    close()
    void Promise.resolve().then(() => iterator.return?.()).catch(() => {})
  }
}
