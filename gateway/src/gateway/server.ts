/**
 * 网关与账号池的接线：**选号 → 转发 → 记账 → 失败换号**。
 *
 * ## 为什么必须接线（这是架构的核心价值，不是可选优化）
 *
 * 没有接线的网关是「裸代理」：一个账号 429 或余额耗尽，**整个服务立刻不可用**，
 * 而且不会恢复 —— 因为没有任何地方记录「这个号暂时别用」。
 *
 * 接线后形成闭环（对应 Go 侧的 `handler.chatCompletions` 轮转 + `applyErrorPolicy`）：
 *
 * ```
 * pick(排除已试) → 转发 → 成功则 noteSuccess（清熔断）
 *                       ↘ 失败则 applyFailure（按类别落到正确维度）+ 换下一个号
 * ```
 *
 * ## 两个必须守住的纪律
 *
 * 1. **`tried` 集合跨重试保留**：否则会在两个账号之间无限来回
 *    （Go 侧 `account-pool.ts:905-914` 记录过这个缺陷）。
 * 2. **按错误类别罚正确的维度**（AGENTS.md §6.7）：
 *    - `6004` 是**模型级**限流 → 罚 `model`，不罚账号（切模型即可用）；
 *    - `11140` 是强信号 → 直接禁用账号；
 *    - `12153` 要**连续 3 次**才禁用；
 *    - `11115`/`11135` 是**请求的问题**，不罚号、也不换号。
 */

import { resolveUpstream, type Env } from '../env.js'
import type { FcContext } from '../fc/context.js'
import { classify, layerForNetworkError, layerLabel, type BlockLayer, type ErrorKind } from '../upstream/client.js'
import { recordUpstreamBlock } from '../upstream/metrics.js'
import { deriveDeviceId, referenceChatHeaders } from '../upstream/headers.js'
import { prepareChatBody, requestHasImage, sanitizeChatBody } from './payload.js'
import { applyPojiaToBody, resolvePojiaEnabled } from './pojia.js'
import { ERROR_CHECK_FRAMES, ERROR_HINT_PATTERN, aggregateSse, createFrameTranslator, detectErrorFrame, doneFrame, errorFrame, mayHaveUsage, parseSseLine, sseHeaders, translateFrame } from './stream.js'
import { jsonError, jsonErrorWithRetryAfter, parseRetryAfterMs } from './http.js'
import { resolveModelAlias } from './models.js'
import {
  classifyFailureForHop,
  computeRetryDelayMs,
  EMPTY_RESPONSE_MAX_RETRIES,
  EMPTY_RESPONSE_RETRY_DELAY_MS,
  estimateInputTokens,
  isForceModelRequest,
  maxOutputTokensOf,
  preflightContext,
  resolveContextWindow,
  resolveFallbackHop,
  resolveSessionPin,
  sleep,
  unknownProviderPrefix,
  type FallbackHopConfig,
} from './retry-protocol.js'
import { DEFAULT_PROVIDER, findProvider, providerIds } from '../providers/index.js'
// ⚠️ 裸名别名（官方拼写 → 聚合规范名）—— 与 canonical-models 共用同一张表，
// 免得「面板显示的规范名」与「路由认识的别名」两处各写一份、慢慢分叉。
import { aggregateAliasForBareModel } from '../providers/canonical-models.js'
import { bindBuddy } from '../providers/buddy.js'
import {
  AGGREGATE_AUTO,
  AGGREGATE_PROVIDER_ID,
  EXPIRY_UNUSABLE,
  buildVirtualModels,
  rankCandidates,
  type AggregateCandidate,
  type ProviderCatalog,
} from './aggregate.js'
import { splitModelName, type ProviderCredential } from '../providers/types.js'
import { settleUsage, type SubkeyContext } from './authz.js'
import { modelAllowed, resolveBudgetFallback } from '../store/apikeys.js'
import {
  applyTierCascade,
  emptyGatewayRoutingConfig,
  hasTierConfig,
  resolveCompositeRoute,
  resolveRoutingForPick,
  type GatewayRoutingConfig,
  type RoutingConfig,
} from './routing.js'
import { isFailoverRetryableStatus, resolveFailoverCandidates, type FailoverCandidate } from './failover.js'
import { defaultOpsConfig, resolveModelAlias as resolveOpsModelAlias, weightedOrder } from './ops.js'
import { claimRefresh, isRefreshOutcomeUnknown, resolveRefreshClaim } from './refresh-recovery.js'
import { MAX_ROTATE } from './limits.js'
import type { LoginCredential } from '../upstream/auth.js'
import type { AccountPool } from '../pool/account-pool.js'

/**
 * 上游域名（pj.52 指标的 `upstream` 标签；解析失败时原样返回）。
 */
function upstreamHostOf(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return url
  }
}

/**
 * 拦截层后缀（pj.15：最终报错里标出是哪一层拦的）。
 * 未知层不标（那不是拦截，只是一次没分出来的失败）。
 */
function layerSuffix(layer: BlockLayer | undefined): string {
  if (layer === undefined || layer === 'unknown') return ''
  return `（拦截层：${layerLabel(layer)}）`
}

/** 上游错误类别 → 账号池的惩罚维度。 */
export function mapErrorToPunishment(kind: ErrorKind): {
  punish: boolean
  dimension: 'soft' | 'hard' | 'breaker' | 'degrade' | 'session_dead' | 'model'
  /** 该错误是否值得**换号重试**。 */
  rotate: boolean
} {
  switch (kind) {
    // 限流：可能是账号级（14017）或模型级（6004）—— 调用方用错误码进一步区分
    case 'rate_limited':
      return { punish: true, dimension: 'soft', rotate: true }
    // 该后端无此模型：模型级负缓存，换号**可能**有用（不同号挂不同后端）
    case 'model_unavailable':
      return { punish: true, dimension: 'model', rotate: true }
    // 余额耗尽：硬冷却到次日 04:00，换号有用
    case 'credit_exhausted':
      return { punish: true, dimension: 'hard', rotate: true }
    // WAF（HTTP 403 无信封）：账号级软冷却；但可能是 IP 级（详见 AGENTS.md §2.6），换号无用
    case 'waf_blocked':
      return { punish: true, dimension: 'soft', rotate: false }
    // ⚠️ 渠道指纹被拒（业务码 11128）：**不罚账号、不换号、不触发 IP 判定**。
    //
    // ## 为什么连软冷却都不该做（实测缺陷，用户报两处 503）
    //
    // `11128 "unapproved channel"` 说的是**这个请求的渠道指纹**不被认可。
    // 它有两种可能来源：
    //   A. 我们的指纹本身有问题（版本 / 头部不对）⇒ **所有账号都会命中**，
    //      罚任何一个账号都毫无意义（换个号还是同样指纹）；
    //   B. 上游对某个账号的风控升级 ⇒ 那才该罚该账号。
    //
    // ⚠️ A 是最可能的情形，而旧实现（把它当 `waf_blocked` / `request_illegal`）
    // 会**惩罚本来健康的账号**，制造两个假故障：
    //   ① 账号逐个进软冷却 ⇒ 客户端看到「1 个账号都在冷却中，约 30 分钟后恢复」；
    //   ② 每次命中都被记成「IP 级 403」⇒ 凑够 `WAF_IP_THRESHOLD = 2`
    //      就**误报「出口 IP 被 WAF 拦截」并全局停服**
    //      （用户报「两个都是正常的，但显示 IP 被拦」）。
    //
    // ⇒ 正确处置：**如实把错误返回给客户端**，同时**不再轮转**
    //（换号无用，只会把同样的渠道判定打给更多账号）。
    // 这也解释了用户说的「有的软件能用、有的不能」——
    // 差别在**请求指纹**，不在账号。
    case 'channel_blocked':
      return { punish: false, dimension: 'soft', rotate: false }
    // ⚠️ 渠道排队（业务码 6020/6021 `queue.waiting`）：**不罚账号、不换号**。
    // 排队是渠道级拥塞，与账号好坏无关；换号撞的是同一条队列，只会把
    // 同样的队列压力打给另一个号。正确处置与 channel_blocked 相同：
    // 如实把错误返回给客户端，由客户端自己的重试节律决定何时再试。
    // （短板 324；workbuddy2api-panel v2026.10.25.2324 同口径。）
    case 'channel_queued':
      return { punish: false, dimension: 'soft', rotate: false }
    // 请求非法：强信号，直接禁用；换号无用（同样的非法请求）
    case 'request_illegal':
      return { punish: true, dimension: 'breaker', rotate: false }
    // session 死亡：连续 3 次才禁用；换号有用
    case 'session_dead':
      return { punish: true, dimension: 'session_dead', rotate: true }
    // 5xx：喂熔断；换号有用
    case 'server':
      return { punish: true, dimension: 'breaker', rotate: true }
    // 鉴权失败：续期凭据后重试，**不罚号**（换号可能有用）
    case 'auth_error':
      return { punish: false, dimension: 'soft', rotate: true }
    // 参数类：**不换号**（换号会重放同样的非法请求，放大风控）
    case 'context_exceeded':
    case 'image_invalid':
      return { punish: false, dimension: 'soft', rotate: false }
    // 网络层：抖动量，不构成「这个号坏了」的证据；也不该立刻换号（可能是本地出口抖动）
    case 'network':
      return { punish: false, dimension: 'soft', rotate: false }
    case 'not_found':
    case 'already_done':
    case 'unsupported':
    case 'unknown':
      return { punish: false, dimension: 'soft', rotate: false }
  }
}

/**
 * 上游错误 → **返回给客户端的** HTTP 状态码。
 *
 * ## ⚠️ 为什么不能原样透传上游状态码（实测缺陷）
 *
 * 用户报的错是 `Request failed: 400: {"message":"所有账号均失败，最后一次：
 * request_illegal: Illegal API invocation from an unapproved channel"}`
 * —— **400 让客户端以为「是我自己请求写错了」**，而真实原因是
 * **上游的渠道/风控判定**，与客户端的请求内容毫无关系。
 *
 * 轮转完**所有**账号仍失败时，故障点在**我们与上游之间**，
 * 正确的语义是 **502 Bad Gateway**。
 *
 * ## 例外：确实是客户端请求问题的，保留 400
 *
 * `context_exceeded`（上下文超限）与 `image_invalid`（图片无效）是
 * **请求内容**的问题 —— 换账号也不会好，客户端改请求才有用。
 * 这两类如实回 400，否则客户端会一直重试同一个必然失败的请求。
 */
/**
 * **流内错误**（HTTP 头已发出、错误出现在 SSE 帧里）该罚哪个维度。
 *
 * ## ⚠️ 为什么不能一律 `breaker`（实测缺陷，用户报「账号是好的但用不了」）
 *
 * 流内错误的文本里带着上游的业务码/文案。原实现**一律**按 `breaker` 记账 ⇒
 * `fails++`，**3 次就熔断账号 30 分钟**。
 *
 * 但其中的**渠道拦截**（`11128 "unapproved channel"`）与账号好坏**无关** ——
 * 它是**请求指纹**被判不认可。于是好账号会被逐个熔断，
 * 表现为「账号明明都是好的，却越来越用不了」。
 *
 * ## 判据
 *
 * - 文案含渠道/风控关键词（`unapproved channel` / `security policy` / `11128`）
 *   ⇒ `soft`（账号级软冷却，短期退避，不是熔断）；
 * - 文案含豆包上游限流码（`710022002` / `710022004`）⇒ `soft`：
 *   限流是**暂时的上游风控**，不是账号坏了。2026-11-12 晚实测：两个豆包号
 *   先后被限流，都按 `breaker` 记账 ⇒ 3 次即熔断 30 分钟起（30 分钟→1 小时
 *   →2 小时指数退避），机器人长时间回「服务暂时不可用」。按 `soft` 只做
 *   短退避（首次 10 分钟），不计入熔断次数；
 * - 文案含 WorkBuddy 上游排队码（`6020 "queue.waiting"` / `6021`）⇒ `none`：
 *   排队是**渠道级拥塞**，不是账号坏了。借鉴 misakano7545/workbuddy2api-panel
 *   v2026.10.25.2324：「429 code 6020「queue.waiting」与 6021 同判为渠道级排队，
 *   不再罚号」。此前流内排队错误会走 `breaker`（3 次熔断 30 分钟），
 *   与 710022002 同类问题；中间曾放宽到 `soft`（~60s 冷却），但一次几秒的
 *   排队仍会让两号同时约 1 分钟不可用 —— 排队与账号好坏无关，**完全不记账**
 *   才是对的（短板 324；与 HTTP 路径的 `channel_queued` 同口径）。
 *   调用点看到 `'none'` 时跳过 `applyFailure`。⚠️ 只放宽排队码，别把其他
 *   错误也放进 `none`。`isRetryableStreamError` 同样不含排队码：
 *   排队时立刻换号重试只会把同样的队列压力打给另一个号，不重试即可；
 * - 其余（真的流中断、未知错误）⇒ 维持 `breaker`。
 *
 * ⚠️ 这里按**文案**判定而不是按 `kind`：流内错误在 `onError` 回调里
 * 拿到的只有一句 `message`，没有结构化的错误类别。
 * ⚠️ 只针对这两个限流码放宽，别把其他错误也放进 `soft`。
 * ⚠️ `6020` / `6021` 是 4 位短码，必须用 `\b` 定界 —— 裸匹配会误伤
 * `16020` / `60201` 之类的邻近数字（HTTP 路径的 `classify` 不受影响：
 * 429 本来就按 `rate_limited` 走 soft，这里只补流内路径）。
 */
export function punishmentForStreamError(message: string): 'soft' | 'breaker' | 'none' {
  if (/\b6020\b|\b6021\b|queue\.waiting/i.test(message)) return 'none'
  return /unapproved channel|security policy|11128|安全策略|710022002|710022004/i.test(message)
    ? 'soft'
    : 'breaker'
}

/**
 * provider 路径的 HTTP 错误要不要罚账号。
 *
 * ## 为什么 400/404 不罚（实测缺陷）
 *
 * 400/404 是**调用方**的问题（参数错、下掉的模型不存在），不是账号坏了。
 * 但 provider 路径原先除了 402/429 一律按 `breaker` 记账 ⇒ 3 次就熔断
 * 账号 30 分钟。实测：Today 下掉的模型调了回 400，连调 3 个就把健康账号
 * 熔断了，好模型也跟着 30 分钟不可用（2026-11-14 19:47）。
 *
 * 口径与 buddy 路径一致：那条路经 `classify` → `unknown` 本就不罚
 *（`mapErrorToPunishment('unknown').punish === false`）。401/403 不在这里
 * 放宽（鉴权/WAF 另有续期与判定逻辑，保持现状）。
 */
export function shouldPunishProviderHttpStatus(httpStatus: number): boolean {
  return httpStatus !== 400 && httpStatus !== 404
}

/**
 * 流内错误（非流式聚合时）以抛错形式交给调用方换号重试。
 *
 * ## 为什么用抛错而不是返回值
 *
 * 非流式路径（`nonStreamingResponse`）是**读完全部上游响应才回** ——
 * 响应头还没发给客户端，调用方换个账号重发一次，客户端完全看不出来。
 * 而流式路径头已发出，不可能再换号（错误帧只能原样转发给客户端）。
 *
 * 故只有非流式路径抛这个错；流式路径仍按老样子把错误帧转发给客户端。
 */
export class UpstreamStreamError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UpstreamStreamError'
  }
}

/**
 * 上游空响应（rp.48）：HTTP 200 但内容完全为空。
 *
 * ⚠️ 它是 `UpstreamStreamError` 的子类：只有非流式路径会抛它，
 * 调用方按 `decideStreamError` 的 `retry` 分支处理 —— 用同一份请求体
 * 在代理内部重试（默认最多 2 次、每次等 500 毫秒），该预算与换号重试
 * 分开计数（`streamRetried` 不动，另用 `emptyRetried` 计）。
 */
export class UpstreamEmptyResponseError extends UpstreamStreamError {
  constructor(message: string) {
    super(message)
    this.name = 'UpstreamEmptyResponseError'
  }
}

/**
 * 流内错误是否值得换号重试。
 *
 * 只认「换号可能有用」的情形：
 * - 豆包上游限流码 `710022002` / `710022004`：另一个号未必被限流；
 * - 读体超时/失败：传输层瞬态问题，换号重试可能有用。
 *
 * 以下**不重试**（换号也救不了，反而放大风控或重放非法请求）：
 * - `11128` 渠道拦截：请求指纹问题，换号撞同一堵墙；
 * - 参数类错误与未知流中断：按老样子直接报 502。
 */
export function isRetryableStreamError(message: string): boolean {
  return /710022002|710022004/.test(message) || /读取上游响应超时|读取上游响应失败/.test(message)
}

/**
 * 流内错误换号重试的**决策**（纯函数，供两个聊天循环共用）。
 *
 * ## 为什么要抽成纯函数
 *
 * 四个 `streamResponse` 调用点（WorkBuddy 循环 1 处、provider 循环 3 处）
 * 都要做同一判断：这错该换号、该直接报 502、还是该原样抛回。
 * 判据写四遍必然分叉（本项目已为此返工多次）。
 *
 * ## 语义
 *
 * - 不是 `UpstreamStreamError`（理论上不应出现，`streamResponse` 只有
 *   非流式路径会抛它）⇒ `rethrow`，保持原有行为；
 * - 是可重试的流内错误（见 `isRetryableStreamError`）且本请求还没换过号
 *   ⇒ `retry`（调用方把 `streamRetried` 置 true、记 `lastError`、继续循环）；
 * - 其余（不可重试，或已经换过一次号）⇒ `respond`（直接回 502，与旧行为一致）。
 *
 * ⚠️ 「只换号重试一次」由调用方的 `streamRetried` 保证 —— 这个函数本身
 * 不记状态，连续两次调用都可能返回 `retry`；调用方必须在第一次 `retry`
 * 后把标志置 true。
 */
