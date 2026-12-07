/**
 * D 批运营功能：纯函数层（不碰存储、不碰网络，便于单测）。
 *
 * 对照 new-api / one-api 的运营机制（见 `学习笔记-new-api.md` §2）：
 * 渠道靠 `abilities` 表（分组 + 模型 + 渠道 + 优先级 + 权重）选路，
 * 令牌靠 `tokens` 表（过期 / 剩余额度 / 模型白名单 / 分组）鉴权，
 * 计费靠 `pricing`（模型倍率 × 补全倍率 × 分组倍率）+ 预扣费 + 终态结算。
 *
 * 本地网关是「账号池 + 子密钥」形态，没有用户钱包，故本批只做最小闭环：
 * 令牌分组与过期、渠道分组与权重、失败自动禁用、兑换码、按量计费倍率、
 * 简单限速。每一项的**存储**在 `pool/account-pool.ts`（复用现有 `casKv`
 * 模式），**接线**在 `gateway/authz.ts` / `gateway/server.ts` /
 * `src/index.ts`（复用现有 `/admin/*` 接口形态）。
 *
 * ## 与 new-api 口径不同的地方（第一版取舍，见 `改动说明.md` D 批）
 *
 * - 权重：new-api 是 `weight + 10` 加权随机（+10 保底权重为 0 的渠道）。
 *   这里「未配 = 均分」（缺失的权重按 1 算），显式 `0` = 不选 ——
 *   因为本地权重是管理员显式配的，`0` 应当能表达「先别用这家」。
 * - 自动禁用：new-api 全局开关**默认关**、缺省只禁 401。这里默认**开**、
 *   401/403/429/5xx 都计数（任务书口径），但保留 `autoBanEnabled` 总开关。
 * - 兑换码入账：本地没有用户钱包，额度记到目标子密钥的 `maxTokens`
 *   上限上（见 `pool.redeemCode`）；`maxTokens = 0`（不限）的密钥兑了也记账，
 *   但上限不变（本来就不限）。
 * - 计费倍率：只做「结算时按倍率折算进子密钥用量」，不做预扣费/终态结算
 *   （本地没有钱包余额可冻结，预扣费无处可扣）。
 * - 限速：固定窗口（每分钟）+ 每 KEY 一行 KV，不是 new-api 的令牌桶。
 */

/** 自动禁用默认阈值：连续失败几次停用（new-api 的 `ChannelDisableThreshold` 同款量级）。 */
export const DEFAULT_AUTO_BAN_THRESHOLD = 5

/** 限速窗口（毫秒）：固定 1 分钟窗口。 */
export const RATE_LIMIT_WINDOW_MS = 60_000

// ─────────────────────────── 运营配置 ───────────────────────────

