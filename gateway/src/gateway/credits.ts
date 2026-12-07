/**
 * `GET /v1/credits` 的口径计算（纯函数，不碰网络与存储）。
 *
 * ## 为什么口径要单独成模块
 *
 * 这个接口最容易错的就是「数字口径不一致」：上游积分、网关侧用量、
 * 子密钥配额是**三个不同宇宙的数字**，单位与归属都不同。
 * 把计算收进纯函数，单测可以直接钉死每一项的定义，
 * 路由层（`src/index.ts`）只负责取数与鉴权。
 *
 * ## 口径定稿（与 AGENTS.md §9.1b ⑩ 同步，改口径先改文档）
 *
 * ### 上游侧（单位：上游积分点数，实时查上游）
 *
 * - `total_available`：该 realm 内「有余额能力的供应商」各账号
 *   `ProviderBalance.total` 之和。`total` 是各供应商 `balance()` 返回的
 *   **可用总额（剩余积分）**，与 `/admin/packages` 的 `total` 同一数据源、
 *   同一次串行查询 —— 故线上对账时两者必然一致。
 * - `total_expiring`：各账号 `expiring` 之和（快过期部分，是 `total_available` 的子集）。
 * - `earliest_expiry`：各账号 `earliestExpiry` 的最小**非零**值，`0` = 无临期。
 * - 无余额能力的账号**不进总数**，列在 `skipped`（带 `reason`）；
 *   余额接口抛错的账号**不进总数**，列在 `errors`（带上游原文）；
 *   无凭据的账号直接跳过（与 `/admin/packages` 同款）。
 * - ⚠️ 上游接口**只给 remain（剩余），不给 size（授信总额）与 used（已用）**：
 *   咱们的 `ProviderBalance` 没有这两个字段，`packages` 明细也只有
 *   `{name, amount, expiry}`。故「授信总额」与「池级已用」**算不出来，
 *   不编** —— 响应里不出现这两个数。
 *   （参考：mix2api 的 `CreditSnapshot` 有 `remain/used/size` 三件套，
 *   但那是它自己的上游解析多拿了两个字段；咱们的上游层没解析出来，
 *   就不能凭空造一个。）
 *
 * ### 网关侧（单位：请求数 / token 数，归属：调用的这把子密钥）
 *
 * - `total_usage`：调用子密钥**本窗口**的用量
 *   `{requests, input_tokens, output_tokens, total_tokens, rejected,
 *   window_start, window_hours}`。管理员主密钥调用时为 `null`
 *   （主密钥没有用量窗口）。
 * - `key_remaining`：子密钥剩余配额 `{requests, tokens}`；
 *   某项上限为 `0`（不限）时对应字段为 `null`；管理员调用时为 `null`。
 * - ⚠️ **`total_available` 与 `total_usage` 不可相减**：前者是池里各账号
 *   剩的上游积分点数，后者是这把 key 在网关侧的请求/token 计数，
 *   单位、归属都不同。「剩余」只在各自宇宙里算：上游剩余就是
 *   `total_available` 本身；key 剩余是 `key_remaining`。
 * - ⚠️ **不给池级总用量**：`usage.ts` 的 ring/days 是网关侧**全 key
 *   全账号**的流量合计，与「这把 key 本窗口用了多少」和「上游还剩
 *   多少积分」都是不同量纲；mix2api 仪表盘的「总积分 / 总额度」也是
 *   分开的两栏（总额度是 key 的 quota 上限），不是三者相加。
 *   混进一个响应只会让人拿去相减 —— 故不给。
 * - 本次查询本身计 1 个请求（`guardV1` 的 `countUse`，与 `/v1/models`
 *   同款）；但那次记账是异步的，`total_usage` 里的计数**可能滞后
 *   本次这 1 个请求**。
 */

import {
  type ApiKeyLimits,
  type ApiKeyUsage,
  isWindowExpired,
  resetUsageWindow,
} from '../store/apikeys.js'

