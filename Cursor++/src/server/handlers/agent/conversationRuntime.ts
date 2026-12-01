import type { AgentServerMessage } from '../../gen/agent_v1_pb'
import type { LLMContentBlock, LLMMessage } from '../llm/types'
import type { BreakdownCategory } from './contextBreakdown'
import type { EditStreamDiagnostics } from './editStreamDiagnostics'
import type { ParsedRunRequest } from './protocol'
import type { AgentSession } from './session'
import type { ReadOnlyExecLaunchEntry, TaskLaunchContext } from './toolRuntime'
import type { ToolCallInfo } from './tools'
import { ConnectError } from '@connectrpc/connect'
import { normalizeUsage } from '../../../shared/usageTypes'
import { clearDraftCheckpoint, persistConversationCheckpoint } from '../../database/checkpoints'
import { SimulatedMsgReason } from '../../gen/agent_v1_pb'
import { ErrorDetails_Error } from '../../gen/aiserver_v1_shared_pb'
import { isDebugLoggingEnabled, logger } from '../../logger'
import { recordUsage } from '../../stats/usageStore'
import { makeByokConnectError, makeProviderError, makeToolError } from '../errors'
import { resolveProviderRuntime } from '../llm'
import { openProviderStream } from '../llm/providerStream'
import { createRepairDiagnostics, hasRepairMutations, repairConversationHistory } from '../llm/transformMessages'
import { decodeBlob } from './blob'
import { cacheBlob, getCachedBlob } from './blobStore'
import { emitFinalCheckpoint, emitRollingCheckpoint } from './checkpointManager'
import { createCompactionArtifacts, estimateMessagesTokens, estimateRequestTokens, formatMessageForSummary, planCheckpointCompaction } from './compactionStrategy'
import { buildContextBreakdown } from './contextBreakdown'
import { contextualizeDynamicMetaTools, partitionCursorBuiltinTools, shouldEnableBuiltinDynamicProfile } from './dynamicTools'
import { editNewlineStats, editToolTargetStats } from './editStreamDiagnostics'
import { EditDeltaExtractor, normalizeDetectedEditPath } from './editStreamExtractor'
import { flushMessageBlobs, hydrateHistoryEntries, isSummaryBlobMessage, materializeHistoryEntries, rebuildConversationHistory, repairHistoryEntries, sendAndCacheBlob, writeCompactionBlobs } from './historyManager'
import { buildMessages, buildTurnDynamicContext, workspaceUris } from './protocol'
import { checkpoint, editToolCallStreamDelta, heartbeat, kvMessage, partialToolCall, summaryCompleted, summaryStarted, translateStream, userMessageAppended } from './stream'
import { contextualizeSubagentTools } from './subagentCatalog'
import { generateModelSummary } from './summaryRequest'
import { finalizeReadOnlyExecEntry, finalizeTaskResult, isParallelReadOnlyToolCall, launchReadOnlyExecTool, launchTaskTool, runToolCall } from './toolRuntime'
import { resolveExecutionToolName } from './tools'
import { restoreBlobMessageToLLMMessage } from './transcript'
import { ActiveTurnTracker, createCurrentTurnUserMessageBlob, readTurnBaseline } from './turnTracker'
import { addUsage, capRequestOutput, clampTokenDetails, emptyUsageTotals, estimateContextTokens, getContextBudgetLimits } from './usage'
import { awaitExecResultAndClose, isAgentRunAbortedError, throwIfSessionCancelled, waitForPromiseWithHeartbeat } from './wait'

/**
 * 重新导出拆出去的模块，保持本文件原有公开 API 不变。
 *
 * 测试与外部（`contextBreakdown.test.ts` / `editPathDetection.test.ts`）一直从
 * 这里导入这些符号；拆分是内部结构调整，不应该逼调用方改路径。
 */
export { type BreakdownCategory, buildContextBreakdown } from './contextBreakdown'
export { detectEditPathFromToolInput, EditDeltaExtractor, normalizeDetectedEditPath } from './editStreamExtractor'

const EDIT_TOOL_NAMES = new Set(['ApplyPatch', 'Edit', 'Write', 'EditNotebook'])

function cacheAndBuildKvBlob(id: number, blob: { blobId: string, blobData: string, blobDataRaw?: Uint8Array }): AgentServerMessage {
  cacheBlob(blob.blobId, blob.blobData)
  return kvMessage(id, blob.blobId, blob.blobData, blob.blobDataRaw)
}

function recordAssistantBlocksIntoTurn(turn: ActiveTurnTracker | null, blocks: LLMContentBlock[]): Array<{ blobId: string, blobData: string }> {
  if (!turn)
    return []
  const emitted: Array<{ blobId: string, blobData: string }> = []
  for (const block of blocks) {
    if (block.type === 'thinking') {
      const blob = turn.addThinking(block.text)
      if (blob)
        emitted.push(blob)
      continue
    }
    if (block.type === 'text') {
      const blob = turn.addAssistantText(block.text)
      if (blob)
        emitted.push(blob)
    }
  }
  return emitted
}

function extractCompletedToolCall(frame: AgentServerMessage) {
  if (frame.message.case !== 'interactionUpdate')
    return undefined
  const msg = frame.message.value.message
  if (msg.case !== 'toolCallCompleted' || !msg.value.toolCall)
    return undefined
  return { ...msg.value.toolCall, toolCallId: msg.value.callId }
}

const editExtractors = new Map<string, EditDeltaExtractor>()
const editPathSent = new Set<string>()
const editStreamDiagnostics = new Map<string, EditStreamDiagnostics>()

function flushPendingAssistantPrefix(params: {
  roundAssistantBlocks: LLMContentBlock[]
  currentThinking: string
  currentText: string
}): {
  currentThinking: string
  currentText: string
} {
  const { roundAssistantBlocks } = params
  let { currentThinking, currentText } = params

  if (currentThinking) {
    roundAssistantBlocks.push({ type: 'thinking', text: currentThinking })
    currentThinking = ''
  }

  if (currentText) {
    roundAssistantBlocks.push({ type: 'text', text: currentText })
    currentText = ''
  }

  return { currentThinking, currentText }
}

/**
 * 在 Agent Run 流内执行 inline auto-summarize。
 *
 * 对应客户端分析中的链路①：服务端在 BiDi 流中自主决定 summarize，
 * 客户端通过 summaryStarted/summaryCompleted 消息被动响应。
 *
 * 流程：
 * 1. yield summaryStarted — 通知客户端开始 summarize
 * 2. 根据当前 allBlobIds 规划 compaction（planCompaction）
 * 3. 调用 LLM 生成摘要文本
 * 4. 生成 compaction artifacts（summary blob + archive）
 * 5. 通过 kv 消息发送新 blob 到客户端
 * 6. yield checkpoint — 回写 compacted ConversationState
 * 7. yield summaryCompleted — 通知客户端 summarize 完成
 * 8. 返回 compacted 状态供后续 round 继续使用
 */