/** 运营配置（存在 KV `ops:config`，见 `pool.getOpsConfig / setOpsConfig`）。 */
export interface OpsConfig {
  /** 自动禁用总开关（默认开；关了则任何失败都不自动禁用）。 */
  autoBanEnabled: boolean
  /** 自动禁用阈值：账号连续上游失败几次后停用（默认 5）。 */
  autoBanThreshold: number
  /** 模型倍率表：模型名（完整 id 或裸名）→ 倍率（默认 1）。 */
  modelRatios: Record<string, number>
  /** 补全倍率：输出 token 相对输入 token 的倍率（默认 1）。 */
  defaultCompletionRatio: number
  /** 分组倍率表：分组名 → 倍率（默认 1）。 */
  groupRatios: Record<string, number>
  /** 渠道权重表：供应商 id → 权重（未配 = 均分；显式 0 = 不选）。 */
  channelWeights: Record<string, number>
  /** 渠道分组表：供应商 id → 分组名（未配 = 默认分组 `''`）。 */
  channelGroups: Record<string, string>
  // ── rp.45 回落开关分层（2026-11-24 网关全面升级）──
  /** 回落总开关：同模型换账号（轮转）是否允许（默认开；关了返回原失败 + `fallback_refused`）。 */
  fallbackModelHop: boolean
  /** 回落总开关：切备用供应商（故障转移）是否允许（默认开）。 */
  fallbackProviderHop: boolean
  /** 按供应商覆盖回落开关：供应商 id → `{ modelHop?, providerHop? }`（缺字段时继承全局）。 */
  fallbackProviderOverrides: Record<string, { modelHop?: boolean; providerHop?: boolean }>
  /** 按模型覆盖回落开关：完整模型 id（`provider/model`）或裸模型名 → 同上；最具体，优先于供应商覆盖。 */
  fallbackModelOverrides: Record<string, { modelHop?: boolean; providerHop?: boolean }>
  // ── rp.57 会话钉住开关 ──
  /** 会话钉住总开关（默认开；关了就不建钉住存储）。 */
  sessionPinEnabled: boolean
  /** 按子密钥分组覆盖会话钉住：分组名 → 是否钉住。 */
  sessionPinGroupOverrides: Record<string, boolean>
  // ── rp.56 上下文上限预检 ──
  /**
   * 模型上下文窗口表：完整模型 id（`provider/model`）或裸模型名 → 窗口 token 数。
   * 只用于发送前预检；没配的模型不预检（行为与原来一致）。数值由管理员按上游
   * `/v1/models` 下发的 `contextWindow` 填（网关不在热路径上为每次请求拉目录）。
   */
  modelContextWindows: Record<string, number>
  /**
   * 模型别名表（gw.38）：公开别名 → 真实模型。
   *
   * 键可以是完整 id（`buddy/glm-5.3-flash`）或裸名（`fast`）；
   * 客户端只看到别名，后台映射到真实部署，换部署不用改客户端。
   * 值写真实模型 id（可带 `provider/` 前缀）；空串的目标会被规范化丢掉。
   * 未配时行为不变（`resolveModelAlias` 原样返回）。
   */
  modelAliases: Record<string, string>
}

/** 默认运营配置。 */
export function defaultOpsConfig(): OpsConfig {
  return {
    autoBanEnabled: true,
    autoBanThreshold: DEFAULT_AUTO_BAN_THRESHOLD,
    modelRatios: {},
    defaultCompletionRatio: 1,
    groupRatios: {},
    channelWeights: {},
    channelGroups: {},
    fallbackModelHop: true,
    fallbackProviderHop: true,
    fallbackProviderOverrides: {},
    fallbackModelOverrides: {},
    sessionPinEnabled: true,
    sessionPinGroupOverrides: {},
    modelContextWindows: {},
    modelAliases: {},
  }
}

