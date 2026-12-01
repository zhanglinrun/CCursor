import type { AgentServerMessage } from '../gen/agent_v1_pb'
import type { LLMMessage } from '../handlers/llm/types'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadPersistedBlobsBatch, persistBlob, pruneStaleBlobs } from '../database/blobs'
import { closeAgentDatabase, getAgentDatabase, resetAgentDatabaseForTests } from '../database/sqlite'
import { encodeBlob } from '../handlers/agent/blob'
import { getCachedBlob, resetBlobCacheForTests, warmupBlobsAsync } from '../handlers/agent/blobStore'
import { rebuildConversationHistory } from '../handlers/agent/historyManager'
import { buildMessages, buildTurnDynamicContext, parseRunRequest } from '../handlers/agent/protocol'
import {
  isDebugLoggingEnabled,
  logger,
  removeWindowLogLevel,
  resetLogLevelFilters,
  setFileLoggingActive,
  setOwnerLogLevel,
  setWindowLogLevel,
  streamLogger,
} from '../logger'

function noopFrames() {
  return function* (): Generator<AgentServerMessage, void, void> {}
}

function drainGenerator<T>(gen: Generator<AgentServerMessage, T, void>): T {
  for (;;) {
    const next = gen.next()
    if (next.done)
      return next.value
  }
}

beforeEach(async () => {
  await resetAgentDatabaseForTests()
  resetBlobCacheForTests()
  resetLogLevelFilters()
})

afterEach(async () => {
  resetLogLevelFilters()
  await closeAgentDatabase()
  resetBlobCacheForTests()
})

