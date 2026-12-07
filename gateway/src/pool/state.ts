/**
 * 账号状态模型：四维**正交**的惩罚状态机。
 *
 * ## 为什么是「四维正交」而不是一个统一的「不可用」标志
 *
 * 移植自 Go 侧 `internal/pool/entry.go` + `transition.go` 的实测设计。四个维度
 * 由**不同的现实原因**驱动，混在一起会导致误伤：
 *
 * | 维度 | 触发原因 | 语义 | 恢复条件 |
 * |---|---|---|---|
 * | `until` / `coolKind` | 402 余额耗尽、429 限流、403 WAF | 「近期被限流/没钱」 | 到期，或余额恢复（仅 CoolHard） |
 * | `modelCooldowns` | 429 `code=6004`、`11102` | 「仅对**某几个模型**不可用」 | 各模型自己的重置墙钟 |
 * | `breakerUntil` | 连续 5xx/网络失败 | 「这个号反复失败，先别打」 | 指数退避到期 |
 * | `degradeUntil` | 连续业务失败 | 「降权，别当首选」 | 固定时长到期 |
 *
 * **关键正交性**（Go 侧 `transition.go:9-26` 明确记录）：
 * - `disableLocked`（禁用）只清**冷却域**，**不动熔断** —— 禁用是授权/session
 *   终态，不应覆盖熔断观测；
 * - `NoteSuccess` 清熔断与降权，**不碰 `modelCooldowns`** —— 一次成功不能证明
 *   某个模型已解除限流。
 *
 * `healthy()` 是**并列或门**（任一未到期即不可选），天然「取最远者」，不需要
 * 显式比较长短。
 */

/** 冷却种类。`hard` 是余额耗尽（到次日 04:00），`soft` 是可恢复的限流。 */
export type CoolKind = '' | 'soft' | 'hard'

/**
 * 单个 (账号, 模型) 的独立冷却记录。
 *
 * 承载**两种语义**（Go 侧 `entry.go:141-160`）：
 * - **6004 限流**：`until` 对齐上游重置墙钟（`resetAt` 保留原始值供展示）；
 * - **11102 该后端无此模型**：指数退避（6h 起，封顶 24h）。
 */
export interface ModelCooldown {
  /** 冷却截止（epoch ms）。 */
  until: number
  /** 上游给出的原始重置时刻（epoch ms）；0 表示无。 */
  resetAt: number
  /** 原因标签，用于区分 6004 与 11102（清理由此判定，不可混淆）。 */
  reason: string
  /**
   * 已连续命中次数，驱动 11102 的指数退避。
   * ⚠️ 刻意**不落盘**（Go 侧同口径）：重启后从基数重新学习，避免陈旧计数永久放大。
   */
  hits: number
  /**
   * 仅审计用途，**不参与**可用性判定。
   * ⚠️ `healthyForModel` / `modelExempt` 必须忽略它，否则审计条目会误伤选号。
   */
  auditOnly: boolean
}

/** 实测扣费账本条目（用于判断某模型是否免费，决定积分保底是否拦截）。 */
export interface ModelCost {
  /** 每 1k token 的实测单价。 */
  per1k: number
  /** 最近一次观测时间（epoch ms）。 */
  lastSeen: number
}

/** 令牌用量统计（纯观测，不影响调度）。 */
export interface TokenUsage {
  input: number
  output: number
}

/**
 * 账号的完整持久化状态。
 *
 * ⚠️ 与 Go 侧 `stateAccount` 的差异：Go 用 `*time.Time` + `omitempty` 实现
 * 「过期不落盘」。这里用 `number`（epoch ms）+ `0` 表示「无」——
 * `0` 在 JS 里是 falsy 但**语义明确**，且 JSON 里可省略。
 * 判据统一走 {@link isActive}，不靠 truthiness。
 */
