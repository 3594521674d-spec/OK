/**
 * AccountPool：账号池的**唯一权威状态**（FC 版，状态在 Table Store 里）。
 *
 * 账号池的冷却/熔断/降权/租约是**必须跨请求共享且必须串行修改**的状态。
 * FC 实例会水平扩展 + 随时回收，模块级变量等于「每个实例一份」，状态必然撕裂。
 *
 * DO 原来提供三件事，这里分别重建：
 * 1. **单点串行** → 行级 CAS（`mutateAccount` / `casKv`，见 plan §2.4）；
 * 2. **持久化存储** → Table Store 行（`accounts` / `credentials` / `kv` 等 6 张表）；
 * 3. **alarm** → 不需要（任务执行器在 `src/fc/task-runner.ts`）。
 *
 * 按 realm（`cn` / `global`）**分片**而不是全局单例：`realm` 是 `accounts`
 * 表主键的第一列，分片变成行键里的列，而不是 DO 实例名。
 *
 * ## 分层纪律（重要）
 *
 * 本类**只做状态读写与选号**，不做上游网络请求。
 * 理由：把上游 fetch 与状态修改耦合在一起，会让「一次调用 = 一步」的纪律失效。
 * 上游请求由网关侧发起。
 */

import { CasConflictError, type RowStore } from '../fc/store.js'
import {
  type AccountState,
  computePacingSlot,
  computeSoftBackoffMs,
  createAccountState,
  healthy,
  healthyForModel,
  isActive,
  isModelBreakerHalfOpen,
  isModelBreakerOpen,
  MODEL_BREAKER_MAX_MS,
  MODEL_BREAKER_PROBE_MS,
  MODEL_BREAKER_THRESHOLD,
  MODEL_BREAKER_WINDOW_MS,
  modelExempt,
  modelCooldownClear,
  normalizeAccountState,
  normalizeKeyLimits,
  pruneExpired,
  type KeyLimits,
} from './state.js'
import {
  casKv,
  deleteAccount,
  deleteCredential,
  deleteLoginSession,
  deleteSession,
  deleteSessionsByUid,
  kvDelete,
  kvGet,
  kvGetValue,
  kvPut,
  listAccounts,
  listCredentialUids,
  pruneLoginSessions,
  pruneSessions,
  readAccount,
  readCredential,
  readLoginSession,
  readSession,
  writeAccount,
  writeCredential,
  writeLoginSession,
  writeSession,
} from '../store/db.js'
import { decryptCredential, encryptCredential, requireCredentialKey } from '../store/crypto.js'
import {
  type ApiKeyLimits,
  type ApiKeyRecord,
  type ApiKeyUsage,
  type SoftCapWindow,
  defaultApiKeyLimits,
  emptyApiKeyUsage,
  emptySoftCapWindow,
  isWindowExpired,
  newApiKeyId,
  normalizeApiKeyLimits,
  normalizeApiKeyRecord,
  recordSoftCapTokens,
  resetUsageWindow,
} from '../store/apikeys.js'
import { cstDay } from '../upstream/travel.js'
import {
  emptyUsageState,
  migrateUsageState,
  pruneUsageDays,
  recordUsageInto,
  summarizeUsageState,
  trimUsageRing,
  type UsageRecord,
  type UsageState,
  type UsageSummary,
} from '../store/usage.js'
import type { MidjourneyTaskRecord } from '../providers/midjourney.js'
import type { SunoTaskRecord } from '../providers/suno.js'
import type { VideoChannelTaskRecord } from '../providers/video-channel.js'
import { emptyQqProactiveState, emptyQqStatus, parseQqChatMemory, type QqChatMemory, type QqProactiveState, type QqStatus } from '../gateway/qq.js'
import { normalizeBtcWatchState, type BtcWatchState } from '../gateway/btc-watch.js'
import {
  MOCHI_CHAT_SESSION_PREFIX,
  MOCHI_MANUSCRIPT_PREFIX,
  MOCHI_SETTINGS_KEY,
  MOCHI_WRITING_KEY,
  isPlainObject,
  mochiId,
  sortMochiByUpdatedAtDesc,
  toMochiChatSessionSummary,
} from '../gateway/mochi.js'
import {
  normalizePaperPortfolio,
  normalizeSignalsState,
  type PaperPortfolio,
  type SignalsState,
} from '../gateway/signals.js'
import {
  checkMinuteBucket,
  DEFAULT_AUTO_BAN_THRESHOLD,
  defaultOpsConfig,
  generateRedemptionCode,
  isAutoBanError,
  newRedemptionId,
  normalizeOpsConfig,
  normalizeRedemption,
  redeemInList,
  shouldAutoBan,
  weightedPickIndex,
  type OpsConfig,
  type RateLimitBucket,
  type RedemptionCode,
  type RedeemOutcome,
} from '../gateway/ops.js'
import {
  emptyGatewayRoutingConfig,
  normalizeGatewayRoutingConfig,
  selectByStrategy,
  type GatewayRoutingConfig,
  type RoutingConfig,
} from '../gateway/routing.js'

/**
 * 用量状态的存储键（**一个 key 装明细环 + 按天聚合**）。
 *
 * ⚠️ 为什么合并成一个 key：`recordUsage` 在推理的关键路径上，每次都是一次
 * 读 + 一次写。拆成两个 key 会让每笔请求写两次 —— 在 Free 计划下白白
 * 翻倍 DO 行写入配额消耗，换不到任何好处。
 */
const USAGE_STATE_KEY = 'usage:state'

/**
 * 子密钥记录的存储键。
 *
 * ⚠️ 与用量计数**分开两个 key**：记录只在增删改时写（低频），
 * 而用量计数在**每个** `/v1/*` 请求后都要写（高频）。合并成一个 key 会让
 * 每次请求都重写整个记录数组 —— 白白放大 DO 写入量与冲突面。
 */
const API_KEYS_KEY = 'apiKeys'

/** 子密钥用量计数的存储键（按 id 索引）。 */
const API_KEY_USAGE_KEY = 'apiKeyUsage'

/** 运营配置的存储键（D 批，见 `gateway/ops.ts` 的 `OpsConfig`）。 */
const OPS_CONFIG_KEY = 'ops:config'

/** 路由配置总表的存储键（见 `gateway/routing.ts` 的 `GatewayRoutingConfig`）。 */
const ROUTING_CONFIG_KEY = 'routing:config'

/** 兑换码表的存储键（D 批，兑换码数组整表 CAS，见 `redeemCode`）。 */
const REDEMPTIONS_KEY = 'redemptions'

/** 限速桶的存储键前缀（D 批，一 KEY 一行：`ratelimit:<keyId>`）。 */
const RATE_LIMIT_KEY_PREFIX = 'ratelimit:'

/**
 * MJ 生图任务记录的存储键（任务 id → 记录；创建与轮询两端共享）。
 *
 * ⚠️ 清理策略与视频通道任务同款：写入时顺带清掉
 * 24 小时前的旧任务、只留最新 100 条。任务记录里**不存任何 KEY**，
 * 只有上游任务 id 与结果地址。
 */
const MJ_TASKS_KEY = 'mj:tasks'

/** Suno 音乐任务记录的存储键（与 MJ 同款：24 小时 + 最多 100 条）。 */
const SUNO_TASKS_KEY = 'suno:tasks'

/**
 * 生视频任务通道记录的存储键（B 批五家共用一个 key，任务 id → 记录）。
 *
 * 五家的记录字段完全相同（见 `providers/video-channel.ts` 的
 * `VideoChannelTaskRecord`），用 `provider` 字段区分是哪家，没必要
 * 拆成五个 key。清理策略与 MJ / Suno 同款：24 小时 + 最多 100 条。
 * 任务记录里**不存任何 KEY**，只有上游任务 id 与结果地址。
 */
const VIDEO_CHANNEL_TASKS_KEY = 'video-channel:tasks'

/**
 * 规范化一条用量记录（读库时用）。
 *
 * ⚠️ 字段缺失不能抛错、也不能算出 `NaN`：`NaN` 会让面板显示 `NaN`
 * 且**所有配额比较都为 false**（于是「超限」永远判不出来）。
 */
function normalizeApiKeyUsage(raw: unknown): ApiKeyUsage | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)
  const tokenMap = (v: unknown): Record<string, number> => {
    const out: Record<string, number> = {}
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return out
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (typeof val === 'number' && Number.isFinite(val) && val >= 0) out[k] = val
    }
    return out
  }
  // gw.54：软上限窗口缺字段时回落空窗口（老用量记录没有这三档，不因此丢弃整条）。
  const softWindow = (v: unknown): SoftCapWindow => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return emptySoftCapWindow()
    const w = v as Record<string, unknown>
    return { start: num(w.start), tokens: num(w.tokens) }
  }
  return {
    windowStart: num(o.windowStart),
    requests: num(o.requests),
    inputTokens: num(o.inputTokens),
    outputTokens: num(o.outputTokens),
    rejected: num(o.rejected),
    lastAt: num(o.lastAt),
    lastIp: typeof o.lastIp === 'string' ? o.lastIp : '',
    lastModel: typeof o.lastModel === 'string' ? o.lastModel : '',
    modelTokens: tokenMap(o.modelTokens),
    soft5h: softWindow(o.soft5h),
    softDay: softWindow(o.softDay),
    soft7d: softWindow(o.soft7d),
  }
}

/** 旧版的键（只存裸明细数组）。仅用于**一次性迁移**，见 `loadUsageState`。 */
const LEGACY_USAGE_RING_KEY = 'usage:ring'

/** 模型成本账本的存活时长：6h 外的价格不再采信（Go 侧 `modelCostTTL` 同口径）。 */
const MODEL_COST_TTL_MS = 6 * 60 * 60 * 1000

/** 会话粘性默认 TTL。 */
export const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000

/**
 * 防惊群的「冷却窗口」：{@link SPREAD_WINDOW_MS} 内刚被选中过的账号，
 * 下次选号会被**优先排除**（除非排除后一个不剩）。
 *
 * ## 为什么需要（实测缺陷）
 *
 * 上游对**同一账号的并发流**不友好：后来者会把先前的流**踢掉** ⇒
 * 用户看到「长回答中途突然停止、没有任何输出」。
 * 纯加权随机每次都独立掷骰，完全可能连中同一账号。
 *
 * 值取 3 秒：足够把「并发几秒内到达的请求」摊开，
 * 又不至于让账号在半天内被闲置（长回答动辄几十秒，
 * 窗口太长会让后续单发请求也被迫换号，反而丢 prompt cache）。
 */
export const SPREAD_WINDOW_MS = 3_000

/**
 * IP 级 WAF 拦截的判定窗口与阈值。
 *
 * ## 为什么需要「IP 级」这一层（Go 侧 `internal/server/wafip.go` 的教训）
 *
 * 实测记录：**3 个账号在 1 秒内全部命中 403** —— 那不是账号问题，是**出口 IP 被拦**。
 * 若只有账号级冷却，轮转逻辑会把一次客户端请求**放大 MaxRotate 倍**：
 * 每个号都去撞一次同一堵墙，反而加重风控。
 *
 * ⇒ 判据是「**短窗内多个不同账号**接连命中」，而不是「同一账号反复命中」：
 * - 同一个号反复 403 → 账号级偶发，交给软冷却（已有的逻辑）；
 * - **不同号**在 60 秒内接连 403 → 已有 IP 级证据 ⇒ fail-fast，不再轮转。
 *
 * 阈值取 2：「多号」的最小定义。Go 侧同值（实测 3 号 1s 全拦，阈值 2 更早止损）。
 */
const WAF_IP_WINDOW_MS = 60_000
const WAF_IP_THRESHOLD = 2

/** 选号候选上限（Go 侧 top5）。 */
const TOP_N = 5

/**
 * 选号输入。
 *
 * ⚠️ `model` 必须**真的传**：传空串会让模型级冷却过滤整体短路
 * （Go 侧 `account-pool.ts:917` 记录过的缺陷）。
 */
export interface PickRequest {
  realm: string
  /**
   * 只要该供应商的账号（空串 = 不限）。
   *
   * ⚠️ 过滤必须在这里做，**不能**在 `pick()` 返回之后再筛（实测踩到）：
   * 后者会先选中一个别家的账号、再把它丢掉，于是
   * 「池里有账号但当前供应商没账号」时表现为 `pick()` 返回了号、
   * 调用方却拿不到人 → 直接被当成「没有可用账号」。
   */
  provider?: string
  /** 目标模型；空串表示「还没定模型」——此时不做模型级过滤。 */
  model: string
  /**
   * **优先**使用的账号（会话粘性）。
   *
   * ⚠️ 语义是「优先」不是「只要」：它在候选集里**排到最前**，
   * 但若它已不可用（冷却/熔断/模型限流/被 exclude），
   * 会**自然回落到**其余候选 —— 绝不能因为「粘性的那个挂了」就报「没有可用账号」。
   *
   * ## 为什么值得做（上游 prompt cache）
   *
   * 同一会话若每次都落不同账号，上游的 prompt cache **永远不命中**：
   * 每一轮都要重新处理整个上下文 ⇒ **更慢、更贵**（按 token 计费时尤其明显）。
   * 绑定会话到账号后，第二轮起就能命中缓存。
   *
   * ⚠️ 只在**候选集内**提升优先级，不绕过任何健康检查 ——
   * 粘性不该让一个正在冷却的账号被强行使用。
   */
  preferred?: string
  /** 已尝试过的 uid，必须排除（跨重试保留，否则会在账号间无限来回）。 */
  exclude: string[]
  /**
   * 令牌分组（D 批运营功能）。
   *
   * 硬隔离：只选与令牌同组的账号（`AccountState.group`）；同组一个可用
   * 都没有时返回 undefined，**不回落到别的组**（否则别人的账号会被串用）。
   * 空串/不传 = 不分组，行为与原来一点不变。
   */
  group?: string
  /**
   * 直连账号白名单（key 直连账号）。
   *
   * **优先级高于分组**：非空时只选这张表里的账号，`group` 整个不看；
   * 表里一个可用都没有时返回 undefined，**不回落到别的账号**。
   * 空数组/不传 = 不直连，走原来的分组规则。
   *
   * ⚠️ 过滤位置：健康过滤**之后**、spread/preferred **之前** ——
   * 白名单里的坏号（冷却/禁用）照样选不到；会话粘性只在白名单内生效。
   */
  accounts?: string[]
  /**
   * 强制直达（rp.30 / rp.50：`x-weave-force-model` 头精确命中本次模型时置 true）。
   *
   * 只绕过该模型的 **529 熔断器**（半开探测也不拦）；健康、冷却、分组、
   * 白名单、本地限额一律照常。没有它时熔断器打开的模型选不到号。
   */
  forceModel?: boolean
  /**
   * 路由策略（gw.03-09）。
   *
   * 未配置（`undefined` 或 `strategy` 缺失/`default`）时行为与现在一模一样。
   * 配置时插在**分组/直连账号过滤之后**、`preferred`/spread 之前
   * （过滤顺序：健康 → 分组/直连账号 → 策略 → preferred/spread）。
   * 定死胜者的策略（`priority` / `headroom` 等）会把候选集收成单个胜者，
   * 于是 `preferred` 只有在它就是胜者时才生效 —— 策略优先于会话粘性。
   */
  routing?: RoutingConfig
  /**
   * 随机源（生产默认 `Math.random`；单测可注入固定值让策略可复现）。
   */
  random?: () => number
  now: number
}

/** 选号结果。 */
export interface PickResult {
  uid: string
  state: AccountState
}

// ── rp.33 凭据池本地限额：进程内计数 ──