/** 有余额的账号行（与 `/admin/packages` 的成功行形状相同）。 */
export interface CreditsBalanceAccount {
  uid: string
  provider: string
  nickname: string
  total: number
  expiring: number
  earliestExpiry: number
  packages: Array<{ name: string; amount: number; expiry: number }>
}

/** 无余额能力的账号行（与 `/admin/packages` 的跳过行形状相同）。 */
export interface CreditsSkippedAccount {
  uid: string
  provider: string
  nickname: string
  skipped: true
  reason: string
}

/** 余额接口失败的账号行（与 `/admin/packages` 的失败行形状相同）。 */
export interface CreditsErrorAccount {
  uid: string
  provider: string
  nickname: string
  error: string
}

/** `/v1/credits` 与 `/admin/packages` 共用的逐账号行。 */
export type CreditsAccountRow = CreditsBalanceAccount | CreditsSkippedAccount | CreditsErrorAccount

/** 余额行判定（`skipped` / `error` 行没有 `total`）。 */
export function isBalanceRow(row: CreditsAccountRow): row is CreditsBalanceAccount {
  return typeof (row as CreditsBalanceAccount).total === 'number'
}

/** 逐账号行的汇总（上游侧三个数 + 两份清单）。 */
export interface CreditsSummary {
  /** 有余额能力账号的 `total` 之和（上游剩余积分）。 */
  totalAvailable: number
  /** 各账号 `expiring` 之和（`totalAvailable` 的子集）。 */
  totalExpiring: number
  /** 各账号 `earliestExpiry` 的最小非零值，`0` = 无临期。 */
  earliestExpiry: number
  /** 无余额能力的账号（不进总数）。 */
  skipped: CreditsSkippedAccount[]
  /** 余额接口失败的账号（不进总数）。 */
  errors: CreditsErrorAccount[]
}

/** 对逐账号行求和（纯函数）。 */
export function summarizeCredits(rows: CreditsAccountRow[]): CreditsSummary {
  let totalAvailable = 0
  let totalExpiring = 0
  let earliestExpiry = 0
  const skipped: CreditsSkippedAccount[] = []
  const errors: CreditsErrorAccount[] = []
  for (const row of rows) {
    if ('skipped' in row && row.skipped) {
      skipped.push(row)
      continue
    }
    if ('error' in row) {
      errors.push(row)
      continue
    }
    if (!isBalanceRow(row)) continue
    totalAvailable += row.total
    totalExpiring += row.expiring
    if (row.earliestExpiry > 0 && (earliestExpiry === 0 || row.earliestExpiry < earliestExpiry)) {
      earliestExpiry = row.earliestExpiry
    }
  }
  return { totalAvailable, totalExpiring, earliestExpiry, skipped, errors }
}

/** 子密钥本窗口用量视图（`total_usage` 的形状）。 */
export interface KeyUsageView {
  requests: number
  input_tokens: number
  output_tokens: number
  total_tokens: number
  rejected: number
  window_start: number
  window_hours: number
}

/** 子密钥剩余配额视图（`key_remaining` 的形状；`null` = 该项不限）。 */
export interface KeyRemainingView {
  requests: number | null
  tokens: number | null
}

/**
 * 把一条原始用量计数换算成 `total_usage` 视图。
 *
 * ⚠️ 窗口过期要**先重置再读**（与 `authenticate` 同款）：
 * 否则上一窗口用满的计数会让新窗口一开局就显示「已用完」。
 * `windowHours === 0`（永不重置）时 `isWindowExpired` 只在从未统计过时为真，
 * 故这里直接复用它，不自己重写判据。
 */
export function toKeyUsageView(usage: ApiKeyUsage, limits: ApiKeyLimits, now: number): KeyUsageView {
  const current = isWindowExpired(usage, limits, now) ? resetUsageWindow(usage, now) : usage
  return {
    requests: current.requests,
    input_tokens: current.inputTokens,
    output_tokens: current.outputTokens,
    total_tokens: current.inputTokens + current.outputTokens,
    rejected: current.rejected,
    window_start: current.windowStart,
    window_hours: limits.windowHours,
  }
}