export interface AccountState {
  /** 上游 uid（账号主键）。 */
  uid: string
  /**
   * 供应商 id（`workbuddy` / `buddy` / …）。
   *
   * ⚠️ 加这一维是**必须**的，不是锦上添花：不同供应商的 uid 空间互相独立，
   * 且同一份凭据在不同供应商下语义完全不同（端点、鉴权、错误分类都不同）。
   * 没有它就无法回答「这个号该用哪套协议」。
   *
   * 缺省值 `workbuddy` 是为了兼容升级前已存的账号（它们只可能是 WorkBuddy）。
   */
  provider: string
  /** 昵称（仅展示）。 */
  nickname: string
  /** 域：`cn` / `global`。 */
  realm: string
  /** 是否被禁用（终态，需人工或余额恢复解冻）。 */
  disabled: boolean
  /** 禁用原因。 */
  reason: string
  /**
   * 渠道分组（D 批运营功能，抄 new-api `channels.group`）。
   *
   * 令牌分组（`ApiKeyLimits.group`）的另一侧：选号时只选与令牌同组的账号
   * （见 `pool.pick` 的 `group` 入参）。空串 = 默认分组。
   */
  group: string
  /**
   * 选号权重（D 批运营功能，抄 new-api `abilities.weight`）。
   *
   * `0` = 未配置：走原有的积分加权（`1 + credits/100`）；`> 0` 时按显式权重
   * 加权随机（未配的候选按 1 算，即默认均分）；显式 `0` 无法表达「不选」
   * —— 想停用一个账号请用 `disabled`，不要拿权重当开关。
   */
  weight: number
  /**
   * 凭据池优先级（rp.33，2026-11-24 网关全面升级）。
   *
   * 同一供应商的多个 Key（账号）按优先级排序：**数字越小越优先**；
   * `0` = 未配置，排在所有已配之后；同优先级按 `weight`（再按积分）排。
   * 全部未配时行为与原来一模一样（不分组、不重排）。
   */
  priority: number
  /**
   * 该 Key 的本地限额（rp.33）。
   *
   * 全部 0 = 不限。计数在 `AccountPool` 进程内维护（不落盘），
   * 到上限的 Key 在 `pick()` 里被跳过、试同供应商其他可用 Key。
   * 叠加在现有分组隔离（v45）与勾选式 key 联动（v47）之上，
   * 不改变那两层的语义。
   */
  keyLimits: KeyLimits
  /**
   * 每模型的 529 熔断器（rp.50）。
   *
   * 键是裸模型名（与 `modelCooldowns` 同款）；成功一次清掉该模型的熔断器
   * （`noteSuccess` 带模型时清，见 `pool/account-pool.ts`）。
   */
  modelBreakers: Record<string, ModelBreaker>
  /**
   * 连续上游失败计数（D 批自动禁用，抄 new-api 的「自动禁用」闭环）。
   *
   * 只计 401/403/429/5xx 的上游错误（见 `gateway/ops.ts` 的
   * `isAutoBanError`），本地错误不计数；成功一次清零（`noteSuccess`）。
   * 达到阈值（默认 5，`OpsConfig.autoBanThreshold`）时账号被停用，
   * 并记 `autoDisabled = true` 以区分「自动禁用」与「手动禁用」。
   */
  autoBanFails: number
  /**
   * 是否被**自动禁用**（与手动 `disabled` 区分）。
   *
   * 只有「自动禁用」的账号才会在「测试连通性通过」后自动恢复
   * （new-api `ShouldEnableChannel` 同款纪律：不动手动禁用的）；
   * 手动恢复走现有的 `/admin/accounts/toggle`（启用）或
   * `/admin/accounts/revive`（清冷却与熔断），两者都会清掉本标志。
   */
  autoDisabled: boolean

  // ── 冷却域 ──
  /** 账号级冷却截止（epoch ms，0 = 无）。 */
  until: number
  /** 冷却种类。 */
  coolKind: CoolKind
  /** 连续软冷却次数，驱动指数退避。`NoteSuccess` 清零。 */
  softStreak: number
  /** 模型级冷却表。 */
  modelCooldowns: Record<string, ModelCooldown>

  // ── pacing 域（按账号的请求间隔）──
  /**
   * 下一次上游聊天请求最早可发出的时刻（epoch ms，0 = 无预约）。
   *
   * 2026-11-12 限流防护：这是 Bottleneck `minTime` 的 DO 版 ——
   * 同一账号两次上游聊天之间至少隔一个间隔（调用方定，豆包聊天 1000ms）。
   * `acquireChatSlot` 在 DO 里串行预约这个时刻，调用方按返回的 `waitMs`
   * 睡一会儿再发，于是群里多人同时说话的突发请求会被摊开，不再一股脑撞上限流。
   * ⚠️ 这是「节拍」不是「禁令」：只推迟，不拒绝；`waitMs` 超过上限时调用方直接发。
   */
  nextChatSlotAt: number