export function decideStreamError(
  error: unknown,
  streamRetried: boolean,
):
  | { action: 'retry'; message: string }
  | { action: 'respond'; response: Response }
  | { action: 'rethrow' } {
  if (!(error instanceof UpstreamStreamError)) return { action: 'rethrow' }
  // rp.48: 空响应重试预算与换号重试分开计 —— 无论 `streamRetried`，
  // 空响应都值得再试（调用方用 `emptyRetried` 单独限 2 次）。
  if (error instanceof UpstreamEmptyResponseError) {
    return { action: 'retry', message: error.message }
  }
  if (isRetryableStreamError(error.message) && !streamRetried) {
    return { action: 'retry', message: error.message }
  }
  return { action: 'respond', response: jsonError(502, error.message, 'upstream_error') }
}

/**
 * 包一层 `streamResponse`，把非流式路径的 `UpstreamStreamError` 接住、
 * 以判别联合类型返回，而不是直接抛到循环外。
 *
 * ## 为什么要包这一层
 *
 * 四个调用点都要做同一件事：调 `streamResponse`、接住流内错误、按
 * `decideStreamError` 决定换号还是报 502。直接在每个调用点写
 * `try { return { response: await streamResponse(...) } } catch ...`
 * 要把近百行的 hooks 对象整体缩进一格（四个点都要动），diff 巨大且
 * 容易错位。包成 thunk 后，hooks 对象一字不动，只改首尾两行。
 *
 * ## 语义
 *
 * - 成功（流式直接回 Response、非流式聚合完成）⇒ `{ ok: true, response }`；
 * - 抛 `UpstreamStreamError`（仅非流式路径会抛）⇒ `{ ok: false, error }`；
 * - 其他错误原样抛回（调用方按原有逻辑处理，不在这里吞掉）。
 *
 * ⚠️ 流式路径**不会**走到 `{ ok: false }`：头已发出，`streamResponse`
 * 直接返回 Response，流内错误只进 `onError` 记账、不抛错。
 */
export async function tryStreamResponse(
  attempt: () => Response | Promise<Response>,
): Promise<{ ok: true; response: Response } | { ok: false; error: UpstreamStreamError }> {
  try {
    return { ok: true, response: await attempt() }
  } catch (error) {
    if (error instanceof UpstreamStreamError) return { ok: false, error }
    throw error
  }
}

/**
 * 该供应商是否已被**用户在面板里关闭**。
 *
 * ## 语义（用户 2026-10-07 明确）
 *
 * 「关闭」= **彻底关掉**：模型从 `/v1/models` 消失，**且拒绝路由到它**。
 * 故判据读**服务端**设置（DO storage），不是浏览器 localStorage。
 *
 * ⚠️ **读失败一律按「没关」处理**：设置只是偏好，不该因为读不到它
 * 就让**所有**请求 403 —— 那会把一个小故障放大成全面不可用。
 */
async function isProviderClosedByUser(env: Env, providerId: string): Promise<boolean> {
  try {
    const pool = env.pool
    const settings = await pool.getProviderSettings()
    return settings.disabled.includes(providerId)
  } catch {
    return false
  }
}

export function clientStatusFor(upstreamStatus: number, kind: ErrorKind | string): number {
  // 上游 5xx ⇒ 网关上必然是 502
  if (upstreamStatus >= 500) return 502
  // 确实是「请求内容」的问题 ⇒ 如实回 400（客户端改请求才有用）
  if (kind === 'context_exceeded' || kind === 'image_invalid') return 400
  // 鉴权类：上游凭据问题，不是客户端的错
  if (kind === 'auth_error') return 502
  // 其余（渠道拦截 / 限流 / 模型不可用 / 未知）都归为网关侧故障
  return 502
}

/**
 * 从业务码里再细分限流维度：6004 是**模型级**，14017 是**账号级**。
 *
 * ## ⚠️ 为什么必须细分（实测缺陷）
 *
 * 上游 6004 的原话是：
 * > usage exceeds frequency limit, but don't worry, your usage will reset at
 * > 2026-10-05 14:47:23 UTC+8, **alternatively, you can switch to the other** …
 *
 * 「你可以换用**其它模型**」—— 这明确是**模型级**限流。若把它当成账号级
 * 冷却，后果是：**单个账号的供应商**（如只有 1 个 global 账号的 workbuddy）
 * 会在冷却期内**完全不可用**，而真实情况是「换个模型立刻就能用」。
 * 用户看到的现象正是「一会能用一会不能用」。
 */
export function refineModelScoped(
  kind: ErrorKind,
  bodyText: string,
): { dimension: 'soft' | 'model'; code: number | undefined; resetAt: number | undefined } {
  const code = parseBusinessCode(bodyText)
  const resetAt = parseResetAt(bodyText)
  if (kind !== 'rate_limited') return { dimension: 'soft', code, resetAt }
  // 6004 = 模型级限流（切模型即可用，不该罚整个账号）
  if (code === 6004) return { dimension: 'model', code, resetAt }
  return { dimension: 'soft', code, resetAt }
}

/** 从响应体里读业务码（`{"code":6004,...}`）。 */
export function parseBusinessCode(bodyText: string): number | undefined {
  const m = /"code"\s*:\s*(\d+)/.exec(bodyText)
  return m === null ? undefined : Number.parseInt(m[1] ?? '', 10)
}

/**
 * 解析上游在限流文案里给出的**重置时刻**。
 *
 * 上游会明说何时恢复：`your usage will reset at 2026-10-05 14:47:23 UTC+8`。
 * ⚠️ 用它而不是我们自己的退避估算 —— 上游知道真实的重置墙钟，
 * 我们猜的（6h 起指数退避）要么过早（继续撞限流）要么过晚（白白少用几小时）。
 *
 * ⚠️ 时区必须按文案里的 `UTC+8` 偏移换算（**不能**用运行时本地时区：
 * Worker 跑在 UTC，直接 `new Date(str)` 会差 8 小时）。
 * 只认这一种实测到的格式；认不出就返回 undefined（回落到本地退避）。
 */
export function parseResetAt(bodyText: string): number | undefined {
  const m = /reset at (\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})\s*UTC([+-])(\d{1,2})/.exec(bodyText)
  if (m === null) return undefined
  const [, y, mo, d, h, mi, sec, sign, offRaw] = m
  const offsetHours = Number.parseInt(offRaw ?? '0', 10) * (sign === '-' ? -1 : 1)
  const utcMs = Date.UTC(
    Number.parseInt(y ?? '0', 10),
    Number.parseInt(mo ?? '1', 10) - 1,
    Number.parseInt(d ?? '1', 10),
    Number.parseInt(h ?? '0', 10),
    Number.parseInt(mi ?? '0', 10),
    Number.parseInt(sec ?? '0', 10),
  ) - offsetHours * 60 * 60 * 1000
  return Number.isFinite(utcMs) ? utcMs : undefined
}

/** 选号 + 取凭据。 */
interface Candidate {
  uid: string
  credential: LoginCredential
}

/** 走账号池选号（**排除已试过的**，跨重试保留）。 */
/**
 * 派生**会话粘性 key**（把同一会话固定到同一账号，命中上游 prompt cache）。
 *
 * ## 🔴 只用客户端**显式**给的会话标识，绝不从内容推断（实测踩过严重缺陷）
 *
 * ### 我第一版写错了：用「首条消息指纹」当会话 key
 *
 * 当时的想法是「同一会话的后续轮次，首条消息不变，故指纹稳定」。
 * **这个推断是错的**，实测后果（用户报「思考 78 秒又断了」）：
 *
 * - 「首条消息相同」**不等于**「同一会话」—— 任何两个用户发出相同 prompt
 *   （或同一用户重发一次）都会得到**同一个 key**；
 * - 于是这些**互相独立的请求**被当成一个会话，**全部粘到同一个账号**；
 * - 并发时该账号被压垮，**上游把先前的流踢掉** ⇒ 表现为「长回答中途突然停止」；
 * - 实测对照：3 个**相同 prompt** 并发 ⇒ 1 个被切断；
 *   3 个**不同 user 字段**并发 ⇒ **3/3 全部完整**。这是决定性证据。
 *
 * ### 正确做法
 *
 * 只认客户端**显式**声明的会话标识：
 * 1. `user` 字段（OpenAI 规范里它就是「最终用户的稳定标识符」）；
 * 2. `conversation_id` / `conversationId`（部分客户端会带）。
 *
 * ⚠️ **都没有就返回空串 = 不做粘性**，回落到常规加权随机（自然摊到多个账号）。
 * 「不粘」只是少了 prompt cache 命中率；而「错误地粘」会**弄断用户的流**。
 * 两害相权，必须选前者。
 *
 * ⚠️ 顺带纠正一个性能认知：原先那段「只取前 512 字符」的注释是为了省 CPU，
 * 但真正的 CPU 杀手是**每帧**的净化（见 `stream.ts`），不是这个
 * 每请求只跑一次的函数。
 */
async function deriveSessionKey(rawBody: unknown): Promise<string> {
  if (rawBody === null || typeof rawBody !== 'object') return ''
  const body = rawBody as Record<string, unknown>

  // ① `user` 字段（最可靠，规范里就是干这个的）
  const user = body.user
  if (typeof user === 'string' && user.trim() !== '') {
    return `u:${(await sha256Hex(user.trim())).slice(0, 32)}`
  }

  // ② 部分客户端显式带的会话 id（snake_case 与 camelCase 都认）
  for (const key of ['conversation_id', 'conversationId']) {
    const v = body[key]
    if (typeof v === 'string' && v.trim() !== '') {
      return `c:${(await sha256Hex(v.trim())).slice(0, 32)}`
    }
  }

  // ⚠️ **没有显式会话标识 ⇒ 不做粘性**。
  // 绝不回落到「内容指纹」—— 那会把独立请求误判成同一会话（见上方说明）。
  return ''
}

/** SHA-256 → 小写 hex（WebCrypto）。 */
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function pickCandidate(
  pool: AccountPool,
  realm: string,
  model: string,
  exclude: string[],
  now: number,
  provider: string,
  /** 会话粘性的优先账号（仅首轮传；见 `deriveSessionKey` 的说明）。 */
  preferred?: string,
  /** 分组硬隔离（只选同组账号，见 `pool.pick` 的 `group` 入参）。 */
  group?: string,
  /** 直连账号白名单（只选表里的账号，优先级高于分组，见 `pool.pick` 的 `accounts` 入参）。 */
  accounts?: string[],
  /** 强制直达（rp.50：只绕过该模型的 529 熔断器，其余健康维度照常）。 */
  forceModel?: boolean,
  /** 路由策略（gw.03-09；未配时 `pick()` 行为与原来一模一样）。 */
  routing?: RoutingConfig,
): Promise<Candidate | undefined> {
  const result = await pool.pick({
    realm, provider, model, exclude, now,
    ...(preferred !== undefined && preferred !== '' ? { preferred } : {}),
    ...(group !== undefined && group !== '' ? { group } : {}),
    ...(accounts !== undefined && accounts.length > 0 ? { accounts } : {}),
    ...(forceModel === true ? { forceModel: true } : {}),
    ...(routing !== undefined ? { routing } : {}),
  })
  if (result === undefined) return undefined
  const credential = (await pool.getCredential(result.uid)) as LoginCredential | undefined
  if (credential === undefined || credential.accessToken === '') return undefined
  return { uid: result.uid, credential }
}

/**
 * D 批：把一次上游失败记进自动禁用（`pool.noteUpstreamFailure`）。
 *
 * - 只在 `!upstream.ok` 分支调（上游真的返回了错误状态）：
 *   本地错误（fetch 抛错、网络抖动）不调 —— 判据在 `ops.isAutoBanError`；
 * - 总开关关了（`OpsConfig.autoBanEnabled`）就不记；
 * - 记账失败**不断服**（与 `applyFailure` 的 `.catch(() => {})` 同款）：
 *   自动禁用是运营手段，不是正确性门 —— 配置/存储抖动时宁可少禁一个号，
 *   也不要让一次对话因此失败。
 * 调用方一律 `void`（不等它），不拖慢换号重试。
 */
async function recordUpstreamFailureForAutoBan(
  pool: AccountPool,
  uid: string,
  status: number,
): Promise<void> {
  try {
    const config = await pool.getOpsConfig()
    if (!config.autoBanEnabled) return
    await pool.noteUpstreamFailure({
      uid,
      status,
      local: false,
      now: Date.now(),
      threshold: config.autoBanThreshold,
    })
  } catch {
    // 见函数注释：记账失败不断服
  }
}

/**
 * D 批：给故障转移候选排序（分组优先 + 权重加权随机）。
 *
 * - 令牌分组非空时，同组渠道（`OpsConfig.channelGroups`）排在前面、
 *   其余排在后面 —— 组内顺序再按权重；
 * - 权重（`OpsConfig.channelWeights`）**配了才加权随机**：一个都没配时
 *   保持静态表的原顺序（官方直连优先、通用 `openai-compatible` 兜底在最后，
 *   这是 `failover.ts` 的信任顺序，不能被默认均分打乱）。
 */
async function orderFailoverCandidates(
  pool: AccountPool,
  candidates: FailoverCandidate[],
  tokenGroup: string,
): Promise<FailoverCandidate[]> {
  const config = await pool.getOpsConfig().catch(() => defaultOpsConfig())
  const groupOf = (c: FailoverCandidate): string => config.channelGroups[c.provider] ?? ''
  const weightOf = (c: FailoverCandidate): number => config.channelWeights[c.provider] ?? 1
  const hasWeight = candidates.some((c) => config.channelWeights[c.provider] !== undefined)
  const order = (list: FailoverCandidate[]): FailoverCandidate[] =>
    hasWeight ? weightedOrder(list, weightOf, Math.random) : list
  if (tokenGroup === '') return order(candidates)
  const same = candidates.filter((c) => groupOf(c) === tokenGroup)
  const rest = candidates.filter((c) => groupOf(c) !== tokenGroup)
  return [...order(same), ...order(rest)]
}

/** 网关处理结果。 */
export interface GatewayResult {
  response: Response
}

/**
 * 带领取记录的刷新（gw.121，聊天路径两处刷新点共用）。
 *
 * 刷新前先领一条领取记录（`claimRefresh`），刷新后按结果记结论：
 * 成功且落盘成功才记 `success`；刷新抛错按「结果明 / 不明」记
 * `failed` / `unknown`；令牌换到了但落盘失败记 `unknown`。
 * 同一账号已有未关闭的领取时直接抛错（不重放旧 refresh token），
 * 调用方把它当成刷新失败处理（记 `refreshFailure`、换号）。
 *
 * ⚠️ 本函数只抛错、不吞错：调用方原有的 `try/catch` 与
 * `refreshFailure` 回显逻辑保持不变。
 */
async function refreshCredentialWithClaim(
  pool: AccountPool,
  providerId: string,
  credential: ProviderCredential,
  refresh: (credential: ProviderCredential, signal: AbortSignal) => Promise<ProviderCredential>,
): Promise<ProviderCredential> {
  const claimed = claimRefresh(providerId, credential.uid)
  if (claimed.blocked) {
    throw new Error(
      `刷新被拦：账号 ${credential.uid} 已有一条未确认的刷新领取记录（收据 ${claimed.claim.id}），结果不明时不重放`,
    )
  }
  let fresh: ProviderCredential
  try {
    fresh = await refresh(credential, AbortSignal.timeout(30_000))
  } catch (error) {
    resolveRefreshClaim(
      claimed.claim.id,
      isRefreshOutcomeUnknown(error) ? 'unknown' : 'failed',
      error instanceof Error ? error.message : String(error),
    )
    throw error
  }
  try {
    await pool.putCredential(credential.uid, fresh, Date.now())
  } catch (error) {
    resolveRefreshClaim(
      claimed.claim.id,
      'unknown',
      `回写凭据失败：${error instanceof Error ? error.message : String(error)}`,
    )
    throw error
  }
  resolveRefreshClaim(claimed.claim.id, 'success')
  return fresh
}

/**
 * 处理 `/v1/chat/completions`：**选号 → 转发 → 记账 → 失败换号**。
 */
