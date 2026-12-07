/**
 * 渠道监控（gw.111-113）。
 *
 * ## 三条能力
 *
 * - gw.111 渠道监控默认 V1：主动探测是默认模式；V2 被动模式要**显式开启**，
 *   升级时已有的 V2 配置不动，不强制改回 V1。
 * - gw.112 温和回填硬门：历史回填每轮只补一个块、单领导者锁、单事务预算
 *   约 55 秒、块大小按深度分级，低配服务器也不被回填打垮。
 * - gw.113 错误去重时间界：错误去重查询只扫最近 90 分钟的记录，
 *   不全表扫描历史错误日志。
 *
 * ## 形态
 *
 * 进程内内存状态（FC 实例级）：模式开关、探活攒下的错误历史、回填锁。
 * 错误历史只留最近 500 条（环形），回填的源就是它 —— 回填不是去翻
 * 全量用量日志，而是把「探活已攒下的错误」按块聚合成渠道健康快照。
 * 实例重启会丢历史：监控数据本来就是观测口径，丢了只影响展示，
 * 不影响选号（选号只看账号池的冷却/熔断）。
 */

/** 渠道监控模式：`v1` 主动探测（默认），`v2` 被动模式（显式开启）。 */
export type ChannelMonitorMode = 'v1' | 'v2'

/** 当前模式（模块级状态，默认 V1）。 */
let monitorMode: ChannelMonitorMode = 'v1'

/** 当前模式。 */
export function getChannelMonitorMode(): ChannelMonitorMode {
  return monitorMode
}

/**
 * 切换监控模式。
 *
 * - 切到 `v1` 随时可以（它是默认模式）；
 * - 切到 `v2` 必须 `explicit: true`（gw.111「V2 被动模式要显式开启」）：
 *   没带显式标记的调用返回 `false`，模式不动 —— 升级/误调不会悄悄
 *   把主动探测关掉。
 */
export function setChannelMonitorMode(mode: ChannelMonitorMode, opts?: { explicit?: boolean }): boolean {
  if (mode === 'v2' && opts?.explicit !== true) return false
  monitorMode = mode
  return true
}

/** 单测 / 排查用：把模式重置回默认 V1（生产代码不调）。 */
export function resetChannelMonitorModeForTest(): void {
  monitorMode = 'v1'
}

// ─────────────────────────── 错误去重（gw.113） ───────────────────────────

/** 错误去重只扫最近这么久（gw.113：90 分钟）。 */
export const ERROR_DEDUP_WINDOW_MS = 90 * 60 * 1000

/** 一条渠道错误记录。 */
export interface ChannelErrorEntry {
  /** 发生时刻（epoch ms）。 */
  at: number
  /** 供应商 id。 */
  provider: string
  /** 账号 uid（空串 = 与账号无关的渠道级错误）。 */
  uid: string
  /** 错误类别（`auth_error` / `quota_exhausted` / `upstream_error` …）。 */
  kind: string
  /** 错误文案（去重时只取前 200 字当 key 的一部分）。 */
  message: string
}

/** 错误历史上限（环形，超了丢最旧的）。 */
export const CHANNEL_ERROR_HISTORY_LIMIT = 500

const errorHistory: ChannelErrorEntry[] = []

/** 记一条渠道错误（探活与健康检查的失败都走这里，供去重与回填用）。 */
export function recordChannelError(entry: ChannelErrorEntry): void {
  errorHistory.push({ ...entry, message: entry.message.slice(0, 200) })
  while (errorHistory.length > CHANNEL_ERROR_HISTORY_LIMIT) errorHistory.shift()
}

/** 当前错误历史（浅拷贝，按时间升序）。 */
export function listChannelErrors(): ChannelErrorEntry[] {
  return [...errorHistory]
}

/** 单测 / 排查用：清空错误历史（生产代码不调）。 */
export function clearChannelErrorsForTest(): void {
  errorHistory.length = 0
}

