/**
 * 路由策略、级联回落与复合组路由（gw.01 / gw.03-09 / gw.18 / gw.124-126）。
 *
 * ## 定位
 *
 * 本模块只放**纯函数**：不读存储、不发请求、不碰 `pick()` 的过滤顺序。
 * 有状态的部分（轮询计数、上次成功）由调用方（`AccountPool` / `server.ts`）
 * 以进程内 Map 持有，本模块只收一个显式入参。
 *
 * ## 未配置 = 现在的行为
 *
 * 全部入口都以「没配」为默认：`RoutingConfig` 为空时 `selectByStrategy`
 * 返回「不干预」；级联 `tiers` 全空时 `applyTierCascade` 原样返回；
 * 复合组只在密钥绑了组名时才进。于是现有密钥与账号不受任何影响。
 */

import type { AccountState } from '../pool/state.js'

// ─────────────────────────── 路由策略（gw.03-09） ───────────────────────────

/**
 * 路由策略名（gw.03-09 的 OmniRoute 策略表）。
 *
 * - `default` = 现在的行为（积分加权随机 + 会话粘性 + 防惊群摊开），不是一种新策略；
 * - `priority`（gw.03）：按 `order` 顺序排队，先把第一个目标用完再走下一个；
 * - `fill-first`（gw.04）：把每个目标的额度彻底填满再换下一个（额度 = `credits`）；
 * - `weighted`（gw.05）：按权重加权随机；
 * - `round-robin`（gw.06）：按顺序循环；
 * - `random`（gw.06）：均匀随机且去重（最近刚选过的优先排除，见 `skipSpread=false` 的复用）；
 * - `strict-random`（gw.06）：均匀随机且不去重；
 * - `p2c`（gw.07）：随机抽两个，取较闲的那个；
 * - `least-used`（gw.07）：直接挑累计用量最低的目标；
 * - `cheapest`（gw.08）：按实时成本挑最便宜的目标；
 * - `headroom`（gw.09）：挑剩余额度（`credits`）最多的目标；
 * - `quota-weighted`（gw.09）：先跳过用完的账号，再按剩余配额加权抽取。
 */
export type RoutingStrategy =
  | 'default'
  | 'priority'
  | 'fill-first'
  | 'weighted'
  | 'round-robin'
  | 'random'
  | 'strict-random'
  | 'p2c'
  | 'least-used'
  | 'cheapest'
  | 'headroom'
  | 'quota-weighted'

export const ROUTING_STRATEGIES: ReadonlySet<string> = new Set([
  'default', 'priority', 'fill-first', 'weighted', 'round-robin', 'random',
  'strict-random', 'p2c', 'least-used', 'cheapest', 'headroom', 'quota-weighted',
])

export function isRoutingStrategy(value: unknown): value is RoutingStrategy {
  return typeof value === 'string' && ROUTING_STRATEGIES.has(value)
}

/**
 * 一份路由配置（按供应商或按密钥配；两处都用同一形状）。
 *
 * - `order`：`priority` / `fill-first` 用的账号 UID 顺序表；不在表里的候选排在后面、保持原顺序。
 * - `weights`：`weighted` 用的每账号权重（UID → 权重）；没写的按账号自身的 `weight`、再没写的按 1。
 * - `costs`：`cheapest` 用的静态价目（`provider` 或 `provider/model` → 每 1k token 成本）；
 *   账号上已有的实测账本（`modelCosts[model].per1k`）优先于这张表。
 */
export interface RoutingConfig {
  strategy?: RoutingStrategy
  order?: string[]
  weights?: Record<string, number>
  costs?: Record<string, number>
}

/** 规范化一份路由配置（形状不对返回 undefined = 未配置）。 */
export function normalizeRoutingConfig(raw: unknown): RoutingConfig | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const strategy = isRoutingStrategy(o.strategy) ? o.strategy : undefined
  const order = Array.isArray(o.order)
    ? o.order.filter((x): x is string => typeof x === 'string' && x !== '')
    : undefined
  const numMap = (v: unknown): Record<string, number> | undefined => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined
    const out: Record<string, number> = {}
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (typeof val === 'number' && Number.isFinite(val) && val >= 0) out[k] = val
    }
    return Object.keys(out).length > 0 ? out : undefined
  }
  const weights = numMap(o.weights)
  const costs = numMap(o.costs)
  if (strategy === undefined && order === undefined && weights === undefined && costs === undefined) {
    return undefined
  }
  return {
    ...(strategy !== undefined ? { strategy } : {}),
    ...(order !== undefined ? { order } : {}),
    ...(weights !== undefined ? { weights } : {}),
    ...(costs !== undefined ? { costs } : {}),
  }
}

