/**
 * Extension-embedded logger
 *
 * pino 输出桥接到 VS Code LogOutputChannel (原生颜色 + level 过滤)。
 * 在 extension activate() 中调用 initLogger(sink) 初始化。
 *
 * 日志流向 (按 AsyncLocalStorage 上下文分发):
 *   请求处理链内 (als 有 windowId):
 *     pino.info(...) → channelStream → pushFn(windowId, entry)
 *     → 仅发给该 windowId 的 SSE 连接 (per-window)
 *
 *   请求处理链外 (als 无上下文, 启动/配置变更等系统日志):
 *     pino.info(...) → channelStream
 *     → sink[level](msg)    (server owner LogOutputChannel)
 *     → broadcastFn(entry)  (SSE 广播给所有窗口)
 */
import type { Writable as WritableType } from 'node:stream'

import { AsyncLocalStorage } from 'node:async_hooks'
import { createWriteStream, existsSync, mkdirSync } from 'node:fs'
import { Writable } from 'node:stream'
import pino from 'pino'
import { getLogsDir } from './config/paths'

export const LOG_FILE = '(embedded)'
export const STREAM_LOG_FILE = '(embedded)'

/** 日志级别字符串 — 与 LogOutputChannel 方法名对齐 */
export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error'

export interface LogEntry {
  level: LogLevel
  msg: string
}

/** server owner 本地写入 (LogOutputChannel.trace/debug/info/warn/error) */
type LogSink = (level: LogLevel, msg: string) => void
let sinkFn: LogSink | null = null

/** SSE 广播回调 — 推送结构化 entry 给所有已连接窗口 */
let broadcastFn: ((entry: LogEntry) => void) | null = null

/** SSE per-window 推送 — 仅发给指定 windowId 的连接 */
let pushFn: ((windowId: number, entry: LogEntry) => void) | null = null

/** 查询 windowId 是否有 SSE 订阅者 */
let hasSubscriberFn: ((windowId: number) => boolean) | null = null

// ── Agent Window orphan 日志 (无 SSE 订阅者的 windowId 直接落盘) ──
const orphanStreams = new Map<number, WritableType>()

function getOrphanStream(windowId: number): WritableType {
  let s = orphanStreams.get(windowId)
  if (s)
    return s
  const dir = getLogsDir()
  if (!existsSync(dir))
    mkdirSync(dir, { recursive: true })
  s = createWriteStream(`${dir}/agent-${windowId}.log`, { flags: 'a' })
  orphanStreams.set(windowId, s)
  return s
}

function writeOrphanLog(windowId: number, entry: LogEntry): void {
  const ts = new Date().toISOString()
  const line = `${ts} [${entry.level.toUpperCase()}] ${entry.msg}\n`
  try {
    getOrphanStream(windowId).write(line)
  }
  catch {}
}

/** 请求上下文 — 通过 AsyncLocalStorage 贯穿整条处理链 */
interface LogContext {
  windowId: number
}
const als = new AsyncLocalStorage<LogContext>()

/** 绑定请求的 windowId 上下文 (包裹模式), 内部所有 logger 调用都会关联到该窗口 */
export function withWindowId<T>(windowId: number, fn: () => T): T {
  return als.run({ windowId }, fn)
}

/**
 * 同步进入 windowId 上下文 (适用于 Fastify onRequest hook).
 * enterWith 会把当前 async 上下文替换为新 store, 后续同一 async chain 内都能读到。
 */
export function enterWindowContext(windowId: number): void {
  als.enterWith({ windowId })
}

function numericLevelToLabel(level: number): LogLevel {
  if (level <= 10)
    return 'trace'
  if (level <= 20)
    return 'debug'
  if (level <= 30)
    return 'info'
  if (level <= 40)
    return 'warn'
  return 'error'
}

