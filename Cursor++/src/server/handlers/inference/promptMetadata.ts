import type { MessageInitShape } from '@bufbuild/protobuf'
import type {
  InferenceRequestedModel,
  RunInferenceFlagValueSchema,
  RunInferenceResolvedSubagentModelOverrideSchema,
  RunInferenceRunRequest,
  RunInferenceSubagentModelPolicySchema,
} from '../../gen/runInference_v1_pb'
import { create } from '@bufbuild/protobuf'
import { listKnowledgeItems } from '../../config/knowledgeBaseStore'
import { flattenModels } from '../../config/providersStore'
import { isModelDefaultOn } from '../../data/defaults'
import { CursorRuleSource, InferenceRequestedModelSchema, RunInferenceRunReadySchema } from '../../gen/runInference_v1_pb'
import { resolveProviderRuntime } from '../llm'
import { resolveModel } from '../models/mapper'
import { resolveRequestedModelId } from '../models/requestedModelId'

const FAST_MODEL_HINT = /(?:^|[-/_.])(?:flash|mini|haiku|fast|nano|lite|spark)(?:$|[-/_.])/i

function boolFlag(value: boolean): MessageInitShape<typeof RunInferenceFlagValueSchema> {
  return { value: { case: 'boolValue', value } }
}

function numFlag(value: number): MessageInitShape<typeof RunInferenceFlagValueSchema> {
  return { value: { case: 'numberValue', value } }
}

function strFlag(value: string): MessageInitShape<typeof RunInferenceFlagValueSchema> {
  return { value: { case: 'stringValue', value } }
}

/**
 * Native IDE local-loop feature flags verified against Cursor 3.32.24 agent-host.
 * - Keeps all core coding/search/edit/shell/subagent tools static via `minimal`
 *   while moving non-BYOK/auxiliary tools (`GenerateImage`, `XSearch`, Goals) to dynamic discovery.
 * - Enables native subagent types (`explore`, `shell`, `debug`, `security-review`, gated `browser`),
 *   `resume: "self"`, mid-run steer framing, prompt-cache prefix stability, and empty-response retry.
 */
export const NATIVE_IDE_FEATURE_FLAGS: Record<string, MessageInitShape<typeof RunInferenceFlagValueSchema>> = {
  allowResumeSelfFork: boolFlag(true),
  closeStdin: boolFlag(true),
  compactShellDescription: boolFlag(true),
  deferUserInfoCatalogRerender: boolFlag(true),
  deferUserInfoTimeZoneRerender: boolFlag(true),
  disableBackgroundTaskFollowUp: boolFlag(false),
  dynamicToolProfile: strFlag('minimal'),
  dynamicToolsDirectToolRecovery: boolFlag(true),
  enableAwaitForSubagents: boolFlag(true),
  enableBackgroundTaskProgress: boolFlag(true),
  enableBoundedSubagentAwait: boolFlag(true),
  enableBrowserSubagent: boolFlag(true),
  enableBrowserSubagentGating: boolFlag(true),
  enableDebugSubagent: boolFlag(true),
  enableEmptyResponseRetry: boolFlag(true),
  enableExploreParentModelInheritance: boolFlag(true),
  enableExploreSubagent: boolFlag(true),
  enableGoalTools: boolFlag(true),
  enableHookAdditionalContext: boolFlag(true),
  enableReadFileExplicitOffsetLimitDescription: boolFlag(true),
  enableReadToolNegativeOffset: boolFlag(true),
  enableSandboxSharedBuildCache: boolFlag(true),
  enableSecurityReviewSubagent: boolFlag(true),
  enableShellSubagent: boolFlag(true),
  enableTrackedGitRepoState: boolFlag(true),
  enhancedBranchChangeReminder: boolFlag(true),
  frameSteeredUserTurns: boolFlag(true),
  localAgentMarkdownImages: boolFlag(true),
  longRunningJobs: boolFlag(true),
  mcpSteerReleaseReadOnlyTools: boolFlag(true),
  nalLoopDetection: boolFlag(true),
  outputNotificationLimit: numFlag(1000),
  pinEpochToolCatalog: boolFlag(true),
  subagentSupportInterrupt: boolFlag(true),
  useClientSideSubagent: boolFlag(true),
  useNewPlanModePrompts: boolFlag(true),
}