/** 策略的输入上下文（`random` 显式注入，单测可传固定值）。 */
export interface StrategyContext {
  /** 目标模型（`cheapest` 查 `modelCosts` 用）。 */
  model: string
  /** 随机源（生产传 `Math.random`）。 */
  random: () => number
  /**
   * 轮询序号（`round-robin` 专用，由调用方维护并递增）。
   * 不传时 `round-robin` 退化成按 `order` / 原顺序取第一个。
   */
  roundRobinIndex?: number
}

/** 策略的输出（二选一：定出胜者，或给出每账号权重）。 */
export interface StrategyOutcome {
  /**
   * 定死的胜者（`priority` / `fill-first` / `round-robin` / `p2c` /
   * `least-used` / `cheapest` / `headroom`）。
   * 有胜者时调用方把候选集收成 `[winner]` 再走原有的
   * `preferred` → `spread` → 加权随机（它们对单元素集是 no-op）。
   */
  winner?: AccountState
  /** 每账号权重（`weighted` / `random` / `strict-random` / `quota-weighted`）。 */
  weightsByUid?: Map<string, number>
  /**
   * `strict-random` 专用：跳过防惊群的 spread 排除（gw.06「随机且不去重」）。
   * 其余策略不置位，沿用原有的 spread 逻辑。
   */
  skipSpread?: boolean
}

/** 账号的累计用量（`p2c` / `least-used` 的「闲」以它衡量：进程外可持久、无需在途计数）。 */
export function accountLoad(state: AccountState): number {
  return Math.max(0, state.tokenUsage.input) + Math.max(0, state.tokenUsage.output)
}

/**
 * 某账号对某模型的单位成本（每 1k token）。
 *
 * 优先用账号自己的实测账本（`modelCosts`，键可能是裸模型名或 `provider/model`），
 * 其次用配置里的静态价目（先 `provider/model` 再 `provider`），
 * 都查不到返回 `Infinity`（`cheapest` 里排最后，绝不因「未知」被当成免费）。
 */
export function accountCostForModel(
  state: AccountState,
  model: string,
  costs?: Record<string, number>,
): number {
  const bare = model.includes('/') ? model.slice(model.indexOf('/') + 1) : model
  const full = `${state.provider}/${bare}`
  for (const key of [model, bare, full]) {
    const entry = state.modelCosts[key]
    if (entry !== undefined && Number.isFinite(entry.per1k) && entry.per1k >= 0) return entry.per1k
  }
  if (costs !== undefined) {
    for (const key of [full, `${state.provider}/${model}`, state.provider]) {
      const v = costs[key]
      if (v !== undefined) return v
    }
  }
  return Infinity
}

/** 按 `order` 排候选（在表里的按表序，不在表里的保持原顺序排在后面）。 */
function orderCandidates(candidates: readonly AccountState[], order: readonly string[]): AccountState[] {
  const rank = new Map(order.map((uid, i) => [uid, i] as const))
  return [...candidates].sort((a, b) => {
    const ra = rank.get(a.uid) ?? Infinity
    const rb = rank.get(b.uid) ?? Infinity
    return ra === rb ? 0 : ra - rb
  })
}

/**
 * 对候选集应用路由策略（纯函数）。
 *
 * ⚠️ 调用方保证：`candidates` 已过健康过滤与分组/直连账号过滤、
 * 且非空；本函数**不**做任何过滤，只做「挑谁」。
 * 未配置（`strategy` 缺失或 `default`）返回 `{}` = 不干预。
 */