/** 规范化运营配置（读库时用；字段缺失/损坏时回落到安全默认）。 */
export function normalizeOpsConfig(raw: unknown): OpsConfig {
  const d = defaultOpsConfig()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return d
  const o = raw as Record<string, unknown>
  const num = (v: unknown, fallback: number): number => {
    const n = typeof v === 'number' ? v : Number(v)
    return Number.isFinite(n) && n > 0 ? n : fallback
  }
  const ratioMap = (v: unknown): Record<string, number> => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return {}
    const out: Record<string, number> = {}
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      const n = typeof val === 'number' ? val : Number(val)
      if (k !== '' && Number.isFinite(n) && n >= 0) out[k] = n
    }
    return out
  }
  const strMap = (v: unknown): Record<string, string> => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return {}
    const out: Record<string, string> = {}
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (k !== '' && typeof val === 'string') out[k] = val
    }
    return out
  }
  const boolMap = (v: unknown): Record<string, boolean> => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return {}
    const out: Record<string, boolean> = {}
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (k !== '' && typeof val === 'boolean') out[k] = val
    }
    return out
  }
  // 回落开关覆盖表：只认布尔字段，其余丢弃（损坏的覆盖不能悄悄关掉回落）。
  const hopMap = (v: unknown): Record<string, { modelHop?: boolean; providerHop?: boolean }> => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return {}
    const out: Record<string, { modelHop?: boolean; providerHop?: boolean }> = {}
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (k === '' || val === null || typeof val !== 'object' || Array.isArray(val)) continue
      const o = val as Record<string, unknown>
      const entry: { modelHop?: boolean; providerHop?: boolean } = {}
      if (typeof o.modelHop === 'boolean') entry.modelHop = o.modelHop
      if (typeof o.providerHop === 'boolean') entry.providerHop = o.providerHop
      if (entry.modelHop !== undefined || entry.providerHop !== undefined) out[k] = entry
    }
    return out
  }
  const windowMap = (v: unknown): Record<string, number> => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return {}
    const out: Record<string, number> = {}
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      const n = typeof val === 'number' ? val : Number(val)
      if (k !== '' && Number.isFinite(n) && n > 0) out[k] = Math.floor(n)
    }
    return out
  }
  return {
    autoBanEnabled: typeof o.autoBanEnabled === 'boolean' ? o.autoBanEnabled : d.autoBanEnabled,
    autoBanThreshold: num(o.autoBanThreshold, d.autoBanThreshold),
    modelRatios: ratioMap(o.modelRatios),
    defaultCompletionRatio: num(o.defaultCompletionRatio, d.defaultCompletionRatio),
    groupRatios: ratioMap(o.groupRatios),
    channelWeights: ratioMap(o.channelWeights),
    channelGroups: strMap(o.channelGroups),
    fallbackModelHop: typeof o.fallbackModelHop === 'boolean' ? o.fallbackModelHop : d.fallbackModelHop,
    fallbackProviderHop:
      typeof o.fallbackProviderHop === 'boolean' ? o.fallbackProviderHop : d.fallbackProviderHop,
    fallbackProviderOverrides: hopMap(o.fallbackProviderOverrides),
    fallbackModelOverrides: hopMap(o.fallbackModelOverrides),
    sessionPinEnabled: typeof o.sessionPinEnabled === 'boolean' ? o.sessionPinEnabled : d.sessionPinEnabled,
    sessionPinGroupOverrides: boolMap(o.sessionPinGroupOverrides),
    modelContextWindows: windowMap(o.modelContextWindows),
    // gw.38：别名目标空串 / 空白串丢弃（否则「别名 → 空」会让模型名变空串）。
    modelAliases: Object.fromEntries(
      Object.entries(strMap(o.modelAliases)).filter(([, v]) => v.trim() !== ''),
    ),
  }
}

/**
 * 公开别名 → 真实模型（gw.38，**纯函数**）。
 *
 * 匹配顺序：完整 id 精确命中 → 裸名命中（`buddy/fast` 的 `fast` 也算）；
 * 都不命中原样返回。**只解析一层**（不追链）：`a → b → c` 只走到 `b`，
 * 避免别名环把请求打死循环；自指（`a → a`）也原样返回。
 */
export function resolveModelAlias(requested: string, config: OpsConfig): string {
  const aliases = config.modelAliases
  if (requested === '') return requested
  const direct = aliases[requested]
  if (typeof direct === 'string' && direct.trim() !== '' && direct !== requested) return direct
  const bare = requested.includes('/') ? requested.slice(requested.indexOf('/') + 1) : requested
  if (bare !== requested) {
    const byBare = aliases[bare]
    if (typeof byBare === 'string' && byBare.trim() !== '' && byBare !== requested) return byBare
  }
  return requested
}

// ─────────────────────────── 加权随机 ───────────────────────────

/**
 * 加权随机抽一个下标（纯函数，便于单测）。
 *
 * - 权重 `<= 0` 的项不参与（显式 `0` = 不选）；
 * - 全部权重都 `<= 0` 时退回**均分**（而不是返回 -1 —— 调用方拿到 -1
 *   只能报错，而「都没配权重」时均分才符合直觉）；
 * - `rand` 是 `[0, 1)` 的随机数（调用方传 `Math.random`，单测传定值）。
 *
 * ⚠️ 与 new-api 的 `weight + 10` 不同：那里权重 `0` 是「未配」的意思，
 * 需 +10 保底；这里未配的权重调用方已按 1 补齐（见 `weightOf` 的用法），
 * 故 `0` 只表示显式不选，不需要保底。
 */