export function resolveInferenceModel(requested?: InferenceRequestedModel) {
  const modelId = resolveRequestedModelId(requested?.modelId)
  const model = resolveModel(modelId)
  const runtime = resolveProviderRuntime(modelId)
  const params = new Map(requested?.parameters.map(({ id, value }) => [id, value]))
  const reasoning = params.get('reasoning') ?? params.get('reasoning_effort')
  const effort = reasoning ?? params.get('effort') ?? params.get('level')
  const budget = Number(params.get('budget'))
  const context = Number(params.get('context'))
  const fast = params.has('fast') ? params.get('fast') === 'true' : undefined
  let thinking = params.has('thinking') ? params.get('thinking') === 'true' : undefined
  if (reasoning !== undefined)
    thinking = reasoning !== 'none'
  else if (thinking === undefined && (params.has('effort') || params.has('budget')))
    thinking = true
  return {
    model,
    modelId,
    runtime,
    contextTokenLimit: Number.isSafeInteger(context) && context > 0 && context <= 0x7FFFFFFF ? context : runtime.contextTokenLimit,
    fast,
    thinking: {
      thinking,
      level: effort === 'extra-high' ? 'xhigh' : effort && effort !== 'none' ? effort : undefined,
      budget: Number.isSafeInteger(budget) && budget > 0 ? budget : undefined,
    },
    requested: create(InferenceRequestedModelSchema, {
      modelId,
      maxMode: requested?.maxMode,
      builtInModel: requested?.builtInModel,
      parameters: requested?.parameters,
    }),
  }
}

export type InferenceModel = ReturnType<typeof resolveInferenceModel>

function modelMetadata(selection: InferenceModel) {
  const { model, runtime, thinking, contextTokenLimit } = selection
  const name = runtime.model.toLowerCase().replaceAll('_', '-')
  const matches = (family: string) => name.includes(family)
  const isCodexFamily = matches('codex')
  const isGrok46ProductPrompt = /grok-4[.-]6/.test(name)
  const isGrok45ProductPrompt = isGrok46ProductPrompt || /grok-4[.-]5/.test(name)
  const isDeepseek = matches('deepseek')
  const useDsv3Harness = isDeepseek || isGrok45ProductPrompt || isGrok46ProductPrompt
  const vendorByName = [
    [/claude/, 'anthropic'],
    [/gemini/, 'google'],
    [/grok/, 'xai'],
    [/(?:^|[-/])glm[-.\d]/, 'zai'],
    [/composer/, 'cursor'],
    [/deepseek/, 'unknown'],
  ] as const
  const vendorByProtocol = {
    'anthropic': 'anthropic',
    'gemini': 'google',
    'openai-chat': 'openai',
    'openai-responses': 'openai',
  }
  const vendor = isGrok45ProductPrompt
    ? 'cursor'
    : vendorByName.find(([pattern]) => pattern.test(name))?.[1] ?? vendorByProtocol[runtime.providerType]
  let promptVersion = 'latest'
  if (matches('haiku'))
    promptVersion = 'haiku'
  else if (isCodexFamily)
    promptVersion = 'gpt5-codex'
  else if (isDeepseek)
    promptVersion = matches('1018') ? 'dsv3-1018' : 'dsv3-1205'
  else if (vendor === 'cursor')
    promptVersion = 'cursor-0226'
  const effortLevel = (thinking.thinking ?? model.thinking)
    ? thinking.level ?? (thinking.budget ? undefined : model.thinkingLevel)
    : undefined

  return {
    vendor,
    promptVersion,
    isClaude4x: /claude-(?:sonnet-|opus-|haiku-)?4/.test(name),
    isSonnet4: /claude-(?:sonnet-4|4-sonnet)(?:$|-\d{8}(?:-|$))/.test(name),
    isSonnet45: /sonnet-4[.-]5|4[.-]5-sonnet/.test(name),
    isOpus45: /opus-4[.-]5|4[.-]5-opus/.test(name),
    isOpus46: /opus-4[.-]6|4[.-]6-opus/.test(name),
    isOpus48: /opus-4[.-]8|4[.-]8-opus/.test(name),
    isOpus5: /(?:opus-5|5-opus)(?:$|-(?!5(?:-|$)))/.test(name),
    isOpus55: /opus-5[.-]5|5[.-]5-opus/.test(name),
    isFable5: /(?:fable-5|5-fable)(?:$|-(?!1(?:-|$)))/.test(name),
    isFable51: /fable-5[.-]1|5[.-]1-fable/.test(name),
    isFruitcake: matches('fruitcake'),
    isGpt5Family: matches('gpt-5'),
    isGpt5: /gpt-5(?:$|-(?![1-9](?:-|$)))/.test(name),
    isGpt51: /gpt-5[.-]1/.test(name),
    isGpt52: /gpt-5[.-]2/.test(name),
    isGpt54: /gpt-5[.-]4/.test(name),
    isGpt55: /gpt-5[.-]5/.test(name),
    isGpt56: /gpt-5[.-]6/.test(name),
    isCodexFamily,
    isGpt52Codex: /gpt-5[.-]2-codex/.test(name),
    isGpt53Codex: /gpt-5[.-]3-codex/.test(name),
    isGpt53CodexSpark: /gpt-5[.-]3-codex-spark/.test(name),
    isGemini3: matches('gemini-3'),
    isComposer1: /composer-1(?:$|-(?!5(?:-|$)))/.test(name),
    isComposer15: /composer-1[.-]5/.test(name),
    isComposer2: matches('composer-2'),
    isComposerMatterhorn: isGrok45ProductPrompt || matches('matterhorn'),
    isGrok45ProductPrompt,
    isGrok46ProductPrompt,
    useDsv3Harness,
    dsv3IsThinking: useDsv3Harness ? thinking.thinking ?? model.thinking : undefined,
    persona: isGrok46ProductPrompt ? 'grok-4.6' : isGrok45ProductPrompt ? 'grok-4.5' : 'anonymous',
    reasoningEffort: effortLevel,
    effortLevel,
    agentTokenLimit: contextTokenLimit || undefined,
    estimatedCacheTtlMs: runtime.providerType === 'anthropic' ? 300_000 : undefined,
    enableLineNumbers: true,
    useNewPlanModePrompts: true,
    selfIdentityName: 'Cursor',
    enableSemanticSearch: true,
    featureFlags: NATIVE_IDE_FEATURE_FLAGS,
  }
}

