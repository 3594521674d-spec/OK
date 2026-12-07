/**
 * 重试 / 熔断 / 协议策略（反代技能包 rp 分块，2026-11-24 网关全面升级）。
 *
 * ## 定位
 *
 * 本文件只放**纯函数与小常量**（不碰存储、不发网络），供
 * `gateway/server.ts`（聊天循环）、`pool/account-pool.ts`（选号）与
 * `src/index.ts`（管理面）共用。判据写一遍、多处复用，避免四处分叉
 * （本项目已为此返工多次，见 `server.ts` 的 `decideStreamError` 注释）。
 *
 * ## 能力对照（技能包 `~/workspace/custom-skills/反代技能包/SKILL.md`）
 *
 * - rp.41 指数退避尊 Retry-After：`computeRetryDelayMs`；
 * - rp.43 失败分类跳目标：`classifyFailureForHop`；
 * - rp.45 回落开关分层：`resolveFallbackHop`（配置本体在 `gateway/ops.ts` 的 `OpsConfig`）；
 * - rp.48 空响应重试：`EMPTY_RESPONSE_MAX_RETRIES` / `EMPTY_RESPONSE_RETRY_DELAY_MS`
 *  （重试动作在 `server.ts` 的非流式路径，见 `UpstreamEmptyResponseError`）；
 * - rp.56 上下文上限预检：`estimateInputTokens` / `preflightContext`；
 * - rp.57 会话钉住开关：`resolveSessionPin`；
 * - rp.30 强制模型精确匹配：`unknownProviderPrefix` / `isForceModelRequest`；
 * - rp.92 模型别名映射：别名表在 `gateway/models.ts` 的 `MODEL_ALIASES`，
 *   这里只留 `resolveModelAliasWith` 供单测与复用（`resolveModelAlias` 是它的特化）。
 *
 * ## 行为底线
 *
 * 未配置时一切返回「放行 / 不拦」：回落开关默认全开、会话钉住默认开、
 * 上下文窗口未配时预检直接通过、别名表为空时出站模型名不变。
 */

import type { ErrorKind } from '../upstream/client.js'

/** 睡一会儿（毫秒）。 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ─────────────────────── rp.41 指数退避尊 Retry-After ───────────────────────

/**
 * 下一次尝试前该等多久（毫秒）。
 *
 * - 上游给了正数 `Retry-After`（已换算成毫秒）⇒ **优先遵守它**；
 * - 否则从 1 秒开始、单次最多 30 秒的指数退避（`1s × 2^attempt`）。
 *
 * ⚠️ 本网关的重试是「换一个账号立刻重发」，被限流的那个账号靠冷却
 * （`applyFailure` 的 `soft` / `model` 维度）退出选号 —— 冷却本身就是
 * 「等待」。这个函数用于**回给客户端的 `Retry-After`**（所有账号都失败、
 * 且最后一次是限流时，告诉客户端多久后再试），以及任何需要「睡一会儿
 * 再试同一目标」的调用点。
 */
export function computeRetryDelayMs(retryAfterMs: number | undefined, attempt: number): number {
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.ceil(retryAfterMs)
  }
  const backoff = 1000 * 2 ** Math.max(0, attempt)
  return Math.min(backoff, 30_000)
}

// ─────────────────────── rp.48 空响应重试 ───────────────────────

/** 空响应（HTTP 200 但内容完全为空）内部重试最多几次（与换号重试分开计数）。 */
export const EMPTY_RESPONSE_MAX_RETRIES = 2
/** 空响应每次重试前等多久（毫秒，技能包原文：每次等 500 毫秒）。 */
export const EMPTY_RESPONSE_RETRY_DELAY_MS = 500

// ─────────────────────── rp.43 失败分类跳目标 ───────────────────────

/**
 * 一次上游失败后该怎么走。
 *
 * - `'hop'`：冷却该目标（按 `mapErrorToPunishment` 的维度记账），跳下一个目标；
 * - `'hop-nocool'`：不冷却、直接试下一个目标（只用于确认的上下文溢出）；
 * - `'terminal'`：停下，把原始失败原样返回；
 * - `'stop'`：客户端已取消，直接停（不记账、不重试）。
 *
 * ⚠️ 这张表是**判据**，不是**执行**：各循环按自己的轮转模型应用它。
 * 本网关的轮转是「同一模型换账号」—— 对「换个模型可能就好」的情形
 * （上下文溢出、404 模型不存在），换账号救不了，故循环里仍按原口径
 * 处理：上下文溢出返回首个 400（与 rp.56 同口径），404 直接停。
 * 跨模型跳目标是 Combo（rp.21/22）的事，不在本分块做。
 * 唯一因此新增的轮转是 HTTP 408（请求超时）：此前按 `unknown` 直接停，
 * 现在按 rp.43 跳下一个目标。
 */
export type HopDecision = 'hop' | 'hop-nocool' | 'terminal' | 'stop'