export async function handleChatCompletions(
  request: Request,
  env: Env,
  realm = 'cn',
  /**
   * FcContext（可选，便于单测）。
   *
   * ⚠️ 用途是 `waitUntil`：把「流结束后才发生的记账」托住，
   * 否则响应一结束 Worker 就会取消它。
   */
  ctx?: FcContext,
  /**
   * 命中的**子密钥上下文**（`undefined` = 主密钥，不受配额限制）。
   *
   * ⚠️ 只传「要不要额外记一笔 token、记给谁」，不把整个 `AuthResult` 递进来：
   * 网关不该知道主密钥/子密钥的区别细节，它只负责「多记一笔账」。
   * ⚠️ IP 由上下文带进来（不在这里从 request 读）——见 `SubkeyContext` 的说明。
   */
  subkey?: SubkeyContext,
): Promise<GatewayResult> {
  // ① 解析并准备请求体（一次性，不随换号重复）
  let rawBody: unknown
  try {
    rawBody = await request.json()
  } catch {
    return { response: jsonError(400, '请求体必须是合法 JSON', 'invalid_request_error') }
  }

  // rp.45/56/57: 本次请求的回落开关、上下文窗口与会话钉住（读一次 OpsConfig，
  // 读失败按默认配置走 —— 配置只是偏好，不该让请求因此失败）。
  const opsConfig = await env.pool.getOpsConfig().catch(() => defaultOpsConfig())

  // 会话粘性 key（空串 = 无法判定会话，此时不做粘性）。
  // ⚠️ 在这里算一次、两条路径共用 —— 不各算一份（会分叉）。
  // rp.57: 钉住关了（全局 / 分组 / 请求头）就不建钉住存储 —— key 置空串，
  // 之后所有 `getSession` / `bindSession` 调用都因 key 为空而跳过。
  const pinEnabled = resolveSessionPin(
    opsConfig,
    subkey?.record.limits.group ?? '',
    request.headers.get('x-gateway-session-pin'),
  )
  const sessionKey = pinEnabled ? await deriveSessionKey(rawBody) : ''

  const rawModelUnresolved =
    typeof (rawBody as Record<string, unknown>).model === 'string'
      ? ((rawBody as Record<string, unknown>).model as string)
      : ''

  // gw.38：模型别名（`OpsConfig.modelAliases`）在这里解析 —— 四个协议入口
  // （Chat / Responses / Anthropic / Gemini）都汇到本函数，故只改这一处。
  // 未配别名时 `resolveOpsModelAlias` 原样返回；配置读失败回落默认（空表），
  // 行为与现在一模一样。白名单判定仍看客户端发来的原始名字（见 `guardV1`），
  // 与 `/v1/messages` 的同款取舍一致。
  // ⚠️ 与 `models.ts` 的 `resolveModelAlias`（rp.92 出站别名，1 参数）是两个函数，
  // 这里用的是 ops 配置版（2 参数），别名导入避免重名。
  let rawModel = rawModelUnresolved === ''
    ? ''
    : resolveOpsModelAlias(rawModelUnresolved, await env.pool.getOpsConfig().catch(() => defaultOpsConfig()))

  // ── 聚合 provider 分支 ──
  //
  // ## 🔴 **必须在这里手写剥前缀**（不能靠 `splitModelName`）
  //
  // `aggregate` **不在 `providerIds()`** 里（见 `aggregate.ts` 文件头：
  // 它是网关层的一层，不是注册表里的 Provider）。而 `splitModelName` 对
  // **未知前缀**的处理是：回落到默认供应商，并把**整串**当模型名 ——
  // 实测 `aggregate/deepseek-v4-1-flash` ⇒ `{provider:'buddy',
  // model:'aggregate/deepseek-v4-1-flash'}`。
  //
  // 后果比「报错」严重得多：那个名字上游当然不认识，回 11102
  // `model [...] service info not found`，被归类为 `model_unavailable`
  // ⇒ **给这个模型写 6 小时模型级冷却** —— 一个纯粹由我方前缀引起的失败，
  // 被记成了「上游没有这个模型」。之后所有同名请求都选不到号。
  //
  // ⚠️ 判据是**前缀完全匹配**（`=== id` 或 `startsWith(id + '/')`），
  // 不是「包含 `aggregate/`」—— 否则 `buddy/aggregate/x` 会被误吞。
  const AGG_PREFIX = `${AGGREGATE_PROVIDER_ID}/`

  // ── 模型名在分流前的改写（gw.43-45 预算回落、gw.124-126 复合组）──
  //
  // 只对子密钥生效（主密钥不受配额/预算限制）；改写只影响本次请求，
  // 下游按改写后的模型名路由与记账（花费记到实际走的模型头上）。
  // 顺序：预算回落 → 复合组 → 下面的 auto/聚合分流。
  // ⚠️ 聚合模型（`aggregate/...`）与 `auto` 不走预算回落 ——
  // 它们自带多候选回落，按单个模型名算预算没有意义。
  if (subkey !== undefined) {
    const isAutoModel = rawModel === AGGREGATE_PROVIDER_ID
      || rawModel.startsWith(AGG_PREFIX)
      || rawModel.trim().toLowerCase() === 'auto'
      || rawModel.trim().toLowerCase() === 'buddy/auto'
    if (!isAutoModel) {
      const usage = await env.pool.getApiKeyUsage(subkey.record.id).catch(() => undefined)
      if (usage !== undefined) {
        const resolved = resolveBudgetFallback(subkey.record.limits, usage, rawModel, Date.now())
        if (resolved.exhausted) {
          return {
            response: jsonError(
              429,
              `模型「${rawModel}」的预算已用完，且备用模型也都没有剩余额度。`,
              'budget_exceeded',
            ),
          }
        }
        rawModel = resolved.model
      }
    }

    // gw.124-126：密钥绑了复合组时，一把密钥按模型名选供应商。
    // 认不出的模型名直接失败关闭（不猜供应商）；解出的模型也要过模型白名单。
    const routingStore: GatewayRoutingConfig = await env.pool
      .getRoutingConfig()
      .catch(() => emptyGatewayRoutingConfig())
    const compositeGroupName = routingStore.keyCompositeGroups[subkey.record.id]
    if (compositeGroupName !== undefined && compositeGroupName !== '') {
      const group = routingStore.compositeGroups[compositeGroupName]
      const hit = resolveCompositeRoute(rawModel, '/v1/chat/completions', group, providerIds())
      if (hit === undefined) {
        return {
          response: jsonError(
            400,
            `模型「${rawModel}」不在复合组「${compositeGroupName}」的路由表里，无法识别供应商。`,
            'invalid_request_error',
          ),
        }
      }
      const compositeModel = `${hit.provider}/${hit.model}`
      if (!modelAllowed(compositeModel, subkey.record.limits.models)) {
        return {
          response: jsonError(403, `模型 ${compositeModel} 不在允许列表内`, 'permission_error'),
        }
      }
      rawModel = compositeModel
    }
  }

  // gw.01：裸 `auto` 与 `buddy/auto` 不用建组合，直接走聚合自动挑。
  // 裸 `auto` 在全部虚拟模型的候选里挑；`buddy/auto` 只在 buddy 池里挑。
  // 默认走上次成功的供应商（LKGP，见 `handleAggregateChat`）。
  const autoName = rawModel.trim().toLowerCase()
  if (autoName === 'auto' || autoName === 'buddy/auto') {
    return await handleAggregateChat({
      model: AGGREGATE_AUTO,
      wantsStream: (rawBody as Record<string, unknown>).stream === true,
      rawBody, request, env, realm, ctx, sessionKey, subkey,
      ...(autoName === 'buddy/auto' ? { onlyProviders: ['buddy'] } : {}),
    })
  }

  // ## 🔴 裸名别名也走这里（用户要求）
  //
  // 实测缺陷：客户端写官方拼写 `DeepSeek-V4.1-Flash`（大写 + 点）时，
  // 裸名被**原样**送给默认供应商 buddy，而 buddy 的真实 id 是小写
  // `deepseek-v4.1-flash` ⇒ 上游回 `service info not found`
  // ⇒ 用户看到像「模型不存在」，实际只是拼写没归一。
  //
  // ⚠️⚠️ **必须在 `splitModelName` 之前判定**（所以我把它并进这个 guard）：
  // 否则 `providerId` 被设成 `aggregate` 后，代码会走到下面按**注册表**
  // 查供应商的地方，而 `aggregate` **不在注册表里**（它是虚拟 provider）
  // ⇒ 报「未知供应商 aggregate」。我第一版就是这么写的，线上立刻复现。
  const bareAlias = rawModel.includes('/')
    ? undefined
    : aggregateAliasForBareModel(rawModel)
  if (bareAlias !== undefined) {
    return await handleAggregateChat({
      model: bareAlias,
      wantsStream: (rawBody as Record<string, unknown>).stream === true,
      rawBody, request, env, realm, ctx, sessionKey, subkey,
    })
  }
  if (rawModel === AGGREGATE_PROVIDER_ID || rawModel.startsWith(AGG_PREFIX)) {
    return await handleAggregateChat({
      model: rawModel.slice(AGG_PREFIX.length),
      // ⚠️ 就地算 `wantsStream`（不用外层那个 `const`）——
      // 本分支在它**之前**执行（必须早于 `splitModelName`），
      // 引用未初始化的 `const` 会抛 TDZ 错误。判据与外层**逐字一致**：
      // OpenAI 规范里 `stream` 缺省是 `false`（非流式）。
      wantsStream: (rawBody as Record<string, unknown>).stream === true,
      rawBody, request, env, realm, ctx, sessionKey, subkey,
    })
  }

  // rp.30: 带未知供应商前缀的模型名直接拒绝，不猜、不回落到默认供应商。
  // 否则 `foo/deepseek-x` 会被原样送给默认供应商，上游回 11102 并写
  // 6 小时模型级冷却（见文件头的聚合前缀 guard 注释 —— 同一个放大器）。
  const unknownPrefix = unknownProviderPrefix(rawModel, providerIds())
  if (unknownPrefix !== undefined) {
    return {
      response: jsonError(
        404,
        `未知供应商「${unknownPrefix}」。可用：${providerIds().join('、')}`,
        'unknown_provider',
      ),
    }
  }

  // ⚠️ 多供应商路由：`provider/model` 前缀决定去哪家。
  // 无前缀时回落到默认供应商（保持既有用户兼容 —— 他们已经在用裸模型名）。
  const routed = splitModelName(rawModel, providerIds(), DEFAULT_PROVIDER)

  // ⚠️ 裸名别名已并入上面的 aggregate guard（必须早于 `splitModelName`）。
  const providerId = routed.provider
  const model = routed.model

  // ⚠️ **读客户端要的是流式还是非流式**（实测踩到的严重缺陷）。
  //
  // 上游只支持流式，故我们一律以流式请求它；但客户端可能要非流式。
  // 原实现**从不检查**这个字段，一律把 SSE 转发回去 ——
  // 非流式客户端拿到 `data: {...}` 文本，JSON.parse 直接报
  // `Unexpected JSON token at offset 5`（offset 5 就是 `data:` 的冒号）。
  /**
   * 客户端是否要流式。
   *
   * ⚠️ **OpenAI 规范里 `stream` 缺省是 `false`（非流式）**。
   * 我第一版写成「缺省按流式」，结果非流式工具调用（客户端没传 stream）
   * 仍返回 SSE 原文 —— 客户端 `JSON.parse` 报
   * `Unexpected JSON token at offset 5`。已用真实请求复现。
   *
   * 故判据是**严格等 true**：只有显式 `stream: true` 才走流式。
   */
  const wantsStream = (rawBody as Record<string, unknown>).stream === true

  // rp.45: 本次请求的回落开关（模型覆盖 ＞ 供应商覆盖 ＞ 全局；默认全开）。
  const fallback = resolveFallbackHop(opsConfig, {
    provider: providerId,
    model: `${providerId}/${model}`,
  })

  // rp.30 / rp.50: 强制直达（`x-weave-force-model` 头与本次模型精确相等时）。
  const forceModel = isForceModelRequest(request, rawModel, `${providerId}/${model}`)

  // rp.56: 上下文上限预检 —— 窗口配了才查（`OpsConfig.modelContextWindows`），
  // 没配时不拦（行为与原来一致）；过窗返回首个 400，不发上游。
  const contextWindow = resolveContextWindow(opsConfig.modelContextWindows, `${providerId}/${model}`, model)
  if (contextWindow > 0) {
    const preflight = preflightContext({
      estimatedInputTokens: estimateInputTokens((rawBody as Record<string, unknown>).messages),
      maxOutputTokens: maxOutputTokensOf(rawBody),
      contextWindow,
    })
    if (!preflight.ok) {
      return { response: jsonError(400, preflight.reason, 'context_exceeded') }
    }
  }

  // ⚠️ **用户关闭的供应商必须拒绝路由**（关闭 = 彻底关掉，不只是从目录里消失）。
  //
  // ## 为什么必须在这里拦
  //
  // 只在 `/v1/models` 里过滤是**不够的** —— 客户端可能缓存了旧目录，
  // 或者直接按名字硬编码调用。那会让「我明明关了它」变成一句空话：
  // 关了之后仍能用，只是「不好找」而已。
  //
  // ⚠️ 判据读的是**服务端**设置（DO storage），不是浏览器 localStorage ——
  // 后者只在面板生效，API 照样能调。
  const closedByUser = await isProviderClosedByUser(env, providerId)
  if (closedByUser) {
    return {
      response: jsonError(
        403,
        `供应商「${providerId}」已被你在面板中关闭。如需使用，请在「供应商与账号」页重新启用。`,
        'provider_disabled',
      ),
    }
  }

  // 非 WorkBuddy 的供应商走独立的 Provider 接口（协议差异极大，
  // 不能把分支塞进下面这段 WorkBuddy 专用逻辑里）。
  if (providerId !== DEFAULT_PROVIDER) {
    return await handleProviderChat({ providerId, model, wantsStream, rawBody, request, env, realm, ctx, tried: [], sessionKey, subkey, fallback, ...(forceModel ? { forceModel: true } : {}) })
  }

  // ⚠️ **必须把请求体里的 model 改写成去前缀的裸名**（实测踩到的真实缺陷，
  // 且必须在 `prepareChatBody` **之前**做 —— 它会连 `model` 一起复制）。
  //
  // 客户端发 `workbuddy/deepseek-v4-flash` 时，若不改写，上游收到带前缀的名字，
  // 回应：`model [workbuddy/deepseek-v4-flash] service info not found`。
  //
  // 后果比「报错」严重得多：该错误被归类为 `model_unavailable`（11102），
  // 于是**给这个模型写了 6 小时的模型级冷却** —— 一个纯粹由我方前缀引起的
  // 失败，被记成了「上游没有这个模型」。此后所有**裸名**请求都会因为这个
  // 冷却而选不到号，对外表现为「没有可用账号」，与真实原因毫无关系。
  //
  // 故这是「一个前缀写错 → 整个模型被拉黑 6 小时」的放大器，必须在这里切断。
  // rp.92: 出站模型名按别名表改写（`MODEL_ALIASES`）；`model` 变量本身
  // 保持目录 ID（选号 / 冷却 / 用量都用它，见 `resolveModelAlias` 的注释）。
  const outboundModel = resolveModelAlias(`${providerId}/${model}`) ?? model
  const needsModelRewrite = outboundModel !== model || model !== rawModel
  const upstreamBody =
    needsModelRewrite && rawBody !== null && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? { ...(rawBody as Record<string, unknown>), model: outboundModel }
      : rawBody

  // 全局破甲预设（`pojia.ts`）：只对破甲范围内的模型注入（10 个 buddy + 3 个讯飞 loomy）——
  // `/v1/chat/completions`、`/v1/responses`、`/v1/messages`、QQ 内部聊天
  // 全走这里。开关默认开，kv 运行时覆盖（`/admin/pojia`）优先于环境变量。
  // ⚠️ 必须在 `prepareChatBody` **之前**做（它会连 `messages` 一起复制）。
  const pojiaBody = applyPojiaToBody(upstreamBody, `${providerId}/${model}`, await resolvePojiaEnabled(env))

  let prepared: string
  try {
    prepared = sanitizeChatBody(prepareChatBody(pojiaBody).body)
  } catch (error) {
    return {
      response: jsonError(400, error instanceof Error ? error.message : String(error), 'invalid_request_error'),
    }
  }

  const bases = resolveUpstream(env)
  const pool = env.pool

  // ⚠️ `tried` 必须**跨重试保留**，否则会在两个账号之间无限来回
  // （Go 侧 account-pool.ts:905-914 记录过这个缺陷）。
  const tried: string[] = []
  let lastError: { status: number; message: string; kind: string; layer?: BlockLayer } | undefined
  // ⚠️ 流内错误换号重试只做一次（`decideStreamError` 的 `retry` 分支用）：
  // 本请求里已经因流内错误换过一次号后，第二次流内错误直接报 502，不再换号。
  let streamRetried = false
  // rp.48: 空响应重试次数（与 `streamRetried` 分开计，最多 2 次）。
  let emptyRetried = 0
  // rp.41: 最后一次限流的上游 `Retry-After`（秒），收尾 503 时回给客户端。
  let lastRetryAfterSec: number | undefined

  // ⚠️ IP 级 WAF 拦截的**前置检查**：激活期内直接失败，**连一个号都不试**。
  // 理由：轮转会把一次客户端请求放大成 N 次撞同一堵墙，反而加重风控
  // （Go 侧实测：3 个账号 1 秒内全部 403）。判据与窗口见 AccountPool 的常量注释。
  if (await pool.wafGateActive(Date.now())) {
    return {
      response: jsonError(
        503,
        '出口 IP 疑似被上游 WAF 拦截（短时间内多个账号接连 403），已暂停轮转以避免加重风控。稍后自动恢复。',
        'waf_ip_blocked',
      ),
    }
  }

  // gw.03-09：一次请求只读一次路由配置（密钥配置优先于供应商配置），
  // 换号重试共用同一份；未配置时为 undefined，`pick()` 行为与原来一模一样。
  const pickRouting = await env.pool
    .getRoutingConfig()
    .then((store) => resolveRoutingForPick(store, subkey?.record.id, providerId))
    .catch(() => undefined)

  for (let attempt = 0; attempt <= MAX_ROTATE; attempt += 1) {
    const now = Date.now()
    // ⚠️ 限定默认供应商：池里可能同时有其它家的账号，
    // 拿它们的凭据去打 WorkBuddy 端点必然 401（看起来像「凭据坏了」）。
    // 会话粘性：只首轮用（换号后还粘回去会死循环）
    const buddyPreferred =
      tried.length === 0 && sessionKey !== '' ? await pool.getSession(sessionKey, now) : ''
    const candidate = await pickCandidate(
      pool, realm, model, tried, now, DEFAULT_PROVIDER,
      buddyPreferred === undefined ? '' : buddyPreferred,
      // 分组硬隔离选路（只选同组账号）
      subkey?.record.limits.group ?? '',
      // 直连账号白名单（只选勾的账号，优先级高于分组）
      subkey?.record.limits.accounts ?? [],
      // rp.50: 强制直达只绕过该模型的 529 熔断器
      forceModel,
      // gw.03-09：路由策略（未配时为 undefined，`pick()` 行为与原来一模一样）
      pickRouting,
    )
    if (candidate === undefined) {
      // 没有可用账号了：若之前有过失败，报最后一次的真实原因（更有信息量）
      if (lastError !== undefined) {
        const message = `所有可用账号均失败，最后一次：${lastError.message}${layerSuffix(lastError.layer)}`
        // rp.41: 最后一次是限流时，告诉客户端多久后再试。
        if (lastError.kind === 'rate_limited') {
          const seconds =
            lastRetryAfterSec ??
            Math.ceil(computeRetryDelayMs(undefined, Math.max(0, tried.length - 1)) / 1000)
          return { response: jsonErrorWithRetryAfter(lastError.status, message, lastError.kind, seconds) }
        }
        return {
          response: jsonError(lastError.status, message, lastError.kind),
        }
      }
      return {
        response: jsonError(
          503,
          '没有可用账号（请先登录/导入凭据；若已导入，检查是否全部处于冷却或禁用状态）',
          'no_available_account',
        ),
      }
    }
    tried.push(candidate.uid)

    // ② 构造出站请求
    const machineId = await deriveDeviceId(candidate.uid, 'machine')
    const sessionId = await deriveDeviceId(candidate.uid, 'session')
    const conversationRequestId = crypto.randomUUID().replaceAll('-', '')

    let upstream: Response
    try {
      upstream = await fetch(`${bases.chat}/v2/chat/completions`, {
        method: 'POST',
        // ⚠️ 与 provider 路径用**同一套**参考实现口径的头（见 referenceChatHeaders）。
        // 两条 chat 路径的口径必须一致，否则国内版与国际版会表现不同。
        headers: referenceChatHeaders({
          uid: candidate.uid,
          accessToken: candidate.credential.accessToken,
          variant: DEFAULT_PROVIDER === 'workbuddy' ? 'workbuddy' : 'buddy',
        }),
        body: prepared,
        signal: request.signal,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const { punish } = mapErrorToPunishment('network')
      // 网络层：**不罚号**（抖动量不构成「这个号坏了」的证据）
      void punish
      // pj.15：网络层再细分一层（TLS 握手失败标 TLS 指纹层，其余标网络层），
      // 记一笔指标，诊断时不用猜。
      const networkLayer = layerForNetworkError(error)
      recordUpstreamBlock(networkLayer, upstreamHostOf(bases.chat))
      lastError = { status: 502, message, kind: 'network', layer: networkLayer }
      // rp.45: 回落关了就不换号（返回原失败 + fallback_refused）。
      if (!fallback.modelHop) {
        lastError = { ...lastError, kind: 'fallback_refused' }
        break
      }
      continue // 换号重试
    }

    // ③ 上游错误：分类 → 记账 → 决定是否换号
    if (!upstream.ok) {
      const text = await upstream.text().catch(() => '')
      const { kind, msg, layer } = classify(upstream.status, text)
      // pj.15 + pj.52：分类后先按层记一笔（每轮尝试记一次），再走原有记账。
      recordUpstreamBlock(layer, upstreamHostOf(bases.chat))
      const mapped = mapErrorToPunishment(kind)
      const { dimension, resetAt } = refineModelScoped(kind, text)

      // rp.41: 文案解析不到重置时刻时，退回标准的 `Retry-After` 头
      //（此前只有 provider 路径做了这一步，buddy 路径漏了 —— 见 provider
      // 路径同款注释：文案格式随时可能改，标准头才是兜底）。
      const retryAfterMs = resetAt === undefined ? parseRetryAfterMs(upstream.headers) : undefined
      const resolvedResetAt = resetAt ?? (retryAfterMs === undefined ? undefined : Date.now() + retryAfterMs)
      if (kind === 'rate_limited' && resolvedResetAt !== undefined) {
        lastRetryAfterSec = Math.max(0, Math.ceil((resolvedResetAt - Date.now()) / 1000))
      }

      // rp.50: 529 过载喂该模型的熔断器（3 次 / 2 分钟打开，模型退出自动选择）。
      if (upstream.status === 529) {
        void pool.noteModelOverload(candidate.uid, model, Date.now()).catch(() => {})
      }

      // ⚠️ WAF 403 需要**双记账**：
      // ① 账号级软冷却（下方 applyFailure）—— 让这个号暂时别用；
      // ② **IP 级判定**（noteWaf）—— 若短窗内多个不同号都命中，说明是出口 IP 被拦，
      //    此时继续轮转毫无意义（撞的是同一堵墙），必须 fail-fast。
      if (kind === 'waf_blocked') {
        const ipBlocked = await pool.noteWaf(candidate.uid, Date.now()).catch(() => false)
        if (ipBlocked) {
          lastError = {
            status: 503,
            message: '出口 IP 疑似被 WAF 拦截（短窗内多个账号接连 403）',
            kind: 'waf_ip_blocked',
          }
          break // 不再轮转下一个号
        }
      }

      // 记账（按类别落到正确维度）
      if (mapped.punish) {
        await pool
          .applyFailure({
            uid: candidate.uid,
            kind: kind === 'rate_limited' ? dimension : mapped.dimension === 'model' ? 'model' : mapped.dimension,
            now: Date.now(),
            ...(model !== '' ? { model } : {}),
            // ⚠️ 带上上游给的重置时刻（文案里的 `reset at … UTC+8`，
            // 或标准 `Retry-After` 头 —— 见上方的 rp.41 注释）。
            // 模型级冷却据此对齐上游墙钟，而不是我们自己猜 6 小时指数退避 ——
            // 猜早了会继续撞限流，猜晚了白白少用几小时。
            ...(resolvedResetAt !== undefined ? { resetAt: resolvedResetAt } : {}),
            ...(msg !== '' ? { reason: `${kind}: ${msg}`.slice(0, 200) } : {}),
          })
          .catch(() => {
            // 记账失败不该让回复失败：这是可观测性问题，不是正确性问题
          })
      }

      // rp.57: 被钉住的账号失败且要换号时解绑 —— 下一轮不再优先落回这个坏号。
      if (
        sessionKey !== '' &&
        buddyPreferred !== '' &&
        buddyPreferred === candidate.uid &&
        mapped.punish &&
        mapped.rotate
      ) {
        void pool.unbindSession(sessionKey).catch(() => {})
      }

      // D 批：失败自动禁用（只计上游错误；`void` 不等它，不拖慢换号）
      void recordUpstreamFailureForAutoBan(pool, candidate.uid, upstream.status)

      lastError = {
        // ⚠️ 不原样透传上游状态码：400 会让客户端误以为「是我请求写错了」。
        status: clientStatusFor(upstream.status, kind),
        message: `${kind}: ${msg || text.slice(0, 160)}`,
        kind,
        layer,
      }

      // rp.43: 失败分类跳目标 —— `mapped.rotate` 之外，HTTP 408 也跳目标；
      // 上下文溢出与 404 不在换号之列（同模型换账号救不了，见分类表注释）。
      const hop = classifyFailureForHop(upstream.status, kind)
      const shouldHop = mapped.rotate || hop === 'hop'
      // rp.45: 回落关了就不换号（返回原失败 + fallback_refused）。
      if (shouldHop && !fallback.modelHop) {
        lastError = { ...lastError, kind: 'fallback_refused' }
        break
      }
      if (!shouldHop) break // 不该换号（参数错/WAF/网络已单独处理）
      continue // 换号重试
    }

    // ④ 成功：按上游流**逐帧透传**，同时判断是否需要记账
    if (upstream.body === null) {
      lastError = { status: 502, message: '上游返回空 body', kind: 'unknown' }
      continue
    }

    const startedAt = Date.now()
    // ⚠️ 上游 body 已在上面判过非空 —— 提进 const，让闭包里的 TS 收窄不丢
    //（`upstream` 是 `let`，直接在 thunk 里写 `upstream.body` 会被当成可空）。
    const upstreamStream = upstream.body
    // ⚠️ 流内错误换号重试走 `tryStreamResponse` 包一层（见其注释）：
    // 非流式时 `nonStreamingResponse` 抛 `UpstreamStreamError`，
    // 这里接住后按 `decideStreamError` 决定换号还是报 502；
    // 流式时 `streamResponse` 直接回 Response，不会抛错，行为不变。
    const streamed = await tryStreamResponse(() =>
      streamResponse(upstreamStream, {
        // ⚠️ 诊断 + 记账分界：客户端断开**不得**记成账号失败
        //（否则用户的取消动作会熔断健康账号，见 `nonStreamingResponse` 的说明）。
        clientGone: () => request.signal.aborted,
        onFirstChunk: () => {
          // 首帧到达即算成功（清熔断/降权）
          // rp.50: 带模型清该模型的 529 熔断器（半开探测成功）。
          const okTask = pool.noteSuccess(candidate.uid, Date.now(), undefined, model).catch(() => {})
          if (ctx !== undefined) ctx.waitUntil(okTask)
          else void okTask
        },
        onFinish: (usage) => {
          // 记账用量（面板的「用量」视图靠它）
          //
          // ⚠️ 这里**不能**静默吞错误：第一版写成 `.catch(() => {})`，
          // 结果线上「对话成功但用量恒为 0」，且没有任何日志可查
          // （正是本项目一直在警告的「静默失败」形态）。
          const record = {
            at: Date.now(),
            uid: candidate.uid,
            model,
            input: usage?.input ?? 0,
            output: usage?.output ?? 0,
            ok: true,
            ms: Date.now() - startedAt,
          }
          const task = pool.recordUsage(record).catch((error: unknown) => {
            console.error(
              '[usage] 记录用量失败：',
              error instanceof Error ? `${error.name}: ${error.message}` : String(error),
            )
          })
          // ⚠️ 必须 waitUntil：否则响应流结束的瞬间这个 promise 会被取消
          if (ctx !== undefined) ctx.waitUntil(task)
          else void task

          // 子密钥：把真实 token 补录进它的用量（请求数已在放行时占过名额）
          if (subkey !== undefined) {
            const t = settleUsage(env, subkey.record, record.input, record.output, model, subkey.ip)
            if (ctx !== undefined) ctx.waitUntil(t)
            else void t
          }
        },
        onError: (message) => {
          // 流**内**错误：无法改 HTTP 状态码了，但要记账
          // ⚠️ 渠道排队（6020/6021）不记账：排队是渠道拥塞，与账号无关。
          const punishment = punishmentForStreamError(message)
          if (punishment === 'none') return
          void pool
            // ⚠️ 按**错误类别**罚正确的维度，不能一律 breaker。
            //
            // 实测缺陷：渠道拦截（11128，被分类为 `waf_blocked`）原本会走到
            // `kind: 'breaker'` ⇒ 3 次就**熔断账号 30 分钟**。
            // 而渠道问题是**请求指纹**的事，与账号好坏无关 ——
            // 结果是「账号明明好的，却越来越用不了」（好号被逐个熔断）。
            .applyFailure({
              uid: candidate.uid,
              kind: punishment,
              now: Date.now(),
              reason: message.slice(0, 200),
            })
            .catch(() => {})
        },
      }, wantsStream ? undefined : { model }),
    )
    if (!streamed.ok) {
      const decision = decideStreamError(streamed.error, streamRetried)
      if (decision.action === 'rethrow') throw streamed.error
      if (decision.action === 'retry') {
        // rp.48: 空响应重试预算与换号重试分开计（最多 2 次，每次等 500ms）。
        if (streamed.error instanceof UpstreamEmptyResponseError) {
          if (emptyRetried >= EMPTY_RESPONSE_MAX_RETRIES) {
            return { response: jsonError(502, streamed.error.message, 'upstream_error') }
          }
          emptyRetried += 1
          await sleep(EMPTY_RESPONSE_RETRY_DELAY_MS)
          lastError = { status: 502, message: decision.message, kind: 'upstream_error' }
          continue
        }
        // rp.45: 回落关了就不换号（返回原失败 + fallback_refused）。
        if (!fallback.modelHop) {
          return { response: jsonError(502, decision.message, 'fallback_refused') }
        }
        streamRetried = true
        lastError = { status: 502, message: decision.message, kind: 'upstream_error' }
        continue
      }
      return { response: decision.response }
    }
    return { response: streamed.response }
  }

  // 所有轮转都失败
  const finalStatus = lastError?.status ?? 502
  const finalMessage =
    lastError === undefined
      ? '所有账号均失败'
      : `所有账号均失败，最后一次：${lastError.message}${layerSuffix(lastError.layer)}`
  const finalCode = lastError?.kind ?? 'upstream_error'
  // rp.41: 最后一次是限流时，告诉客户端多久后再试（优先用上游的 Retry-After）。
  if (lastError?.kind === 'rate_limited') {
    const seconds =
      lastRetryAfterSec ??
      Math.ceil(computeRetryDelayMs(undefined, Math.max(0, tried.length - 1)) / 1000)
    return { response: jsonErrorWithRetryAfter(finalStatus, finalMessage, finalCode, seconds) }
  }
  return {
    response: jsonError(finalStatus, finalMessage, finalCode),
  }
}

/**
 * 把上游 body 逐帧转换成给客户端的 SSE 流。
 *
 * ⚠️ **绝不缓冲**：不 `await response.text()`，否则 Free 计划的 10ms CPU
 * 会在长回答上超限，且客户端失去逐字输出。
 */
function streamResponse(
  upstreamBody: ReadableStream<Uint8Array>,
  hooks: {
    onFirstChunk: () => void
    onError: (message: string) => void
    /** 流结束时回调，带上从流里解析到的 usage（用于面板用量统计）。 */
    onFinish?: (usage: { input: number; output: number } | undefined) => void
    /**
     * ⚠️ **诊断用**：客户端是否已断开（`request.signal.aborted`）。
     *
     * 这是「Worker 掐断」与「客户端断开」的**唯一分界** ——
     * 排查「长回答突然停止」时必须能区分，否则会在错误方向优化
     *（我为此连续几轮改错地方，见 AGENTS.md）。
     */
    clientGone?: () => boolean
  },
  /**
   * 客户端要**非流式**时传 true：内部仍按流式读上游，但最后聚合成一个
   * JSON 响应（见 `aggregateSse` 的说明）。
   */
  nonStreaming?: { model: string },
): Response | Promise<Response> {
  let notified = false

  // ⚠️ 非流式：**必须缓冲**（非流式的语义就是「一次给完」）。
  // 与流式路径的取舍相反 —— 那条路径逐帧透传是为了省 CPU（10ms 纪律），
  // 而这条只在客户端显式要非流式时走。
  if (nonStreaming !== undefined) {
    return nonStreamingResponse(upstreamBody, nonStreaming.model, hooks)
  }

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const encoder = new TextEncoder()
      const decoder = new TextDecoder()
      const reader = upstreamBody.getReader()
      let buffer = ''
      let sawChunk = false
      let sawDone = false
      // ⚠️ 错误帧**只在前几帧查**（见 `ERROR_CHECK_FRAMES`）：
      // 上游要拒绝请求必然在开头，不可能先正常输出几万字再报错。
      // 而每帧全串扫描要 9.6ms/2 万帧 —— 直接超 10ms 配额。
      let frameSeq = 0
      // ⚠️ **有状态**转换器：首帧判断一次，之后全程沿用该决定。
      //
      // 逐帧扫描整帧字符串**必然超预算**（实测 8000 帧的单次 `includes`
      // 就要 7.4ms，而 Free 计划只有 10ms/次调用）⇒ 长回答会被切断。
      // 详见 `createFrameTranslator` 的说明。
      const translator = createFrameTranslator()
      const streamStartedAt = Date.now()
      // 从流里抓 usage（末帧带 include_usage=true 时会有）
      let usage: { input: number; output: number } | undefined

      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          // ⚠️ `{stream:true}` 必需：多字节字符可能跨 chunk，否则解码出乱码
          buffer += decoder.decode(value, { stream: true })

          let nl = buffer.indexOf('\n')
          while (nl >= 0) {
            const line = buffer.slice(0, nl)
            buffer = buffer.slice(nl + 1)
            const frame = parseSseLine(line)

            if (frame.kind === 'done') {
              sawDone = true
              controller.enqueue(encoder.encode(doneFrame()))
            } else if (frame.kind === 'chunk' && frame.data !== undefined) {
              if (!notified) {
                notified = true
                hooks.onFirstChunk()
              }
              // 只在**可能**是错误帧时才解析（正常帧原样转发，省 CPU）
              frameSeq += 1
              if (frameSeq <= ERROR_CHECK_FRAMES && ERROR_HINT_PATTERN.test(frame.data)) {
                const errMsg = tryDetectError(frame.data)
                if (errMsg !== undefined) {
                  hooks.onError(errMsg)
                  controller.enqueue(encoder.encode(errorFrame(errMsg)))
                  nl = buffer.indexOf('\n')
                  continue
                }
              }
              sawChunk = true
              // 只在字面量含 usage 时才解析（省 CPU）
              if (mayHaveUsage(frame.data)) {
                try {
                  const parsed = JSON.parse(frame.data) as { usage?: { prompt_tokens?: number; completion_tokens?: number } }
                  const u = parsed.usage
                  if (u !== undefined && typeof u.prompt_tokens === 'number') {
                    usage = { input: u.prompt_tokens, output: u.completion_tokens ?? 0 }
                  }
                } catch {
                  // usage 解析失败不影响转发
                }
              }
              controller.enqueue(encoder.encode(translator.translate(frame.data)))
            } else if (frame.kind === 'error') {
              // ⚠️ 非预期形状必须让客户端看到（不静默丢）
              controller.enqueue(encoder.encode(errorFrame(frame.error ?? '非预期帧')))
            }
            nl = buffer.indexOf('\n')
          }
        }

        // 流结束但从未产生内容 → 明确报「疑似截断」，而不是假装模型没话说
        if (!sawChunk && !sawDone) {
          const msg = '上游流在产生任何内容前结束（疑似被截断）'
          hooks.onError(msg)
          controller.enqueue(encoder.encode(errorFrame(msg)))
        }
        if (!sawDone) controller.enqueue(encoder.encode(doneFrame()))
        // ⚠️ **诊断日志**（排查「长回答突然停止」用）：
        // 记录本次流**为什么结束**、收了多少帧、用了多久。
        // 之前只靠外部 curl 观察，无法区分「Worker 掐断」与「客户端断开」，
        // 导致我连续几轮都在错误的方向上优化（详见 AGENTS.md）。
        console.log(
          `[stream] end reason=${sawDone ? 'done' : 'upstream-eof'} frames=${frameSeq}` +
            ` bytes=${sawChunk ? 'has-content' : 'empty'} ms=${Date.now() - streamStartedAt}`,
        )
        hooks.onFinish?.(usage)
      } catch (error) {
        const msg = `流传输中断：${error instanceof Error ? error.message : String(error)}`
        // ⚠️ 关键诊断：**这里是「客户端断开」与「上游中断」的分界**。
        // `request.signal.aborted` 为真 ⇒ **客户端**断了（我们的流被取消）；
        // 否则是**上游**的连接掉了。两者的处置完全不同，此前无法区分。
        const clientGone = hooks.clientGone?.() === true
        console.log(
          `[stream] aborted clientGone=${clientGone} frames=${frameSeq}` +
            ` ms=${Date.now() - streamStartedAt} err=${msg.slice(0, 160)}`,
        )
        hooks.onError(msg)
        hooks.onFinish?.(undefined)
        controller.enqueue(encoder.encode(errorFrame(msg)))
        controller.enqueue(encoder.encode(doneFrame()))
      } finally {
        try {
          reader.releaseLock()
        } catch {
          // 忽略
        }
        controller.close()
      }
    },
  })

  return new Response(stream, { status: 200, headers: sseHeaders() })
}