export function selectByStrategy(
  candidates: readonly AccountState[],
  config: RoutingConfig | undefined,
  ctx: StrategyContext,
): StrategyOutcome {
  const strategy = config?.strategy
  if (strategy === undefined || strategy === 'default' || candidates.length === 0) return {}
  const ordered = config?.order !== undefined && config.order.length > 0
    ? orderCandidates(candidates, config.order)
    : [...candidates]

  switch (strategy) {
    case 'priority': {
      // gw.03：按目标顺序排队，先把第一个用完再走下一个。
      // 「用完」由上游健康过滤在 pick() 之前已处理 —— 能进候选集的就是可用的，
      // 故这里取顺序表里的第一个。
      return { winner: ordered[0] }
    }
    case 'fill-first': {
      // gw.04：把每个目标的额度彻底填满再换下一个。
      // 额度以 `credits` 衡量：先找顺序表里第一个还有剩余额度的，
      // 全用完了就回落到顺序表第一个（绝不因此报「无可用账号」）。
      return { winner: ordered.find((s) => s.credits > 0) ?? ordered[0] }
    }
    case 'weighted': {
      // gw.05：按权重加权随机。配置权重 > 账号自身 weight > 1。
      const weights = new Map<string, number>()
      for (const s of candidates) {
        const w = config?.weights?.[s.uid] ?? (s.weight > 0 ? s.weight : 1)
        weights.set(s.uid, w > 0 ? w : 1)
      }
      return { weightsByUid: weights }
    }
    case 'round-robin': {
      // gw.06：按顺序循环。序号由调用方维护（进程内计数，FC 多实例下是尽力而为）。
      const idx = ctx.roundRobinIndex ?? 0
      return { winner: ordered[((idx % ordered.length) + ordered.length) % ordered.length] }
    }
    case 'random': {
      // gw.06：均匀随机且去重 —— 权重全 1，spread 排除照常（最近刚选过的优先排除）。
      return { weightsByUid: new Map(candidates.map((s) => [s.uid, 1] as const)) }
    }
    case 'strict-random': {
      // gw.06：随机且不去重 —— 权重全 1，且跳过 spread 排除。
      return { weightsByUid: new Map(candidates.map((s) => [s.uid, 1] as const)), skipSpread: true }
    }
    case 'p2c': {
      // gw.07：随机抽两个，取较闲（累计用量少）的那个；只有一个候选时直接取它。
      if (candidates.length === 1) return { winner: candidates[0] }
      const i = Math.floor(ctx.random() * candidates.length)
      let j = Math.floor(ctx.random() * candidates.length)
      if (j === i) j = (j + 1) % candidates.length
      const a = candidates[i]!
      const b = candidates[j]!
      return { winner: accountLoad(a) <= accountLoad(b) ? a : b }
    }
    case 'least-used': {
      // gw.07：直接挑累计用量最低的目标（并列取顺序表里靠前的）。
      let best = ordered[0]!
      for (const s of ordered) {
        if (accountLoad(s) < accountLoad(best)) best = s
      }
      return { winner: best }
    }
    case 'cheapest': {
      // gw.08：按实时成本挑最便宜的目标（未知成本排最后）。
      let best = ordered[0]!
      let bestCost = accountCostForModel(best, ctx.model, config?.costs)
      for (const s of ordered) {
        const c = accountCostForModel(s, ctx.model, config?.costs)
        if (c < bestCost) {
          best = s
          bestCost = c
        }
      }
      return { winner: best }
    }
    case 'headroom': {
      // gw.09：挑剩余额度（`credits`）最多的目标。
      let best = ordered[0]!
      for (const s of ordered) {
        if (s.credits > best.credits) best = s
      }
      return { winner: best }
    }
    case 'quota-weighted': {
      // gw.09：先跳过用完的账号（`credits <= 0`），再按剩余配额加权抽取；
      // 全部用完时回落到全体候选（绝不因此报「无可用账号」），会话粘性照常钉住。
      const usable = candidates.filter((s) => s.credits > 0)
      const pool = usable.length > 0 ? usable : candidates
      const weights = new Map<string, number>()
      for (const s of pool) weights.set(s.uid, Math.max(1, s.credits))
      return { weightsByUid: weights }
    }
    default:
      return {}
  }
}

// ─────────────────────────── 四层级联回落（gw.18） ───────────────────────────