  // ── 熔断域 ──
  /** 熔断截止（epoch ms，0 = 无）。 */
  breakerUntil: number
  /** 已熔断次数（指数退避的指数）。 */
  retryCount: number
  /** 连续失败计数（喂熔断器）。**唯一**权威连续失败计数。 */
  fails: number

  // ── 降权域 ──
  /** 降权截止（epoch ms，0 = 无）。 */
  degradeUntil: number
  /** 连败降权进度。 */
  consecutiveFails: number

  // ── session 死亡计数 ──
  /** 连续 12153 计数。达阈值（3）才禁用 —— 单次多为网络抖动。 */
  sessionDeadFails: number

  // ── 观测与账本 ──
  successCount: number
  errTotal: number
  lastSuccess: number
  lastErr: number
  /** 最近一次签到成功的 UTC+8 日期（`YYYY-MM-DD`）。 */
  lastCheckinDay: string

  // ── 续期观测 ──
  /** 最近一次成功续期的时刻（epoch ms，0 = 从未成功续过）。 */
  lastRefreshAt: number
  /** 最近一次续期失败的原因（'' = 无失败记录）。 */
  lastRefreshError: string
  /** 最近一次续期失败的时刻（epoch ms，0 = 无）。 */
  lastRefreshErrorAt: number

  tokenUsage: TokenUsage
  modelCosts: Record<string, ModelCost>

  // ── 积分快照 ──
  credits: number
  /** 快过期积分子集（`credits` 的子集）。 */
  creditsExpiring: number
  /** 最早到期时刻（epoch ms）。 */
  creditsEarliestExpiry: number
}

/** 连续 12153 达此值才禁用（Go 侧 `entry.go:516`）。 */
export const SESSION_DEAD_THRESHOLD = 3

// ── rp.33 凭据池与限额 ──

/**
 * 单条上游 Key（即一个账号凭据）的本地限额（rp.33）。
 *
 * 每分钟 / 每小时 / 每天三档窗口 × 请求数 / Token 数 / 图片数三类计数，
 * 共 9 个格子；`0` = 不限。计数是**进程内**的（见 `AccountPool` 的
 * `keyUsage`：FC 实例回收后计数重置，只是少拦一次，不是正确性问题 ——
 * 与防惊群 `recentlyPicked` 同款取舍）。
 */
export interface KeyLimits {
  reqPerMin: number
  reqPerHour: number
  reqPerDay: number
  tokensPerMin: number
  tokensPerHour: number
  tokensPerDay: number
  imagesPerMin: number
  imagesPerHour: number
  imagesPerDay: number
}

/** 不限额（全部 0）。 */
export function defaultKeyLimits(): KeyLimits {
  return {
    reqPerMin: 0,
    reqPerHour: 0,
    reqPerDay: 0,
    tokensPerMin: 0,
    tokensPerHour: 0,
    tokensPerDay: 0,
    imagesPerMin: 0,
    imagesPerHour: 0,
    imagesPerDay: 0,
  }
}

/** 规范化限额（只认 >= 0 的整数，其余回落 0 = 不限；负数不能变成「全禁」）。 */
export function normalizeKeyLimits(raw: unknown): KeyLimits {
  const d = defaultKeyLimits()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return d
  const o = raw as Record<string, unknown>
  const out = { ...d }
  for (const k of Object.keys(d) as Array<keyof KeyLimits>) {
    const v = o[k]
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = Math.floor(v)
  }
  return out
}

// ── rp.50 529 熔断器 ──

/** 2 分钟内几次过载打开熔断（技能包原文：3 次）。 */
export const MODEL_BREAKER_WINDOW_MS = 120_000
export const MODEL_BREAKER_THRESHOLD = 3
/** 熔断打开后多久探一次（首次 30 秒，探失败翻倍）。 */
export const MODEL_BREAKER_PROBE_MS = 30_000
/** 探失败翻倍的上限（10 分钟）。 */
export const MODEL_BREAKER_MAX_MS = 600_000

