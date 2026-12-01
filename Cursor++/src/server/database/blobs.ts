import { getAgentDatabase } from './sqlite'

interface BlobRow {
  blob_data: string
}

interface BatchBlobRow {
  blob_id: string
  blob_data: string
}

const SQLITE_IN_CHUNK_SIZE = 500
const DEFAULT_STALE_BLOB_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
const DEFAULT_PRUNE_BATCH_SIZE = 2_000
const DEFAULT_PRUNE_MAX_BATCHES = 25

export async function persistBlob(blobId: string, blobData: string): Promise<void> {
  const now = Date.now()
  await getAgentDatabase().run(`
        INSERT INTO agent_blobs (blob_id, blob_data, created_at, last_accessed_at)
        VALUES ($blobId, $blobData, $now, $now)
        ON CONFLICT(blob_id) DO UPDATE SET
            blob_data = excluded.blob_data,
            last_accessed_at = excluded.last_accessed_at
    `, { $blobId: blobId, $blobData: blobData, $now: now })
}

export async function loadPersistedBlob(blobId: string): Promise<string | undefined> {
  const database = getAgentDatabase()
  const row = await database.get<BlobRow>('SELECT blob_data FROM agent_blobs WHERE blob_id = ?', [blobId])
  if (!row)
    return undefined

  await database.run('UPDATE agent_blobs SET last_accessed_at = ? WHERE blob_id = ?', [Date.now(), blobId])
  return row.blob_data
}

/**
 * 批量读取持久化 blobs（单次 IN 查询替代 N 次独立 SELECT + N 次同步 UPDATE）。
 * 命中条目的 last_accessed_at 改为后台单次批量刷新，不阻塞热路径恢复。
 */
export async function loadPersistedBlobsBatch(blobIds: string[]): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(blobIds.filter(Boolean))]
  const found = new Map<string, string>()
  if (uniqueIds.length === 0)
    return found

  const database = getAgentDatabase()
  for (let i = 0; i < uniqueIds.length; i += SQLITE_IN_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + SQLITE_IN_CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = await database.all<BatchBlobRow>(
      `SELECT blob_id, blob_data FROM agent_blobs WHERE blob_id IN (${placeholders})`,
      chunk,
    )
    for (const row of rows)
      found.set(row.blob_id, row.blob_data)
  }

  if (found.size > 0) {
    const hitIds = [...found.keys()]
    const now = Date.now()
    void (async () => {
      for (let i = 0; i < hitIds.length; i += SQLITE_IN_CHUNK_SIZE) {
        const chunk = hitIds.slice(i, i + SQLITE_IN_CHUNK_SIZE)
        const placeholders = chunk.map(() => '?').join(', ')
        try {
          await database.run(
            `UPDATE agent_blobs SET last_accessed_at = ? WHERE blob_id IN (${placeholders})`,
            [now, ...chunk],
          )
        }
        catch {
          // 后台访问时间刷新失败不影响读取结果（例如测试收尾已关闭 DB）
        }
      }
    })()
  }

  return found
}

/**
 * 分批清理长期未访问的历史 blobs，防止 agent_blobs 无限膨胀拖慢 SQLite 查询。
 * 利用 idx_agent_blobs_last_accessed_at 索引分块删除，批间让出事件循环避免卡顿。
 */
export async function pruneStaleBlobs(options: {
  maxAgeMs?: number
  batchSize?: number
  maxBatches?: number
  now?: number
} = {}): Promise<number> {
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_STALE_BLOB_MAX_AGE_MS
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_PRUNE_BATCH_SIZE)
  const maxBatches = Math.max(1, options.maxBatches ?? DEFAULT_PRUNE_MAX_BATCHES)
  const cutoff = (options.now ?? Date.now()) - maxAgeMs

  const database = getAgentDatabase()
  let totalDeleted = 0
  for (let batch = 0; batch < maxBatches; batch++) {
    const result = await database.run(
      `DELETE FROM agent_blobs WHERE rowid IN (
        SELECT rowid FROM agent_blobs WHERE last_accessed_at < ? LIMIT ?
      )`,
      [cutoff, batchSize],
    )
    totalDeleted += result.changes
    if (result.changes < batchSize)
      break
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  return totalDeleted
}