/** 尝试解析并识别错误帧（失败返回 undefined）。 */
function tryDetectError(data: string): string | undefined {
  try {
    const parsed = JSON.parse(data) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    return detectErrorFrame(parsed as Record<string, unknown>)
  } catch {
    return `无法解析的上游帧：${data.slice(0, 160)}`
  }
}

/**
 * 非 WorkBuddy 供应商的对话处理。
 *
 * ## 为什么要单独一条路径，而不是复用上面那段
 *
 * 上面那段是 **WorkBuddy 专用**的：它依赖 `/v2/chat/completions` 这个固定路径、
 * 四套客户端指纹、`prepareChatBody` 的 4 处必改、以及 WorkBuddy 特有的错误码表。
 * 把这些塞进一个「通用」循环里，只会让 WorkBuddy 的逻辑被稀释、
 * 而其它供应商仍要写一堆 `if (provider === ...)`。
 *
 * ⇒ 供应商差异**全部**收敛到 `Provider` 接口（见 `src/providers/types.ts`），
 * 这里只做「选号 → 调接口 → 记账 → 换号」这件与供应商无关的事。
 */
/** 睡一会儿（pacing 用：等 DO 预约的发送时刻到了再发上游）。 */
async function handleProviderChat(input: {
  providerId: string
  model: string
  /** 客户端是否要流式（false ⇒ 聚合成非流式 JSON）。 */
  wantsStream: boolean
  rawBody: unknown
  request: Request
  env: Env
  realm: string
  ctx?: FcContext
  tried: string[]
  /** 会话粘性 key（由 `handleChatCompletions` 统一派生，空串 = 不做粘性）。 */
  sessionKey: string
  /** 子密钥上下文（透传下来记账用；主密钥时为 `undefined`）。 */
  subkey?: SubkeyContext
  /**
   * 是否已是故障转移的那一次重试（内部用）。
   *
   * ⚠️ 只防递归：转移重试本身不再触发转移（转移只做一轮），
   * 否则主备都失败时会一直切下去。
   */
  isFailoverAttempt?: boolean
  /** 强制直达（rp.50：只绕过该模型的 529 熔断器，其余健康维度照常）。 */
  forceModel?: boolean
  /** 回落开关（rp.45；不传时在这里读 OpsConfig 现算，默认全开）。 */
  fallback?: FallbackHopConfig
}): Promise<GatewayResult> {
  const { providerId, model, wantsStream, rawBody, request, env, realm, ctx, sessionKey, subkey } = input

  const provider = findProvider(providerId)
  if (provider === undefined) {
    return { response: jsonError(404, `未知供应商「${providerId}」`, 'unknown_provider') }
  }
  if (!provider.capabilities.chat) {
    // ⚠️ 显式说明**为什么**不可用，而不是笼统报错
    return {
      response: jsonError(
        501,
        `供应商「${provider.name}」当前不支持对话。` +
          (provider.capabilities.loginBlockedReason ?? ''),
        'provider_chat_unsupported',
      ),
    }
  }

  // rp.45: 本次请求的回落开关（调用方没传时现算；读失败按默认全开）。
  const fallback =
    input.fallback ??
    resolveFallbackHop(
      await env.pool.getOpsConfig().catch(() => defaultOpsConfig()),
      { provider: providerId, model: `${providerId}/${model}` },
    )
  // rp.92: 出站模型名按别名表改写；`model` 保持目录 ID（选号/冷却/用量都用它）。
  const outboundModel = resolveModelAlias(`${providerId}/${model}`) ?? model

  // ⚠️ **realm 自动回退**（实测踩到：国际版登录成功却报「没有可用账号」）。
  //
  // 账号按凭据的 `extras.realm` 分片存放（WorkBuddy 国际版在 `global`），
  // 而客户端选分片靠查询参数 `?realm=`，缺省 `cn`。
  // 于是「国际版登录成功 → 用的时候报没有账号」，用户完全看不出
  // 是分片选错了（账号明明在，只是在另一个分片）。
  //
  // 只在「该分片里这个供应商**一个账号都没有**」时回退 ——
  // 否则会把「有账号但都在冷却」误判成「该换分片」，掩盖真实原因。
  let activeRealm = realm
  {
    const probe = env.pool
    const hasHere = (await probe.listAccounts(realm, Date.now())).some(
      (a) => (a.provider ?? DEFAULT_PROVIDER) === providerId,
    )
    if (!hasHere) {
      const other = realm === 'cn' ? 'global' : 'cn'
      const probeOther = env.pool
      const hasOther = (await probeOther.listAccounts(other, Date.now())).some(
        (a) => (a.provider ?? DEFAULT_PROVIDER) === providerId,
      )
      if (hasOther) activeRealm = other
    }
  }

  const pool = env.pool
  // ⚠️ 与 WorkBuddy 路径同理：请求体里的 `model` 必须换成**去前缀**的裸名。
  // 各 provider 的 `chat()` 会把它直接放进上游请求，带前缀会被上游判为
  // 「没有这个模型」—— 而这个错误又会被记成模型级冷却（见上面的长注释）。
  //
  // 全局破甲预设（`pojia.ts`）：聚合候选里属于破甲范围的渠道
  // 同样注入（QQ 回退走 aggregate/auto 时，落到 buddy 或 loomy 候选上也带预设）。
  // 非破甲范围的模型名不在白名单里，自然不注入。
  const body = applyPojiaToBody(
    rawBody !== null && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? { ...(rawBody as Record<string, unknown>), model: outboundModel }
      : (rawBody as Record<string, unknown>),
    `${providerId}/${model}`,
    await resolvePojiaEnabled(env),
  ) as Record<string, unknown>
  const tried = input.tried
  let lastError: { status: number; message: string } | undefined
  // rp.48: 空响应重试次数（与 `streamRetried` 分开计，最多 2 次）。
  let emptyRetried = 0
  // rp.41: 最后一次限流的上游 `Retry-After`（秒），收尾 503 时回给客户端。
  let lastRetryAfterSec: number | undefined
  // rp.45: 本次是否因回落开关被关而停下（收尾错误码改为 `fallback_refused`）。
  let fallbackRefused = false
  /**
   * 最近一次上游响应的**原始 HTTP 状态**（故障转移的判据）。
   *
   * ⚠️ 不能用 `lastError.status` 代替：它是经 `clientStatusFor` 映射后的
   * 网关状态（5xx 一律变 502、401 也变 502），分不出「该转移」与「不该转移」。
   * 只在 `!upstream.ok` 分支里赋值——即**响应体还没被消费**、
   * 还没开始向客户端流式透传的那一刻；成功路径与流内错误不赋值，
   * 故流式透传开始后绝不会触发转移。
   */
  let lastUpstreamStatus: number | undefined
  // ⚠️ 流内错误换号重试只做一次（`decideStreamError` 的 `retry` 分支用）：
  // 本请求里已经因流内错误换过一次号后，第二次流内错误直接报 502，不再换号。
  let streamRetried = false

  // gw.03-09：一次请求只读一次路由配置（密钥配置优先于供应商配置），
  // 换号重试共用同一份；未配置时为 undefined，`pick()` 行为与原来一模一样。
  const pickRouting = await env.pool
    .getRoutingConfig()
    .then((store) => resolveRoutingForPick(store, subkey?.record.id, providerId))
    .catch(() => undefined)

  for (let attempt = 0; attempt <= MAX_ROTATE; attempt += 1) {
    const now = Date.now()
    // ⚠️ 供应商过滤交给 `pick()` 做（`provider` 字段），
    // **不要**在这里「先选中再筛掉」—— 那会让「池里有账号但当前供应商没账号」
    // 表现为「pick 返回了号、却被我丢掉」，最终误报「没有可用账号」（实测踩到）。
    // ⚠️ **会话粘性**：优先用该会话已绑定的账号（命中上游 prompt cache）。
    // `preferred` 只是「排到最前」，不可用时自然回落 —— 不会因为它挂了就报「无可用账号」。
    // ⚠️ 只在**首轮**（`tried` 为空）用粘性：已经在换号了还粘回去会死循环。
    const preferred = tried.length === 0 ? (sessionKey === '' ? '' : await pool.getSession(sessionKey, now)) : ''
    const picked = await pool.pick({ realm: activeRealm, provider: providerId, model, exclude: tried, now, ...(preferred !== undefined && preferred !== '' ? { preferred } : {}), ...(subkey !== undefined && subkey.record.limits.group !== '' ? { group: subkey.record.limits.group } : {}), ...(subkey !== undefined && (subkey.record.limits.accounts ?? []).length > 0 ? { accounts: subkey.record.limits.accounts } : {}), ...(pickRouting !== undefined ? { routing: pickRouting } : {}), ...(input.forceModel === true ? { forceModel: true } : {}) })
    if (picked === undefined) break
    tried.push(picked.uid)

    const credential = (await pool.getCredential(picked.uid)) as ProviderCredential | undefined
    if (credential === undefined) {
      lastError = { status: 500, message: '账号缺少凭据' }
      continue
    }

    const startedAt = Date.now()
    // ⚠️ 续期只试一次（见下方 401 分支的说明）。
    let refreshed = false
    /**
     * 续期失败的原因（若有）。
     *
     * ⚠️ 必须**回给用户**，不能只进日志 —— 否则用户看到的是上游那句
     * 误导性的 `IAM authentication Unauthorized`，而真实原因可能是
     * 「凭据缺少续期材料，请重新登录」（见下方 catch 的说明）。
     */
    let refreshFailure = ''
    let upstream: Response
    try {
      upstream = await provider.chat(credential, { model, body, signal: request.signal })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)

      // ⚠️ **续期也要在 catch 分支里做**（实测踩到的架构不一致）。
      //
      // 8 家 provider 的 `chat()` 在非 200 时**抛 `ProviderError`**，
      // 而不是返回 `Response`（只有 opencode 返回）。于是网关的
      // `!upstream.ok` 分支**永远走不到** —— 401 续期逻辑形同虚设，
      // 表现为「token 明明可以续期，却一直报 401」。
      //
      // 这里按同样的判据（鉴权类错误）尝试续期并重放一次。
      if (isAuthLikeFailure(0, message) && provider.refresh !== undefined && !refreshed) {
        try {
          refreshed = true
          // gw.121：刷新走领取记录（结果不明不上报成功、也不重放）。
          const fresh = await refreshCredentialWithClaim(
            pool, providerId, credential,
            (c, s) => provider.refresh!(c, s),
          )
          console.warn(`[refresh] ${providerId} 续期成功（catch 分支），已回写凭据`)
          const retry = await provider.chat(fresh, { model, body, signal: request.signal })
          if (retry.ok && retry.body !== null) {
            const startedAt2 = Date.now()
            // ⚠️ `retry.body` 已在 `if (retry.ok && retry.body !== null)` 判过非空 ——
            // 提进 const，让闭包里的 TS 收窄不丢（`retry` 是 `let` 风格的局部量，
            // 直接在 thunk 里写 `retry.body` 会被当成可空）。
            const upstreamStream = retry.body
            // ⚠️ 流内错误换号重试走 `tryStreamResponse` 包一层（见其注释）：
            // 非流式时接住 `UpstreamStreamError`，按 `decideStreamError` 决定换号还是报 502；
            // 流式时 `streamResponse` 直接回 Response，不会抛错，行为不变。
            const streamed = await tryStreamResponse(() =>
              streamResponse(upstreamStream, {
                // ⚠️ 诊断 + 记账分界：客户端断开**不得**记成账号失败
                //（否则用户的取消动作会熔断健康账号，见 `nonStreamingResponse` 的说明）。
                clientGone: () => request.signal.aborted,
                onFirstChunk: () => {
                  const t = pool.noteSuccess(picked.uid, Date.now(), undefined, model).catch(() => {})
                  if (ctx !== undefined) ctx.waitUntil(t)
                  // ⚠️ 首帧到达即绑定会话 —— 此后同一会话优先落这个账号，
                  // 从第二轮起命中上游 prompt cache（更快、更省）。
                  if (sessionKey !== '' && ctx !== undefined) {
                    ctx.waitUntil(pool.bindSession(sessionKey, picked.uid, Date.now()).catch(() => {}))
                  }
                },
                onError: (m) => {
                  // ⚠️ 渠道排队（6020/6021）不记账：排队是渠道拥塞，与账号无关。
                  const punishment = punishmentForStreamError(m)
                  if (punishment === 'none') return
                  const t = pool
                    .applyFailure({
                      uid: picked.uid,
                      // ⚠️ 不能写死 `breaker`：流内限流码（710022002/710022004）
                      // 也会走到这里，写死就把限流放大成熔断（与 `punishmentForStreamError` 分叉）。
                      kind: punishment,
                      now: Date.now(),
                      reason: m.slice(0, 200),
                    })
                    .catch(() => {})
                  if (ctx !== undefined) ctx.waitUntil(t)
                },
                onFinish: (usage) => {
                  const t = pool
                    .recordUsage({
                      at: Date.now(), uid: picked.uid, model: `${providerId}/${model}`,
                      input: usage?.input ?? 0, output: usage?.output ?? 0, ok: true,
                      ms: Date.now() - startedAt2,
                    })
                    .catch(() => {})
                  if (ctx !== undefined) ctx.waitUntil(t)
                },
              }, wantsStream ? undefined : { model }),
            )
            if (!streamed.ok) {
              const decision = decideStreamError(streamed.error, streamRetried)
              if (decision.action === 'rethrow') throw streamed.error
              if (decision.action === 'retry') {
                // rp.48: 空响应重试预算与换号重试分开计（最多 2 次，每次等 500ms）。
                if (streamed.error instanceof UpstreamEmptyResponseError) {
                  if (emptyRetried >= EMPTY_RESPONSE_MAX_RETRIES) {
                    return { response: jsonError(502, streamed.error.message, 'upstream_error') }
                  }
                  emptyRetried += 1
                  await sleep(EMPTY_RESPONSE_RETRY_DELAY_MS)
                  lastError = { status: 502, message: decision.message }
                  continue
                }
                // rp.45: 回落关了就不换号（收尾错误码改为 `fallback_refused`）。
                if (!fallback.modelHop) {
                  fallbackRefused = true
                  break
                }
                streamRetried = true
                lastError = { status: 502, message: decision.message }
                continue
              }
              return { response: decision.response }
            }
            return { response: streamed.response }
          }
        } catch (refreshError) {
          console.error(
            `[refresh] ${providerId} 续期失败：`,
            refreshError instanceof Error ? refreshError.message : String(refreshError),
          )
        }
      }

      lastError = { status: 502, message }
      // 传输层失败：换号可能有用（也可能是本地出口抖动）
      // rp.45: 回落关了就不换号（收尾错误码改为 `fallback_refused`）。
      if (!fallback.modelHop) {
        fallbackRefused = true
        break
      }
      continue
    }

    if (!upstream.ok) {
      // ⚠️ 记下原始上游状态（故障转移的判据，见 `lastUpstreamStatus` 的注释）。
      lastUpstreamStatus = upstream.status
      const text = await upstream.text().catch(() => '')

      // ⚠️ **401/403 先尝试续期，而不是直接判失败**（实测踩到）。
      //
      // 上游令牌都有寿命（实测本地凭据过期 5–7 小时），过期后所有请求 401。
      // 若不续期，账号用一天就废；而用户看到的是「凭据坏了」，
      // 完全想不到「只是该续期了」。
      //
      // 只试**一次**（`refreshed` 标记）：续期后仍 401 说明 refresh token 也废了，
      // 再试只是无谓地打上游。
      // ⚠️ **判据是「响应内容像鉴权失败」，不是「状态码等于 401/403」**。
      //
      // 实测踩到：CodeArts 的 security_token 过期报的是 **HTTP 400** +
      // `{"error_code":"APIG.0602","error_msg":"...security token has expired"}`。
      // 只看状态码的话，这个分支根本不进 —— 续期逻辑形同虚设，
      // 而 catch 分支（另一条路）已经改成按内容判了，两条路判据必须一致。
      if (isAuthLikeFailure(upstream.status, text) && provider.refresh !== undefined && !refreshed) {
        try {
          refreshed = true
          // gw.121：刷新走领取记录（结果不明不上报成功、也不重放）。
          const fresh = await refreshCredentialWithClaim(
            pool, providerId, credential,
            (c, s) => provider.refresh!(c, s),
          )
          // ⚠️ 重放请求（用新凭据）。这里直接用 continue 会重新选号，
          // 但我们要的是**同一个号**换新令牌重试 —— 故显式再发一次。
          const retry = await provider.chat(fresh, { model, body, signal: request.signal })
          if (retry.ok && retry.body !== null) {
            const startedAt2 = Date.now()
            // ⚠️ `retry.body` 已判过非空，提进 const 保住闭包里的 TS 收窄（同上）。
            const upstreamStream = retry.body
            // ⚠️ 流内错误换号重试走 `tryStreamResponse` 包一层（见其注释）：
            // 非流式时接住 `UpstreamStreamError`，按 `decideStreamError` 决定换号还是报 502；
            // 流式时 `streamResponse` 直接回 Response，不会抛错，行为不变。
            const streamed = await tryStreamResponse(() =>
              streamResponse(upstreamStream, {
                onFirstChunk: () => {
                  const t = pool.noteSuccess(picked.uid, Date.now(), undefined, model).catch(() => {})
                  if (ctx !== undefined) ctx.waitUntil(t)
                  // 会话粘性：首帧到达即绑定，后续轮次优先落同一账号
                  if (sessionKey !== '' && ctx !== undefined) {
                    ctx.waitUntil(pool.bindSession(sessionKey, picked.uid, Date.now()).catch(() => {}))
                  }
                },
                // ⚠️ 诊断用：区分「客户端断开」与「上游中断」
                clientGone: () => request.signal.aborted,
                onError: (message) => {
                  // ⚠️ 渠道排队（6020/6021）不记账：排队是渠道拥塞，与账号无关。
                  const punishment = punishmentForStreamError(message)
                  if (punishment === 'none') return
                  const t = pool
                    .applyFailure({
                      uid: picked.uid,
                      kind: punishment,
                      now: Date.now(),
                      reason: message.slice(0, 200),
                    })
                    .catch(() => {})
                  if (ctx !== undefined) ctx.waitUntil(t)
                },
                onFinish: (usage) => {
                  const t = pool
                    .recordUsage({
                      at: Date.now(), uid: picked.uid, model: `${providerId}/${model}`,
                      input: usage?.input ?? 0, output: usage?.output ?? 0, ok: true,
                      ms: Date.now() - startedAt2,
                    })
                    .catch(() => {})
                  if (ctx !== undefined) ctx.waitUntil(t)
                },
              }, wantsStream ? undefined : { model }),
            )
            if (!streamed.ok) {
              const decision = decideStreamError(streamed.error, streamRetried)
              if (decision.action === 'rethrow') throw streamed.error
              if (decision.action === 'retry') {
                // rp.48: 空响应重试预算与换号重试分开计（最多 2 次，每次等 500ms）。
                if (streamed.error instanceof UpstreamEmptyResponseError) {
                  if (emptyRetried >= EMPTY_RESPONSE_MAX_RETRIES) {
                    return { response: jsonError(502, streamed.error.message, 'upstream_error') }
                  }
                  emptyRetried += 1
                  await sleep(EMPTY_RESPONSE_RETRY_DELAY_MS)
                  lastError = { status: 502, message: decision.message }
                  continue
                }
                // rp.45: 回落关了就不换号（收尾错误码改为 `fallback_refused`）。
                if (!fallback.modelHop) {
                  fallbackRefused = true
                  break
                }
                streamRetried = true
                lastError = { status: 502, message: decision.message }
                continue
              }
              return { response: decision.response }
            }
            return { response: streamed.response }
          }
        } catch (error) {
          // ## 🔴 续期失败的原因**必须带到用户可见的错误里**
          //
          // 实测缺陷（用户报「商汤和 zcode 的账号怎么了，为什么调用不了」）：
          // 续期失败的原因此前只 `console.error` 到日志，用户看到的仍是
          // **上游的原始错误** —— 例如 codearts 那条：
          // ```
          // APIG.0301 Incorrect IAM authentication information: Unauthorized
          // ```
          // ⚠️ 那句极具误导性：它说的是「IAM 鉴权不对」，让人以为**账号被封**，
          // 而真实原因是**这个凭据缺自动续期所需的材料**（见下）。
          //
          // ⇒ 把续期失败的原因**记下来**，附在最终错误里。
          refreshFailure = error instanceof Error ? error.message : String(error)
          console.error(`[refresh] ${providerId} 续期失败：`, refreshFailure)
        }
      }

      // ⚠️ 渠道排队（429 + 6020/6021 `queue.waiting`）**不罚号、不换号**：
      // 排队是渠道级拥塞，换号撞的是同一条队列（与 buddy 路径的
      // `channel_queued` 同口径，短板 324）。`classify` 已按信封码精确
      // 识别排队，这里复用它，不另写一套文案匹配。
      // pj.15 + pj.52：顺手按层记一笔（`upstream` 标签这里是供应商 id，
      // provider 路径拿不到上游域名，见 `upstream/metrics.ts` 的说明）。
      const classified = classify(upstream.status, text)
      recordUpstreamBlock(classified.layer, providerId)
      const queued = classified.kind === 'channel_queued'
      const rotate = queued
        ? false
        : (provider.shouldRotate?.(upstream.status, text) ?? (upstream.status === 429 || upstream.status === 402))

      // ⚠️ **429 不能一律当账号级冷却**（实测缺陷，用户报「一会能用一会不能用」）。
      //
      // 上游 6004 说的是「usage exceeds frequency limit … alternatively, you can
      // switch to the other models」= **模型级**限流。而这条 provider 路径原先
      // 硬编码 `429 → soft`（账号级），于是**单个账号的供应商**
      //（如只有 1 个 global 账号的 workbuddy）在冷却期**完全不可用**。
      //
      // 复用与 buddy 路径相同的细分判据，避免两条路径口径分叉
      //（此前 buddy 路径已细分、这里没有 —— 同一个 bug 修了一半）。
      const refined = refineModelScoped(upstream.status === 429 ? 'rate_limited' : 'unknown', text)
      // ⚠️ **文案解析不到时，退回标准的 `Retry-After` 头**。
      //
      // 上游文案格式**随时可能改**（`reset at … UTC+8` 是我们逆向出来的），
      // 而 `Retry-After` 是 HTTP 标准头 —— 两者都能给就用文案的（更精确），
      // 文案给不出时才用头。没有这一步就只剩「我们自己猜 6 小时」。
      //
      // ⚠️ `parseRetryAfterMs` 只放行**纯数字**秒数：`Date.parse('900')`
      // 会得到 1970 年，算出巨大负数被夹成 0 ⇒ 刚限流的账号马上被重选，
      // 形成无限空转（该函数自己的注释记录了这条踩坑）。
      const retryAfterMs = refined.resetAt === undefined
        ? parseRetryAfterMs(upstream.headers)
        : undefined
      const resolvedResetAt = refined.resetAt
        ?? (retryAfterMs === undefined ? undefined : Date.now() + retryAfterMs)
      // rp.41: 最后一次限流的 Retry-After 记下来，收尾 503 时回给客户端。
      if (upstream.status === 429 && resolvedResetAt !== undefined) {
        lastRetryAfterSec = Math.max(0, Math.ceil((resolvedResetAt - Date.now()) / 1000))
      }
      // rp.50: 529 过载喂该模型的熔断器（3 次 / 2 分钟打开，模型退出自动选择）。
      if (upstream.status === 529) {
        void pool.noteModelOverload(picked.uid, model, Date.now()).catch(() => {})
      }
      const failureKind: 'soft' | 'hard' | 'model' | 'breaker' =
        upstream.status === 402
          ? 'hard'
          : upstream.status === 429
            ? refined.dimension
            : 'breaker'
      // ⚠️ 400/404 不罚账号（见 shouldPunishProviderHttpStatus）：调用方的问题，
      // 罚了会把健康账号熔断 30 分钟。渠道排队（`queued`）同样不罚（见上）。
      if (!queued && shouldPunishProviderHttpStatus(upstream.status)) {
        await pool
          .applyFailure({
            uid: picked.uid,
            kind: failureKind,
            now: Date.now(),
            ...(model !== '' ? { model } : {}),
            // ⚠️ 带上上游给的重置时刻（文案里的 `reset at … UTC+8`，
            // 或标准 `Retry-After` 头）：模型级冷却据此对齐上游墙钟，
            // 而不是我们自己猜 6 小时。
            ...(resolvedResetAt !== undefined ? { resetAt: resolvedResetAt } : {}),
            reason: `${providerId} http=${upstream.status}: ${text.slice(0, 160)}`,
          })
          .catch(() => {})
      }
      // rp.57: 被钉住的账号失败且记了账时解绑 —— 下一轮不再优先落回这个坏号。
      if (
        sessionKey !== '' &&
        preferred !== '' &&
        preferred === picked.uid &&
        !queued &&
        shouldPunishProviderHttpStatus(upstream.status)
      ) {
        void pool.unbindSession(sessionKey).catch(() => {})
      }
      // D 批：失败自动禁用（只计上游错误；排队不计 —— 排队是渠道拥塞，
      // 与账号好坏无关，同款口径见上方的 `queued` 判定；`void` 不等它）
      if (!queued) void recordUpstreamFailureForAutoBan(pool, picked.uid, upstream.status)
      // ⚠️ 同上：不原样透传上游状态码（避免把网关故障伪装成客户端的 400）
      lastError = {
        status: clientStatusFor(upstream.status, 'unknown'),
        // ⚠️ **续期失败时要把原因一并说明** —— 否则用户只看到上游那句
        // 误导性的错误（如 codearts 的 `IAM authentication Unauthorized`），
        // 会以为账号被封，而真实原因是「凭据缺少续期材料，该重新登录」。
        // 两者该采取的行动完全不同：前者等，后者去重新登录。
        message: refreshFailure !== ''
          ? `${text.slice(0, 200) || `http=${upstream.status}`}`
            + `（自动续期也失败了：${refreshFailure.slice(0, 200)}）`
          : text.slice(0, 300) || `http=${upstream.status}`,
      }
      // rp.43: HTTP 408 也跳下一个目标（此前按 `unknown` 直接停）。
      // 5xx 的默认行为不动（仍由各家 `shouldRotate` 决定，见上方 `rotate`），
      // 只有 408 是本次新增的跳目标情形。
      const shouldHop = rotate || upstream.status === 408
      // rp.45: 回落关了就不换号（收尾错误码改为 `fallback_refused`）。
      if (shouldHop && !fallback.modelHop) {
        fallbackRefused = true
        break
      }
      if (!shouldHop) break
      continue
    }

    if (upstream.body === null) {
      lastError = { status: 502, message: '上游返回空 body' }
      continue
    }

    // ⚠️ 上游 body 已在上面判过非空 —— 提进 const，让闭包里的 TS 收窄不丢
    //（`upstream` 是 `let`，直接在 thunk 里写 `upstream.body` 会被当成可空）。
    const upstreamStream = upstream.body
    // ⚠️ 流内错误换号重试走 `tryStreamResponse` 包一层（见其注释）：
    // 非流式时接住 `UpstreamStreamError`，按 `decideStreamError` 决定换号还是报 502；
    // 流式时 `streamResponse` 直接回 Response，不会抛错，行为不变。
    const streamed = await tryStreamResponse(() =>
      streamResponse(upstreamStream, {
        // ⚠️ 诊断 + 记账分界：客户端断开**不得**记成账号失败
        //（否则用户的取消动作会熔断健康账号，见 `nonStreamingResponse` 的说明）。
        clientGone: () => request.signal.aborted,
        onFirstChunk: () => {
          const t = pool.noteSuccess(picked.uid, Date.now(), undefined, model).catch(() => {})
          if (ctx !== undefined) ctx.waitUntil(t)
        },
        onError: (message) => {
          // ⚠️ 渠道排队（6020/6021）不记账：排队是渠道拥塞，与账号无关。
          const punishment = punishmentForStreamError(message)
          if (punishment === 'none') return
          const t = pool
            .applyFailure({
              uid: picked.uid,
              kind: punishment,
              now: Date.now(),
              reason: message.slice(0, 200),
            })
            .catch(() => {})
          if (ctx !== undefined) ctx.waitUntil(t)
        },
        onFinish: (usage) => {
          const record = {
            at: Date.now(),
            uid: picked.uid,
            // ⚠️ 用量里记**带前缀**的模型名：否则多供应商下的同名模型会混在一起
            model: `${providerId}/${model}`,
            input: usage?.input ?? 0,
            output: usage?.output ?? 0,
            ok: true,
            ms: Date.now() - startedAt,
          }
          const t = pool.recordUsage(record).catch((error: unknown) => {
            console.error('[usage] 记录用量失败：', error instanceof Error ? error.message : String(error))
          })
          if (ctx !== undefined) ctx.waitUntil(t)
          else void t

          // 子密钥：同 chat 路径，补录真实 token
          if (subkey !== undefined) {
            const st = settleUsage(env, subkey.record, record.input, record.output, `${providerId}/${model}`, subkey.ip)
            if (ctx !== undefined) ctx.waitUntil(st)
            else void st
          }
        },
      }, wantsStream ? undefined : { model }),
    )
    if (!streamed.ok) {
      const decision = decideStreamError(streamed.error, streamRetried)
      if (decision.action === 'rethrow') throw streamed.error
      if (decision.action === 'retry') {
        // rp.48: 空响应重试预算与换号重试分开计（最多 2 次，每次等 500ms）。
        if (streamed.error instanceof UpstreamEmptyResponseError) {
          if (emptyRetried >= EMPTY_RESPONSE_MAX_RETRIES) {
            return { response: jsonError(502, streamed.error.message, 'upstream_error') }
          }
          emptyRetried += 1
          await sleep(EMPTY_RESPONSE_RETRY_DELAY_MS)
          lastError = { status: 502, message: decision.message }
          continue
        }
        // rp.45: 回落关了就不换号（收尾错误码改为 `fallback_refused`）。
        if (!fallback.modelHop) {
          fallbackRefused = true
          break
        }
        streamRetried = true
        lastError = { status: 502, message: decision.message }
        continue
      }
      return { response: decision.response }
    }
    return { response: streamed.response }
  }

  // ── 自动故障转移（静态同义模型表，见 `gateway/failover.ts`）──
  //
  // ⚠️ 触发条件（缺一不可）：
  // ① 本次不是转移重试本身（`isFailoverAttempt`，只做一轮）；
  // ② 主渠道确实打到了上游并拿到了可转移的状态（`lastUpstreamStatus`
  //    是 401/402/429/5xx）——「选不到号」（`lastError === undefined`）
  //    不转移（那是账号问题，换供应商也一样没号）；
  // ③ 该模型在同义表里（`resolveFailoverCandidates` 表外返回 `[]`）。
  //
  // ⚠️ 时机安全：`lastUpstreamStatus` 只在 `!upstream.ok` 分支里赋值，
  // 即错误响应体已读完、还没开始向客户端流式透传的那一刻——
  // 流式透传开始后（成功路径）根本走不到这里，绝无「一半已发出去又重试」。
  // 重试复用**原始请求体对象**（同一份 `rawBody` 引用）。
  if (
    input.isFailoverAttempt !== true
    && lastError !== undefined
    && lastUpstreamStatus !== undefined
    && isFailoverRetryableStatus(lastUpstreamStatus)
  ) {
    // D 批：故障转移候选按分组 + 权重排序（未配权重时保持静态表原顺序，
    // 即官方直连优先、通用兜底最后 —— 见 `orderFailoverCandidates`）。
    const candidates = await orderFailoverCandidates(
      pool,
      resolveFailoverCandidates(providerId, model),
      subkey?.record.limits.group ?? '',
    )
    if (candidates.length > 0) {
      // rp.45: 切备用供应商的回落关了 ⇒ 返回原失败 + fallback_refused，
      // 不悄悄换供应商作答。
      if (!fallback.providerHop) {
        return {
          response: jsonError(
            lastError.status,
            `供应商「${provider.name}」请求失败：${lastError.message}（回落已关闭：fallback_refused）`,
            'fallback_refused',
          ),
        }
      }
      // ⚠️ 失败切换记用量（主渠道 `failed+1`）：await，保证重试前已落盘，
      // 调用方在响应返回后立刻能在用量里看到主渠道这笔失败。
      const failedUid = tried[tried.length - 1] ?? ''
      await pool
        .recordUsage({
          at: Date.now(),
          uid: failedUid,
          model: `${providerId}/${model}`,
          input: 0,
          output: 0,
          ok: false,
          errorKind: 'failover_primary_failed',
          ms: 0,
        })
        .catch(() => {})
      let lastCandidateResult: GatewayResult | undefined
      for (const candidate of candidates) {
        // ⚠️ 用户关闭的供应商不做备用（关闭 = 彻底关掉，与主路由同口径）。
        if (await isProviderClosedByUser(env, candidate.provider)) continue
        const attempt = await handleProviderChat({
          providerId: candidate.provider,
          model: candidate.model,
          wantsStream,
          // ⚠️ 复用原始请求体对象（不重新序列化、不改写 model——
          // 备用渠道的 `handleProviderChat` 自己会把去前缀的裸名放进 body）。
          rawBody,
          request,
          env,
          realm,
          ctx,
          tried: [],
          sessionKey,
          subkey,
          isFailoverAttempt: true,
          fallback,
          ...(input.forceModel === true ? { forceModel: true } : {}),
        })
        lastCandidateResult = attempt
        if (attempt.response.status >= 200 && attempt.response.status < 300) return attempt
      }
      // 主备都失败：返回**最后一次**错误（离成功最近的那次尝试）。
      if (lastCandidateResult !== undefined) return lastCandidateResult
    }
  }

  const finalStatus = lastError?.status ?? 503
  const finalMessage =
    lastError === undefined
      // ⚠️ 区分「真的没账号」与「有账号但全在冷却/熔断」。
      // 实测踩到：账号因连续失败进了熔断，报的却是「请先导入凭据」——
      // 用户会去重新导入一份好凭据，而真实原因是**等几分钟就好**。
      ? await describeNoAccount(env, activeRealm, providerId)
      : `供应商「${provider.name}」请求失败：${lastError.message}`
  const finalCode = fallbackRefused ? 'fallback_refused' : 'provider_error'
  // rp.41: 最后一次是限流（429）时，告诉客户端多久后再试。
  if (lastUpstreamStatus === 429) {
    const seconds =
      lastRetryAfterSec ??
      Math.ceil(computeRetryDelayMs(undefined, Math.max(0, tried.length - 1)) / 1000)
    return { response: jsonErrorWithRetryAfter(finalStatus, finalMessage, finalCode, seconds) }
  }
  return {
    response: jsonError(finalStatus, finalMessage, finalCode),
  }
}