export async function* performInlineAutoSummarize(params: {
  parsed: ParsedRunRequest
  allBlobIds: string[]
  summaryArchiveIds: string[]
  usedTokensEstimate: number
  contextTokenLimit: number
  messages: LLMMessage[]
  route: ReturnType<typeof resolveProviderRuntime>
  readPaths: string[]
  minKeepTailCount?: number
  turnBlobIds?: string[]
  session?: AgentSession | null
}): AsyncGenerator<AgentServerMessage, {
  newBlobIds: string[]
  newSummaryArchiveIds: string[]
  newUsedTokens: number
  newMessages: LLMMessage[]
} | null> {
  const { parsed, allBlobIds, summaryArchiveIds, usedTokensEstimate, contextTokenLimit, route } = params

  const hydratedHistory = hydrateHistoryEntries(allBlobIds)
  if (hydratedHistory.length !== allBlobIds.length) {
    logger.warn({ conversationId: parsed.conversationId }, '[AGENT] auto-summarize: incomplete history; preserving history')
    return null
  }
  const historyEntries = repairHistoryEntries(materializeHistoryEntries(params.messages))
  if (historyEntries.length === 0)
    return null

  const budget = getContextBudgetLimits(contextTokenLimit, route.maxOutputTokens)
  const compactionPlan = planCheckpointCompaction(historyEntries, params.minKeepTailCount ? budget.retainedUserTokens : 0)
  // 规范化历史可能丢失 isSummary 元数据，兼容已有摘要的固定前缀。
  if (compactionPlan.summarizeEntries.length === 0
    || compactionPlan.summarizeEntries.every(entry => isSummaryBlobMessage(entry.raw)
      || (entry.message.role === 'assistant'
        && typeof entry.message.content === 'string'
        && entry.message.content.startsWith('Previous conversation summary:\n')))) {
    logger.info({ conversationId: parsed.conversationId }, '[AGENT] auto-summarize: nothing to compact')
    return null
  }

  logger.info({
    conversationId: parsed.conversationId,
    totalEntries: historyEntries.length,
    summarizeCount: compactionPlan.summarizeEntries.length,
    keepTailCount: compactionPlan.keepTail.length,
    leadingCount: compactionPlan.leading.length,
    usedTokensEstimate,
    contextTokenLimit,
  }, '[AGENT] auto-summarize: starting inline compaction')

  yield summaryStarted()

  const summarySourceText = compactionPlan.summarizeEntries
    .map(entry => formatMessageForSummary(entry.message))
    .filter(text => text.length > 0)
    .join('\n\n')

  let summaryText = ''
  try {
    summaryText = yield* generateModelSummary({ source: summarySourceText, route, parsed, contextTokenLimit, session: params.session })
  }
  catch (error) {
    if (isAgentRunAbortedError(error))
      throw error
    logger.warn({ error: (error as Error).message }, '[AGENT] auto-summarize: LLM failed; preserving history')
    yield summaryCompleted('Compaction failed; conversation history preserved.')
    return null
  }

  if (params.session)
    throwIfSessionCancelled(params.session)

  const previousTokenEstimate = estimateMessagesTokens(historyEntries.map(entry => entry.message))
  const compactedTokenEstimate = estimateMessagesTokens([
    ...compactionPlan.leading.map(entry => entry.message),
    { role: 'assistant', content: `Previous conversation summary:\n${summaryText}` },
    ...compactionPlan.keepTail.map(entry => entry.message),
  ])
  if (compactedTokenEstimate >= previousTokenEstimate) {
    logger.warn({
      conversationId: parsed.conversationId,
      previousTokenEstimate,
      newTokenEstimate: compactedTokenEstimate,
    }, '[AGENT] auto-summarize: no token reduction; preserving history')
    yield summaryCompleted('Compaction did not reduce context; history preserved.')
    return null
  }

  const artifacts = createCompactionArtifacts({
    plan: compactionPlan,
    summaryText,
    previousSummaryArchiveIds: summaryArchiveIds,
    knownBlobIds: allBlobIds,
  })

  if (!(yield* writeCompactionBlobs(artifacts, params.session ?? null))) {
    yield summaryCompleted('Cursor did not confirm the compacted history. Original history preserved.')
    return null
  }

  const previousRequestEstimate = estimateRequestTokens(params.messages)
  const compactedRequestEstimate = estimateRequestTokens([
    ...compactionPlan.leading.map(entry => entry.message),
    { role: 'assistant', content: `Previous conversation summary:\n${summaryText}` },
    ...compactionPlan.keepTail.map(entry => entry.message),
  ])
  const compactedTokenDetails = clampTokenDetails(
    Math.max(compactedRequestEstimate, Math.min(usedTokensEstimate, Math.round(compactedRequestEstimate * usedTokensEstimate / Math.max(1, previousRequestEstimate)))),
    contextTokenLimit,
  )

  if (params.session)
    throwIfSessionCancelled(params.session)
  const currentTurnBlobIds = params.turnBlobIds ?? parsed.historyTurnBlobIds
  persistConversationCheckpoint({ kind: 'committed', conversationId: parsed.conversationId, rootBlobIds: artifacts.nextRootBlobIds, turnBlobIds: currentTurnBlobIds, summaryArchiveIds: artifacts.nextSummaryArchiveIds, tokenDetails: compactedTokenDetails, mode: parsed.mode, updatedAt: Date.now() })

  yield checkpoint(
    artifacts.nextRootBlobIds,
    compactedTokenDetails.usedTokens,
    compactedTokenDetails.maxTokens,
    parsed.mode,
    undefined,
    {
      turnBlobIds: currentTurnBlobIds,
      summaryArchiveIds: artifacts.nextSummaryArchiveIds,
      workspaceUris: workspaceUris(parsed),
      readPaths: params.readPaths,
      modelName: route.model,
      gitRepos: parsed.gitRepos?.map(r => ({ path: r.path, branchName: r.branchName })),
    },
  )

  yield summaryCompleted('Chat context summarized.')

  // 重建 compacted 后的 messages 数组供后续 round 使用
  const newMessages: LLMMessage[] = []
  let undecodableBlobs = 0
  for (const blobId of artifacts.nextRootBlobIds) {
    const blobData = getCachedBlob(blobId)
    if (!blobData)
      continue
    try {
      const decoded = decodeBlob(blobData)
      if (decoded && typeof decoded === 'object') {
        const restored = restoreBlobMessageToLLMMessage(decoded as Record<string, unknown>)
        if (restored)
          newMessages.push(restored)
      }
    }
    catch (error) {
      // 压缩后的历史若有一条 blob 解不开，它会被静默跳过 —— 而表现只是
      // 「模型好像忘了刚才说过的话」，从日志上完全看不出来。这里留痕。
      undecodableBlobs++
      logger.warn(
        { conversationId: parsed.conversationId, blobId, error: (error as Error).message },
        '[AGENT] auto-summarize: skipped undecodable root blob',
      )
    }
  }
  const repairDiagnostics = createRepairDiagnostics(newMessages.length)
  const repairedNewMessages = repairConversationHistory(newMessages, repairDiagnostics)
  if (hasRepairMutations(repairDiagnostics)) {
    logger.debug({
      stage: 'performInlineAutoSummarize:newMessages',
      conversationId: parsed.conversationId,
      ...repairDiagnostics,
    }, '[HISTORY_REPAIR] canonicalized conversation history')
  }

  logger.info({
    conversationId: parsed.conversationId,
    previousBlobCount: allBlobIds.length,
    newBlobCount: artifacts.nextRootBlobIds.length,
    previousUsedTokens: usedTokensEstimate,
    newUsedTokens: compactedTokenDetails.usedTokens,
    newMessageCount: repairedNewMessages.length,
    // 非 0 表示压缩后的历史有内容丢失，post-mortem 时这是唯一的线索
    undecodableBlobs,
  }, '[AGENT] auto-summarize: compaction complete')

  return {
    newBlobIds: artifacts.nextRootBlobIds,
    newSummaryArchiveIds: artifacts.nextSummaryArchiveIds,
    newUsedTokens: compactedTokenDetails.usedTokens,
    newMessages: repairedNewMessages,
  }
}