/**
 * 单个 (账号, 模型) 的 529 熔断器状态。
 *
 * - `failures` / `windowStart`：当前 2 分钟窗口内的过载次数；
 * - `openedUntil`：熔断打开到的时刻（0 = 未打开）；到期后进入**半开**，
 *   允许一次探测（`AccountPool` 用进程内集合保证同时只探一次）；
 * - `backoffMs`：下次打开的时长（首次 30 秒，探失败翻倍，封顶 10 分钟）。
 */
export interface ModelBreaker {
  failures: number
  windowStart: number
  openedUntil: number
  backoffMs: number
}

/** 该模型的 529 熔断器是否正打开着（半开不算打开，允许探测）。 */
export function isModelBreakerOpen(state: AccountState, model: string, now: number): boolean {
  if (model === '') return false
  const b = state.modelBreakers[model]
  if (b === undefined) return false
  return b.openedUntil > now
}

/** 该模型的 529 熔断器是否处于半开（已到期、等一次探测）。 */
export function isModelBreakerHalfOpen(state: AccountState, model: string, now: number): boolean {
  if (model === '') return false
  const b = state.modelBreakers[model]
  if (b === undefined) return false
  return b.openedUntil > 0 && now >= b.openedUntil
}

/** 创建一个空白账号状态（所有计数字段显式归零，不依赖 undefined）。 */
export function createAccountState(input: {
  uid: string
  nickname: string
  realm: string
  /** 供应商 id。缺省 `workbuddy`（兼容升级前只可能是它）。 */
  provider?: string
}): AccountState {
  return {
    uid: input.uid,
    provider: input.provider ?? 'workbuddy',
    nickname: input.nickname,
    realm: input.realm,
    disabled: false,
    reason: '',
    group: '',
    weight: 0,
    priority: 0,
    keyLimits: defaultKeyLimits(),
    modelBreakers: {},
    autoBanFails: 0,
    autoDisabled: false,
    until: 0,
    coolKind: '',
    softStreak: 0,
    modelCooldowns: {},
    nextChatSlotAt: 0,
    breakerUntil: 0,
    retryCount: 0,
    fails: 0,
    degradeUntil: 0,
    consecutiveFails: 0,
    sessionDeadFails: 0,
    successCount: 0,
    errTotal: 0,
    lastSuccess: 0,
    lastErr: 0,
    lastCheckinDay: '',
    lastRefreshAt: 0,
    lastRefreshError: '',
    lastRefreshErrorAt: 0,
    tokenUsage: { input: 0, output: 0 },
    modelCosts: {},
    credits: 0,
    creditsExpiring: 0,
    creditsEarliestExpiry: 0,
  }
}

/**
 * 把已存的 JSON 归一成完整 `AccountState`。
 *
 * ## 为什么需要它（而不是直接 `as AccountState`）
 *
 * 账号状态是**跨版本持久化**的：升级前存的记录里没有后来新增的字段。
 * 直接断言类型会让那些字段变成 `undefined` —— 而 `undefined` 在布尔语境里
 * 是 falsy、在算术里是 `NaN`，会在**很远的地方**引发难以定位的故障。
 *
 * 故每次从存储读出都过一遍这里，显式补默认值。
 * 这与本项目「不静默接受坏数据」的纪律一致：宁可在这里补，也不要在业务逻辑里猜。
 */