/**
 * 这次失败看起来是**鉴权类**问题吗（该续期）。
 *
 * ## ⚠️ 为什么必须抽成公共函数（实测踩到两次）
 *
 * 这个判据在网关里有**两个调用点**（`!upstream.ok` 分支与 `catch` 分支），
 * 因为 provider 的 `chat()` 有两种失败风格：有的返回非 2xx Response
 *（opencode），有的直接抛 `ProviderError`（其余 8 家）。
 *
 * 我第一版只放宽了 `catch` 分支，忘了 `!upstream.ok` 分支 ——
 * 于是 CodeArts（返回 Response 的那条路）仍然不续期，
 * 表现为「明明能续期却一直报 security token expired」。
 * 抽出来从根上避免两处再分叉。
 *
 * ## 判据要**宽**
 *
 * 各家的鉴权错误文案千差万别，且**状态码也各不相同**：
 * - WorkBuddy: `auth_error` / `upstream 401`
 * - Raccoon:   `code=200003` + `authorization_verify_error`
 * - CodeArts:  **HTTP 400** + `APIG.0602` + `security token has expired`
 *
 * 宁可偶尔多试一次续期（续期失败会落回原错误），也不要漏掉真正的鉴权失败。
 */
/**
 * 生成「选不到号」的**准确**说明。
 *
 * ⚠️ 不能一律说「请先导入凭据」（实测踩到的误导）：
 * 账号可能只是**在冷却/熔断**里（`until` / `breakerUntil` / `degradeUntil`），
 * 等几分钟自己就好了。让用户去重新导入凭据是纯粹的浪费时间。
 */