/**
 * 级联层级名（gw.18 的四层：订阅 → API 密钥 → 便宜 → 免费）。
 *
 * 本网关没有「按次计费的 API 密钥层」与「便宜层」对应的独立供应商：
 * 订阅层是已登录的订阅账号（buddy），免费层是每日免费额度（loomy、zcode）。
 * `api-key` 与 `cheap` 两层保留为空槽位 —— 管理员配了供应商进来才生效，
 * 不配时跳过，不影响任何现有路由。
 */
export type TierName = 'subscription' | 'api-key' | 'cheap' | 'free'

export const TIER_ORDER: readonly TierName[] = ['subscription', 'api-key', 'cheap', 'free']

/** 四层各自的供应商表（每层都是供应商 id 数组；空数组 = 该层未配置）。 */
export interface TierCascadeConfig {
  subscription?: string[]
  'api-key'?: string[]
  cheap?: string[]
  free?: string[]
}

/**
 * 推荐的默认分层（仅作文档与测试口径，不自动生效）：
 * 订阅层先吃 buddy，免费层 loomy、zcode 兜底；中间两层本网关暂无对应供应商。
 */
export const DEFAULT_TIER_CASCADE: TierCascadeConfig = {
  subscription: ['buddy'],
  'api-key': [],
  cheap: [],
  free: ['loomy', 'zcode'],
}

/** 某供应商落在第几层（未列入任何层返回 `TIER_ORDER.length` = 最后的「其它」层）。 */
export function tierIndexOfProvider(provider: string, tiers: TierCascadeConfig): number {
  for (let i = 0; i < TIER_ORDER.length; i += 1) {
    const list = tiers[TIER_ORDER[i]!]
    if (Array.isArray(list) && list.includes(provider)) return i
  }
  return TIER_ORDER.length
}

/** 四层里是否配了任何一层（全空 = 未配置，调用方按「不分层」处理）。 */
export function hasTierConfig(tiers: TierCascadeConfig | undefined): boolean {
  if (tiers === undefined) return false
  return TIER_ORDER.some((t) => Array.isArray(tiers[t]) && (tiers[t] as string[]).length > 0)
}

/** 规范化四层配置（只认字符串数组，其余丢掉）。 */
export function normalizeTierCascade(raw: unknown): TierCascadeConfig {
  const out: TierCascadeConfig = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  const o = raw as Record<string, unknown>
  for (const t of TIER_ORDER) {
    if (Array.isArray(o[t])) {
      const list = (o[t] as unknown[]).filter((x): x is string => typeof x === 'string' && x !== '')
      if (list.length > 0) out[t] = list
    }
  }
  return out
}

/**
 * 对候选做四层级联排序（稳定分区：层内保持原顺序）。
 *
 * 未配置（`hasTierConfig` 为 false）时原样返回 —— `auto` 的行为与现在一模一样。
 * 未列入任何层的供应商进最后的「其它」层：分层**只排序、不丢弃**，
 * 任何候选都不会因为没进分层表而消失。
 */
export function applyTierCascade<T extends { provider: string }>(
  candidates: readonly T[],
  tiers: TierCascadeConfig | undefined,
): T[] {
  if (!hasTierConfig(tiers)) return [...candidates]
  const withTier = candidates.map((c, i) => ({ c, tier: tierIndexOfProvider(c.provider, tiers!), i }))
  withTier.sort((a, b) => (a.tier === b.tier ? a.i - b.i : a.tier - b.tier))
  return withTier.map((x) => x.c)
}

// ─────────────────────────── 复合组路由（gw.124-126） ───────────────────────────

/**
 * 复合组里的一条显式路由。
 *
 * - `match`：精确模型名（如 `deepseek-chat`），或前缀加 `*`（如 `deepseek-*`）；
 * - `model`：发往该供应商的真实模型名（不写 = 用请求里的模型名去掉前缀后的部分）；
 * - `priority`：数字越小越优先（不写按 0 算）；
 * - `endpoint`：端点专属路由（如 `/v1/chat/completions`）；命中当前端点的专属路由
 *   胜过通用路由（gw.126「端点专属胜通用」）。
 */
export interface CompositeRoute {
  match: string
  provider: string
  model?: string
  priority?: number
  endpoint?: string
}

export interface CompositeGroupConfig {
  routes: CompositeRoute[]
}