export async function* handleConversationRun(
  parsed: ParsedRunRequest,
  session: AgentSession | null,
): AsyncIterable<AgentServerMessage> {
  if (session)
    throwIfSessionCancelled(session)
  const route = resolveProviderRuntime(parsed.modelId)
  const requestedContextTokenLimit = parsed.contextTokenLimit
  if (parsed.contextTokenLimit === undefined) {
    parsed.contextTokenLimit = route.contextTokenLimit
  }
  const contextTokenLimit = parsed.contextTokenLimit ?? route.contextTokenLimit
  logger.debug({
    conversationId: parsed.conversationId,
    modelId: parsed.modelId,
    routeContextTokenLimit: route.contextTokenLimit,
    requestedContextTokenLimit,
    effectiveContextTokenLimit: contextTokenLimit,
    source: requestedContextTokenLimit !== undefined ? 'requestedModel.parameters.context' : 'route.contextTokenLimit',
  }, '[AGENT] context token limit resolved')

  const disabledToolsForRun = new Set<string>()
  if (!parsed.webFetchEnabled)
    disabledToolsForRun.add('WebFetch')
  if (!parsed.webSearchEnabled)
    disabledToolsForRun.add('WebSearch')
  if (!parsed.readLintsEnabled)
    disabledToolsForRun.add('ReadLints')

  const previousDynamicToolCount = [...parsed.historyTurnBlobIds]
    .reverse()
    .map(turnBlobId => readTurnBaseline(turnBlobId)?.dynamicToolCount)
    .find(count => count !== undefined)
  // 官方 dynamicToolProfile 缺省 all-static；显式 capability、meta-MCP 或同一
  // 会话已经启用过 dynamic profile 时继续 final。后两者覆盖不带 context 的
  // background-completion/resume 请求，避免工具集在相邻轮间来回抖动。
  const clientSupportsDynamicProfile = shouldEnableBuiltinDynamicProfile({
    clientSupportsDynamicTools: parsed.clientSupportsDynamicTools,
    mcpMetaToolEnabled: parsed.mcpMetaTool?.enabled === true,
    previousDynamicToolCount,
    isSubagent: parsed.isSubagent,
  })
  const contextualizedBuiltinTools = contextualizeSubagentTools(
    route.toolCatalog.listBuiltins(),
    parsed.customSubagents,
  )
  const modeFilteredBuiltins = route.listRuntimeTools(
    [],
    parsed.mode,
    parsed.isSubagent,
    disabledToolsForRun,
    contextualizedBuiltinTools,
  )
  const cursorPartition = partitionCursorBuiltinTools(
    modeFilteredBuiltins,
    clientSupportsDynamicProfile,
  )
  parsed.cursorDynamicTools = cursorPartition.dynamicTools
  parsed.dynamicToolCount = cursorPartition.dynamicTools.length
  const runtimeBuiltinTools = contextualizeDynamicMetaTools(
    contextualizedBuiltinTools,
    parsed.cursorDynamicTools,
  )
  for (const tool of cursorPartition.dynamicTools)
    disabledToolsForRun.add(tool.tool)

  const hasMcpDynamicNamespaces = parsed.mcpMetaTool?.enabled === true
    && parsed.mcpMetaTool.descriptors.length > 0
  const hasAnyDynamicNamespaces = hasMcpDynamicNamespaces || parsed.cursorDynamicTools.length > 0
  if (!hasAnyDynamicNamespaces) {
    disabledToolsForRun.add('GetDynamicTools')
    disabledToolsForRun.add('CallDynamicTool')
  }

  // 旧 Cursor++ turn 没写 field 5；已有历史时把 undefined 视作 rollout 前的 0，
  // 只在首个 dynamic turn 提醒一次，随后 checkpoint 会持久化真实计数。
  const effectivePreviousDynamicToolCount = previousDynamicToolCount
    ?? (parsed.historyTurnBlobIds.length > 0 ? 0 : undefined)
  parsed.dynamicToolTransitionReminder = !parsed.isBackgroundTaskCompletion
    && parsed.dynamicToolCount > 0
    && effectivePreviousDynamicToolCount === 0

  logger.info({
    conversationId: parsed.conversationId,
    transport: parsed.requestContextTransport,
    clientSupportsDynamicProfile,
    profile: parsed.cursorDynamicTools.length > 0 ? 'final' : 'all-static',
    cursorDynamicToolCount: parsed.cursorDynamicTools.length,
    cursorDynamicToolNames: parsed.cursorDynamicTools.map(tool => tool.tool),
    previousDynamicToolCount,
    effectivePreviousDynamicToolCount,
    transitionReminder: parsed.dynamicToolTransitionReminder,
  }, '[DYNAMIC-TOOLS] builtin profile resolved')

  const [systemMessage, preambleUserMessage, currentUserMessage] = buildMessages(parsed, route.promptProfile)
  const systemContent = typeof systemMessage.content === 'string' ? systemMessage.content : ''
  const preambleUserContent = typeof preambleUserMessage.content === 'string' ? preambleUserMessage.content : ''
  // currentUserMessage.content 可能是 string 或 LLMContentBlock[]（当含图片时）
  const currentUserContentRaw = currentUserMessage.content
  const currentUserText = typeof currentUserContentRaw === 'string'
    ? currentUserContentRaw
    : currentUserContentRaw
        .filter((b): b is Extract<LLMContentBlock, { type: 'text' }> => b.type === 'text')
        .map(b => b.text)
        .join('')
  const currentUserImageCount = typeof currentUserContentRaw === 'string'
    ? 0
    : currentUserContentRaw.filter(b => b.type === 'image').length

  logger.info({
    promptProvider: route.promptProfile.provider,
    promptVariant: route.promptProfile.variant,
    promptStyle: route.promptProfile.systemPromptStyle,
    observedSystemPromptHashes: route.promptProfile.observedSystemPromptHashes,
    promptVocabulary: route.promptProfile.promptVocabulary,
    systemPromptLength: systemContent.length,
    preambleUserMessageLength: preambleUserContent.length,
    currentUserMessageLength: currentUserText.length,
    currentUserImageCount,
    hasRulesSection: preambleUserContent.includes('<rules>'),
    hasAgentSkillsSection: preambleUserContent.includes('<agent_skills>'),
    hasAgentTranscriptsSection: preambleUserContent.includes('<agent_transcripts>'),
    hasUserQuerySection: currentUserText.includes('<user_query>'),
    hasMcpSection: systemContent.includes('<mcp_file_system>'),
    hasLinterSection: systemContent.includes('<linter_errors>'),
    hasTerminalSection: systemContent.includes('<terminal_files_information>'),
  }, '[AGENT] built prompt')

  // 后台 job 注册表需要 env.terminalsFolder 构造后台 shell 的终端文件路径
  // ({terminalsFolder}/{shellId}.txt)。在 run 起始把它挂到 session,供 AwaitShell 分流时取用。
  if (session && parsed.env.terminalsFolder)
    session.terminalsFolder = parsed.env.terminalsFolder

  const readContext = {
    cursorRules: parsed.cursorRules,
    agentSkills: parsed.agentSkills,
    workspacePaths: parsed.env.workspacePaths ?? [],
    readPaths: new Set(parsed.readPaths),
  }

  // MCP 模式判定 —— 每轮一条,用来回答"这次会话到底走的哪条路"。
  // 没有它,"客户端没开 meta 模式"和"我们把工具弄丢了"在日志上长得一样。
  //
  // 内置工具侧同理: profile 一开,那批工具就从 LLM 可见表移进 cursor namespace,
  // 现象与"工具被弄丢"完全一致。故把分区结果与触发来源一并打出 ——
  // profileTrigger 三条路径行为不同(capability 来自 3.17 客户端字段、
  // mcp_meta 跟随 MCP 开关、previous_turn 是跨轮防抖),出问题要先分清是哪条。
  logger.info({
    conversationId: parsed.conversationId,
    mcpMode: parsed.mcpMetaTool?.enabled ? 'dynamic_namespace' : 'legacy_flat',
    namespaces: parsed.mcpMetaTool?.descriptors.map(d => ({
      name: d.serverIdentifier,
      tools: d.tools.length,
    })) ?? [],
    routingTableSize: parsed.mcpTools.length,
    supportsMcpAuth: parsed.supportsMcpAuth === true,
    // ── 内置工具 dynamic profile (cursor namespace) ──
    builtinDynamicProfile: clientSupportsDynamicProfile,
    profileTrigger: !clientSupportsDynamicProfile
      ? 'off'
      : parsed.clientSupportsDynamicTools
        ? 'capability'
        : parsed.mcpMetaTool?.enabled
          ? 'mcp_meta'
          : 'previous_turn',
    // staticToolCount 是模型直接可见的内置工具数;骤降说明分区把不该动的工具
    // (Shell / Read / Edit 等)划进了 dynamic,而那类故障没有其它痕迹。
    staticToolCount: cursorPartition.staticTools.length,
    dynamicToolCount: parsed.dynamicToolCount,
    cursorDynamicTools: parsed.cursorDynamicTools.map(t => t.tool),
  }, '[DYNAMIC-TOOLS] MCP mode resolved')

  let breakdownCategories: BreakdownCategory[] | undefined

  let blobCounter = 0
  let interactionIdCounter = 1
  let blobIds: string[] = []
  let turnBlobIds = [...parsed.historyTurnBlobIds]
  let messages: LLMMessage[] = []
  let currentSummaryArchiveIds = [...parsed.historySummaryArchiveIds]
  const syntheticUserMessageId = parsed.isBackgroundTaskCompletion
    ? `background-completion-${Date.now()}`
    : parsed.rawUserMessage?.messageId && typeof parsed.rawUserMessage.messageId === 'string'
      ? parsed.rawUserMessage.messageId
      : `turn-${Date.now()}`
  let activeTurn: ActiveTurnTracker | null = null

  const sendSystemScaffoldBlob = function* (
    data: { role: string, content: unknown, toolCallId?: string, toolName?: string, isError?: boolean },
  ): Generator<AgentServerMessage, void, void> {
    yield* sendAndCacheBlob(kvMessage, 0, data, blobIds)
  }

  const sendOrderedBlob = function* (
    data: { role: string, content: unknown, toolCallId?: string, toolName?: string, isError?: boolean },
  ): Generator<AgentServerMessage, void, void> {
    yield* sendAndCacheBlob(kvMessage, ++blobCounter, data, blobIds)
  }

  yield heartbeat()

  if (parsed.isBackgroundTaskCompletion) {
    const completion = parsed.backgroundTaskCompletions[0]
    logger.info({
      conversationId: parsed.conversationId,
      completionCount: parsed.backgroundTaskCompletions.length,
      completions: parsed.backgroundTaskCompletions.map(c => ({
        taskId: c.taskId,
        kind: c.kind,
        status: c.status,
        title: c.title,
        hasDetail: !!c.detail,
        detailLen: c.detail?.length ?? 0,
        hasOutputPath: !!c.outputPath,
        hasThreadId: !!c.threadId,
      })),
      simulatedUserTextLen: parsed.userText.length,
    }, '[AGENT] background task completion: appending simulated user message')
    yield userMessageAppended({
      text: parsed.userText,
      messageId: syntheticUserMessageId,
      mode: parsed.mode,
      simulatedMsgReason: SimulatedMsgReason.BACKGROUND_TASK_COMPLETION,
      simulatedMessageMetadata: completion
        ? {
            ...(completion.title ? { title: completion.title } : {}),
            ...(completion.taskId ? { taskId: completion.taskId } : {}),
          }
        : undefined,
    })
  }

  if (parsed.isResume) {
    if (turnBlobIds.length > 0) {
      const resumed = ActiveTurnTracker.fromTurnBlobId(turnBlobIds[turnBlobIds.length - 1]!)
      if (resumed) {
        resumed.setDynamicToolCount(parsed.dynamicToolCount)
        activeTurn = resumed
        turnBlobIds = turnBlobIds.slice(0, -1)
      }
      else {
        logger.warn({ conversationId: parsed.conversationId, lastTurnBlobId: turnBlobIds[turnBlobIds.length - 1] }, '[TURN] failed to resume last turn baseline; future checkpoints will omit turns for this resume')
      }
    }
  }
  else {
    const { blob, messageId } = createCurrentTurnUserMessageBlob({
      parsed,
      fallbackMessageId: syntheticUserMessageId,
    })
    activeTurn = new ActiveTurnTracker(blob.blobId, [], messageId, parsed.dynamicToolCount)
    yield cacheAndBuildKvBlob(++blobCounter, blob)
  }

  const turnDynamicContext = buildTurnDynamicContext(parsed)
  const rebuiltHistory = yield* rebuildConversationHistory({
    historyBlobIds: parsed.historyBlobIds,
    prependUserMessages: parsed.prependUserMessages,
    systemMessage,
    preambleUserMessage,
    currentUserMessage,
    systemContent,
    preambleUserContent,
    turnDynamicContext,
    sendSystemScaffoldBlob,
    sendOrderedBlob,
  })
  messages = rebuiltHistory.messages

  for (const text of rebuiltHistory.insertedPrependUserTexts) {
    yield* sendOrderedBlob({ role: 'user', content: text })
  }

  yield* sendOrderedBlob({ role: 'user', content: rebuiltHistory.currentUserContent })
  let nextBlobbedMessageIndex = messages.length

  const userPreview = parsed.isExecutePlan && parsed.executePlanContent
    ? `[ExecutePlan] ${parsed.executePlanContent.match(/^---\s*\nname:\s*(.+)/m)?.[1]?.trim() ?? parsed.executePlanFileUri ?? 'plan'}`
    : parsed.userText.length > 80 ? `${parsed.userText.slice(0, 80)}...` : parsed.userText
  logger.info(`[AGENT] → [${route.provider.name}/${route.model}] "${userPreview}" (${messages.length} msgs)`)

  const usageTotals = emptyUsageTotals()
  let usedTokensEstimate = Math.max(
    parsed.historyTokenDetails?.usedTokens ?? 0,
    estimateMessagesTokens(messages),
  )
  let requestTokenRatio = 1
  let lastAssistantContent: LLMContentBlock[] | undefined
  let stepCounter = 0

  for (let round = 0; ; round++) {
    // 轮次边界的中断检查 —— 上一轮工具刚跑完时客户端可能已经中断,
    // 此处拦下可避免白发一次 LLM 请求
    if (session?.abortController.signal.aborted) {
      logger.info({
        conversationId: parsed.conversationId,
        round,
        reason: session.cancelledReason,
      }, '[CANCEL] run cancelled at round boundary')
      return
    }

    const llmVisibleMcpTools = parsed.mcpMetaTool?.enabled ? [] : parsed.mcpTools
    const requestTools = route.listRuntimeTools(llmVisibleMcpTools, parsed.mode, parsed.isSubagent, disabledToolsForRun, runtimeBuiltinTools)
    const budget = getContextBudgetLimits(contextTokenLimit, route.maxOutputTokens)
    // 新消息和工具结果均在请求前计入，包含系统提示、动态 schema 和工具定义。
    usedTokensEstimate = Math.max(usedTokensEstimate, Math.ceil(estimateRequestTokens(messages, requestTools) * requestTokenRatio))
    if (usedTokensEstimate >= budget.autoCompactThreshold) {
      logger.info({ conversationId: parsed.conversationId, round, usedTokensEstimate, contextTokenLimit, ...budget }, '[AGENT] auto-summarize: preflight threshold exceeded')
      const currentTurnBlob = activeTurn?.materializeTurnBlob()
      if (currentTurnBlob)
        yield cacheAndBuildKvBlob(++blobCounter, currentTurnBlob)
      const compactionResult = yield* performInlineAutoSummarize({
        parsed,
        allBlobIds: [...parsed.historyBlobIds, ...blobIds],
        summaryArchiveIds: currentSummaryArchiveIds,
        usedTokensEstimate,
        contextTokenLimit,
        messages,
        route,
        readPaths: [...readContext.readPaths],
        minKeepTailCount: 1,
        turnBlobIds: currentTurnBlob ? [...turnBlobIds, currentTurnBlob.blobId] : turnBlobIds,
        session,
      })
      if (compactionResult) {
        messages = compactionResult.newMessages
        parsed.historyBlobIds = compactionResult.newBlobIds
        currentSummaryArchiveIds = compactionResult.newSummaryArchiveIds
        usedTokensEstimate = Math.max(compactionResult.newUsedTokens, Math.ceil(estimateRequestTokens(messages, requestTools) * requestTokenRatio))
        blobIds = []
        blobCounter = 0
        nextBlobbedMessageIndex = messages.length
        breakdownCategories = undefined
      }
      else {
        logger.warn({ usedTokensEstimate, hardLimit: budget.hardLimit }, '[AGENT] compaction failed; history preserved, continuing only below hard limit')
      }
      if (session)
        throwIfSessionCancelled(session)
    }
    if (usedTokensEstimate >= budget.hardLimit) {
      throw makeByokConnectError({
        errorCode: ErrorDetails_Error.CUSTOM,
        title: 'Context compaction failed: context still too large',
        detail: 'The context is at or above the safe request budget. No ordinary model request was sent. Check the relay/context configuration or start a new conversation.',
        isRetryable: false,
      })
    }

    const pendingToolCalls: ToolCallInfo[] = []
    const inflightToolCalls = new Map<string, { name: string, input: string }>()
    const roundAssistantBlocks: LLMContentBlock[] = []
    let currentThinking = ''
    let currentText = ''
    let llmStream: ReturnType<typeof openProviderStream> | undefined

    try {
      // dynamic namespace 模式 (Cursor 3.15.6): MCP 工具**不进** LLM 可见工具表,
      // 改由 GetDynamicTools 按需发现。parsed.mcpTools 仍保持全量 —— 它是**路由表**,
      // CallDynamicTool 要靠它把 namespace + toolName 映射成 McpArgs。
      //
      // 这两张表此前是同一张,legacy 模式下恰好重合所以没暴露问题;meta 模式下
      // 客户端只发 slim 名单(仅 toolName,无 inputSchema),摊平下发等于给 LLM
      // 一堆没有参数说明的工具。见 analysis/mcp-dynamic-tools.md。
      const preparedRequest = route.prepareStreamRequest(messages, llmVisibleMcpTools, undefined, parsed.mode, {
        thinking: parsed.clientThinking,
        level: parsed.clientThinkingLevel,
        budget: parsed.clientThinkingBudget,
      }, parsed.conversationId, parsed.isSubagent, parsed.clientFast, disabledToolsForRun.size > 0 ? disabledToolsForRun : undefined, contextTokenLimit, runtimeBuiltinTools)
      const localRequestTokens = estimateRequestTokens(preparedRequest.request.messages, preparedRequest.request.tools)
      usedTokensEstimate = Math.max(usedTokensEstimate, Math.ceil(localRequestTokens * requestTokenRatio))
      if (usedTokensEstimate >= budget.hardLimit) {
        throw makeByokConnectError({ errorCode: ErrorDetails_Error.CUSTOM, title: 'Context exceeds safe request budget', detail: 'The prepared provider request exceeds the hard context limit. No ordinary model request was sent.', isRetryable: false })
      }
      preparedRequest.request = capRequestOutput(preparedRequest.request, contextTokenLimit, usedTokensEstimate)
      // 后台完成通知不一定需要回复；工具后续轮次及摘要仍要求有效输出。
      if (parsed.isBackgroundTaskCompletion && round === 0)
        preparedRequest.request.allowEmptyCompletion = true

      if (!breakdownCategories) {
        breakdownCategories = buildContextBreakdown({
          systemContent,
          preambleUserContent,
          requestMessages: preparedRequest.request.messages,
          requestTools: preparedRequest.request.tools ?? [],
          // 路由表(全量)而非 LLM 可见表 —— legacy 模式下要靠它把扁平
          // requestTools 里的 MCP 工具认出来
          mcpToolNames: new Set(parsed.mcpTools.map(t => t.name)),
        })
      }

      logger.info({
        round,
        codec: route.conversationCodec.name,
        semanticTurns: preparedRequest.conversation.semanticTurns.map(turn => turn.kind),
        toolCatalogProvider: route.toolCatalog.provider,
        toolCatalogVariant: route.toolCatalog.variant,
        builtinsCount: route.toolCatalog.listBuiltins().length,
        runtimeToolsCount: preparedRequest.request.tools?.length ?? 0,
        // 路由表规模 vs 实际下发给 LLM 的规模 — meta 模式下后者恒为 0
        mcpToolsCount: parsed.mcpTools.length,
        mcpToolNames: parsed.mcpTools.map(t => t.name),
        mcpMetaToolEnabled: parsed.mcpMetaTool?.enabled === true,
        llmVisibleMcpToolsCount: llmVisibleMcpTools.length,
      }, '[AGENT] prepared provider conversation')

      llmStream = openProviderStream(route.provider, preparedRequest.request, session?.abortController.signal)

      const translatedFrames = translateStream(llmStream.events, String(++stepCounter), (event) => {
        switch (event.type) {
          case 'thinking_delta':
            currentThinking += event.text
            break
          case 'thinking_done':
            // 即使 currentThinking 为空也要保存 — DeepSeek 要求空 reasoning_content 原样回传
            roundAssistantBlocks.push({ type: 'thinking', text: currentThinking, signature: event.signature, sourceModel: `${route.promptProfile.provider}:${route.model}` })
            currentThinking = ''
            break
          case 'text_delta':
            currentText += event.text
            break
          case 'tool_use_start': {
            ({ currentThinking, currentText } = flushPendingAssistantPrefix({
              roundAssistantBlocks,
              currentThinking,
              currentText,
            }))
            inflightToolCalls.set(event.id, { name: event.name, input: '' })
            if (EDIT_TOOL_NAMES.has(event.name)) {
              editExtractors.set(event.id, new EditDeltaExtractor(event.name))
              editStreamDiagnostics.set(event.id, { deltaCount: 0, streamContent: '' })
              logger.debug({ callId: event.id, tool: event.name }, '[EDIT_T] 1.tool_use_start → extractor created')
            }
            break
          }
          case 'tool_use_delta': {
            const current = inflightToolCalls.get(event.id) ?? { name: '', input: '' }
            const accumulatedInput = current.input + event.input
            inflightToolCalls.set(event.id, { ...current, input: accumulatedInput })
            const extractor = editExtractors.get(event.id)
            if (extractor) {
              const content = extractor.feed(event.input)
              const mcid = `${parsed.conversationId}-${round}-${event.id.slice(-4)}`
              const frames: AgentServerMessage[] = []
              if (extractor.detectedPath && !editPathSent.has(event.id)) {
                editPathSent.add(event.id)
                const normalizedPath = normalizeDetectedEditPath(extractor.detectedPath)
                frames.push(partialToolCall(event.id, 'editToolCall', mcid, { path: normalizedPath }))
                if (isDebugLoggingEnabled()) {
                  logger.debug({ callId: event.id, path: normalizedPath, rawPath: extractor.detectedPath, mcid }, '[EDIT_T] 2.partialToolCall{path}')
                  const streamDiag = editStreamDiagnostics.get(event.id)
                  logger.debug({
                    callId: event.id,
                    tool: current.name,
                    path: normalizedPath,
                    rawPath: extractor.detectedPath,
                    streamedBeforePath: streamDiag
                      ? {
                          deltaCount: streamDiag.deltaCount,
                          streamContent: editNewlineStats(streamDiag.streamContent),
                        }
                      : undefined,
                    currentDelta: editNewlineStats(event.input),
                    accumulatedInput: editNewlineStats(accumulatedInput),
                    mcid,
                  }, '[EDIT_NL] edit path detected during stream')
                }
              }
              if (content) {
                if (isDebugLoggingEnabled()) {
                  const streamDiag = editStreamDiagnostics.get(event.id)
                  if (streamDiag) {
                    streamDiag.deltaCount++
                    streamDiag.streamContent += content
                  }
                  logger.debug({ callId: event.id, contentLen: content.length, hasPath: editPathSent.has(event.id), mcid }, '[EDIT_T] 3.editToolCallDelta')
                }
                frames.push(editToolCallStreamDelta(event.id, content, mcid))
              }
              if (frames.length > 0)
                return frames.length === 1 ? frames[0] : frames
            }
            break
          }
          case 'tool_use_done': {
            editExtractors.delete(event.id)
            const pathWasSent = editPathSent.has(event.id)
            const streamDiag = editStreamDiagnostics.get(event.id)
            const current = inflightToolCalls.get(event.id)
            if (current) {
              // 权威参数: done 事件携带的完整 arguments > delta 累积
              const rawArgs = event.arguments ?? current.input ?? ''
              let input: Record<string, unknown> = {}
              try {
                input = JSON.parse(rawArgs)
              }
              catch {
                // 参数不是合法 JSON —— 保持空对象，后续按缺参数处理
              }
              if (EDIT_TOOL_NAMES.has(current.name) && isDebugLoggingEnabled()) {
                const streamedStats = streamDiag ? editNewlineStats(streamDiag.streamContent) : undefined
                logger.debug({
                  callId: event.id,
                  tool: current.name,
                  pathWasSentDuringStream: pathWasSent,
                  rawArgs: editNewlineStats(rawArgs),
                  targetFields: editToolTargetStats(current.name, input),
                  streamedContent: streamDiag && streamedStats
                    ? {
                        deltaCount: streamDiag.deltaCount,
                        stats: streamedStats,
                        suspicious: {
                          hasCrCrLf: /\r\r\n/.test(streamDiag.streamContent),
                          mixedLineEndings: streamedStats.mixed,
                          hasLargeBlankRun: streamedStats.maxConsecutiveBlankLines >= 3,
                        },
                      }
                    : undefined,
                }, '[EDIT_NL] final edit tool arguments newline diagnostics')
              }
              pendingToolCalls.push({ callId: event.id, name: current.name, input })
              roundAssistantBlocks.push({ type: 'tool_use', id: event.id, name: current.name, input })
              inflightToolCalls.delete(event.id)
              editPathSent.delete(event.id)
              editStreamDiagnostics.delete(event.id)
            }
            else {
              editPathSent.delete(event.id)
              editStreamDiagnostics.delete(event.id)
            }
            break
          }
          case 'done':
            ({ currentThinking, currentText } = flushPendingAssistantPrefix({
              roundAssistantBlocks,
              currentThinking,
              currentText,
            }))
            if (event.stopReason === 'max_tokens' || event.stopReason === 'content_filter') {
              // A truncated or filtered response can contain completed tool items. Keep only its visible reply.
              pendingToolCalls.length = 0
              for (let i = roundAssistantBlocks.length - 1; i >= 0; i--) {
                if (roundAssistantBlocks[i].type === 'tool_use')
                  roundAssistantBlocks.splice(i, 1)
              }
            }
            Object.assign(usageTotals, addUsage(usageTotals, event.usage))
            usedTokensEstimate = Math.max(usedTokensEstimate, estimateContextTokens({ inputTokens: normalizeUsage(route.providerType, event.usage).promptTokens, outputTokens: event.usage.outputTokens }))
            requestTokenRatio = Math.max(1, normalizeUsage(route.providerType, event.usage).promptTokens / Math.max(1, localRequestTokens))
            // 用量统计落盘。逐协议归一化后再写 —— 四种协议的 inputTokens 口径不同，
            // 原样记录会让缓存命中率跨协议不可比（见 shared/usageTypes.ts）。
            // route.model 是 apiModel（发给端点的真实模型名），不是 UI 上的显示名，
            // 这样统计行能和端点日志对上。
            recordUsage({
              ts: Date.now(),
              provider: route.providerName,
              providerId: route.providerId,
              model: route.model,
              providerType: route.providerType,
              ...normalizeUsage(route.providerType, event.usage),
            })
            break
        }
      }, undefined, (event) => {
        if (event.type === 'tool_use_start')
          return `${parsed.conversationId}-${round}-${event.id.slice(-4)}`
      })

      for await (const frame of translatedFrames) {
        // A cancel can arrive while a translated frame is waiting to be sent.
        if (session)
          throwIfSessionCancelled(session)
        yield frame
      }
      if (session)
        throwIfSessionCancelled(session)
    }
    catch (e) {
      // 客户端主动中断不是错误 —— 必须先于 makeProviderError 拦下,
      // 否则会被包成 ErrorDetails,在客户端渲染出一条 retry banner:
      // 用户只是发了新消息抢占当前生成,却看到"上一条失败了"。
      if (session?.abortController.signal.aborted || isAgentRunAbortedError(e)) {
        logger.info({
          conversationId: parsed.conversationId,
          round,
          reason: session?.cancelledReason,
        }, '[CANCEL] LLM stream aborted by client')
        return
      }

      // 关键: 不再往对话流 yield textDelta('[BYOK Error] ...') —— 那会让错误文本
      // 伪装成 assistant 的"正常回复", 同时被写进 roundAssistantBlocks 污染历史,
      // 下一轮 LLM 会看到自己刚刚回复了 [BYOK Error] 导致状态错乱。
      //
      // 现在直接抛 ConnectError, 让 AgentService.runSSE 的顶层 catch 把 error
      // 序列化到 SSE trailer。客户端 @connectrpc 解包 aiserver.v1.ErrorDetails
      // 后, composer.maybeThrowErrorAndRetry 会写入 ComposerData.submitErrorDetails,
      // Glass Composer 的 Lzv 组件渲染成 input 正上方的 retry banner。
      logger.error({ error: (e as Error).message, stack: (e as Error).stack }, '[LLM] stream error')
      clearDraftCheckpoint(parsed.conversationId).catch(() => {})
      throw makeProviderError(e, {
        conversationId: parsed.conversationId,
        modelId: parsed.modelId,
        round: String(round),
      })
    }
    finally {
      llmStream?.close()
      for (const callId of inflightToolCalls.keys()) {
        editExtractors.delete(callId)
        editPathSent.delete(callId)
        editStreamDiagnostics.delete(callId)
      }
    }

    if (pendingToolCalls.length === 0) {
      const transition = route.transitionRound(messages, roundAssistantBlocks)
      if (transition.assistantAdded) {
        lastAssistantContent = roundAssistantBlocks
        const turnBlobs = recordAssistantBlocksIntoTurn(activeTurn, roundAssistantBlocks)
        for (const blob of turnBlobs)
          yield cacheAndBuildKvBlob(++blobCounter, blob)
      }
      break
    }

    logger.info({ round, toolCalls: pendingToolCalls.map(t => t.name) }, '[AGENT] processing tool calls')
    let flushedToolResults = 0
    try {
      const assistantContent = roundAssistantBlocks
      lastAssistantContent = assistantContent
      const turnBlobs = recordAssistantBlocksIntoTurn(activeTurn, assistantContent)
      for (const blob of turnBlobs)
        yield cacheAndBuildKvBlob(++blobCounter, blob)

      const roundContext = route.createRoundContext()
      const roundImageBlocks: LLMContentBlock[] = []

      // ── Phase 1: 批量发送 Task tool 的 started + exec（不等待结果） ──
      const taskLaunches: TaskLaunchContext[] = []
      const nonTaskCalls: typeof pendingToolCalls = []
      for (const tc of pendingToolCalls) {
        // dynamic profile 下 Task 落在 cursor namespace,LLM 侧名字是
        // CallDynamicTool,真实身份藏在 arguments 里。按 tc.name 分流会让
        // Task 掉进 Phase 2 串行路径,丢掉并发启动与 subagent 模型解析。
        const executionToolName = resolveExecutionToolName(tc.name, tc.input, parsed.cursorDynamicTools)
        if ((executionToolName === 'Task' || executionToolName === 'Subagent') && session) {
          const ctx = yield* launchTaskTool({
            toolCall: tc,
            availableMcpTools: parsed.mcpTools,
            conversationId: parsed.conversationId,
            currentModelId: parsed.modelId,
            subagentModelOverrides: parsed.subagentModelOverrides,
            round,
            allocateExecMessageId: () => ++blobCounter,
            cursorDynamicTools: parsed.cursorDynamicTools,
          })
          if (ctx)
            taskLaunches.push(ctx)
        }
        else {
          nonTaskCalls.push(tc)
        }
      }

      if (taskLaunches.length > 1)
        logger.info({ count: taskLaunches.length, callIds: taskLaunches.map(t => t.tc.callId) }, '[AGENT] task tools launched concurrently')

      // ── Phase 2: 执行非 Task 工具（连续只读 exec 工具并发，有副作用/交互工具保持串行顺序） ──
      let nonTaskIdx = 0
      while (nonTaskIdx < nonTaskCalls.length) {
        if (session && isParallelReadOnlyToolCall(nonTaskCalls[nonTaskIdx], parsed.mcpTools, parsed.cursorDynamicTools)) {
          let batchEnd = nonTaskIdx + 1
          while (
            batchEnd < nonTaskCalls.length
            && isParallelReadOnlyToolCall(nonTaskCalls[batchEnd], parsed.mcpTools, parsed.cursorDynamicTools)
          ) {
            batchEnd++
          }

          if (batchEnd - nonTaskIdx >= 2) {
            const batch = nonTaskCalls.slice(nonTaskIdx, batchEnd)
            logger.info({
              round,
              count: batch.length,
              tools: batch.map(t => t.name),
            }, '[AGENT] read-only tools launched concurrently')

            const launchedEntries: ReadOnlyExecLaunchEntry[] = []
            const pendingExecIndices: number[] = []
            for (const tc of batch) {
              const entry = yield* launchReadOnlyExecTool({
                toolCall: tc,
                availableMcpTools: parsed.mcpTools,
                conversationId: parsed.conversationId,
                currentModelId: parsed.modelId,
                round,
                allocateExecMessageId: () => ++blobCounter,
                cursorDynamicTools: parsed.cursorDynamicTools,
              })
              if (entry.kind === 'exec')
                pendingExecIndices.push(launchedEntries.length)
              launchedEntries.push(entry)
            }

            const execResultsByEntryIdx = new Map<number, Record<string, unknown> | null>()
            if (pendingExecIndices.length > 0) {
              const resultPromises = pendingExecIndices.map((entryIdx) => {
                const entry = launchedEntries[entryIdx] as Extract<ReadOnlyExecLaunchEntry, { kind: 'exec' }>
                return awaitExecResultAndClose(session, entry.execMessageId)
              })
              const resolvedResults = yield* waitForPromiseWithHeartbeat(Promise.all(resultPromises))
              throwIfSessionCancelled(session)
              for (let i = 0; i < pendingExecIndices.length; i++)
                execResultsByEntryIdx.set(pendingExecIndices[i], resolvedResults[i])
            }

            for (let i = 0; i < launchedEntries.length; i++) {
              const frame = finalizeReadOnlyExecEntry({
                entry: launchedEntries[i],
                execResult: execResultsByEntryIdx.get(i) ?? null,
                roundContext,
                messages,
                imageCollector: roundImageBlocks,
                readContext,
              })
              const completedToolCall = extractCompletedToolCall(frame)
              if (activeTurn && completedToolCall) {
                const toolBlob = activeTurn.addCompletedToolCall(completedToolCall)
                yield cacheAndBuildKvBlob(++blobCounter, toolBlob)
              }
              yield frame
            }

            nonTaskIdx = batchEnd
            continue
          }
        }

        const tc = nonTaskCalls[nonTaskIdx++]
        const toolFrames = runToolCall({
          toolCall: tc,
          availableMcpTools: parsed.mcpTools,
          conversationId: parsed.conversationId,
          currentModelId: parsed.modelId,
          subagentModelOverrides: parsed.subagentModelOverrides,
          isSubagent: parsed.isSubagent,
          round,
          session,
          roundContext,
          messages,
          allocateExecMessageId: () => ++blobCounter,
          allocateInteractionId: () => interactionIdCounter++,
          imageCollector: roundImageBlocks,
          readContext,
          // GetDynamicTools 需要据此决定取哪些 server、是否补 mcp_auth
          mcpMetaTool: parsed.mcpMetaTool,
          supportsMcpAuth: parsed.supportsMcpAuth,
          cursorDynamicTools: parsed.cursorDynamicTools,
          // 官方 agent-exec 的 projectDir 即 env.projectFolder (~/.cursor/projects/<slug>);缺失时不溢写,
          // 不回退到 workspacePaths[0] (会在用户仓库里建出 agent-tools/)
          projectDir: parsed.env.projectFolder,
          osVersion: parsed.env.osVersion,
        })
        for await (const frame of toolFrames) {
          const completedToolCall = extractCompletedToolCall(frame)
          if (activeTurn && completedToolCall) {
            const toolBlob = activeTurn.addCompletedToolCall(completedToolCall)
            yield cacheAndBuildKvBlob(++blobCounter, toolBlob)
          }
          yield frame
        }
      }

      // ── Phase 3: 并发等待所有 Task 结果 ──
      if (taskLaunches.length > 0 && session) {
        const resultPromises = taskLaunches.map(ctx =>
          awaitExecResultAndClose(session, ctx.execMessageId),
        )
        const results = yield* waitForPromiseWithHeartbeat(Promise.all(resultPromises))
        for (let i = 0; i < taskLaunches.length; i++) {
          const frame = finalizeTaskResult(taskLaunches[i], results[i], roundContext, messages, session)
          const completedToolCall = extractCompletedToolCall(frame)
          if (activeTurn && completedToolCall) {
            const toolBlob = activeTurn.addCompletedToolCall(completedToolCall)
            yield cacheAndBuildKvBlob(++blobCounter, toolBlob)
          }
          yield frame
        }
      }

      // SwitchMode 成功后立即切换 mode,让下一轮 LLM 用新工具集
      // (例如 Agent→Plan 切换后 CreatePlan 工具才会出现在列表里)
      for (const tr of roundContext.pendingToolResults) {
        if (!tr.isError && tr.content.includes('toModeId')) {
          try {
            const parsed_result = JSON.parse(tr.content)
            const toMode = parsed_result?.toModeId as string | undefined
            if (toMode) {
              const newMode = `AGENT_MODE_${toMode.toUpperCase()}`
              logger.info({ from: parsed.mode, to: newMode }, '[AGENT] mode switched mid-session')
              parsed.mode = newMode
            }
          }
          catch {}
        }
      }

      if (roundContext.pendingToolResults.length > 0) {
        logger.info({
          round,
          stateStrategy: route.stateStrategy.name,
          toolResults: roundContext.pendingToolResults.map(block => ({
            toolUseId: block.toolUseId,
            isError: !!block.isError,
            contentLen: block.content.length,
          })),
        }, '[AGENT] tool results pending provider-state flush')
      }
      const transition = roundContext.transition(messages, assistantContent)
      flushedToolResults = transition.flushedToolResults

      if (roundImageBlocks.length > 0) {
        messages.push({ role: 'user', content: roundImageBlocks })
        logger.info({ count: roundImageBlocks.length }, '[AGENT] injected image blocks from Read tool results')
      }

      ({ nextIndex: nextBlobbedMessageIndex, blobCounter } = yield* flushMessageBlobs(
        kvMessage,
        messages,
        nextBlobbedMessageIndex,
        blobCounter,
        blobIds,
      ))

      usedTokensEstimate = Math.max(usedTokensEstimate, estimateMessagesTokens(messages))

      const allBlobIdsForCheckpoint = [...parsed.historyBlobIds, ...blobIds]
      const materializedTurnBlob = activeTurn?.materializeTurnBlob()
      if (materializedTurnBlob)
        yield cacheAndBuildKvBlob(++blobCounter, materializedTurnBlob)
      yield emitRollingCheckpoint({
        conversationId: parsed.conversationId,
        round,
        nextBlobbedMessageIndex,
        allBlobIds: allBlobIdsForCheckpoint,
        turnBlobIds: materializedTurnBlob ? [...turnBlobIds, materializedTurnBlob.blobId] : turnBlobIds,
        summaryArchiveIds: currentSummaryArchiveIds,
        usedTokensEstimate,
        contextTokenLimit,
        mode: parsed.mode,
        lastAssistantContent,
        usageTotals,
        workspaceUris: workspaceUris(parsed),
        modelName: route.model,
        readPaths: [...readContext.readPaths],
        gitRepos: parsed.gitRepos?.map(r => ({ path: r.path, branchName: r.branchName })),
        breakdownCategories,
      })
    }
    catch (e) {
      if (isAgentRunAbortedError(e)) {
        logger.info({
          conversationId: parsed.conversationId,
          round,
          execMessageId: e.execMessageId,
          error: e.message,
        }, '[AGENT] tool call wait aborted by client; ending current run')
        return
      }

      // Tool call 抛错 (非用户 abort) —— 同样改为 throw ConnectError, 不再伪装
      // 成正常消息写入对话流。当前 round 的 roundAssistantBlocks 里可能含有
      // 半构造的 tool_use block, 我们让它和 error 一起丢弃, 保证客户端点 retry
      // 后从干净状态重发最后一条 human bubble。
      logger.error({ error: (e as Error).message, stack: (e as Error).stack }, '[AGENT] tool call processing error')
      clearDraftCheckpoint(parsed.conversationId).catch(() => {})
      throw e instanceof ConnectError ? e : makeToolError(e)
    }

    logger.info({ round: round + 1, messages: messages.length, flushedToolResults }, '[AGENT] continuing LLM with tool results')
  }

  ({ nextIndex: nextBlobbedMessageIndex, blobCounter } = yield* flushMessageBlobs(
    kvMessage,
    messages,
    nextBlobbedMessageIndex,
    blobCounter,
    blobIds,
  ))

  usedTokensEstimate = Math.max(usedTokensEstimate, estimateMessagesTokens(messages))

  const finalTurnBlob = activeTurn?.materializeTurnBlob()
  if (finalTurnBlob)
    yield cacheAndBuildKvBlob(++blobCounter, finalTurnBlob)

  yield emitFinalCheckpoint({
    conversationId: parsed.conversationId,
    allBlobIds: [...parsed.historyBlobIds, ...blobIds],
    turnBlobIds: finalTurnBlob ? [...turnBlobIds, finalTurnBlob.blobId] : turnBlobIds,
    summaryArchiveIds: currentSummaryArchiveIds,
    usedTokensEstimate,
    contextTokenLimit,
    mode: parsed.mode,
    lastAssistantContent,
    usageTotals,
    workspaceUris: workspaceUris(parsed),
    modelName: route.model,
    readPaths: [...readContext.readPaths],
    gitRepos: parsed.gitRepos?.map(r => ({ path: r.path, branchName: r.branchName })),
    breakdownCategories,
  })

  // SSE transport 在 response stream 结束后立即关闭底层 WritableIterable,
  // 而客户端 ControlledKvManager 异步处理 setBlobArgs (setBlob + write setBlobResult)
  // 可能还没完成, 导致 "WritableIterable already closed" 错误。
  // 尾部 heartbeat 延长 stream 存活时间, 让客户端处理完最后一批 blob ACK。
  yield heartbeat()
}