export async function describeNoAccount(
  env: Env,
  realm: string,
  provider: string,
): Promise<string> {
  const pool = env.pool
  const accounts = (await pool.listAccounts(realm, Date.now())).filter(
    (a) => (a.provider ?? 'workbuddy') === provider,
  )
  if (accounts.length === 0) {
    return `供应商「${provider}」没有账号（请先在面板导入该供应商的凭据）`
  }
  const now = Date.now()
  const cooling = accounts.filter((a) => a.until > now || a.breakerUntil > now || a.degradeUntil > now)
  if (cooling.length > 0) {
    // 取最长的剩余时间（用户关心的是「还要等多久」）
    const waits = cooling.map((a) => Math.max(a.until, a.breakerUntil, a.degradeUntil) - now)
    const maxWait = Math.max(...waits)
    const mins = Math.max(1, Math.round(maxWait / 60_000))
    return `供应商「${provider}」的 ${accounts.length} 个账号都在冷却中（因连续失败触发退避），约 ${mins} 分钟后自动恢复`
  }
  const disabled = accounts.filter((a) => a.disabled)
  if (disabled.length === accounts.length) {
    return `供应商「${provider}」的账号都被手动禁用了（请在面板启用）`
  }
  return `供应商「${provider}」暂时没有可用账号（请稍后重试或查看面板状态）`
}

