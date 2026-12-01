import type { AgentServerMessage } from '../gen/agent_v1_pb'
import type { ProviderPromptProfile } from '../handlers/llm/promptProfile'
import type { LLMStreamRequest } from '../handlers/llm/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeAgentDatabase, resetAgentDatabaseForTests } from '../database/sqlite'
import { resetBlobCacheForTests } from '../handlers/agent/blobStore'
import { handleConversationRun } from '../handlers/agent/conversationRuntime'
import { buildMessages, parseRunRequest } from '../handlers/agent/protocol'
import { createEphemeralSession, pushSessionMessage } from '../handlers/agent/session'
import { isParallelReadOnlyToolCall } from '../handlers/agent/toolRuntime'
import { resolveProviderRuntime } from '../handlers/llm'
import { getProviderToolCatalog } from '../handlers/llm/toolCatalog'

const fetchMock = vi.hoisted(() => vi.fn())
vi.mock('../handlers/llm/proxyFetch', () => ({ createProxiedFetch: () => fetchMock }))

beforeEach(async () => {
  await resetAgentDatabaseForTests()
  resetBlobCacheForTests()
})

afterEach(async () => {
  vi.restoreAllMocks()
  fetchMock.mockReset()
  await closeAgentDatabase()
  resetBlobCacheForTests()
})