export function classifyFailureForHop(
  status: number,
  kind: ErrorKind,
  opts?: { cancelled?: boolean },
): HopDecision {
  if (opts?.cancelled === true) return 'stop'
  // 确认的上下文溢出：不冷却、直接试下一目标（rp.43 原文）。
  if (kind === 'context_exceeded') return 'hop-nocool'
  // 408 请求超时是瞬时故障：跳目标（此前按 unknown 直接停）。
  if (status === 408) return 'hop'
  switch (kind) {
    case 'rate_limited':
    case 'model_unavailable':
    case 'credit_exhausted':
    case 'server':
    case 'auth_error':
    case 'session_dead':
    // 传输层失败：本次尝试根本没到上游，换号重试合理
    //（与 `server.ts` 聊天循环的 fetch 抛错分支 `continue` 同口径）。
    case 'network':
      return 'hop'
    default:
      return 'terminal'
  }
}

// ─────────────────────── rp.45 回落开关分层 ───────────────────────

/** 回落开关的解析结果（两类 hop 各自独立）。 */
export interface FallbackHopConfig {
  /** 同模型换账号（轮转）是否允许。 */
  modelHop: boolean
  /** 切备用供应商（故障转移）是否允许。 */
  providerHop: boolean
}

/** 回落开关的配置形状（与 `OpsConfig` 的同名字段对应）。 */
export interface FallbackHopSettings {
  fallbackModelHop: boolean
  fallbackProviderHop: boolean
  fallbackProviderOverrides: Record<string, { modelHop?: boolean; providerHop?: boolean }>
  fallbackModelOverrides: Record<string, { modelHop?: boolean; providerHop?: boolean }>
}

/**
 * 解析回落开关：越具体的设置越优先。
 *
 * 优先级：模型覆盖（`provider/model` 或裸模型名）＞ 供应商覆盖 ＞ 全局。
 * 关了就返回原失败状态与 `fallback_refused`，不悄悄换模型作答
 * （`server.ts` 的循环按这个结果决定 `break` 还是 `continue`）。
 */
export function resolveFallbackHop(
  settings: FallbackHopSettings,
  scope: { provider: string; model: string },
): FallbackHopConfig {
  const providerLayer = settings.fallbackProviderOverrides[scope.provider]
  const modelLayer =
    settings.fallbackModelOverrides[scope.model] ??
    settings.fallbackModelOverrides[scope.model.split('/').slice(1).join('/') || scope.model]
  const pick = (key: 'modelHop' | 'providerHop', global: boolean): boolean =>
    modelLayer?.[key] ?? providerLayer?.[key] ?? global
  return {
    modelHop: pick('modelHop', settings.fallbackModelHop),
    providerHop: pick('providerHop', settings.fallbackProviderHop),
  }
}

// ─────────────────────── rp.56 上下文上限预检 ───────────────────────

/** 上下文窗口的配置形状（与 `OpsConfig.modelContextWindows` 对应）。 */
export type ContextWindowTable = Record<string, number>

/**
 * 查目标模型的上下文窗口（token 数）。
 *
 * 先查完整 id（`provider/model`），再查裸模型名；都没配或配的值不合法
 * 返回 0（= 未配置，预检直接放行，行为与原来一致）。
 */
export function resolveContextWindow(
  table: ContextWindowTable,
  fullModelId: string,
  bareModel: string,
): number {
  for (const key of [fullModelId, bareModel]) {
    const v = table[key]
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.floor(v)
  }
  return 0
}

/** 判断一个字符是不是 CJK 字符（中日韩表意文字，按 1 token/字估算）。 */
function isCjkChar(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0xac00 && code <= 0xd7af)
  )
}

/**
 * 估算输入 token 数（本地启发式，不调上游）。
 *
 * - CJK 字符按 1 token/字；其余字符约 4 字符/token；
 * - 每条消息 +4 token（角色与结构开销）；
 * - 每张图片按 1000 token 估（视觉输入的粗估，只用于「会不会超窗」的预检）。
 *
 * ⚠️ 这是**预检**用的粗估，不是计费口径：宁可高估（早拦）也不要低估
 * （放过去再被上游 400 打回来）。
 */
export function estimateInputTokens(messages: unknown): number {
  if (!Array.isArray(messages)) return 0
  let tokens = 0
  let images = 0
  for (const raw of messages) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    tokens += 4
    const content = (raw as Record<string, unknown>).content
    const addText = (text: string): void => {
      for (const ch of text) tokens += isCjkChar(ch) ? 1 : 0.25
    }
    if (typeof content === 'string') {
      addText(content)
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (part === null || typeof part !== 'object' || Array.isArray(part)) continue
        const p = part as Record<string, unknown>
        if (typeof p.text === 'string') addText(p.text)
        if (p.type === 'image_url' || p.type === 'input_image') images += 1
      }
    }
  }
  return Math.ceil(tokens) + images * 1000
}

/** 从请求体读输出上限（`max_tokens` / `max_completion_tokens`，非法值按 0 计）。 */
export function maxOutputTokensOf(body: unknown): number {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return 0
  const b = body as Record<string, unknown>
  for (const key of ['max_tokens', 'max_completion_tokens']) {
    const v = b[key]
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.floor(v)
  }
  return 0
}