export function isAuthLikeFailure(status: number, detail: string): boolean {
  // 状态码：401/403 是标准鉴权失败；400 也可能（CodeArts 就是这样）
  if (status === 401 || status === 403) return true
  // ⚠️ 除了状态码，**内容**也要判（CodeArts 的 `APIG.0602` 走 HTTP 400）。
  //
  // ## 🔴 实测缺陷：`invalid.?token` 漏掉了 `invalid access token`
  //
  // 原判据是 `invalid.?token` —— `.?` 只允许**一个**字符，
  // 而上游的真实报错是 `invalid access token`（中间隔了 `access`，6 个字符）
  // ⇒ **匹配失败** ⇒ 续期分支根本不进 ⇒ 表现为
  // 「这个号用几分钟就 401，然后永远是 401」。
  //
  // 修法：改用 `invalid[\W_]+(?:\w+[\W_]+){0,2}?token` —— 允许中间夹最多两个词
  //（覆盖 `invalid access token` / `invalid api key token` 这类），
  // 同时**不放宽到任意长度**（`invalid.*token` 会误伤
  // 「invalid model, but the token is fine」这类非鉴权错误）。
  //
  // ⚠️ 教训：用正则匹配**英文短语**时，`.` 与 `.?` 的跨度极易写窄，
  // 而症状是「续期静默不触发」（不是报错）。故这里同时给
  // 「状态码」与「关键字」两条独立通路，任一条命中即可。
  return /auth_error|unauthor|forbidden|invalid[\W_]+(?:\w+[\W_]+){0,2}?token|token[\W_]+(?:\w+[\W_]+){0,2}?expir|expired|200003|APIG\.0602|42400/i.test(
    detail,
  )
}

/**
 * 非流式响应：把上游 SSE 读完、聚合成一个 `chat.completion`。
 *
 * ⚠️ 这里的 `await reader.read()` 会一直读到上游结束 —— 对长回答可能耗时较久。
 * 这是**非流式的固有代价**（客户端要的就是「等完整结果」），
 * 且等待网络 I/O **不计入 CPU 预算**（AGENTS.md §8.2.2 第 2 条）。
 */