describe('multi-turn prompt cache preservation', () => {
  it('preserves historical preamble when system prompt is unchanged and attaches fresh turn dynamic context to current user message', async () => {
    const systemText = 'Stable Anthropic system prompt'
    const turn1Preamble = '<user_info>\nWorkspace Path: /workspace\n</user_info>\n\n<ide_state><file path="/a.ts" cursorLine="10" /></ide_state>'
    const sysBlob = encodeBlob({ role: 'system', content: systemText })
    const preBlob = encodeBlob({ role: 'user', content: turn1Preamble })
    const u1Blob = encodeBlob({ role: 'user', content: '<user_query>\nturn 1\n</user_query>' })
    const a1Blob = encodeBlob({ role: 'assistant', content: 'turn 1 answer' })
    for (const blob of [sysBlob, preBlob, u1Blob, a1Blob])
      await persistBlob(blob.blobId, blob.blobData)
    await warmupBlobsAsync([sysBlob.blobId, preBlob.blobId, u1Blob.blobId, a1Blob.blobId])

    const turn2Parsed = parseRunRequest({
      runRequest: {
        conversationId: 'conv-cache-preserve',
        modelDetails: { modelId: 'claude-sonnet-4' },
        action: {
          userMessageAction: {
            userMessage: {
              text: 'turn 2',
              mode: 'AGENT_MODE_AGENT',
              selectedContext: {
                invocationContext: {
                  ideState: {
                    currentlyVisibleFiles: [{ absolutePath: '/b.ts', cursorPosition: { line: 42 } }],
                  },
                },
              },
            },
            requestContext: {
              fileContents: { '/b.ts': 'export const answer = 42\n' },
            },
          },
        },
      },
    })
    const turn2Dynamic = buildTurnDynamicContext(turn2Parsed)
    const turn2Preamble = '<user_info>\nWorkspace Path: /workspace\n</user_info>\n\n<ide_state><file path="/b.ts" cursorLine="42" /></ide_state>'

    const result = drainGenerator(rebuildConversationHistory({
      historyBlobIds: [sysBlob.blobId, preBlob.blobId, u1Blob.blobId, a1Blob.blobId],
      prependUserMessages: [],
      systemMessage: { role: 'system', content: systemText },
      preambleUserMessage: { role: 'user', content: turn2Preamble },
      currentUserMessage: { role: 'user', content: '<user_query>\nturn 2\n</user_query>' },
      systemContent: systemText,
      preambleUserContent: turn2Preamble,
      turnDynamicContext: turn2Dynamic,
      sendSystemScaffoldBlob: noopFrames(),
      sendOrderedBlob: noopFrames(),
    }))

    // Historical preamble at index 1 stays byte-identical to Turn 1 for Prompt Cache hit.
    expect(result.messages[0]).toEqual({ role: 'system', content: systemText })
    expect(result.messages[1]).toEqual({ role: 'user', content: turn1Preamble })

    // Turn 2's fresh IDE state and @File attachment live at the tail on currentUserMessage.
    const lastUser = result.messages[result.messages.length - 1]
    expect(lastUser?.role).toBe('user')
    expect(String(lastUser?.content)).toContain('path="/b.ts"')
    expect(String(lastUser?.content)).toContain('export const answer = 42')
    expect(String(lastUser?.content)).toContain('<user_query>\nturn 2\n</user_query>')
    expect(result.currentUserContent).toEqual(lastUser?.content)
  })

  it('prepends turn dynamic context cleanly when currentUserMessage contains multimodal image blocks', async () => {
    const sysBlob = encodeBlob({ role: 'system', content: 'sys' })
    const preBlob = encodeBlob({ role: 'user', content: '<user_info>old</user_info>' })
    for (const blob of [sysBlob, preBlob])
      await persistBlob(blob.blobId, blob.blobData)
    await warmupBlobsAsync([sysBlob.blobId, preBlob.blobId])

    const currentUserMessage: LLMMessage = {
      role: 'user',
      content: [
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        { type: 'text', text: '<user_query>\ncheck image\n</user_query>' },
      ],
    }

    const result = drainGenerator(rebuildConversationHistory({
      historyBlobIds: [sysBlob.blobId, preBlob.blobId],
      prependUserMessages: [],
      systemMessage: { role: 'system', content: 'sys' },
      preambleUserMessage: { role: 'user', content: '<user_info>new</user_info>' },
      currentUserMessage,
      systemContent: 'sys',
      preambleUserContent: '<user_info>new</user_info>',
      turnDynamicContext: '<ide_state><file path="/img.ts" /></ide_state>',
      sendSystemScaffoldBlob: noopFrames(),
      sendOrderedBlob: noopFrames(),
    }))

    const lastContent = result.messages[result.messages.length - 1]?.content
    expect(Array.isArray(lastContent)).toBe(true)
    expect(lastContent).toEqual([
      { type: 'text', text: '<ide_state><file path="/img.ts" /></ide_state>' },
      { type: 'image', mimeType: 'image/png', data: 'AAAA' },
      { type: 'text', text: '<user_query>\ncheck image\n</user_query>' },
    ])
  })

  it('still replaces preamble without duplicating dynamic context when switching providers changes system prompt', async () => {
    const oldSys = encodeBlob({ role: 'system', content: 'OpenAI system prompt' })
    const oldPre = encodeBlob({ role: 'user', content: '<user_info>old</user_info>' })
    for (const blob of [oldSys, oldPre])
      await persistBlob(blob.blobId, blob.blobData)
    await warmupBlobsAsync([oldSys.blobId, oldPre.blobId])

    const newPreamble = '<user_info>new</user_info>\n\n<ide_state><file path="/x.ts" /></ide_state>'
    const result = drainGenerator(rebuildConversationHistory({
      historyBlobIds: [oldSys.blobId, oldPre.blobId],
      prependUserMessages: [],
      systemMessage: { role: 'system', content: 'Anthropic system prompt' },
      preambleUserMessage: { role: 'user', content: newPreamble },
      currentUserMessage: { role: 'user', content: '<user_query>\nhi\n</user_query>' },
      systemContent: 'Anthropic system prompt',
      preambleUserContent: newPreamble,
      turnDynamicContext: '<ide_state><file path="/x.ts" /></ide_state>',
      sendSystemScaffoldBlob: noopFrames(),
      sendOrderedBlob: noopFrames(),
    }))

    expect(result.messages[0]).toEqual({ role: 'system', content: 'Anthropic system prompt' })
    expect(result.messages[1]).toEqual({ role: 'user', content: newPreamble })
    expect(result.messages[2]).toEqual({ role: 'user', content: '<user_query>\nhi\n</user_query>' })
  })
})