export function weightedPickIndex(weights: readonly number[], rand: number): number {
  if (weights.length === 0) return -1
  let total = 0
  for (const w of weights) if (w > 0) total += w
  // 全是 0/负数 → 均分
  if (total <= 0) return Math.min(weights.length - 1, Math.floor(rand * weights.length))
  let roll = rand * total
  for (let i = 0; i < weights.length; i += 1) {
    const w = weights[i] ?? 0
    if (w <= 0) continue
    roll -= w
    if (roll <= 0) return i
  }
  // 浮点误差兜底：取最后一个正权重项
  for (let i = weights.length - 1; i >= 0; i -= 1) {
    if ((weights[i] ?? 0) > 0) return i
  }
  return weights.length - 1
}

/**
 * 按权重排一次序（不放回地反复加权抽取），用于故障转移的候选顺序。
 *
 * 权重 `<= 0` 的项排到最后（仍保留 —— 故障转移时「权重 0 的备用」
 * 总比「没有备用」强；且调用方可能在它之前就成功了）。
 */
export function weightedOrder<T>(items: readonly T[], weightOf: (item: T) => number, rand: () => number): T[] {
  const rest = [...items]
  const out: T[] = []
  while (rest.length > 0) {
    const idx = weightedPickIndex(rest.map(weightOf), rand())
    if (idx < 0) break
    const [picked] = rest.splice(idx, 1)
    if (picked !== undefined) out.push(picked)
  }
  return out
}

// ─────────────────────────── 失败自动禁用 ───────────────────────────

/**
 * 这次失败是否计入自动禁用。
 *
 * 只对**上游错误**计数：401/403/429/5xx。本地错误（请求体非法、网络抖动、
 * 客户端取消等）不禁用 —— 请求根本没到上游，禁账号是错杀
 * （new-api `ShouldDisableChannel` 同款纪律：`local` 来源不禁用）。
 *
 * @param status - 上游 HTTP 状态（本地错误传 0 或 `isLocalError: true`）。
 * @param isLocalError - 是否本地错误（没打到上游）。
 */
export function isAutoBanError(status: number, isLocalError: boolean): boolean {
  if (isLocalError) return false
  return status === 401 || status === 403 || status === 429 || status >= 500
}

/** 自动禁用判定：连续失败次数是否达到阈值。 */
export function shouldAutoBan(consecutiveFails: number, threshold: number): boolean {
  return threshold > 0 && consecutiveFails >= threshold
}

// ─────────────────────────── 计费倍率 ───────────────────────────

/**
 * 查某次请求的倍率（模型倍率 + 分组倍率）。
 *
 * 模型倍率先查完整 id（`buddy/glm-5.3-flash`），再查裸名
 * （`glm-5.3-flash`，与 `store/apikeys.ts` 的模型白名单同款口径）；
 * 都查不到按 1。分组倍率按令牌分组查，查不到按 1。
 */
export function resolveRatios(input: {
  model: string
  group: string
  config: OpsConfig
}): { modelRatio: number; completionRatio: number; groupRatio: number } {
  const { model, group, config } = input
  const bare = model.includes('/') ? model.slice(model.indexOf('/') + 1) : model
  const modelRatio = config.modelRatios[model] ?? config.modelRatios[bare] ?? 1
  const groupRatio = group === '' ? 1 : (config.groupRatios[group] ?? 1)
  return { modelRatio, completionRatio: config.defaultCompletionRatio, groupRatio }
}

/**
 * 按倍率折算 token（new-api `service/text_quota.go` 的公式最小版）。
 *
 * ```
 * billedInput  = input  × ModelRatio × GroupRatio
 * billedOutput = output × ModelRatio × CompletionRatio × GroupRatio
 * ```
 *
 * ⚠️ 只折算进**子密钥用量**（`adjustApiKeyTokens` 记的数），用量环
 * （`usage.ts`）仍记原始 token —— 前者是「扣费口径」，后者是「观测口径」，
 * 混在一起会让面板上的 token 数与上游对不上。
 */