export function normalizeAccountState(raw: unknown): AccountState | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const uid = typeof o.uid === 'string' ? o.uid : ''
  if (uid === '') return undefined

  const base = createAccountState({
    uid,
    nickname: typeof o.nickname === 'string' ? o.nickname : '',
    realm: typeof o.realm === 'string' ? o.realm : 'cn',
    // ⚠️ 升级前存的账号只可能是 WorkBuddy，故缺省值就是它
    provider: typeof o.provider === 'string' && o.provider !== '' ? o.provider : 'workbuddy',
  })

  // 逐字段合并（只认类型正确的值，其余保留默认）
  const num = (k: string, d: number): number => (typeof o[k] === 'number' && Number.isFinite(o[k]) ? (o[k] as number) : d)
  const str = (k: string, d: string): string => (typeof o[k] === 'string' ? (o[k] as string) : d)
  const bool = (k: string, d: boolean): boolean => (typeof o[k] === 'boolean' ? (o[k] as boolean) : d)
  const obj = <T>(k: string, d: T): T =>
    o[k] !== null && typeof o[k] === 'object' && !Array.isArray(o[k]) ? (o[k] as T) : d

  return {
    ...base,
    disabled: bool('disabled', base.disabled),
    reason: str('reason', base.reason),
    group: str('group', base.group),
    weight: num('weight', base.weight),
    priority: num('priority', base.priority),
    keyLimits: normalizeKeyLimits(o.keyLimits),
    modelBreakers: obj('modelBreakers', base.modelBreakers),
    autoBanFails: num('autoBanFails', base.autoBanFails),
    autoDisabled: bool('autoDisabled', base.autoDisabled),
    until: num('until', base.until),
    coolKind: str('coolKind', base.coolKind) as AccountState['coolKind'],
    softStreak: num('softStreak', base.softStreak),
    modelCooldowns: obj('modelCooldowns', base.modelCooldowns),
    nextChatSlotAt: num('nextChatSlotAt', base.nextChatSlotAt),
    breakerUntil: num('breakerUntil', base.breakerUntil),
    retryCount: num('retryCount', base.retryCount),
    fails: num('fails', base.fails),
    degradeUntil: num('degradeUntil', base.degradeUntil),
    consecutiveFails: num('consecutiveFails', base.consecutiveFails),
    sessionDeadFails: num('sessionDeadFails', base.sessionDeadFails),
    successCount: num('successCount', base.successCount),
    errTotal: num('errTotal', base.errTotal),
    lastSuccess: num('lastSuccess', base.lastSuccess),
    lastErr: num('lastErr', base.lastErr),
    lastCheckinDay: str('lastCheckinDay', base.lastCheckinDay),
    lastRefreshAt: num('lastRefreshAt', base.lastRefreshAt),
    lastRefreshError: str('lastRefreshError', base.lastRefreshError),
    lastRefreshErrorAt: num('lastRefreshErrorAt', base.lastRefreshErrorAt),
    tokenUsage: obj('tokenUsage', base.tokenUsage),
    modelCosts: obj('modelCosts', base.modelCosts),
    credits: num('credits', base.credits),
    creditsExpiring: num('creditsExpiring', base.creditsExpiring),
    creditsEarliestExpiry: num('creditsEarliestExpiry', base.creditsEarliestExpiry),
  }
}

/** 该时刻是否仍在未来（`0` = 无，恒为 false）。 */
export function isActive(deadline: number, now: number): boolean {
  return deadline > 0 && now < deadline
}

/**
 * 账号当前是否可选。
 *
 * ⚠️ 这是**并列或门**，不是加权叠加：任一维度未到期即不可选。
 * 因此天然「取最远者」，无需显式比较三个截止时间的长短。
 */
export function healthy(state: AccountState, now: number): boolean {
  if (state.disabled) return false
  if (isActive(state.until, now)) return false
  if (isActive(state.breakerUntil, now)) return false
  if (isActive(state.degradeUntil, now)) return false
  return true
}

/**
 * 该模型的独立冷却是否已清（无冷却、已过期、或仅审计条目）。
 *
 * 与 `healthyForModel` 的模型冷却部分同一判据，抽出来供 `pick()` 的
 * force-model 旁路复用（强制直达只绕过 529 熔断器，模型冷却照常拦）。
 */
export function modelCooldownClear(state: AccountState, model: string, now: number): boolean {
  if (model === '') return true
  const mc = state.modelCooldowns[model]
  if (mc === undefined) return true
  // ⚠️ 审计条目不参与判定，否则会误伤选号。
  if (mc.auditOnly) return true
  return !isActive(mc.until, now)
}

/**
 * 该账号对指定模型是否可用。
 *
 * 只有**该模型的**冷却未过期才拦截；其他模型的冷却不影响本模型 ——
 * 这正是「6004 不该罚整个账号」的实现。
 */
export function healthyForModel(state: AccountState, now: number, model: string): boolean {
  if (!healthy(state, now)) return false
  if (model === '') return true
  // rp.50: 529 熔断器打开时该模型不可选（半开时允许一次探测，由 pick() 把关）。
  if (isModelBreakerOpen(state, model, now)) return false
  return modelCooldownClear(state, model, now)
}