const switchTargets = {
  // Cursor's wire ID for Ask mode is "chat".
  agent: ['plan', 'chat', 'debug'],
  plan: ['agent'],
  chat: ['agent', 'plan'],
  debug: ['agent'],
  triage: ['agent'],
  multitask: ['agent', 'plan'],
}

function isFastModelCandidate(model: { id: string, apiModel: string, displayName?: string }): boolean {
  return FAST_MODEL_HINT.test(model.apiModel)
    || FAST_MODEL_HINT.test(model.id)
    || (typeof model.displayName === 'string' && FAST_MODEL_HINT.test(model.displayName))
}

function selectFastSubagentModelSlug(
  enabledModels: Array<{ id: string, apiModel: string, displayName?: string }>,
  parentModelId?: string,
): string | undefined {
  if (enabledModels.length === 0)
    return undefined
  const parent = parentModelId ? enabledModels.find(m => m.id === parentModelId) : undefined
  if (parent && isFastModelCandidate(parent))
    return parent.id
  const fastModel = enabledModels.find(isFastModelCandidate)
  return fastModel?.id ?? parent?.id ?? enabledModels[0]?.id
}

export function getSubagentModelPolicies(parentModelId?: string) {
  const enabled = flattenModels()
    .filter(({ model }) => isModelDefaultOn(model))
    .map(({ model }) => model)
  const fastSlug = selectFastSubagentModelSlug(enabled, parentModelId)
  return enabled.map((model) => {
    const legacyAliases: string[] = []
    if (model.id !== model.apiModel)
      legacyAliases.push(model.apiModel)
    if (fastSlug === model.id && model.id !== 'fast' && !legacyAliases.includes('fast'))
      legacyAliases.push('fast')
    return {
      slug: model.id,
      advertised: true,
      valid: true,
      legacyAliases,
    }
  })
}

export function findSubagentModel(requested: string, models: MessageInitShape<typeof RunInferenceSubagentModelPolicySchema>[]) {
  const normalized = requested.trim()
  return models.find(model => model.slug === normalized)
    ?? models.find(model => model.legacyAliases?.includes(normalized))
    ?? models.find(model => model.legacyAliases?.some(alias => alias.toLowerCase() === normalized.toLowerCase()))
}

export function buildRunReady(request: RunInferenceRunRequest, selection: InferenceModel) {
  const models = getSubagentModelPolicies(selection.modelId)
  return create(RunInferenceRunReadySchema, {
    resolvedModel: selection.requested,
    supportsSelfSummary: true,
    summarization: {
      model: selection.requested,
      isFallbackToMainModel: true,
      maxPromptChars: Math.min(0x7FFFFFFF, 4 * (selection.contextTokenLimit || 32_000)),
    },
    nonFileRules: listKnowledgeItems().map(({ id, title, knowledge }) => ({
      fullPath: title || id,
      content: knowledge,
      type: { type: { case: 'global' as const, value: {} } },
      source: CursorRuleSource.USER,
    })),
    promptModelMetadata: {
      ...modelMetadata(selection),
      agentModeConfigs: Object.entries(switchTargets).map(([modeId, targetModes]) => ({
        modeId,
        enableAskQuestionTool: true,
        switchModeToolConfig: { targetModes },
      })),
      askQuestionConfig: { toolName: 'AskQuestion', autoRejectFirst: false },
      subagentModelConfig: {
        forcePolicy: 'none',
        parentMaxMode: selection.requested.maxMode,
        parentRequestedModelName: selection.modelId,
        models,
        overrides: request.subagentModelOverrides.flatMap<MessageInitShape<typeof RunInferenceResolvedSubagentModelOverrideSchema>>(({ subagentType, selection }) => {
          if (!selection.case)
            return []
          if (selection.case !== 'model')
            return [{ subagentType, kind: selection.case }]
          const modelId = selection.value.modelId
          return [{ subagentType, kind: 'model', modelId: findSubagentModel(modelId, models)?.slug ?? modelId }]
        }),
      },
    },
    acceptsClientHeartbeat: true,
    acceptsAbortedFinish: true,
    acceptsSubagentModelResolution: true,
  })
}