export function billedTokens(input: {
  input: number
  output: number
  modelRatio: number
  completionRatio: number
  groupRatio: number
}): { billedInput: number; billedOutput: number } {
  const billedInput = Math.round(input.input * input.modelRatio * input.groupRatio)
  const billedOutput = Math.round(
    input.output * input.modelRatio * input.completionRatio * input.groupRatio,
  )
  return { billedInput, billedOutput }
}

// ─────────────────────────── 兑换码 ───────────────────────────

/** 一张兑换码的记录。 */
export interface RedemptionCode {
  /** 稳定 id。 */
  id: string
  /** 兑换码本身（32 位字符，唯一）。⚠️ 明文即凭证，只在创建响应里返回一次。 */
  code: string
  /** 管理员起的名字（便于辨认用途）。 */
  name: string
  /** 面值：可兑换的 token 数（记到目标子密钥的 `maxTokens` 上限上）。 */
  quota: number
  /** 总可兑次数（默认 1）。 */
  usesTotal: number
  /** 剩余可兑次数。 */
  usesLeft: number
  /** 状态：`active` 可用 / `disabled` 已禁用 / `used` 已兑完。 */
  status: 'active' | 'disabled' | 'used'
  /** 创建时刻（epoch ms）。 */
  createdAt: number
  /** 过期时刻（epoch ms）。`0` = 永不过期。 */
  expiresAt: number
  /** 已兑换记录（谁兑的、何时）。 */
  redeemedBy: Array<{ keyId: string; at: number }>
}

/** 生成兑换码明文：32 个 `[A-Za-z0-9]` 字符（约 190 bit 熵，与 new-api 的 `char(32)` 同长）。 */
export function generateRedemptionCode(): string {
  const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  let out = ''
  for (let i = 0; i < 32; i += 1) out += ALPHABET[(bytes[i] ?? 0) % ALPHABET.length]
  return out
}

/** 生成一个用于内部定位的稳定 id。 */
export function newRedemptionId(): string {
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** 规范化一张兑换码记录（读库时用；字段缺失/损坏时回落到安全默认）。 */
export function normalizeRedemption(raw: unknown): RedemptionCode | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  if (typeof o.id !== 'string' || o.id === '' || typeof o.code !== 'string' || o.code === '') {
    return undefined
  }
  const num = (v: unknown, fallback: number): number => {
    const n = typeof v === 'number' ? v : Number(v)
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
  }
  const status = o.status === 'disabled' || o.status === 'used' ? o.status : 'active'
  const usesTotalRaw = num(o.usesTotal, 1)
  const usesTotal = usesTotalRaw === 0 ? 1 : usesTotalRaw
  // ⚠️ `usesLeft` 缺失时默认等于 `usesTotal`（修复后的值）——
  // 不能默认 0，否则一张「没写 usesLeft」的新码会被判成已兑完。
  const usesLeft = Math.min(num(o.usesLeft, usesTotal), usesTotal)
  return {
    id: o.id,
    code: o.code,
    name: typeof o.name === 'string' ? o.name : '',
    quota: num(o.quota, 0),
    usesTotal,
    usesLeft,
    status: usesLeft === 0 && status === 'active' ? 'used' : status,
    createdAt: num(o.createdAt, 0),
    expiresAt: num(o.expiresAt, 0),
    redeemedBy: Array.isArray(o.redeemedBy)
      ? (o.redeemedBy as unknown[])
          .filter(
            (x): x is { keyId: string; at: number } =>
              x !== null && typeof x === 'object' && typeof (x as { keyId?: unknown }).keyId === 'string',
          )
          .map((x) => ({ keyId: x.keyId, at: typeof x.at === 'number' ? x.at : 0 }))
      : [],
  }
}

/** 兑换码视图（面板/管理接口用，**含 code 明文** —— 只有创建响应才应返回它，列表接口由调用方剥掉）。 */
export function toRedemptionView(code: RedemptionCode): Omit<RedemptionCode, 'code'> & { code?: string } {
  const { code: _code, ...rest } = code
  return rest
}