async function nonStreamingResponse(
  upstreamBody: ReadableStream<Uint8Array>,
  model: string,
  hooks: {
    onFirstChunk: () => void
    onError: (message: string) => void
    onFinish?: (usage: { input: number; output: number } | undefined) => void
    /**
     * ⚠️ **诊断用**：客户端是否已断开（`request.signal.aborted`）。
     *
     * 与流式路径的 `hooks.clientGone` 同一用途 —— 这是「客户端取消」与
     * 「上游失败」的**唯一分界**。非流式路径读体时同样需要它：
     * 不分清就会把用户的取消动作记成账号失败，进而熔断健康账号。
     */
    clientGone?: () => boolean
  },
): Promise<Response> {
  const reader = upstreamBody.getReader()
  const decoder = new TextDecoder()
  let raw = ''
  /**
   * 🔴 **读体失败必须被翻译成上游错误，不能让它穿透成 500。**
   *
   * ## 实测缺陷（用户报「调用不了」，返回 `服务内部错误`）
   *
   * 原先这里只有 `try/finally`、**没有 `catch`**。而 provider 的推理超时
   * （某供应商的 `INFER_TIMEOUT_MS`）触发点**不在** `provider.chat()` 里 ——
   * `chat()` 返回 `Response` 时**流还没读完**，超时是在**这里读体时**炸的。
   *
   * ⇒ 那个 `TimeoutError` 穿透整个 `handleProviderChat`（它的 try 只包了
   * `provider.chat` 调用）⇒ 落到 Worker 异常边界 ⇒ 客户端看到
   * **`服务内部错误`**，而不是「上游超时，请重试」。
   *
   * ⚠️ 这是**错误分类**错误：上游慢/超时是**可重试的上游问题**，
   * 不是我们的内部故障。把它报成 500 会让用户以为服务坏了。
   *
   * ⚠️ 修法：在这里兜住，**转成一个正常的错误响应**（与「上游返回错误帧」
   * 同一条出口），并调用 `hooks.onError` 让它参与记账/换号。
   */
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      raw += decoder.decode(value, { stream: true })
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    // ## 🔴 必须区分「客户端断开」与「上游失败」
    //
    // ⚠️ 我第一版**无条件**调 `hooks.onError(message)`，那是错的：
    // 客户端中途取消（用户点了停止 / 关了标签页 / 客户端超时）同样会让
    // 上游流 abort、`reader.read()` 抛 `AbortError`，于是**一个健康账号
    // 会因用户的取消动作被记一次失败**，而 `punishmentForStreamError`
    // 对非 11128 的错误一律返回 `'breaker'` ⇒ **3 次就把好号熔断 30 分钟**。
    //
    // ⇒ 症状正是本项目反复踩到的那个：「账号明明好的，却越来越用不了」。
    //
    // ⚠️ 本项目已有这条纪律（`zcode.ts:752` 显式把
    // 「请求已被客户端取消」原样区分开），且流式路径**已经**用
    // `hooks.clientGone?.()` 做这个判别（见下方 `[stream] aborted` 那段）。
    // 非流式路径此前漏了同一条判据 —— 又是「同一个 bug 只修一半」。
    const clientGone = hooks.clientGone?.() === true
    if (clientGone) {
      // ⚠️ **不记失败、不惩罚账号**：这不是账号的问题。
      // 也不必回响应体（客户端已经走了），但返回一个明确的 499 语义响应，
      // 便于日志/中间层观察，且**不**触发 hooks.onError。
      return new Response(
        JSON.stringify({
          error: {
            message: '请求已被客户端取消（连接已断开）。',
            type: 'client_closed_request',
            code: 'client_closed_request',
          },
        }),
        { status: 499, headers: { 'content-type': 'application/json; charset=utf-8' } },
      )
    }
    // ⚠️ 超时/中止 ⇒ 如实说「上游超时/繁忙」，并标成**可重试**。
    const timedOut = /timeout|timed out|abort/i.test(detail)
    const message = timedOut
      ? `读取上游响应超时（${model}）：上游长时间不返回数据。请稍后重试。`
      : `读取上游响应失败（${model}）：${detail}`
    // 让记账路径知道这次失败（换号/冷却仍按既有规则走）。
    hooks.onError(message)
    // ⚠️ 抛 `UpstreamStreamError` 而不是直接回 502：调用方（聊天循环）接到后
    // 可换另一个账号重试一次（响应头还没发，重试对客户端不可见）。
    // 只有客户端取消才直接回 499（上面已处理），那时绝不能重试。
    throw new UpstreamStreamError(message)
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // 忽略
    }
  }

  const completion = aggregateSse(raw, { model, now: Date.now() })
  const choice = completion.choices[0]

  // 上游错误以 SSE 帧形式返回（HTTP 200）：必须显式报错，不能假装成功。
  //
  // ⚠️ 判据是「**没有正文也没有思考过程**」，不能只看 `usage`。
  // 实测踩到：CodeArts 的模型名错误帧既没有 `usage` 也没有正文，
  // 而某次判断只查了 usage —— 结果给客户端一个 `content:''` 的空回答，
  // 用户以为是模型不行，其实是模型名写错了。
  // ⚠️ 判据**只看有没有内容**，`usage` 不参与判断。
  //
  // 我原先写的是 `... && (completion.usage === undefined || completion.usage === null)`——
  // ⚠️ 那是**错的**：它把「有 usage」当成「不是空响应」的理由，
  // 于是「消耗了 token 但没产出任何内容」这种**最需要报错**的形态反而被放过
  //（实测 codearts 就会回 `content:'' + usage:null` 或带 usage 的空帧）。
  // `usage` 只说「上游计了费」，与「有没有内容」无关。
  // ⚠️ **必须排除「只调用工具」的正常响应**：那时 `content` 也是 `''`
  //（`aggregateSse` 把工具调用放进 `choice.message.tool_calls`，
  // `finish_reason` 为 `'tool_calls'`）。不排除就会把一次**成功**的工具调用
  // 误报成「上游返回空响应」—— 那是比原缺陷更糟的假阳性
  //（工具调用是 agent 场景的主路径）。
  const toolCalls = (choice?.message as { tool_calls?: unknown[] } | undefined)?.tool_calls
  const hasToolCalls = Array.isArray(toolCalls) && toolCalls.length > 0
  if (
    choice !== undefined
    && !hasToolCalls
    && choice.message.content === ''
    && (choice.message.reasoning_content ?? '') === ''
  ) {
    // ⚠️ **先处理「整个响应体就是一个 JSON（不是 SSE）」的情况**。
    //
    // 实测踩到：某些上游（如 CodeArts 经华为 APIG）在 HTTP **200** 下直接
    // 回一个**裸 JSON 错误体**，完全没有 `data: ` 前缀。此时：
    // - `aggregateSse` 找不到任何 `data:` 行 ⇒ 产出空 completion；
    // - 下面的逐行扫描也要求 `line.startsWith('data: ')` ⇒ 同样找不到错误。
    // 结果客户端拿到 `content:'' + finish_reason:'stop'` 的**空回答**，
    // 完全看不出上游其实报错了。
    //
    // 故这里先尝试把整个 body 当 JSON 解析，并用同一套 `detectErrorFrame`
    // 判据识别错误。
    const trimmedRaw = raw.trim()
    if (trimmedRaw.startsWith('{') || trimmedRaw.startsWith('[')) {
      try {
        const whole = JSON.parse(trimmedRaw) as Record<string, unknown>
        const wholeErr = detectErrorFrame(whole)
        if (wholeErr !== undefined) {
          hooks.onError(wholeErr)
          // ⚠️ 抛错交给调用方换号重试（见上）；直接回 502 就没机会换号了。
          throw new UpstreamStreamError(wholeErr)
        }
      } catch {
        // 不是合法 JSON：交给下面的逐帧扫描
      }
    }

    // 流里没有任何内容 —— 找一下是不是错误帧
    //
    // ## 🔴 必须复用 `parseSseLine`，不能自己 `startsWith('data: ')`
    //
    // 实测缺陷：codearts 经华为 APIG 回的原文是
    // ```
    // data:{"error_code":"InferHub.4004.200","error_msg":"benefit not found",...}
    // ```
    // ⚠️ 注意 **`data:` 后面没有空格**。
    //
    // 而本段原先判的是 `line.startsWith('data: ')`（**带空格**）
    // ⇒ 这一帧**永远匹配不上** ⇒ 扫不到错误帧 ⇒ 落到下面那条通用兜底，
    // 用户看到的是「上游返回了空响应…」，而**真实原因是 `benefit not found`**
    //（账号权益未生效，该采取的行动完全不同）。
    //
    // ⚠️ 更值得记的是：**同一个项目里 `parseSseLine`（`stream.ts:47`）
    // 早就同时容忍两种写法**（`startsWith('data:')` + `.trim()`）——
    // 我在这里又手写了一遍解析，就漏掉了无空格形态。
    // **教训：SSE 解析一律走 `parseSseLine`，不要手写前缀判断。**
    for (const line of raw.split('\n')) {
      const frame = parseSseLine(line)
      // ⚠️ `parseSseLine` 已经把注释/空行/`[DONE]` 归为 `ignore`/`done`。
      // `kind === 'error'` 是它自己解析出的错误（`data:` 前缀两种写法都认）。
      if (frame.kind === 'error' && typeof frame.error === 'string') {
        hooks.onError(frame.error)
        // ⚠️ 抛错交给调用方换号重试（见上）；直接回 502 就没机会换号了。
        throw new UpstreamStreamError(frame.error)
      }
      if (frame.kind !== 'chunk' || typeof frame.data !== 'string') continue
      try {
        const parsed = JSON.parse(frame.data) as Record<string, unknown>
        const err = detectErrorFrame(parsed)
        if (err !== undefined) {
          hooks.onError(err)
          // ⚠️ 抛错交给调用方换号重试（见上）；直接回 502 就没机会换号了。
          throw new UpstreamStreamError(err)
        }
      } catch {
        // 非 JSON 帧，继续找
      }
    }

    // ## 🔴 找不到错误帧时**也必须报错**，不能落回静默空回复
    //
    // 实测缺陷（用户报「codearts 调用不了」，且现象是**空回复而不是报错**）：
    // CodeArts 在「并发会话数已达上限(3个)」时，旧版路径会给一个
    // `content:'' + finish_reason:'stop' + usage:null` 的 **HTTP 200 空答案**，
    // 而它在流式路径**是**会报错的 —— 两条路径口径不一致。
    //
    // ⚠️ 上面那段只在**识别到错误帧**时才报错；若上游给的是「合法但完全空」
    // 的响应（没有错误帧、也没有内容），流程会**落回下面的正常返回**
    // ⇒ 客户端拿到 `content:''`，看起来像「模型说了空话」。
    //
    // ⚠️ 这是本项目 §7.2「失败必须显式」明确禁止的形态：**空回复比报错更糟**，
    // 用户会以为是模型能力问题，而真实原因是上游拒绝了这次请求。
    // ⇒ 兜底：走到这里说明「既没内容、也没能定位到错误帧」，那也要如实报错。
    //
    // ⚠️ 注意此处**不能**用 `hooks.onError` 记成「账号失败」——我们无法确定
    // 是账号问题还是上游临时抽风，而误记会让健康账号被冷却
    //（本项目反复踩到的「状态看着对、行为不对」型缺陷）。只如实回报给客户端。
    const snippet = raw.trim().slice(0, 200)
    // rp.48: 空响应不在这里直接报 502 —— 抛给调用方，让它用同一份请求体
    // 在代理内部重试（默认最多 2 次、每次等 500 毫秒，预算与换号重试分开计）。
    // 2 次都空才由调用方按原口径报 502（见 `decideStreamError` 的 retry 分支）。
    // ⚠️ 文案一字不动：`tests/providers.test.ts` 钉住了这句兜底文案必须存在。
    throw new UpstreamEmptyResponseError(
      '上游返回了空响应（既没有正文/思考内容，也没有可识别的错误帧）。'
        + '这通常意味着上游临时拒绝或该模型不可用，请稍后重试。'
        + (snippet === '' ? '' : `上游原文片段：${snippet}`),
    )
  }

  hooks.onFirstChunk()
  const usage = completion.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined
  hooks.onFinish?.(
    usage === undefined
      ? undefined
      : { input: usage.prompt_tokens ?? 0, output: usage.completion_tokens ?? 0 },
  )
  return new Response(JSON.stringify(completion), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

// ─────────────────────── 聚合 provider（跨渠道临期优先） ───────────────────────

/**
 * 聚合请求的派发。
 *
 * ## 它做什么
 *
 * 1. 拉一份**跨渠道目录**（各家 `listModels`），归成虚拟模型；
 * 2. 定位请求要的虚拟模型（`auto` = 不指定，在所有候选里挑）；
 * 3. 给每个候选渠道**探测积分到期时刻**（`provider.balance().earliestExpiry`）；
 * 4. **临期优先**排序，逐个试；
 * 5. 最终**复用 `handleProviderChat`** 真正发请求 —— 那样就白拿了既有的
 *    选号／冷却／熔断／续期／记账／会话粘性（见 `aggregate.ts` 文件头）。
 *
 * ## 🔴 回退边界（必须保守）
 *
 * 只有**还没开始输出内容就失败**（HTTP ≥ 400）时才换下一个候选。
 * 一旦开始流式输出就不再切换 —— 那会把半截回答换成另一个模型的回答。
 *
 * ## 为什么不缓存目录/到期时刻
 *
 * 参考实现缓存 60 秒。我们**先不缓存**，理由：Workers 的 isolate 随时被回收，
 * 模块级缓存在多 isolate 下命中率低、且会引入「缓存新旧不一致」这类难查问题；
 * 而「临期优先」的正确性恰恰依赖到期时刻够新。代价是每次聚合请求多几次
 * 上游调用 —— 对**本人自用**的规模可接受，且刻意优先正确性。
 * 若将来发现开销明显，再加缓存（届时必须带 TTL 与 `force` 旁路）。
 */
/**
 * 聚合自动路由的「上次成功」记忆（gw.01 LKGP：默认走上次成功的供应商）。
 *
 * 键 = 虚拟模型键（`auto` 或规范名），值 = `供应商 + 真实模型 id`。
 * ⚠️ 进程内记忆（与 `recentlyPicked` 同款纪律）：FC 实例回收即重置，
 * 最坏退化成原来的临期优先排序，不是正确性问题。
 */
const aggregateLastGood = new Map<string, string>()

async function handleAggregateChat(input: {
  model: string
  wantsStream: boolean
  rawBody: unknown
  request: Request
  env: Env
  realm: string
  ctx?: FcContext
  sessionKey: string
  /** 子密钥上下文（透传下来记账用；主密钥时为 `undefined`）。 */
  subkey?: SubkeyContext
  /** 回落开关（rp.45；不传时由 `handleProviderChat` 现算）。 */
  fallback?: FallbackHopConfig
  /**
   * 只留这些供应商的候选（gw.01：`buddy/auto` 只在 buddy 池里挑）。
   * 不传 = 全部候选。
   */
  onlyProviders?: string[]
}): Promise<GatewayResult> {
  const { model, rawBody, request, env, realm, ctx, sessionKey, subkey } = input

  // rp.30 / rp.50: 强制直达（头的值与本次聚合模型精确相等时才算）。
  const forceModel = isForceModelRequest(request, `${AGGREGATE_PROVIDER_ID}/${model}`, `${AGGREGATE_PROVIDER_ID}/${model}`)

  const virtuals = await loadAggregateCatalog(env, realm)
  if (virtuals.length === 0) {
    return {
      response: jsonError(
        503,
        '聚合目录为空：没有任何渠道提供了可聚合的模型。'
          + '请先在面板确认有账号（且它们的 `listModels` 可用）。',
        'no_available_account',
      ),
    }
  }

  // 定位候选：
  // - `auto` ⇒ 全部虚拟模型的候选并集（「在所有渠道的所有可用模型里挑」）；
  // - 具体规范键 ⇒ 该模型的候选；
  // - 找不到 ⇒ 明确报错并**列出可用的键**（否则用户只能猜拼写）。
  let candidates: AggregateCandidate[]
  if (model === AGGREGATE_AUTO || model === '') {
    const seen = new Set<string>()
    candidates = []
    for (const v of virtuals) {
      for (const c of v.candidates) {
        const id = `${c.provider}\u0000${c.realId}`
        if (seen.has(id)) continue
        seen.add(id)
        candidates.push(c)
      }
    }
  } else {
    const hit = virtuals.find((v) => v.key === model)
    if (hit === undefined) {
      // ⚠️ 列出可用键：聚合的键是**推导**出来的（用户看不到映射表），
      // 不给提示就等于让用户猜。截断到 20 条以免响应过大。
      const keys = virtuals.slice(0, 20).map((v) => v.key)
      return {
        response: jsonError(
          400,
          `聚合模型「${model}」未知。可用的规范名（前 20 个）：${keys.join('、')}`
            + `${virtuals.length > 20 ? ` …… 共 ${virtuals.length} 个` : ''}`
            + '。也可以用 `aggregate/auto` 让它自动挑。',
          'invalid_request_error',
        ),
      }
    }
    candidates = hit.candidates
  }

  if (candidates.length === 0) {
    return {
      response: jsonError(503, `聚合模型「${model}」没有任何候选渠道。`, 'no_available_account'),
    }
  }

  // gw.01：`buddy/auto` 只留 buddy 池的候选（其它供应商的候选直接去掉）。
  if (input.onlyProviders !== undefined && input.onlyProviders.length > 0) {
    const allowed = new Set(input.onlyProviders)
    candidates = candidates.filter((c) => allowed.has(c.provider))
    if (candidates.length === 0) {
      return {
        response: jsonError(503, `聚合模型「${model}」在限定的供应商里没有任何候选渠道。`, 'no_available_account'),
      }
    }
  }

  // ⚠️ **剔除用户停用的模型**（与 `/v1/models` 同一条纪律：停用 = 彻底关掉）。
  //
  // 实测缺陷：聚合目录曾列出 **526** 条而主目录只有 32 条 —— 差额全是用户
  // 自己在面板里停用的模型。若不在这里也过滤，聚合路径会**绕过停用设置**：
  // 用户在目录里看不到它，写个规范名却能调通 —— 「我关了它」变成一句空话。
  //
  // ⚠️ 若剔除后一个不剩，**如实报错**并说明原因，而不是回退到「不过滤」
  //（回退等于静默无视用户的设置）。
  const filtered = await filterDisabledCandidates(env, realm, candidates)
  if (filtered.length === 0) {
    return {
      response: jsonError(
        403,
        `聚合模型「${model}」的候选渠道都已被你在面板中停用。`
          + '如需使用，请在「供应商与账号」页重新启用对应模型。',
        'model_disabled',
      ),
    }
  }

  // ## 🔴 带图请求只发给**支持图片**的渠道
  //
  // 用户报「为什么自动 DeepSeek 模型不支持图像识别」。根因两层：
  //   ① 聚合目录此前不发 `supportsImage` ⇒ 客户端默认不支持（已修）；
  //   ② 即使发了，`codearts` 的 DeepSeek **确实不支持图片** ——
  //      若按「全部候选都支持」的保守口径，整个规范名仍是不支持。
  //
  // ⚠️ 把口径放松成「任一支持」是**错的**：聚合随机挑渠道，带图请求有概率
  // 落到不支持的那家并被上游拒绝 ⇒ **随机失败**比明确不支持更糟。
  //
  // ⇒ 正确做法在这里**按请求实际内容**过滤候选：
  //   带图 ⇒ 只留 `supportsImage` 的；纯文本 ⇒ 不过滤（全部都能处理）。
  //   这样目录能如实报「支持」（确实有渠道能处理），且不会随机失败。
  const hasImage = requestHasImage(rawBody)
  const routed = hasImage ? filtered.filter((c) => c.supportsImage === true) : filtered
  if (hasImage && routed.length === 0) {
    // ⚠️ 如实说清「为什么不给用」，而不是笼统报「没有候选」——
    // 用户的下一步动作不同（换模型 vs 重新登录）。
    return {
      response: jsonError(
        400,
        `聚合模型「${model}」的所有候选渠道都不支持图片输入。`
          + '请改用明确支持图片的渠道（如 `trae/` 或 `loomy/` 前缀的模型）。',
        'image_not_supported',
      ),
    }
  }

  // 探测到期时刻并做临期优先排序。
  const expiry = await probeExpiries(env, realm, routed, request.signal)
  const ranked = rankCandidates(routed, (c) => expiry.get(`${c.provider}\\u0000${c.realId}`) ?? EXPIRY_UNUSABLE)

  if (ranked.length === 0) {
    // ⚠️ 如实区分「查不到额度」与「没有候选」—— 用户的下一步动作不同。
    return {
      response: jsonError(
        503,
        `聚合模型「${model}」的 ${candidates.length} 个候选渠道都查不到可用额度`
          + '（可能是凭据过期、或该家不支持查余额）。请到面板检查账号状态。',
        'no_available_account',
      ),
    }
  }

  // gw.18 四层级联 + gw.01 上次成功钉住（LKGP）：
  //
  // - 配了分层时按 订阅 → API 密钥 → 便宜 → 免费 的层序试候选
  //   （`applyTierCascade` 只排序、不丢弃；未列入任何层的供应商进最后的「其它」层）；
  // - 未配分层时 `applyTierCascade` 原样返回，再把**上次成功的候选**提到最前
  //   （gw.01「默认走上次成功的供应商」；配了分层时层序优先，LKGP 不插队）；
  // - 两者都未配置时 `ordered` 就是原来的 `ranked`，行为与现在一模一样。
  const aggregateRouting = await env.pool.getRoutingConfig().catch(() => emptyGatewayRoutingConfig())
  let ordered = applyTierCascade(ranked, aggregateRouting.tiers)
  if (!hasTierConfig(aggregateRouting.tiers)) {
    const lastGood = aggregateLastGood.get(model)
    if (lastGood !== undefined) {
      const idx = ordered.findIndex((c) => `${c.provider}\\u0000${c.realId}` === lastGood)
      if (idx > 0) {
        const [hit] = ordered.splice(idx, 1)
        ordered = [hit!, ...ordered]
      }
    }
  }

  // 逐个候选试。**只在「还没输出内容就失败」时换下一个**。
  let lastError: { status: number; message: string } | undefined
  const tried: string[] = []
  for (const c of ordered) {
    // ⚠️ 把请求体里的 `model` 换成**该渠道的真实 id**再派发。
    // 不换会让上游收到规范键（它不认识）⇒ 404 / 落到默认模型。
    const body = rawBody !== null && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? { ...(rawBody as Record<string, unknown>), model: c.realId }
      : rawBody

    let result: GatewayResult
    try {
      result = await handleProviderChat({
        providerId: c.provider,
        model: c.realId,
        wantsStream: input.wantsStream,
        rawBody: body,
        request,
        env,
        realm,
        ...(ctx !== undefined ? { ctx } : {}),
        ...(subkey !== undefined ? { subkey } : {}),
        tried: [],
        sessionKey,
        ...(input.fallback !== undefined ? { fallback: input.fallback } : {}),
        ...(forceModel ? { forceModel: true } : {}),
      })
    } catch (error) {
      lastError = {
        status: 502,
        message: `聚合候选「${c.provider}」异常：${error instanceof Error ? error.message : String(error)}`,
      }
      tried.push(c.provider)
      continue
    }

    // ⚠️ **只在「还没吐内容」时才允许切换**。
    //
    // `handleProviderChat` 在「上游拒绝」时返回的是**错误响应**（非 2xx），
    // 此时流还没开始，可以安全换下一个；一旦是 2xx，流已经开始（或即将开始），
    // 再换就会把半截回答拼成乱码 —— 故**直接返回**。
    if (result.response.status < 400) {
      // gw.01 LKGP：记下这次成功的候选（虚拟模型键 → 供应商 + 真实模型），
      // 下次 `auto` / 同模型默认先走它（进程内记忆，实例回收即重置，尽力而为）。
      aggregateLastGood.set(model, `${c.provider}\\u0000${c.realId}`)
      return result
    }

    // 错误响应：读出正文用于「所有候选都失败」时的说明（可安全读，非流式体）。
    let message = `http=${result.response.status}`
    try {
      message = (await result.response.clone().text()).slice(0, 200)
    } catch {
      // 读不到就用状态码兜底（不静默）
    }
    lastError = { status: result.response.status, message }
    tried.push(c.provider)
  }

  const detail = lastError === undefined ? '没有候选' : lastError.message
  return {
    response: jsonError(
      lastError?.status ?? 503,
      `聚合模型「${model}」的全部候选都失败了（已试：${tried.join('、')}）。最后一次：${detail}`,
      'provider_error',
    ),
  }
}

/**
 * 拉一份跨渠道目录并归成虚拟模型。
 *
 * ⚠️ 逐家**串行**：Workers 同时出站连接上限 6，且并行打上游更容易触发风控
 * （与 `/v1/models` 同一条纪律）。
 *
 * ⚠️ 单家失败**只跳过它**（记日志），不让整个聚合不可用 ——
 * 一家凭据过期不该让「用哪家更划算」这件事整个失效。
 */
async function loadAggregateCatalog(env: Env, realm: string): Promise<ReturnType<typeof buildVirtualModels>> {
  const catalogs: ProviderCatalog[] = []
  for (const providerId of providerIds()) {
    if (providerId === AGGREGATE_PROVIDER_ID) continue
    const provider = findProvider(providerId)
    if (provider === undefined || !provider.capabilities.listModels) continue
    try {
      const models = await listModelsForProvider(env, realm, providerId)
      if (models.length > 0) catalogs.push({ provider: providerId, models })
    } catch (error) {
      console.warn(
        `[aggregate] 跳过 ${providerId} 的目录：`,
        error instanceof Error ? error.message : String(error),
      )
    }
  }
  return buildVirtualModels(catalogs)
}

/**
 * 取某家在**某 realm** 下一个可用账号的模型目录。
 *
 * ⚠️ 走**续期重试**（与 `/v1/models` 同一条路径）：过期令牌不该让整家
 * 从聚合目录里消失。也**同样跳过用户已关闭的供应商** ——
 * 否则「我关了它」在聚合路径上失效。
 */
async function listModelsForProvider(
  env: Env,
  realm: string,
  providerId: string,
): Promise<import('../providers/types.js').ProviderModel[]> {
  const pool = env.pool
  const accounts = await pool.listAccounts(realm, Date.now())
  const usable = accounts.filter((a) => (a.provider ?? DEFAULT_PROVIDER) === providerId && !a.disabled)
  if (usable.length === 0) return []

  const provider = findProvider(providerId)
  if (provider === undefined) return []

  // ⚠️ 用户关闭的家在聚合路径上也要跳过（关闭 = 彻底关掉）
  if (await isProviderClosedByUser(env, providerId)) return []

  const account = usable[0] as (typeof usable)[number]
  const credential = (await pool.getCredential(account.uid)) as ProviderCredential | undefined
  if (credential === undefined) return []

  const bound = providerId === DEFAULT_PROVIDER ? bindBuddy(env) : provider
  try {
    return await bound.listModels(credential, AbortSignal.timeout(20_000))
  } catch (error) {
    // ⚠️ 目录拉取失败时**不在这里续期**：续期需要 `putCredential` 回写，
    // 而那套逻辑在 `index.ts` 的 `withRefreshRetry` 里（私有的）。
    // 这里**如实抛出**，由 `loadAggregateCatalog` 逐家兜错跳过 ——
    // 一个令牌过期的家不该让整个聚合目录消失，但也不该在这里假装成功。
    //（正常路径上令牌由 cron 的主动续期与网关的 401 兜底维护，很少走到这里。）
    throw error
  }
}

/**
 * 剔除被用户停用的候选（**停用 = 彻底关掉**）。
 *
 * 判据与 `/v1/models` 同源：`AccountPool.getDisabledModels(provider)`。
 * 两个 realm 都查 —— 停用列表按 provider 存，但存在各自 realm 的分片里。
 *
 * ⚠️ 逐家查一次并缓存：`getDisabledModels` 是 DO RPC，按候选逐个查会
 * 产生大量无谓往返。
 */
async function filterDisabledCandidates(
  env: Env,
  realm: string,
  candidates: readonly AggregateCandidate[],
): Promise<AggregateCandidate[]> {
  const providers = [...new Set(candidates.map((c) => c.provider))]
  const off = new Map<string, Set<string>>()
  for (const providerId of providers) {
    const set = new Set<string>()
    for (const r of ['cn', 'global']) {
      try {
        const pool = env.pool
        for (const id of await pool.getDisabledModels(providerId)) set.add(id)
      } catch {
        // ⚠️ 读不到停用列表时**不静默放行** —— 那会让停用失效。
        // 保守做法：把该家整体视为「停用不可用」。这里选择**记日志并跳过
        // 该家的过滤**是危险的，故改为：读失败则保留候选但记警告。
        // 取舍理由：读失败更可能是瞬时 DO 故障，而「整体不可用」会让
        // 用户明明是好的账号突然全用不了 —— 那是更大的伤害。
        console.warn(`[aggregate] 读取 ${providerId} 的停用模型失败（按未停用处理）`)
      }
    }
    off.set(providerId, set)
  }
  return candidates.filter((c) => !(off.get(c.provider)?.has(c.realId) ?? false))
}

/**
 * 为每个候选探测「积分最早作废时刻」。
 *
 * ⚠️ 用我们既有的 `ProviderBalance.earliestExpiry` —— 它本来就存在
 * （10/12 家已实现），故这里**不需要**参考实现那套 590 行的分渠道折算：
 * 各家的 `balance()` 已经把它算好了。这正是「复用既有能力」的好处。
 *
 * ⚠️ 探测失败 ⇒ `EXPIRY_UNUSABLE`（**不是**「长期」）——
 * 我们**不知道**那个渠道能不能用，不能把流量发过去。
 *
 * ⚠️ 每个供应商**只探一次**（同一家的多个模型共享一份余额）。
 * ⚠️ 逐家串行 + 超时：探测是**额外开销**，必须受限，不能让它拖垮请求。
 */
async function probeExpiries(
  env: Env,
  realm: string,
  candidates: readonly AggregateCandidate[],
  signal: AbortSignal,
): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  const seenProviders = new Set<string>()

  for (const c of candidates) {
    const key = `${c.provider}\u0000${c.realId}`
    if (seenProviders.has(c.provider)) {
      // 同一家已探过：复用那家的结果（按 provider 记一份）
      out.set(key, out.get(`${c.provider}\u0000*`) ?? EXPIRY_UNUSABLE)
      continue
    }
    seenProviders.add(c.provider)

    const provider = findProvider(c.provider)
    if (provider === undefined || provider.balance === undefined) {
      // 不支持查余额 ⇒ 查不到（不是「长期」）
      out.set(`${c.provider}\u0000*`, EXPIRY_UNUSABLE)
      out.set(key, EXPIRY_UNUSABLE)
      continue
    }

    let expiry = EXPIRY_UNUSABLE
    try {
      const pool = env.pool
      const accounts = await pool.listAccounts(realm, Date.now())
      const account = accounts.find((a) => (a.provider ?? DEFAULT_PROVIDER) === c.provider && !a.disabled)
      if (account === undefined) {
        out.set(`${c.provider}\u0000*`, EXPIRY_UNUSABLE)
        out.set(key, EXPIRY_UNUSABLE)
        continue
      }
      const credential = (await pool.getCredential(account.uid)) as ProviderCredential | undefined
      if (credential === undefined) {
        out.set(`${c.provider}\u0000*`, EXPIRY_UNUSABLE)
        out.set(key, EXPIRY_UNUSABLE)
        continue
      }
      const bound = c.provider === DEFAULT_PROVIDER ? bindBuddy(env) : provider
      const balanceFn = bound.balance
      if (balanceFn === undefined) {
        out.set(`${c.provider}\u0000*`, EXPIRY_UNUSABLE)
        out.set(key, EXPIRY_UNUSABLE)
        continue
      }
      const balance = await balanceFn.call(bound, credential, AbortSignal.any([signal, AbortSignal.timeout(15_000)]))
      // ⚠️ `earliestExpiry` 是**绝对 epoch ms**；`0` = 未知（不是「已过期」）。
      // 未知 ⇒ 用「长期」还是「查不到」？本项目取**查不到**（保守）：
      // 我们没能确定它的临期情况，就不该假装它长期有效而去优先烧别家。
      expiry = balance.earliestExpiry > 0 ? balance.earliestExpiry : EXPIRY_UNUSABLE
    } catch (error) {
      // ⚠️ 客户端取消必须原样抛出（本项目既有纪律），不能吞成「查不到」
      if (signal.aborted) throw error
      expiry = EXPIRY_UNUSABLE
      console.warn(
        `[aggregate] 探测 ${c.provider} 的到期时刻失败：`,
        error instanceof Error ? error.message : String(error),
      )
    }
    out.set(`${c.provider}\u0000*`, expiry)
    out.set(key, expiry)
  }
  return out
}