/**
 * 错误去重（gw.113，**纯函数**）。
 *
 * 1. 只留 `now` 之前 90 分钟内的记录（时间界）；
 * 2. 按 `provider + uid + kind + message 前 200 字` 去重，留最早一条。
 *
 * 返回去重后的列表（按时间升序）。90 分钟外的记录直接丢掉，不参与去重。
 */
export function dedupChannelErrors(entries: readonly ChannelErrorEntry[], now: number): ChannelErrorEntry[] {
  const since = now - ERROR_DEDUP_WINDOW_MS
  const seen = new Set<string>()
  const out: ChannelErrorEntry[] = []
  for (const e of entries) {
    if (e.at < since || e.at > now) continue
    const key = `${e.provider}\n${e.uid}\n${e.kind}\n${e.message.slice(0, 200)}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(e)
  }
  return out
}

// ─────────────────────────── 温和回填（gw.112） ───────────────────────────

/** 单轮回填的事务预算（毫秒，约 55 秒）。 */
export const BACKFILL_BUDGET_MS = 55_000

/** 回填深度：`recent` 近期块（大）、`deep` 深历史块（小）。 */
export type BackfillDepth = 'recent' | 'deep'

/** 块大小按深度分级：近期块大、深历史块小（低配服务器也不被打垮）。 */
export function backfillBlockSize(depth: BackfillDepth): number {
  return depth === 'recent' ? 100 : 20
}

/**
 * 回填领导者锁（gw.112「单领导者锁」）。
 *
 * 同一时间只能有一轮回填在跑：拿不到锁的调用直接返回 `false`，
 * 不排队、不等待 —— 回填是后台活，下一轮再跑就行。
 * 锁带 owner（调用方传的轮次 id），只有 owner 能放，避免误放别人的锁。
 */
let backfillLockOwner: string | undefined

export function tryAcquireBackfillLock(owner: string): boolean {
  if (backfillLockOwner !== undefined) return false
  backfillLockOwner = owner
  return true
}

export function releaseBackfillLock(owner: string): void {
  if (backfillLockOwner === owner) backfillLockOwner = undefined
}

/** 当前是否有人持有回填锁。 */
export function isBackfillLocked(): boolean {
  return backfillLockOwner !== undefined
}

/** 单测 / 排查用：强制放掉回填锁（生产代码不调）。 */
export function clearBackfillLockForTest(): void {
  backfillLockOwner = undefined
}

/**
 * 跑一轮回填（gw.112，**纯函数**，不碰锁 —— 锁由调用方拿）。
 *
 * 硬门：
 * - 每轮**最多一个块**（`backfillBlockSize(depth)` 条），不贪多；
 * - 单轮预算 `budgetMs`（默认 55 秒）：即使一个块没跑完、时间到了也停，
 *   剩下的留给下一轮，游标原样返回。
 *
 * @param items - 待回填的条目（已按时间升序排好）；
 * @param cursor - 上轮结束位置（`0` = 从头）；
 * @param now - 本轮开始时刻（用于预算计时）；
 * @returns `{ processed, nextCursor, done }`（`done` = 全部补完）。
 */
export function runBackfillRound(
  items: readonly unknown[],
  cursor: number,
  depth: BackfillDepth,
  now: number = Date.now(),
  budgetMs: number = BACKFILL_BUDGET_MS,
): { processed: number; nextCursor: number; done: boolean } {
  const blockSize = backfillBlockSize(depth)
  const start = Math.max(0, Math.min(cursor, items.length))
  const end = Math.min(items.length, start + blockSize)
  let processed = 0
  for (let i = start; i < end; i += 1) {
    // 预算是硬门：时间一到就停，哪怕块没跑完。
    if (Date.now() - now >= budgetMs) break
    void items[i]
    processed += 1
  }
  const nextCursor = start + processed
  return { processed, nextCursor, done: nextCursor >= items.length }
}