/** 单条 Key 在三个滚动窗口里的已用计数（进程内，不落盘）。 */
export interface KeyUsageCounters {
  minStart: number
  hourStart: number
  dayStart: number
  reqMin: number
  reqHour: number
  reqDay: number
  tokMin: number
  tokHour: number
  tokDay: number
  imgMin: number
  imgHour: number
  imgDay: number
}

/** 该 Key 是否已触顶任一本地限额（限额 0 = 不限）。 */
export function isKeyOverLimit(limits: KeyLimits, usage: KeyUsageCounters): boolean {
  const over = (limit: number, used: number): boolean => limit > 0 && used >= limit
  return (
    over(limits.reqPerMin, usage.reqMin) ||
    over(limits.reqPerHour, usage.reqHour) ||
    over(limits.reqPerDay, usage.reqDay) ||
    over(limits.tokensPerMin, usage.tokMin) ||
    over(limits.tokensPerHour, usage.tokHour) ||
    over(limits.tokensPerDay, usage.tokDay) ||
    over(limits.imagesPerMin, usage.imgMin) ||
    over(limits.imagesPerHour, usage.imgHour) ||
    over(limits.imagesPerDay, usage.imgDay)
  )
}

/** 探测中的半开熔断器过期多久算失联（5 分钟：探测请求本身早该有结果了）。 */
const MODEL_PROBE_STALE_MS = 5 * 60 * 1000

/** 账号池（FC 版）：普通类，状态在 Table Store 里，不再是 Durable Object。
 *
 * 调用方（src/index.ts、src/gateway/*）看到的方法签名与 DO 版一致，
 * 只是构造方式变了：`new AccountPool(store, credentialKey)`。
 * 建表由入口（src/fc/handler.ts 的 createEnv）在冷启动时做一次，
 * 不在这里做（构造器是同步的，且不应每次调用都建表）。
 */
export class AccountPool {
  private store: RowStore
  private credentialKey: string | undefined

  constructor(store: RowStore, credentialKey?: string) {
    this.store = store
    this.credentialKey = credentialKey
  }