/** 规范化一个复合组（形状不对返回 undefined = 该组不存在）。 */
export function normalizeCompositeGroup(raw: unknown): CompositeGroupConfig | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  if (!Array.isArray(o.routes)) return undefined
  const routes: CompositeRoute[] = []
  for (const r of o.routes as unknown[]) {
    if (r === null || typeof r !== 'object' || Array.isArray(r)) continue
    const ro = r as Record<string, unknown>
    if (typeof ro.match !== 'string' || ro.match === '') continue
    if (typeof ro.provider !== 'string' || ro.provider === '') continue
    routes.push({
      match: ro.match,
      provider: ro.provider,
      ...(typeof ro.model === 'string' && ro.model !== '' ? { model: ro.model } : {}),
      ...(typeof ro.priority === 'number' && Number.isFinite(ro.priority) ? { priority: ro.priority } : {}),
      ...(typeof ro.endpoint === 'string' && ro.endpoint !== '' ? { endpoint: ro.endpoint } : {}),
    })
  }
  return { routes }
}

/** 一条显式路由是否命中该模型名（精确，或 `prefix*` 前缀）。 */
function compositeRouteMatches(route: CompositeRoute, model: string): { exact: boolean; length: number } | undefined {
  if (route.match.endsWith('*')) {
    const prefix = route.match.slice(0, -1)
    if (prefix !== '' && model.startsWith(prefix)) return { exact: false, length: prefix.length }
    return undefined
  }
  return route.match === model ? { exact: true, length: route.match.length } : undefined
}

/**
 * 裸模型名 → 供应商的内置识别表（gw.126 的第二步；只有**无歧义**的才进表）。
 *
 * ⚠️ `gemini-*` 故意不进表：本网关同时有 `gemini` 与 `gemini-api` 两家，
 * 裸 `gemini-*` 分不清该走谁 —— 按 gw.125「认不出的模型名直接失败关闭」处理，
 * 必须由管理员显式路由指定，不能猜。
 */
const BUILTIN_MODEL_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ['deepseek-chat', 'deepseek'],
  ['deepseek-reasoner', 'deepseek'],
  ['gpt-', 'openai'],
  ['o4-', 'openai'],
  ['o3-', 'openai'],
  ['claude-', 'claude'],
  ['qwen', 'qwen'],
  ['glm-', 'glm'],
  ['kimi-', 'kimi'],
  ['moonshot-', 'kimi'],
]

/**
 * 内置识别（gw.126 第二步）：
 *
 * - `provider/model` 形式：前缀是已注册供应商就认（模型名去掉前缀）；前缀未知则不认；
 * - 裸名：只认上表里无歧义的前缀；
 * - 其余一律不认（返回 undefined，调用方失败关闭，不猜供应商）。
 */
export function detectProviderByModelName(
  model: string,
  knownProviders: readonly string[],
): { provider: string; model: string } | undefined {
  const slash = model.indexOf('/')
  if (slash > 0) {
    const provider = model.slice(0, slash)
    if (knownProviders.includes(provider)) {
      return { provider, model: model.slice(slash + 1) }
    }
    return undefined
  }
  for (const [prefix, provider] of BUILTIN_MODEL_PREFIXES) {
    if (model.startsWith(prefix) && knownProviders.includes(provider)) {
      return { provider, model }
    }
  }
  return undefined
}

/**
 * 复合组路由解析（gw.124-126）。
 *
 * 顺序（gw.126）：
 * 1. 管理员配的显式路由；多个命中时：端点专属胜通用 → 精确匹配胜前缀匹配 →
 *    长前缀胜短前缀 → 优先级数字小的胜 → 配置在前的胜；
 * 2. 显式路由无命中时走内置识别；
 * 3. 都认不出 → 返回 undefined，调用方**失败关闭**（gw.125：猜错供应商比报错更糟）。
 *
 * `group` 为 undefined = 该密钥没绑复合组，调用方不应调本函数。
 */