/**
 * 子密钥剩余配额（上限减去本窗口已用；上限 `0` = 不限 → `null`）。
 *
 * ⚠️ 这里减的是**重置过窗口**的用量（与 `toKeyUsageView` 同一份 `current`），
 * 不能拿原始 `usage` 直接减 —— 否则跨窗口后剩余会是负数。
 */
export function remainingForKey(usage: ApiKeyUsage, limits: ApiKeyLimits, now: number): KeyRemainingView {
  const current = isWindowExpired(usage, limits, now) ? resetUsageWindow(usage, now) : usage
  return {
    requests: limits.maxRequests > 0 ? Math.max(0, limits.maxRequests - current.requests) : null,
    tokens:
      limits.maxTokens > 0
        ? Math.max(0, limits.maxTokens - (current.inputTokens + current.outputTokens))
        : null,
  }
}

/** 今日按模型聚合的一行（`usage_today_by_model` 的元素形状，与 `UsageSummary.byModel` 一致）。 */
export interface CreditsUsageByModel {
  model: string
  count: number
  input: number
  output: number
  failed: number
}

/** `GET /v1/credits` 的完整响应体（`object: 'credits'`）。 */
export interface CreditsResponse {
  object: 'credits'
  realm: string
  total_available: number
  total_expiring: number
  earliest_expiry: number
  /** 调用子密钥本窗口用量；管理员主密钥调用时为 `null`。 */
  total_usage: KeyUsageView | null
  /** 子密钥剩余配额；管理员调用时为 `null`。 */
  key_remaining: KeyRemainingView | null
  /** 逐账号明细（与 `/admin/packages` 的行形状相同）。 */
  accounts: CreditsAccountRow[]
  /** 无余额能力的账号摘要（`accounts` 里 `skipped` 行的子集）。 */
  skipped: CreditsSkippedAccount[]
  /** 余额接口失败的账号摘要（`accounts` 里 `error` 行的子集）。 */
  errors: CreditsErrorAccount[]
  /**
   * 今日按模型聚合的用量（来自 `pool.usageSummary(1)` 的 `byModel`）。
   *
   * ⚠️ 失败时为 `null`（用量读不到不该让余额查询整体挂掉），
   * 不是「今日没有用量」——后者是 `[]`。调用方要区分这两者。
   */
  usage_today_by_model: CreditsUsageByModel[] | null
}

/**
 * 组装 `GET /v1/credits` 响应（纯函数）。
 *
 * @param keyUsage - 调用子密钥的原始用量计数（管理员调用时传 `null`）；
 *   与之配对的 `keyLimits` 同时传 `null`。
 * @param usageTodayByModel - 今日按模型聚合（`pool.usageSummary(1)` 的
 *   `byModel`）；不传时为 `null`（调用方读用量失败时传 `null`，不让
 *   `/v1/credits` 挂掉）。
 */
export function buildCreditsResponse(input: {
  realm: string
  accounts: CreditsAccountRow[]
  keyUsage: ApiKeyUsage | null
  keyLimits: ApiKeyLimits | null
  now: number
  usageTodayByModel?: CreditsUsageByModel[] | null
}): CreditsResponse {
  const summary = summarizeCredits(input.accounts)
  const hasKey = input.keyUsage !== null && input.keyLimits !== null
  return {
    object: 'credits',
    realm: input.realm,
    total_available: summary.totalAvailable,
    total_expiring: summary.totalExpiring,
    earliest_expiry: summary.earliestExpiry,
    total_usage:
      hasKey && input.keyUsage !== null && input.keyLimits !== null
        ? toKeyUsageView(input.keyUsage, input.keyLimits, input.now)
        : null,
    key_remaining:
      hasKey && input.keyUsage !== null && input.keyLimits !== null
        ? remainingForKey(input.keyUsage, input.keyLimits, input.now)
        : null,
    accounts: input.accounts,
    skipped: summary.skipped,
    errors: summary.errors,
    usage_today_by_model: input.usageTodayByModel ?? null,
  }
}