/**
 * 是否处于「6004 模型级软冷却」形态：账号本身健康，但存在某模型的独立冷却。
 *
 * 此形态下账号**仅对限流中的模型不可用**，其他模型仍可选。
 * 供 `/healthz` 探活与选号共用，保证两者口径一致（Go 侧 issue #31 的教训）。
 */
export function modelExempt(state: AccountState, now: number): boolean {
  if (state.disabled) return false
  if (isActive(state.until, now)) return false
  if (isActive(state.degradeUntil, now)) return false
  if (isActive(state.breakerUntil, now)) return false
  for (const mc of Object.values(state.modelCooldowns)) {
    if (!mc.auditOnly && mc.until > 0) return true
  }
  return false
}

/**
 * 清理已过期的模型冷却与陈旧成本账本（惰性剪枝）。
 *
 * ⚠️ 必须**在每次读取前**调用，否则过期条目会一直留在表里，
 * 让 `modelExempt` 误报「有模型在冷却」。
 */
export function pruneExpired(state: AccountState, now: number, costTtlMs: number): boolean {
  let changed = false

  for (const [model, mc] of Object.entries(state.modelCooldowns)) {
    if (mc.until > 0 && now >= mc.until) {
      delete state.modelCooldowns[model]
      changed = true
    }
  }

  // rp.50: 已关闭（从未打开、且窗口内无过载计数）的熔断器条目可删；
  // 打开过、或窗口内有计数的留着（下一次过载要接着数，半开要等探测）。
  for (const [model, b] of Object.entries(state.modelBreakers)) {
    if (b.openedUntil === 0 && b.failures === 0) {
      delete state.modelBreakers[model]
      changed = true
    }
  }

  for (const [model, cost] of Object.entries(state.modelCosts)) {
    if (cost.lastSeen <= 0 || now - cost.lastSeen > costTtlMs) {
      delete state.modelCosts[model]
      changed = true
    }
  }

  return changed
}

/** 软冷却（限流）指数退避的基数：60s。2026-11-12 前是 10 分钟 —— 一次限流就让账号 10 分钟不可用，两号齐限流 = 停服 10 分钟；LiteLLM 同类冷却只用 5–60s。 */
export const SOFT_COOLDOWN_BASE_MS = 60_000
/** 软冷却指数退避的封顶：10 分钟。2026-11-12 前是 2h。 */
export const SOFT_COOLDOWN_CAP_MS = 600_000

/**
 * 软冷却退避时长（ms）：指数退避 + 全抖动（AWS full jitter）。
 *
 * `min(基数 × 2^(streak-1), 封顶)` 再乘一个 [0, 1) 的随机数
 * （Cockatiel / AWS 推荐的 decorrelated/full jitter 做法）：
 * 两个号同时被限流时不会在同一时刻一起恢复、一起撞墙。
 * `random` 显式注入（生产传 `Math.random`），单测可传固定值。
 *
 * ⚠️ 抖动可能摇到接近 0 —— 这是故意的：一次限流后账号本来就该很快回来；
 * 若上游还在限流，下一次失败会把 `streak` 推高、退避翻倍，自我纠正。
 */
export function computeSoftBackoffMs(streak: number, random: () => number): number {
  const ceiling = Math.min(SOFT_COOLDOWN_BASE_MS * 2 ** Math.max(0, streak - 1), SOFT_COOLDOWN_CAP_MS)
  return Math.floor(random() * ceiling)
}

/**
 * pacing 预约计算（纯函数；`acquireChatSlot` 的算术部分）。
 *
 * - 上次预约的时刻已过 ⇒ 立即发（`waitMs = 0`），并把下一时刻推到 `now + 间隔`；
 * - 上次预约还在未来 ⇒ 等到那个时刻再发（`waitMs = 下一时刻 - now`），
 *   并把再下一时刻往后推一个间隔。
 *
 * 于是同一账号的请求被串成「至少隔 `minIntervalMs`」的一列：
 * 3 个并发请求在同一毫秒进来，分别等 0 / 间隔 / 2×间隔。
 */
export function computePacingSlot(
  nextSlotAt: number,
  now: number,
  minIntervalMs: number,
): { waitMs: number; nextSlotAt: number } {
  const startAt = Math.max(now, nextSlotAt)
  return { waitMs: startAt - now, nextSlotAt: startAt + minIntervalMs }
}