/**
 * 上下文上限预检（rp.56 原文口径：按 1.1 倍估算输入 token）。
 *
 * - 窗口未配（`contextWindow <= 0`）⇒ 通过（不拦）；
 * - `ceil(输入 × 1.1) + 输出预留 <= 窗口` ⇒ 通过；
 * - 否则不通过：调用方返回首个 400 错误（`context_exceeded`），不发上游。
 */
export function preflightContext(input: {
  estimatedInputTokens: number
  maxOutputTokens: number
  contextWindow: number
}): { ok: true } | { ok: false; reason: string } {
  if (!(input.contextWindow > 0)) return { ok: true }
  const estimated = Math.ceil(Math.max(0, input.estimatedInputTokens) * 1.1)
  const reserve = Math.max(0, input.maxOutputTokens)
  if (estimated + reserve <= input.contextWindow) return { ok: true }
  return {
    ok: false,
    reason:
      `上下文预检不通过：预估输入 ${estimated} token（已 ×1.1 裕量）` +
      `+ 输出预留 ${reserve} token，超过模型上下文窗口 ${input.contextWindow} token。` +
      `请缩短输入或调小 max_tokens 后再试。`,
  }
}

// ─────────────────────── rp.57 会话钉住开关 ───────────────────────

/** 会话钉住的配置形状（与 `OpsConfig` 的同名字段对应）。 */
export interface SessionPinSettings {
  sessionPinEnabled: boolean
  sessionPinGroupOverrides: Record<string, boolean>
}

/**
 * 本次请求要不要做会话钉住。
 *
 * - 请求头 `x-gateway-session-pin: off` ⇒ 关（按请求关闭）；
 * - 子密钥分组有覆盖 ⇒ 按分组（按组织关闭）；
 * - 否则按全局开关（默认开）。
 *
 * 关了就不建钉住存储：调用方据此把 `sessionKey` 置空串，
 * 之后所有 `getSession` / `bindSession` 调用都因 key 为空而跳过。
 */
export function resolveSessionPin(
  settings: SessionPinSettings,
  group: string,
  headerValue: string | null,
): boolean {
  if (headerValue !== null && headerValue.trim().toLowerCase() === 'off') return false
  if (group !== '') {
    const override = settings.sessionPinGroupOverrides[group]
    if (typeof override === 'boolean') return override
  }
  return settings.sessionPinEnabled
}

// ─────────────────────── rp.30 强制模型精确匹配 ───────────────────────

/**
 * 模型名里的供应商前缀是不是**未知**的。
 *
 * 返回未知前缀本身；前缀已知（在注册表里）、是 `aggregate`、或根本没有
 * 前缀（裸模型名）时返回 `undefined`。
 *
 * ⚠️ 判据是**精确匹配**，不做前缀、子串或近似匹配：认不出的前缀直接拒绝，
 * 不猜一个供应商（否则 `foo/deepseek-x` 会被当成默认供应商的模型名，
 * 上游回 11102 并写 6 小时模型级冷却 —— 见 `server.ts` 的注释）。
 */
export function unknownProviderPrefix(
  rawModel: string,
  knownProviders: readonly string[],
): string | undefined {
  if (!rawModel.includes('/')) return undefined
  const prefix = rawModel.split('/')[0] ?? ''
  if (prefix === '' || prefix === 'aggregate' || knownProviders.includes(prefix)) return undefined
  return prefix
}

/**
 * `x-weave-force-model` 头是不是对本次请求的强制指定（rp.30 / rp.50）。
 *
 * 只有头的值与客户端要的模型**精确相等**（原始写法或 `provider/model`
 * 完整 id）时才算强制；不相等时忽略（请求体里的模型名是权威，
 * 头不能把它改写成另一个模型）。
 */
export function isForceModelRequest(
  request: Request,
  rawModel: string,
  fullModelId: string,
): boolean {
  const header = request.headers.get('x-weave-force-model')
  if (header === null) return false
  const value = header.trim()
  if (value === '') return false
  return value === rawModel || value === fullModelId
}

// ─────────────────────── rp.92 模型别名映射 ───────────────────────

/**
 * 查别名表（纯函数，`gateway/models.ts` 的 `resolveModelAlias` 是它的特化）。
 *
 * 先查完整目录 id（`provider/model`），再查裸模型名；只改出站模型名，
 * 路由、计费与分析仍用目录 ID（技能包原文：`analytics stay keyed on the catalog`）。
 */
export function resolveModelAliasWith(
  table: Readonly<Record<string, string>>,
  catalogId: string,
): string | undefined {
  if (catalogId === '') return undefined
  const direct = table[catalogId]
  if (typeof direct === 'string' && direct !== '') return direct
  const bare = catalogId.includes('/') ? catalogId.slice(catalogId.indexOf('/') + 1) : catalogId
  const byBare = table[bare]
  return typeof byBare === 'string' && byBare !== '' ? byBare : undefined
}