export function resolveCompositeRoute(
  model: string,
  endpoint: string,
  group: CompositeGroupConfig | undefined,
  knownProviders: readonly string[],
): { provider: string; model: string } | undefined {
  if (group !== undefined) {
    const hits: Array<{ route: CompositeRoute; exact: boolean; length: number; index: number }> = []
    group.routes.forEach((route, index) => {
      const m = compositeRouteMatches(route, model)
      if (m !== undefined) hits.push({ route, exact: m.exact, length: m.length, index })
    })
    if (hits.length > 0) {
      hits.sort((a, b) => {
        const aSpecific = a.route.endpoint !== undefined && a.route.endpoint === endpoint ? 0 : 1
        const bSpecific = b.route.endpoint !== undefined && b.route.endpoint === endpoint ? 0 : 1
        if (aSpecific !== bSpecific) return aSpecific - bSpecific
        if (a.exact !== b.exact) return a.exact ? -1 : 1
        if (a.length !== b.length) return b.length - a.length
        const pa = a.route.priority ?? 0
        const pb = b.route.priority ?? 0
        if (pa !== pb) return pa - pb
        return a.index - b.index
      })
      const best = hits[0]!.route
      const bare = model.includes('/') ? model.slice(model.indexOf('/') + 1) : model
      return { provider: best.provider, model: best.model ?? bare }
    }
  }
  return detectProviderByModelName(model, knownProviders)
}

// ─────────────────────────── 路由配置总表（kv 存储） ───────────────────────────

/**
 * 路由配置总表（存在 kv `routing:config` 里，见 `AccountPool.getRoutingConfig`）。
 *
 * - `providers`：按供应商配的策略（`buddy` 等）；
 * - `keys`：按密钥配的策略（子密钥 id → 配置），优先于供应商配置；
 * - `tiers`：gw.18 四层级联的供应商分层；
 * - `compositeGroups`：gw.124 复合组定义（组名 → 组配置）；
 * - `keyCompositeGroups`：密钥绑定的复合组（子密钥 id → 组名）。
 *
 * ⚠️ 管理面不归本块管（不碰面板）：配置目前由 `setRoutingConfig` 写入，
 * 管理端入口由别的块接。未写入时总表为空，全部行为与现在一模一样。
 */
export interface GatewayRoutingConfig {
  providers: Record<string, RoutingConfig>
  keys: Record<string, RoutingConfig>
  tiers: TierCascadeConfig
  compositeGroups: Record<string, CompositeGroupConfig>
  keyCompositeGroups: Record<string, string>
}

export function emptyGatewayRoutingConfig(): GatewayRoutingConfig {
  return { providers: {}, keys: {}, tiers: {}, compositeGroups: {}, keyCompositeGroups: {} }
}

/** 规范化路由配置总表（形状不对的段落丢掉，不抛错、不 500）。 */
export function normalizeGatewayRoutingConfig(raw: unknown): GatewayRoutingConfig {
  const out = emptyGatewayRoutingConfig()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  const o = raw as Record<string, unknown>
  const section = (v: unknown): Record<string, unknown> =>
    v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  for (const [k, v] of Object.entries(section(o.providers))) {
    const c = normalizeRoutingConfig(v)
    if (c !== undefined) out.providers[k] = c
  }
  for (const [k, v] of Object.entries(section(o.keys))) {
    const c = normalizeRoutingConfig(v)
    if (c !== undefined) out.keys[k] = c
  }
  out.tiers = normalizeTierCascade(o.tiers)
  for (const [k, v] of Object.entries(section(o.compositeGroups))) {
    const g = normalizeCompositeGroup(v)
    if (g !== undefined) out.compositeGroups[k] = g
  }
  for (const [k, v] of Object.entries(section(o.keyCompositeGroups))) {
    if (typeof v === 'string' && v !== '') out.keyCompositeGroups[k] = v
  }
  return out
}

/**
 * 取一次 `pick()` 用的路由配置：密钥配置优先于供应商配置，都没有返回 undefined。
 *
 * ⚠️ 只返回「策略」这一段：级联与复合组不在 `pick()` 里用，各走各的入口。
 */
export function resolveRoutingForPick(
  store: GatewayRoutingConfig,
  keyId: string | undefined,
  providerId: string,
): RoutingConfig | undefined {
  if (keyId !== undefined && keyId !== '') {
    const byKey = store.keys[keyId]
    if (byKey !== undefined) return byKey
  }
  return store.providers[providerId]
}