function sseResponse(chunks: unknown[]): Response {
  return new Response(`${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function makeParsedRun(modelId = 'gpt-5.4-medium') {
  return parseRunRequest({
    runRequest: {
      conversationId: 'conv-parallel-readonly',
      modelDetails: { modelId },
      action: {
        userMessageAction: {
          userMessage: { text: 'Inspect files', mode: 'AGENT_MODE_AGENT' },
          requestContext: { env: { workspacePaths: ['/workspace'] } },
        },
      },
    },
  })
}

describe('anthropic parallel tool calling prompt', () => {
  it('includes <maximize_parallel_tool_calls> for Anthropic models while keeping Gemini-only sections scoped', () => {
    const [anthropicSystem] = buildMessages(makeParsedRun('claude-sonnet-4'))
    const anthropicText = String(anthropicSystem.content)
    expect(anthropicText).toContain('<maximize_parallel_tool_calls>')
    expect(anthropicText).not.toContain('<maximize_context_understanding>')
    expect(anthropicText).not.toContain('<no_reverts>')

    const geminiCatalog = getProviderToolCatalog('gemini', 'main')
    const geminiProfile: ProviderPromptProfile = {
      provider: 'gemini',
      variant: 'main',
      systemPromptStyle: 'gemini-main',
      observedSystemPromptHashes: [],
      promptVocabulary: geminiCatalog.promptVocabulary,
      toolCatalog: geminiCatalog,
      apiModel: 'gemini-2.5-pro',
      thinking: true,
    }
    const [geminiSystem] = buildMessages(makeParsedRun('gemini-2.5-pro'), geminiProfile)
    const geminiText = String(geminiSystem.content)
    expect(geminiText).toContain('<maximize_parallel_tool_calls>')
    expect(geminiText).toContain('<maximize_context_understanding>')
    expect(geminiText).toContain('<no_reverts>')
  })
})

describe('isParallelReadOnlyToolCall', () => {
  it('allows strictly read-only client exec tools including unwrapped cursor dynamic builtins', () => {
    expect(isParallelReadOnlyToolCall({ callId: '1', name: 'Read', input: { path: 'a.ts' } }, [])).toBe(true)
    expect(isParallelReadOnlyToolCall({ callId: '2', name: 'Grep', input: { pattern: 'foo' } }, [])).toBe(true)
    expect(isParallelReadOnlyToolCall({ callId: '3', name: 'Glob', input: { glob_pattern: '*.ts' } }, [])).toBe(true)
    expect(isParallelReadOnlyToolCall({ callId: '4', name: 'ReadLints', input: {} }, [])).toBe(true)
    expect(isParallelReadOnlyToolCall({ callId: '5', name: 'ListMcpResources', input: {} }, [])).toBe(true)
    expect(isParallelReadOnlyToolCall(
      { callId: '6', name: 'CallDynamicTool', input: { namespace: 'cursor', toolName: 'ReadLints', arguments: {} } },
      [],
      [{ tool: 'ReadLints' }],
    )).toBe(true)
  })

  it('rejects side-effecting, interactive, download-capable, and invalid tools', () => {
    expect(isParallelReadOnlyToolCall({ callId: '1', name: 'Shell', input: { command: 'ls' } }, [])).toBe(false)
    expect(isParallelReadOnlyToolCall({ callId: '2', name: 'Edit', input: { path: 'a.ts' } }, [])).toBe(false)
    expect(isParallelReadOnlyToolCall({ callId: '3', name: 'Write', input: { path: 'a.ts' } }, [])).toBe(false)
    expect(isParallelReadOnlyToolCall({ callId: '4', name: 'ApplyPatch', input: {} }, [])).toBe(false)
    expect(isParallelReadOnlyToolCall({ callId: '5', name: 'Delete', input: { path: 'a.ts' } }, [])).toBe(false)
    expect(isParallelReadOnlyToolCall({ callId: '6', name: 'FetchMcpResource', input: { server: 's', uri: 'u' } }, [])).toBe(false)
    expect(isParallelReadOnlyToolCall({ callId: '7', name: 'AskQuestion', input: {} }, [])).toBe(false)
    expect(isParallelReadOnlyToolCall({ callId: '8', name: 'WebFetch', input: { url: 'https://example.com' } }, [])).toBe(false)
    expect(isParallelReadOnlyToolCall(
      { callId: '9', name: 'CallDynamicTool', input: { namespace: 'cursor', toolName: 'UnknownTool', arguments: {} } },
      [],
      [{ tool: 'ReadLints' }],
    )).toBe(false)
  })
})

describe('parallel read-only tool execution in Phase 2', () => {
  it('dispatches consecutive read-only exec tools concurrently and finalizes results in original call order', async () => {
    const parsed = makeParsedRun('gpt-5.4-medium')
    const session = createEphemeralSession('req-parallel-1')
    const capturedRequests: LLMStreamRequest[] = []
    const provider = resolveProviderRuntime(parsed.modelId).provider
    const originalStream = provider.stream.bind(provider)
    vi.spyOn(provider, 'stream').mockImplementation((request) => {
      capturedRequests.push(structuredClone(request))
      return originalStream(request)
    })

    fetchMock
      .mockResolvedValueOnce(sseResponse([
        {
          choices: [{
            delta: {
              tool_calls: [
                { index: 0, id: 'call-1', type: 'function', function: { name: 'ReadFile', arguments: '{"path":"/workspace/a.ts"}' } },
                { index: 1, id: 'call-2', type: 'function', function: { name: 'ReadFile', arguments: '{"path":"/workspace/b.ts"}' } },
                { index: 2, id: 'call-3', type: 'function', function: { name: 'Grep', arguments: '{"pattern":"hello","path":"/workspace"}' } },
              ],
            },
            finish_reason: 'tool_calls',
          }],
        },
      ]))
      .mockResolvedValueOnce(sseResponse([
        { choices: [{ delta: { content: 'All inspected.' }, finish_reason: 'stop' }] },
      ]))

    const execDispatched: Array<{ id: number, execId: string, caseName: string }> = []
    const completedOrder: string[] = []
    const iter = handleConversationRun(parsed, session)[Symbol.asyncIterator]()

    // Pull frames until all 3 execServerMessages have been emitted WITHOUT pushing any client response yet.
    while (execDispatched.length < 3) {
      const next = await iter.next()
      expect(next.done).toBe(false)
      const frame = next.value as AgentServerMessage
      if (frame.message.case === 'execServerMessage') {
        execDispatched.push({
          id: frame.message.value.id,
          execId: frame.message.value.execId,
          caseName: frame.message.value.message.case ?? '',
        })
      }
    }

    expect(execDispatched.map(e => e.execId)).toEqual(['call-1-exec', 'call-2-exec', 'call-3-exec'])

    // Reply out of order (call-3 -> call-2 -> call-1), with streamClose before execClientMessage on call-2.
    pushSessionMessage(session, {
      execClientMessage: {
        id: execDispatched[2].id,
        grepResult: {
          success: {
            workspaceResults: {
              '/workspace': {
                content: {
                  matches: [{ file: '/workspace/a.ts', matches: [{ lineNumber: 1, content: 'hello' }] }],
                },
              },
            },
          },
        },
      },
    })
    pushSessionMessage(session, { execClientControlMessage: { streamClose: { id: execDispatched[2].id } } })

    pushSessionMessage(session, { execClientControlMessage: { streamClose: { id: execDispatched[1].id } } })
    pushSessionMessage(session, {
      execClientMessage: {
        id: execDispatched[1].id,
        readResult: { success: { path: '/workspace/b.ts', content: 'CONTENT_B', totalLines: 1 } },
      },
    })

    pushSessionMessage(session, {
      execClientMessage: {
        id: execDispatched[0].id,
        readResult: { success: { path: '/workspace/a.ts', content: 'CONTENT_A', totalLines: 1 } },
      },
    })
    pushSessionMessage(session, { execClientControlMessage: { streamClose: { id: execDispatched[0].id } } })

    for (;;) {
      const next = await iter.next()
      if (next.done)
        break
      const frame = next.value as AgentServerMessage
      if (frame.message.case === 'interactionUpdate' && frame.message.value.message.case === 'toolCallCompleted')
        completedOrder.push(frame.message.value.message.value.callId)
    }

    expect(completedOrder).toEqual(['call-1', 'call-2', 'call-3'])
    expect(capturedRequests).toHaveLength(2)
    const round1ToolMsgs = capturedRequests[1].messages.filter(m => m.role === 'tool')
    expect(round1ToolMsgs.map(m => m.toolCallId)).toEqual(['call-1', 'call-2', 'call-3'])
    expect(String(round1ToolMsgs[0].content)).toContain('CONTENT_A')
    expect(String(round1ToolMsgs[1].content)).toContain('CONTENT_B')
    expect(String(round1ToolMsgs[2].content)).toContain('hello')
  })

  it('uses side-effecting tools as serial barriers between read-only parallel batches', async () => {
    const parsed = makeParsedRun('gpt-5.4-medium')
    const session = createEphemeralSession('req-parallel-barrier')

    fetchMock
      .mockResolvedValueOnce(sseResponse([
        {
          choices: [{
            delta: {
              tool_calls: [
                { index: 0, id: 'r1', type: 'function', function: { name: 'ReadFile', arguments: '{"path":"/workspace/1.ts"}' } },
                { index: 1, id: 'r2', type: 'function', function: { name: 'ReadFile', arguments: '{"path":"/workspace/2.ts"}' } },
                { index: 2, id: 'sh', type: 'function', function: { name: 'Shell', arguments: '{"command":"echo ok"}' } },
                { index: 3, id: 'r3', type: 'function', function: { name: 'ReadFile', arguments: '{"path":"/workspace/3.ts"}' } },
                { index: 4, id: 'r4', type: 'function', function: { name: 'ReadFile', arguments: '{"path":"/workspace/4.ts"}' } },
              ],
            },
            finish_reason: 'tool_calls',
          }],
        },
      ]))
      .mockResolvedValueOnce(sseResponse([
        { choices: [{ delta: { content: 'Done.' }, finish_reason: 'stop' }] },
      ]))

    const iter = handleConversationRun(parsed, session)[Symbol.asyncIterator]()
    const events: string[] = []
    const pullExecs = async (expectedCount: number) => {
      const found: Array<{ id: number, execId: string }> = []
      while (found.length < expectedCount) {
        const next = await iter.next()
        expect(next.done).toBe(false)
        const frame = next.value as AgentServerMessage
        if (frame.message.case === 'execServerMessage') {
          events.push(`exec:${frame.message.value.execId}`)
          found.push({ id: frame.message.value.id, execId: frame.message.value.execId })
        }
        else if (frame.message.case === 'interactionUpdate' && frame.message.value.message.case === 'toolCallCompleted') {
          events.push(`done:${frame.message.value.message.value.callId}`)
        }
      }
      return found
    }

    // Batch 1: r1 and r2 launch together; Shell must NOT be launched yet.
    const batch1 = await pullExecs(2)
    expect(batch1.map(e => e.execId)).toEqual(['r1-exec', 'r2-exec'])
    for (const item of batch1) {
      pushSessionMessage(session, {
        execClientMessage: {
          id: item.id,
          readResult: { success: { path: `/workspace/${item.execId}.ts`, content: item.execId, totalLines: 1 } },
        },
      })
      pushSessionMessage(session, { execClientControlMessage: { streamClose: { id: item.id } } })
    }

    // Barrier: Shell runs alone after batch 1 completes.
    const shellExec = await pullExecs(1)
    expect(shellExec[0].execId).toBe('sh-exec')
    pushSessionMessage(session, {
      execClientMessage: {
        id: shellExec[0].id,
        shellStream: { exit: { code: 0, cwd: '/workspace', localExecutionTimeMs: 5 } },
      },
    })
    pushSessionMessage(session, { execClientControlMessage: { streamClose: { id: shellExec[0].id } } })

    // Batch 2: r3 and r4 launch together only after Shell completes.
    const batch2 = await pullExecs(2)
    expect(batch2.map(e => e.execId)).toEqual(['r3-exec', 'r4-exec'])
    for (const item of batch2) {
      pushSessionMessage(session, {
        execClientMessage: {
          id: item.id,
          readResult: { success: { path: `/workspace/${item.execId}.ts`, content: item.execId, totalLines: 1 } },
        },
      })
      pushSessionMessage(session, { execClientControlMessage: { streamClose: { id: item.id } } })
    }

    for (;;) {
      const next = await iter.next()
      if (next.done)
        break
      const frame = next.value as AgentServerMessage
      if (frame.message.case === 'interactionUpdate' && frame.message.value.message.case === 'toolCallCompleted')
        events.push(`done:${frame.message.value.message.value.callId}`)
    }

    expect(events).toEqual([
      'exec:r1-exec',
      'exec:r2-exec',
      'done:r1',
      'done:r2',
      'exec:sh-exec',
      'done:sh',
      'exec:r3-exec',
      'exec:r4-exec',
      'done:r3',
      'done:r4',
    ])
  })
})