/** 核销结果。 */
export type RedeemOutcome =
  | { ok: true; record: RedemptionCode; quota: number }
  | { ok: false; reason: 'not_found' | 'disabled' | 'used' | 'expired' | 'exhausted'; message: string }

/**
 * 在一张码表里核销一张码（**纯函数**，CAS 由调用方包在 `casKv` 里做）。
 *
 * 校验顺序与 new-api `model/redemption.go:Redeem` 一致：
 * 码不存在 → 已禁用 → 已兑完/次数用完 → 已过期 → 翻转状态并记账。
 *
 * ⚠️ 调用方必须把返回的 `records` 整个写回（CAS 写回整张表），
 * 只写「成功翻转后的那一张」会丢并发更新 —— 这正是 CAS 要防的
 * 「同一码被兑多次」。
 */
export function redeemInList(
  records: RedemptionCode[],
  code: string,
  keyId: string,
  now: number,
): { outcome: RedeemOutcome; records: RedemptionCode[] } {
  const idx = records.findIndex((r) => r.code === code)
  if (idx < 0) {
    return {
      outcome: { ok: false, reason: 'not_found', message: '兑换码不存在' },
      records,
    }
  }
  const rec = records[idx]!
  if (rec.status === 'disabled') {
    return { outcome: { ok: false, reason: 'disabled', message: '兑换码已被禁用' }, records }
  }
  if (rec.status === 'used' || rec.usesLeft <= 0) {
    return { outcome: { ok: false, reason: 'used', message: '兑换码已被兑完' }, records }
  }
  if (rec.expiresAt > 0 && now >= rec.expiresAt) {
    return { outcome: { ok: false, reason: 'expired', message: '兑换码已过期' }, records }
  }
  const next: RedemptionCode = {
    ...rec,
    usesLeft: rec.usesLeft - 1,
    status: rec.usesLeft - 1 === 0 ? 'used' : 'active',
    redeemedBy: [...rec.redeemedBy, { keyId, at: now }],
  }
  const nextRecords = [...records]
  nextRecords[idx] = next
  return { outcome: { ok: true, record: next, quota: next.quota }, records: nextRecords }
}

// ─────────────────────────── 简单限速 ───────────────────────────

/** 某把 KEY 的分钟桶（存在 KV `ratelimit:<keyId>`，一 KEY 一行）。 */
export interface RateLimitBucket {
  /** 本窗口起点（epoch ms）。 */
  windowStart: number
  /** 窗口内已计请求数。 */
  count: number
}

/**
 * 固定窗口限速判定（纯函数，写回由调用方包在 `casKv` 里做）。
 *
 * - `limitPerMin <= 0` = 不限速（`0` = 不限，与 `ApiKeyLimits.maxRequests` 同款约定）；
 * - 窗口是「从窗口起点起 60 秒」的固定窗口（不是滑动窗口 ——
 *   第一版粗粒度，见 `改动说明.md` D 批）；
 * - 返回的新桶由调用方写回：**即使被拒也要写回**（否则被拒的请求不计数，
 *   攻击者可以一直试到窗口翻过去）。
 */
export function checkMinuteBucket(
  bucket: RateLimitBucket | undefined,
  limitPerMin: number,
  now: number,
): { allowed: boolean; bucket: RateLimitBucket; remaining: number } {
  if (limitPerMin <= 0) {
    return {
      allowed: true,
      bucket: bucket ?? { windowStart: now, count: 0 },
      remaining: -1,
    }
  }
  const current = bucket ?? { windowStart: now, count: 0 }
  // 窗口已过 → 开新窗口（这次请求计为第 1 次）
  if (now - current.windowStart >= RATE_LIMIT_WINDOW_MS) {
    return { allowed: true, bucket: { windowStart: now, count: 1 }, remaining: limitPerMin - 1 }
  }
  const next = { windowStart: current.windowStart, count: current.count + 1 }
  if (next.count > limitPerMin) {
    return { allowed: false, bucket: next, remaining: 0 }
  }
  return { allowed: true, bucket: next, remaining: limitPerMin - next.count }
}