  /**
   * 账号行的 CAS 更新循环（DO 单线程串行的 FC 等价实现，plan §2.4）。
   *
   * 读整行 → `fn` 改内存对象 → 带 `version` 条件写回；冲突则重读重算，
   * 最多 3 次。3 次仍冲突抛错 —— 不静默覆盖、不无限重试。
   * `fn` 必须是纯函数（只改 state，不做 I/O）。
   * 账号不存在时返回 undefined（调用方按“不存在”处理）。
   */
  private async mutateAccount<T>(uid: string, now: number, fn: (state: AccountState) => T): Promise<{ state: AccountState; result: T } | undefined> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const row = await readAccount(this.store, uid)
      if (row === undefined) return undefined
      const state = normalizeAccountState(JSON.parse(row.state))
      if (state === undefined) return undefined
      const result = fn(state)
      try {
        await writeAccount(this.store, state.uid, state.realm, JSON.stringify(state), now, row.version)
        return { state, result }
      } catch (error) {
        if (error instanceof CasConflictError) continue
        throw error
      }
    }
    throw new Error(`账号 ${uid} 写冲突重试 3 次仍失败`)
  }

  /** 写入 / 覆盖一个账号的完整状态（带 CAS 重试；冲突时重读再写）。 */
  async upsertAccount(state: AccountState, now: number): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const row = await readAccount(this.store, state.uid)
      try {
        await writeAccount(this.store, state.uid, state.realm, JSON.stringify(state), now, row?.version)
        return
      } catch (error) {
        if (error instanceof CasConflictError) continue
        throw error
      }
    }
    throw new Error(`账号 ${state.uid} 写冲突重试 3 次仍失败`)
  }

  /** 读取一个账号。 */
  async getAccount(uid: string): Promise<AccountState | undefined> {
    const row = await readAccount(this.store, uid)
    return row === undefined ? undefined : normalizeAccountState(JSON.parse(row.state))
  }

  /**
   * 一次性数据迁移：把 `provider: 'workbuddy'`（当时指**国内版**）改成 `'buddy'`。
   *
   * ## ⚠️ 为什么必须做（否则是静默的数据错误）
   *
   * 本项目早期只有国内版，它当时的 id 就是 `workbuddy`。
   * 接入国际版后 `workbuddy` 的含义**变成了国际版** ——
   * 若不迁移，既有的国内账号会被当成国际账号，
   * 于是拿国内凭据去打 `www.workbuddy.ai`，**必然 401**，
   * 且用户看到的是「凭据失效」，真实原因（id 语义变了）完全看不出来。
   *
   * 判据：`provider === 'workbuddy'` **且**凭据里的 domain 不含 `workbuddy.ai`。
   * 幂等：跑第二次时已经是 `buddy`，不再命中。
   */
  private async migrateBuddyIds(realm: string, now: number): Promise<number> {
    const rows = await listAccounts(this.store, realm)
    let migrated = 0
    for (const row of rows) {
      const state = normalizeAccountState(JSON.parse(row.state))
      if (state === undefined || state.provider !== 'workbuddy') continue

      // 读凭据看 domain —— 国际版凭据的 domain 含 workbuddy.ai
      const stored = await readCredential(this.store, state.uid)
      let domain = ''
      if (stored !== undefined) {
        try {
          const key = requireCredentialKey(this.credentialKey)
          const cred = (await decryptCredential(key, stored)) as { extras?: { domain?: string } } | undefined
          domain = cred?.extras?.domain ?? ''
        } catch {
          // 凭据解不开（如换了 CREDENTIAL_KEY）→ 不猜，保持原样
          continue
        }
      }

      // 是国际账号就保留 workbuddy；否则迁到 buddy
      if (domain.includes('workbuddy.ai')) continue
      await this.mutateAccount(state.uid, now, (s) => { s.provider = 'buddy' })
      migrated += 1
    }
    return migrated
  }

  /** 列出某 realm 的全部账号（惰性剪枝过期条目）。 */
  async listAccounts(realm: string, now: number): Promise<AccountState[]> {
    // ⚠️ 惰性跑一次 id 迁移（幂等 + 用 storage 标志保证只跑一次）。
    // 放在这里而不是启动钩子：DO 没有可靠的「启动」时机，而 listAccounts
    // 是所有读路径的必经之处，天然覆盖「老数据第一次被访问」。
    const migrated = await kvGetValue<boolean>(this.store, 'buddyIdMigrated')
    if (migrated !== true) {
      await this.migrateBuddyIds(realm, now).catch(() => 0)
      await kvPut(this.store, 'buddyIdMigrated', true)
    }

    const rows = await listAccounts(this.store, realm)
    const out: AccountState[] = []
    for (const row of rows) {
      const state = normalizeAccountState(JSON.parse(row.state))
      // ⚠️ 解析失败（数据损坏）时跳过该条，而不是让整个列表 500
      if (state === undefined) continue
      // 供应商不匹配的直接跳过（不同家的凭据/协议完全不同）
      if (pruneExpired(state, now, MODEL_COST_TTL_MS)) {
        // 剪枝结果不回写：过期条目不影响判定，回写反而多一次 SQLite 往返。
        // 下次真实状态变更时会一并落盘。
      }
      out.push(state)
    }
    return out
  }

  /** 删除账号（连带其会话绑定）。 */
  async removeAccount(uid: string): Promise<void> {
    await deleteAccount(this.store, uid)
    await deleteSessionsByUid(this.store, uid)
  }

  /**
   * 选号。
   *
   * 严格照 Go 侧 `pick.go` 的**顺序**（顺序即语义，不可调换）：
   * 1. 健康过滤（含模型级）
   * 2. 排除已尝试
   * 3. 在途过滤（**本实现暂不做租约**，见下方注记）
   * 4. 权重计算 → 加权随机
   *
   * ⚠️ **有意未实现**：Go 侧的 `costTier` 三层硬分层与「积分保底拦截」依赖
   * 实测扣费账本（`modelCosts`）。第一版账号数少（1–3 个），分层收益低于
   * 实现复杂度，故只保留**积分保底**所需的账本字段，不做分层选号。
   * 这是**刻意**的范围裁剪，不是遗漏（AGENTS.md §3.2）。
   */
  async pick(request: PickRequest): Promise<PickResult | undefined> {
    const { realm, model, exclude, now } = request
    const wantProvider = request.provider ?? ''
    const excludeSet = new Set(exclude)

    // ⚠️ IP 级拦截激活期内**直接放弃**，连一个号都不试。
    // 理由见 WAF_IP_WINDOW_MS 的注释：继续轮转只会把一次请求放大成 N 次撞墙。
    if (await this.wafGateActive(now)) return undefined

    const rows = await listAccounts(this.store, realm)
    let candidates: AccountState[] = []
    for (const row of rows) {
      const state = normalizeAccountState(JSON.parse(row.state))
      // ⚠️ 解析失败（数据损坏）时跳过该条，而不是让整个列表 500
      if (state === undefined) continue
      // 供应商不匹配的直接跳过（不同家的凭据/协议完全不同）
      if (wantProvider !== '' && (state.provider ?? 'workbuddy') !== wantProvider) continue
      if (excludeSet.has(state.uid)) continue
      pruneExpired(state, now, MODEL_COST_TTL_MS)
      if (!healthyForModel(state, now, model)) {
        // rp.50: 强制直达只绕过 529 熔断器 —— 账号级冷却/熔断/禁用与
        // 模型级冷却照常拦。`healthyForModel` 已把熔断器算进去，
        // 故只在「唯一被拦的原因是熔断器打开」时放行。
        const breakerOnly =
          request.forceModel === true &&
          isModelBreakerOpen(state, model, now) &&
          healthy(state, now) &&
          modelCooldownClear(state, model, now)
        if (!breakerOnly) continue
      }
      // rp.50: 半开熔断器同时只探一次（进程内占位；另一并发请求先探时跳过）。
      if (
        request.forceModel !== true &&
        isModelBreakerHalfOpen(state, model, now) &&
        this.isModelProbeInFlight(state.uid, model, now)
      ) {
        continue
      }
      // rp.33: 本地限额到顶的 Key 跳过，试同供应商其他可用 Key。
      if (isKeyOverLimit(state.keyLimits, this.keyUsageFor(state.uid, now))) continue
      candidates.push(state)
    }

    if (candidates.length === 0) return undefined

    // 直连账号白名单 —— accounts 非空时只留表里的账号；表里一个可用
    // 都没有就返回 undefined，不回落到别的账号（见 PickRequest.accounts）。
    // 优先级高于分组：勾了账号，分组过滤整个跳过。
    // accounts 为空 = 不直连，走下面的分组规则，行为与原来一点不变。
    if (request.accounts !== undefined && request.accounts.length > 0) {
      const allow = new Set(request.accounts)
      candidates = candidates.filter((s) => allow.has(s.uid))
      if (candidates.length === 0) return undefined
    } else if (request.group !== undefined && request.group !== '') {
      // 分组硬隔离 —— group 非空时只留同组账号；同组一个可用都没有就
      // 返回 undefined，不回落到别的组（见 PickRequest.group）。
      // group 为空 = 不分组，下面的过滤整个跳过，行为与原来一点不变。
      candidates = candidates.filter((s) => (s.group ?? '') === request.group)
      if (candidates.length === 0) return undefined
    }

    // 路由策略（gw.03-09）：分组过滤之后、`preferred`/spread 之前。
    // 未配置不干预；定死胜者收成 `[winner]`，给权重只改权重表。
    let strategyWeights: Map<string, number> | undefined
    let strategySkipSpread = false
    const rs = request.routing?.strategy
    if (rs !== undefined && rs !== 'default') {
      const outcome = selectByStrategy(candidates, request.routing!, {
        model,
        random: request.random ?? Math.random,
        ...(rs === 'round-robin'
          ? { roundRobinIndex: this.nextRoundRobinIndex(`${realm}|${wantProvider}|${model}|${request.group ?? ''}|${(request.accounts ?? []).join(',')}`) }
          : {}),
      })
      if (outcome.winner !== undefined) candidates = [outcome.winner]
      if (outcome.weightsByUid !== undefined) strategyWeights = outcome.weightsByUid
      strategySkipSpread = outcome.skipSpread === true
    }

    // 权重：积分越多越优先（温和偏好，不是硬门槛）。
    // ⚠️ 刻意**不**用 `Math.random()` 之外的全局状态：DO 单线程，无需防并发。
    // ⚠️ **会话粘性**：把 `preferred` 提到候选集最前，**直接返回**。
    //
    // 为什么直接返回而不是「加权倾斜」：加权仍会**随机落到别的账号**，
    // 那样 prompt cache 照样不命中 —— 粘性就失去意义了。
    // 而「优先账号挂了怎么办」已由上游的候选过滤解决：
    // 它不可用时压根不在 `candidates` 里，自然回落到其余候选。
    const preferred = request.preferred ?? ''
    if (preferred !== '') {
      const hit = candidates.find((s) => s.uid === preferred)
      if (hit !== undefined) {
        this.markPicked(hit.uid, hit, model, now)
        return { uid: hit.uid, state: hit }
      }
    }

    // rp.33: 凭据池优先级 —— 数字越小越优先；`0` = 未配置，排在所有已配之后。
    // ⚠️ 放在会话粘性之后：已钉住的会话优先保 prompt cache，不参与优先级重排。
    // 全部未配时 `minPriority` 是 Infinity，过滤跳过，行为与原来一模一样。
    const minPriority = Math.min(
      ...candidates.map((s) => (s.priority > 0 ? s.priority : Number.POSITIVE_INFINITY)),
    )
    if (Number.isFinite(minPriority)) {
      candidates = candidates.filter(
        (s) => (s.priority > 0 ? s.priority : Number.POSITIVE_INFINITY) === minPriority,
      )
    }

    // ⚠️ **防惊群：并发请求要摊到不同账号**（实测踩到的严重缺陷）。
    //
    // ## 为什么必须做（用户报「思考 78 秒又断了」）
    //
    // 上游对**同一账号的并发流**不友好：后来者会把先前的流**踢掉**，
    // 表现为「长回答中途突然停止、没有任何输出」。
    //
    // 实测对照（3 个相同 prompt 并发）：
    // - 加粘性前/未摊开 ⇒ **1 个被切断**；
    // - 强制落到不同账号 ⇒ **3/3 全部完整**。
    //
    // ⇒ 纯加权随机不够：它**每次都独立掷骰**，完全可能连中同一个账号。
    //
    // ## 做法：优先选「最近没被选中」的账号
    //
    // 在 `pick()` 时给账号打一个时间戳，下次选号**优先排除**
    // 「{@link SPREAD_WINDOW_MS} 内刚被选中过」的账号。
    // 若排除后一个都不剩，**就回落到全部候选**（绝不因此报「无可用账号」）。
    //
    // ⚠️ **刻意放在 `preferred` 之后**：显式声明了会话的客户端
    //（`user` / `conversation_id`）**优先保 prompt cache**，不参与摊开。
    // 只有「没声明会话」的请求才摊 —— 它们本来就没有缓存可命中。
    //
    const fresh = strategySkipSpread ? candidates : candidates.filter((s) => now - this.notePickedAt(s.uid) >= SPREAD_WINDOW_MS)
    const pool = fresh.length > 0 ? fresh : candidates

    // D 批：显式权重（`AccountState.weight`）优先于积分权重。
    // 任一候选配了显式权重（`> 0`）时，全部按显式权重加权随机，
    // 未配的按 1 算（默认均分）；都没配时走原来的积分权重。
    // 路由策略的权重表优先于以上两者（没给权重的账号按 1 算）。
    const hasExplicitWeight = pool.some((s) => s.weight > 0)
    const weights = pool.map((s) =>
      strategyWeights !== undefined
        ? (strategyWeights.get(s.uid) ?? 1)
        : hasExplicitWeight ? (s.weight > 0 ? s.weight : 1) : 1 + Math.max(0, s.credits) / 100,
    )
    const pickedIdx = weightedPickIndex(weights, (request.random ?? Math.random)())
    const chosen = pickedIdx >= 0 ? pool[pickedIdx] : undefined
    if (chosen !== undefined) {
      this.markPicked(chosen.uid, chosen, model, now)
      return { uid: chosen.uid, state: chosen }
    }

    // 浮点误差兜底：取最后一个候选（而不是返回 undefined —— 那会被上层误判为「无可用账号」）。
    const last = pool[pool.length - 1]
    if (last === undefined) return undefined
    this.markPicked(last.uid, last, model, now)
    return { uid: last.uid, state: last }
  }

  /**
   * 预约一次上游聊天请求的发送时刻（pacing，Bottleneck `minTime` 的 Table Store 版）。
   *
   * 2026-11-12 限流防护：群里多人同时说话时，多个实例并发选到同一豆包号、
   * 一股脑发过去就会撞上限流。CAS 串行：每次调用都按
   * `computePacingSlot` 算出 `waitMs` 并把 `nextChatSlotAt` 往后推一个间隔，
   * 调用方睡够 `waitMs` 再发 —— 突发请求被摊开成每秒最多一个。
   *
   * ⚠️ 每调一次写一次账号行。账号不存在返回 `{ waitMs: 0 }`
   * （调用方直接发，不因 pacing 断服）。CAS 冲突是常态不是异常：
   * 重试 3 次仍冲突时调用方 fail-open 直接发（与 DO 版的调用点约定一致）。
   */
  async acquireChatSlot(uid: string, now: number, minIntervalMs: number): Promise<{ waitMs: number }> {
    const out = await this.mutateAccount(uid, now, (state) => {
      const slot = computePacingSlot(state.nextChatSlotAt, now, minIntervalMs)
      state.nextChatSlotAt = slot.nextSlotAt
      return slot.waitMs
    }).catch(() => undefined)
    return { waitMs: out?.result ?? 0 }
  }

  /**
   * 最近一次选中该账号的时刻（**进程内**，不落存储）。
   *
   * ⚠️ 刻意只在内存里：① 每个 pick 都写存储会白烧 Free 计划的 DO 行写入配额；
   * ② DO 实例被回收后重置「只是少摊开一次」，不是正确性问题
   *（最坏情形退化成原来的加权随机）。
   */
  private recentlyPicked = new Map<string, number>()

  /** 读某账号最近被选中的时刻（从未选中过返回 0 ⇒ 视为「很久没用」）。 */
  private notePickedAt(uid: string): number {
    return this.recentlyPicked.get(uid) ?? 0
  }

  /** 记录该账号刚被选中。 */
  private notePicked(uid: string, now: number): void {
    this.recentlyPicked.set(uid, now)
  }

  /**
   * 轮询（`round-robin`）计数器：`pick()` 的策略键 → 下一次序号。
   *
   * ⚠️ 与 `recentlyPicked` 同款纪律：只在进程内记，不落存储。
   * FC 多实例下轮询是尽力而为（各实例各转各的圈），不是全局严格循环；
   * 单实例内严格按顺序循环。计数溢出无妨（取模时已处理负数与大数）。
   */
  private roundRobinCounters = new Map<string, number>()

  /** 取并递增某策略键的轮询序号（`round-robin` 策略用）。 */
  private nextRoundRobinIndex(key: string): number {
    const next = (this.roundRobinCounters.get(key) ?? 0) + 1
    this.roundRobinCounters.set(key, next)
    return next - 1
  }

  /**
   * 读路由配置总表（`routing:config`，见 `gateway/routing.ts`）。
   *
   * 未写过返回空总表（全部行为与现在一模一样）；形状损坏的段落由
   * `normalizeGatewayRoutingConfig` 丢掉，不抛错。
   */
  async getRoutingConfig(): Promise<GatewayRoutingConfig> {
    const raw = await kvGetValue<unknown>(this.store, ROUTING_CONFIG_KEY)
    return normalizeGatewayRoutingConfig(raw)
  }

  /** 写路由配置总表（整体覆盖，调用方负责传完整值；管理端入口由别的块接）。 */
  async setRoutingConfig(config: GatewayRoutingConfig): Promise<void> {
    await kvPut(this.store, ROUTING_CONFIG_KEY, normalizeGatewayRoutingConfig(config))
  }

  // ── rp.33 凭据池本地限额：进程内计数 ──

  /** 各 Key 的滚动窗口计数（进程内，不落盘；实例回收后重置，只少拦一次）。 */
  private keyUsage = new Map<string, KeyUsageCounters>()
  /** 半开熔断器的探测占位：`uid\nmodel` → 占位时刻（进程内）。 */
  private modelProbeInFlight = new Map<string, number>()

  /** 取某 Key 的计数（窗口滚动时清零过期格子）。 */
  private keyUsageFor(uid: string, now: number): KeyUsageCounters {
    const minStart = Math.floor(now / 60_000) * 60_000
    const hourStart = Math.floor(now / 3_600_000) * 3_600_000
    const dayStart = Math.floor(now / 86_400_000) * 86_400_000
    let cur = this.keyUsage.get(uid)
    if (cur === undefined) {
      cur = {
        minStart, hourStart, dayStart,
        reqMin: 0, reqHour: 0, reqDay: 0,
        tokMin: 0, tokHour: 0, tokDay: 0,
        imgMin: 0, imgHour: 0, imgDay: 0,
      }
      this.keyUsage.set(uid, cur)
      return cur
    }
    if (cur.minStart !== minStart) {
      cur.minStart = minStart
      cur.reqMin = 0
      cur.tokMin = 0
      cur.imgMin = 0
    }
    if (cur.hourStart !== hourStart) {
      cur.hourStart = hourStart
      cur.reqHour = 0
      cur.tokHour = 0
      cur.imgHour = 0
    }
    if (cur.dayStart !== dayStart) {
      cur.dayStart = dayStart
      cur.reqDay = 0
      cur.tokDay = 0
      cur.imgDay = 0
    }
    return cur
  }

  /** 累加某 Key 的用量（请求数 / token 数 / 图片数，三档窗口同时加）。 */
  private noteKeyUse(
    uid: string,
    now: number,
    delta: { requests?: number; tokens?: number; images?: number },
  ): void {
    const cur = this.keyUsageFor(uid, now)
    cur.reqMin += delta.requests ?? 0
    cur.reqHour += delta.requests ?? 0
    cur.reqDay += delta.requests ?? 0
    cur.tokMin += delta.tokens ?? 0
    cur.tokHour += delta.tokens ?? 0
    cur.tokDay += delta.tokens ?? 0
    cur.imgMin += delta.images ?? 0
    cur.imgHour += delta.images ?? 0
    cur.imgDay += delta.images ?? 0
  }

  /** 记一次生图（图片数计入该 Key 的本地限额）。 */
  noteKeyImages(uid: string, images: number, now: number = Date.now()): void {
    if (images <= 0) return
    this.noteKeyUse(uid, now, { images })
  }

  /** 该半开熔断器是不是已有探测在途（失联超 5 分钟的占位视为过期）。 */
  private isModelProbeInFlight(uid: string, model: string, now: number): boolean {
    const key = `${uid}\n${model}`
    const at = this.modelProbeInFlight.get(key)
    if (at === undefined) return false
    if (now - at > MODEL_PROBE_STALE_MS) {
      this.modelProbeInFlight.delete(key)
      return false
    }
    return true
  }

  /** 清掉某模型的探测占位（探测有结果：成功或再次过载）。 */
  private clearModelProbe(uid: string, model: string): void {
    this.modelProbeInFlight.delete(`${uid}\n${model}`)
  }

  /**
   * 选中记账：防惊群时间戳 + 凭据池请求计数 + 半开熔断器探测占位。
   *
   * ⚠️ 三个 `pick()` 返回点都要走这里（不要只改一处又漏一处）。
   */
  private markPicked(uid: string, state: AccountState, model: string, now: number): void {
    this.notePicked(uid, now)
    this.noteKeyUse(uid, now, { requests: 1 })
    if (isModelBreakerHalfOpen(state, model, now)) {
      this.modelProbeInFlight.set(`${uid}\n${model}`, now)
    }
  }

  /**
   * 读**供应商面板设置**（顺序 + 是否启用）。
   *
   * ## 语义（用户 2026-10-07 明确）
   *
   * - **关闭供应商 = 彻底关掉**：该家的模型从 `/v1/models` 消失、
   *   `/v1/chat/completions` 也拒绝路由到它（故这里是**服务端**状态，
   *   不是浏览器 localStorage —— 后者只在面板生效，API 仍可调用）。
   * - **排序只影响面板展示顺序**，**不**改变默认供应商
   *   （裸模型名仍回落到 `DEFAULT_PROVIDER`）—— 那会悄悄改掉既有请求的路由。
   *
   * ⚠️ 存在 `cn` 分片的 DO 里当**全局**设置用：它描述的是「面板怎么显示」，
   * 与 realm 无关；按 realm 各存一份会让两个分片显示不一致。
   */
  async getProviderSettings(): Promise<{ order: string[]; disabled: string[] }> {
    const raw = await kvGetValue<{ order?: unknown; disabled?: unknown }>(this.store, 'providerSettings')
    const order = Array.isArray(raw?.order) ? raw!.order.filter((x): x is string => typeof x === 'string') : []
    const disabled = Array.isArray(raw?.disabled)
      ? raw!.disabled.filter((x): x is string => typeof x === 'string')
      : []
    return { order, disabled }
  }

  /** 写供应商面板设置（整体覆盖，调用方负责传完整值）。 */
  async setProviderSettings(input: { order: string[]; disabled: string[] }): Promise<void> {
    await casKv(this.store, 'providerSettings', () => ({
      order: input.order.filter((x) => typeof x === 'string'),
      disabled: input.disabled.filter((x) => typeof x === 'string'),
    }))
  }

  /**
   * 读全局破甲预设的运行时开关（`pojia.ts`）。
   *
   * 返回 `undefined` = 没写过（回落到环境变量 `POJIA_ENABLED`，默认开）；
   * 返回布尔值 = 管理员经 `/admin/pojia` 显式写过，**优先于环境变量**，
   * 改完立刻生效，不用重新部署。
   */
  async getPojiaEnabled(): Promise<boolean | undefined> {
    const raw = await kvGetValue<unknown>(this.store, 'pojiaEnabled')
    return typeof raw === 'boolean' ? raw : undefined
  }

  /** 写全局破甲预设的运行时开关（`undefined` = 清除覆盖，回落到环境变量）。 */
  async setPojiaEnabled(enabled: boolean | undefined): Promise<void> {
    if (enabled === undefined) {
      await kvDelete(this.store, 'pojiaEnabled')
      return
    }
    await kvPut(this.store, 'pojiaEnabled', enabled)
  }

  /**
   * 读 QQ 机器人运行状态（面板状态行的数据源）。
   *
   * ⚠️ 只存运行状态（最近失败原因/时刻、最近成功回消息时刻），**不含
   * 任何秘密** —— AppSecret 在凭据表 `qq:config` 里（加密），不在这里。
   * 形状不对按空状态处理，不抛错。
   */
  async getQqStatus(): Promise<QqStatus> {
    const raw = await kvGetValue<QqStatus>(this.store, 'qqStatus')
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return emptyQqStatus()
    return {
      lastError: typeof raw.lastError === 'string' ? raw.lastError : '',
      lastErrorAt: typeof raw.lastErrorAt === 'number' && Number.isFinite(raw.lastErrorAt) ? raw.lastErrorAt : 0,
      lastReplyAt: typeof raw.lastReplyAt === 'number' && Number.isFinite(raw.lastReplyAt) ? raw.lastReplyAt : 0,
    }
  }

  /** 写 QQ 机器人运行状态（整体覆盖，调用方负责传完整值）。 */
  async setQqStatus(input: QqStatus): Promise<void> {
    await kvPut(this.store, 'qqStatus', {
      lastError: typeof input.lastError === 'string' ? input.lastError : '',
      lastErrorAt: typeof input.lastErrorAt === 'number' ? input.lastErrorAt : 0,
      lastReplyAt: typeof input.lastReplyAt === 'number' ? input.lastReplyAt : 0,
    })
  }

  /**
   * 读 BTC 盯盘状态（kv 表 `btc:watch`，整份一个 key）。
   *
   * 形状不对按空状态处理（默认配置全空 = 只显示价格、不提醒），不抛错。
   */
  async getBtcWatchState(): Promise<BtcWatchState> {
    const raw = await kvGetValue<unknown>(this.store, 'btc:watch')
    return normalizeBtcWatchState(raw)
  }

  /** 写 BTC 盯盘状态（整体覆盖，调用方负责传完整值）。 */
  async setBtcWatchState(state: BtcWatchState): Promise<void> {
    await kvPut(this.store, 'btc:watch', normalizeBtcWatchState(state))
  }

  /**
   * 读买卖信号状态（kv 表 `signals:watch`，整份一个 key）。
   *
   * 形状不对按空状态处理，不抛错。
   */
  async getSignalsState(): Promise<SignalsState> {
    const raw = await kvGetValue<unknown>(this.store, 'signals:watch')
    return normalizeSignalsState(raw)
  }

  /** 写买卖信号状态（整体覆盖，调用方负责传完整值）。 */
  async setSignalsState(state: SignalsState): Promise<void> {
    await kvPut(this.store, 'signals:watch', normalizeSignalsState(state))
  }

  /**
   * 读模拟盘组合（kv 表 `paper:portfolio`，整份一个 key）。
   *
   * 形状不对按全新组合（虚拟本金 10000 USDT，空仓）处理，不抛错。
   */
  async getPaperPortfolio(): Promise<PaperPortfolio> {
    const raw = await kvGetValue<unknown>(this.store, 'paper:portfolio')
    return normalizePaperPortfolio(raw)
  }

  /** 写模拟盘组合（整体覆盖，调用方负责传完整值）。 */
  async setPaperPortfolio(portfolio: PaperPortfolio): Promise<void> {
    await kvPut(this.store, 'paper:portfolio', normalizePaperPortfolio(portfolio))
  }

  /**
   * 读一个 QQ 会话的聊天记忆（DO 普通存储 `qq:memory:<openid>`）。
   *
   * 形状不对按空记忆处理，不抛错。记忆是聊天记录（非秘密），不走凭据表。
   */
  async getQqChatMemory(openid: string): Promise<QqChatMemory> {
    const raw = await kvGetValue<QqChatMemory>(this.store, `qq:memory:${openid}`)
    return parseQqChatMemory(raw)
  }

  /** 写一个 QQ 会话的聊天记忆（整体覆盖，调用方负责传完整值）。
   *
   * ⚠️ 必须把记忆的**全部字段**都写进去：只写 summary/recent/speech
   * 的话，jokes（群梗本）和事实/画像/纠正/心境/日记这些层每次
   * 一写就丢（2026-11-13 发现：f4a7abb 加了 jokes 字段但这里没跟上，
   * 线上梗一直存不住）。
   */
  async setQqChatMemory(openid: string, memory: QqChatMemory): Promise<void> {
    await kvPut(this.store, `qq:memory:${openid}`, {
      summary: typeof memory.summary === 'string' ? memory.summary : '',
      recent: Array.isArray(memory.recent) ? memory.recent : [],
      speech: typeof memory.speech === 'string' ? memory.speech : '',
      jokes: typeof memory.jokes === 'string' ? memory.jokes : '',
      facts: Array.isArray(memory.facts) ? memory.facts : [],
      profiles: memory.profiles !== undefined && typeof memory.profiles === 'object' ? memory.profiles : {},
      corrections: Array.isArray(memory.corrections) ? memory.corrections : [],
      pendingCorrection:
        memory.pendingCorrection !== undefined && typeof memory.pendingCorrection === 'object'
          ? memory.pendingCorrection
          : undefined,
      mood: memory.mood !== undefined && typeof memory.mood === 'object' ? memory.mood : undefined,
      diary: typeof memory.diary === 'string' ? memory.diary : '',
      jokeSeen: memory.jokeSeen !== undefined && typeof memory.jokeSeen === 'object' ? memory.jokeSeen : {},
      lastReplyAt: typeof memory.lastReplyAt === 'number' ? memory.lastReplyAt : 0,
    })
  }

  /**
   * 机器人所在的群列表（DO 普通存储 `qq:groups`，字符串数组）。
   * 群消息进来时登记；主动说话时按这个列表发。只记群，私信不记。
   */
  async getQqGroups(): Promise<string[]> {
    const raw = await kvGetValue<string[]>(this.store, `qq:groups`)
    return Array.isArray(raw) ? raw.filter((g): g is string => typeof g === 'string' && g !== '') : []
  }

  /** 登记一个群（已存在就不重复加）。 */
  async addQqGroup(groupOpenid: string): Promise<void> {
    if (groupOpenid === '') return
    await casKv<string[]>(this.store, 'qq:groups', (current) => {
      const groups = Array.isArray(current) ? current.filter((g): g is string => typeof g === 'string' && g !== '') : []
      if (groups.includes(groupOpenid)) return undefined
      return [...groups, groupOpenid]
    })
  }

  /**
   * 群的自定义名字（DO 普通存储 `qq:group-names`，openid → 名字）。
   * 群名拿不到（`/v2/groups/{id}/info` 只对白名单机器人开放），所以
   * 让用户自己起名：群里说“大肥鱼，这个群叫XX”就记下来，私信里
   * “去XX群说…”就能按名字找到群。
   */
  async getQqGroupNames(): Promise<Record<string, string>> {
    const raw = await kvGetValue<Record<string, string>>(this.store, `qq:group-names`)
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'string' && v.trim() !== '') out[k] = v.trim()
    }
    return out
  }

  /** 给一个群起名（空名字 = 删掉这个群的名字）。 */
  async setQqGroupName(groupOpenid: string, name: string): Promise<void> {
    if (groupOpenid === '') return
    const names = await this.getQqGroupNames()
    if (name.trim() === '') {
      delete names[groupOpenid]
    } else {
      names[groupOpenid] = name.trim()
    }
    await kvPut(this.store, `qq:group-names`, names)
  }

  /**
   * 私信遥控的待确认状态（DO 普通存储 `qq:pending-control:<userOpenid>`）。
   * 用户私信说“去群里说句话”但机器人在多个群时，先问“去哪个”，把
   * 这次的指令（想说的内容 + 群列表）存下来；用户回数字就按存的执行。
   */
  async getQqPendingControl(userOpenid: string): Promise<{ content: string; groups: string[] } | undefined> {
    if (userOpenid === '') return undefined
    const raw = await kvGetValue<{ content: string; groups: string[] }>(this.store, `qq:pending-control:${userOpenid}`)
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    if (typeof raw.content !== 'string' || !Array.isArray(raw.groups)) return undefined
    return { content: raw.content, groups: raw.groups.filter((g): g is string => typeof g === 'string' && g !== '') }
  }

  /** 写/清待确认状态（传 undefined = 清掉）。 */
  async setQqPendingControl(userOpenid: string, pending: { content: string; groups: string[] } | undefined): Promise<void> {
    if (userOpenid === '') return
    if (pending === undefined) {
      await kvDelete(this.store, `qq:pending-control:${userOpenid}`)
    } else {
      await kvPut(this.store, `qq:pending-control:${userOpenid}`, { content: pending.content, groups: pending.groups })
    }
  }

  /**
   * 某个群的主动说话状态（DO 普通存储 `qq:proactive:<openid>`）。
   * 形状不对按空状态处理，不抛错。
   */
  async getQqProactiveState(groupOpenid: string): Promise<QqProactiveState> {
    const raw = await kvGetValue<QqProactiveState>(this.store, `qq:proactive:${groupOpenid}`)
    if (raw === undefined || raw === null || typeof raw !== 'object') return emptyQqProactiveState()
    return {
      lastAt: typeof raw.lastAt === 'number' && Number.isFinite(raw.lastAt) ? raw.lastAt : 0,
      date: typeof raw.date === 'string' ? raw.date : '',
      count: typeof raw.count === 'number' && Number.isFinite(raw.count) ? raw.count : 0,
    }
  }

  /** 写某个群的主动说话状态。 */
  async setQqProactiveState(groupOpenid: string, state: QqProactiveState): Promise<void> {
    await kvPut(this.store, `qq:proactive:${groupOpenid}`, {
      lastAt: typeof state.lastAt === 'number' && Number.isFinite(state.lastAt) ? state.lastAt : 0,
      date: typeof state.date === 'string' ? state.date : '',
      count: typeof state.count === 'number' && Number.isFinite(state.count) ? state.count : 0,
    })
  }

  // ── 墨池工作台数据（/admin/mochi/*，单用户，kv 表 mochi: 前缀）──
  //
  // settings / writing 各一行；稿件每篇一行；会话每条一行（完整 session
  // 整条存，列表时从行里取摘要）。写操作 kvPut 直接覆盖，不用 casKv
  // 循环（单用户，无并发冲突顾虑）。列表扫 kv 全表再按前缀过滤
  // （kv 表只有几十行，见 fc/store.ts 的 scan 注释）。

  /** 扫 kv 全表、按 key 前缀过滤；解析失败 / 形状不对的行跳过。 */
  private async scanMochiKv(prefix: string): Promise<Array<Record<string, unknown>>> {
    const rows = await this.store.scan('kv', {})
    const out: Array<Record<string, unknown>> = []
    for (const row of rows) {
      const key = row.pk['key']
      if (typeof key !== 'string' || !key.startsWith(prefix)) continue
      const raw = row.attrs['value']
      if (typeof raw !== 'string') continue
      try {
        const value = JSON.parse(raw) as unknown
        if (isPlainObject(value)) out.push(value)
      } catch {
        continue
      }
    }
    return out
  }

  /** 读墨池设置（未存过返回 null）。 */
  async getMochiSettings(): Promise<Record<string, unknown> | null> {
    const raw = await kvGetValue<unknown>(this.store, MOCHI_SETTINGS_KEY)
    return isPlainObject(raw) ? raw : null
  }

  /** 写墨池设置（整体覆盖写）。 */
  async setMochiSettings(settings: Record<string, unknown>): Promise<void> {
    await kvPut(this.store, MOCHI_SETTINGS_KEY, settings)
  }

  /** 读当前写作草稿（未存过返回 null）。 */
  async getMochiWriting(): Promise<Record<string, unknown> | null> {
    const raw = await kvGetValue<unknown>(this.store, MOCHI_WRITING_KEY)
    return isPlainObject(raw) ? raw : null
  }

  /** 写当前写作草稿（整体覆盖写）。 */
  async setMochiWriting(writing: Record<string, unknown>): Promise<void> {
    await kvPut(this.store, MOCHI_WRITING_KEY, writing)
  }

  /** 列出全部稿件（按 updatedAt 从新到旧排好；缺 id 的脏行跳过）。 */
  async listMochiManuscripts(): Promise<Array<Record<string, unknown>>> {
    const rows = await this.scanMochiKv(MOCHI_MANUSCRIPT_PREFIX)
    return sortMochiByUpdatedAtDesc(rows.filter((r) => mochiId(r['id']) !== undefined))
  }

  /** 按 id 覆盖写一篇稿件（id 非法时抛错，调用方应先回 400）。 */
  async putMochiManuscript(manuscript: Record<string, unknown>): Promise<void> {
    const id = mochiId(manuscript['id'])
    if (id === undefined) throw new Error('manuscript.id 必填（非空字符串）')
    await kvPut(this.store, `${MOCHI_MANUSCRIPT_PREFIX}${id}`, manuscript)
  }

  /** 删一篇稿件（不存在也算成功；id 非法时直接返回）。 */
  async deleteMochiManuscript(id: string): Promise<void> {
    if (mochiId(id) === undefined) return
    await kvDelete(this.store, `${MOCHI_MANUSCRIPT_PREFIX}${id}`)
  }

  /** 列出全部会话摘要（按 updatedAt 从新到旧排好，不含 messages）。 */
  async listMochiChatSessions(): Promise<Array<Record<string, unknown>>> {
    const rows = await this.scanMochiKv(MOCHI_CHAT_SESSION_PREFIX)
    const valid = rows.filter((r) => mochiId(r['id']) !== undefined)
    return sortMochiByUpdatedAtDesc(valid).map((s) => toMochiChatSessionSummary(s))
  }

  /** 读一条会话（未存过 / 形状不对返回 null）。 */
  async getMochiChatSession(id: string): Promise<Record<string, unknown> | null> {
    if (mochiId(id) === undefined) return null
    const raw = await kvGetValue<unknown>(this.store, `${MOCHI_CHAT_SESSION_PREFIX}${id}`)
    return isPlainObject(raw) ? raw : null
  }

  /** 按 id 覆盖写一条会话（含摘要字段；id 非法时抛错，调用方应先回 400）。 */
  async putMochiChatSession(session: Record<string, unknown>): Promise<void> {
    const id = mochiId(session['id'])
    if (id === undefined) throw new Error('session.id 必填（非空字符串）')
    await kvPut(this.store, `${MOCHI_CHAT_SESSION_PREFIX}${id}`, session)
  }

  /** 删一条会话（不存在也算成功；id 非法时直接返回）。 */
  async deleteMochiChatSession(id: string): Promise<void> {
    if (mochiId(id) === undefined) return
    await kvDelete(this.store, `${MOCHI_CHAT_SESSION_PREFIX}${id}`)
  }

  /**
   * QQ 事件去重：记下 `msgId`，返回 true 表示“10 分钟内已见过、是重复投递”。
   *
   * FC 版新增（plan §3.3）：QQ 平台超时重试会重复投递同一事件，
   * webhook 回 200 后后台处理时没有去重会让机器人回两遍。
   * 首写用 `expectNotExist`，过期行（>10 分钟）按未见过处理并覆盖写回。
   *
   * ⚠️ 去重行不自动清理：QQ 消息量小（每天数十条），行数增长可忽略；
   * 若将来量大，再加定时清理（扫 `qq:event:` 前缀、删过期行）。
   */
  async markQqEventSeen(msgId: string, now: number): Promise<boolean> {
    if (msgId === '') return false
    const key = `qq:event:${msgId}`
    const current = await kvGet(this.store, key)
    const at = (current?.value !== null && typeof current?.value === 'object' && !Array.isArray(current.value))
      ? (current.value as Record<string, unknown>)['at']
      : undefined
    if (typeof at === 'number' && now - at < 10 * 60 * 1000) return true
    try {
      if (current === undefined) {
        await kvPut(this.store, key, { at: now }, undefined, true)
      } else {
        await kvPut(this.store, key, { at: now }, current.version)
      }
      return false
    } catch (error) {
      // 并发首写冲突 = 另一实例刚记下同一事件 → 按重复处理。
      if (error instanceof CasConflictError) return true
      throw error
    }
  }

  /** 账号池计数摘要（供 `/healthz` 与面板）。 */
  async counts(realm: string, now: number): Promise<{
    total: number
    healthy: number
    disabled: number
    cooling: number
    modelExempt: number
  }> {
    const rows = await listAccounts(this.store, realm)
    let healthyCount = 0
    let disabled = 0
    let cooling = 0
    let exempt = 0

    for (const row of rows) {
      const state = normalizeAccountState(JSON.parse(row.state))
      // ⚠️ 解析失败（数据损坏）时跳过该条，而不是让整个列表 500
      if (state === undefined) continue
      // 供应商不匹配的直接跳过（不同家的凭据/协议完全不同）
      pruneExpired(state, now, MODEL_COST_TTL_MS)
      if (state.disabled) {
        disabled += 1
        continue
      }
      // ⚠️ 判定顺序有语义：**先判模型级限流**，再判整体健康。
      //
      // 根因（线上实测踩到）：`healthy()` 只看账号级的四个维度
      // （until / breakerUntil / degradeUntil / disabled），**不看** modelCooldowns。
      // 而 `modelExempt()` 要求「账号级健康 且 存在未过期的模型冷却」。
      // 于是「账号健康但有模型在冷却」时**两个都返回 true** ——
      // 若先判 healthy，模型限流就永远统计不到（面板恒为 0）。
      //
      // 语义上正确：该账号对**部分模型**不可用，不该算「完全健康」。
      if (modelExempt(state, now)) {
        exempt += 1
      } else if (healthy(state, now)) {
        healthyCount += 1
      } else {
        cooling += 1
      }
    }

    return { total: rows.length, healthy: healthyCount, disabled, cooling, modelExempt: exempt }
  }

  /** 读会话粘性绑定。 */
  async getSession(key: string, now: number): Promise<string | undefined> {
    return await readSession(this.store, key, now)
  }

  /** 写会话粘性绑定（滚动续期）。 */
  async bindSession(key: string, uid: string, now: number, ttlMs = DEFAULT_SESSION_TTL_MS): Promise<void> {
    await writeSession(this.store, key, uid, now + ttlMs)
  }

  /** 解绑会话（绑定的账号失败时调用）。 */
  async unbindSession(key: string): Promise<void> {
    await deleteSession(this.store, key)
  }

  /** 清理过期会话。 */
  async pruneSessions(now: number): Promise<number> {
    return await pruneSessions(this.store, now)
  }

  /**
   * 记录一次失败，按**错误类别**落到正确的维度。
   *
   * ⚠️ 这里刻意做成**一个显式入参的入口**，而不是「一个通用的 punish()」：
   * 错误分类（AGENTS.md §6.7）决定罚哪个维度，混在一起必然误伤。
   *
   * FC 版：整个 switch 在 `mutateAccount` 的 CAS 循环里跑 ——
   * 「已在冷却中时不推进不延长」这类判定每次重试都用重读到的最新行再判一次，
   * 不能拿旧读数写回（那正是 DO 串行原来免费给的东西，plan §2.4）。
   */
  async applyFailure(input: {
    uid: string
    kind: 'soft' | 'hard' | 'breaker' | 'degrade' | 'session_dead' | 'model'
    now: number
    /** `kind === 'model'` 时的目标模型。 */
    model?: string
    /** 上游给出的重置时刻（epoch ms），优先于本地退避计算。 */
    resetAt?: number
    reason?: string
  }): Promise<{ disabled: boolean }> {
    const { now } = input
    const out = await this.mutateAccount(input.uid, now, (state) => {
      switch (input.kind) {
        case 'hard': {
          // 余额耗尽：冷却到次日 04:00（UTC+8）。签到后余额恢复会自动解冻。
          state.until = nextDay4AmUtc8(now)
          state.coolKind = 'hard'
          state.reason = input.reason ?? 'credit exhausted'
          break
        }
        case 'soft': {
          state.coolKind = 'soft'
          state.reason = input.reason ?? 'rate limited'
          // 有上游重置墙钟就对齐它，否则按连续次数指数退避 + 全抖动。
          // ⚠️ 2026-11-12 之前基数 10 分钟、封顶 2h：一次限流就让账号 10 分钟不可用，
          // 两号齐限流 = 停服 10 分钟 —— 这正是熔断放大事故的另一半。
          // 限流是 transient 状态：基数 60s（LiteLLM 同类冷却 5–60s）、封顶 10 分钟，
          // 再加全抖动（AWS full jitter）防止两个号同时恢复、同时撞墙。
          if (input.resetAt !== undefined && input.resetAt > now) {
            state.until = input.resetAt
          } else if (!isActive(state.until, now)) {
            state.softStreak += 1
            state.until = now + computeSoftBackoffMs(state.softStreak, Math.random)
          }
          // ⚠️ 「已在冷却中」时**不推进不延长**（Go 侧 `cooldown.go:321`）——
          // 那会让一个持续失败的号被无限推远。
          break
        }
        case 'breaker': {
          state.fails += 1
          if (state.fails >= 3) {
            state.breakerUntil = now + Math.min(30 * 60 * 1000 * 2 ** state.retryCount, 6 * 60 * 60 * 1000)
            state.retryCount += 1
            state.fails = 0
          }
          break
        }
        case 'degrade': {
          state.consecutiveFails += 1
          if (state.consecutiveFails >= 5) {
            state.degradeUntil = now + 10 * 60 * 1000
            state.consecutiveFails = 0
          }
          break
        }
        case 'session_dead': {
          // ⚠️ 连续 3 次才禁用：单次 12153 多为网络抖动，一次就杀号会误杀健康账号
          // （Go 侧 `state.go:27-40` 记录过 P0 事故：13 个 disabled 号 refresh 全部成功）。
          state.sessionDeadFails += 1
          if (state.sessionDeadFails >= 3) {
            state.sessionDeadFails = 0
            state.disabled = true
            state.reason = 'session dead (12153 ×3)'
          }
          break
        }
        case 'model': {
          const model = input.model ?? ''
          if (model === '') break
          const prev = state.modelCooldowns[model]
          const hits = (prev?.hits ?? 0) + 1
          // 6004：对齐上游重置墙钟。11102：6h 起指数退避，封顶 24h。
          const until =
            input.resetAt !== undefined && input.resetAt > now
              ? input.resetAt
              : now + Math.min(6 * 60 * 60 * 1000 * 2 ** Math.min(hits - 1, 2), 24 * 60 * 60 * 1000)
          state.modelCooldowns[model] = {
            until,
            resetAt: input.resetAt ?? 0,
            reason: input.reason ?? 'model cooldown',
            hits,
            auditOnly: false,
          }
          break
        }
      }

      state.errTotal += 1
      state.lastErr = now
      return state.disabled
    })
    return { disabled: out?.result ?? false }
  }

  /**
   * 记录一次成功：清熔断与降权，**不碰 `modelCooldowns`**。
   *
   * ⚠️ 不清模型级冷却是**刻意的**：一次成功不能证明某个模型已解除限流
   * （Go 侧 `state.go:141-144`）。
   *
   * ⚠️ 同时清掉「已过期」的账号级冷却残留（`coolKind` / `until` / `reason`）：
   * 否则账号明明已恢复成功，面板仍显示旧限流（2026-11-13 实测：
   * 我易可往 lastSuccess 03:23，但 coolKind 仍是 `'soft'`、reason 仍是
   * 710022004——看着像还在被限流，误导排查；`setAccountDisabled` 的注释
   * 早就写过这个教训，但 `noteSuccess` 漏了）。
   * 只清「已过期」的：`until` 仍在未来时不动（硬冷却如余额耗尽到次日
   * 04:00，一次成功不代表余额已恢复）。
   */
  async noteSuccess(
    uid: string,
    now: number,
    usage?: { input: number; output: number },
    /**
     * 本次成功的模型（rp.50：传了才清该模型的 529 熔断器 —— 探测成功）。
     * 不知道模型的调用方（如生图路径）不传，熔断器不动。
     */
    model?: string,
  ): Promise<void> {
    await this.mutateAccount(uid, now, (state) => {
      state.successCount += 1
      state.lastSuccess = now
      state.fails = 0
      state.retryCount = 0
      state.breakerUntil = 0
      state.softStreak = 0
      state.sessionDeadFails = 0
      state.consecutiveFails = 0
      state.degradeUntil = 0
      // D 批：成功一次清自动禁用计数。但**不**清 `autoDisabled` ——
      // 自动禁用是终态（需手动恢复），一次成功不能证明账号已修好
      // （与 `modelCooldowns` 不清的纪律同款）。
      state.autoBanFails = 0

      // ⚠️ 冷却已过期时把残留的 coolKind/until/reason 一并清掉（见方法注释）。
      if (state.until > 0 && now >= state.until) {
        state.until = 0
        state.coolKind = ''
        state.reason = ''
      }

      // rp.50: 该模型一次成功即关闭它的 529 熔断器（半开探测成功）。
      if (model !== undefined && model !== '' && state.modelBreakers[model] !== undefined) {
        delete state.modelBreakers[model]
      }

      if (usage !== undefined) {
        state.tokenUsage.input += usage.input
        state.tokenUsage.output += usage.output
      }
    })
    if (model !== undefined && model !== '') this.clearModelProbe(uid, model)
  }

  /**
   * 记一次 529 过载（rp.50 熔断器）。
   *
   * - 2 分钟窗口内满 3 次 ⇒ 打开熔断：时长首次 30 秒，之后每次翻倍、封顶 10 分钟；
   * - 打开后该模型退出自动选择（`pick()` 选不到它），直到半开探测成功
   *   （`noteSuccess` 带模型时清）或探测又过载（立刻重新打开，时长翻倍）；
   * - 窗口外（距 `windowStart` 超 2 分钟）的计数重新起算。
   */
  async noteModelOverload(uid: string, model: string, now: number): Promise<void> {
    if (model === '') return
    this.clearModelProbe(uid, model)
    await this.mutateAccount(uid, now, (state) => {
      const prev = state.modelBreakers[model]
      // 半开探测又过载：立刻重新打开，时长在上次基础上翻倍（封顶 10 分钟）。
      if (prev !== undefined && prev.openedUntil > 0 && now >= prev.openedUntil) {
        const nextBackoff = Math.min(
          (prev.backoffMs > 0 ? prev.backoffMs : MODEL_BREAKER_PROBE_MS) * 2,
          MODEL_BREAKER_MAX_MS,
        )
        state.modelBreakers[model] = {
          failures: 0,
          windowStart: now,
          openedUntil: now + nextBackoff,
          backoffMs: nextBackoff,
        }
        return
      }
      const windowExpired =
        prev === undefined || now - prev.windowStart > MODEL_BREAKER_WINDOW_MS
      const failures = windowExpired ? 1 : prev.failures + 1
      const windowStart = windowExpired ? now : prev.windowStart
      const backoffMs = prev?.backoffMs ?? 0
      if (failures >= MODEL_BREAKER_THRESHOLD) {
        const nextBackoff =
          backoffMs === 0 ? MODEL_BREAKER_PROBE_MS : Math.min(backoffMs * 2, MODEL_BREAKER_MAX_MS)
        state.modelBreakers[model] = {
          failures: 0,
          windowStart: now,
          openedUntil: now + nextBackoff,
          backoffMs: nextBackoff,
        }
      } else {
        state.modelBreakers[model] = {
          failures,
          windowStart,
          openedUntil: prev?.openedUntil ?? 0,
          backoffMs,
        }
      }
    })
  }

  /** 解冻账号（面板「解冻」/ 签到后余额恢复）。清全部惩罚态，但不动 `disabled`。 */
  async revive(uid: string, now: number, credits?: number): Promise<boolean> {
    const out = await this.mutateAccount(uid, now, (state) => {
      state.until = 0
      state.coolKind = ''
      state.reason = ''
      state.softStreak = 0
      state.breakerUntil = 0
      state.retryCount = 0
      state.fails = 0
      state.degradeUntil = 0
      state.consecutiveFails = 0
      state.sessionDeadFails = 0
      state.modelCooldowns = {}
      // D 批：手动恢复也清自动禁用（计数 + 标志），与冷却/熔断同款。
      // 自动禁用的账号顺带重新启用（`disabled` 是自动禁用的结果，
      // 不是人工决定）；手动禁用的账号不动 `disabled`
      // （仍由 `/admin/accounts/toggle` 的「启用」管）。
      state.autoBanFails = 0
      if (state.autoDisabled) state.disabled = false
      state.autoDisabled = false
      if (credits !== undefined) state.credits = credits
      return true
    })
    return out !== undefined
  }

  /**
   * 记录「**今天已签到**」（首次成功与幂等命中都要调）。
   *
   * ## ⚠️ 为什么必须有这个方法
   *
   * `AccountState.lastCheckinDay` 早就存在（`state.ts:133`），面板也在读它
   *（`src/panel/assets/app.js.txt:307` 的「签到 YYYY-MM-DD」）——
   * 但**从来没有代码写过它**，于是那个标签永远不显示。
   *
   * 这与 Go 侧的能力不对等：Go 在签到成功与幂等两条分支后都调
   * `Pool.NoteCheckinDone`（`internal/panel/panel.go:494,499`、
   * `internal/scheduler/scheduler.go:445,453`）。本项目漏了这一步。
   *
   * 「幂等命中也算今天已签」的理由同 Go 侧（`panel.go:491-493`）：
   * 上游对重复签到回的是业务码而不是错误，用户看到的状态就该是「已签」。
   *
   * ⚠️ 日期用**固定 UTC+8**（复用 `upstream/travel.ts:45` 的 `cstDay`，
   * 与签到活动的日界口径一致），不取本机时区 —— Workerd 恒为 UTC。
   */
  async noteCheckinDone(uid: string, now: number): Promise<void> {
    await this.mutateAccount(uid, now, (state) => {
      state.lastCheckinDay = cstDay(now)
    })
  }

  /**
   * **人工**启用/停用某个账号（面板的「停用 / 启用」按钮）。
   *
   * ## ⚠️ 与 `disable()` / `applyFailure` 的区别（不要混用）
   *
   * | 入口 | 语义 | 谁能解除 |
   * |---|---|---|
   * | {@link setAccountDisabled} | **用户显式**停用 | 只有用户再点「启用」 |
   * | {@link disable} | 上游强信号（如 11140）判死 | 重新登录 / 人工清状态 |
   * | `applyFailure` | 失败累积到阈值后的自动熔断 | 时间到期自动恢复 |
   *
   * ⚠️ 故这里**同时清掉自动熔断/冷却**：
   * 用户说「启用」，意思是「我要用这个号」—— 若留着旧的 `until` /
   * `breakerUntil`，号虽然 `disabled=false` 但**仍然选不到**，
   * 面板上看起来「启用了却没用」。那是本项目反复踩到的
   * 「状态看着对、行为不对」型缺陷。
   *
   * ⚠️ 也清 `reason`：那是上一次失败的原因，留着会让面板显示
   * 「正常」却带着一条旧错误，误导排查。
   */
  async setAccountDisabled(uid: string, disabled: boolean, now: number): Promise<boolean> {
    const out = await this.mutateAccount(uid, now, (state) => {
      state.disabled = disabled
      if (disabled) {
        state.reason = '已被手动停用'
        // D 批：手动停用即覆盖自动禁用标志（此后它是「手动禁用」，
        // 不再参与「自动禁用」的恢复判定）。
        state.autoDisabled = false
        state.autoBanFails = 0
      } else {
        // ⚠️ 启用时**必须一并清掉自动惩罚状态**，否则「启用了仍选不到」。
        state.reason = ''
        state.until = 0
        state.breakerUntil = 0
        state.degradeUntil = 0
        state.coolKind = ''
        state.fails = 0
        state.retryCount = 0
        state.softStreak = 0
        state.consecutiveFails = 0
        state.sessionDeadFails = 0
        // D 批：手动启用也清自动禁用（计数 + 标志）。
        state.autoBanFails = 0
        state.autoDisabled = false
      }
      return true
    })
    return out !== undefined
  }

  /** 显式禁用（人工或 11140 这类强信号）。 */
  async disable(uid: string, reason: string, now: number): Promise<void> {
    await this.mutateAccount(uid, now, (state) => {
      state.disabled = true
      state.reason = reason
    })
  }

  /**
   * D 批：记一次上游失败，计入自动禁用（抄 new-api 的三层开关思想，
   * 但只做最小闭环：全局开关 + 阈值在 `OpsConfig` 里，渠道级开关不做）。
   *
   * - 只计 401/403/429/5xx 的**上游**错误（`isAutoBanError`）：
   *   本地错误（`local: true`，如网络抖动、请求体非法）不计数；
   * - 连续失败达到阈值（默认 5）时停用账号（`disabled = true` +
   *   `autoDisabled = true` + 原因），并写一条日志（`log:ring`）；
   * - 账号已停用时不再计数（避免计数无限涨）。
   *
   * @returns `counted` 是否计入；`disabled` 本次是否刚被停用。
   */
  async noteUpstreamFailure(input: {
    uid: string
    status: number
    /** 本地错误（没打到上游）时为 true —— 不计数。 */
    local: boolean
    now: number
    /** 阈值（不传用默认 5；调用方一般从 `OpsConfig` 里取）。 */
    threshold?: number
  }): Promise<{ counted: boolean; disabled: boolean }> {
    if (!isAutoBanError(input.status, input.local)) return { counted: false, disabled: false }
    const threshold = input.threshold ?? DEFAULT_AUTO_BAN_THRESHOLD
    const out = await this.mutateAccount(input.uid, input.now, (state) => {
      if (state.disabled) return false
      state.autoBanFails += 1
      if (shouldAutoBan(state.autoBanFails, threshold)) {
        const fails = state.autoBanFails
        state.disabled = true
        state.autoDisabled = true
        state.reason = `自动禁用：连续 ${fails} 次上游失败（http=${input.status}）`
        state.autoBanFails = 0
        return true
      }
      return false
    })
    if (out === undefined) return { counted: false, disabled: false }
    const disabled = out.result
    if (disabled) {
      await this.appendLog({
        at: input.now,
        kind: 'auto_ban',
        uid: input.uid,
        status: input.status,
        threshold,
        message: `账号 ${input.uid} 连续 ${threshold} 次上游失败（http=${input.status}），已自动停用；管理员可在面板启用或调 /admin/accounts/revive 恢复`,
      }).catch(() => {})
    }
    return { counted: true, disabled }
  }

  /**
   * D 批：改账号的运营属性（分组 / 权重），供 `/admin/accounts/attrs` 用。
   *
   * 只改传了的字段；`weight` 会被夹到 `>= 0` 的整数。
   */
  async setAccountAttrs(
    uid: string,
    patch: { group?: string; weight?: number; priority?: number; keyLimits?: KeyLimits },
    now: number,
  ): Promise<boolean> {
    const out = await this.mutateAccount(uid, now, (state) => {
      if (patch.group !== undefined) state.group = patch.group
      if (patch.weight !== undefined) {
        state.weight = Number.isFinite(patch.weight) ? Math.max(0, Math.floor(patch.weight)) : 0
      }
      // rp.33: 优先级（数字越小越优先，0 = 未配置）。
      if (patch.priority !== undefined) {
        state.priority = Number.isFinite(patch.priority) ? Math.max(0, Math.floor(patch.priority)) : 0
      }
      // rp.33: 本地限额（只认 >= 0 的整数，其余回落 0 = 不限）。
      if (patch.keyLimits !== undefined) state.keyLimits = normalizeKeyLimits(patch.keyLimits)
      return true
    })
    return out !== undefined
  }

  // ─────────────────────── D 批：运营配置 ───────────────────────

  /** 读运营配置（不存在时返回默认配置，不抛错）。 */
  async getOpsConfig(): Promise<OpsConfig> {
    const raw = await kvGetValue<unknown>(this.store, OPS_CONFIG_KEY)
    return normalizeOpsConfig(raw)
  }

  /** 改运营配置（整体合并后写回，返回改后的完整配置）。 */
  async setOpsConfig(patch: Partial<OpsConfig>): Promise<OpsConfig> {
    const next = await casKv<OpsConfig>(this.store, OPS_CONFIG_KEY, (current) => {
      const base = normalizeOpsConfig(current)
      return normalizeOpsConfig({ ...base, ...patch })
    })
    return next ?? defaultOpsConfig()
  }

  // ─────────────────────── D 批：兑换码 ───────────────────────

  /**
   * 生成一张兑换码。
   *
   * ⚠️ 明文只在本次返回值里出现一次（调用方即管理接口必须只在创建响应里
   * 返回它，列表接口要剥掉 —— 与子密钥 `sk-` 明文同款纪律）。
   */
  async createRedemption(input: {
    name: string
    quota: number
    usesTotal?: number
    expiresAt?: number
  }): Promise<RedemptionCode> {
    const usesTotal = Math.max(1, Math.floor(input.usesTotal ?? 1))
    const record: RedemptionCode = {
      id: newRedemptionId(),
      code: generateRedemptionCode(),
      name: input.name,
      quota: Math.max(0, Math.floor(input.quota)),
      usesTotal,
      usesLeft: usesTotal,
      status: 'active',
      createdAt: Date.now(),
      expiresAt: input.expiresAt ?? 0,
      redeemedBy: [],
    }
    await casKv<RedemptionCode[]>(this.store, REDEMPTIONS_KEY, (current) => {
      const list = (Array.isArray(current) ? current : [])
        .map((item) => normalizeRedemption(item))
        .filter((r): r is RedemptionCode => r !== undefined)
      if (list.some((r) => r.code === record.code)) {
        throw new Error('兑换码冲突：请重试（极小概率事件）')
      }
      list.push(record)
      return list
    })
    return record
  }

  /** 列出全部兑换码（**含 code 明文** —— 调用方要在列表响应里剥掉它）。 */
  async listRedemptions(): Promise<RedemptionCode[]> {
    const raw = await kvGetValue<unknown>(this.store, REDEMPTIONS_KEY)
    if (!Array.isArray(raw)) return []
    return raw
      .map((item) => normalizeRedemption(item))
      .filter((r): r is RedemptionCode => r !== undefined)
  }

  /**
   * 核销一张兑换码，额度入账到指定子密钥。
   *
   * 两步都是 CAS：
   * ① 整表 CAS 翻转兑换码状态（`redeemInList` 的纯函数 + `casKv`），
   *    并发抢兑时只有一个能翻转成功 —— 其余的在 CAS 处失败重试，
   *    重试时读到的已是「已兑完」，不会重复入账；
   * ② 整表 CAS 给目标子密钥的 `maxTokens` 上限加面值。
   *
   * ⚠️ 目标密钥 `maxTokens = 0`（不限）时**不加**（本来就不限），
   * 仍返回 `credited: false` 但兑换本身算成功；目标密钥不存在时
   * 同样只记兑换、不入账（调用方应据此提示管理员核对）。
   */
  async redeemCode(
    code: string,
    keyId: string,
    now: number,
  ): Promise<RedeemOutcome & { credited: boolean }> {
    let outcome: RedeemOutcome | undefined
    await casKv<RedemptionCode[]>(this.store, REDEMPTIONS_KEY, (current) => {
      const list = (Array.isArray(current) ? current : [])
        .map((item) => normalizeRedemption(item))
        .filter((r): r is RedemptionCode => r !== undefined)
      const result = redeemInList(list, code, keyId, now)
      outcome = result.outcome
      // 校验没过就不写（返回 undefined = 不用写）。
      if (!result.outcome.ok) return undefined
      return result.records
    })
    if (outcome === undefined || !outcome.ok) {
      const failed = outcome ?? { ok: false as const, reason: 'not_found' as const, message: '兑换码不存在' }
      return { ...failed, credited: false }
    }
    const credited = await this.creditKeyTokens(keyId, outcome.quota)
    return { ...outcome, credited }
  }

  /** 启用/禁用一张兑换码（管理接口用）。 */
  async setRedemptionDisabled(id: string, disabled: boolean): Promise<RedemptionCode | undefined> {
    let updated: RedemptionCode | undefined
    await casKv<RedemptionCode[]>(this.store, REDEMPTIONS_KEY, (current) => {
      const list = (Array.isArray(current) ? current : [])
        .map((item) => normalizeRedemption(item))
        .filter((r): r is RedemptionCode => r !== undefined)
      const idx = list.findIndex((r) => r.id === id)
      if (idx < 0) return undefined
      const cur = list[idx]!
      const next: RedemptionCode = {
        ...cur,
        status: disabled ? 'disabled' : cur.usesLeft > 0 ? 'active' : 'used',
      }
      list[idx] = next
      updated = next
      return list
    })
    return updated
  }

  /**
   * 给一把子密钥的 `maxTokens` 上限加额度（兑换码入账用）。
   *
   * ⚠️ 必须在 `casKv` 里读改写（不能先 `listApiKeys` 再 `updateApiKey`）：
   * 两次并发入账若都按旧上限加，会丢一次额度。
   *
   * @returns 是否真的加上了（密钥不存在或 `maxTokens = 0` 不限时为 false）。
   */
  async creditKeyTokens(keyId: string, quota: number): Promise<boolean> {
    if (quota <= 0) return false
    let credited = false
    await casKv<ApiKeyRecord[]>(this.store, API_KEYS_KEY, (current) => {
      const records = (Array.isArray(current) ? current : [])
        .map((item) => normalizeApiKeyRecord(item))
        .filter((r): r is ApiKeyRecord => r !== undefined)
      const idx = records.findIndex((r) => r.id === keyId)
      if (idx < 0) return undefined
      const cur = records[idx]!
      // 不限额度的密钥无需入账（本来就不限）
      if (cur.limits.maxTokens <= 0) return undefined
      records[idx] = {
        ...cur,
        limits: { ...cur.limits, maxTokens: cur.limits.maxTokens + quota },
      }
      credited = true
      return records
    })
    return credited
  }

  // ─────────────────────── D 批：简单限速 ───────────────────────

  /**
   * 每 KEY 每分钟请求上限检查（固定窗口，CAS 计数）。
   *
   * ⚠️ 调用方只在 `rateLimitPerMin > 0` 时调（`0` = 不限，不应为不限的
   * KEY 每请求写一行 KV）。被拒的请求**也计数**（否则攻击者可以
   * 一直试到窗口翻过去）。
   */
  async checkKeyRateLimit(
    keyId: string,
    limitPerMin: number,
    now: number,
  ): Promise<{ allowed: boolean; remaining: number }> {
    let result: { allowed: boolean; remaining: number } = { allowed: true, remaining: -1 }
    await casKv<RateLimitBucket>(this.store, `${RATE_LIMIT_KEY_PREFIX}${keyId}`, (current) => {
      const r = checkMinuteBucket(current, limitPerMin, now)
      result = { allowed: r.allowed, remaining: r.remaining }
      return r.bucket
    })
    return result
  }

  /** 创建账号（供导入 / 登录流程调用）。已存在则覆盖凭证以外的状态。 */
  async createAccount(
    input: { uid: string; nickname: string; realm: string; provider?: string },
    now: number,
  ): Promise<AccountState> {
    const existing = await readAccount(this.store, input.uid)
    if (existing !== undefined) {
      const parsed = normalizeAccountState(JSON.parse(existing.state))
      if (parsed !== undefined) return parsed
    }
    const state = createAccountState(input)
    await writeAccount(this.store, state.uid, state.realm, JSON.stringify(state), now)
    return state
  }

  // ─────────────────────── 凭据（加密存储） ───────────────────────

  /**
   * 写入凭据（**自动加密**）。
   *
   * ⚠️ 未配置 `CREDENTIAL_KEY` 时**抛错**，不静默明文落盘（AGENTS.md §7.1）。
   * 静默降级是最糟的选择 —— 用户会以为已经加密了。
   */
  async putCredential(uid: string, credential: unknown, now: number): Promise<void> {
    const key = requireCredentialKey(this.credentialKey)
    const ciphertext = await encryptCredential(key, credential)
    await writeCredential(this.store, uid, ciphertext, now)
  }

  /**
   * 读取并解密凭据。不存在返回 undefined；解密失败抛错（GCM 认证保证不返回垃圾）。
   *
   * ⚠️ 返回 `unknown` 而不是泛型：**DO RPC 的类型映射不支持把泛型参数透传**
   * （写成 `getCredential<T>()` 会在调用点报 `Expected 0 type arguments`）。
   * 由调用方在边界处断言一次具体类型。
   */
  async getCredential(uid: string): Promise<unknown | undefined> {
    const ciphertext = await readCredential(this.store, uid)
    if (ciphertext === undefined) return undefined
    const key = requireCredentialKey(this.credentialKey)
    return await decryptCredential(key, ciphertext)
  }

  /**
   * 批量取「各账号凭据的过期时刻」（一次 RPC，不是 N 次）。
   *
   * ## 为什么需要它
   *
   * 用户报「动不动就掉登录」时，面板要能回答「是凭据过期了，还是账号被限流」——
   * 这两者的处置**完全不同**（前者等自动续期，后者要重新登录）。
   * 而 `expiresAt` 是加密存在凭据里的，逐账号 `getCredential` 会产生 N 次
   * DO RPC（账号多时开销明显）。
   *
   * ⚠️ **解密失败/DTO 异常一律记 `null`**，绝不让一个坏凭据把整个列表打成 500
   *（与 `listAccounts` 里「解析失败就跳过该条」同一取舍）。
   *
   * @returns `uid → 过期时刻(ms)`；未知/读不到为 `null`。
   */
  async listCredentialExpiry(now: number): Promise<Record<string, number | null>> {
    void now
    const out: Record<string, number | null> = {}
    // ⚠️ `requireCredentialKey` 返回的是**字符串密钥**（内部再派生），
    // 而 `decryptCredential(secret: string, stored: string)` 收的也是字符串 ——
    // 我第一版误标成 `CryptoKey` 并传给 `decryptCredential`，两处类型都不对。
    let key: string
    try {
      key = requireCredentialKey(this.credentialKey)
    } catch {
      // 未配密钥 ⇒ 全部无从判断（不是错误，是「读不到」）。
      return out
    }
    // ⚠️ `listCredentialUids()` 是 **async**（DO 方法），必须 await。
    for (const uid of await this.listCredentialUids()) {
      const ciphertext = await readCredential(this.store, uid)
      if (ciphertext === undefined) {
        out[uid] = null
        continue
      }
      try {
        const credential = (await decryptCredential(key, ciphertext)) as { expiresAt?: unknown }
        const e = credential?.expiresAt
        out[uid] = typeof e === 'number' && Number.isFinite(e) && e > 0 ? e : null
      } catch {
        // 解密失败（密钥换了 / 数据损坏）⇒ 如实记 null，不让整表失败。
        out[uid] = null
      }
    }
    return out
  }

  /** 删除凭据。 */
  async removeCredential(uid: string): Promise<void> {
    await deleteCredential(this.store, uid)
  }

  /** 列出持有凭据的 uid（**不返回密文**）。 */
  async listCredentialUids(): Promise<string[]> {
    return await listCredentialUids(this.store)
  }

  // ─────────────────────── 登录会话（设备码） ───────────────────────

  /**
   * 保存登录会话。
   *
   * ⚠️ 必须持久化：isolate 随时可能被回收，「发起登录」与「轮询结果」
   * 会落到不同 isolate。放内存会表现为「state 永远未知」。
   */
  async saveLoginSession(state: string, payload: unknown, expiresAt: number): Promise<void> {
    await writeLoginSession(this.store, state, JSON.stringify(payload), expiresAt)
  }

  /**
   * 读登录会话（已过期视为不存在）。
   *
   * ⚠️ 同 `getCredential`：返回 `unknown`，泛型不透传 DO RPC。
   */
  async getLoginSession(state: string, now: number): Promise<unknown | undefined> {
    const raw = await readLoginSession(this.store, state, now)
    return raw === undefined ? undefined : JSON.parse(raw)
  }

  /** 删除登录会话（完成或放弃后清理）。 */
  async removeLoginSession(state: string): Promise<void> {
    await deleteLoginSession(this.store, state)
  }

  /** 清理过期登录会话。 */
  async pruneLoginSessions(now: number): Promise<number> {
    return await pruneLoginSessions(this.store, now)
  }

  // ─────────────────────── 模型开关 ───────────────────────

  /**
   * 读某供应商被**停用**的模型 id 列表。
   *
   * ⚠️ 这是「面板层」的开关，与「模型级冷却」（上游限流）是两回事：
   * - 冷却：上游说这个模型暂时不可用，**自动**恢复；
   * - 停用：用户**手动**选择不用它，只有手动才能恢复。
   *
   * 两者不能混用一个字段 —— 混了会导致「手动停用的模型在冷却到期后
   * 自动复活」，或「被限流的模型被误认为用户停用」。
   */
  async getDisabledModels(provider: string): Promise<string[]> {
    const all = (await kvGetValue<Record<string, string[]>>(this.store, 'disabledModels')) ?? {}
    return all[provider] ?? []
  }

  /** 设置某供应商的停用模型列表。 */
  /**
   * 清账号级冷却与熔断（`until` / `breakerUntil` / `degradeUntil` / 连续失败计数）。
   *
   * ⚠️ 运维入口：排查「账号明明健康却选不到号」时用 ——
   * 实测踩到：codearts 账号因连续失败进了熔断（`breakerUntil` 未来 7 分钟），
   * 面板显示 disabled=false、until=0，但 pick 就是不返回它，
   * 报的是「没有可用账号」—— 完全看不出是熔断。
   *
   * 与 `clearModelCooldowns` 分开：那个清**模型级**，这个清**账号级**。
   */
  async clearCooldowns(realm: string, uid?: string): Promise<number> {
    const targets: string[] = uid !== undefined
      ? [uid]
      : (await listAccounts(this.store, realm)).map((r) => r.uid)
    let n = 0
    for (const target of targets) {
      const out = await this.mutateAccount(target, Date.now(), (state) => {
        if (state.until === 0 && state.breakerUntil === 0 && state.degradeUntil === 0 && state.fails === 0) return false
        state.until = 0
        state.breakerUntil = 0
        state.degradeUntil = 0
        state.coolKind = ''
        state.fails = 0
        state.retryCount = 0
        state.softStreak = 0
        state.consecutiveFails = 0
        state.sessionDeadFails = 0
        return true
      })
      if (out?.result === true) n += 1
    }
    return n
  }

  async setDisabledModels(provider: string, models: string[]): Promise<void> {
    await casKv<Record<string, string[]>>(this.store, 'disabledModels', (current) => {
      const all = { ...(current ?? {}) }
      all[provider] = models
      return all
    })
  }

  // ─────────────────────── 用量统计 ───────────────────────

  /**
   * 记录一次请求的用量。
   *
   * ⚠️ 整条环形缓冲存在**一个 storage key** 里（`usage:ring`），而不是一行一条记录。
   * 理由：Free 计划 DO 行写入配额 100,000/天，一次对话写一行会在正常使用下撞配额；
   * 而我们要的是**近期趋势**，不是审计账本。
   *
   * 单次读改写：DO 是单线程的，不存在并发写覆盖问题。
   */
  async recordUsage(record: UsageRecord): Promise<void> {
    // rp.33: token 数计入该 Key 的本地限额（失败记 0，不影响）。
    this.noteKeyUse(record.uid, record.at, {
      tokens: (record.input ?? 0) + (record.output ?? 0),
    })
    // 旧版迁移先做一次（幂等；首跑后 legacy key 即被删）。
    await this.loadUsageState()
    await casKv<UsageState>(this.store, USAGE_STATE_KEY, (current) => {
      const state = current !== undefined && Array.isArray(current.ring) && typeof current.days === 'object'
        ? current
        : emptyUsageState()
      recordUsageInto(state, record, record.at)
      return state
    })
  }

  /**
   * 读取用量概览（聚合在内存里做）。
   *
   * @param windowDays - 1 = 今日；7 = 近 7 天；30 = 近 30 天；0 = 全部。
   */
  async usageSummary(windowDays = 0): Promise<UsageSummary> {
    const state = await this.loadUsageState()
    return summarizeUsageState(state, windowDays, Date.now())
  }

  /**
   * 清空用量记录（**明细与按天聚合一起清**）。
   *
   * ⚠️ 必须两个都清：只清明细会让「近 30 天」仍然报出旧数字，
   * 而用户刚点了「清空」—— 那是本项目反复警告的「状态看着对、行为不对」。
   */
  async clearUsage(): Promise<void> {
    await kvPut(this.store, USAGE_STATE_KEY, emptyUsageState())
    // 顺带清掉旧 key，免得下次迁移又把旧数据搬回来。
    await kvDelete(this.store, LEGACY_USAGE_RING_KEY)
  }

  /**
   * 读用量状态，并把**旧版数据迁移**过来。
   *
   * 旧版只把裸明细数组存在 `usage:ring`，没有按天聚合（这正是
   * 「用量始终 500」那个缺陷的成因）。升级后第一次读时把它回放成聚合，
   * 用户已有的历史不会凭空消失。
   *
   * ⚠️ 迁移是**幂等**的：写完新 key 后删掉旧 key，故只会发生一次。
   * ⚠️ 迁移**不回放成未来日键**：`pruneUsageDays` 会挡掉时钟异常产生的键。
   */
  private async loadUsageState(): Promise<UsageState> {
    const state = await kvGetValue<UsageState>(this.store, USAGE_STATE_KEY)
    if (state !== undefined && Array.isArray(state.ring) && typeof state.days === 'object') {
      return state
    }
    const legacy = await kvGetValue<UsageRecord[]>(this.store, LEGACY_USAGE_RING_KEY)
    if (legacy === undefined || !Array.isArray(legacy)) {
      return emptyUsageState()
    }
    const migrated = migrateUsageState(legacy, Date.now())
    await kvPut(this.store, USAGE_STATE_KEY, migrated)
    await kvDelete(this.store, LEGACY_USAGE_RING_KEY)
    return migrated
  }

  // ─────────────────────── MJ 生图任务 / Suno 音乐任务 ───────────────────────
  //
  // 与视频通道任务同款形态（单 key 映射 + CAS 写 + 24 小时/100 条清理），
  // 只是 key 与记录类型不同。网关的提交/轮询两端共享同一份记录。

  /** 存一个 MJ 任务（新建时调；顺带清掉 24 小时前的旧任务与超 100 条的尾巴）。 */
  async putMjTask(task: MidjourneyTaskRecord): Promise<void> {
    await casKv<Record<string, MidjourneyTaskRecord>>(this.store, MJ_TASKS_KEY, (current) => {
      const tasks: Record<string, MidjourneyTaskRecord> = (current !== null && typeof current === 'object' && !Array.isArray(current)) ? { ...current } : {}
      const cutoff = Date.now() - 24 * 60 * 60 * 1000
      for (const [id, t] of Object.entries(tasks)) {
        if (t === undefined || typeof t.createdAt !== 'number' || t.createdAt < cutoff) delete tasks[id]
      }
      tasks[task.id] = task
      const ids = Object.keys(tasks)
      if (ids.length > 100) {
        const sorted = ids.map((id) => ({ id, at: tasks[id]?.createdAt ?? 0 })).sort((a, b) => a.at - b.at)
        for (let i = 0; i < sorted.length - 100; i += 1) {
          const victim = sorted[i]
          if (victim !== undefined) delete tasks[victim.id]
        }
      }
      return tasks
    })
  }

  /** 取一个 MJ 任务（不存在返回 undefined；轮询端据此报 404）。 */
  async getMjTask(id: string): Promise<MidjourneyTaskRecord | undefined> {
    const tasks = await kvGetValue<Record<string, MidjourneyTaskRecord>>(this.store, MJ_TASKS_KEY)
    if (tasks === undefined || tasks === null || typeof tasks !== 'object' || Array.isArray(tasks)) return undefined
    return tasks[id]
  }

  /** 更新一个 MJ 任务（轮询推进状态时调；不存在返回 undefined）。 */
  async updateMjTask(id: string, patch: Partial<MidjourneyTaskRecord>): Promise<MidjourneyTaskRecord | undefined> {
    let next: MidjourneyTaskRecord | undefined
    await casKv<Record<string, MidjourneyTaskRecord>>(this.store, MJ_TASKS_KEY, (current) => {
      const tasks: Record<string, MidjourneyTaskRecord> = (current !== null && typeof current === 'object' && !Array.isArray(current)) ? { ...current } : {}
      const currentTask = tasks[id]
      if (currentTask === undefined) return undefined
      next = { ...currentTask, ...patch, id: currentTask.id, updatedAt: Date.now() }
      tasks[id] = next
      return tasks
    })
    return next
  }

  /** 存一个 Suno 任务（新建时调；清理策略与 MJ 同款）。 */
  async putSunoTask(task: SunoTaskRecord): Promise<void> {
    await casKv<Record<string, SunoTaskRecord>>(this.store, SUNO_TASKS_KEY, (current) => {
      const tasks: Record<string, SunoTaskRecord> = (current !== null && typeof current === 'object' && !Array.isArray(current)) ? { ...current } : {}
      const cutoff = Date.now() - 24 * 60 * 60 * 1000
      for (const [id, t] of Object.entries(tasks)) {
        if (t === undefined || typeof t.createdAt !== 'number' || t.createdAt < cutoff) delete tasks[id]
      }
      tasks[task.id] = task
      const ids = Object.keys(tasks)
      if (ids.length > 100) {
        const sorted = ids.map((id) => ({ id, at: tasks[id]?.createdAt ?? 0 })).sort((a, b) => a.at - b.at)
        for (let i = 0; i < sorted.length - 100; i += 1) {
          const victim = sorted[i]
          if (victim !== undefined) delete tasks[victim.id]
        }
      }
      return tasks
    })
  }

  /** 取一个 Suno 任务（不存在返回 undefined；轮询端据此报 404）。 */
  async getSunoTask(id: string): Promise<SunoTaskRecord | undefined> {
    const tasks = await kvGetValue<Record<string, SunoTaskRecord>>(this.store, SUNO_TASKS_KEY)
    if (tasks === undefined || tasks === null || typeof tasks !== 'object' || Array.isArray(tasks)) return undefined
    return tasks[id]
  }

  /** 更新一个 Suno 任务（轮询推进状态时调；不存在返回 undefined）。 */
  async updateSunoTask(id: string, patch: Partial<SunoTaskRecord>): Promise<SunoTaskRecord | undefined> {
    let next: SunoTaskRecord | undefined
    await casKv<Record<string, SunoTaskRecord>>(this.store, SUNO_TASKS_KEY, (current) => {
      const tasks: Record<string, SunoTaskRecord> = (current !== null && typeof current === 'object' && !Array.isArray(current)) ? { ...current } : {}
      const currentTask = tasks[id]
      if (currentTask === undefined) return undefined
      next = { ...currentTask, ...patch, id: currentTask.id, updatedAt: Date.now() }
      tasks[id] = next
      return tasks
    })
    return next
  }

  // ─────────────────────── 生视频任务通道（B 批五家共用） ───────────────────────
  //
  // 与 MJ / Suno 任务同款形态（单 key 映射 + CAS 写 + 24 小时/100 条清理），
  // 只是五家共用一个 key（`video-channel:tasks`），用记录里的 `provider`
  // 字段区分是哪家。网关的提交/轮询两端共享同一份记录。

  /** 存一个生视频任务（新建时调；顺带清掉 24 小时前的旧任务与超 100 条的尾巴）。 */
  async putVideoChannelTask(task: VideoChannelTaskRecord): Promise<void> {
    await casKv<Record<string, VideoChannelTaskRecord>>(this.store, VIDEO_CHANNEL_TASKS_KEY, (current) => {
      const tasks: Record<string, VideoChannelTaskRecord> = (current !== null && typeof current === 'object' && !Array.isArray(current)) ? { ...current } : {}
      const cutoff = Date.now() - 24 * 60 * 60 * 1000
      for (const [id, t] of Object.entries(tasks)) {
        if (t === undefined || typeof t.createdAt !== 'number' || t.createdAt < cutoff) delete tasks[id]
      }
      tasks[task.id] = task
      const ids = Object.keys(tasks)
      if (ids.length > 100) {
        const sorted = ids.map((id) => ({ id, at: tasks[id]?.createdAt ?? 0 })).sort((a, b) => a.at - b.at)
        for (let i = 0; i < sorted.length - 100; i += 1) {
          const victim = sorted[i]
          if (victim !== undefined) delete tasks[victim.id]
        }
      }
      return tasks
    })
  }

  /** 取一个生视频任务（不存在返回 undefined；轮询端据此报 404）。 */
  async getVideoChannelTask(id: string): Promise<VideoChannelTaskRecord | undefined> {
    const tasks = await kvGetValue<Record<string, VideoChannelTaskRecord>>(this.store, VIDEO_CHANNEL_TASKS_KEY)
    if (tasks === undefined || tasks === null || typeof tasks !== 'object' || Array.isArray(tasks)) return undefined
    return tasks[id]
  }

  /** 更新一个生视频任务（轮询推进状态时调；不存在返回 undefined）。 */
  async updateVideoChannelTask(id: string, patch: Partial<VideoChannelTaskRecord>): Promise<VideoChannelTaskRecord | undefined> {
    let next: VideoChannelTaskRecord | undefined
    await casKv<Record<string, VideoChannelTaskRecord>>(this.store, VIDEO_CHANNEL_TASKS_KEY, (current) => {
      const tasks: Record<string, VideoChannelTaskRecord> = (current !== null && typeof current === 'object' && !Array.isArray(current)) ? { ...current } : {}
      const currentTask = tasks[id]
      if (currentTask === undefined) return undefined
      next = { ...currentTask, ...patch, id: currentTask.id, updatedAt: Date.now() }
      tasks[id] = next
      return tasks
    })
    return next
  }

  // ─────────────────────── 请求日志（环形缓冲） ───────────────────────

  /**
   * 追加一条请求日志。
   *
   * ⚠️ 与用量分开存：日志条目更大（含 UA、IP 等），且只用于排查，
   * 不应挤占用量统计的空间。上限更小（200 条）。
   */
  async appendLog(entry: Record<string, unknown>): Promise<void> {
    await casKv<Array<Record<string, unknown>>>(this.store, 'log:ring', (current) => {
      const ring = Array.isArray(current) ? [...current] : []
      ring.push(entry)
      // 只保留最近 200 条（按插入顺序，日志天然有序）
      return ring.slice(-200)
    })
  }

  /** 读日志（最新的在前）。 */
  async readLogs(limit = 100): Promise<Array<Record<string, unknown>>> {
    const ring = (await kvGetValue<Array<Record<string, unknown>>>(this.store, 'log:ring')) ?? []
    return ring.slice(-Math.max(1, Math.min(limit, 200))).reverse()
  }

  /** 清空日志。 */
  async clearLogs(): Promise<void> {
    await kvPut(this.store, 'log:ring', [])
  }

    /**
   * 清除模型级冷却（面板「解冻」用）。
   *
   * ## 为什么必须有这个入口
   *
   * 模型级冷却的退避是 **6 小时起步、封顶 24 小时**（对齐上游语义：11102 =
   * 该后端没有这个模型）。但有些失败**并不是上游真的没有这个模型**，
   * 而是我方请求有问题（实测：模型名带了 `provider/` 前缀，
   * 上游回 `model [...] service info not found`，被记成 11102）。
   *
   * 那种情况下用户会看到「这个模型选不到号」并**只能等 6 小时** ——
   * 而真实原因是我们的 bug 已经修好了。故必须留人工纠正入口。
   *
   * @param model 指定模型则只清它；不传则清全部。
   */
  async clearModelCooldowns(realm: string, uid: string | undefined, model?: string): Promise<number> {
    const targets: string[] = uid !== undefined
      ? [uid]
      : (await listAccounts(this.store, realm)).map((r) => r.uid)
    let cleared = 0
    for (const target of targets) {
      const out = await this.mutateAccount(target, Date.now(), (state) => {
        const keys = model === undefined ? Object.keys(state.modelCooldowns) : (state.modelCooldowns[model] === undefined ? [] : [model])
        if (keys.length === 0) return 0
        for (const k of keys) delete state.modelCooldowns[k]
        return keys.length
      })
      cleared += out?.result ?? 0
    }
    return cleared
  }

  // ─────────────────────── IP 级 WAF 拦截护栏 ───────────────────────

  /**
   * 记录一次**某个账号**命中 WAF 403，返回记账后 IP 级拦截是否激活。
   *
   * ## 语义（逐条对齐 Go 侧 `wafip.go:50-72`）
   *
   * - **已激活期内**新命中：不续期、不记账 —— 保守地「自然解除」，
   *   而不是被持续命中无限延长；
   * - **未激活**：记 `hits[uid] = now`（同号重复命中**覆盖**而不累计 ——
   *   判据是「不同号数」），剪掉窗外的旧命中；
   * - 不同 uid 数达阈值 → 激活到 `now + window`，并**清空判定窗**
   *   （解除后需要全新命中重新判定，不叠旧账）。
   */
  async noteWaf(uid: string, now: number): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await kvGet(this.store, 'wafGate')
      const gate = this.parseWafGate(current?.value)
      if (gate.until > now) {
        // 激活期内：不续期、不记账
        return true
      }
      gate.hits[uid] = now
      // 剪枝：删掉窗口外的
      for (const [u, t] of Object.entries(gate.hits)) {
        if (now - t > WAF_IP_WINDOW_MS) delete gate.hits[u]
      }
      let activated = false
      if (Object.keys(gate.hits).length >= WAF_IP_THRESHOLD) {
        gate.until = now + WAF_IP_WINDOW_MS
        gate.hits = {} // 清空：解除后需全新命中重新判定
        activated = true
      }
      try {
        await kvPut(this.store, 'wafGate', gate, current?.version)
        if (activated) {
          // 面板与日志都需要看到「这是 IP 级，不是账号级」
          console.warn(
            `[waf] IP 级拦截激活：${WAF_IP_WINDOW_MS / 1000}s 内 ${WAF_IP_THRESHOLD} 个不同账号命中 403，` +
              `暂停轮转至 +${WAF_IP_WINDOW_MS / 1000}s`,
          )
        }
        return activated
      } catch (error) {
        if (error instanceof CasConflictError) continue
        throw error
      }
    }
    throw new Error('wafGate 写冲突重试 3 次仍失败')
  }

  /** IP 级拦截是否激活（只读，不记账）。 */
  async wafGateActive(now: number): Promise<boolean> {
    const gate = await this.loadWafGate()
    return gate.until > now
  }

  /** 查询 gate 完整状态（供面板展示「是不是 IP 被拦了」）。 */
  async wafGateStatus(now: number): Promise<{ active: boolean; until: number; recentUids: number }> {
    const gate = await this.loadWafGate()
    let recent = 0
    for (const t of Object.values(gate.hits)) {
      if (now - t <= WAF_IP_WINDOW_MS) recent += 1
    }
    return { active: gate.until > now, until: gate.until, recentUids: recent }
  }

  /**
   * 人工解除 IP 级拦截（面板「解冻」用）。
   *
   * ⚠️ 刻意提供这个入口：gate 是**保守的推测**，接受人工纠正。
   * 若实际是账号级问题却被误判成 IP 级，用户需要能立刻恢复。
   */
  async clearWafGate(): Promise<void> {
    await kvPut(this.store, 'wafGate', { until: 0, hits: {} })
  }

  /** 读 gate 状态（不存在时返回空表）。 */
  private async loadWafGate(): Promise<{ until: number; hits: Record<string, number> }> {
    const current = await kvGet(this.store, 'wafGate')
    return this.parseWafGate(current?.value)
  }

  /** 归一化 gate 状态（不存在或形状不对按空表处理，不抛错）。 */
  private parseWafGate(raw: unknown): { until: number; hits: Record<string, number> } {
    const o = (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {}
    const until = typeof o['until'] === 'number' ? o['until'] : 0
    const hits: Record<string, number> = {}
    const rawHits = o['hits']
    if (rawHits !== null && typeof rawHits === 'object' && !Array.isArray(rawHits)) {
      for (const [k, v] of Object.entries(rawHits as Record<string, unknown>)) {
        if (typeof v === 'number') hits[k] = v
      }
    }
    return { until, hits }
  }

  // ─────────────────────── 自定义 API Key ───────────────────────

  /**
   * 列出全部子密钥记录（**不含明文**，只有哈希）。
   *
   * ⚠️ 与「供应商设置」一样存在 `cn` 分片的 DO 里当**全局**设置用 ——
   * 子密钥描述的是「谁能调 `/v1/*`」，与 realm 无关；按 realm 各存一份
   * 会让同一个 Key 在不同分片下鉴权结果不一致。
   */
  async listApiKeys(): Promise<ApiKeyRecord[]> {
    const raw = await kvGetValue<unknown>(this.store, API_KEYS_KEY)
    if (!Array.isArray(raw)) return []
    const out: ApiKeyRecord[] = []
    for (const item of raw) {
      const rec = normalizeApiKeyRecord(item)
      // 跳过损坏条目，而不是让整个列表 500
      if (rec !== undefined) out.push(rec)
    }
    return out
  }

  /**
   * 新增一把子密钥。
   *
   * ⚠️ **必须做哈希唯一性检查**：哈希碰撞意味着两把不同的 Key 会互相鉴权通过。
   * 概率极低，但一旦发生就是「钥能当另钥用」—— 而这里的代价只是多查一次。
   */
  async addApiKey(input: { name: string; hash: string; prefix: string }): Promise<ApiKeyRecord> {
    const record: ApiKeyRecord = {
      id: newApiKeyId(),
      name: input.name,
      hash: input.hash,
      prefix: input.prefix,
      createdAt: Date.now(),
      lastUsedAt: 0,
      enabled: true,
      limits: defaultApiKeyLimits(),
      owner: '',
      ownerRole: 'user',
      rotateAt: 0,
      rotateIntervalDays: 0,
      lastRotatedAt: 0,
    }
    await casKv<ApiKeyRecord[]>(this.store, API_KEYS_KEY, (current) => {
      const records = (Array.isArray(current) ? current : [])
        .map((item) => normalizeApiKeyRecord(item))
        .filter((r): r is ApiKeyRecord => r !== undefined)
      if (records.some((r) => r.hash === input.hash)) {
        throw new Error('哈希冲突：请重试（极小概率事件）')
      }
      records.push(record)
      return records
    })
    return record
  }

  /**
   * 改一把子密钥（名称 / 启用 / 限制）。
   *
   * @returns 改后的记录；找不到时 `undefined`。
   */
  async updateApiKey(id: string, patch: {
    name?: string
    enabled?: boolean
    limits?: ApiKeyLimits
    hash?: string
    prefix?: string
    /** gw.36/gw.37：归属人（空串 = 清除归属）。 */
    owner?: string
    /** gw.37：归属人角色（只认 `admin` / `user`，其余忽略）。 */
    ownerRole?: 'admin' | 'user'
    /** gw.39：下一次定时轮换时刻（`0` = 取消定时轮换）。 */
    rotateAt?: number
    /** gw.39：轮换间隔天数（`0` = 不定时轮换）。 */
    rotateIntervalDays?: number
    /** gw.39：上一次轮换时刻（轮换端点回填）。 */
    lastRotatedAt?: number
  }): Promise<ApiKeyRecord | undefined> {
    let updated: ApiKeyRecord | undefined
    await casKv<ApiKeyRecord[]>(this.store, API_KEYS_KEY, (current) => {
      const records = (Array.isArray(current) ? current : [])
        .map((item) => normalizeApiKeyRecord(item))
        .filter((r): r is ApiKeyRecord => r !== undefined)
      const idx = records.findIndex((r) => r.id === id)
      if (idx < 0) return undefined
      const cur = records[idx]!
      const numOrZero = (v: number | undefined): number | undefined =>
        v === undefined ? undefined : (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)
      const next: ApiKeyRecord = {
        ...cur,
        ...(patch.name === undefined ? {} : { name: patch.name }),
        ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
        ...(patch.limits === undefined ? {} : { limits: normalizeApiKeyLimits(patch.limits) }),
        ...(patch.hash === undefined ? {} : { hash: patch.hash }),
        ...(patch.prefix === undefined ? {} : { prefix: patch.prefix }),
        ...(patch.owner === undefined ? {} : { owner: patch.owner.trim().slice(0, 60) }),
        ...(patch.ownerRole === undefined ? {} : { ownerRole: patch.ownerRole === 'admin' ? 'admin' as const : 'user' as const }),
        ...(patch.rotateAt === undefined ? {} : { rotateAt: numOrZero(patch.rotateAt) ?? 0 }),
        ...(patch.rotateIntervalDays === undefined ? {} : { rotateIntervalDays: numOrZero(patch.rotateIntervalDays) ?? 0 }),
        ...(patch.lastRotatedAt === undefined ? {} : { lastRotatedAt: numOrZero(patch.lastRotatedAt) ?? 0 }),
      }
      records[idx] = next
      updated = next
      return records
    })
    return updated
  }

  /** 删除一把子密钥（连带清掉它的用量计数）。 */
  async removeApiKey(id: string): Promise<boolean> {
    let removed = false
    await casKv<ApiKeyRecord[]>(this.store, API_KEYS_KEY, (current) => {
      const records = (Array.isArray(current) ? current : [])
        .map((item) => normalizeApiKeyRecord(item))
        .filter((r): r is ApiKeyRecord => r !== undefined)
      const next = records.filter((r) => r.id !== id)
      if (next.length === records.length) return undefined
      removed = true
      return next
    })
    if (!removed) return false
    await casKv<Record<string, ApiKeyUsage>>(this.store, API_KEY_USAGE_KEY, (current) => {
      if (current === undefined || current === null || typeof current !== 'object' || Array.isArray(current)) return undefined
      const usages = { ...(current as Record<string, ApiKeyUsage>) }
      if (usages[id] === undefined) return undefined
      delete usages[id]
      return usages
    })
    return true
  }

  /** 读全部用量计数（按 id 索引）。 */
  private async loadApiKeyUsages(): Promise<Record<string, ApiKeyUsage>> {
    const raw = await kvGetValue<Record<string, unknown>>(this.store, API_KEY_USAGE_KEY)
    const out: Record<string, ApiKeyUsage> = {}
    if (raw === null || typeof raw !== 'object') return out
    for (const [k, v] of Object.entries(raw)) {
      const u = normalizeApiKeyUsage(v)
      if (u !== undefined) out[k] = u
    }
    return out
  }

  /** 读一把子密钥的用量计数（不存在时返回空）。 */
  async getApiKeyUsage(id: string): Promise<ApiKeyUsage> {
    const usages = await this.loadApiKeyUsages()
    return usages[id] ?? emptyApiKeyUsage()
  }

  /** 读全部用量（面板一次拉完，避免 N 次往返）。 */
  async listApiKeyUsages(): Promise<Record<string, ApiKeyUsage>> {
    return await this.loadApiKeyUsages()
  }

  /**
   * 记一次子密钥用量（**在 `/v1/*` 的关键路径上**）。
   *
   * ## ⚠️ 为什么把「重置窗口 + 计数」放在**同一个方法**里
   *
   * 分成「先读、判断、再写」三步会有一个真实的竞态：同一把 Key 的两个
   * 并发请求都读到旧计数、都判定「没超」，然后都放行 —— 配额被突破。
   * DO 的串行保证让这个方法内部成为原子操作，把窗口重置与累加收口在一处，
   * 就只剩「鉴权时的读」与「记账时的写」之间那一小段
   *（那一段的偏差最多多放行并发中的几个请求，可接受且无法完全避免）。
   */
  async recordApiKeyUse(input: {
    id: string
    ip: string
    model: string
    input: number
    output: number
    rejected?: boolean
  }): Promise<void> {
    const records = await this.listApiKeys()
    const rec = records.find((r) => r.id === input.id)
    if (rec === undefined) return

    const now = Date.now()
    await casKv<Record<string, ApiKeyUsage>>(this.store, API_KEY_USAGE_KEY, (current) => {
      const usages: Record<string, ApiKeyUsage> = {}
      if (current !== null && typeof current === 'object' && !Array.isArray(current)) {
        for (const [k, v] of Object.entries(current as Record<string, unknown>)) {
          const u = normalizeApiKeyUsage(v)
          if (u !== undefined) usages[k] = u
        }
      }
      let usage = usages[input.id] ?? emptyApiKeyUsage()
      // ⚠️ 窗口过期时**先在本地重置再累加**，且必须把新起点写回去 ——
      // 只清零不写起点会让下一次判定又认为「窗口没过期」而永久失效。
      if (isWindowExpired(usage, rec.limits, now)) usage = resetUsageWindow(usage, now)
      if (usage.windowStart === 0) usage = { ...usage, windowStart: now }

      if (input.rejected === true) {
        usage.rejected += 1
      } else {
        usage.requests += 1
        usage.inputTokens += input.input
        usage.outputTokens += input.output
        // gw.43-45：每模型预算账本 —— 花费记到实际走的模型头上
        //（预算回落切了备用模型时，这里记的就是备用模型）。
        if (input.model !== '' && input.input + input.output > 0) {
          usage.modelTokens[input.model] = (usage.modelTokens[input.model] ?? 0) + input.input + input.output
        }
      }
      // gw.54：软上限三档窗口随 token 一起滚动（请求后扣减；被拒的不计）。
      if (input.rejected !== true) usage = recordSoftCapTokens(usage, input.input + input.output, now)
      usage.lastAt = now
      usage.lastIp = input.ip
      usage.lastModel = input.model
      usages[input.id] = usage
      return usages
    })
    // 记录上的 `lastUsedAt` 也要更新（面板列表直接展示它，不必再读用量表）
    await casKv<ApiKeyRecord[]>(this.store, API_KEYS_KEY, (current) => {
      const list = (Array.isArray(current) ? current : [])
        .map((item) => normalizeApiKeyRecord(item))
        .filter((r): r is ApiKeyRecord => r !== undefined)
      const idx = list.findIndex((r) => r.id === input.id)
      if (idx < 0) return undefined
      list[idx] = { ...list[idx]!, lastUsedAt: now }
      return list
    })
  }

  /**
   * 只补录 token（**不动请求数**）。
   *
   * ⚠️ 与 `recordApiKeyUse` 分开是必要的：请求结束补 token 时若复用
   * `recordApiKeyUse`，`requests` 会被**再加一次**（放行时已加过），
   * 于是「请求数」直接翻倍 —— 面板上会看到「用了 100 次」而实际只有 50 次。
   * 配额判定也会因此提前触发。
   */
  async adjustApiKeyTokens(input: {
    id: string
    ip: string
    model: string
    input: number
    output: number
  }): Promise<void> {
    const records = await this.listApiKeys()
    const rec = records.find((r) => r.id === input.id)
    if (rec === undefined) return
    const now = Date.now()
    await casKv<Record<string, ApiKeyUsage>>(this.store, API_KEY_USAGE_KEY, (current) => {
      const usages: Record<string, ApiKeyUsage> = {}
      if (current !== null && typeof current === 'object' && !Array.isArray(current)) {
        for (const [k, v] of Object.entries(current as Record<string, unknown>)) {
          const u = normalizeApiKeyUsage(v)
          if (u !== undefined) usages[k] = u
        }
      }
      let usage = usages[input.id] ?? emptyApiKeyUsage()
      if (isWindowExpired(usage, rec.limits, now)) usage = resetUsageWindow(usage, now)
      if (usage.windowStart === 0) usage = { ...usage, windowStart: now }
      usage.inputTokens += input.input
      usage.outputTokens += input.output
      // gw.43-45：同款每模型账本（补录 token 时也按实际模型记）。
      if (input.model !== '' && input.input + input.output > 0) {
        usage.modelTokens[input.model] = (usage.modelTokens[input.model] ?? 0) + input.input + input.output
      }
      // gw.54：请求结束补 token 时，三档软上限窗口一起扣减（「请求后才扣减」）。
      usage = recordSoftCapTokens(usage, input.input + input.output, now)
      usage.lastAt = now
      if (input.ip !== '') usage.lastIp = input.ip
      if (input.model !== '') usage.lastModel = input.model
      usages[input.id] = usage
      return usages
    })
  }

  /**
   * 按哈希查找一把子密钥。
   *
   * ## ⚠️ 为什么用哈希而不是明文比较
   *
   * 库里根本没有明文（只存哈希），所以「比较」天然就是查表。
   * 这样**不需要**再写恒定时间比较 —— 哈希是单向的，攻击者从哈希反推
   * 不出明文；而查表的命中/不命中耗时差异不构成时序侧信道
   *（它不能揭示**明文**，只能揭示「这个哈希在不在表里」，而哈希由攻击者自己提供）。
   */
  async findApiKeyByHash(hash: string): Promise<ApiKeyRecord | undefined> {
    const records = await this.listApiKeys()
    return records.find((r) => r.hash === hash)
  }

  /**
   * 清空一把 Key 的用量计数（面板「重置用量」用）。
   *
   * @returns 该 Key **是否存在**。
   *
   * ⚠️ 返回值语义是「密钥存在与否」，**不是**「用量条目存在与否」：
   * 一把从未用过的密钥没有用量条目，但重置它**完全合理**（用户就想把它
   * 归零），返回 404 会让面板报「找不到 API Key」—— 而它明明就在列表里。
   */
  async resetApiKeyUsage(id: string): Promise<boolean> {
    const records = await this.listApiKeys()
    if (!records.some((r) => r.id === id)) return false
    await casKv<Record<string, ApiKeyUsage>>(this.store, API_KEY_USAGE_KEY, (current) => {
      const usages: Record<string, ApiKeyUsage> = (current !== null && typeof current === 'object' && !Array.isArray(current)) ? { ...(current as Record<string, ApiKeyUsage>) } : {}
      usages[id] = emptyApiKeyUsage()
      return usages
    })
    return true
  }
}

/**
 * 次日 04:00（UTC+8）。
 *
 * 用**固定 +8 偏移**而不是 `Intl` / 本机时区：Workers 恒为 UTC，
 * 且 Go 侧明确记录「不依赖容器 tzdata」（`travel.go:36`）。
 *
 * 边界语义：04:00 **之前**返回当天 04:00（此时当日签到还没跑，等当天签到即可），
 * 04:00 之后返回次日 04:00。与 Go 侧 `cooldown.go:409-418` 逐字一致。
 */
export function nextDay4AmUtc8(now: number): number {
  const CST_OFFSET = 8 * 60 * 60 * 1000
  const shifted = now + CST_OFFSET
  const dayStart = Math.floor(shifted / 86_400_000) * 86_400_000
  const today4am = dayStart + 4 * 60 * 60 * 1000
  const target = shifted < today4am ? today4am : today4am + 86_400_000
  return target - CST_OFFSET
}