// 自定义 writable stream — 解析 pino JSON 并按 AsyncLocalStorage 上下文分发
const channelStream = new Writable({
  write(chunk, _encoding, callback) {
    const line = chunk.toString().trim()
    if (!line) {
      callback()
      return
    }

    let level: LogLevel = 'info'
    let msg = line
    try {
      const obj = JSON.parse(line)
      level = numericLevelToLabel(obj.level)
      const baseMsg = obj.msg || ''
      const extra = Object.keys(obj)
        .filter(k => !['level', 'time', 'pid', 'hostname', 'msg'].includes(k))
        .reduce((o, k) => {
          o[k] = obj[k]
          return o
        }, {} as Record<string, unknown>)
      const extraStr = Object.keys(extra).length > 0 ? ` ${JSON.stringify(extra)}` : ''
      msg = `${baseMsg}${extraStr}`
    }
    catch {
      // 非 JSON, 原样作为 info
    }

    const ctx = als.getStore()
    if (ctx && pushFn) {
      // 请求上下文内 → per-window 推送
      pushFn(ctx.windowId, { level, msg })
      // 无 SSE 订阅者 (Agent Window) → 直接落盘
      if (hasSubscriberFn && !hasSubscriberFn(ctx.windowId))
        writeOrphanLog(ctx.windowId, { level, msg })
    }
    else {
      // 请求外 (启动/配置变更/未映射请求) → sink + broadcast
      if (sinkFn)
        sinkFn(level, msg)
      if (broadcastFn)
        broadcastFn({ level, msg })
    }

    callback()
  },
})

// pino 默认级别设为 trace（兼容无窗口上下文的单测环境）；
// 运行期由 extension.ts 与 /byok/log-stream 同步各窗口的 LogOutputChannel 级别，
// 自动收紧到所有活跃窗口中最低需求级别（默认 info），避免高频 debug/trace 逐 token 序列化和 SSE 推送。
export const logger = pino({ level: 'trace' }, channelStream)
export const streamLogger = pino({ level: 'trace' }, channelStream)

const LOG_LEVEL_RANK: Record<LogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
}

export function parseLogLevel(value: unknown): LogLevel | null {
  if (typeof value !== 'string')
    return null
  switch (value.toLowerCase()) {
    case 'trace':
    case 'debug':
    case 'info':
    case 'warn':
    case 'error':
      return value.toLowerCase() as LogLevel
    default:
      return null
  }
}

let ownerLogLevel: LogLevel | null = null
const windowLogLevels = new Map<number, LogLevel>()
let fileLoggingActive = false

function computeEffectiveLogLevel(): LogLevel {
  if (ownerLogLevel === null && windowLogLevels.size === 0 && !fileLoggingActive)
    return 'trace'
  let minLevel: LogLevel = fileLoggingActive ? 'debug' : 'info'
  if (ownerLogLevel !== null && LOG_LEVEL_RANK[ownerLogLevel] < LOG_LEVEL_RANK[minLevel])
    minLevel = ownerLogLevel
  for (const level of windowLogLevels.values()) {
    if (LOG_LEVEL_RANK[level] < LOG_LEVEL_RANK[minLevel])
      minLevel = level
  }
  return minLevel
}

function syncEffectiveLogLevel(): void {
  const next = computeEffectiveLogLevel()
  if (logger.level !== next)
    logger.level = next
  if (streamLogger.level !== next)
    streamLogger.level = next
}

export function setOwnerLogLevel(level: LogLevel | null): void {
  ownerLogLevel = level
  syncEffectiveLogLevel()
}

export function setWindowLogLevel(windowId: number, level: LogLevel): void {
  windowLogLevels.set(windowId, level)
  syncEffectiveLogLevel()
}

export function removeWindowLogLevel(windowId: number): void {
  windowLogLevels.delete(windowId)
  syncEffectiveLogLevel()
}

export function setFileLoggingActive(active: boolean): void {
  fileLoggingActive = active
  syncEffectiveLogLevel()
}

export function resetLogLevelFilters(): void {
  ownerLogLevel = null
  windowLogLevels.clear()
  fileLoggingActive = false
  syncEffectiveLogLevel()
}

export function isDebugLoggingEnabled(): boolean {
  return logger.isLevelEnabled('debug')
}

/**
 * 连接 LogOutputChannel。在 extension.activate() 中调用。
 * sink 签名: (level, msg) => channel[level](msg)
 */
export function initLogger(sink: LogSink): void {
  sinkFn = sink
}

/** 设置 SSE 广播回调 — server 启动后调用 */
export function setLogBroadcast(fn: (entry: LogEntry) => void): void {
  broadcastFn = fn
}

/** 设置 per-window SSE 推送回调 — server 启动后调用 */
export function setLogPush(fn: (windowId: number, entry: LogEntry) => void): void {
  pushFn = fn
}

/** 设置订阅者查询回调 — 用于区分 Editor (有 SSE) vs Agent Window (无 SSE, 落盘) */
export function setLogSubscriberCheck(fn: (windowId: number) => boolean): void {
  hasSubscriberFn = fn
}