describe('native-like @File inlining budget', () => {
  it('inlines medium @File attachments up to 24KB and caps cumulative inline budget at 96KB', () => {
    const mediumFile = 'const line = 1;\n'.repeat(600) // ~9,600 chars (> old 2KB limit, < 24KB limit)
    const oversizedFile = 'x'.repeat(30_000) // > 24KB single-file limit
    const chunkA = 'a'.repeat(23_000)
    const chunkB = 'b'.repeat(23_000)
    const chunkC = 'c'.repeat(23_000)
    const chunkD = 'd'.repeat(23_000) // pushes total past 96KB budget

    const parsed = parseRunRequest({
      runRequest: {
        conversationId: 'conv-at-files',
        modelDetails: { modelId: 'claude-sonnet-4' },
        action: {
          userMessageAction: {
            userMessage: { text: 'review', mode: 'AGENT_MODE_AGENT' },
            requestContext: {
              fileContents: {
                '/src/medium.ts': mediumFile,
                '/src/huge.ts': oversizedFile,
                '/src/a.ts': chunkA,
                '/src/b.ts': chunkB,
                '/src/c.ts': chunkC,
                '/src/d.ts': chunkD,
              },
            },
          },
        },
      },
    })

    const [, preamble] = buildMessages(parsed)
    const text = String(preamble.content)

    expect(text).toContain(`<attached_file path="/src/medium.ts">${mediumFile}</attached_file>`)
    expect(text).toContain('<attached_file path="/src/huge.ts" size="30000" lines="1">Use the Read tool to view this file.</attached_file>')
    expect(text).toContain(`<attached_file path="/src/a.ts">${chunkA}</attached_file>`)
    expect(text).toContain(`<attached_file path="/src/b.ts">${chunkB}</attached_file>`)
    expect(text).toContain(`<attached_file path="/src/c.ts">${chunkC}</attached_file>`)
    expect(text).toContain('<attached_file path="/src/d.ts" size="23000" lines="1">Use the Read tool to view this file.</attached_file>')
  })
})

describe('batch SQLite blob warmup and stale pruning', () => {
  it('loads multiple blobs in batch and populates blob cache via warmupBlobsAsync', async () => {
    await persistBlob('b-1', 'data-1')
    await persistBlob('b-2', 'data-2')
    await persistBlob('b-3', 'data-3')

    const batch = await loadPersistedBlobsBatch(['b-1', 'b-2', 'b-missing', 'b-1'])
    expect(batch.size).toBe(2)
    expect(batch.get('b-1')).toBe('data-1')
    expect(batch.get('b-2')).toBe('data-2')

    await warmupBlobsAsync(['b-1', 'b-2', 'b-3', 'b-missing'])
    expect(getCachedBlob('b-1')).toBe('data-1')
    expect(getCachedBlob('b-2')).toBe('data-2')
    expect(getCachedBlob('b-3')).toBe('data-3')
    expect(getCachedBlob('b-missing')).toBeUndefined()
  })

  it('prunes blobs older than maxAgeMs while keeping fresh blobs intact', async () => {
    const now = Date.now()
    const oldTs = now - 45 * 24 * 60 * 60 * 1000
    const db = getAgentDatabase()
    await db.run(
      'INSERT INTO agent_blobs (blob_id, blob_data, created_at, last_accessed_at) VALUES (?, ?, ?, ?)',
      ['old-1', 'v1', oldTs, oldTs],
    )
    await db.run(
      'INSERT INTO agent_blobs (blob_id, blob_data, created_at, last_accessed_at) VALUES (?, ?, ?, ?)',
      ['old-2', 'v2', oldTs, oldTs],
    )
    await persistBlob('fresh-1', 'fresh-data')

    const deleted = await pruneStaleBlobs({ maxAgeMs: 30 * 24 * 60 * 60 * 1000, batchSize: 1, maxBatches: 10, now })
    expect(deleted).toBe(2)

    const remaining = await loadPersistedBlobsBatch(['old-1', 'old-2', 'fresh-1'])
    expect([...remaining.keys()]).toEqual(['fresh-1'])
  })
})

describe('window-aware dynamic log level filtering', () => {
  it('tightens pino levels to info when windows are at info and re-enables debug/trace on demand', () => {
    expect(isDebugLoggingEnabled()).toBe(true)

    setOwnerLogLevel('info')
    setWindowLogLevel(1, 'info')
    expect(logger.level).toBe('info')
    expect(streamLogger.level).toBe('info')
    expect(isDebugLoggingEnabled()).toBe(false)

    setWindowLogLevel(2, 'debug')
    expect(logger.level).toBe('debug')
    expect(streamLogger.level).toBe('debug')
    expect(isDebugLoggingEnabled()).toBe(true)

    removeWindowLogLevel(2)
    expect(logger.level).toBe('info')
    expect(isDebugLoggingEnabled()).toBe(false)

    setFileLoggingActive(true)
    expect(logger.level).toBe('debug')
    expect(isDebugLoggingEnabled()).toBe(true)

    setFileLoggingActive(false)
    setWindowLogLevel(1, 'trace')
    expect(logger.level).toBe('trace')
    expect(streamLogger.level).toBe('trace')
  })
})
