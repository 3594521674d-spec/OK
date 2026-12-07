/**
 * 精确匹配缓存（gw.59/gw.62）。
 *
 * ## 两条能力
 *
 * - gw.59 精确匹配缓存：缓存按**整个请求体**算哈希，完全相同的请求
 *   第二次直接命中缓存，不再调上游，适合重复率高的固定问答。
 * - gw.62 缓存命中响应头：缓存命中的响应带缓存键响应头，拿这个键能
 *   主动删缓存，调试缓存问题先看这个头。
 *
 * ## 开关与边界
 *
 * - **默认关**：环境变量 `EXACT_CACHE_ENABLED=1` 才开（见 `isExactCacheEnabled`）。
 *   未配置时行为与现在一模一样（不读缓存、不写缓存、不加响应头）；
 * - 只缓存**非流式**对话成功响应（`stream !== true` 且上游回 200 的 JSON）：
 *   流式响应是边吐边走的，不进缓存；
 * - 只缓存**主窗口配额已放行**的请求：缓存查在 `guardV1` 之后做，
 *   命中仍计 1 个请求（`countUse` 已在守卫里占过名额），token 按 0 记
 *   （命中没调上游，没有真实 token 可补）—— 与「命中省钱」的语义一致；
 * - 键是整个请求体的 SHA-256（键名排序后序列化，键顺序不同也命中）；
 * - 内存缓存（FC 实例级）：默认 TTL 5 分钟、最多 200 条，超了丢最旧的。
 *   多实例部署时各实例各一份（命中率按实例数打折，gw.61 的同款取舍，
 *   本网关没有共享 Redis，不硬造一个）。
 *
 * ## 响应头
 *
 * 命中与未命中都带 `x-gateway-cache-key`（值为本次请求的缓存键），
 * 命中时再带 `x-gateway-cache-hit: 1` 与 LiteLLM 同款的
 * `x-litellm-cache-key`（gw.62 引用的头名，方便按 LiteLLM 经验排查）。
 */

import { parseEnabled, parseInteger, type Env } from '../env.js'

/** 缓存键响应头（命中与未命中都带）。 */
export const EXACT_CACHE_KEY_HEADER = 'x-gateway-cache-key'

/** LiteLLM 同款缓存键头（gw.62 引用的头名，命中时带）。 */
export const LITELLM_CACHE_KEY_HEADER = 'x-litellm-cache-key'

/** 缓存命中标记头。 */
export const EXACT_CACHE_HIT_HEADER = 'x-gateway-cache-hit'

/** 默认 TTL（毫秒）：5 分钟。 */
export const DEFAULT_EXACT_CACHE_TTL_MS = 5 * 60 * 1000

/** 默认最多条数。 */
export const DEFAULT_EXACT_CACHE_MAX_ENTRIES = 200

/** 是否开启精确匹配缓存（默认关；显式 `1`/`true`/`on`/`yes` 才开）。 */
export function isExactCacheEnabled(env: Env): boolean {
  return parseEnabled(env.EXACT_CACHE_ENABLED, false)
}

/** 缓存 TTL（毫秒）：环境变量 `EXACT_CACHE_TTL_MS`，非法回落默认。 */
export function exactCacheTtlMs(env: Env): number {
  return parseInteger(env.EXACT_CACHE_TTL_MS, 1, 86_400_000) ?? DEFAULT_EXACT_CACHE_TTL_MS
}

/** 缓存最多条数：环境变量 `EXACT_CACHE_MAX_ENTRIES`，非法回落默认。 */
export function exactCacheMaxEntries(env: Env): number {
  return parseInteger(env.EXACT_CACHE_MAX_ENTRIES, 1, 10_000) ?? DEFAULT_EXACT_CACHE_MAX_ENTRIES
}

/**
 * 稳定序列化：对象键排序后序列化，数组顺序保留。
 *
 * ⚠️ `JSON.stringify` 不排序：`{"a":1,"b":2}` 与 `{"b":2,"a":1}`
 * 会算出两个键 —— 同一个请求因为键顺序不同就缓存失效，
 * 命中率白白打折。故这里先排键。
 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
}

/**
 * 整个请求体的缓存键（gw.59「按整个请求体算哈希」）。
 *
 * 形状：`sha256:<hex>`。`crypto.subtle` 在 Node 20 / Workers 都有。
 */
export async function exactCacheKey(body: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(stableStringify(body))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
  return `sha256:${hex}`
}

/** 一条缓存记录。 */
interface ExactCacheEntry {
  key: string
  /** 缓存的响应 JSON（深拷贝后存，不与调用方共享引用）。 */
  value: unknown
  /** 存入时刻（epoch ms）。 */
  storedAt: number
}

/**
 * 精确匹配缓存（内存，实例级）。
 *
 * `get` 命中过期条目时直接删掉并返回 `undefined`（懒过期，不另起清理循环）。
 */
export class ExactCache {
  private readonly entries = new Map<string, ExactCacheEntry>()

  constructor(
    private readonly ttlMs: number = DEFAULT_EXACT_CACHE_TTL_MS,
    private readonly maxEntries: number = DEFAULT_EXACT_CACHE_MAX_ENTRIES,
  ) {}

  get(key: string, now: number = Date.now()): unknown | undefined {
    const entry = this.entries.get(key)
    if (entry === undefined) return undefined
    if (now - entry.storedAt >= this.ttlMs) {
      this.entries.delete(key)
      return undefined
    }
    return entry.value
  }

  set(key: string, value: unknown, now: number = Date.now()): void {
    // ⚠️ 超了先丢最旧的（Map 按插入顺序排，第一个就是最旧的）。
    if (!this.entries.has(key)) {
      while (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value
        if (oldest === undefined) break
        this.entries.delete(oldest)
      }
    }
    this.entries.set(key, { key, value, storedAt: now })
  }

  /** 按键主动删缓存（gw.62「拿这个键能主动删缓存」）。 */
  delete(key: string): boolean {
    return this.entries.delete(key)
  }

  clear(): void {
    this.entries.clear()
  }

  /** 观测用：当前条数与配置。 */
  stats(): { size: number; ttlMs: number; maxEntries: number } {
    return { size: this.entries.size, ttlMs: this.ttlMs, maxEntries: this.maxEntries }
  }
}

/** 进程内单例（按需建：TTL/条数取自首次调用的 env，之后不变）。 */
let singleton: ExactCache | undefined

export function getExactCache(env?: Env): ExactCache {
  if (singleton === undefined) {
    singleton = new ExactCache(
      env !== undefined ? exactCacheTtlMs(env) : DEFAULT_EXACT_CACHE_TTL_MS,
      env !== undefined ? exactCacheMaxEntries(env) : DEFAULT_EXACT_CACHE_MAX_ENTRIES,
    )
  }
  return singleton
}

/** 单测用：换一个全新缓存（生产代码不调）。 */
export function resetExactCacheForTest(cache?: ExactCache): void {
  singleton = cache
}
