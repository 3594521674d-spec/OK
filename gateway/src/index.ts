/**
 * FC Web 函数入口：路由 + 鉴权 + 定时扇出（原 Cloudflare Worker 入口的移植版）。
 *
 * ## 职责边界（重要）
 *
 * 这里**只做三件事**：
 * 1. 路由与鉴权；
 * 2. 把状态操作**转发**给账号池 / 任务执行器（同一进程内的 `env.pool` / `env.tasks`，
 *    状态在 Table Store 里，不再是 Durable Object）；
 * 3. 定时触发时**只负责扇出**（给各账号的 TaskRunner 入队），**不做实际任务工作**。
 *
 * ⚠️ 第 3 条是硬纪律：扇出只做入队，实际执行由 `src/fc/task-runner.ts` 的
 * `runTask` 睡眠循环 + watch dog 做；在这里做实际工作会拖垮定时触发的时限。
 *
 * ## 为什么上游请求不放在账号池里
 *
 * 把上游 fetch 与状态修改耦合，会破坏「一次调用 = 一步」的纪律。
 * 故：**网关发起上游请求，账号池只管状态**。
 */

import { type RunContext, type TaskStep } from './taskrunner/task-runner.js'
import type { AccountPool } from './pool/account-pool.js'
import type { FcContext } from './fc/context.js'
import { planByName } from './taskrunner/plans.js'
import { parseEnabled, resolveUpstream, type Env } from './env.js'
import { POJIA_PRESET_VERSION, resolvePojiaEnabled } from './gateway/pojia.js'
import { isPlainObject, mochiId, parseMochiJsonBody } from './gateway/mochi.js'
import { cliChatHeaders } from './upstream/headers.js'
import { isValidUid, LOGIN_STATE_TTL_MS, pollLogin, startLogin } from './upstream/auth.js'

/**
 * raccoon 扫码登录会话的存活时长。
 *
 * ⚠️ 与其它家不同：raccoon 的二维码**没有服务端下发的有效期**，
 * 是我们自己定的窗口。10 分钟足够「掏出手机 → 扫码 → 在微信里确认」，
 * 又不会让一个废弃会话长期占着存储。
 */
const RACCOON_LOGIN_STATE_TTL_MS = 10 * 60 * 1000
/**
 * loomy 微信扫码登录会话的存活时长。
 *
 * ⚠️ 与 raccoon 同量级（10 分钟）：微信二维码本身的有效期也在这个尺度，
 * 更长只会让用户拿到一个已经失效的二维码去扫。
 */
const LOOMY_LOGIN_STATE_TTL_MS = 10 * 60 * 1000
import type { AccountState } from './pool/state.js'
import { normalizeKeyLimits } from './pool/state.js'
import type { ProviderModel } from './providers/types.js'
import type { LoginCredential } from './upstream/auth.js'
import { parseAuthDocument, parseAuthPayload } from './upstream/import.js'
import { handleResponses } from './gateway/responses.js'
import { handleAnthropicMessages } from './gateway/anthropic-messages.js'
import { handleChatCompletions } from './gateway/server.js'
import {
  QQ_CONFIG_CREDENTIAL_UID,
  QQ_PERSONA_SYSTEM_PROMPT,
  QQ_PROACTIVE_ENABLED,
  defaultQqConfig,
  handleQqWebhook,
  parseQqConfig,
  sendQqGroupProactive,
  shouldSendQqProactive,
  type QqChatMemory,
  type QqConfig,
  type QqProactiveState,
  type QqRuntime,
  type QqStatus,
} from './gateway/qq.js'
import {
  handleImageGenerations,
  parseImageBody,
} from './gateway/media.js'
import { handleExtract } from './gateway/extract.js'
import {
  claimRefresh,
  isRefreshOutcomeUnknown,
  resolveRefreshClaim,
} from './gateway/refresh-recovery.js'
import { resolvePublicCred } from './gateway/public-credentials.js'
import { handleStt } from './gateway/stt.js'
import { handleTts } from './gateway/tts.js'
import { handleEmbeddings, handleRerank } from './gateway/vector.js'
import { handleRealtime, handleRealtimeSession } from './gateway/realtime.js'
import {
  handleMjPoll,
  handleMjSubmit,
  handleSunoPoll,
  handleSunoSubmit,
  handleVideoChannelContent,
  handleVideoChannelPoll,
  handleVideoChannelSubmit,
  isVideoChannelTaskId,
  VIDEO_CHANNEL_PROVIDER_IDS,
} from './gateway/tasks.js'
import { checkProvidersHealth, checkReadiness } from './gateway/health.js'
import {
  type AuthResult,
  type SubkeyContext,
  authenticate,
  clientIpOf,
  countUse,
} from './gateway/authz.js'
import { modelAllowed } from './store/apikeys.js'
import { buildCreditsResponse, type CreditsAccountRow, type CreditsUsageByModel } from './gateway/credits.js'
import { toRedemptionView, type OpsConfig } from './gateway/ops.js'
import { buildBtcWatchView, checkBtcWatch, parseBtcConfig } from './gateway/btc-watch.js'
import {
  buildPaperView,
  buildSignalsView,
  checkSignals,
  executePaperOrder,
  parsePaperOrder,
  resetPaperPortfolio,
} from './gateway/signals.js'
import {
  type ApiKeyLimits,
  type ApiKeyUsage,
  emptyApiKeyUsage,
  generateApiKey,
  hashApiKey,
  isRotationDue,
  isValidGroupName,
  isValidKeyAccounts,
  MAX_KEY_ACCOUNTS,
  isWindowExpired,
  keyPrefix,
  nextRotationAt,
  normalizeApiKeyLimits,
  resetUsageWindow,
  toApiKeyView,
} from './store/apikeys.js'
import {
  EXACT_CACHE_HIT_HEADER,
  EXACT_CACHE_KEY_HEADER,
  LITELLM_CACHE_KEY_HEADER,
  exactCacheKey,
  getExactCache,
  isExactCacheEnabled,
} from './gateway/exact-cache.js'
import { handleGeminiGenerate } from './gateway/gemini-protocol.js'
import {
  completeImageTask,
  failImageTask,
  getImageTask,
  markImageTaskRunning,
  submitImageTask,
} from './gateway/image-tasks.js'
import {
  dedupChannelErrors,
  getChannelMonitorMode,
  isBackfillLocked,
  listChannelErrors,
  releaseBackfillLock,
  runBackfillRound,
  setChannelMonitorMode,
  tryAcquireBackfillLock,
  type BackfillDepth,
} from './gateway/channel-monitor.js'
import { probeSummary, runProbeRound } from './gateway/probe.js'
import { fetchBalance } from './upstream/checkin.js'
import { listTasks } from './upstream/tasks.js'
import { renderPrometheusMetrics } from './upstream/metrics.js'
import { cookiesOnlyView, sessionMetaView } from './upstream/challenge-session.js'
import {
  CAMPAIGN_STARBUCKS_CODE,
  CAMPAIGN_STARBUCKS_MODULE,
  CampaignNotMetError,
  campaignTaskReady,
  claimCampaignTask,
  fetchCampaignSnapshot,
  viewCampaignTask,
} from './upstream/campaign.js'
import { listModels, MODEL_LIST_ALLOWLIST, pickCredential } from './gateway/models.js'
/**
 * 为 `/v1/models` 取聚合目录（跨 realm）。
 *
 * ⚠️ 与 `gateway/server.ts` 的 `loadAggregateCatalog` **同一个目的**，
 * 但那一份是私有的、且按单个 realm 取。这里为目录接口跨 realm 汇总。
 *
 * ⚠️ 逐家串行 + 单家兜错：一家凭据过期不该让聚合目录整个消失。
 */
async function loadAggregateCatalogForModels(
  env: Env,
  realms: readonly string[],
  closedProviders: ReadonlySet<string>,
  disabledModels: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<ReturnType<typeof buildVirtualModels>> {
  const catalogs: ProviderCatalog[] = []
  for (const providerId of providerIds()) {
    if (providerId === AGGREGATE_PROVIDER_ID) continue
    const provider = findProvider(providerId)
    if (provider === undefined || !provider.capabilities.listModels) continue
    // 用户关闭的家不出现在目录里（与主目录同一条纪律）
    if (closedProviders.has(providerId)) continue
    for (const realm of realms) {
      try {
        const pool = env.pool
        const accounts = await pool.listAccounts(realm, Date.now())
        const account = accounts.find(
          (a) => (a.provider ?? DEFAULT_PROVIDER) === providerId && !a.disabled,
        )
        if (account === undefined) continue
        const credential = (await pool.getCredential(account.uid)) as ProviderCredential | undefined
        if (credential === undefined) continue
        const bound = providerId === DEFAULT_PROVIDER ? bindBuddy(env) : provider
        const models = await bound.listModels(credential, AbortSignal.timeout(20_000))
        // ⚠️ **必须过滤用户停用的模型**（与主目录 `disabled.has(m.id)` 同一条纪律）。
        //
        // 实测缺陷：不过滤时聚合目录列出 **526** 条，而主目录只有 32 条 ——
        // 差额全是用户**自己在面板里停用**的模型。把它们重新暴露出来，
        // 等于让用户在聚合路径上又一次看到自己明确关掉的东西，
        // 而且「停用」这件事在聚合路径上**失效**了。
        const off = disabledModels.get(providerId)
        const kept = off === undefined || off.size === 0
          ? models
          : models.filter((m) => !off.has(m.id))
        if (kept.length > 0) catalogs.push({ provider: providerId, models: kept })
        break // 该家已取到目录，不必再试别的 realm
      } catch (error) {
        console.warn(
          `[aggregate] ${providerId}/${realm} 目录拉取失败：`,
          error instanceof Error ? error.message : String(error),
        )
      }
    }
  }
  return buildVirtualModels(catalogs)
}

import { jsonError } from './gateway/http.js'
import { bindBuddy, WORKBUDDY_INTL } from './providers/buddy.js'
import { registerTodayAccount, TODAY_PROVIDER_ID } from './providers/today.js'
import {
  OPENAI_COMPATIBLE_PROVIDER_ID,
  parseCredential as parseOpenAiCompatibleCredential,
  testOpenAiCompatibleConnection,
} from './providers/openai-compatible.js'
import {
  DEFAULT_PROVIDER,
  findProvider,
  parseCredentialAnywhere,
  providerCatalog,
  providerIds,
  PROVIDERS,
} from './providers/index.js'
import { splitModelName, ProviderError, type ProviderCredential } from './providers/types.js'
import {
  AGGREGATE_AUTO,
  AGGREGATE_PROVIDER_ID,
  buildVirtualModels,
  type ProviderCatalog,
} from './gateway/aggregate.js'
// ⚠️ 计费倍率从模型名后缀解析（`· x0.05`）—— 与聚合排序**共用同一个实现**。
// 各写一份必然分叉（聚合按它排序、面板按它展示，两处不一致会让用户困惑）。
import { priceFactorFromName } from './providers/canonical-models.js'
import {
  buildCodeArtsCallbackUrl,
  buildCodeArtsLoginUrl,
  codeArtsTicketCredentialToProvider,
  CODEARTS_LOGIN_CALLBACK_PATH,
  CODEARTS_LOGIN_STATE_TTL_MS,
  fetchCodeArtsTicket,
  generateCodeArtsLoginState,
  pollCodeArtsTicket,
} from './providers/codearts.js'
import {
  buildTraeCallbackUrl,
  buildTraeLoginURL,
  exchangeTraeCallback,
  generateMachineId,
  generateDeviceId,
  generateTraeLoginState,
  parseTraeCallback,
  TRAE_LOGIN_CALLBACK_PATH,
  TRAE_LOGIN_STATE_TTL_MS,
} from './providers/trae.js'
import { panelAsset, securityHeaders, loginSecurityHeaders } from './panel/index.js'

/**
 * CORS 响应头（**仅 `/v1/*`**）。
 *
 * ## 为什么需要
 *
 * `/v1/*` 的定位是「给外部应用调用的 OpenAI 兼容接口」。
 * 而**浏览器里**的调用方（网页应用、本地前端、VS Code 类扩展的 webview）
 * 会先发一个 `OPTIONS` 预检 —— 没有 CORS 头就会被浏览器直接拦掉，
 * 而服务端日志里**什么都不会出现**（因为请求根本没发出去）。
 * 实测确认：之前 `OPTIONS /v1/chat/completions` 返回 404 且无任何 CORS 头。
 *
 * ## 为什么用 `*` 是安全的（这里不涉及 cookie）
 *
 * CORS 的“危险”来自「浏览器自动附带凭据」——而本服务的鉴权**只认
 * `Authorization` 头**，浏览器不会自动带上它（见面板设计里“刻意不用 cookie”的说明）。
 * 故 `*` 只是说“任何源都可以**尝试**调用”，而“能不能调”仍由密钥决定。
 * 这也与 `/v1/*` 本是公开 API 的定位一致。
 *
 * ⚠️ 绝不要给 `/admin/*` 或面板加 `*` 这组头：那些端点靠的是同一个
 * `Authorization` 头，但把它们暴露给任意源，等于让任何网页都能
 * 拿着用户粘贴进去的密钥去操作账号（钓鱼面变大）。故 `*` **只**用于 `/v1/*`。
 *
 * 例外（2026-11-14，GitHub Pages 版面板；2026-11-23 加 Netlify 版面板）：
 * `/admin/*` 可以给**且仅给** `PANEL_ORIGINS` 白名单里的源加 CORS ——
 * 面板密钥存在这些源的 localStorage 里，其它源读不到；
 * `isAdminRequest` + `withCors(response, panelOrigin(request))`
 * 是唯一允许的组合，`withCors` 自身不得做路径判定。
 */
/**
 * 判断是不是 `/v1/*` 请求（CORS 只给这一族加）。
 *
 * ⚠️ URL 解析可能抛（异常输入），此时**返回 false**（当作非 v1）：
 * 那意味着不加 CORS —— 保守方向。反过来（误判成 v1）会给管理端点加上 CORS。
 */
function isV1Request(request: Request): boolean {
  try {
    const pathname = new URL(request.url).pathname
    // ⚠️ Ark 视频任务端点（`/api/v3/contents/generations/tasks*`）与 `/v1/*`
    // 同款对待：浏览器调用方同样要 CORS（见 `handleInner` 的 `isV1` 注释）。
    // ⚠️ Gemini 端点（`/v1beta/models/*`）同样是公开协议入口（gw.132），
    // 与 `/v1/*` 同款：子密钥鉴权 + CORS `*`。
    return pathname.startsWith('/v1/') || pathname.startsWith('/v1beta/')
      || pathname.startsWith('/api/v3/contents/generations/tasks')
  } catch {
    return false
  }
}

/**
 * 判断是不是 `/admin/*` 请求。`/admin/*` 的 CORS 只给面板源白名单
 * （`PANEL_ORIGINS`），判定收口在这里，与 isV1Request 分开 ——
 * `*` 绝不能用于管理端点。
 */
function isAdminRequest(request: Request): boolean {
  try {
    const pathname = new URL(request.url).pathname
    return pathname.startsWith('/admin/')
  } catch {
    return false
  }
}

/** 面板源白名单：`/admin/*` 的 CORS 只放行这些源（绝不能是 `*`）。
 * 2026-11-14 GitHub Pages 版面板；2026-11-23 面板迁到 Netlify 后加第二个源。
 * 面板密钥存在这些源的 localStorage 里，其它源读不到。 */
const PANEL_ORIGINS = new Set([
  'https://3594521674d-spec.github.io',
  'https://ok-jfv5.netlify.app',
])

/** 取请求的 Origin：白名单内的原样返回，白名单外的回落到 Pages 源
 *（浏览器会拦掉它 —— 与旧行为一致，不放行陌生源）。 */
function panelOrigin(request: Request): string {
  const origin = request.headers.get('origin') ?? ''
  return PANEL_ORIGINS.has(origin) ? origin : 'https://3594521674d-spec.github.io'
}

function withCors(response: Response, origin = '*'): Response {
  const headers = new Headers(response.headers)
  headers.set('access-control-allow-origin', origin)
  // ⚠️ `Authorization` 必须在允许列表里：否则浏览器不会把密钥发出去。
  headers.set('access-control-allow-headers', 'authorization, content-type')
  headers.set('access-control-allow-methods', 'GET, POST, OPTIONS')
  // ⚠️ 预检结果缓存 24 小时：否则**每个**请求都多一次 OPTIONS 往返，
  // 对流式对话这种高频场景是纯粹的延迟浪费。
  headers.set('access-control-max-age', '86400')
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

/** JSON 响应助手，统一 no-store（避免缓存鉴权结果）。 */
function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * 常量时间字符串比较。
 *
 * ⚠️ 用摘要 + `timingSafeEqual` 而不是 `===`：`===` 会在首个不同字节处短路，
 * 泄漏「已匹配多少前缀」的时序信息，足以逐字节爆破密钥
 * （Go 侧 `internal/httpauth` 同口径，连缺头也走一次比较以保持耗时形状）。
 */
async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder()
  // 先各自摘要成定长，避免「长度不同」本身泄漏信息
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ])
  const va = new Uint8Array(ha)
  const vb = new Uint8Array(hb)
  let diff = 0
  for (let i = 0; i < va.length; i += 1) diff |= (va[i] ?? 0) ^ (vb[i] ?? 0)
  return diff === 0
}

/** 校验 Bearer 密钥。未配置 `API_KEY` 时**拒绝一切**（fail-closed，不 fail-open）。 */
async function authorized(request: Request, env: Env): Promise<boolean> {
  const expected = env.API_KEY
  // ⚠️ fail-closed：没配密钥就是配置错误，不能静默放行。
  if (expected === undefined || expected === '') return false

  const header = request.headers.get('authorization') ?? ''
  const prefix = 'Bearer '
  const provided = header.startsWith(prefix) ? header.slice(prefix.length) : ''
  // 即使 provided 为空也执行比较，保持耗时形状
  return await constantTimeEqual(provided, expected)
}

/** 路由处理。 */
/**
 * @param ctx Worker 的 FcContext。
 *
 * ⚠️ **必须有它**：响应流结束后，Worker 会**取消所有未完成的 promise**。
 * 用量记账发生在流结束时（`onFinish`），若不用 `ctx.waitUntil()` 托住，
 * 它会被直接取消 —— 表现为「对话成功但用量恒为 0」，且**没有任何错误日志**
 * （线上实测踩到；这正是本项目一直在警告的静默失败形态）。
 */
/**
 * 调供应商接口，遇到 401/403 **先续期再重试一次**。
 *
 * ## ⚠️ 为什么必须抽出来（实测踩到）
 *
 * 上游令牌有寿命，过期后所有请求 401。本项目原先**从不续期** ——
 * 结果 raccoon/codearts 两个账号的余额查询全报 auth_error，
 * 而它们的模型目录明明拉得到（证明凭据本身没问题，只是 access token 过期）。
 *
 * 续期只试**一次**：续期后仍 401 说明 refresh token 也废了，再试只是白打上游。
 *
 * @returns `{ credential, value }`；续期成功时 `credential` 是新凭据（调用方已落盘）。
 */
async function withRefreshRetry<T>(
  env: Env,
  pool: AccountPool,
  providerId: string,
  credential: ProviderCredential,
  call: (credential: ProviderCredential) => Promise<T>,
): Promise<{ credential: ProviderCredential; value: T }> {
  try {
    return { credential, value: await call(credential) }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // ⚠️ 判据要**宽**，因为各家的鉴权错误文案千差万别：
    // - WorkBuddy: `auth_error` / `upstream 401`
    // - Raccoon:   `code=200003` + `authorization_verify_error`
    // - 通用:       `403` / `Forbidden` / `token` / `unauthorized`
    //
    // 实测踩到：只匹配 `auth_error|401|403|Unauthorized|token` 时，
    // Raccoon 的 `code=200003` 不含这些词 → 续期从不触发 →
    // 账号明明有**有效的** refresh token（手工验证能换到新令牌）却一直 401。
    //
    // 宁可偶尔多试一次续期（续期失败会走 catch 落回原错误），
    // 也不要漏掉真正的鉴权失败。
    const isAuth = /auth_error|unauthor|forbidden|invalid.?token|token.?expir|expired|200003|APIG\.0602|\b401\b|\b403\b/i.test(
      message,
    )
    if (!isAuth) throw error

    const provider = findProvider(providerId)
    if (provider?.refresh === undefined) throw error

    // gw.121：刷新前先领一条领取记录；结果不明时不上报成功、也不重放。
    // 同一账号已有未关闭的领取时直接拦下（不重放旧 refresh token）。
    const claimed = claimRefresh(providerId, credential.uid)
    if (claimed.blocked) {
      throw new Error(
        `刷新被拦：账号 ${credential.uid} 已有一条未确认的刷新领取记录（收据 ${claimed.claim.id}），结果不明时不重放，请等它有结论再试`,
      )
    }
    let fresh: ProviderCredential
    try {
      fresh = await provider.refresh(credential, AbortSignal.timeout(30_000))
    } catch (refreshError) {
      // 结果不明（超时/中断）记 `unknown`，其余记 `failed` —— 绝不把不明的记成成功。
      resolveRefreshClaim(
        claimed.claim.id,
        isRefreshOutcomeUnknown(refreshError) ? 'unknown' : 'failed',
        refreshError instanceof Error ? refreshError.message : String(refreshError),
      )
      throw refreshError
    }
    try {
      await pool.putCredential(credential.uid, fresh, Date.now())
    } catch (error) {
      // 令牌已换到、但没落盘：结果同样不明（旧 refresh token 可能已被轮换），记 `unknown`。
      resolveRefreshClaim(
        claimed.claim.id,
        'unknown',
        `回写凭据失败：${error instanceof Error ? error.message : String(error)}`,
      )
      throw error
    }
    // ⚠️ 只有落盘成功才记 success（见上）：落盘失败时上面已记 `unknown` 并抛错。
    resolveRefreshClaim(claimed.claim.id, 'success')
    // ⚠️ 请求路径续期成功也要记一笔：否则面板上的「上次续期时间」会
    // 一直停在旧值，而 10 天节奏的判断会误以为该账号很久没续过。
    await recordRefreshOutcome(pool, credential.uid, Date.now(), null)
    console.warn(`[refresh] ${providerId} 续期成功，已回写凭据`)
    return { credential: fresh, value: await call(fresh) }
  }
}

/**
 * 把设备码登录拿到的凭据转成该供应商的 `ProviderCredential`。
 *
 * ## ⚠️ 为什么必须走供应商自己的 `parseCredential`（不要手搓字段）
 *
 * 手搓会漏掉 `extras`，而 `extras` 里有两个字段是**主流程必需**的：
 * - `realm`：决定账号落到哪个 `AccountPool` **分片** —— 落错分片等于
 *   「账号存进去了，但按 realm 查永远查不到」（`/admin/import` 同样从
 *   `credential.extras['realm']` 取分片，见本文件的导入端点）；
 * - `enterpriseId`：续期请求的必填头 `X-Enterprise-Id`，漏了企业账号**永远续期失败**
 *   （`src/providers/buddy.ts:194-196` 明确记了这条）。
 *
 * `domain` 也必须落实：`AccountPool.migrateBuddyIds` 用
 * 「`provider === 'workbuddy'` **且** domain 不含 `workbuddy.ai`」判定为
 * 「本项目早期把国内版叫 workbuddy 时存下的账号」并迁到 `buddy`
 * （`src/pool/AccountPool.ts:178-181`）。国际版登录若 domain 为空串，
 * 刚存进来的国际账号会被这条迁移**误判成国内账号**（静默、且要重新登录才能恢复）。
 * 故国际版缺 domain 时补上本轮登录**实际使用**的固定域名 —— 这不是编造：
 * 下面 `/admin/providers/login/start` 的 workbuddy 分支恒用该域名发起登录。
 */
function toProviderCredential(providerId: string, cred: LoginCredential): ProviderCredential {
  const provider = findProvider(providerId)
  if (provider === undefined) {
    throw new Error(`未知供应商「${providerId}」，无法把登录结果转成凭据`)
  }
  return provider.parseCredential({
    accessToken: cred.accessToken,
    refreshToken: cred.refreshToken,
    expiresAt: cred.expiresAt,
    domain:
      cred.domain !== ''
        ? cred.domain
        : providerId === WORKBUDDY_INTL.id
          ? 'www.workbuddy.ai'
          : '',
    // ⚠️ realm 用**本轮登录请求的** realm，不靠 domain 猜：
    // 上游 token 响应里未必带 domain，而 `parseAuthDocument` 在缺 domain 时会
    // 回落 `cn`（`src/upstream/import.ts:166-167`）—— 国际版会被错判成国内版。
    realm: cred.realm,
    uid: cred.uid,
    enterpriseId: cred.enterpriseId,
    nickname: cred.nickname,
  })
}

/**
 * 把供应商登录拿到的凭据加密落盘（与 `/admin/import` 同一套 key 规则）。
 *
 * ⚠️ 存储 key 的加前缀规则必须与导入路径**完全一致**，
 * 否则同一个账号会因为「登录进来」和「导入进来」而变成两条记录。
 *
 * ⚠️ **分片由凭据里的 `realm` 决定**（不是由调用方传进来的 stub 决定）：
 * `realm` 是「这个账号属于哪个 `AccountPool` 分片」的唯一真相源，
 * 与 `/admin/import` 取分片的口径一致。若改为「调用方传哪个 stub 就存哪个分片」，
 * 国际版（realm=global）登录会被存进 cn 分片 —— 表现为「登录成功，但账号列表为空」，
 * 且极难归因。故这里自己按 `extras['realm']` 取 stub。
 */
async function persistProviderCredential(
  env: Env,
  credential: ProviderCredential,
  now: number,
): Promise<Record<string, unknown>> {
  const providerId = credential.provider
  const storageUid = providerId === DEFAULT_PROVIDER ? credential.uid : `${providerId}:${credential.uid}`
  const realm = credential.extras['realm'] ?? 'cn'
  const pool = env.pool
  await pool.createAccount(
    { uid: storageUid, nickname: credential.nickname, realm, provider: providerId },
    now,
  )
  await pool.revive(storageUid, now)
  await pool.putCredential(storageUid, credential, now)
  return { done: true, provider: providerId, uid: storageUid, nickname: credential.nickname, realm }
}

/**
 * 找出某供应商的账号**实际在哪个分片**。
 *
 * ## ⚠️ 为什么必须有它（实测踩到：「国际版的模型管理不了」）
 *
 * 账号按凭据的 `extras.realm` 分片存放（WorkBuddy 国际版在 `global`），
 * 而模型的「启用/停用」列表是**按供应商存在分片里**的
 *（`disabledModels`，见 `AccountPool`）。
 *
 * 所有管理类端点原先一律 `body.realm ?? 'cn'` —— 于是对国际版：
 * 读的是 cn 分片（那里没有它的停用记录，看起来「一个都没关」），
 * 写也写进 cn 分片（**真正的账号在 global，读的时候根本看不到**）。
 * 用户的表现就是「开关点了没反应 / 管理不了」。
 *
 * 规则：先用调用方指定的分片；若该分片里**这个供应商一个账号都没有**，
 * 就回退到另一个。只在「一个都没有」时回退，避免把
 *「有账号但都在冷却」误判成「该换分片」。
 */
async function realmForProvider(
  env: Env,
  providerId: string,
  requested: string | undefined,
): Promise<string> {
  const candidates = requested === undefined || requested === '' ? ['cn', 'global'] : [requested]
  for (const realm of candidates) {
    const pool = env.pool
    const has = (await pool.listAccounts(realm, Date.now())).some(
      (a) => (a.provider ?? DEFAULT_PROVIDER) === providerId,
    )
    if (has) return realm
  }
  // 都没账号：用调用方指定的（或默认 cn），让后续逻辑如实报「没有账号」
  return requested === undefined || requested === '' ? 'cn' : requested
}

/**
 * 写「停用模型」列表 —— 写到**该供应商账号所在的规范分片**，
 * 并把同一批 id 从**另一个分片**清掉（自愈）。
 *
 * ## ⚠️ 为什么必须清另一个分片（实测踩到）
 *
 * 修复前所有管理端点都写 `realm='cn'`，于是 WorkBuddy 国际版的停用记录
 * 被写进了 **cn** 分片（而它的账号在 global）。后来读的时候是**两个分片合并**，
 * 于是「在 global 里启用」之后，cn 分片里那条陈旧记录仍然把模型标成已停用 ——
 * 表现为「开关点了返回 ok，但状态没变」，用户说「管理不了」。
 *
 * 所以写入时必须**双写清理**：规范分片设成新值，另一个分片把同批 id 删掉。
 * 这样无论历史脏数据在哪，下一次写操作都会把它纠正过来（自愈，无需手工迁移）。
 */
async function writeDisabledModels(
  env: Env,
  providerId: string,
  realm: string,
  mutate: (current: Set<string>) => void,
): Promise<number> {
  const canonical = env.pool
  const current = new Set(await canonical.getDisabledModels(providerId))
  mutate(current)
  await canonical.setDisabledModels(providerId, [...current])

  // ⚠️ 另一个分片**镜像**成同一份列表（不是「按 current 过滤」）。
  //
  // 我第一版写成 `otherList.filter((id) => !current.has(id))` —— 那是错的：
  // 它保留的是「canonical 里**仍然**停用的 id」，于是当 canonical 本来就是空
  //（WorkBuddy 国际版的停用记录**全在 cn** 分片、global 里一条没有）时，
  // `current` 为空 ⇒ 一个都不删 ⇒ cn 那 29 条陈旧记录原封不动，
  // 合并读取后模型仍显示为停用（用户看到的还是「开关没反应」）。
  //
  // 正确做法是**镜像**：停用状态在逻辑上属于「供应商」而非「分片」，
  // 故两个分片最终应持有同一份列表。这样无论历史脏数据落在哪，
  // 任何一次写操作都会把它纠正过来（自愈），也不需要手工迁移。
  const otherRealm = realm === 'cn' ? 'global' : 'cn'
  const other = env.pool
  const finalList = [...current]
  const otherList = await other.getDisabledModels(providerId)
  const same =
    otherList.length === finalList.length && otherList.every((id) => current.has(id))
  if (!same) {
    await other.setDisabledModels(providerId, finalList)
  }
  return current.size
}

/**
 * 找出登录会话**实际存在哪个分片**（cn / global）。
 *
 * ⚠️ 必须两个都查：账号按凭据的 `realm` 分片存放，而登录会话与账号同分片 ——
 * WorkBuddy 国际版的会话在 `global`，其余家在 `cn`。只查 `cn` 会让国际版登录
 * 永远回「会话不存在或已过期」（会话就在隔壁分片里）。
 *
 * ⚠️ 这是**免鉴权路径（浏览器回调）与鉴权路径共用**的查找：两边必须
 * 用同一套规则，否则会出现「回调说会话在 global、轮询只找 cn」这类撕裂。
 */
async function findLoginSession(
  env: Env,
  state: string,
): Promise<
  { realm: string; payload: Record<string, unknown>; pool: AccountPool } | undefined
> {
  if (state === '') return undefined
  for (const realm of ['cn', 'global']) {
    const probe = env.pool
    const session = (await probe.getLoginSession(state, Date.now())) as Record<string, unknown> | undefined
    // ⚠️ 连同**命中分片的 stub** 一起返回：调用方要就地更新会话
    // （登录会话的状态每轮都要写回），自己按 realm 重建 stub
    // 容易写错分片，而写错分片的表现是「节流失效」这种静默故障。
    if (session !== undefined) return { realm, payload: session, pool: probe }
  }
  return undefined
}

/** 从会话载荷里安全读字符串（缺失/类型不符返回空串）。 */
function sessionString(payload: Record<string, unknown>, key: string): string {
  const value = payload[key]
  return typeof value === 'string' ? value : ''
}

/** 从会话载荷里安全读数值（缺失/类型不符返回 `undefined`）。 */
function sessionNumber(payload: Record<string, unknown>, key: string): number | undefined {
  const value = payload[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * 渲染**浏览器回跳登录**的结果页（codearts 与 trae 共用）。
 *
 * ## 为什么是**纯静态 HTML**
 *
 * 页面必须**不带任何脚本**：面板的 CSP 是 `default-src 'none'; script-src 'self'`，
 * 而这里复用同一套安全头（`securityHeaders()`）。要放脚本就得放开
 * `unsafe-inline`，那等于放弃 XSS 防护（`src/panel/index.ts` 的原注释）。
 * 用户只需要「看一眼说明 + 点回面板」，静态 HTML 完全够用。
 *
 * ⚠️ 所有插值都经 `escapeHtml`：`detail` 可能包含**上游原文**
 * （如 ticket 端点返回的错误文案），不转义就是反射型 XSS。
 *
 * ## ⚠️ 为什么两家必须共用（而不是各写一份）
 *
 * codearts 与 trae 的回调页做的是**同一件事**（告诉用户「回面板去，凭据由面板
 * 写」），差异只有标题与说明文字。各写一份必然漂移 —— 上一轮 codearts 的页面
 * 就出现过「文案说有脚本、实际没有」这种只有一处改到的问题。
 * 故这里只保留**一个**渲染函数，两家传不同文案。
 */
function loginCallbackPage(input: {
  status: number
  ok: boolean
  title: string
  detail: string
}): Response {
  const color = input.ok ? '#1a7f37' : '#b42318'
  const body = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(input.title)}</title>
</head>
<body style="margin:0;padding:0;background:#0d1117;color:#e6edf3;font-family:system-ui,-apple-system,'Segoe UI',sans-serif">
<main style="max-width:640px;margin:12vh auto;padding:28px 32px;background:#161b22;border:1px solid #30363d;border-radius:12px">
<h1 style="margin:0 0 12px;font-size:20px;color:${color}">${escapeHtml(input.title)}</h1>
<p style="margin:0 0 18px;line-height:1.7;font-size:14px;color:#c9d1d9">${escapeHtml(input.detail)}</p>
<p style="margin:0 0 8px;line-height:1.7;font-size:14px;color:#8b949e">
凭据由<b>面板</b>负责写入（本页不写任何凭据）。请回到面板查看结果，无需关闭本页。
</p>
<p style="margin:18px 0 0"><a href="/panel/" style="color:#58a6ff;font-size:14px">返回管理面板</a></p>
</main>
</body>
</html>`
  return new Response(body, {
    status: input.status,
    headers: { ...securityHeaders(), 'content-type': 'text/html; charset=utf-8' },
  })
}

/** HTML 转义（回调页会插入上游原文，必须转义）。 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * 浏览器落点：`GET /login/codearts/callback/<state>?secret=…`（**免鉴权**）。
 *
 * ## 为什么不鉴权（以及凭什么安全）
 *
 * 浏览器是被华为**重定向**过来的，它带不了 `Authorization` 头。
 * 故这里**不能**用管理密钥，改用 `state` 本身作为能力凭证：
 * - `state` 是 32 字节 CSPRNG（{@link generateCodeArtsLoginState}），不可猜；
 * - 它绑定到一个**已经存在**的 `codearts` 登录会话（`kind === 'codearts'`），
 *   所以回调**永远无法**给任意其它供应商写凭据 —— 供应商只能来自会话载荷，
 *   **绝不**从 URL 参数取；
 * - 会话 10 分钟过期（{@link CODEARTS_LOGIN_STATE_TTL_MS}），且用完即删。
 *
 * ## 为什么 `state` 在**路径**里
 *
 * 见 `src/providers/codearts.ts` 的 {@link CODEARTS_LOGIN_CALLBACK_PATH} 注释：
 * 参考实现的回调 URL 不带 query（`login.ts:26`），故无法推断华为是「合并 query」
 * 还是「字符串拼 `?secret=`」；state 放路径里对两种行为都成立。
 * 同时这里对 query 形态（`?state=`）与最坏情况的「`state=x?secret=y`」都做了
 * 兼容解析，见下方剥离逻辑。
 *
 * ## 为什么真正的轮询不在这里阻塞
 *
 * 浏览器在等这一份响应，不能堵着它两分钟。故：
 * - 立刻回一个静态提示页；
 * - 真正的权威是 `GET /admin/providers/login/poll`（面板每 3 秒调一次），
 *   它既读回这里的结果、也能自己再打一次 ticket 端点。
 * FC 版没有 `waitUntil`，回调不再后台轮询 —— 换票全靠面板轮询完成。
 */
async function handleCodeArtsCallback(
  env: Env,
  url: URL,
  path: string,
): Promise<Response> {
  // ── state：路径优先，其次 query ──
  let state = path.startsWith(`${CODEARTS_LOGIN_CALLBACK_PATH}/`)
    ? decodeURIComponent(path.slice(CODEARTS_LOGIN_CALLBACK_PATH.length + 1))
    : ''
  const params = url.searchParams
  if (state === '') state = params.get('state') ?? ''
  let secret = params.get('secret') ?? ''

  /**
   * ⚠️ **`fingerprint` 是华为的另一种回传形态**（实测用户反馈里出现）。
   *
   * 参考实现**同时**处理两种（`login.ts:187-200` 与 `:201`）：
   * - `?secret=<值>` → 拿它去 ticket 端点换凭据；
   * - `?fingerprint=<base64(URL)>` → 解出那个 URL，从它的 query 里取
   *   `token` / `access_token` / `accessToken` / `authCode`（`pickToken`，
   *   `login.ts:149-155`）。
   *
   * 我们的实现**原先只有 `secret` 分支** —— 若华为回的是 `fingerprint`，
   * 我们会直接判「回调参数不完整」，用户看到的就是一直等不到结果。
   *
   * ⚠️ `fingerprint` 里的 URL **未必带 token**：实测用户反馈里那个
   * fingerprint 解出来只是 `/doer/login?...` 自身的地址（没有 token 字段）——
   * 那种情况下它**不是**完成信号，应继续当作「等待中」，而不是报错。
   * 故这里只在**真的解出 token** 时才认它。
   */
  let fingerprintToken = ''
  const fingerprintRaw = params.get('fingerprint') ?? ''
  if (fingerprintRaw !== '') {
    try {
      // Workers 里没有 Buffer，用 atob 解 base64（含 URL-safe 变体）
      const normalized = fingerprintRaw.replaceAll('-', '+').replaceAll('_', '/')
      const decoded = atob(normalized)
      const inner = new URLSearchParams(new URL(decoded).search)
      fingerprintToken = inner.get('token')
        ?? inner.get('access_token')
        ?? inner.get('accessToken')
        ?? inner.get('authCode')
        ?? ''
    } catch {
      // 解码失败：不当作错误（它可能只是我们看不懂的中间态），继续走 secret 分支
    }
  }

  // ⚠️ 最坏情况的剥离：若华为把 `?secret=` 直接拼在了已有 query 后面，
  // 我们会解析出 `state = "<state>?secret=<secret>"`。把 secret 剥出来，
  // 否则 state 找不到会话、而 secret 又缺失 —— 表现为「回调页报参数缺失」。
  const questionMark = state.indexOf('?')
  if (questionMark >= 0) {
    const inner = new URLSearchParams(state.slice(questionMark + 1))
    if (secret === '') secret = inner.get('secret') ?? ''
    state = state.slice(0, questionMark)
  }

  // ⚠️ **诊断日志**（排查「登录后一直显示登录中」必需）。
  //
  // 用户报障：华为登录完成后面板一直停在「等待授权中…」。
  // 要判断是「浏览器压根没回跳到我们」还是「回跳了但参数形态与预期不符」，
  // 必须能看见**实际收到的参数名**。
  //
  // ⚠️ 只记**参数名与长度**，不记 `secret` 的值 —— 它是换取凭据的能力凭证，
  // 写进日志等于泄漏（日志会进面板、也可能被导出）。
  console.log(
    `[codearts-callback] 收到回跳：path=${path.slice(0, 60)} `
    + `params=[${[...params.keys()].join(',')}] `
    + `secretLen=${secret.length} stateLen=${state.length}`,
  )

  // 用户在华为页面上取消授权：不是错误，但要如实说明（参考实现只回 400）。
  const upstreamError = params.get('error') ?? params.get('error_code')
  if (upstreamError !== null && upstreamError !== '') {
    const description = params.get('error_description') ?? params.get('error_msg') ?? ''
    return loginCallbackPage({
      status: 400,
      ok: false,
      title: '授权未完成',
      detail: `华为侧返回了错误：${upstreamError}${description === '' ? '' : `（${description}）`}。请在面板重新发起登录。`,
    })
  }

  // ⚠️ `fingerprint` 里解出 token 时，它**等价于** `secret`（都是完成信号），
  // 故不能因为它没带 `secret` 就判「参数不完整」。
  // ⚠️ 第三种可能：华为**直接回传 token**（参考实现的 `pickToken` 就是为这条路径准备的，
  // 见 `login.ts:149-155`）。它认 `token` / `access_token` / `accessToken` / `authCode`。
  // 我们的实现原先只认 `secret` —— 若上游换成直接回传，我们会判「参数不完整」。
  const directToken = params.get('token')
    ?? params.get('access_token')
    ?? params.get('accessToken')
    ?? params.get('authCode')
    ?? ''
  if (directToken !== '') secret = secret === '' ? directToken : secret

  if (state === '' || (secret === '' && fingerprintToken === '')) {
    // ⚠️ 文案要点明**收到了什么**，便于用户与我们一起定位。
    // 实测用户反馈：华为把他送到了 `/doer/login?...&fingerprint=<base64(当前URL)>`，
    // 那个 fingerprint 解出来**不含 token** —— 即浏览器还没走到回调。
    // 只说「参数不完整」会让人以为是我们这边坏了。
    const got = [...params.keys()].join(', ') || '（无 query 参数）'
    return loginCallbackPage({
      status: 400,
      ok: false,
      title: '回调参数不完整',
      detail: `这次跳转没有带上可用于换取凭据的 state/secret（实际收到：${got}）。`
        + '请在面板重新发起登录；若反复出现，请把浏览器地址栏内容反馈给我们。',
    })
  }

  const saved = await findLoginSession(env, state)
  // ⚠️ **必须**校验 kind：会话是「谁」只能由服务端记的载荷说了算。
  // 不校验就等于允许用任意 state 把凭据写进任意供应商的流程里。
  if (saved === undefined || saved.payload['kind'] !== 'codearts') {
    return loginCallbackPage({
      status: 410,
      ok: false,
      title: '登录会话不存在或已过期',
      detail: '会话有效期 10 分钟（浏览器耗时过久会过期）。请回到面板重新点「发起登录」。',
    })
  }

  const ticketId = sessionString(saved.payload, 'ticketId')
  if (ticketId === '') {
    return loginCallbackPage({
      status: 410,
      ok: false,
      title: '登录会话已损坏',
      detail: '会话里没有 ticket_id，无法换取凭据。请在面板重新发起登录。',
    })
  }

  const pool = env.pool
  // ⚠️ 回写时必须用**会话原本的过期时刻**（载荷里自带的 `expiresAt`）。
  // 若写成 `Date.now() + TTL`，每次回跳都会把窗口续满 —— 一个被泄漏的 state
  // 就能被无限续期，能力凭证的窗口形同虚设。
  // （`getLoginSession` 不回传 expires_at，故创建会话时把它一并存进载荷。）
  const expiresAt = sessionNumber(saved.payload, 'expiresAt') ?? (Date.now() + CODEARTS_LOGIN_STATE_TTL_MS)
  const withSecret: Record<string, unknown> = { ...saved.payload, secret, secretAt: Date.now() }
  await pool.saveLoginSession(state, withSecret, expiresAt)

  // ⚠️ FC 版删掉了原 Worker 的 `ctx.waitUntil` 后台轮询（plan §3.3）：
  // FC 没有 waitUntil，而 `pollCodeArtsLogin` 本来就能独立完成换票
  // （面板每 3 秒轮询一次）—— 回调只做“把 secret 写回会话 + 立即回静态提示页”，
  // 换票全靠面板轮询。这是现有注释自己写明的降级路径，不是功能缩水。
  // ⚠️ 这里不调用 `persistProviderCredential`：落盘只有一条路（poll 端点），
  // 避免「回调写一次、轮询又写一次」两处各自演进。

  return loginCallbackPage({
    status: 200,
    ok: true,
    title: '授权完成，请回到面板',
    detail: '浏览器这一程已经走完，本服务正在用华为回传的 secret 换取凭据。'
      + '请切回管理面板（本页可以关闭），凭据会自动加密保存到账号池。',
  })
}

/**
 * 完成一次 CodeArts 浏览器登录：把 ticket 换到的材料落盘成正式凭据。
 *
 * 两个来源，优先级明确：
 * 1. 会话里已有 `credential`（回调的后台轮询写进来的）⇒ 直接用；
 * 2. 否则自己再**打一次** ticket 端点（回调的 `waitUntil` 只有 30 秒预算，
 *    且可能被提前回收 ⇒ 面板轮询必须能独立完成这件事）。
 *
 * ⚠️ 单次尝试（不是循环）：面板每 3 秒轮询一次，**在这里空等会叠加**成并发
 * 轮询同一个 ticket。按一次的粒度做，整体节奏交给面板。
 */
async function pollCodeArtsLogin(
  env: Env,
  saved: { realm: string; payload: Record<string, unknown> },
  state: string,
  now: number,
): Promise<Response> {
  const payload = saved.payload
  const pool = env.pool

  // 终态失败：反复轮询不会有别的结果，如实复述原因（而不是让面板空等到超时）。
  const failed = sessionString(payload, 'failed')
  if (failed !== '') {
    return json({ done: false, status: 'failed', message: `CodeArts 登录失败：${failed}` })
  }

  let material: unknown = payload['credential']
  if (material === undefined) {
    const secret = sessionString(payload, 'secret')
    if (secret === '') {
      return json({
        done: false,
        status: 'awaiting_browser',
        // ⚠️ 文案里带上**自查方法**：这条分支意味着「浏览器还没回到本服务」。
        // 用户能据此区分「登录没做完」与「回调没接住」——
        // 前者继续操作即可，后者需要看浏览器地址栏并反馈给我们。
        message: '等待浏览器完成授权…（登录成功后浏览器应自动跳到本服务的「授权完成」提示页。'
          + '若浏览器停在华为页面不动、或跳到别处，请把地址栏内容反馈给我们）',
      })
    }
    const ticketId = sessionString(payload, 'ticketId')
    let outcome
    try {
      outcome = await fetchCodeArtsTicket(ticketId, secret)
    } catch (error) {
      // 明确被拒：记进会话，后续轮询复述同一原因（不静默、也不无限重试）。
      const message = error instanceof Error ? error.message : String(error)
      await pool.saveLoginSession(state, { ...payload, failed: message }, sessionNumber(payload, 'expiresAt') ?? now + CODEARTS_LOGIN_STATE_TTL_MS)
      return json({ done: false, status: 'failed', message: `CodeArts 登录失败：${message}` })
    }
    if (outcome.status === 'pending') {
      return json({ done: false, status: 'pending', message: '已收到授权回调，正在换取凭据…' })
    }
    material = outcome.credential
  }

  // ⚠️ 走 provider 自己的解析（同一套 uid / expiresAt / extras 规则），
  // 保证「登录进来」与「粘贴导入」落成**同一条**账号记录。
  const credential = codeArtsTicketCredentialToProvider(material as never)
  const result = await persistProviderCredential(env, credential, now)
  // 落盘成功后才清会话：失败时保留，用户可继续轮询重试。
  await pool.removeLoginSession(state)
  return json(result)
}

/**
 * 浏览器落点：`GET /login/trae/callback/<state>?<TRAE 回传的凭证>`（**免鉴权**）。
 *
 * ## 为什么不鉴权（以及凭什么安全）
 *
 * 与 codearts 完全同款（见 {@link handleCodeArtsCallback} 的说明）：浏览器是被
 * TRAE **重定向**过来的，带不了 `Authorization` 头，故改用 `state` 本身作为
 * 能力凭证 —— 32 字节 CSPRNG、绑定到一个**已经存在**的 `trae` 会话
 * （`kind === 'trae'`，供应商只来自会话载荷、**绝不**从 URL 取）、10 分钟过期。
 *
 * ## ⚠️ 与 codearts 的两处关键差异
 *
 * 1. **这里不换取凭据，只把材料写回会话。**
 *    TRAE 的 `ExchangeToken` 会**轮换** `refresh_token`（见 `trae.ts` 的
 *    {@link refresh}），而回调的 `ctx.waitUntil` 与面板轮询是**两个独立请求**。
 *    若两边都交换，第二次会用同一个旧 refreshToken 打上游 —— 必然失败，
 *    且可能把第一次拿到的凭据丢掉（`types.ts` 的「轮换型 refresh token 的
 *    操作纪律」）。codearts 能在回调里轮询是因为它的 ticket 换取是**幂等 GET**。
 * 2. **凭证材料必须落在会话里**（`callback` 字段），不能放模块内存 ——
 *    回调与轮询是两个 HTTP 请求，Workers 无跨请求内存（AGENTS.md §4.2）。
 *
 * ## 为什么不需要 `ctx.waitUntil`
 *
 * 这一程只做「解析 URL + 写一次 DO」，没有要等的上游请求，故同步完成即可。
 */
async function handleTraeCallback(
  env: Env,
  url: URL,
  path: string,
): Promise<Response> {
  // ── state：路径优先，其次 query ──
  let state = path.startsWith(`${TRAE_LOGIN_CALLBACK_PATH}/`)
    ? decodeURIComponent(path.slice(TRAE_LOGIN_CALLBACK_PATH.length + 1))
    : ''
  const params = url.searchParams
  if (state === '') state = params.get('state') ?? ''

  // ⚠️ 最坏情况的剥离：若 TRAE 把凭证直接拼在了已有 query 后面，我们会解析出
  // `state = "<state>?refreshToken=…"`（与 codearts 的 `?secret=` 同型风险）。
  // 把 query 部分还原成可解析的 search，否则 state 找不到会话、
  // 而凭证又读不到 —— 表现为「回调页报会话不存在」。
  const questionMark = state.indexOf('?')
  let search = params
  if (questionMark >= 0) {
    const inner = new URLSearchParams(state.slice(questionMark + 1))
    for (const [key, value] of inner) if (!search.has(key)) search.append(key, value)
    state = state.slice(0, questionMark)
  }

  // ⚠️ **诊断日志**（排查「登录后一直显示登录中」必需）。
  //
  // 要判断是「浏览器压根没回跳到我们」还是「回跳了但参数形态与预期不符」，
  // 必须能看见**实际收到的参数名**。
  //
  // ⚠️ 只记**参数名与长度**，不记 `refreshToken` / `userJwt` 的值 ——
  // 它们是能换取凭据的秘密，写进日志等于泄漏（日志会进面板、也可能被导出）。
  console.log(
    `[trae-callback] 收到回跳：path=${path.slice(0, 60)} `
    + `params=[${[...search.keys()].join(',')}] stateLen=${state.length}`,
  )

  // 用户在 TRAE 页面上取消授权：不是错误，但要如实说明。
  const upstreamError = search.get('error') ?? search.get('error_code')
  if (upstreamError !== null && upstreamError !== '') {
    const description = search.get('error_description') ?? search.get('error_msg') ?? ''
    return loginCallbackPage({
      status: 400,
      ok: false,
      title: '授权未完成',
      detail: `TRAE 侧返回了错误：${upstreamError}${description === '' ? '' : `（${description}）`}。请在面板重新发起登录。`,
    })
  }

  if (state === '') {
    return loginCallbackPage({
      status: 400,
      ok: false,
      title: '回调参数不完整',
      detail: '这次跳转没有带上 state。请在面板重新发起登录；'
        + '若反复出现，请改用「粘贴凭据导入」。',
    })
  }

  const saved = await findLoginSession(env, state)
  // ⚠️ **必须**校验 kind：会话是「谁」只能由服务端记的载荷说了算。
  // 不校验就等于允许用任意 state 把凭据写进任意供应商的流程里。
  if (saved === undefined || saved.payload['kind'] !== 'trae') {
    return loginCallbackPage({
      status: 410,
      ok: false,
      title: '登录会话不存在或已过期',
      detail: '会话有效期 10 分钟（浏览器耗时过久会过期）。请回到面板重新点「发起登录」。',
    })
  }

  // ⚠️ 从**拼好的 search** 重建相对 URL 交给 provider 解析：这样上面剥离出来的
  // `state?refreshToken=…` 形态也能被正常解出（provider 只关心凭证参数）。
  const parsed = parseTraeCallback(`/login/trae/callback?${search.toString()}`)
  if (!parsed.ok) {
    // ⚠️ **必须把失败也写回会话**：否则面板只能一直等到超时，
    // 用户看到的是「一直在等待」，而真实原因是「上游换了流程」或「参数名变了」。
    const pool = env.pool
    const expiresAt = sessionNumber(saved.payload, 'expiresAt') ?? (Date.now() + TRAE_LOGIN_STATE_TTL_MS)
    await pool.saveLoginSession(state, { ...saved.payload, failed: parsed.reason }, expiresAt)
    return loginCallbackPage({
      status: 400,
      ok: false,
      title: '回调无法解析',
      detail: `${parsed.reason}。请在面板重新发起登录；若反复出现，请改用「粘贴凭据导入」。`,
    })
  }

  const pool = env.pool
  // ⚠️ 回写时必须用**会话原本的过期时刻**（载荷里自带的 `expiresAt`）。
  // 若写成 `Date.now() + TTL`，每次回跳都会把窗口续满 —— 一个被泄漏的 state
  // 就能被无限续期，能力凭证的窗口形同虚设（与 codearts 同款理由）。
  const expiresAt = sessionNumber(saved.payload, 'expiresAt') ?? (Date.now() + TRAE_LOGIN_STATE_TTL_MS)
  await pool.saveLoginSession(
    state,
    { ...saved.payload, callback: parsed.info, callbackAt: Date.now() },
    expiresAt,
  )

  return loginCallbackPage({
    status: 200,
    ok: true,
    title: '授权完成，请回到面板',
    detail: '浏览器这一程已经走完。请切回管理面板（本页可以关闭），'
      + '凭据会自动加密保存到账号池。',
  })
}

/**
 * 完成一次 TRAE 浏览器登录：用回调写下的材料换凭据并落盘。
 *
 * ⚠️ **只有这里调 `ExchangeToken`**（回调只解析、不交换）—— 理由见
 * {@link handleTraeCallback} 的差异说明：该端点会轮换 refreshToken，
 * 两处都调会让第二次必然失败。
 *
 * ⚠️ 单次尝试（不是循环）：面板每 3 秒轮询一次，在这里空等会叠加成并发请求。
 */
async function pollTraeLogin(
  env: Env,
  saved: { realm: string; payload: Record<string, unknown> },
  state: string,
  now: number,
): Promise<Response> {
  const payload = saved.payload
  const pool = env.pool

  // 终态失败：反复轮询不会有别的结果，如实复述原因（而不是让面板空等到超时）。
  const failed = sessionString(payload, 'failed')
  if (failed !== '') {
    return json({ done: false, status: 'failed', message: `TRAE 登录失败：${failed}` })
  }

  // 已有材料 ⇒ 只做「换凭据 + 落盘」，不再看浏览器那一程。
  // 还没有 ⇒ 说明回调尚未到达，如实告诉面板「等浏览器」。
  //
  // ⚠️ 换取失败**不写 `failed`**：`ExchangeToken` 的 5xx / 429 是瞬时的
  // （`traePostJson` 已标 `retryable`），写死会让用户必须重新发起登录；
  // 而面板会继续轮询，下一次很可能就成功。只有明确的 4xx 才值得记成终态。
  const material = payload['callback']
  if (material === undefined || typeof material !== 'object' || material === null) {
    return json({
      done: false,
      status: 'awaiting_browser',
      message: '等待浏览器完成授权…（登录后浏览器会跳到本服务的提示页，回到本面板即可）',
    })
  }

  const machineId = sessionString(payload, 'machineId')
  const deviceId = sessionString(payload, 'deviceId')
  if (machineId === '' || deviceId === '') {
    return json({
      done: false,
      status: 'failed',
      message: 'TRAE 登录失败：登录会话缺少 machine_id / device_id，请重新发起登录',
    })
  }

  let credential: ProviderCredential
  try {
    credential = await exchangeTraeCallback(
      material as never,
      { machineId, deviceId },
      { nowMs: now },
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const terminal = error instanceof ProviderError && !error.retryable
    if (terminal) {
      const expiresAt = sessionNumber(payload, 'expiresAt') ?? (now + TRAE_LOGIN_STATE_TTL_MS)
      await pool.saveLoginSession(state, { ...payload, failed: message }, expiresAt)
      return json({ done: false, status: 'failed', message: `TRAE 登录失败：${message}` })
    }
    // 瞬时失败：如实回一句，会话保留，面板下一次轮询会重试。
    return json({ done: false, status: 'pending', message: `换取凭据失败，正在重试：${message}` })
  }

  const result = await persistProviderCredential(env, credential, now)
  // 落盘成功后才清会话：失败时保留，用户可继续轮询重试。
  await pool.removeLoginSession(state)
  return json(result)
}

/**
 * Worker 的 `fetch` 入口 —— **带兜底的异常边界**。
 *
 * ## 🔴 为什么必须包这一层（实测缺陷）
 *
 * 原先 `export default { fetch: handle }` 直接暴露业务函数，而 `handle`
 * **完全没有 try/catch**。于是任何一个未捕获的抛出（provider 里某个
 * 解析分支、DO RPC、上游返回了意外形状…）都会变成 Cloudflare 的
 * **裸 `error code: 1101`**：
 *
 * - 客户端只看到 `error code: 1101` + HTTP 500，**不知道发生了什么**；
 * - 我们这边也拿不到可读原因（日志里只有 CF 的内部码）；
 * - 实测触发场景：上游排队多轮耗尽后（约 122s）抛出的路径。
 *
 * ⚠️ 这与本项目「**绝不静默失败**」（§7.2）的纪律直接冲突 ——
 * `1101` 就是最彻底的静默失败：既没有原因，也没有可操作信息。
 *
 * 故这里加一层边界：把抛出转成**带可读原因**的 500 JSON，
 * 同时在日志里打出完整堆栈（`console.error` 会进 Workers Logs）。
 *
 * ⚠️ **只兜异常，不改行为**：正常路径一个字节都不受影响。
 */
async function handle(request: Request, env: Env, ctx: FcContext): Promise<Response> {
  try {
    const response = await handleInner(request, env, ctx)
    // ⚠️ 出口处统一加 CORS：`/v1/*` 用 `*`，`/admin/*` 只认面板源白名单。
    if (isV1Request(request)) return withCors(response)
    if (isAdminRequest(request)) return withCors(response, panelOrigin(request))
    return response
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const stack = error instanceof Error ? (error.stack ?? '') : ''
    // ⚠️ 打完整堆栈进 Workers Logs —— 否则排查时只剩一个 1101。
    // 请求信息也打上（路径 + 方法），但**绝不打 Authorization**。
    const url = (() => { try { return new URL(request.url) } catch { return undefined } })()
    console.error(
      `[unhandled] ${request.method} ${url?.pathname ?? '(bad url)'} → ${message}\n${stack}`,
    )
    // 回给客户端**可读原因**（而不是 `error code: 1101`）。
    const failure = new Response(
      JSON.stringify({
        error: {
          message: `服务内部错误：${message}`,
          type: 'internal_error',
          code: 'internal_error',
        },
      }),
      { status: 500, headers: { 'content-type': 'application/json; charset=utf-8' } },
    )
    // ⚠️ 异常分支同样要加 CORS：否则 `/v1/*` 出错时浏览器只会报
    // 「CORS 错误」，把真正的 500 原因**完全遮住**（排查会走大弯路）。
    // `/admin/*` 的异常同样只认面板源白名单。
    if (isV1Request(request)) return withCors(failure)
    if (isAdminRequest(request)) return withCors(failure, panelOrigin(request))
    return failure
  }
}

/**
 * 从请求体里读 `model`（不消费 body）。
 *
 * ⚠️ 用 `request.clone()`：直接 `request.json()` 会把 body 读掉，
 * 后面 `handleChatCompletions` 再读就报 `Body is unusable`。
 * Clone 是标准做法（两路各持一份流）。
 *
 * 读不到 model 时返回空串（由调用方决定怎么处理 —— 不要在这里报错，
 * 因为「model 缺失」的真实报错应该由网关层给出更准确的文案）。
 */
async function peekModel(request: Request): Promise<string> {
  try {
    const body = (await request.clone().json()) as unknown
    if (body === null || typeof body !== 'object') return ''
    const m = (body as Record<string, unknown>).model
    return typeof m === 'string' ? m : ''
  } catch {
    return ''
  }
}

/** 子密钥守卫的结果。 */
interface V1Guard {
  /** 非 `undefined` 时应直接返回它（鉴权失败）。 */
  denied?: Response
  /** 命中的子密钥上下文（主密钥时为 `undefined`）。 */
  key?: SubkeyContext
}

/**
 * `/v1/*` 的鉴权与配额守卫。
 *
 * ## 为什么必须在这一层做（而不是在 `handleInner` 的鉴权段）
 *
 * 模型白名单需要请求体里的 `model` 字段，而请求体只能读一次 ——
 * 在鉴权段读了，后面的网关就拿到了一个已消费的 body。
 * 故把「需要模型才能判的鉴权」推到网关入口，用 `request.clone()` 预读。
 *
 * ## 记账时机（关键）
 *
 * **放行时立即占请求数名额**，不等响应结束 —— 否则流式响应会到最后一刻
 * 才计数，并发请求会全部穿过配额检查（配额形同虚设）。
 * token 则在流结束后由 `settleUsage` 补录（那时才知道）。
 */

/**
 * 逐账号实时查上游余额（`/admin/packages` 与 `GET /v1/credits` 共用）。
 *
 * ⚠️ **两处必须是同一段循环、同一数据源**：`/v1/credits` 的
 * `total_available` 就是这里各账号 `total` 的和；若各自写一份，
 * 迟早出现「面板一个数、接口另一个数」，而用户无法判断该信哪一个。
 *
 * ⚠️ 串行查询：同时出站连接上限是 6，且并行打上游更容易触发风控。
 * 无凭据的账号直接跳过（不占一行）；无余额能力的供应商记 `skipped`；
 * 余额接口抛错记 `error`（带原文，不静默吞掉）。
 */
async function fetchRealmBalances(env: Env, realm: string): Promise<CreditsAccountRow[]> {
  const pool = env.pool
  const accounts = await pool.listAccounts(realm, Date.now())
  const out: CreditsAccountRow[] = []
  for (const a of accounts) {
    const credential = (await pool.getCredential(a.uid)) as LoginCredential | undefined
    if (credential === undefined) continue
    try {
      // ⚠️ **按供应商调它自己的余额接口**，不能一律用 WorkBuddy 的
      // `fetchBalance` —— 那会让所有非 buddy 账号拿到 401
      //（实测：trae 等非 buddy 家的余额全报 auth_error，
      //  而它们的模型目录明明拉得到 485/38/17 个，证明凭据是好的）。
      const pid = a.provider ?? DEFAULT_PROVIDER
      const provider = findProvider(pid)
      if (provider === undefined || !provider.capabilities.balance || provider.balance === undefined) {
        out.push({
          uid: a.uid, provider: pid, nickname: a.nickname,
          skipped: true, reason: '该供应商不支持查余额',
        })
        continue
      }
      const boundProvider = pid === DEFAULT_PROVIDER ? bindBuddy(env) : provider
      // ⚠️ 先把方法取出来再调：TS 无法透过三元表达式收窄 `boundProvider.balance`
      // 的可选性（上面已判过 `provider.balance !== undefined`）。
      const balanceFn = boundProvider.balance
      if (balanceFn === undefined) continue
      // ⚠️ 经 `unknown` 中转：存储里放的是 ProviderCredential（各供应商形态不同），
      // 而 `getCredential` 的返回类型被标注成 LoginCredential（历史原因）。
      // 边界处断言一次，符合本项目「跨存储边界断言一次」的纪律。
      const b = await balanceFn(credential as unknown as ProviderCredential, AbortSignal.timeout(30_000))
      out.push({
        uid: a.uid,
        // ⚠️ 必须回传 provider：面板按供应商卡片汇总积分，
        // 不回传会让所有账号的积分都算到默认供应商头上（静默算错）。
        provider: a.provider ?? DEFAULT_PROVIDER,
        nickname: a.nickname,
        total: b.total,
        expiring: b.expiring,
        earliestExpiry: b.earliestExpiry,
        packages: b.packages,
      })
    } catch (error) {
      out.push({
        uid: a.uid,
        provider: a.provider ?? DEFAULT_PROVIDER,
        nickname: a.nickname,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return out
}

async function guardV1(
  request: Request,
  env: Env,
  cached: AuthResult | undefined,
  /**
   * 模型名覆盖（gw.132 Gemini 入口用）：模型不在请求体里、而在路径里时，
   * 白名单判定按路径里的原始模型名做（映射前的名字，与 `/v1/messages` 的
   * 同款取舍）。不传时照旧从请求体里读。
   */
  modelOverride?: string,
): Promise<V1Guard> {
  const model = modelOverride ?? (await peekModel(request))
  const auth = cached ?? (await authenticate(request, env, model))

  if (auth.kind === 'none') {
    return {
      denied: json({ error: { message: 'Missing or invalid API key', type: 'authentication_error' } }, 401),
    }
  }
  if (auth.kind === 'admin') return {}
  if (auth.kind === 'subkey-denied') {
    // ⚠️ 被拒也要记一笔（`rejected`）—— 用户排查「为何调用不了」时
    // 在面板上能看到「有 N 次被拒」，而不是只看到「没用过」。
    // 但**不**计入 requests（配额不该因为被拒而消耗）。
    try {
      await env.pool.recordApiKeyUse({
        id: auth.record.id,
        ip: clientIpOf(request),
        model,
        input: 0,
        output: 0,
        rejected: true,
      })
    } catch {
      // 记账失败不影响拒绝结果
    }
    return {
      denied: json({ error: { message: auth.reason, type: 'permission_error' } }, auth.status),
    }
  }

  // 命中可用子密钥：
  // ⚠️ 模型白名单已在 `authenticate` 里查过（它拿着同一份 `model`），
  // 这里是第二道防线：防止有人后续改动走到这条路径时绕过。
  if (model !== '' && !modelAllowed(model, auth.record.limits.models)) {
    return {
      denied: json({ error: { message: `模型 ${model} 不在允许列表内`, type: 'permission_error' } }, 403),
    }
  }

  // 占名额（不 await —— 不拖慢首字节；失败会打日志，不静默）
  void countUse(env, auth.record, request, model)
  // ⚠️ IP 在**这里**读（拿的是原始 request），随上下文传下去 ——
  // `/v1/responses` 会新造 Request，届时 CF-Connecting-IP 已经不在头里了。
  return { key: { record: auth.record, ip: clientIpOf(request) } }
}

/**
 * 精确匹配缓存：查缓存（gw.59/gw.62）。
 *
 * 只在「开关已开、请求体是合法 JSON、非流式」时查；命中返回带缓存键头的
 * 响应，未命中 / 不可缓存返回 `undefined`（调用方走正常路径）。
 * 键按 `{realm, body}` 算哈希：同一请求体在不同 realm 走不同账号池，
 * 响应可能不同，不能共用一条缓存。
 */
async function exactCacheHitResponse(
  request: Request,
  env: Env,
  realm: string,
): Promise<{ response: Response; key: string } | undefined> {
  let body: unknown
  try {
    body = await request.clone().json()
  } catch {
    return undefined
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return undefined
  if ((body as Record<string, unknown>).stream === true) return undefined
  const key = await exactCacheKey({ realm, body }).catch(() => undefined)
  if (key === undefined) return undefined
  const hit = getExactCache(env).get(key)
  if (hit === undefined) return undefined
  return {
    key,
    response: new Response(JSON.stringify(hit), {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        [EXACT_CACHE_KEY_HEADER]: key,
        [LITELLM_CACHE_KEY_HEADER]: key,
        [EXACT_CACHE_HIT_HEADER]: '1',
      },
    }),
  }
}

/**
 * 精确匹配缓存：存缓存（gw.59/gw.62）。
 *
 * 只存「成功 + JSON + 非流式」的响应；其余原样返回。存完在响应上补
 * 缓存键头（命中与未命中都带键，见 `exact-cache.ts` 的说明）。
 */
async function exactCacheStoreResponse(
  request: Request,
  env: Env,
  realm: string,
  response: Response,
): Promise<Response> {
  const contentType = response.headers.get('content-type') ?? ''
  if (!response.ok || !contentType.includes('application/json')) return response
  let body: unknown
  try {
    body = await request.clone().json()
  } catch {
    return response
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return response
  if ((body as Record<string, unknown>).stream === true) return response
  const key = await exactCacheKey({ realm, body }).catch(() => undefined)
  if (key === undefined) return response
  let value: unknown
  try {
    value = await response.clone().json()
  } catch {
    return response
  }
  getExactCache(env).set(key, value)
  const headers = new Headers(response.headers)
  headers.set(EXACT_CACHE_KEY_HEADER, key)
  headers.set(LITELLM_CACHE_KEY_HEADER, key)
  return new Response(response.body, { status: response.status, headers })
}

/**
 * 组装 QQ webhook 的运行时依赖（见 `src/gateway/qq.ts` 的 `QqRuntime`）。
 *
 * - 配置/状态：走 `cn` 分片的 AccountPool DO（配置在凭据表 `qq:config`
 *   里 AES-GCM 加密，与豆包凭据同款；状态在普通存储 `qqStatus` 里）。
 * - 聊天：**不走公开 URL**，直接调内部的 `handleChatCompletions`
 *   （合成一个内部 Request），于是选号轮转、冷却熔断、用量记账全部与
 *   `/v1/chat/completions` 同口径。主密钥调用，不受子密钥配额限制；
 *   消耗的额度记在池账号上（与面板用量一致）。
 * - ⚠️ `ctx` 必须传进 `handleChatCompletions`：流结束后的记账靠
 *   `waitUntil` 托住，否则响应一结束 Worker 就会取消它。
 */
function buildQqRuntime(env: Env, ctx: FcContext): QqRuntime {
  const pool = env.pool
  return {
    getConfig: async () => parseQqConfig(await pool.getCredential(QQ_CONFIG_CREDENTIAL_UID)),
    getStatus: async () => await pool.getQqStatus(),
    setStatus: async (status: QqStatus) => {
      await pool.setQqStatus(status)
    },
    getMemory: async (openid: string) => await pool.getQqChatMemory(openid),
    setMemory: async (openid: string, memory: QqChatMemory) => {
      await pool.setQqChatMemory(openid, memory)
    },
    getQqGroups: async () => await pool.getQqGroups(),
    addQqGroup: async (groupOpenid: string) => {
      await pool.addQqGroup(groupOpenid)
    },
    getQqGroupNames: async () => await pool.getQqGroupNames(),
    setQqGroupName: async (groupOpenid: string, name: string) => {
      await pool.setQqGroupName(groupOpenid, name)
    },
    getQqPendingControl: async (userOpenid: string) => await pool.getQqPendingControl(userOpenid),
    setQqPendingControl: async (userOpenid: string, pending: { content: string; groups: string[] } | undefined) => {
      await pool.setQqPendingControl(userOpenid, pending)
    },
    getQqProactiveState: async (groupOpenid: string) => await pool.getQqProactiveState(groupOpenid),
    setQqProactiveState: async (groupOpenid: string, state: QqProactiveState) => {
      await pool.setQqProactiveState(groupOpenid, state)
    },
    markEventSeen: async (msgId: string) => await pool.markQqEventSeen(msgId, Date.now()),
    chat: async (model, messages, maxTokens) => {
      const req = new Request('http://internal/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          messages,
          stream: false,
          ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
        }),
      })
      const { response } = await handleChatCompletions(req, env, 'cn', ctx)
      const data = (await response.json().catch(() => ({}))) as Record<string, unknown>
      if (!response.ok) {
        const error = data['error']
        const message =
          error !== null && typeof error === 'object' && typeof (error as Record<string, unknown>)['message'] === 'string'
            ? ((error as Record<string, unknown>)['message'] as string)
            : '上游未给原因'
        throw new Error(`聊天失败（HTTP ${response.status}）：${message}`)
      }
      const choices = data['choices']
      const first = Array.isArray(choices) ? choices[0] : undefined
      const message = first !== null && typeof first === 'object' ? (first as Record<string, unknown>)['message'] : undefined
      const text =
        message !== null && typeof message === 'object' ? (message as Record<string, unknown>)['content'] : undefined
      if (typeof text !== 'string' || text === '') throw new Error('模型返回了空内容')
      return text
    },
  }
}

/** ── 联网搜索（/v1/search）：抖音预测汇总用 ──
 *
 * 为什么是服务端代理：抖音没有免费公开搜索接口（GitHub 上的做法要么是
 * 付费 API，如 Scavio/TikHub，要么是自托管爬虫要登录 Cookie，如
 * DouyinCrawler/MediaCrawler——郝爷只有 iPhone，没法自托管）。
 * 浏览器直接搜会被 CORS 拦下，故网关代抓：搜狗（中文体育预测内容最全，
 * 标题里经常直接带比分，如“曼城4-0”）为主，Bing 为备。
 * 只返回标题/链接/来源，不存任何东西；调用要 Bearer 鉴权（主密钥或子密钥）。
 */
type SearchHit = { title: string; url: string; source: string; snippet: string }

function stripTags(s: string): string {
  return s
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function parseSogou(html: string): SearchHit[] {
  const out: SearchHit[] = []
  const re = /<h3 class="vr-title"><a[^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/gs
  for (const m of html.matchAll(re)) {
    const href = m[1]
    const raw = m[2]
    if (href === undefined || raw === undefined) continue
    const title = stripTags(raw)
    if (title === '' || out.some((h) => h.title === title)) continue
    let host = ''
    try { host = new URL(href).hostname.replace(/^www\./, '') } catch { host = '' }
    out.push({ title, url: href, source: host, snippet: '' })
    if (out.length >= 10) break
  }
  return out
}

function parseBing(html: string): SearchHit[] {
  const out: SearchHit[] = []
  const clean = html.replace(/&amp;/g, '&')
  const re = /<li class="b_algo"[^>]*>(.*?)<\/li>/gs
  for (const m of clean.matchAll(re)) {
    const block = m[1]
    if (block === undefined) continue
    const a = /<h2><a[^>]*href="([^"]+)"[^>]*>(.*?)<\/a><\/h2>/s.exec(block)
    if (a === null) continue
    const rawHref = a[1]
    const rawTitle = a[2]
    if (rawHref === undefined || rawTitle === undefined) continue
    let href = rawHref
    // Bing 跳转链接里 u= 参数是 base64 的真实地址
    const um = /[?&]u=([A-Za-z0-9+/=_-]+)/.exec(href)
    if (um !== null && um[1] !== undefined) {
      try {
        const pad = (4 - (um[1].length % 4)) % 4
        href = atob(um[1].replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(pad))
      } catch { /* 解不开就用原链接 */ }
    }
    const title = stripTags(rawTitle)
    if (title === '' || out.some((h) => h.title === title)) continue
    const p = /<p>(.*?)<\/p>/s.exec(block)
    let host = ''
    try { host = new URL(href).hostname.replace(/^www\./, '') } catch { host = '' }
    out.push({ title, url: href, source: host, snippet: p !== null && p[1] !== undefined ? stripTags(p[1]).slice(0, 120) : '' })
    if (out.length >= 10) break
  }
  return out
}

const SEARCH_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'

async function searchWeb(query: string): Promise<{ hits: SearchHit[]; engine: string }> {
  // 主：搜狗（中文预测内容全）
  try {
    const r = await fetch(`https://www.sogou.com/web?query=${encodeURIComponent(query)}`, {
      headers: { 'user-agent': SEARCH_UA, 'accept-language': 'zh-CN,zh;q=0.9' },
      signal: AbortSignal.timeout(15000),
    })
    if (r.ok) {
      const hits = parseSogou(await r.text())
      if (hits.length > 0) return { hits, engine: 'sogou' }
    }
  } catch { /* 掉到 Bing */ }
  // 备：Bing
  const r = await fetch(`https://www.bing.com/search?q=${encodeURIComponent(query)}`, {
    headers: { 'user-agent': SEARCH_UA, 'accept-language': 'zh-CN,zh;q=0.9' },
    signal: AbortSignal.timeout(15000),
  })
  if (!r.ok) throw new Error(`搜索源返回 HTTP ${r.status}`)
  return { hits: parseBing(await r.text()), engine: 'bing' }
}

/** 真正的业务路由（异常由上面的 {@link handle} 统一兜住）。 */
async function handleInner(request: Request, env: Env, ctx: FcContext): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname

  /**
   * `/v1/*` 本次请求的鉴权结果（`undefined` = 尚未判定）。
   *
   * ⚠️ 之所以用变量在函数作用域里传递，而不是每个分支各自调一次
   * `authenticate`：鉴权要读 DO（两三次往返），一个请求只能鉴一次；
   * 且 `/v1/chat/completions` 的 prompt 里就带着模型名，
   * 「先暂存结果、到分支里再用」能让模型白名单在同一处生效。
   */
  let v1Auth: AuthResult | undefined

  // ── 免鉴权：存活探针（不含任何敏感信息） ──
  if (path === '/healthz') {
    return json({ ok: true, service: 'free-llm-router' })
  }

  // ── 免鉴权：就绪探针（rp.67，与 `/healthz` 分层） ──
  //
  // `/healthz` 只报即时存活（进程在就能回 200）；`/readyz` 报同步后就绪：
  // 账号表可读才回 200，否则 503 + `Retry-After: 1`（负载均衡据此摘节点）。
  if (path === '/readyz') {
    const readiness = await checkReadiness(env)
    if (readiness.ready) {
      return json({ ok: true, ready: true, service: 'free-llm-router', accounts: readiness.accounts })
    }
    return new Response(
      JSON.stringify({
        ok: false,
        ready: false,
        service: 'free-llm-router',
        reason: readiness.reason ?? 'not ready',
      }),
      {
        status: 503,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'retry-after': '1',
        },
      },
    )
  }

  // ── 管理面板静态资源（**免鉴权**，但统统加安全响应头） ──
  // ⚠️ 为什么页面可以免鉴权：它不含任何敏感信息（不知道有哪些账号、也不知道 token）。
  // 真正的数据都在 /admin/* 与 /v1/* 后面，一律要 Bearer 密钥。
  // 页面把口令存 localStorage、每个请求带 Authorization 头 ——
  // 刻意不用 cookie（cookie 会自动附带，需要额外 CSRF 防护；Authorization 头不会）。
  const asset = panelAsset(path)
  if (asset !== undefined) {
    // ⚠️ 登录页有自己的 CSP：它含一个真实 `<form>`，而 `form-action 'none'`
    // 会把提交拦下并在控制台报错（见 `CSP_LOGIN` 的说明）。
    const isLoginPage = path === '/login' || path === '/login/'
    const headers = isLoginPage ? loginSecurityHeaders() : securityHeaders()
    return new Response(asset.body, {
      status: 200,
      headers: { ...headers, 'content-type': asset.contentType },
    })
  }

  // ── /favicon.ico：显式返回 204 ──
  //
  // ⚠️ 浏览器对**每个**页面都会自动请求 `/favicon.ico`（无需 `<link>`）。
  // 此前这个路径落进了下面的鉴权分支：未登录时返回 **401 JSON** ——
  // 浏览器控制台凭空多一条错误，而这里本来就没有图标可给。
  // 返回 204 No Content：合法、无内容、无副作用（不暴露任何信息）。
  if (path === '/favicon.ico') {
    return new Response(null, { status: 204, headers: securityHeaders() })
  }

  // 老的 /panel 前缀（无尾斜杠）重定向到带斜杠，避免相对路径解析错误
  if (path === '/panel') {
    return new Response(null, { status: 302, headers: { location: '/panel/' } })
  }

  // ── CodeArts 浏览器登录回调（**免鉴权**，见 handleCodeArtsCallback 的说明） ──
  //
  // ⚠️ 必须放在下面的鉴权检查**之前**：浏览器是被华为重定向过来的，
  // 带不了 `Authorization` 头。安全性由 `state`（32 字节 CSPRNG + 10 分钟 TTL
  // + 绑定 codearts 会话）保证，不靠密钥。
  if (path === CODEARTS_LOGIN_CALLBACK_PATH || path.startsWith(`${CODEARTS_LOGIN_CALLBACK_PATH}/`)) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET', ...securityHeaders() } })
    }
    return await handleCodeArtsCallback(env, url, path)
  }

  // ── TRAE 浏览器登录回调（**免鉴权**，见 handleTraeCallback 的说明） ──
  //
  // ⚠️ 与 codearts 同款，必须在鉴权检查**之前**：浏览器是被 TRAE 重定向过来的。
  // 安全性由 `state`（32 字节 CSPRNG + 10 分钟 TTL + 绑定 trae 会话）保证。
  if (path === TRAE_LOGIN_CALLBACK_PATH || path.startsWith(`${TRAE_LOGIN_CALLBACK_PATH}/`)) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET', ...securityHeaders() } })
    }
    return await handleTraeCallback(env, url, path)
  }

  // ── QQ 机器人 webhook（**免鉴权**，见 `src/gateway/qq.ts` 的说明） ──
  //
  // ⚠️ 必须放在下面的鉴权检查**之前**：QQ 推回调时带不了 `Authorization`
  // 头。安全性由 Ed25519 回调验签保证（AppSecret 派生的密钥），不靠主密钥。
  // ⚠️ 路由固定为 `POST /qq/webhook`：用户把这个地址填进 QQ 开放平台的
  // 回调地址栏；改路径会让已配好的机器人收不到消息。
  if (path === '/qq/webhook') {
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST', ...securityHeaders() } })
    }
    return await handleQqWebhook(request, buildQqRuntime(env, ctx), ctx)
  }

  // ── 鉴权 ──
  //
  // ## 两套凭据
  //
  // 1. **主密钥**（Worker secret `API_KEY`）—— 全量权限：面板、`/admin/*`、`/v1/*`；
  // 2. **子密钥**（自定义 API Key）—— **只能**调 `/v1/*`，且受配额/IP/模型限制。
  //
  // ⚠️ 子密钥走的是「先放行、后记账」：模型白名单要从**请求体**里读，
  // 而请求体只能读一次，故对话路径的鉴权推到 `guardV1()` 里做
  //（它用 `request.clone()` 预读 model，不消费原 body）。这里只处理：
  //   - `/admin/*` 与面板：**只认主密钥**（子密钥不得触管理面）；
  //   - `/v1/models`：无请求体，在这里就能判完；
  //   - 其余 `/v1/*`：交给各分支自己的 `guardV1()`。
  // ⚠️ Ark 视频任务端点（`/api/v3/contents/generations/tasks*`）与 `/v1/*`
  // 同款对待：子密钥鉴权 + 模型白名单 + CORS 预检都走 `guardV1`，
  // 而不是落到「只认主密钥」的 `/admin/*` 分支 ——
  // 否则用子密钥调 Ark 的客户端会恒报 401（而主密钥又不该发给客户端）。
  // ⚠️ Gemini 端点（`/v1beta/models/*`，gw.132）同样是公开协议入口，同款对待。
  const isV1 = path.startsWith('/v1/') || path.startsWith('/v1beta/')
    || path.startsWith('/api/v3/contents/generations/tasks')

  // ⚠️ CORS 预检：浏览器调用方会先发 `OPTIONS`。必须在**鉴权之前**处理 ——
  // 预检请求**不带** `Authorization`（那是浏览器的规定），
  // 它落到鉴权分支就只会拿到 401，于是真正的请求永远不会发出。
  if (isV1 && request.method === 'OPTIONS') {
    return withCors(new Response(null, { status: 204 }))
  }

  // ⚠️ 面板跨域：`/admin/*` 的预检只放行面板源白名单（`PANEL_ORIGINS`），
  // 同样必须在**鉴权之前**处理（预检不带 Authorization）。
  // `/admin/*` 的其余逻辑（只认主密钥）不受影响。
  if (path.startsWith('/admin/') && request.method === 'OPTIONS') {
    return withCors(new Response(null, { status: 204 }), panelOrigin(request))
  }

  if (isV1) {
    // `/v1/models` 没有请求体（拿不到模型名）⇒ 在这里就能判完。
    // `/v1/chat/completions` 与 `/v1/responses` 需要请求体里的 model，
    // 放到下面的分支里用 `guardV1` 判。
    if (path === '/v1/models') {
      const auth = await authenticate(request, env, '')
      if (auth.kind === 'none') {
        return json({ error: { message: 'Missing or invalid API key', type: 'authentication_error' } }, 401)
      }
      if (auth.kind === 'subkey-denied') {
        // ⚠️ 被拒也要记一笔（`rejected`）—— 否则面板上「用量全 0、却调不通」
        // 看不出发生了什么。与 `guardV1` 的处理保持一致。
        try {
          await env.pool.recordApiKeyUse({
            id: auth.record.id, ip: clientIpOf(request), model: '',
            input: 0, output: 0, rejected: true,
          })
        } catch { /* 记账失败不影响拒绝结果 */ }
        return json({ error: { message: auth.reason, type: 'permission_error' } }, auth.status)
      }
      v1Auth = auth
      // ⚠️ **子密钥必须在这里占名额**。
      //
      // 实测缺陷：一开始只在 `guardV1`（对话路径）里计数，于是
      // `/v1/models` 可以**无限次**调用而不消耗任何配额 —— 面板上
      // 「请求数」永远是 0，用户会以为配额统计坏了。
      //
      // 为什么不把「列模型」当免费操作：既然它走同一个网关、同一个鉴权、
      // 消耗同一份上游连接预算，把它排除在外只会让「用量」这个数字
      // 与实际发生的调用对不上 —— 而一个对不上的配额表比没有配额表更糟。
      if (auth.kind === 'subkey') void countUse(env, auth.record, request, '')
    }
    // 其余 `/v1/*` 不在鉴权（`v1Auth` 仍是 `undefined`）——见各分支。
  } else if (!(await authorized(request, env))) {
    return json({ error: { message: 'Missing or invalid API key', type: 'authentication_error' } }, 401)
  }

  // ── 指标导出（pj.52：`GET /metrics`，只认主密钥） ──
  //
  // Prometheus 文本格式（轻量手写渲染，见 `upstream/metrics.ts`）：
  // 上游拦截按层计数、挑战会话创建/复用/配对违规计数与求解耗时。
  // ⚠️ 不走免鉴权：指标里有上游域名与拦截率，仍是运营数据。
  if (path === '/metrics' && request.method === 'GET') {
    return new Response(renderPrometheusMetrics(), {
      status: 200,
      headers: {
        ...securityHeaders(),
        'content-type': 'text/plain; version=0.0.4; charset=utf-8',
        'cache-control': 'no-store',
      },
    })
  }

  // ── 登录：发起（返回授权 URL 给前端/用户） ──
  if (path === '/admin/login/start' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { realm?: string; provider?: string }
    // ⚠️ 按供应商选登录域：
    // - `buddy`（国内版）→ `copilot.tencent.com`
    // - `workbuddy`（国际版）→ `www.workbuddy.ai`
    // 两家的 `/v2/plugin/auth/state` 协议完全相同，只是域名不同
    // （实测国际版返回 `https://www.workbuddy.ai/login?platform=CLI&state=...`）。
    const loginProvider = body.provider ?? DEFAULT_PROVIDER
    // ⚠️ **realm 由供应商决定，不由客户端决定**。
    // 国际版账号必须落 `global` 分片，且会话也必须存在同一个分片里，
    // 否则轮询时找不到会话（轮询按 realm 分片逐个查）。
    // 面板历史上对所有供应商都传 `realm: 'cn'` —— 一律照收的话，
    // 国际版账号会被存进 `cn` 分片，表现为「登录成功但账号列表里没有它」。
    const realm = loginProvider === WORKBUDDY_INTL.id ? 'global' : (body.realm ?? 'cn')
    const bases = resolveUpstream(env)
    const chatBase = loginProvider === WORKBUDDY_INTL.id ? WORKBUDDY_INTL.chatBase : bases.chat
    try {
      const { state, authUrl } = await startLogin({ chatBase, realm })
      const pool = env.pool
      await pool.saveLoginSession(
        state,
        { realm, provider: loginProvider, createdAt: Date.now() },
        Date.now() + LOGIN_STATE_TTL_MS,
      )
      return json({ ok: true, state, authUrl, realm, provider: loginProvider, expiresInMs: LOGIN_STATE_TTL_MS })
    } catch (error) {
      return json(
        { error: { message: error instanceof Error ? error.message : String(error), type: 'login_start_failed' } },
        502,
      )
    }
  }

  // ── 登录：轮询（用户完成授权后返回凭据并落盘加密） ──
  if (path === '/admin/login/poll' && request.method === 'GET') {
    const state = url.searchParams.get('state')
    if (state === null || state === '') return json({ error: { message: 'state 必填' } }, 400)

    const now = Date.now()
    // 会话存在哪个 realm 的分片里：先试 cn，再试 global。
    // ⚠️ 这是刻意的简化：两个 realm 各查一次比维护一张全局索引表便宜，
    // 且账号数少（1–3 个）时开销可忽略。
    for (const realm of ['cn', 'global']) {
      const pool = env.pool
      const session = (await pool.getLoginSession(state, now)) as
        | { realm: string; provider?: string; createdAt: number }
        | undefined
      if (session === undefined) continue

      // ⚠️ 按**会话里记的供应商**选登录域与 realm：
      // 会话是发起时写下的，比客户端在轮询阶段的任何输入都可信。
      const providerId = session.provider ?? DEFAULT_PROVIDER
      const bases = resolveUpstream(env)
      const chatBase = providerId === WORKBUDDY_INTL.id ? WORKBUDDY_INTL.chatBase : bases.chat
      const sessionRealm = providerId === WORKBUDDY_INTL.id ? 'global' : session.realm

      let credential
      try {
        credential = await pollLogin({ chatBase, realm: sessionRealm, state })
      } catch (error) {
        return json(
          { error: { message: error instanceof Error ? error.message : String(error), type: 'login_poll_failed' } },
          502,
        )
      }

      // 还没完成授权：不是错误，继续轮询
      if (credential === undefined) return json({ done: false, message: '等待授权中' })

      // 安全边界：uid 会被用作 storage key，必须校验
      if (!isValidUid(credential.uid)) {
        return json(
          { error: { message: '上游返回的 uid 含非法字符，已拒绝入库', type: 'invalid_uid' } },
          502,
        )
      }

      // ⚠️ 落盘走与其它供应商**同一条路**（`persistProviderCredential`）。
      //
      // 之前这里直接存 `pollLogin` 的原始结果（`LoginCredential`），
      // 它**没有 `provider` 与 `extras`** —— 于是：
      // 1. `buddy.refresh()` 读 `credential.extras['realm']` 会抛 TypeError，
      //    表现为「登录进来的账号一到期就废」；
      // 2. 国际版凭据的 `extras.realm` 丢失，账号落不到 `global` 分片。
      // 转换一次即两个问题同时消掉，且与 `/admin/import` 的落盘形状一致。
      const providerCredential = toProviderCredential(providerId, { ...credential, realm: sessionRealm })
      const result = await persistProviderCredential(env, providerCredential, now)
      // 只有在**落盘成功之后**才清会话 —— 失败时保留，用户可继续轮询重试
      await pool.removeLoginSession(state)

      // ⚠️ 只回非敏感字段：**绝不回 token**
      return json({ ...result, encrypted: true })
    }

    return json({ error: { message: 'unknown or expired state（请重新发起登录）', type: 'unknown_state' } }, 404)
  }

  // ── 删除账号（连带凭据；不可逆，故要求显式确认字段） ──
  // ── 按账号启用/停用（面板的「停用 / 启用」按钮） ──
  //
  // ⚠️ 与 `/admin/accounts/remove` 的区别：这个**可逆**，故**不需要 confirm**。
  // 用户点错了再点一次就好，加确认反而烦。
  if (path === '/admin/accounts/toggle' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      uid?: string; realm?: string; disabled?: boolean
    }
    if (typeof body.uid !== 'string' || body.uid === '') {
      return json({ error: { message: 'uid 必填' } }, 400)
    }
    if (typeof body.disabled !== 'boolean') {
      return json({ error: { message: 'disabled 必须是布尔值' } }, 400)
    }
    const realm = body.realm ?? 'cn'
    const pool = env.pool
    const ok = await pool.setAccountDisabled(body.uid, body.disabled, Date.now())
    if (!ok) return json({ error: { message: '账号不存在' } }, 404)
    return json({ ok: true, uid: body.uid, disabled: body.disabled, realm })
  }

  // ── 清账号冷却与熔断（手动恢复；只认主密钥，与 /admin/* 同款鉴权） ──
  //
  // 用途：账号因连续失败进了熔断（`breakerUntil`），等它自己到期要几十分钟
  // 到几小时；确认上游已恢复后，管理员可手动清掉，立即恢复选号。
  // 只清冷却/熔断/失败计数，不动凭据、不动 disabled、不删任何记录。
  if (path === '/admin/accounts/revive' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { uid?: string; realm?: string }
    if (typeof body.uid !== 'string' || body.uid === '') {
      return json({ error: { message: 'uid 必填' } }, 400)
    }
    const realm = body.realm ?? 'cn'
    const pool = env.pool
    const ok = await pool.revive(body.uid, Date.now())
    if (!ok) return json({ error: { message: '账号不存在' } }, 404)
    return json({ ok: true, uid: body.uid, realm })
  }

  if (path === '/admin/accounts/remove' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { uid?: string; realm?: string; confirm?: boolean }
    if (typeof body.uid !== 'string' || body.uid === '') {
      return json({ error: { message: 'uid 必填' } }, 400)
    }
    // ⚠️ 删除不可逆，要求显式 confirm —— 防手滑把账号删了
    if (body.confirm !== true) {
      return json(
        { error: { message: '删除不可逆，需在请求体里带 "confirm": true', type: 'confirm_required' } },
        400,
      )
    }
    const realm = body.realm ?? 'cn'
    const pool = env.pool
    await pool.removeCredential(body.uid)
    await pool.removeAccount(body.uid)
    return json({ ok: true, removed: body.uid, realm })
  }

  // ── 按供应商发起设备码登录 ──
  //
  // ⚠️ 只有**导出完整登录流程**（start + poll 两个函数）的供应商能走这里。
  // 其余家即便声明了 `login: true` 也无法从本服务发起 —— 见各 provider 的
  // `capabilities.loginBlockedReason`（这是刻意如实声明的，不是遗漏）。
  if (path === '/admin/providers/login/start' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      provider?: string; realm?: string; phone?: string
      /**
       * 登录方式（仅 loomy 用）：`'wechat'` 走微信扫码，缺省走短信。
       *
       * ⚠️ 两种方式**都可行**（微信流程全是出站 HTTPS）——
       * 见 `providers/loomy.ts` 的 `capabilities.login` 注释（那里更正过
       * 一条「微信不可行」的错误判断）。
       */
      mode?: string
    }
    const providerId = body.provider ?? ''
    // ⚠️ 会话分片必须与**账号将要落入的分片**一致，否则轮询时找不到会话
    //（轮询按 realm 逐个分片查，见 `/admin/providers/login/poll`）。
    const loginRealm = body.realm ?? (providerId === WORKBUDDY_INTL.id ? 'global' : 'cn')
    const pool = env.pool

    if (providerId === 'zcode') {
      const { startZcodeLogin } = await import('./providers/zcode.js')
      const flow = await startZcodeLogin(AbortSignal.timeout(20_000))
      const state = crypto.randomUUID()
      await pool.saveLoginSession(state, { provider: 'zcode', kind: 'zcode', flow }, Date.now() + 15 * 60 * 1000)
      return json({ ok: true, provider: 'zcode', state, authUrl: flow.authorizeUrl })
    }
    // ── codearts（华为云码道）：浏览器回跳式 ticket 流程 ──
    //
    // ⚠️ 与其它家**不同**的地方（也是本分支存在的理由）：回调不是本机端口，
    // 而是**本服务自己的 URL**（`auth_callback_url` 是通用参数，
    // 参考实现 `login.ts:26` 填的是 `http://127.0.0.1:<port>/authentication`）。
    // ⚠️ **未实测**：华为是否接受非 localhost 的 callback。见 codearts.ts 文件头。
    //
    // `state` 用 32 字节 CSPRNG（不是 randomUUID）：它是这条免鉴权路径上
    // **唯一**的能力凭证 —— 谁拿到 state，谁就能把浏览器的回跳绑到该会话。
    // 它同时用于「回调 URL 的路径段」与「登录会话主键」，两者必须是**同一个值**。
    if (providerId === 'codearts') {
      const ticketId = crypto.randomUUID()
      const state = generateCodeArtsLoginState()
      // 回调地址取**本次请求的 origin** —— 自定义域与 workers.dev 都自动正确。
      const callbackUrl = buildCodeArtsCallbackUrl(url.origin, state)
      const { loginUrl } = buildCodeArtsLoginUrl(callbackUrl, ticketId)
      const expiresAt = Date.now() + CODEARTS_LOGIN_STATE_TTL_MS
      // ⚠️ `expiresAt` 也存进载荷：回调回写 secret 时要沿用它（否则每次回跳
      // 都会把窗口续满，`getLoginSession` 不回传 expires_at，见 store/db.ts:128）。
      await pool.saveLoginSession(
        state,
        {
          provider: 'codearts',
          kind: 'codearts',
          realm: loginRealm,
          ticketId,
          callbackUrl,
          createdAt: Date.now(),
          expiresAt,
        },
        expiresAt,
      )
      return json({
        ok: true,
        provider: 'codearts',
        state,
        authUrl: loginUrl,
        callbackUrl,
        realm: loginRealm,
        expiresInMs: CODEARTS_LOGIN_STATE_TTL_MS,
      })
    }
    // ── trae（字节 TRAE）：浏览器回跳 + ExchangeToken ──
    //
    // 与 codearts 同型（回调指向**本服务自己的 URL**），但有两处必须照抄的差异：
    //
    // 1. `machine_id` / `device_id` 必须**本次生成并持久化进凭据**
    //    （`trae.ts:17-19`）：它们是设备指纹与签到设备号，且 `device_id`
    //    **逐账号必须互异**（同一天两个账号共用会被「该设备已签到」拦截）。
    //    两者都是 **32 位 hex** —— 不是 16 位纯数字（那是 CodeBuddy 的格式）。
    // 2. `auth_callback_url` 必须是**我们自己的 URL**。参考实现写死
    //    `http://127.0.0.1:18080/authorize`（`trae-oauth.ts:4-11`），那是宿主的
    //    限制；该参数由我们构造并随登录 URL 一起发给 TRAE。
    //    ⚠️ **未验证**：TRAE 是否接受非 localhost 的回调地址 —— 见 trae.ts 文件头。
    //
    // `state` 用 32 字节 CSPRNG（不是 randomUUID）：它是这条免鉴权路径上
    // **唯一**的能力凭证 —— 谁拿到 state，谁就能把浏览器的回跳绑到该会话。
    // 它同时是「回调 URL 的路径段」与「登录会话主键」，必须是**同一个值**。
    if (providerId === 'trae') {
      const state = generateTraeLoginState()
      const machineId = generateMachineId()
      const deviceId = generateDeviceId()
      // 回调地址取**本次请求的 origin** —— 自定义域与 workers.dev 都自动正确。
      const callbackUrl = buildTraeCallbackUrl(url.origin, state)
      const authUrl = buildTraeLoginURL(machineId, deviceId, callbackUrl)
      const expiresAt = Date.now() + TRAE_LOGIN_STATE_TTL_MS
      // ⚠️ `expiresAt` 也存进载荷：回调回写凭证时要沿用它（否则每次回跳都会把
      // 窗口续满 —— `getLoginSession` 不回传 expires_at，见 store/db.ts:128）。
      await pool.saveLoginSession(
        state,
        {
          provider: 'trae',
          kind: 'trae',
          realm: loginRealm,
          machineId,
          deviceId,
          callbackUrl,
          createdAt: Date.now(),
          expiresAt,
        },
        expiresAt,
      )
      return json({
        ok: true,
        provider: 'trae',
        state,
        authUrl,
        callbackUrl,
        realm: loginRealm,
        expiresInMs: TRAE_LOGIN_STATE_TTL_MS,
      })
    }
    // ── raccoon（商汤小浣熊）：微信扫码，二维码由**本服务**渲染 ──
    //
    // ⚠️ 与其余家最关键的不同：**没有「服务端下发二维码」这一步**。
    // `qrcode_code` 是**客户端自造**的 32 位 hex（参考实现
    // `src/raccoon-oauth.ts:112-118`），二维码内容是我们自己拼的公开登录页
    //（`buildQrLoginUrl`），服务端只在轮询时认这个 code。
    //
    // 故这条流程**不需要用户点开任何外部链接**：面板直接内联 SVG，
    // 用户用微信扫即可 —— 比「打开浏览器 → 登录 → 回跳」的家更省事。
    //
    // 为什么值得做（用户诉求）：本地 DSH 客户端与本服务此前**共用同一份凭据文件**，
    // 而 raccoon 的 `refresh_token` 是**一次性轮换**的 —— 两边互相续期会把对方顶掉，
    // 账号「用一天就废」。本服务自己扫码后即拥有独立凭据，两边不再打架。
    //
    // ⚠️ 会话存 `cn` 分片：raccoon 的凭据不带 `extras.realm`，
    // 与 buddy 同属国内分片（见 `realmForProvider`）。
    if (providerId === 'raccoon') {
      const { beginRaccoonQrLogin } = await import('./providers/raccoon.js')
      const started = beginRaccoonQrLogin()
      const state = crypto.randomUUID()
      await pool.saveLoginSession(
        state,
        {
          provider: 'raccoon',
          kind: 'raccoon',
          realm: loginRealm,
          // ⚠️ 存 `qrcode_code`：轮询时必须原样回传，丢了就再也查不到这个会话
          qrCode: started.code,
          createdAt: Date.now(),
        },
        Date.now() + RACCOON_LOGIN_STATE_TTL_MS,
      )
      return json({
        ok: true,
        provider: 'raccoon',
        state,
        // 面板把 `qrSvg` 直接插进 DOM（无需前端 QR 库）；`qrUrl` 供「复制链接」兜底。
        qrSvg: started.qrSvg,
        qrUrl: started.qrUrl,
        realm: loginRealm,
        expiresInMs: RACCOON_LOGIN_STATE_TTL_MS,
      })
    }
    // ── loomy（讯飞办公助手）：**短信验证码**登录 ──
    //
    // ## ⚠️ 与其它家都不同：它**没有 loginUrl**，要用户输入
    //
    // 参考实现的注释写得很清楚（`src/loomy-oauth.ts:6-7`）：
    // > 那 7 个都是「返回 loginUrl → 前端 window.open → 轮询 login.poll」。
    // > 短信登录**没有 URL 可打开**，故走「发验证码 → 用户输入 → 提交」三步。
    //
    // ## ✅ 为什么它在 Workers 上**可行**
    //
    // 短信路径是**纯 HTTP 三步**，不需要任何本地回调监听。
    //
    // ⚠️ **更正**：此处曾写「loomy 的微信扫码需要本地服务器承载弹窗页 ⇒ 不可行」。
    // **那个判断是错的** —— 它把「展示二维码的 HTML 壳」与「登录协议本身」
    // 混为一谈。微信流程的每个网络调用都是出站 HTTPS
    //（`open.weixin.qq.com` / `long.open.weixin.qq.com` / `account.xfinfr.com`），
    // 而展示二维码本该由面板渲染 `buildLoomyWechatQrImageUrl(uuid)` 承担。
    // 详见 `providers/loomy.ts` 的 `capabilities.login` 注释。
    //
    // ## 流程
    //
    // 1. `POST {provider:'loomy', phone}` → 发短信，返回 `state`（存 msgid）
    // 2. `POST {provider:'loomy', phone, code, state}` → 校验，拿 session/userid
    //
    // ⚠️ `msgid` 必须持久化在登录会话里（Workers 无跨请求内存）——
    // 丢了它第二步会被服务端判「msgid 无效」，而那个报错与真实原因无关
    //（参考实现 `loomy-oauth.ts:141-144` 专门为此不返回空串）。
    // ── loomy：**微信扫码**（二维码由本服务渲染，与 raccoon 同形态） ──
    //
    // ⚠️ 面板默认给 loomy 走短信（见 `startModalLogin`），
    // 但只要显式传 `mode: 'wechat'` 就走这条 —— 两条路径**都可行**，
    // 因为微信流程全是出站 HTTPS（见 `providers/loomy.ts` 的更正说明）。
    //
    // 流程（`providers/loomy.ts`）：
    // ① 拉微信授权页 → 正则取 `uuid`；
    // ② 面板渲染 `qrImageUrl`（`open.weixin.qq.com/connect/qrcode/<uuid>`）；
    // ③ 轮询 `long.open.weixin.qq.com/connect/l/qrconnect` 拿一次性 `code`；
    // ④ 用 `code` 换 `rcode`（`bindLoomyThirdAccount`）→ 视 `bind` 走 skip 或绑手机号。
    //
    // ⚠️ 会话里存 `uuid` 与 `lastErrcode`：轮询**必须原样回传**，
    // 而 Workers 没有跨请求内存（面板每几秒发一个独立请求）。
    if (providerId === 'loomy' && body.mode === 'wechat') {
      const { fetchLoomyWechatUuid, buildLoomyWechatQrImageUrl } = await import('./providers/loomy.js')
      try {
        const uuid = await fetchLoomyWechatUuid(
          crypto.randomUUID().replace(/-/g, ''),
          AbortSignal.timeout(30_000),
        )
        const state = crypto.randomUUID()
        await pool.saveLoginSession(
          state,
          {
            provider: 'loomy',
            kind: 'loomy-wechat',
            realm: loginRealm,
            uuid,
            // ⚠️ 长轮询要求带上一次的 errcode（`last` 参数），
            // 故它必须**持久化**，不能放模块变量。
            lastErrcode: '',
            createdAt: Date.now(),
          },
          Date.now() + LOOMY_LOGIN_STATE_TTL_MS,
        )
        return json({
          ok: true,
          provider: 'loomy',
          state,
          // 面板用 `<img src>` 直接显示（微信官方图片端点，无需前端 QR 库）
          qrImageUrl: buildLoomyWechatQrImageUrl(uuid),
          realm: loginRealm,
          expiresInMs: LOOMY_LOGIN_STATE_TTL_MS,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return jsonError(502, `微信二维码获取失败：${message}`, 'wechat_qr_failed')
      }
    }

    if (providerId === 'loomy') {
      const { sendLoomySmsCode } = await import('./providers/loomy.js')
      // 🔴 **必须复用上面已经解析过的 `body`，不能再次 `request.json()`**。
      //
      // ## 实测缺陷（用户报「明明是 11 位号码却发不了验证码」）
      //
      // 原先这里写了 `await request.json()` **第二次**。而 HTTP 请求体是
      // **一次性流** —— 第二次读会抛 `TypeError: body used already`
      //（或 `Unexpected end of JSON input`），被 `.catch(() => ({}))` 吞掉后
      // `phone` 恒为 `''` ⇒ **任何号码都被判「请填写 11 位手机号」**。
      //
      // ⚠️ 症状极具误导性：错误文案说的是「号码格式不对」，而真实原因是
      // **我们没读到号码**。用户会反复检查自己输入的号码。
      // ⚠️ 这类「静默吞掉解析异常」的写法正是本项目明令禁止的
      //（AGENTS.md §7.2「失败必须显式」）—— `.catch(() => ({}))` 让一个
      // 必然失败的操作看起来像「用户传了空值」。
      const phone = typeof body.phone === 'string' ? body.phone.trim() : ''
      // ⚠️ 只做**最基本的**格式检查（11 位数字，1 开头）—— 详细的号码规则
      // 交给上游判（它才知道哪些号段可用）。这里拦的是明显的空值/乱填。
      if (!/^1\d{10}$/.test(phone)) {
        return jsonError(400, '请填写 11 位手机号（以 1 开头）', 'invalid_phone')
      }
      try {
        const msgid = await sendLoomySmsCode(phone, AbortSignal.timeout(30_000))
        const state = crypto.randomUUID()
        const now = Date.now()
        // ⚠️ 验证码 5 分钟有效（上游 `LOOMY_SMS_CODE_TTL_SECONDS = 300`）。
        //
        // ## 🔴 `expiresAt` 是**绝对时刻**，不是「有效期时长」
        //
        // `saveLoginSession(state, payload, expiresAt)` 的第三个参数
        // **必须是 `Date.now() + TTL` 形态的绝对毫秒时间戳**
        //（见 `AccountPool.ts:767-769` → `writeLoginSession` 直接拿它比 `now`）。
        //
        // ⚠️ 我原先写的是裸的 `5 * 60 * 1000`（= 300000）—— 那是一个
        // **1970-01-01T00:05:00Z** 的时刻 ⇒ 会话**存进去就已经过期** ⇒
        // 第二步必然报「登录会话不存在或已过期，请重新发起登录」，
        // 而第一步明明刚返回成功、验证码也真的发出去了。
        // **教训**：这个参数名是 `expiresAt`（时刻）而非 `ttl`（时长），
        // 凡是「传时长还是时刻」的接口都极易写错，且症状是**静默失效**。
        // 其他调用点全部是 `Date.now() + …`，可对照。
        const expiresAt = now + 5 * 60 * 1000
        await pool.saveLoginSession(
          state,
          { provider: 'loomy', kind: 'loomy-sms', realm: loginRealm, phone, msgid, createdAt: now, expiresAt },
          expiresAt,
        )
        return json({ ok: true, provider: 'loomy', state, phone, needsCode: true })
      } catch (error) {
        return json(
          { error: { message: error instanceof Error ? error.message : String(error), type: 'login_start_failed' } },
          502,
        )
      }
    }
    // ── workbuddy（国际版）：与 buddy 同一套设备码协议，只是换域名 ──
    //
    // ⚠️ 这条分支此前**缺失**，故 `/admin/login/start?provider=workbuddy` 会
    // 落到下面的 501（登录不支持）—— 国际版账号只能靠粘贴凭据导入。
    //
    // 协议逐项对照（国际版与国内版**完全同形**，只有域名不同）：
    // - `POST {base}/v2/plugin/auth/state?platform=CLI` → `state` + `authUrl`
    //   （参考实现 `deepseek-harness-codearts/src/buddy-oauth.ts:134-166`；
    //    入口函数 `src/upstream/auth.ts:96-119` 的 `startLogin`，此处复用）；
    // - 轮询 `GET /v2/plugin/auth/token`、取账号 `GET /v2/plugin/login/account`
    //   （`src/upstream/auth.ts:129-200` 的 `pollLogin`）。
    //
    // ⚠️ realm 必须是 `global`：它决定账号落哪个 `AccountPool` 分片，
    // 也是 `refreshCredential` 选续期域的依据
    //（`global` → `www.workbuddy.ai`，见 `src/upstream/auth.ts:266`）。
    // 且国际版必须**显式传 realm**，不能靠 domain 兜底 —— 见 `toProviderCredential`。
    if (providerId === WORKBUDDY_INTL.id) {
      try {
        const { state, authUrl } = await startLogin({ chatBase: WORKBUDDY_INTL.chatBase, realm: 'global' })
        await pool.saveLoginSession(
          state,
          { realm: 'global', provider: WORKBUDDY_INTL.id, kind: 'buddy', createdAt: Date.now() },
          Date.now() + LOGIN_STATE_TTL_MS,
        )
        return json({
          ok: true,
          provider: WORKBUDDY_INTL.id,
          state,
          authUrl,
          realm: 'global',
          expiresInMs: LOGIN_STATE_TTL_MS,
        })
      } catch (error) {
        return json(
          {
            error: {
              message: error instanceof Error ? error.message : String(error),
              type: 'login_start_failed',
            },
          },
          502,
        )
      }
    }
    return jsonError(
      501,
      `供应商「${providerId}」不支持从本服务发起登录（${providerId === DEFAULT_PROVIDER ? '请用 /admin/login/start' : '请粘贴凭据导入'}）`,
      'login_unsupported',
    )
  }

  // ── loomy 短信登录第 2 步：提交验证码 ──
  //
  // ⚠️ 为什么单独一个端点而不是复用 `/login/poll`：
  // 短信登录**不是轮询** —— 它是「用户输入后主动提交」。
  // 塞进 poll（那是个按 state 查询的 GET）会让两种语义混在一处：
  // poll 是**幂等只读**，而这个**会消费验证码**（提交即用掉）。
  // ⚠️ 更不能做成 GET：验证码会进 URL，落进日志与 Referer。
  if (path === '/admin/providers/login/loomy/sms' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      state?: string; phone?: string; code?: string; realm?: string
    }
    const state = typeof body.state === 'string' ? body.state : ''
    const code = typeof body.code === 'string' ? body.code.trim() : ''
    if (state === '') return jsonError(400, 'state 必填（重新发起登录）', 'missing_state')
    if (!/^\d{4,8}$/.test(code)) return jsonError(400, '请填写收到的验证码', 'invalid_code')

    const realm = body.realm === 'global' ? 'global' : 'cn'
    const pool = env.pool
    // ⚠️ **复用既有的 `findLoginSession`，不要自己再写一遍查找循环。**
    //
    // ## 🔴 实测缺陷（用户报「讯飞登录显示登录会话不存在或已过期」）
    //
    // 我原先自己写了个循环，并把 `getLoginSession()` 的返回值当成
    // 「带 `payload` 包装」的对象去取 `hit.payload` —— **那一层不存在**：
    // `getLoginSession()` 返回的就是**会话载荷本身**（`AccountPool.ts:776-779`）。
    // ⇒ `hit.payload` 恒为 `undefined` ⇒ 第二步**必然**报
    // 「登录会话不存在或已过期」，而第一步明明刚发过验证码。
    //
    // ⚠️ 而 `findLoginSession`（`index.ts:376-392`）**已经**把
    // `{realm, payload: session, pool}` 包好了 —— 它才是那个包装层。
    // **教训：同一个查找逻辑已有共享实现时，不要自己再写一遍** ——
    // 我写的那版把「包装层的形状」搞错了，而这类错误只表现为「查不到」。
    const saved = await findLoginSession(env, state)
    if (saved === undefined) {
      return jsonError(404, '登录会话不存在或已过期，请重新发起登录', 'session_not_found')
    }
    if (saved.payload['kind'] !== 'loomy-sms') {
      return jsonError(400, '该会话不是短信登录，请重新发起', 'wrong_flow')
    }
    const msgid = typeof saved.payload['msgid'] === 'string' ? saved.payload['msgid'] : ''
    const phone = typeof saved.payload['phone'] === 'string' ? saved.payload['phone'] : ''
    if (msgid === '' || phone === '') {
      await saved.pool.removeLoginSession(state)
      return jsonError(400, '登录会话缺少 msgid/phone，请重新发起登录', 'session_incomplete')
    }

    const { loginLoomyBySmsCode } = await import('./providers/loomy.js')
    try {
      const result = await loginLoomyBySmsCode(phone, code, msgid, AbortSignal.timeout(30_000))
      // ⚠️ 验证码是**一次性**的：无论成败都清掉会话，
      // 免得用户拿同一个码重复提交（上游会回「已使用」，那个报错会让人困惑）。
      await saved.pool.removeLoginSession(state)
      return json(await persistProviderCredential(env, result.credential, Date.now()))
    } catch (error) {
      // ⚠️ 失败**也清会话**（同上：码已消费）。用户需要重新发码。
      await saved.pool.removeLoginSession(state)
      const message = error instanceof Error ? error.message : String(error)
      // ⚠️ 文案要说清「下一步做什么」：用户卡在这里最需要知道的是「重新获取验证码」。
      return json(
        { error: { message: `验证码校验失败：${message}。请重新获取验证码后再试。`, type: 'sms_failed' } },
        400,
      )
    }
  }

  // ── loomy 微信扫码：补绑手机号（`bind === 0` 时才走到这里） ──
  //
  // 两个动作共用本端点（`action` 区分）：
  //   · `send`  ⇒ 向该手机号下发验证码（`bindLoomySendMsg`）
  //   · `check` ⇒ 校验验证码并完成绑定 + 登录（`bindLoomyCheckCode`）
  //
  // ⚠️ 为什么不复用短信端点：那条走的是 `/login/phone/*`（手机号**直接登录**），
  // 而这里是 `/login/thirdAccount/bind/*`（**给微信账号补绑手机号**）——
  // 端点与语义都不同。混用会让「微信登录」变成「手机号登录」，
  // 用户拿到的账号与他扫的那个微信无关。
  if (path === '/admin/providers/login/loomy/bind' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      state?: string; action?: string; phone?: string; code?: string; realm?: string
    }
    const state = typeof body.state === 'string' ? body.state : ''
    const action = body.action === 'check' ? 'check' : 'send'
    if (state === '') return jsonError(400, 'state 必填（重新发起登录）', 'missing_state')

    const saved = await findLoginSession(env, state)
    if (saved === undefined) {
      return jsonError(404, '登录会话不存在或已过期，请重新发起登录', 'session_not_found')
    }
    if (saved.payload['kind'] !== 'loomy-wechat') {
      return jsonError(400, '该会话不是微信登录，请重新发起', 'wrong_flow')
    }
    const rcode = typeof saved.payload['rcode'] === 'string' ? saved.payload['rcode'] : ''
    if (rcode === '') {
      // ⚠️ 还没扫码成功就来绑手机号 ⇒ 如实说明，别让用户以为是自己填错了
      return jsonError(400, '尚未完成微信扫码，请先扫码', 'wechat_not_confirmed')
    }

    const { bindLoomySendMsg, bindLoomyCheckCode } = await import('./providers/loomy.js')
    if (action === 'send') {
      const phone = typeof body.phone === 'string' ? body.phone.trim() : ''
      if (!/^1\d{10}$/.test(phone)) {
        return jsonError(400, '请填写 11 位手机号（以 1 开头）', 'invalid_phone')
      }
      try {
        const msgid = await bindLoomySendMsg(rcode, phone, AbortSignal.timeout(30_000))
        // ⚠️ `msgid` 与 `phone` 必须写回会话：校验那一步两个都要用，
        // 而 Workers 无跨请求内存。
        await saved.pool.saveLoginSession(
          state,
          { ...saved.payload, msgid, phone },
          Date.now() + LOOMY_LOGIN_STATE_TTL_MS,
        )
        return json({ ok: true, sent: true })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return jsonError(502, `验证码发送失败：${message}`, 'bind_send_failed')
      }
    }

    // action === 'check'
    const code = typeof body.code === 'string' ? body.code.trim() : ''
    if (!/^\d{4,8}$/.test(code)) return jsonError(400, '请填写收到的验证码', 'invalid_code')
    const msgid = typeof saved.payload['msgid'] === 'string' ? saved.payload['msgid'] : ''
    if (msgid === '') {
      await saved.pool.removeLoginSession(state)
      return jsonError(400, '登录会话缺少 msgid，请重新发送验证码', 'session_incomplete')
    }
    try {
      const result = await bindLoomyCheckCode(rcode, code, msgid, AbortSignal.timeout(30_000))
      // ⚠️ 验证码一次性：无论成败都清会话（与短信端点同口径）
      await saved.pool.removeLoginSession(state)
      return json(await persistProviderCredential(env, result.credential, Date.now()))
    } catch (error) {
      await saved.pool.removeLoginSession(state)
      const message = error instanceof Error ? error.message : String(error)
      return json(
        { error: { message: `验证码校验失败：${message}。请重新获取验证码后再试。`, type: 'bind_failed' } },
        400,
      )
    }
  }

  // ── Today 短信登录：发码 ──
  //
  // Today 用 better-auth phone-number 插件（2026-11-27 实测）：
  //   发码 POST https://auth.todayai.cn/api/auth/phone-number/send-otp
  //   验码 POST https://auth.todayai.cn/api/auth/phone-number/verify
  // 形态与 loomy 短信登录同款（发码 → 存会话 → 验码 → 落凭据），
  // 故两个端点照 loomy 的写（state 会话 + 验证码一次性 + 失败也清会话）。
  if (path === '/admin/providers/login/today/sms' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { phone?: string; realm?: string }
    const rawPhone = typeof body.phone === 'string' ? body.phone.trim() : ''
    const realm = body.realm === 'global' ? 'global' : 'cn'
    const pool = env.pool
    const { normalizeTodayPhone, sendTodaySmsCode } = await import('./providers/today.js')
    const phone = normalizeTodayPhone(rawPhone)
    if (!/^\+861\d{10}$/.test(phone)) {
      return jsonError(400, '请填写 11 位手机号（以 1 开头）', 'invalid_phone')
    }
    try {
      await sendTodaySmsCode(phone, AbortSignal.timeout(30_000))
      const state = crypto.randomUUID()
      const now = Date.now()
      // ⚠️ 验证码 5 分钟有效（better-auth phone-number 默认 expiresIn=300s），
      // 会话过期时刻必须用绝对时间戳（同 loomy 的教训：传时长会立刻过期）。
      const expiresAt = now + 5 * 60 * 1000
      await pool.saveLoginSession(
        state,
        { provider: 'today', kind: 'today-sms', realm, phone, createdAt: now, expiresAt },
        expiresAt,
      )
      return json({ ok: true, provider: 'today', state, phone, sent: true, needsCode: true })
    } catch (error) {
      return json(
        { error: { message: error instanceof Error ? error.message : String(error), type: 'login_start_failed' } },
        502,
      )
    }
  }

  // ── Today 短信登录：重发 / 验码绑定 ──
  //
  // 两个动作共用本端点（`action` 区分，与 loomy/bind 同款）：
  //   · `send`  ⇒ 向该手机号重发验证码（会话里的手机号兜底）
  //   · `check` ⇒ 校验验证码，拿到会话令牌后落凭据
  if (path === '/admin/providers/login/today/bind' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      state?: string; action?: string; phone?: string; code?: string; realm?: string
    }
    const state = typeof body.state === 'string' ? body.state : ''
    const action = body.action === 'check' ? 'check' : 'send'
    if (state === '') return jsonError(400, 'state 必填（重新发起登录）', 'missing_state')

    const saved = await findLoginSession(env, state)
    if (saved === undefined) {
      return jsonError(404, '登录会话不存在或已过期，请重新发起登录', 'session_not_found')
    }
    if (saved.payload['kind'] !== 'today-sms') {
      return jsonError(400, '该会话不是 Today 短信登录，请重新发起', 'wrong_flow')
    }
    const { normalizeTodayPhone, sendTodaySmsCode, loginTodayBySmsCode } = await import('./providers/today.js')

    if (action === 'send') {
      const rawPhone = typeof body.phone === 'string' ? body.phone.trim() : ''
      const sessionPhone = typeof saved.payload['phone'] === 'string' ? saved.payload['phone'] : ''
      const phone = normalizeTodayPhone(rawPhone === '' ? sessionPhone : rawPhone)
      if (!/^\+861\d{10}$/.test(phone)) {
        return jsonError(400, '请填写 11 位手机号（以 1 开头）', 'invalid_phone')
      }
      try {
        await sendTodaySmsCode(phone, AbortSignal.timeout(30_000))
        // ⚠️ 重发后会话也续 5 分钟（新码 5 分钟有效，旧会话不能比码先死）。
        const expiresAt = Date.now() + 5 * 60 * 1000
        await saved.pool.saveLoginSession(
          state,
          { ...saved.payload, phone, expiresAt },
          expiresAt,
        )
        return json({ ok: true, sent: true })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return jsonError(502, `验证码发送失败：${message}`, 'bind_send_failed')
      }
    }

    // action === 'check'
    const code = typeof body.code === 'string' ? body.code.trim() : ''
    if (!/^\d{4,8}$/.test(code)) return jsonError(400, '请填写收到的验证码', 'invalid_code')
    const phone = typeof saved.payload['phone'] === 'string' ? saved.payload['phone'] : ''
    if (phone === '') {
      await saved.pool.removeLoginSession(state)
      return jsonError(400, '登录会话缺少手机号，请重新发起登录', 'session_incomplete')
    }
    try {
      const result = await loginTodayBySmsCode(phone, code, AbortSignal.timeout(30_000))
      // ⚠️ 验证码一次性：无论成败都清会话（与 loomy 同口径）。
      await saved.pool.removeLoginSession(state)
      return json(await persistProviderCredential(env, result.credential, Date.now()))
    } catch (error) {
      await saved.pool.removeLoginSession(state)
      const message = error instanceof Error ? error.message : String(error)
      return json(
        { error: { message: `验证码校验失败：${message}。请重新获取验证码后再试。`, type: 'sms_failed' } },
        400,
      )
    }
  }

  // ── 墨池工作台数据（/admin/mochi/*，单用户，不传用户 id）──
  //
  // 存储在 kv 表（见 AccountPool 的 mochi 方法与 gateway/mochi.ts）：
  // settings / writing 各一行；稿件每篇一行 mochi:manuscript:<id>；
  // 会话每条一行 mochi:chat:session:<id>（完整 session 整条存，
  // 列表时从行里取摘要）。写操作 kvPut 直接覆盖，不用 casKv。
  // 校验失败回 400 {error:{message,type:'invalid_request',code:'invalid_request'}}，
  // 不 500、不暴露堆栈。本段只新增路由，不改现有接口。
  if (path === '/admin/mochi/settings' && request.method === 'GET') {
    const settings = await env.pool.getMochiSettings()
    return json({ ok: true, settings })
  }
  if (path === '/admin/mochi/settings' && request.method === 'POST') {
    const parsed = await parseMochiJsonBody(request)
    if (parsed.error !== undefined) return parsed.error
    const settings = parsed.body['settings']
    if (!isPlainObject(settings)) return jsonError(400, 'settings 必填（JSON 对象）', 'invalid_request')
    await env.pool.setMochiSettings(settings)
    return json({ ok: true })
  }
  if (path === '/admin/mochi/writing' && request.method === 'GET') {
    const writing = await env.pool.getMochiWriting()
    return json({ ok: true, writing })
  }
  if (path === '/admin/mochi/writing' && request.method === 'POST') {
    const parsed = await parseMochiJsonBody(request)
    if (parsed.error !== undefined) return parsed.error
    const writing = parsed.body['writing']
    if (!isPlainObject(writing)) return jsonError(400, 'writing 必填（JSON 对象）', 'invalid_request')
    await env.pool.setMochiWriting(writing)
    return json({ ok: true })
  }
  if (path === '/admin/mochi/manuscripts' && request.method === 'GET') {
    const manuscripts = await env.pool.listMochiManuscripts()
    return json({ ok: true, manuscripts })
  }
  if (path === '/admin/mochi/manuscripts' && request.method === 'POST') {
    const parsed = await parseMochiJsonBody(request)
    if (parsed.error !== undefined) return parsed.error
    const manuscript = parsed.body['manuscript']
    if (!isPlainObject(manuscript)) return jsonError(400, 'manuscript 必填（JSON 对象）', 'invalid_request')
    if (mochiId(manuscript['id']) === undefined) return jsonError(400, 'manuscript.id 必填（非空字符串）', 'invalid_request')
    const mode = manuscript['mode']
    if (mode !== undefined && mode !== 'short' && mode !== 'long') {
      return jsonError(400, 'manuscript.mode 只能是 short 或 long', 'invalid_request')
    }
    await env.pool.putMochiManuscript(manuscript)
    return json({ ok: true })
  }
  if (path === '/admin/mochi/manuscripts/delete' && request.method === 'POST') {
    const parsed = await parseMochiJsonBody(request)
    if (parsed.error !== undefined) return parsed.error
    const id = mochiId(parsed.body['id'])
    if (id === undefined) return jsonError(400, 'id 必填（非空字符串）', 'invalid_request')
    await env.pool.deleteMochiManuscript(id)
    return json({ ok: true })
  }
  if (path === '/admin/mochi/chat/sessions' && request.method === 'GET') {
    const sessions = await env.pool.listMochiChatSessions()
    return json({ ok: true, sessions })
  }
  if (path === '/admin/mochi/chat/session' && request.method === 'GET') {
    const id = url.searchParams.get('id') ?? ''
    if (mochiId(id) === undefined) return jsonError(400, 'id 必填（非空字符串）', 'invalid_request')
    const session = await env.pool.getMochiChatSession(id)
    return json({ ok: true, session })
  }
  if (path === '/admin/mochi/chat/session' && request.method === 'POST') {
    const parsed = await parseMochiJsonBody(request)
    if (parsed.error !== undefined) return parsed.error
    const session = parsed.body['session']
    if (!isPlainObject(session)) return jsonError(400, 'session 必填（JSON 对象）', 'invalid_request')
    if (mochiId(session['id']) === undefined) return jsonError(400, 'session.id 必填（非空字符串）', 'invalid_request')
    const messages = session['messages']
    if (messages !== undefined && !Array.isArray(messages)) {
      return jsonError(400, 'session.messages 必须是数组', 'invalid_request')
    }
    await env.pool.putMochiChatSession(session)
    return json({ ok: true })
  }
  if (path === '/admin/mochi/chat/session/delete' && request.method === 'POST') {
    const parsed = await parseMochiJsonBody(request)
    if (parsed.error !== undefined) return parsed.error
    const id = mochiId(parsed.body['id'])
    if (id === undefined) return jsonError(400, 'id 必填（非空字符串）', 'invalid_request')
    await env.pool.deleteMochiChatSession(id)
    return json({ ok: true })
  }

  // ── 轮询供应商登录结果 ──
  if (path === '/admin/providers/login/poll' && request.method === 'GET') {
    const state = url.searchParams.get('state') ?? ''
    // ⚠️ 会话按 realm 分片存放（国际版的在 `global`，其余家在 `cn`）。
    // 查找规则见 findLoginSession（**浏览器的回调路径用的是同一个函数**）。
    const saved = await findLoginSession(env, state)
    if (saved === undefined) return json({ done: false, message: '会话不存在或已过期' })

    const now = Date.now()
    try {
      if (saved.payload['kind'] === 'buddy') {
        // ── 设备码登录（buddy 国内版 / workbuddy 国际版），与 `/admin/login/poll` 同口径 ──
        const realm = typeof saved.payload['realm'] === 'string' ? saved.payload['realm'] : saved.realm
        const providerId = typeof saved.payload['provider'] === 'string' ? saved.payload['provider'] : DEFAULT_PROVIDER
        const chatBase = providerId === WORKBUDDY_INTL.id ? WORKBUDDY_INTL.chatBase : resolveUpstream(env).chat
        const cred = await pollLogin({ chatBase, realm, state })
        // 还没完成授权：不是错误，继续轮询
        if (cred === undefined) return json({ done: false, message: '等待授权中…' })
        // 安全边界：uid 会被用作 storage key，必须校验
        if (!isValidUid(cred.uid)) {
          return json(
            { error: { message: '上游返回的 uid 含非法字符，已拒绝入库', type: 'invalid_uid' } },
            502,
          )
        }
        const credential = toProviderCredential(providerId, cred)
        const result = await persistProviderCredential(env, credential, now)
        // 只有**落盘成功**后才清会话：失败时保留，让用户能继续轮询重试
        const bound = env.pool
        await bound.removeLoginSession(state)
        return json(result)
      }
      if (saved.payload['kind'] === 'zcode') {
        const { pollZcodeLogin } = await import('./providers/zcode.js')
        const credential = await pollZcodeLogin(saved.payload['flow'] as never, AbortSignal.timeout(20_000))
        if (credential === undefined) return json({ done: false, message: '等待授权中…' })
        return json(await persistProviderCredential(env, credential, now))
      }
      // ── loomy：微信扫码（二维码由本服务渲染；扫完可能还要绑手机号） ──
      //
      // ⚠️ 与 raccoon 的**关键差异**：微信授权成功后还要看讯飞侧是否已绑手机号
      //（`bindLoomyThirdAccount` 返回的 `bind`）：
      //   · `bind === 1` ⇒ 直接 `bindLoomySkip` 换 session，**一次轮询就完成**；
      //   · `bind === 0` ⇒ 需要用户补手机号：先把 `rcode` 存回会话，
      //     返回 `need_phone`，由面板收集手机号后再调 `/login/loomy/bind`。
      //
      // ⚠️ `rcode` 必须**持久化**（Workers 无跨请求内存），
      // 且微信 `code` 只用一次 ⇒ 拿到 `rcode` 后立刻替换掉会话里的 `uuid`，
      // 避免重复用同一个 code 去换（第二次必然失败）。
      if (saved.payload['kind'] === 'loomy-wechat') {
        const { pollLoomyWechatOnce, bindLoomyThirdAccount, bindLoomySkip } =
          await import('./providers/loomy.js')
        // 已经拿到 rcode 却还在轮询 ⇒ 说明在等用户补手机号，不该再扫一次
        const existingRcode = saved.payload['rcode']
        if (typeof existingRcode === 'string' && existingRcode !== '') {
          return json({ done: false, status: 'need_phone', message: '请补填手机号完成绑定' })
        }
        const uuid = saved.payload['uuid']
        if (typeof uuid !== 'string' || uuid === '') {
          return json({ done: false, status: 'failed', message: '登录会话缺少 uuid，请重新发起' })
        }
        const lastErrcode = typeof saved.payload['lastErrcode'] === 'string'
          ? saved.payload['lastErrcode'] : ''
        const polled = await pollLoomyWechatOnce(uuid, lastErrcode, AbortSignal.timeout(20_000))

        // ⚠️ 把本次 errcode 写回会话：长轮询的 `last` 参数依赖它，
        // 丢了会让服务端每次都当「新会话」返回 waiting。
        const bound = env.pool
        const base = { ...saved.payload, lastErrcode: polled.errcode }
        await bound.saveLoginSession(
          state, base, Date.now() + LOOMY_LOGIN_STATE_TTL_MS,
        ).catch(() => {})

        if (polled.status === 'cancelled') {
          return json({ done: false, status: 'canceled', message: '用户已取消授权，请重新发起' })
        }
        if (polled.status === 'expired') {
          return json({ done: false, status: 'expired', message: '二维码已失效，请重新发起' })
        }
        if (polled.status === 'error') {
          // ⚠️ 网络抖动不当作失败：如实回 waiting，让面板继续轮询
          return json({ done: false, status: 'waiting', message: '等待扫码…' })
        }
        if (polled.status !== 'confirmed' || polled.code === '') {
          return json({ done: false, status: polled.status, message: '等待扫码…' })
        }

        // 已确认 ⇒ 用一次性 code 换 rcode
        const auth = await bindLoomyThirdAccount(polled.code, AbortSignal.timeout(20_000))
        if (auth.bind === 1) {
          // 讯飞侧已绑手机号 ⇒ 直接换 session，登录完成
          const result = await bindLoomySkip(auth.rcode, AbortSignal.timeout(20_000))
          const done = await persistProviderCredential(env, result.credential, now)
          await bound.removeLoginSession(state)
          return json(done)
        }
        // 需要补手机号：把 rcode 写回会话，等面板提交手机号
        await bound.saveLoginSession(
          state,
          { ...base, rcode: auth.rcode, ...(auth.nickname === undefined ? {} : { nickname: auth.nickname }) },
          Date.now() + LOOMY_LOGIN_STATE_TTL_MS,
        )
        return json({
          done: false,
          status: 'need_phone',
          message: '该微信号还没绑手机号，请填写手机号完成绑定',
          ...(auth.nickname === undefined ? {} : { nickname: auth.nickname }),
        })
      }
      // ── raccoon：微信扫码（二维码由本服务渲染，用户扫完即完成） ──
      if (saved.payload['kind'] === 'raccoon') {
        const { pollRaccoonQrLogin } = await import('./providers/raccoon.js')
        const qrCode = saved.payload['qrCode']
        if (typeof qrCode !== 'string' || qrCode === '') {
          return json({ done: false, status: 'failed', message: '登录会话缺少 qrcode_code，请重新发起' })
        }
        const polled = await pollRaccoonQrLogin(qrCode, AbortSignal.timeout(20_000))
        // `success` 才带凭据；其余状态如实回传，面板据此显示「等待扫码 / 已扫码待确认 / 已取消」
        if (polled.status === 'success' && polled.credential !== undefined) {
          return json(await persistProviderCredential(env, polled.credential, now))
        }
        if (polled.status === 'canceled') {
          return json({ done: false, status: 'canceled', message: '用户已取消授权，请重新发起' })
        }
        return json({ done: false, status: polled.status, message: '等待扫码…' })
      }
      // ── codearts：浏览器回跳 + ticket 换取凭据 ──
      // `{done:false, status}` 是**约定形状**：面板据此区分「等浏览器」
      //（awaiting_browser）/「已收到回调正在换」（pending）/「终态失败」（failed），
      // 而不是把三种状态都糊成一句「等待中」。
      if (saved.payload['kind'] === 'codearts') {
        return await pollCodeArtsLogin(env, saved, state, now)
      }
      // ── trae：浏览器回跳 + ExchangeToken（**只有这里调交换**） ──
      // 状态形状与 codearts 一致（awaiting_browser / pending / failed / done）。
      if (saved.payload['kind'] === 'trae') {
        return await pollTraeLogin(env, saved, state, now)
      }
    } catch (error) {
      return json({ done: false, message: error instanceof Error ? error.message : String(error) })
    }
    return json({ done: false, message: '未知的会话类型' })
  }

  // ── 全部供应商一键签到 ──
  //
  // ⚠️ 逐账号**串行**（不是 Promise.all）：同时出站连接上限是 6，
  // 且并行打上游更容易触发风控。
  //
  // 只对**声明了 checkin: true** 的供应商执行 —— 其余家显式跳过并说明原因，
  // 不静默忽略（用户需要知道「为什么这家没签」）。
  if (path === '/admin/checkin/all' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { realm?: string; provider?: string }
    const realm = body.realm ?? 'cn'
    const only = body.provider ?? ''
    const pool = env.pool
    const accounts = await pool.listAccounts(realm, Date.now())
    const results: Array<Record<string, unknown>> = []

    for (const account of accounts) {
      const providerId = account.provider ?? DEFAULT_PROVIDER
      if (only !== '' && providerId !== only) continue
      if (account.disabled) {
        results.push({ uid: account.uid, provider: providerId, ok: false, detail: '账号已禁用' })
        continue
      }
      const provider = findProvider(providerId)
      if (provider === undefined) {
        results.push({ uid: account.uid, provider: providerId, ok: false, detail: '未知供应商' })
        continue
      }
      if (!provider.capabilities.checkin || provider.checkin === undefined) {
        // ⚠️ 显式说明原因，不静默跳过
        results.push({
          uid: account.uid,
          provider: providerId,
          ok: false,
          skipped: true,
          detail: provider.capabilities.checkinBlockedReason ?? '该供应商不支持签到',
        })
        continue
      }
      const credential = (await pool.getCredential(account.uid)) as ProviderCredential | undefined
      if (credential === undefined) {
        results.push({ uid: account.uid, provider: providerId, ok: false, detail: '账号缺少凭据' })
        continue
      }
      const bound = providerId === DEFAULT_PROVIDER ? bindBuddy(env) : provider
      try {
        const r = await bound.checkin!(credential, AbortSignal.timeout(30_000))
        results.push({
          uid: account.uid, provider: providerId, nickname: account.nickname,
          ok: true, alreadyDone: r.alreadyDone, gained: r.gained, detail: r.detail,
        })
        // ⚠️ 记录**签到日**（面板「签到 YYYY-MM-DD」标签的数据源）。
        //
        // 原实现只调 `noteSuccess`，而它**不写** `lastCheckinDay` —— 于是那句
        // 「记录签到日」的注释从来没有兑现，面板标签永远为空（实测
        // `/admin/accounts` 上两个 buddy 账号的 `lastCheckinDay` 都是 `""`）。
        // Go 侧对应的 `Pool.NoteCheckinDone`（`internal/panel/panel.go:494,499`）
        // 与清熔断是两个独立动作，故这里也分两次调用。
        if (r.alreadyDone || r.gained >= 0) {
          const at = Date.now()
          await pool.noteCheckinDone(account.uid, at).catch(() => {})
          await pool.noteSuccess(account.uid, at).catch(() => {})
        }
      } catch (error) {
        results.push({
          uid: account.uid, provider: providerId, nickname: account.nickname,
          ok: false, detail: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return json({
      realm,
      total: results.length,
      ok: results.filter((r) => r.ok === true).length,
      skipped: results.filter((r) => r.skipped === true).length,
      failed: results.filter((r) => r.ok !== true && r.skipped !== true).length,
      results,
    })
  }

  // ── buddy 每日任务（签到 + 全部成长任务 + 领奖） ──
  //
  // ⚠️ 刻意**不暴露 plan 选项**：用户要的是「一键做完」，不是「先想清楚要跑哪个计划」。
  //
  // ⚠️ **不含真实对话任务**（2026-11-18 更正后）：真实对话功能已整个删除，
  // 每日任务只跑零消耗的签到、成长任务和领奖，那几个靠真实对话才给积分的
  // 任务（expert_5 / skill_1 等）不再做、也不再领它们的积分。
  // 代价是没有了那几个任务的积分；好处是不再消耗配额发真实对话。
  if (path === '/admin/tasks/daily-all' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { realm?: string }
    const realm = body.realm ?? 'cn'
    const pool = env.pool
    const accounts = await pool.listAccounts(realm, Date.now())
    const started: Array<Record<string, unknown>> = []

    for (const account of accounts) {
      if ((account.provider ?? DEFAULT_PROVIDER) !== DEFAULT_PROVIDER) continue
      if (account.disabled) continue
      const credential = (await pool.getCredential(account.uid)) as LoginCredential | undefined
      if (credential === undefined) continue
      try {
        const result = await startRun(env, {
          uid: account.uid,
          nickname: account.nickname,
          realm: account.realm,
          accessToken: credential.accessToken,
          plan: 'growth',
        })
        started.push({ uid: account.uid, nickname: account.nickname, queued: result.queued })
      } catch (error) {
        started.push({
          uid: account.uid, nickname: account.nickname,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return json({ realm, started })
  }

  // ── 模型开关（面板用：打开/关闭某供应商下的模型） ──
  //
  // ⚠️ 与「模型级冷却」是**两个独立概念**，不共用一个字段：
  // - 冷却 = 上游限流，自动恢复；
  // - 停用 = 用户手动选择，只能手动恢复。
  // 混用会导致「手动停用的模型自动复活」这类难查的行为。
  if (path === '/admin/providers/models/toggle' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      realm?: string; provider?: string; model?: string; enabled?: boolean
    }
    const providerId = body.provider ?? ''
    const model = body.model ?? ''
    // ⚠️ 用「该供应商账号实际所在的分片」，否则国际版的开关会写错分片
    const realm = await realmForProvider(env, providerId, body.realm)
    if (providerId === '' || model === '') {
      return jsonError(400, 'provider 与 model 必填', 'invalid_request')
    }
    await writeDisabledModels(env, providerId, realm, (current) => {
      if (body.enabled === false) current.add(model)
      else current.delete(model)
    })
    return json({ ok: true, provider: providerId, model, enabled: body.enabled !== false })
  }

  // ── 批量设置（一键关闭 / 一键开启全部） ──
  //
  // ⚠️ 必须服务端批量，不能让前端循环调 N 次 toggle ——
  // 那会产生 N 次 DO 往返，且中途失败会留下「关了一半」的不一致状态。
  if (path === '/admin/providers/models/bulk' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      realm?: string; provider?: string; models?: unknown; enabled?: boolean
    }
    const providerId = body.provider ?? ''
    if (providerId === '') return jsonError(400, 'provider 必填', 'invalid_request')
    // ⚠️ 同上：国际版在 global 分片
    const realm = await realmForProvider(env, providerId, body.realm)
    if (!Array.isArray(body.models)) return jsonError(400, 'models 必须是数组', 'invalid_request')

    const ids = body.models.filter((m): m is string => typeof m === 'string' && m !== '')
    const size = await writeDisabledModels(env, providerId, realm, (current) => {
      if (body.enabled === false) for (const id of ids) current.add(id)
      else for (const id of ids) current.delete(id)
    })
    return json({ ok: true, provider: providerId, changed: ids.length, disabledCount: size })
  }

  // ── 清除模型级冷却（「解冻」） ──
  // ⚠️ 必须有的运维入口：模型级退避 6h 起步，而有些失败其实是**我方**问题
  // （如模型名带前缀被上游判为「没有这个模型」），修好代码后不该再等 6 小时。
  if (path === '/admin/cooldowns/clear' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { realm?: string; uid?: string; model?: string }
    const realm = body.realm ?? 'cn'
    const pool = env.pool
    const cleared = await pool.clearModelCooldowns(realm, body.uid, body.model)
    // 同时清账号级熔断/冷却（排查「明明健康却选不到号」时用）
    const resetCount = await pool.clearCooldowns(realm, body.uid)
    return json({ ok: true, realm, cleared, resetCount })
  }

  // ── 供应商目录（面板用：显示每家的能力与登录阻塞原因） ──
  if (path === '/admin/providers' && request.method === 'GET') {
    // ⚠️ 带上**面板设置**（顺序 + 已关闭的家）—— 面板据此渲染
    //   「供应商」卡片与排序。「关闭」是**服务端**状态（会真的影响
    //   `/v1/models` 与路由），不是浏览器 localStorage。
    //
    // ⚠️ 设置存在 `cn` 分片的 DO 里当全局值用（见 `getProviderSettings` 的说明）。
    // 读失败**不能让整个端点失败** —— 设置只是展示偏好，缺了就用默认顺序。
    let settings: { order: string[]; disabled: string[] } = { order: [], disabled: [] }
    try {
      const cnPool = env.pool
      settings = await cnPool.getProviderSettings()
    } catch {
      // 用默认值（空顺序 = 注册表原顺序；无关闭）
    }
    return json({
      default: DEFAULT_PROVIDER,
      providers: providerCatalog(),
      order: settings.order,
      disabled: settings.disabled,
    })
  }

  // ── 供应商健康检查（逐账号调一次 `listModels`，20 秒超时） ──
  //
  // 只认主密钥（本端点在 `/admin/*` 鉴权段之后）。
  // 单账号失败只记进它自己的 `detail`，不让整个接口挂掉；
  // 没有账号的供应商不列出（见 `gateway/health.ts` 的口径说明）。
  if (path === '/admin/providers/health' && request.method === 'GET') {
    const health = await checkProvidersHealth(env)
    return json(health)
  }

  // ── 渠道监控（gw.111-113，只认主密钥） ──
  //
  // - `GET /admin/monitor`：当前模式 + 去重后的错误（只扫最近 90 分钟）+
  //   回填锁状态；
  // - `POST /admin/monitor/mode`：切模式。切到 `v2` 被动模式必须带
  //   `{mode: 'v2', explicit: true}`（gw.111「V2 要显式开启」），
  //   没带显式标记返回 400，模式不动；
  // - `POST /admin/monitor/backfill`：跑一轮回填（gw.112 硬门：每轮最多
  //   一个块、单领导者锁、单轮预算约 55 秒、块大小按深度分级）。
  //   回填源是探活攒下的错误历史（内存，最多 500 条），`depth` 不传默认
  //   `recent`。拿不到锁返回 409（别人在回填，下一轮再来）。
  if (path === '/admin/monitor' && request.method === 'GET') {
    const errors = dedupChannelErrors(listChannelErrors(), Date.now())
    return json({
      mode: getChannelMonitorMode(),
      errors,
      backfillLocked: isBackfillLocked(),
    })
  }

  if (path === '/admin/monitor/mode' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
    const mode = body.mode === 'v1' || body.mode === 'v2' ? body.mode : ''
    if (mode === '') return jsonError(400, 'mode 只能是 v1 或 v2', 'invalid_request_error')
    const ok = setChannelMonitorMode(mode, { explicit: body.explicit === true })
    if (!ok) {
      return jsonError(400, '切到 v2 被动模式必须显式确认（传 {mode: \'v2\', explicit: true}）', 'invalid_request_error')
    }
    return json({ ok: true, mode: getChannelMonitorMode() })
  }

  if (path === '/admin/monitor/backfill' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
    const depth: BackfillDepth = body.depth === 'deep' ? 'deep' : 'recent'
    const cursor = typeof body.cursor === 'number' && Number.isFinite(body.cursor) && body.cursor >= 0
      ? Math.floor(body.cursor)
      : 0
    const owner = `backfill-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    if (!tryAcquireBackfillLock(owner)) {
      return json({ error: { message: '已有回填在跑（单领导者锁），请下一轮再来', type: 'conflict' } }, 409)
    }
    try {
      const items = dedupChannelErrors(listChannelErrors(), Date.now())
      const startedAt = Date.now()
      const round = runBackfillRound(items, cursor, depth, startedAt)
      return json({ ok: true, depth, ...round, total: items.length, ms: Date.now() - startedAt })
    } finally {
      releaseBackfillLock(owner)
    }
  }

  // ── 主动探活（gw.33/gw.34，只认主密钥） ──
  //
  // - `POST /admin/health/probe`：立刻跑一轮探活（逐账号 `listModels`，
  //   只读探针，不续期），结果记进探活状态并返回；
  // - `GET /admin/health/probes`：各账号的探活状态（连续失败次数、
  //   冷却截止、最近一次失败类型）。
  // 后台循环由定时器驱动（`runScheduledJobs` 里 `PROBE_ENABLED=1` 时跑），
  // 未配置时只走手动触发。
  if (path === '/admin/health/probe' && request.method === 'POST') {
    const result = await runProbeRound(env)
    return json({ ok: true, ...result })
  }

  if (path === '/admin/health/probes' && request.method === 'GET') {
    return json({ probe: probeSummary() })
  }

  // ── 精确匹配缓存（gw.59/gw.62，只认主密钥） ──
  //
  // - `GET /admin/cache`：缓存条数与配置（未开启时 `enabled: false`）；
  // - `POST /admin/cache/clear`：清空缓存；
  // - `POST /admin/cache/delete`：按缓存键删一条（`{key}`，键从响应头的
  //   `x-gateway-cache-key` 里拿，gw.62「拿这个键能主动删缓存」）。
  if (path === '/admin/cache' && request.method === 'GET') {
    return json({ enabled: isExactCacheEnabled(env), ...getExactCache(env).stats() })
  }

  if (path === '/admin/cache/clear' && request.method === 'POST') {
    getExactCache(env).clear()
    return json({ ok: true })
  }

  if (path === '/admin/cache/delete' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { key?: unknown }
    const key = typeof body.key === 'string' ? body.key : ''
    if (key === '') return jsonError(400, 'key 必填', 'invalid_request_error')
    const deleted = getExactCache(env).delete(key)
    return json({ ok: true, deleted })
  }

  // ── 改供应商面板设置（顺序 / 启用开关） ──
  //
  // ⚠️ 语义（用户明确）：
  // · **关闭 = 彻底关掉** ⇒ 该家的模型从 `/v1/models` 消失、也拒绝路由到它；
  // · **排序只影响面板展示**，**不**改默认供应商
  //  （裸模型名仍回落到 `DEFAULT_PROVIDER` —— 悄悄改掉既有请求的路由不可接受）。
  if (path === '/admin/providers/settings' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { order?: unknown; disabled?: unknown }
    const known = new Set(providerIds())
    const toIds = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && known.has(x)) : []
    // ⚠️ 未知 id 一律丢弃：否则一个笔误就会在存储里留下永远匹配不上的条目。
    const order = toIds(body.order)
    const disabled = toIds(body.disabled)
    const cnPool = env.pool
    await cnPool.setProviderSettings({ order, disabled })
    return json({ ok: true, order, disabled })
  }

  // ═══════════════════ 自定义 API Key（子密钥） ═══════════════════
  //
  // ## 为什么子密钥必须只有主密钥能管
  //
  // 这几个端点全部在下面的「先过 admin 鉴权」段落之后，故天然只认主密钥 ——
  // 子密钥连**列列表**都不行。否则一把泄漏的子密钥可以自己给自己扩容。
  //
  // ## 明文只在两个地方出现
  //
  // ① 创建响应；② 重置响应。之后**永不回显**（库里只有哈希）。
  // 这是刻意的：若列表能回显明文，那么任何一次面板 XSS / 屏幕截图
  // 就等于密钥泄漏 —— 而用户本来只需保存一次。

  if (path === '/admin/apikeys' && request.method === 'GET') {
    const pool = env.pool
    const records = await pool.listApiKeys()
    const usages = await pool.listApiKeyUsages()
    const now = Date.now()
    const keys = records.map((r) => {
      let u = usages[r.id] ?? emptyApiKeyUsage()
      // ⚠️ 面板展示要反映**当前窗口**：窗口已过期就展示归零后的值，
      // 否则用户会看到「上一窗口用满了」而实际新窗口是空的（误判成超额）。
      if (isWindowExpired(u, r.limits, now)) u = resetUsageWindow(u, now)
      return toApiKeyView(r, u)
    })
    // 最近创建的在前（新加的更容易找到）
    keys.sort((a, b) => b.createdAt - a.createdAt)
    return json({ keys, now })
  }

  if (path === '/admin/apikeys' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
    const name = typeof body.name === 'string' && body.name.trim() !== '' ? body.name.trim().slice(0, 60) : '未命名'
    const pool = env.pool
    // 创建时就可以带上限制（面板的「新建」表单支持一次填完）。
    // ⚠️ 组名先校验再建密钥：不合规直接 400，不能先建密钥再报错（会留一把孤儿密钥）。
    const limits = normalizeApiKeyLimits(body.limits)
    if (!isValidGroupName(limits.group)) {
      return jsonError(400, '分组名只能是 1 到 32 个字母、数字、下划线、中划线，不能含逗号或空格', 'invalid_request_error')
    }
    if (!isValidKeyAccounts(limits.accounts)) {
      return jsonError(400, `直连账号最多 ${MAX_KEY_ACCOUNTS} 个`, 'invalid_request_error')
    }
    // ⚠️ 生成→哈希→存库；明文只在本次响应里返回。
    const plaintext = generateApiKey()
    const record = await pool.addApiKey({
      name,
      hash: await hashApiKey(plaintext),
      prefix: keyPrefix(plaintext),
    })
    // gw.36/gw.37/gw.39：创建时可带归属人、归属角色与轮换间隔。
    // 归属角色只认 `admin`（其余一律按 `user`）；轮换间隔按天，
    // 首个轮换时刻 = 创建时刻 + 间隔（与 `nextRotationAt` 同口径）。
    const owner = typeof body.owner === 'string' ? body.owner.trim().slice(0, 60) : ''
    const rotateIntervalDays =
      typeof body.rotateIntervalDays === 'number' && Number.isFinite(body.rotateIntervalDays) && body.rotateIntervalDays > 0
        ? Math.floor(body.rotateIntervalDays)
        : 0
    const saved = await pool.updateApiKey(record.id, {
      limits,
      ...(owner !== '' ? { owner } : {}),
      ...(body.ownerRole === 'admin' ? { ownerRole: 'admin' as const } : {}),
      ...(rotateIntervalDays > 0
        ? {
            rotateIntervalDays,
            rotateAt: Date.now() + rotateIntervalDays * 24 * 60 * 60 * 1000,
          }
        : {}),
    })
    if (saved === undefined) return jsonError(500, '创建后回读失败', 'internal_error')
    return json({
      // ⚠️ **只在这里出现一次**（面板必须提示用户立即复制）
      key: plaintext,
      record: toApiKeyView(saved, emptyApiKeyUsage()),
    })
  }

  if (path === '/admin/apikeys/update' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
    const id = typeof body.id === 'string' ? body.id : ''
    if (id === '') return jsonError(400, 'id 必填', 'invalid_request_error')
    const pool = env.pool
    const patch: {
      name?: string
      enabled?: boolean
      limits?: ReturnType<typeof normalizeApiKeyLimits>
      owner?: string
      ownerRole?: 'admin' | 'user'
      rotateAt?: number
      rotateIntervalDays?: number
    } = {}
    if (typeof body.name === 'string' && body.name.trim() !== '') patch.name = body.name.trim().slice(0, 60)
    if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
    if (body.limits !== undefined) patch.limits = normalizeApiKeyLimits(body.limits)
    // gw.36/gw.37/gw.39：归属人、归属角色、定时轮换也可在改密钥时调。
    // `owner: ''` = 清除归属；`rotateAt: 0` = 取消定时轮换。
    if (typeof body.owner === 'string') patch.owner = body.owner.trim().slice(0, 60)
    if (body.ownerRole === 'admin' || body.ownerRole === 'user') patch.ownerRole = body.ownerRole
    if (typeof body.rotateAt === 'number' && Number.isFinite(body.rotateAt) && body.rotateAt >= 0) {
      patch.rotateAt = Math.floor(body.rotateAt)
    }
    if (typeof body.rotateIntervalDays === 'number' && Number.isFinite(body.rotateIntervalDays) && body.rotateIntervalDays >= 0) {
      patch.rotateIntervalDays = Math.floor(body.rotateIntervalDays)
    }
    if (patch.limits !== undefined && !isValidGroupName(patch.limits.group)) {
      return jsonError(400, '分组名只能是 1 到 32 个字母、数字、下划线，不能含逗号或空格', 'invalid_request_error')
    }
    if (patch.limits !== undefined && !isValidKeyAccounts(patch.limits.accounts)) {
      return jsonError(400, `直连账号最多 ${MAX_KEY_ACCOUNTS} 个`, 'invalid_request_error')
    }
    const updated = await pool.updateApiKey(id, patch)
    if (updated === undefined) return jsonError(404, `找不到 id 为「${id}」的 API Key`, 'not_found')
    const usage = await pool.getApiKeyUsage(id)
    return json({ ok: true, record: toApiKeyView(updated, usage) })
  }

  // ⚠️ 重命名端点路径带 `reset` + POST：语义上「生成新的密钥材料」
  // 是**不可逆**的操作（旧 Key 立刻失效），不能是 GET。
  if (path === '/admin/apikeys/reset' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { id?: unknown }
    const id = typeof body.id === 'string' ? body.id : ''
    if (id === '') return jsonError(400, 'id 必填', 'invalid_request_error')
    const pool = env.pool
    const plaintext = generateApiKey()
    const updated = await pool.updateApiKey(id, {
      hash: await hashApiKey(plaintext),
      prefix: keyPrefix(plaintext),
    })
    if (updated === undefined) return jsonError(404, `找不到 id 为「${id}」的 API Key`, 'not_found')
    // ⚠️ 重置后同时**清空用量**：新密钥不该继承旧密钥的配额消耗
    //（否则用户「重置一下」发现还是超限，会以为重置没生效）。
    await pool.resetApiKeyUsage(id)
    const usage = await pool.getApiKeyUsage(id)
    return json({ key: plaintext, record: toApiKeyView(updated, usage) })
  }

  if (path === '/admin/apikeys/remove' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { id?: unknown }
    const id = typeof body.id === 'string' ? body.id : ''
    if (id === '') return jsonError(400, 'id 必填', 'invalid_request_error')
    const pool = env.pool
    const removed = await pool.removeApiKey(id)
    // ⚠️ 删除不存在的条目返回 404（而不是静默 ok）——
    // 静默成功会让用户以为删掉了，刷新后它又回来了。
    if (!removed) return jsonError(404, `找不到 id 为「${id}」的 API Key`, 'not_found')
    return json({ ok: true })
  }

  if (path === '/admin/apikeys/reset-usage' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { id?: unknown }
    const id = typeof body.id === 'string' ? body.id : ''
    if (id === '') return jsonError(400, 'id 必填', 'invalid_request_error')
    const pool = env.pool
    const okReset = await pool.resetApiKeyUsage(id)
    if (!okReset) return jsonError(404, `找不到 id 为「${id}」的 API Key`, 'not_found')
    return json({ ok: true })
  }

  // ── 密钥轮换（gw.39，只认主密钥） ──
  //
  // 与 `/admin/apikeys/reset` 的区别：
  // - `reset` 是「密钥疑似泄露了，立刻换一把」—— 只换材料；
  // - `rotate` 是「按计划轮换」—— 换材料的同时记 `lastRotatedAt`，
  //   并按 `rotateIntervalDays` 排出下一次 `rotateAt`；
  //   不轮换的密钥（没配间隔）轮换后 `rotateAt` 回 0。
  // 两者都是**显式请求**才让旧密钥失效（硬规则：轮换不得让现有密钥
  // 失效，除非明确请求轮换 —— 调这个端点就是明确请求）。
  // ⚠️ 明文只在本次响应里出现一次（与创建 / 重置同款纪律）。
  if (path === '/admin/apikeys/rotate' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { id?: unknown }
    const id = typeof body.id === 'string' ? body.id : ''
    if (id === '') return jsonError(400, 'id 必填', 'invalid_request_error')
    const pool = env.pool
    const current = (await pool.listApiKeys()).find((r) => r.id === id)
    if (current === undefined) return jsonError(404, `找不到 id 为「${id}」的 API Key`, 'not_found')
    const now = Date.now()
    const plaintext = generateApiKey()
    const updated = await pool.updateApiKey(id, {
      hash: await hashApiKey(plaintext),
      prefix: keyPrefix(plaintext),
      lastRotatedAt: now,
      rotateAt: nextRotationAt({ ...current, lastRotatedAt: now }),
    })
    if (updated === undefined) return jsonError(404, `找不到 id 为「${id}」的 API Key`, 'not_found')
    // 同 `reset`：轮换后清空用量，新密钥不继承旧密钥的配额消耗。
    await pool.resetApiKeyUsage(id)
    const usage = await pool.getApiKeyUsage(id)
    return json({ key: plaintext, record: toApiKeyView(updated, usage, now) })
  }

  // ── 定时轮换扫一遍（gw.39，只认主密钥） ──
  //
  // ⚠️ FC 没有常驻循环，轮换**不会自动发生**：到期的密钥要由管理员
  // 调这个端点（或由定时器调它）触发轮换。一次最多轮换 50 把，
  // 剩下的下次再来（避免一次调用拖垮存储）。
  // ⚠️ 批量轮换的明文会在本次响应里一并返回（`rotated: [{id, key}]`），
  // 与单把轮换同款纪律：只出现一次，请立即保存；丢了只能再轮换。
  if (path === '/admin/apikeys/rotate-due' && request.method === 'POST') {
    const pool = env.pool
    const now = Date.now()
    const due = (await pool.listApiKeys()).filter((r) => isRotationDue(r, now)).slice(0, 50)
    const rotated: Array<{ id: string; key: string }> = []
    const failed: string[] = []
    for (const record of due) {
      try {
        const plaintext = generateApiKey()
        const updated = await pool.updateApiKey(record.id, {
          hash: await hashApiKey(plaintext),
          prefix: keyPrefix(plaintext),
          lastRotatedAt: now,
          rotateAt: nextRotationAt({ ...record, lastRotatedAt: now }),
        })
        if (updated === undefined) {
          failed.push(record.id)
          continue
        }
        await pool.resetApiKeyUsage(record.id)
        rotated.push({ id: record.id, key: plaintext })
      } catch {
        failed.push(record.id)
      }
    }
    return json({ ok: true, rotated, failed, now })
  }

  // ── 临时提额（gw.40，只认主密钥） ──
  //
  // 给一把密钥临时加预算额度，到期自动回到原额度，不用再写一次。
  // `durationMinutes`（分钟）与 `until`（epoch ms）二选一，
  // 都不给 = 取消临时提额；`maxTokens` / `maxRequests` 只加不减
  // （小于原上限的值写进去也没用，`effectiveLimits` 取两者的最大值）。
  if (path === '/admin/apikeys/temp-budget' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
    const id = typeof body.id === 'string' ? body.id : ''
    if (id === '') return jsonError(400, 'id 必填', 'invalid_request_error')
    const pool = env.pool
    const current = (await pool.listApiKeys()).find((r) => r.id === id)
    if (current === undefined) return jsonError(404, `找不到 id 为「${id}」的 API Key`, 'not_found')
    const num = (v: unknown): number =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0
    let until = 0
    if (typeof body.until === 'number' && Number.isFinite(body.until) && body.until > Date.now()) {
      until = Math.floor(body.until)
    } else if (typeof body.durationMinutes === 'number' && Number.isFinite(body.durationMinutes) && body.durationMinutes > 0) {
      until = Date.now() + Math.floor(body.durationMinutes) * 60 * 1000
    }
    const limits = normalizeApiKeyLimits({
      ...current.limits,
      tempMaxTokens: num(body.maxTokens),
      tempMaxRequests: num(body.maxRequests),
      tempUntil: until,
    })
    const updated = await pool.updateApiKey(id, { limits })
    if (updated === undefined) return jsonError(404, `找不到 id 为「${id}」的 API Key`, 'not_found')
    const usage = await pool.getApiKeyUsage(id)
    return json({ ok: true, record: toApiKeyView(updated, usage) })
  }

  // ── D 批：运营配置（GET / POST /admin/ops/config，只认主密钥） ──
  //
  // 配置存在 KV `ops:config`（见 `pool.getOpsConfig / setOpsConfig`）：
  // 自动禁用总开关与阈值、模型/分组倍率、渠道权重与分组。
  // ⚠️ 字段缺失/损坏时读侧回落默认，写侧只认白名单字段（其余丢弃）。
  if (path === '/admin/ops/config' && request.method === 'GET') {
    const config = await env.pool.getOpsConfig()
    return json({ config })
  }

  if (path === '/admin/ops/config' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
    const patch: Partial<OpsConfig> = {}
    if (typeof body.autoBanEnabled === 'boolean') patch.autoBanEnabled = body.autoBanEnabled
    if (body.autoBanThreshold !== undefined) patch.autoBanThreshold = body.autoBanThreshold as number
    if (body.modelRatios !== undefined) patch.modelRatios = body.modelRatios as Record<string, number>
    if (body.defaultCompletionRatio !== undefined) {
      patch.defaultCompletionRatio = body.defaultCompletionRatio as number
    }
    if (body.groupRatios !== undefined) patch.groupRatios = body.groupRatios as Record<string, number>
    if (body.channelWeights !== undefined) {
      patch.channelWeights = body.channelWeights as Record<string, number>
    }
    if (body.channelGroups !== undefined) {
      patch.channelGroups = body.channelGroups as Record<string, string>
    }
    // gw.38：模型别名表（公开别名 → 真实模型，见 `gateway/ops.ts`）。
    if (body.modelAliases !== undefined) {
      patch.modelAliases = body.modelAliases as Record<string, string>
    }
    // rp.45 回落开关分层（默认全开；只认白名单字段，其余丢弃）。
    if (typeof body.fallbackModelHop === 'boolean') patch.fallbackModelHop = body.fallbackModelHop
    if (typeof body.fallbackProviderHop === 'boolean') patch.fallbackProviderHop = body.fallbackProviderHop
    if (body.fallbackProviderOverrides !== undefined) {
      patch.fallbackProviderOverrides = body.fallbackProviderOverrides as Record<
        string,
        { modelHop?: boolean; providerHop?: boolean }
      >
    }
    if (body.fallbackModelOverrides !== undefined) {
      patch.fallbackModelOverrides = body.fallbackModelOverrides as Record<
        string,
        { modelHop?: boolean; providerHop?: boolean }
      >
    }
    // rp.57 会话钉住开关。
    if (typeof body.sessionPinEnabled === 'boolean') patch.sessionPinEnabled = body.sessionPinEnabled
    if (body.sessionPinGroupOverrides !== undefined) {
      patch.sessionPinGroupOverrides = body.sessionPinGroupOverrides as Record<string, boolean>
    }
    // rp.56 上下文上限预检（模型 → 窗口 token 数）。
    if (body.modelContextWindows !== undefined) {
      patch.modelContextWindows = body.modelContextWindows as Record<string, number>
    }
    const config = await env.pool.setOpsConfig(patch)
    return json({ ok: true, config })
  }

  // ── 破甲：挑战会话（FlareSolverr 形态的纯 HTTP 部分，pj.41–43、46、49，只认主密钥） ──
  //
  // 会话 = 一次解验证的产物（Cookie + 配对的 User-Agent），只存在进程内存
  //（见 `upstream/challenge-session.ts` 的存储说明）：
  // - `POST /admin/challenge-sessions`：新建（求解服务解完、或人工在浏览器解完后，
  //   把 Cookie 交进来；`solveMs` 是求解耗时，没有就不记）；
  // - `GET /admin/challenge-sessions`：列表（元数据，**不含 Cookie 值**）；
  // - `GET /admin/challenge-sessions/:id/cookies`：只要 Cookie（pj.46，
  //   只返回 Cookie 与配对信息，不返回页面内容；取一次记一次复用）；
  // - `POST /admin/challenge-sessions/:id/destroy`：销毁（用完即销）。
  // ⚠️ 浏览器解验证本身不在本轮（FC 上跑不了浏览器，求解服务以后独立部署）。
  if (path === '/admin/challenge-sessions' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
    try {
      const session = env.challengeSessions.create({
        host: body.host,
        userAgent: body.userAgent,
        cookies: body.cookies,
        ttlMs: body.ttlMs,
        solveMs: body.solveMs,
      })
      return json({ ok: true, session: sessionMetaView(session) })
    } catch (error) {
      return jsonError(400, error instanceof Error ? error.message : String(error), 'invalid_request_error')
    }
  }

  if (path === '/admin/challenge-sessions' && request.method === 'GET') {
    return json({ sessions: env.challengeSessions.list(Date.now()) })
  }

  if (path.startsWith('/admin/challenge-sessions/')) {
    const rest = path.slice('/admin/challenge-sessions/'.length)
    const [id = '', action = ''] = rest.split('/')
    if (id !== '' && action === 'cookies' && request.method === 'GET') {
      const session = env.challengeSessions.use(id, Date.now())
      if (session === undefined) {
        return jsonError(404, `找不到 id 为「${id}」的挑战会话（可能已过期或已销毁）`, 'not_found')
      }
      return json({ session: cookiesOnlyView(session) })
    }
    if (id !== '' && action === 'destroy' && request.method === 'POST') {
      const removed = env.challengeSessions.destroy(id)
      if (!removed) {
        return jsonError(404, `找不到 id 为「${id}」的挑战会话`, 'not_found')
      }
      return json({ ok: true })
    }
  }

  // ── D 批：账号运营属性（POST /admin/accounts/attrs，只认主密钥） ──
  //
  // 改账号的分组 / 权重 / 优先级 / 本地限额（`pool.setAccountAttrs`）。
  // 分组用于令牌分组选路，权重用于同义模型多渠道加权随机，
  // 优先级与限额是 rp.33 凭据池（数字越小越优先；限额 0 = 不限）。只改传了的字段。
  if (path === '/admin/accounts/attrs' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      uid?: string
      realm?: string
      group?: string
      weight?: number
      priority?: number
      keyLimits?: unknown
    }
    if (typeof body.uid !== 'string' || body.uid === '') {
      return json({ error: { message: 'uid 必填' } }, 400)
    }
    const realm = body.realm ?? 'cn'
    const patch: {
      group?: string
      weight?: number
      priority?: number
      keyLimits?: ReturnType<typeof normalizeKeyLimits>
    } = {}
    if (typeof body.group === 'string') {
      const group = body.group.trim()
      if (!isValidGroupName(group)) {
        return json({ error: { message: '分组名只能是 1 到 32 个字母、数字、下划线、中划线，不能含逗号或空格' } }, 400)
      }
      patch.group = group
    }
    if (typeof body.weight === 'number') patch.weight = body.weight
    if (typeof body.priority === 'number') patch.priority = body.priority
    if (body.keyLimits !== undefined && body.keyLimits !== null && typeof body.keyLimits === 'object') {
      patch.keyLimits = normalizeKeyLimits(body.keyLimits)
    }
    if (
      patch.group === undefined &&
      patch.weight === undefined &&
      patch.priority === undefined &&
      patch.keyLimits === undefined
    ) {
      return json({ error: { message: 'group、weight、priority 与 keyLimits 至少传一个' } }, 400)
    }
    const ok = await env.pool.setAccountAttrs(body.uid, patch, Date.now())
    if (!ok) return json({ error: { message: '账号不存在' } }, 404)
    return json({ ok: true, uid: body.uid, realm, ...patch })
  }

  // ── D 批：兑换码（/admin/redeem/*，只认主密钥） ──
  //
  // 生成 / 列表 / 核销 / 禁用。核销是 CAS 翻转 + 入账（见 `pool.redeemCode`），
  // 并发抢兑只会成功一次。
  // ⚠️ 兑换码明文只在**创建响应**里返回一次；列表接口剥掉 code（与子密钥
  // `sk-` 明文同款纪律）。
  if (path === '/admin/redeem/create' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
    const name = typeof body.name === 'string' && body.name.trim() !== '' ? body.name.trim().slice(0, 60) : '未命名'
    const quota = typeof body.quota === 'number' && Number.isFinite(body.quota) ? body.quota : 0
    if (quota <= 0) return jsonError(400, 'quota（面值 token 数）必须大于 0', 'invalid_request_error')
    const record = await env.pool.createRedemption({
      name,
      quota,
      ...(typeof body.usesTotal === 'number' ? { usesTotal: body.usesTotal } : {}),
      ...(typeof body.expiresAt === 'number' ? { expiresAt: body.expiresAt } : {}),
    })
    return json({ code: record.code, record: toRedemptionView(record) })
  }

  if (path === '/admin/redeem/list' && request.method === 'GET') {
    const records = await env.pool.listRedemptions()
    // 最近创建的在前；列表里**不含 code 明文**
    records.sort((a, b) => b.createdAt - a.createdAt)
    return json({ codes: records.map((r) => toRedemptionView(r)) })
  }

  if (path === '/admin/redeem/redeem' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { code?: string; keyId?: string }
    if (typeof body.code !== 'string' || body.code === '') {
      return jsonError(400, 'code 必填', 'invalid_request_error')
    }
    if (typeof body.keyId !== 'string' || body.keyId === '') {
      return jsonError(400, 'keyId（入账的目标子密钥 id）必填', 'invalid_request_error')
    }
    const result = await env.pool.redeemCode(body.code, body.keyId, Date.now())
    if (!result.ok) {
      const status = result.reason === 'not_found' ? 404 : 400
      return jsonError(status, result.message, `redeem_${result.reason}`)
    }
    return json({
      ok: true,
      quota: result.quota,
      credited: result.credited,
      record: toRedemptionView(result.record),
    })
  }

  if (path === '/admin/redeem/disable' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { id?: string; disabled?: boolean }
    if (typeof body.id !== 'string' || body.id === '') {
      return jsonError(400, 'id 必填', 'invalid_request_error')
    }
    if (typeof body.disabled !== 'boolean') {
      return jsonError(400, 'disabled 必须是布尔值', 'invalid_request_error')
    }
    const updated = await env.pool.setRedemptionDisabled(body.id, body.disabled)
    if (updated === undefined) return jsonError(404, `找不到 id 为「${body.id}」的兑换码`, 'not_found')
    return json({ ok: true, record: toRedemptionView(updated) })
  }

  // ── 按供应商列模特（面板用） ──
  if (path === '/admin/providers/models' && request.method === 'GET') {
    const providerId = url.searchParams.get('provider') ?? DEFAULT_PROVIDER
    const provider = findProvider(providerId)
    if (provider === undefined) return jsonError(404, `未知供应商「${providerId}」`, 'unknown_provider')
    if (!provider.capabilities.listModels) {
      return json({ provider: providerId, models: [], note: '该供应商不支持列出模型' })
    }
    // ⚠️ **必须同时查 cn 与 global 两个 realm**。
    // 账号按凭据里的 realm 分片存（如 WorkBuddy 国际版的凭据 realm 就是 global），
    // 只查 cn 会让国际版账号「看起来不存在」—— 实测踩到：
    // 面板显示「没有该供应商的账号」，而账号其实好好地存在 global 里。
    let pool = env.pool
    // ⚠️ **逐个账号尝试，而不是取第一个**（实测缺陷，用户报「商汤账号又不行了」）。
    //
    // 原实现是 `accounts.find(...)` —— 拿**第一个**该供应商的账号就去拉目录。
    // 但池里可能有多个账号（实测商汤有 2 个），**第一个恰好是坏号**
    //（refresh_token 已失效）时，整个目录请求就失败了 —— 而另一个好号
    // 明明能正常拉取、也正是 `chat`（走 `pick()`，会自动跳过坏号）在用的那个。
    //
    // 表现极具误导性：**同一个账号 chat 完全正常，模型列表却报
    // 「登录态已过期」** —— 用户会以为整个账号废了，实际只是选号策略不一致。
    //
    // ⇒ 与 chat 对齐：**健康的账号优先，坏的跳过**。
    // 只有全部账号都失败时，才回报（并带上最后一个错误供排查）。
    const candidates: Array<{ pool: AccountPool; uid: string }> = []
    for (const realm of ['cn', 'global']) {
      const candidatePool = env.pool
      const accounts = await candidatePool.listAccounts(realm, Date.now())
      for (const a of accounts) {
        if ((a.provider ?? DEFAULT_PROVIDER) !== providerId) continue
        // ⚠️ 跳过明确不可用的账号：它们大概率还是失败，白打上游一次
        //（也避免在 refresh_token 已失效时反复尝试续期 —— 那是**终态**，
        // 重试只会浪费一次请求）。判据与 `pick()` 的健康检查保持一致。
        if (a.disabled === true) continue
        if (a.until > Date.now() || a.breakerUntil > Date.now()) continue
        candidates.push({ pool: candidatePool, uid: a.uid })
      }
    }
    if (candidates.length === 0) {
      return json({ provider: providerId, models: [], note: '没有该供应商的可用账号，无法拉取模型目录' })
    }
    // ⚠️ 只有国内版（buddy）需要绑定 env —— 它允许用 env 覆盖域名便于调试；
    // 国际版恒用官方域名。
    const bound = providerId === DEFAULT_PROVIDER ? bindBuddy(env) : provider
    let models: ProviderModel[] | undefined
    let lastError: unknown
    for (const cand of candidates) {
      const credential = (await cand.pool.getCredential(cand.uid)) as ProviderCredential | undefined
      if (credential === undefined) continue
      try {
        // ⚠️ 走续期重试：过期令牌不该让用户看到「凭据坏了」
        const got = await withRefreshRetry(env, cand.pool, providerId, credential, (c) =>
          bound.listModels(c, AbortSignal.timeout(20_000)),
        )
        models = got.value
        pool = cand.pool
        break
      } catch (error) {
        // ⚠️ **单个账号失败不终止**：换下一个继续试。
        // 全部失败时把**最后一个**错误如实回报（不静默、不编造）。
        lastError = error
      }
    }
    if (models === undefined) {
      return jsonError(
        502,
        lastError instanceof Error ? lastError.message : String(lastError ?? '模型目录拉取失败'),
        'list_models_failed',
      )
    }
    {
      // 带上「是否被用户停用」标记，供面板渲染开关
      // ⚠️ 合并**两个分片**的停用列表：停用记录是按供应商存在各自分片里的，
      // 只看当前分片会让「在另一个分片关掉的模型」重新显示为启用。
      const set = new Set<string>()
      for (const p of ['cn', 'global']) {
        const other = env.pool
        for (const id of await other.getDisabledModels(providerId)) set.add(id)
      }
      return json({
        provider: providerId,
        models: models.map((m) => ({ ...m, disabled: set.has(m.id) })),
        disabledCount: set.size,
      })
    }
  }

  // ── 测试通用 OpenAI 兼容上游的连通性（面板「测试」按钮用） ──
  //
  // 两种用法（都只认主密钥，本端点在 `/admin/*` 鉴权段之后）：
  // 1. **导入前测试**：body 里直接给凭据字段
  //    `{provider: "openai-compatible", baseUrl, apiKey, apiKeys?, models?, modelMap?}`
  //    —— 不写库，只测这一次；
  // 2. **已导入账号测试**：body 里给 `{provider: "openai-compatible", uid}`
  //    —— 从 cn/global 两个分片里取已存的凭据测。
  // ⚠️ 只支持 `openai-compatible`：其它供应商没有统一的「连通性测试」
  // 口径（各家测法不同：有的要调余额、有的要调目录），不要假装通用。
  // ⚠️ 响应里**绝不回 KEY**（只回 ok / 模型列表 / 可读原因）。
  if (path === '/admin/providers/test' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
    const providerId = typeof body.provider === 'string' ? body.provider : ''
    // ⚠️ 测试**只**走「模型目录」探测，不发对话、不扣费、不写库。
    // 支持的供应商：通用兼容上游（原有路径）+ 官方直连四家
    //（OpenAI / DeepSeek / Gemini AI Studio / Claude，用各自的
    // `listModels` 探测；上游没有 `/models` 接口时回落静态表，
    // 此时返回 `verified: "partial"`——只确认 KEY 没被拒，
    // 模型名对不对要等第一次对话才知道）+ 官方直连 A 批 14 家
    //（qwen / glm / kimi / mistral / grok / perplexity / siliconflow /
    // wenxin / hunyuan / spark / azure / ollama / bedrock / vertex，
    // 同样走各自的 `listModels`；其中 bedrock / vertex 是骨架，
    // `listModels` 会直接抛「暂不支持…」，测试如实返回该错误）。
    const DIRECT_TESTABLE: ReadonlySet<string> = new Set([
      'openai', 'deepseek', 'gemini-api', 'claude',
      'qwen', 'glm', 'kimi', 'mistral', 'grok', 'perplexity', 'siliconflow',
      'wenxin', 'hunyuan', 'spark', 'azure', 'ollama', 'bedrock', 'vertex',
    ])
    if (providerId !== OPENAI_COMPATIBLE_PROVIDER_ID && !DIRECT_TESTABLE.has(providerId)) {
      return jsonError(
        400,
        `连通性测试目前只支持「${OPENAI_COMPATIBLE_PROVIDER_ID} / openai / deepseek / gemini-api / claude / qwen / glm / kimi / mistral / grok / perplexity / siliconflow / wenxin / hunyuan / spark / azure / ollama / bedrock / vertex」`
        + '（其它供应商请用模型列表或直接对话验证）。',
        'provider_test_unsupported',
      )
    }
    let credential: ProviderCredential | undefined
    const uid = typeof body.uid === 'string' ? body.uid : ''
    if (uid !== '') {
      // ⚠️ 凭据按 uid 全局存（`getCredential` 不分 realm），查一次即可。
      const found = (await env.pool.getCredential(uid)) as ProviderCredential | undefined
      if (found !== undefined && found.provider === providerId) credential = found
      if (credential === undefined) {
        return jsonError(404, `找不到 uid 为「${uid}」的 ${providerId} 账号`, 'not_found')
      }
    } else if (providerId === OPENAI_COMPATIBLE_PROVIDER_ID) {
      try {
        credential = parseOpenAiCompatibleCredential(body)
      } catch (error) {
        return jsonError(
          400,
          error instanceof Error ? error.message : String(error),
          'invalid_credential',
        )
      }
    } else {
      try {
        credential = parseCredentialAnywhere(body, providerId).credential
      } catch (error) {
        return jsonError(
          400,
          error instanceof Error ? error.message : String(error),
          'invalid_credential',
        )
      }
    }
    if (providerId === OPENAI_COMPATIBLE_PROVIDER_ID) {
      const result = await testOpenAiCompatibleConnection(credential, AbortSignal.timeout(20_000))
      return json({ provider: OPENAI_COMPATIBLE_PROVIDER_ID, ...result })
    }
    // 官方直连四家 + A 批 14 家：调 `listModels` 探测（静态表回落 = 半验证）。
    const provider = findProvider(providerId)
    if (provider?.listModels === undefined) {
      return jsonError(400, `供应商「${providerId}」没有模型目录探测能力`, 'provider_test_unsupported')
    }
    try {
      const models = await provider.listModels(credential, AbortSignal.timeout(20_000))
      const ids = models.map((m) => m.id)
      // 无法区分「上游目录返回的」与「静态表回落的」——一律按半验证报，
      // 诚实说明：只确认 KEY 没被拒，模型名要等第一次对话。
      return json({
        provider: providerId,
        verified: 'partial',
        ok: true,
        models: ids,
        detail: `${provider.name}连通，KEY 未被拒绝；模型 ${ids.length} 个（目录为空时用官方公开模型表回落，模型名是否可用以第一次对话为准）。`,
      })
    } catch (error) {
      return json({
        provider: providerId,
        verified: false,
        ok: false,
        models: [],
        detail: error instanceof Error ? error.message : String(error),
      })
    }
  }

  // ── 用量统计 ──
  if (path === '/admin/usage' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    // ⚠️ 时间窗：`days` 参数（1 = 今日 / 7 / 30 / 0 = 全部）。
    //
    // ## 🔴 为什么必须有这个参数（用户报「用量始终是 500 不动」）
    //
    // 那不是 HTTP 500 —— 是旧实现的 `total` **撞上了明细环形缓冲的上限**
    //（`USAGE_RING_SIZE = 500`），且**完全没有时间窗概念**：无论用多久、
    // 用多少，概览永远显示 500，且答不出「今天/本周用了多少」。
    //
    // ⇒ 现在汇总走**按天聚合**（跨天保留 90 天），窗口内的数量不再被封顶。
    //
    // ⚠️ 非法值一律回退「全部」（= 0），**不猜**用户意图：
    // 传 `days=abc` 时报错还是给全部？给全部更安全（不会让页面空白）。
    const rawDays = url.searchParams.get('days')
    const parsedDays = rawDays === null ? 0 : Number(rawDays)
    const days = Number.isFinite(parsedDays) && parsedDays > 0 ? Math.floor(parsedDays) : 0
    const pool = env.pool
    const summary = await pool.usageSummary(days)
    return json({ realm, ...summary })
  }
  if (path === '/admin/usage/clear' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { realm?: string }
    const realm = body.realm ?? 'cn'
    const pool = env.pool
    await pool.clearUsage()
    return json({ ok: true, realm })
  }

  // ── 请求日志 ──
  if (path === '/admin/logs' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const limit = Number.parseInt(url.searchParams.get('limit') ?? '100', 10)
    const pool = env.pool
    const logs = await pool.readLogs(Number.isFinite(limit) ? limit : 100)
    return json({ realm, logs })
  }
  if (path === '/admin/logs/clear' && request.method === 'POST') {
    const body = await request.json().catch(() => ({})) as { realm?: string }
    const realm = body.realm ?? 'cn'
    const pool = env.pool
    await pool.clearLogs()
    return json({ ok: true, realm })
  }

  // ── BTC 盯盘（只看不下单；现价每 5 分钟由定时任务查，见 runScheduledJobs） ──
  if (path === '/admin/btc/watch' && request.method === 'GET') {
    const state = await env.pool.getBtcWatchState()
    return json(buildBtcWatchView(state))
  }
  if (path === '/admin/btc/config' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as unknown
    const parsed = parseBtcConfig(body)
    if (!parsed.ok) return jsonError(400, parsed.error, 'invalid_config')
    const state = await env.pool.getBtcWatchState()
    state.config = parsed.config
    await env.pool.setBtcWatchState(state)
    return json({ ok: true, config: parsed.config })
  }

  // ── 买卖信号 + 模拟盘 v1（BTC + NVDA，只看不下单、只玩虚拟钱） ──
  // 信号每 5 分钟由定时任务查，见 runScheduledJobs；模拟盘下单价一律取
  // 信号页存下的最新行情价（还没拉到过价就 400 拒绝，不编价格）。
  if (path === '/admin/signals' && request.method === 'GET') {
    const state = await env.pool.getSignalsState()
    return json(buildSignalsView(state))
  }
  if (path === '/admin/paper' && request.method === 'GET') {
    const signals = await env.pool.getSignalsState()
    const portfolio = await env.pool.getPaperPortfolio()
    return json(buildPaperView(portfolio, { BTC: signals.symbols.BTC.price, NVDA: signals.symbols.NVDA.price }))
  }
  if (path === '/admin/paper/order' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as unknown
    const parsed = parsePaperOrder(body)
    if (!parsed.ok) return jsonError(400, parsed.error, 'invalid_order')
    const signals = await env.pool.getSignalsState()
    const price = signals.symbols[parsed.symbol].price
    if (price === null) return jsonError(400, `暂无${parsed.symbol}行情价格，请等下个 5 分钟拉到价后再下单`, 'no_price')
    const portfolio = await env.pool.getPaperPortfolio()
    const done = executePaperOrder(portfolio, parsed.symbol, parsed.side, parsed.qty, price)
    if (!done.ok) return jsonError(400, done.error, 'invalid_order')
    await env.pool.setPaperPortfolio(done.portfolio)
    const fresh = await env.pool.getSignalsState()
    return json({
      ok: true,
      portfolio: buildPaperView(done.portfolio, { BTC: fresh.symbols.BTC.price, NVDA: fresh.symbols.NVDA.price }),
    })
  }
  if (path === '/admin/paper/reset' && request.method === 'POST') {
    const portfolio = resetPaperPortfolio()
    await env.pool.setPaperPortfolio(portfolio)
    const signals = await env.pool.getSignalsState()
    return json({
      ok: true,
      portfolio: buildPaperView(portfolio, { BTC: signals.symbols.BTC.price, NVDA: signals.symbols.NVDA.price }),
    })
  }

  // ── 积分包（逐账号余额明细，实时查上游） ──
  //
  // ⚠️ 查询本身在 `fetchRealmBalances` 里（与 `GET /v1/credits` 共用），
  // 这里只包一层管理面鉴权后的信封，不再重复写循环。
  if (path === '/admin/packages' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const accounts = await fetchRealmBalances(env, realm)
    return json({ realm, accounts })
  }

  // ── 任务总览（扫描全部账号的待办，只读） ──
  if (path === '/admin/tasks/scan' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { realm?: string }
    const realm = body.realm ?? 'cn'
    const pool = env.pool
    const accounts = await pool.listAccounts(realm, Date.now())
    const out: Array<Record<string, unknown>> = []
    for (const a of accounts) {
      const credential = (await pool.getCredential(a.uid)) as LoginCredential | undefined
      if (credential === undefined) { out.push({ uid: a.uid, error: '无凭据' }); continue }
      try {
        const tasks = await listTasks({ uid: a.uid, accessToken: credential.accessToken, realm }, env)
        const pending = tasks.filter((t) => !t.claimed)
        out.push({
          uid: a.uid,
          nickname: a.nickname,
          total: tasks.length,
          pendingCount: pending.length,
          claimable: tasks.filter((t) => t.claimable).map((t) => t.taskCode),
          pending: pending.map((t) => `${t.taskCode}(${t.current}/${t.target})`),
        })
      } catch (error) {
        out.push({ uid: a.uid, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return json({ realm, accounts: out })
  }

  // ── 运营活动（星巴克 11-12~11-16）：逐账号读活动进度 ──
  //
  // ⚠️ 只读：不领奖。活动任务的判据在服务端（只认小程序真实会话），
  // 这里只把「已达标未领」的任务列出来，领奖走 `/admin/campaign/claim`。
  // 非 buddy 账号（豆包 / 国际版等）不参与本期活动，直接标跳过、不发上游请求。
  if (path === '/admin/campaign' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const module = url.searchParams.get('module') ?? CAMPAIGN_STARBUCKS_MODULE
    const code = url.searchParams.get('code') ?? CAMPAIGN_STARBUCKS_CODE
    const pool = env.pool
    const accounts = await pool.listAccounts(realm, Date.now())
    const out: Array<Record<string, unknown>> = []
    for (const a of accounts) {
      if ((a.provider ?? DEFAULT_PROVIDER) !== DEFAULT_PROVIDER) {
        out.push({ uid: a.uid, nickname: a.nickname, skipped: true, detail: '非 buddy 账号不参与本期活动' })
        continue
      }
      if (a.disabled) {
        out.push({ uid: a.uid, nickname: a.nickname, skipped: true, detail: '账号已禁用' })
        continue
      }
      const credential = (await pool.getCredential(a.uid)) as LoginCredential | undefined
      if (credential === undefined) {
        out.push({ uid: a.uid, nickname: a.nickname, error: '无凭据' })
        continue
      }
      try {
        const snap = await fetchCampaignSnapshot(
          { uid: a.uid, accessToken: credential.accessToken, realm },
          env,
          module,
          code,
        )
        out.push({
          uid: a.uid,
          nickname: a.nickname,
          title: snap.title,
          startAt: snap.startAt,
          endAt: snap.endAt,
          inPeriod: snap.inPeriod,
          invite: snap.invite,
          tasks: snap.tasks,
          vouchers: snap.vouchers,
          ready: snap.tasks.filter(campaignTaskReady).map((t) => t.taskCode),
        })
      } catch (error) {
        out.push({ uid: a.uid, nickname: a.nickname, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return json({
      realm,
      module,
      code,
      accounts: out,
      accountsReady: out.filter((a) => Array.isArray(a.ready) && (a.ready as string[]).length > 0).length,
    })
  }

  // ── 运营活动一键领奖：对已达标的任务先 viewed 再 claim ──
  //
  // ⚠️ `dryRun` 缺省 **true**：先看会给哪些账号领哪些任务，确认后再用
  // `dryRun: false` 真领（Go 侧同口径）。
  // 逐账号**串行**（活动接口有风控节奏要求）；每个任务先 viewed 再 claim，
  // viewed 失败则跳过该任务、不尝试 claim；claim 遇 12304「未达标」
  // 记为跳过（正常业务分支），不是故障。
  if (path === '/admin/campaign/claim' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      realm?: string; module?: string; code?: string; uids?: string[]; dryRun?: boolean
    }
    const realm = body.realm ?? 'cn'
    const module = body.module ?? CAMPAIGN_STARBUCKS_MODULE
    const code = body.code ?? CAMPAIGN_STARBUCKS_CODE
    const dryRun = body.dryRun ?? true
    const want = new Set((body.uids ?? []).map((u) => String(u).trim()).filter((u) => u !== ''))
    const pool = env.pool
    const accounts = await pool.listAccounts(realm, Date.now())
    const rows: Array<Record<string, unknown>> = []
    for (const a of accounts) {
      if ((a.provider ?? DEFAULT_PROVIDER) !== DEFAULT_PROVIDER) continue
      if (a.disabled) continue
      if (want.size > 0 && !want.has(a.uid)) continue
      const credential = (await pool.getCredential(a.uid)) as LoginCredential | undefined
      if (credential === undefined) {
        rows.push({ uid: a.uid, nickname: a.nickname, errors: ['无凭据'] })
        continue
      }
      const ctx = { uid: a.uid, accessToken: credential.accessToken, realm }
      let snap
      try {
        snap = await fetchCampaignSnapshot(ctx, env, module, code)
      } catch (error) {
        rows.push({ uid: a.uid, nickname: a.nickname, errors: [error instanceof Error ? error.message : String(error)] })
        continue
      }
      if (!snap.inPeriod) {
        rows.push({ uid: a.uid, nickname: a.nickname, skipped: ['活动不在进行中'] })
        continue
      }
      const row: { uid: string; nickname: string; claimed: string[]; claimedCredit: number; wouldClaim: string[]; skipped: string[]; errors: string[] } = {
        uid: a.uid, nickname: a.nickname, claimed: [], claimedCredit: 0, wouldClaim: [], skipped: [], errors: [],
      }
      for (const task of snap.tasks) {
        if (!campaignTaskReady(task)) continue
        if (dryRun) {
          row.wouldClaim.push(task.taskCode)
          continue
        }
        try {
          await viewCampaignTask(ctx, env, module, code, task.taskCode)
        } catch (error) {
          row.errors.push(`${task.taskCode} viewed：${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        try {
          await claimCampaignTask(ctx, env, module, code, task.taskCode)
        } catch (error) {
          if (error instanceof CampaignNotMetError) {
            row.skipped.push(`${task.taskCode}（未达标）`)
            continue
          }
          row.errors.push(`${task.taskCode} claim：${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        row.claimed.push(task.taskCode)
        row.claimedCredit += task.rewardCredit
      }
      rows.push(row)
    }
    return json({
      realm,
      module,
      code,
      dryRun,
      rows,
      claimedTotal: rows.reduce((n, r) => n + (r.claimed as string[]).length, 0),
      claimedCreditTotal: rows.reduce((n, r) => n + ((r.claimedCredit as number) ?? 0), 0),
    })
  }

  // ── IP 级 WAF 护栏状态（面板要能看出「是不是 IP 被拦了」） ──
  if (path === '/admin/waf' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const pool = env.pool
    const status = await pool.wafGateStatus(Date.now())
    return json({ realm, ...status, windowMs: 60_000, threshold: 2 })
  }

  // ── 人工解除 IP 级拦截 ──
  // ⚠️ gate 是**保守的推测**（也可能是账号级问题被误判）。必须留人工纠正入口，
  // 否则用户只能干等 60 秒（或误以为服务坏了）。
  if (path === '/admin/waf/clear' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { realm?: string }
    const realm = body.realm ?? 'cn'
    const pool = env.pool
    await pool.clearWafGate()
    return json({ ok: true, realm, note: '已解除 IP 级拦截（若实际是账号级问题，相关账号仍处于各自的冷却中）' })
  }

  // ── 账号导入（兼容 Go 的 auths/*.json 双形态） ──
  if (path === '/admin/import' && request.method === 'POST') {
    let payload: unknown
    try {
      payload = await request.json()
    } catch {
      return json({ error: { message: '请求体必须是合法 JSON', type: 'invalid_json' } }, 400)
    }

    // 允许显式声明供应商（`{"provider":"zcode","accounts":[...]}`）；
    // 未声明时按特征自动识别（见 parseCredentialAnywhere 的顺序说明）。
    let declaredProvider: string | undefined
    if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
      const p = (payload as Record<string, unknown>).provider
      if (typeof p === 'string' && p !== '') declaredProvider = p
    }

    let entries: Array<{ raw: unknown; source?: string }>
    try {
      entries = parseAuthPayload(payload)
    } catch (error) {
      return json(
        { error: { message: error instanceof Error ? error.message : String(error), type: 'invalid_payload' } },
        400,
      )
    }

    const now = Date.now()
    const imported: Array<{ uid: string; provider: string; nickname: string; realm: string; expiresAt: number }> = []
    const skipped: Array<{ reason: string; source?: string }> = []

    for (const entry of entries) {
      // 逐条独立：单条坏文件不应影响其他条
      //
      // ⚠️ 多供应商后不再直接调 WorkBuddy 的 `parseAuthDocument` ——
      // 那会把其它供应商的凭据也当成 WorkBuddy 存下来，
      // 表现为「导入成功但一用就 401」。
      let providerId: string
      let credential: ProviderCredential
      try {
        const found = parseCredentialAnywhere(entry.raw, declaredProvider)
        providerId = found.provider.id
        credential = found.credential
      } catch (error) {
        skipped.push({
          reason: error instanceof Error ? error.message : String(error),
          ...(entry.source === undefined ? {} : { source: entry.source }),
        })
        continue
      }

      const realmOf = credential.extras['realm'] ?? 'cn'

      // 安全边界：uid 会被用作 storage key
      if (!isValidUid(credential.uid)) {
        skipped.push({
          reason: `uid 含非法字符，已拒绝：${credential.uid.slice(0, 32)}`,
          ...(entry.source === undefined ? {} : { source: entry.source }),
        })
        continue
      }

      // ⚠️ 存储 key 加供应商前缀。
      // 不同供应商的 uid 空间互相独立，可能出现同 uid 不同家的情况；
      // 不加前缀会互相覆盖凭据（表现为「导入 B 家后 A 家坏了」）。
      const storageUid = providerId === DEFAULT_PROVIDER ? credential.uid : `${providerId}:${credential.uid}`

      const pool = env.pool
      try {
        await pool.createAccount(
          { uid: storageUid, nickname: credential.nickname, realm: realmOf, provider: providerId },
          now,
        )
        await pool.revive(storageUid, now)
        await pool.putCredential(storageUid, credential, now)
      } catch (error) {
        // 典型：未配置 CREDENTIAL_KEY → 明确报错而不是静默明文落盘
        skipped.push({
          reason: error instanceof Error ? error.message : String(error),
          ...(entry.source === undefined ? {} : { source: entry.source }),
        })
        continue
      }

      imported.push({
        uid: storageUid,
        provider: providerId,
        nickname: credential.nickname,
        realm: realmOf,
        expiresAt: credential.expiresAt,
      })
    }

    // ⚠️ 只回 uid/nickname 等非敏感字段，**绝不回 token**
    return json({ ok: imported.length > 0, imported, skipped })
  }

  // ── 凭据状态（**不回 token**，只回是否已存 + 脱敏提示） ──
  if (path === '/admin/credentials' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const pool = env.pool
    const uids = await pool.listCredentialUids()
    return json({ realm, count: uids.length, uids })
  }

  // ── 账号池状态 ──
  if (path === '/admin/pool' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const stub = env.pool
    const counts = await stub.counts(realm, Date.now())
    return json({ realm, counts })
  }

  // ── 账号列表 ──
  if (path === '/admin/accounts' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const stub = env.pool
    const accounts = await stub.listAccounts(realm, Date.now())
    // ⚠️ **凭据过期时刻**（epoch ms）—— 用户报「动不动就掉登录」时，
    // 这是**唯一**能回答「是凭据过期了还是账号被限流了」的观测口。
    // 不暴露它就只能靠猜，而这两者的处置完全不同：
    // 前者等自动续期（cron 每小时扫一次），后者要重新登录。
    //
    // ⚠️ 走**一次**批量 RPC（不是逐账号 `getCredential`）—— 后者是 N 次
    // DO 往返 + N 次 AES 解密，账号一多就很贵。
    // ⚠️ 取不到不该让整个列表 500（凭据读不到只是少一列信息）。
    const expiry = await stub.listCredentialExpiry(Date.now()).catch(
      () => ({}) as Record<string, number | null>,
    )
    // ⚠️ 只回可展示字段，**绝不回凭据**
    return json({
      realm,
      accounts: accounts.map((a) => ({
        uid: a.uid,
        // ⚠️ 必须回传 provider：面板靠它把账号分到各家卡片下。
        // 不回传时面板的 `.filter(a => a.provider === id)` 恒为空，
        // 表现为「点开供应商看不到自己的账号」（实测踩到）。
        provider: a.provider ?? DEFAULT_PROVIDER,
        // ⚠️ 分组：面板靠它显示和编辑账号的分组（硬隔离的另一侧）。
        // 空串 = 默认分组（不分组）。
        group: a.group ?? '',
        // ⚠️ 该供应商能否自动续期（豆包等无续期端点的家是 false）：
        // 面板据此决定「登录有效期未知」时写什么 —— 没有续期能力的家
        // 绝不能显示「每 10 天定期续期」（那是不实承诺）。
        refreshable: findProvider(a.provider ?? DEFAULT_PROVIDER)?.refresh !== undefined,
        nickname: a.nickname,
        disabled: a.disabled,
        reason: a.reason,
        credits: a.credits,
        coolKind: a.coolKind,
        until: a.until,
        lastCheckinDay: a.lastCheckinDay,
        // ⚠️ 续期观测：面板要能回答「这个号登录还稳吗 / 上次续期失败是为什么」。
        lastRefreshAt: a.lastRefreshAt ?? 0,
        lastRefreshError: a.lastRefreshError ?? '',
        lastRefreshErrorAt: a.lastRefreshErrorAt ?? 0,
        // ⚠️ 这几个字段是**验证记账是否发生**的唯一观测口。
        // 不暴露它们就无法确认「网关成功/失败后有没有真的更新池状态」——
        // 而记账失效是静默的（冷却/熔断形同虚设，但表面一切正常）。
        successCount: a.successCount,
        errTotal: a.errTotal,
        // ⚠️ 凭据过期时刻（null = 未知/读不到，**不是**「已过期」）。
        expiresAt: expiry[a.uid] ?? null,
        lastSuccess: a.lastSuccess,
        lastErr: a.lastErr,
        fails: a.fails,
        breakerUntil: a.breakerUntil,
        softStreak: a.softStreak,
        // ⚠️ 不只给模型名，还要给**到期时间与原因** ——
        // 面板的「模型限流」弹窗要显示「还剩多久 / 为什么被限」，
        // 只给名字无法回答用户最关心的那两个问题。
        modelCooldowns: Object.entries(a.modelCooldowns).map(([model, info]) => ({
          model,
          until: info?.until ?? 0,
          reason: info?.reason ?? '',
          hits: info?.hits ?? 0,
        })),
      })),
    })
  }

  // ── 豆包生图/生视频额度（面板「生成额度」的数据源） ──
  //
  // ⚠️ 只回计数（当日图片张数 / 视频条数 + 按模型分布），**绝不回凭据**。
  // 没用过的账号不在 `counts` 里 —— 面板按 0 显示，不要在这里补 0
  //（补了也只是重复，账号列表由面板另外取 `/admin/accounts` 合并）。
  // ── Today AI 账号注册（POST /admin/today/accounts）──
  //
  // 用原始会话令牌注册一个 Today（国内版）账号，当作中转站的上游。
  // 请求体：`{"sessionToken": "<32 位会话令牌>", "nickname"?: "...",
  // "expiresAt"?: <epoch ms>, "realm"?: "cn"}`。
  //
  // ⚠️ 注册时先调 `me()` 验证令牌有效（死了的令牌不入库）；
  // 响应只回非敏感字段，**绝不回令牌**（与 /admin/import 同款口径）。
  // 模型按 `today/<名字>` 直接调用，不进 `/v1/models` 目录。
  if (path === '/admin/today/accounts' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      sessionToken?: string
      nickname?: string
      expiresAt?: number
      realm?: string
    }
    try {
      const created = await registerTodayAccount(env, body)
      return json({ ok: true, ...created })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const status = error instanceof ProviderError && error.httpStatus !== 0 ? error.httpStatus : 502
      return json({ error: { message, type: 'today_register_failed' } }, status === 401 ? 400 : status)
    }
  }

  // ── Today AI 账号列表（GET /admin/today/accounts）──
  //
  // 只回可展示字段（与 /admin/accounts 同款口径，**绝不回凭据**）。
  // 不做实时上游探测（不额外消耗调用、也不因上游抖动让列表失败）。
  if (path === '/admin/today/accounts' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const pool = env.pool
    const accounts = (await pool.listAccounts(realm, Date.now())).filter(
      (a) => (a.provider ?? DEFAULT_PROVIDER) === TODAY_PROVIDER_ID,
    )
    const expiry = await pool.listCredentialExpiry(Date.now()).catch(
      () => ({}) as Record<string, number | null>,
    )
    return json({
      realm,
      accounts: accounts.map((a) => ({
        uid: a.uid,
        provider: TODAY_PROVIDER_ID,
        group: a.group ?? '',
        nickname: a.nickname,
        disabled: a.disabled,
        reason: a.reason,
        expiresAt: expiry[a.uid] ?? null,
        lastSuccess: a.lastSuccess,
        lastErr: a.lastErr,
        fails: a.fails,
        breakerUntil: a.breakerUntil,
        successCount: a.successCount,
        errTotal: a.errTotal,
      })),
    })
  }

  // ── QQ 机器人配置（面板「QQ 机器人」设置的数据源） ──
  //
  // ⚠️ GET 只回公开视图（AppID/模型/开关/状态 + 回调地址），**绝不回
  // AppSecret**（只回 `hasSecret` 布尔值）。POST 保存时 AppSecret 为
  // 空串表示“沿用已存的”，不覆盖；AppID 须为数字串；模型为空时沿用旧值。
  // 配置存在 DO 凭据表 `qq:config`（AES-GCM 加密，与豆包凭据同款）。
  if (path === '/admin/qq' && request.method === 'GET') {
    const stub = env.pool
    const config = parseQqConfig(await stub.getCredential(QQ_CONFIG_CREDENTIAL_UID))
    const status = await stub.getQqStatus()
    const callbackUrl = `${url.origin}/qq/webhook`
    if (config === undefined) {
      const defaults = defaultQqConfig()
      return json({
        configured: false,
        hasSecret: false,
        appId: defaults.appId,
        model: defaults.model,
        enabled: defaults.enabled,
        callbackUrl,
        ...status,
      })
    }
    return json({
      configured: true,
      hasSecret: true,
      appId: config.appId,
      model: config.model,
      enabled: config.enabled,
      callbackUrl,
      ...status,
    })
  }
  if (path === '/admin/qq' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      appId?: unknown
      appSecret?: unknown
      model?: unknown
      enabled?: unknown
    }
    const stub = env.pool
    const existing = parseQqConfig(await stub.getCredential(QQ_CONFIG_CREDENTIAL_UID))
    const defaults = defaultQqConfig()
    const appId = typeof body.appId === 'string' ? body.appId.trim() : (existing?.appId ?? defaults.appId)
    if (!/^\d+$/.test(appId)) {
      return json({ error: { message: 'AppID 须为数字', type: 'invalid_request_error' } }, 400)
    }
    const appSecret =
      typeof body.appSecret === 'string' && body.appSecret !== '' ? body.appSecret : existing?.appSecret
    if (appSecret === undefined || appSecret === '') {
      return json({ error: { message: 'AppSecret 必填（首次配置）', type: 'invalid_request_error' } }, 400)
    }
    const model =
      typeof body.model === 'string' && body.model.trim() !== ''
        ? body.model.trim()
        : (existing?.model ?? defaults.model)
    const enabled = body.enabled === undefined ? (existing?.enabled ?? defaults.enabled) : body.enabled === true
    const config: QqConfig = { appId, appSecret, model, enabled }
    await stub.putCredential(QQ_CONFIG_CREDENTIAL_UID, config, Date.now())
    return json({
      ok: true,
      configured: true,
      hasSecret: true,
      appId: config.appId,
      model: config.model,
      enabled: config.enabled,
      callbackUrl: `${url.origin}/qq/webhook`,
    })
  }

  // ── 全局破甲预设开关（`pojia.ts`）──
  //
  // GET：返回当前实际生效值 + 覆盖来源（kv 写过就是 kv，否则是环境变量）。
  // POST：`{enabled: true|false}` 写运行时覆盖（立刻生效，不用重新部署）；
  // `{enabled: null}` 清除覆盖，回落到环境变量 `POJIA_ENABLED`（默认开）。
  // ⚠️ 只暴露布尔值，不返回预设文本（预设在源码里，不经接口外泄）。
  if (path === '/admin/pojia' && request.method === 'GET') {
    const override = await env.pool.getPojiaEnabled()
    return json({
      enabled: await resolvePojiaEnabled(env),
      override: override ?? null,
      source: override === undefined ? 'env' : 'kv',
      envDefault: parseEnabled(env.POJIA_ENABLED, true),
      preset: POJIA_PRESET_VERSION,
    })
  }
  if (path === '/admin/pojia' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { enabled?: unknown }
    if (body.enabled === null) {
      await env.pool.setPojiaEnabled(undefined)
    } else if (typeof body.enabled === 'boolean') {
      await env.pool.setPojiaEnabled(body.enabled)
    } else {
      return json({ error: { message: 'enabled 须为 true / false / null', type: 'invalid_request_error' } }, 400)
    }
    const override = await env.pool.getPojiaEnabled()
    return json({
      ok: true,
      enabled: await resolvePojiaEnabled(env),
      override: override ?? null,
      source: override === undefined ? 'env' : 'kv',
      preset: POJIA_PRESET_VERSION,
    })
  }

  // ── 手动触发某账号的任务（调试/面板用） ──
  if (path === '/admin/tasks/run' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      uid?: string
      realm?: string
      plan?: 'daily' | 'growth'
    }
    if (typeof body.uid !== 'string' || body.uid === '') {
      return json({ error: { message: 'uid 必填' } }, 400)
    }
    const realm = body.realm ?? 'cn'
    const planName = body.plan ?? 'daily'

    // 取账号 + **解密凭据**（任务动作需要 accessToken，否则必然 401）
    const pool = env.pool
    const account = await pool.getAccount(body.uid)
    if (account === undefined) {
      return json({ error: { message: `账号不存在：${body.uid}` } }, 404)
    }

    const credential = (await pool.getCredential(body.uid)) as LoginCredential | undefined
    if (credential === undefined) {
      return json(
        { error: { message: `账号 ${body.uid} 没有凭据，请先通过 /admin/login/start 登录`, type: 'no_credential' } },
        409,
      )
    }

    const result = await startRun(env, {
      uid: account.uid,
      nickname: account.nickname,
      realm: account.realm,
      accessToken: credential.accessToken,
      plan: planName,
    })
    return json(result)
  }

  // ── 任务运行状态查询 ──
  if (path === '/admin/tasks/status' && request.method === 'GET') {
    const uid = url.searchParams.get('uid')
    if (uid === null || uid === '') return json({ error: { message: 'uid 必填' } }, 400)
    const stub = env.tasks
    const status = await stub.status(uid)
    return json({ uid, status: status ?? null })
  }

  // ── 把任务步骤入队并唤起 alarm（**Worker 只转发，不执行**） ──
  if (path === '/admin/tasks/start' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      uid?: string
      realm?: string
      plan?: 'daily' | 'growth'
    }
    if (typeof body.uid !== 'string' || body.uid === '') {
      return json({ error: { message: 'uid 必填' } }, 400)
    }
    const realm = body.realm ?? 'cn'
    const pool = env.pool
    const account = await pool.getAccount(body.uid)
    if (account === undefined) {
      return json({ error: { message: `账号不存在：${body.uid}` } }, 404)
    }
    const credential = (await pool.getCredential(body.uid)) as LoginCredential | undefined
    if (credential === undefined) {
      return json(
        { error: { message: `账号 ${body.uid} 没有凭据，请先登录`, type: 'no_credential' } },
        409,
      )
    }
    const result = await startRun(env, {
      uid: body.uid,
      nickname: account.nickname,
      realm: account.realm,
      accessToken: credential.accessToken,
      plan: body.plan ?? 'daily',
    })
    return json(result)
  }

  // ── 联网搜索（抖音预测汇总用）：GET /v1/search?q=关键词 ──
  // 鉴权与 /v1/models 同款（无请求体，在这里直接判）；CORS 走 /v1/* 的 `*`。
  if (path === '/v1/search' && request.method === 'GET') {
    const auth = v1Auth ?? (await authenticate(request, env, ''))
    if (auth.kind === 'none') {
      return json({ error: { message: 'Missing or invalid API key', type: 'authentication_error' } }, 401)
    }
    if (auth.kind === 'subkey-denied') {
      return json({ error: { message: auth.reason, type: 'permission_error' } }, auth.status)
    }
    if (auth.kind === 'subkey') void countUse(env, auth.record, request, '')
    const q = (url.searchParams.get('q') ?? '').trim()
    if (q === '') return json({ error: { message: '缺少 q 参数', type: 'invalid_request' } }, 400)
    try {
      const { hits, engine } = await searchWeb(q.slice(0, 100))
      return json({ ok: true, engine, query: q, count: hits.length, hits })
    } catch (error) {
      return json({ error: { message: error instanceof Error ? error.message : String(error), type: 'search_failed' } }, 502)
    }
  }

  // ── OpenAI 兼容：模型列表 ──
  if (path === '/v1/models' && request.method === 'GET') {
    // ⚠️ **必须遍历两个 realm**（实测踩到：WorkBuddy 国际版在目录里完全消失）。
    //
    // 账号按凭据的 `extras.realm` 分片存放（国际版在 `global`），
    // 而这里原先只看 `?realm=`（缺省 `cn`）—— 于是国际版**永远不会出现**，
    // 表现为「账号登录好了、别处也能用，但 /v1/models 里没有它」，
    // 客户端根本选不到。
    //
    // ⚠️ 每个账号要**连它的 realm 一起记**：取凭据必须回到**同一个分片**的
    // DO stub（跨分片拿不到）。丢掉 realm 会让国际版账号在取凭据时丢失，
    // 或者更糟 —— 拿 cn 分片的同名 uid 去取到别人的凭据。
    //
    // 客户端仍可用 `?realm=` 限定只看某一个分片（保留原有语义）。
    const requestedRealm = url.searchParams.get('realm')
    const realms = requestedRealm === null || requestedRealm === '' ? ['cn', 'global'] : [requestedRealm]

    const pools = new Map<string, AccountPool>()
    for (const r of realms) pools.set(r, env.pool)

    // ⚠️ **只列「有账号」的供应商的模型**（用户要求）。
    //
    // 没有账号的供应商，其模型选了也只会报「没有可用账号」——
    // 列出来只会让客户端挑到一个必然失败的模型。
    // 这也让「登录后再显示」自然成立：登录后账号数变化，模型即出现。
    //
    // 只对声明 `listModels` 的家拉目录；逐家**串行**（同时出站连接上限 6，
    // 且并行打上游更容易触发风控）。
    // 账号 + 它所在的分片（取凭据/停用列表都要回到同一分片）
    type Sourced = { account: AccountState; realm: string }
    const byProvider = new Map<string, Sourced[]>()
    for (const r of realms) {
      const pool = pools.get(r)
      if (pool === undefined) continue
      for (const a of await pool.listAccounts(r, Date.now())) {
        const pid = a.provider ?? DEFAULT_PROVIDER
        const list = byProvider.get(pid) ?? []
        list.push({ account: a, realm: r })
        byProvider.set(pid, list)
      }
    }

    const data: Array<Record<string, unknown>> = []
    const errors: Array<{ provider: string; error: string }> = []
    let disabledTotal = 0

    // ⚠️ 读一次「已被用户关闭的供应商」——关闭 = **彻底关掉**：
    // 它们的模型**不出现在目录里**（也不允许路由到，见 handleChatCompletions
    // 的同类判据）。设置是全局的，故只需读 cn 分片一次。
    const userDisabledProviders = new Set<string>()
    try {
      const cnPool = pools.get('cn') ?? env.pool
      for (const id of (await cnPool.getProviderSettings()).disabled) userDisabledProviders.add(id)
    } catch {
      // 读不到设置就按「都没关」处理 —— 目录功能不该因为偏好读取失败而整体失败
    }

    for (const [providerId, list] of byProvider) {
      // ⚠️ 用户关闭的家直接跳过（不入 errors：那不是**故障**，是用户的**选择**）
      if (userDisabledProviders.has(providerId)) continue
      const provider = findProvider(providerId)
      if (provider === undefined || !provider.capabilities.listModels) continue
      const picked = list.find((x) => !x.account.disabled)
      if (picked === undefined) continue
      // ⚠️ 用**该账号自己分片**的 stub 取凭据与停用列表
      const pool = pools.get(picked.realm)
      if (pool === undefined) continue
      const credential = (await pool.getCredential(picked.account.uid)) as ProviderCredential | undefined
      if (credential === undefined) continue

      // ⚠️ 停用列表是**按供应商**存的，但存在各自 realm 的分片里。
      // 合并两边，否则「国际版关掉的模型」在国内分片里查不到、会重新冒出来。
      const disabled = new Set<string>()
      for (const p of pools.values()) {
        for (const id of await p.getDisabledModels(providerId)) disabled.add(id)
      }
      disabledTotal += disabled.size

      try {
        const bound = providerId === DEFAULT_PROVIDER ? bindBuddy(env) : provider
        // ⚠️ 走**续期重试**：过期的令牌不该让整家从目录里消失。
        // 实测踩到：raccoon 的 access token 过期后，/v1/models 直接把它
        // 归到 errors 里，客户端看到的是「这家没有模型」——
        // 而它其实只需要续期一次就恢复。
        const { value: models } = await withRefreshRetry(env, pool, providerId, credential, (c) =>
          bound.listModels(c, AbortSignal.timeout(20_000)),
        )
        for (const m of models) {
          if (disabled.has(m.id)) continue
          const base = m as unknown as Record<string, unknown>
          // ⚠️ **目录里一律带 `provider/` 前缀**（用户要求「加上前缀，方便区分」）。
          //
          // 早先还给默认供应商额外暴露一份**裸名**，结果是同一个模型在目录里
          // 出现两次（`buddy/glm-5.3-flash` 与 `glm-5.3-flash`），
          // 而多家又有同名模型（`buddy/`、`codearts/`、`trae/` 都有
          // `deepseek-v4.1-flash`）—— 用户看到裸名根本分不清是哪一家。
          //
          // ⚠️ **请求侧仍然接受裸名**（回退到默认供应商，见 `splitModelName`）：
          // 已有的客户端配置不会因为这个改动而失效，只是目录里不再列它。
          // 兼容与无歧义两件事分开处理 —— 目录负责「说清楚」，路由负责「不breaking」。
          // ⚠️ 补三个面板要展示的字段（用户要求「加计费倍率和所属提供商」）：
          //   · `priceFactor` —— 从模型名后缀（`· x0.05`）解析的计费倍率；
          //     `Infinity` 表示「没标倍率」（不等于免费），`0` 才是免费。
          //   · `providerName` —— 该家的展示名（`Buddy（国内版）`），
          //     面板要显示「所属提供商」；光给 id 用户认不出中文别名。
          //   · `realm` —— `cn` / `global`。同名模型跨 realm 也存在，
          //     展示它才能解释「为什么同一个名字出现两次」。
          //
          // ⚠️ 只在这里补一次：`/v1/models` 的**所有供应商条目**都经过这一行，
          // 逐家各写一遍必然漏（本项目已多次吃过「只改一半」的教训）。
          data.push({
            ...base,
            id: `${providerId}/${m.id}`,
            // ⚠️ **优先用 provider 解析出的真实倍率**（buddy 的 `credits` 字段）。
            // 只有该家没提供时才退回「从模型名抠」—— 名字里通常不写倍率，
            // 抠出来 39/46 都是空（我第一版就是这么错的）。
            priceFactor: m.priceFactor ?? priceFactorFromName(m.name || m.id),
            providerName: provider.name,
            // ⚠️ 用 `picked.realm`（该账号**实际所在**的分片），
            // 不按 providerId 猜 —— realm 是记在凭据的 `extras.realm` 上的，
            // 同一家理论上可以有跨分片的账号。
            realm: picked.realm,
          })
        }
      } catch (error) {
        // ⚠️ 逐家兜错：一家失败不该让整个目录 500（用户可能只想用另一家）
        errors.push({
          provider: providerId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    // ── 聚合 provider 的虚拟模型（用户要求「同步聚合模型功能」）──
    //
    // ⚠️ 它**不是注册表里的 Provider**（见 `gateway/aggregate.ts` 文件头），
    // 故不会被上面那个 `byProvider` 循环列出来 —— 必须在这里显式追加，
    // 否则用户看不到 `aggregate/auto` 与各规范名。
    //
    // ⚠️ 单家失败只跳过它（`loadAggregateCatalogForModels` 内部逐家兜错）：
    // 聚合目录缺席不该让**整个** `/v1/models` 失败。
    try {
      // ⚠️ 读齐**每家的停用模型**（与主目录同源：都存在各自 realm 的分片里）。
      // 两个 realm 都要读，否则「国际版关掉的模型」在国内分片里查不到、会冒出来。
      const disabledModels = new Map<string, Set<string>>()
      for (const providerId of providerIds()) {
        const set = new Set<string>()
        for (const p of pools.values()) {
          for (const id of await p.getDisabledModels(providerId)) set.add(id)
        }
        if (set.size > 0) disabledModels.set(providerId, set)
      }
      const virtuals = await loadAggregateCatalogForModels(
        env, realms, userDisabledProviders, disabledModels,
      )
      // `auto` 放最前（它是「不指定模型」的入口）
      // ⚠️ `name` **必须给**：面板「模型」页有「名称」列，
      // 缺了就是**整列空白**（实测反馈：19 个 aggregate 条目名称列全空，
      // 看起来像渲染失败）。`VirtualModel` 本来就有 `name` 字段，只是没往外发。
      // ⚠️ 聚合条目也要补 `priceFactor` / `providerName` / `realm`，
      // 否则面板那几列对聚合行**全是空白**（与普通条目不一致，看着像坏了）。
      //   · `priceFactor`：聚合条目不按倍率排序（它按**临期**排），
      //     但「这个规范名底下最低倍率是多少」对用户仍有信息量 ——
      //     取所有候选里**最小**的那个（即最便宜渠道）。
      //   · `providerName`：显示「聚合」而不是留空。
      //   · `realm`：聚合跨分片汇总，故标 `'*'`（面板据此显示「全部」）。
      const cheapestOf = (cands: ReadonlyArray<{ price: number }>): number => {
        const vals = cands.map((c) => c.price).filter((n) => Number.isFinite(n))
        return vals.length === 0 ? Number.POSITIVE_INFINITY : Math.min(...vals)
      }
      data.push({
        id: `${AGGREGATE_PROVIDER_ID}/${AGGREGATE_AUTO}`,
        object: 'model',
        owned_by: AGGREGATE_PROVIDER_ID,
        name: '自动选择（临期优先）',
        priceFactor: cheapestOf(
          virtuals.flatMap((v) => v.candidates),
        ),
        // ## 🔴 自动模型必须暴露图片能力（用户报「自动 DeepSeek 不支持图像识别」）
        //
        // ⚠️ 根因是**我们没往外发这个字段**，不是能力缺失：
        // 聚合条目此前只有 id/name/price，客户端读不到 `supportsImage`
        // 就按 OpenAI 惯例默认「不支持」⇒ 面板和客户端都显示不能传图。
        // 而底层渠道（实测 trae 的 DeepSeek）**是支持的**。
        //
        // ⚠️ `auto` 越多个规范名，口径越保守（`every`）——
        // 与 `imageCapableOf` 不同：后者是「同一规范名的多个渠道」，
        // 而 auto 是「**跨规范名**」，候选池大得多，放松会更容易踩到不支持的。
        // 路由侧仍会按实际请求再过滤一次（见 `requestHasImage`），故这里是双保险。
        supportsImage: virtuals.length > 0
          && virtuals.every((v) => v.supportsImage),
        providerName: '聚合（跨渠道）',
        realm: '*',
      })
      for (const v of virtuals) {
        data.push({
          id: `${AGGREGATE_PROVIDER_ID}/${v.key}`,
          object: 'model',
          owned_by: AGGREGATE_PROVIDER_ID,
          // ⚠️ 兜底到 key：万一某条目 name 为空，也不该给一个空单元格
          name: v.name || v.key,
          priceFactor: cheapestOf(v.candidates),
          // ⚠️ 用 `VirtualModel.supportsImage`（已按「全部候选都支持」的
          // 保守口径算好），不要在这里再各算一遍 —— 两处判据分叉必然
          // 出现「目录说支持、实际却随机失败」。
          supportsImage: v.supportsImage,
          providerName: '聚合（跨渠道）',
          realm: '*',
        })
      }
    } catch (error) {
      errors.push({
        provider: AGGREGATE_PROVIDER_ID,
        error: error instanceof Error ? error.message : String(error),
      })
    }

    if (data.length === 0 && errors.length === 0) {
      return jsonError(
        503,
        '没有任何可用账号（请先在面板登录或导入凭据）',
        'no_available_account',
      )
    }
    // ⚠️ **模型列表白名单**（用户 2026-11-13 要求）：别的软件拉取 `/v1/models`
    // 时只能看到基准测试前 10 名 + aggregate，剩下的不列出。
    // ⚠️ 只过滤**目录**：直接调白名单外模型的聊天请求**不拦**（用户明确要求），
    // 它们仍能调通 —— 白名单只在这里用，绝不进聊天路由。
    // ⚠️ 放在「没有任何可用账号」503 判据**之后**：账号存在、只是模型都不在
    // 白名单里时，返回空列表才是实话，报 503 会误导成「没账号」。
    // ⚠️ 白名单不是死的（用户 2026-11-27 要求）：buddy / loomy 这两家走精选
    // 白名单；其它上游（DeepSeek 官方等）拉取到的模型自动进目录——拉取之后
    // 能用的就是白名单，不用再手动往白名单里加。aggregate 内部路由不自动进。
    const listed = data.filter((m) => {
      const id = String(m.id)
      if (MODEL_LIST_ALLOWLIST.has(id)) return true
      const providerId = id.split('/')[0]
      return providerId !== 'buddy' && providerId !== 'loomy' && providerId !== 'aggregate'
    })
    // ⚠️ 子密钥要**过滤模型目录**：只留它被允许的。
    // 不过滤的话用户能看到 100 个模型、挑一个、然后被 403 ——
    // 「看得见但用不了」比「看不见」更让人困惑。
    // 主密钥（`v1Auth.kind === 'admin'`）不过滤。
    const visible = v1Auth?.kind === 'subkey'
      ? listed.filter((m) => modelAllowed(String(m.id), v1Auth.record.limits.models))
      : listed
    return json({
      object: 'list',
      data: visible,
      ...(errors.length === 0 ? {} : { errors }),
      disabledCount: disabledTotal,
    })
  }

  // ── 余额查询（供 RikkaHub 等客户端默认读余额） ──
  //
  // ⚠️ 口径见 `src/gateway/credits.ts`（与 AGENTS.md §9.1b ⑩ 同步）：
  // `total_available` 是该 realm 内有余额能力账号的上游剩余积分之和
  // （与 `/admin/packages` 同一数据源、同一段串行查询），
  // `total_usage` 是调用子密钥本窗口的用量 —— 两者单位与归属都不同，
  // **不可相减**；上游只给 remain，不给授信总额与已用，故不编这两个数。
  // 鉴权走 `guardV1`（子密钥 Bearer / `x-api-key`，管理员主密钥也可查）；
  // 本次查询本身计 1 个请求（与 `/v1/models` 同款），
  // 但记账是异步的，`total_usage` 可能滞后本次这 1 个请求。
  // 面板不改：面板继续用 `/admin/packages`，本接口只服务外部客户端。
  if (path === '/v1/credits' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    const accounts = await fetchRealmBalances(env, realm)
    // 子密钥的用量存在 `cn` 分片（`authz.ts` 的 `keyPool` 同款取法）；
    // 管理员主密钥没有用量窗口，`total_usage` / `key_remaining` 为 null。
    let keyUsage: ApiKeyUsage | null = null
    let keyLimits: ApiKeyLimits | null = null
    if (guard.key !== undefined) {
      keyLimits = guard.key.record.limits
      try {
        keyUsage = await env.pool.getApiKeyUsage(
          guard.key.record.id,
        )
      } catch {
        // 用量读不到不该让余额查询整体失败：用量置空，只返回上游余额。
        keyUsage = null
        keyLimits = null
      }
    }
    // ⚠️ 今日按模型聚合：失败时为 `null`，不让一次用量读取失败
    // 把整个余额查询拖垮（见 `gateway/credits.ts` 的字段说明）。
    let usageTodayByModel: CreditsUsageByModel[] | null = null
    try {
      const today = await env.pool.usageSummary(1)
      usageTodayByModel = today.byModel
    } catch {
      usageTodayByModel = null
    }
    return json(buildCreditsResponse({ realm, accounts, keyUsage, keyLimits, now: Date.now(), usageTodayByModel }))
  }

  // ── 密钥归属人自改预算（gw.41） ──
  //
  // 认证：子密钥自己（`guardV1`）。主密钥调本接口没有意义（主密钥不限额），
  // 直接 400。只能改**自己**的 `maxRequests` / `maxTokens` / `windowHours`；
  // 模型、IP、分组、直连账号仍是管理员专属（改那些走 `/admin/apikeys/update`）。
  // 改动记审计日志（`appendLog`，管理员可在 `/admin/logs` 里看到），
  // 且只放行「改预算」这一件事 —— 归属人不能借此改自己的模型白名单
  // 或给自己提分组（那是 `keyCanManageKeys` 的管理员能力，不是本接口）。
  if (path === '/v1/keys/self/budget' && request.method === 'POST') {
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    if (guard.key === undefined) {
      return jsonError(400, '主密钥没有预算可改（主密钥不限额）', 'invalid_request_error')
    }
    const record = guard.key.record
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
    const num = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined
    const maxRequests = num(body.maxRequests)
    const maxTokens = num(body.maxTokens)
    const windowHours = num(body.windowHours)
    if (maxRequests === undefined && maxTokens === undefined && windowHours === undefined) {
      return jsonError(400, '至少传一个：maxRequests / maxTokens / windowHours（非负数）', 'invalid_request_error')
    }
    const limits = normalizeApiKeyLimits({
      ...record.limits,
      ...(maxRequests !== undefined ? { maxRequests } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(windowHours !== undefined ? { windowHours } : {}),
    })
    const updated = await env.pool.updateApiKey(record.id, { limits })
    if (updated === undefined) return jsonError(404, '找不到这把 API Key', 'not_found')
    void env.pool
      .appendLog({
        at: Date.now(),
        kind: 'key_budget_self_edit',
        keyId: record.id,
        keyPrefix: record.prefix,
        message: `子密钥 ${record.prefix} 的归属人自改预算：maxRequests=${limits.maxRequests} maxTokens=${limits.maxTokens} windowHours=${limits.windowHours}`,
      })
      .catch(() => {})
    const usage = await env.pool.getApiKeyUsage(record.id)
    return json({ ok: true, record: toApiKeyView(updated, usage) })
  }

  // ── OpenAI 兼容：对话（**流式 SSE 透传**） ──
  if (path === '/v1/chat/completions' && request.method === 'POST') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    // ⚠️ 子密钥必须在**这里**鉴权：模型白名单要从请求体读 model，
    // 而请求体只能读一次（读两遍会报 Body already used）。
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    // gw.59/gw.62：精确匹配缓存（默认关；开时只缓存非流式成功响应）。
    // 命中仍计 1 个请求（`countUse` 已在守卫里占过名额），token 按 0 记。
    if (isExactCacheEnabled(env)) {
      const hit = await exactCacheHitResponse(request, env, realm)
      if (hit !== undefined) return hit.response
    }
    const result = await handleChatCompletions(request, env, realm, ctx, guard.key)
    // ⚠️ 流式响应必须**原样返回** —— 不要在这里包装或缓冲，
    // 那会破坏逐字输出并可能超出 CPU 预算。
    if (isExactCacheEnabled(env)) {
      return await exactCacheStoreResponse(request, env, realm, result.response)
    }
    return result.response
  }

  // ── OpenAI **Responses API**（新一代客户端：Codex CLI 等） ──
  //
  // ⚠️ **与 `/v1/chat/completions` 并存**，不做「格式开关」：
  // 客户端用哪套协议由它自己请求的 URL 决定。做成互斥开关只会让
  // 「另一个协议的客户端在切换后突然失效」，而网关这边没有任何互斥的理由 ——
  // 两者共用同一份 provider 路由、账号池与图片入站。
  // 依据：参考实现 `openai-gateway/responses.ts:12-16`。
  if (path === '/v1/responses' && request.method === 'POST') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    // 同 Chat 路径：子密钥鉴权与模型白名单都在 `guardV1` 里收口。
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    const result = await handleResponses(request, env, realm, ctx, guard.key)
    // 同 Chat 路径：流式响应**原样返回**，不在这里包装或缓冲。
    return result.response
  }

  // ── Anthropic Messages API（Claude Code 桌面端等） ──
  //
  // ⚠️ **与 `/v1/chat/completions`、`/v1/responses` 并存**，不做「格式开关」：
  // 客户端用哪套协议由它自己请求的 URL 决定。做成互斥开关只会让
  // 「另一个协议的客户端在切换后突然失效」，而网关这边没有任何互斥的理由 ——
  // 三者共用同一份 provider 路由、账号池与图片入站。
  // 模型名映射（`claude-sonnet-4-5` → 池内真实模型）在
  // `gateway/anthropic-messages.ts` 的 `resolveAnthropicModel` 里做，
  // 鉴权白名单看的是客户端发来的原始模型名（见 `guardV1`）。
  if (path === '/v1/messages' && request.method === 'POST') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    // 同 Chat 路径：子密钥鉴权与模型白名单都在 `guardV1` 里收口。
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    const result = await handleAnthropicMessages(request, env, realm, ctx, guard.key)
    // 同 Chat 路径：流式响应**原样返回**，不在这里包装或缓冲。
    return result.response
  }

  // ── Gemini API（gw.132 四协议转换、gw.117 订阅转标准接口） ──
  //
  // ⚠️ **与 `/v1/chat/completions`、`/v1/responses`、`/v1/messages` 并存**，
  // 不做「格式开关」：客户端用哪套协议由它自己请求的 URL 决定。
  // 模型名在路径里（`models/<model>:generateContent`），白名单判定按
  // 路径里的原始模型名做（`guardV1` 的 `modelOverride`），映射在
  // `gateway/gemini-protocol.ts` 的 `resolveGeminiModel` 里做。
  if (path.startsWith('/v1beta/models/') && request.method === 'POST'
    && (path.endsWith(':generateContent') || path.endsWith(':streamGenerateContent'))) {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const stream = path.endsWith(':streamGenerateContent')
    const actionSuffix = stream ? ':streamGenerateContent' : ':generateContent'
    const modelSegment = path.slice('/v1beta/models/'.length, path.length - actionSuffix.length)
    // 路径里的模型名可能含 `/`（如 `models/buddy/deepseek-v4.1-flash`）：
    // 这里整段都是模型名（`:generateContent` 后缀已剥掉）。
    const requestedModel = decodeURIComponent(modelSegment)
    if (requestedModel === '') {
      return json({ error: { message: '模型名必填（路径里写 models/<model>:generateContent）', type: 'invalid_request_error' } }, 400)
    }
    const guard = await guardV1(request, env, v1Auth, requestedModel)
    if (guard.denied !== undefined) return guard.denied
    const result = await handleGeminiGenerate(request, env, realm, ctx, guard.key, requestedModel, stream)
    return result.response
  }

  // ── OpenAI 兼容：生图（Replicate / Flux，见 `gateway/media.ts`） ──
  //
  // ⚠️ 与对话路径同款鉴权：子密钥鉴权与模型白名单在 `guardV1` 里收口
  //（`peekModel` 从请求体读 `model`，白名单外的模型直接 403）。
  // `model` 前缀分流：`replicate/…` → Replicate（同步生图）；
  // `flux/…` → Flux（fal / BFL / OpenAI 兼容）；裸模型名默认走 Replicate。
  if (path === '/v1/images/generations' && request.method === 'POST') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    // 分组硬隔离：子密钥的 group 传进去选号（主密钥时为空串 = 不分组）。
    const subGroup = guard.key?.record.limits.group ?? ''
    const subAccounts = guard.key?.record.limits.accounts ?? []
    const result = await handleImageGenerations(request, env, realm, ctx, subGroup, subAccounts)
    return result.response
  }

  // ── 异步图片任务（gw.129/gw.130，只认主密钥或子密钥，与同步生图同口径） ──
  //
  // ⚠️ 路径特意不用 `/v1/images/tasks`：那条是 MJ 任务通道（见下），
  // 占了提交与轮询；异步生图走独立的 `/v1/images/async-tasks`，
  // 绝不遮挡现有路由。
  // - `POST /v1/images/async-tasks`：提交，立刻回 202 + 任务号（`{id, status}`），
  //   生成在 `ctx.waitUntil` 里跑（同步生图同一套选号/记账/换号闭环，
  //   只是不占着连接等）；没 `ctx` 时以后台 promise 跑（FC 下可能被回收，
  //   任务会停在 running，调用方应重新提交）。
  // - `GET /v1/images/async-tasks/:id`：轮询。`outputs` 里每张图的 `ext`/`mime`
  //   以实际返回为准（gw.130：有字节用魔数，没字节从 URL 后缀推断；
  //   格式不符只标 `formatMismatch: true`，不重试、不报错、照常计费）。
  // 鉴权与分组/直连账号与同步接口同口径（`guardV1` + 子密钥的
  // `group` / `accounts` 原样传进去）；提交本身计 1 个请求（与 `/v1/models` 同款）。
  if (path === '/v1/images/async-tasks' && request.method === 'POST') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    let rawBody: unknown
    try {
      rawBody = await request.clone().json()
    } catch {
      return jsonError(400, '请求体必须是合法 JSON', 'invalid_request_error')
    }
    let parsed: { provider: string; model: string; prompt: string; size: string; n: number }
    try {
      parsed = parseImageBody(rawBody)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return jsonError(400, message, 'invalid_request_error')
    }
    const requestedFormat =
      typeof (rawBody as Record<string, unknown>).response_format === 'string'
        ? ((rawBody as Record<string, unknown>).response_format as string)
        : ''
    const task = submitImageTask({
      provider: parsed.provider,
      model: parsed.model,
      prompt: parsed.prompt,
      size: parsed.size,
      n: parsed.n,
      requestedFormat,
    })
    const subGroup = guard.key?.record.limits.group ?? ''
    const subAccounts = guard.key?.record.limits.accounts ?? []
    // 后台执行：合成一个同步生图请求，走同一套闭环。
    const run = (async (): Promise<void> => {
      markImageTaskRunning(task.id)
      const innerRequest = new Request(new URL('/v1/images/generations', request.url), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(rawBody),
      })
      try {
        const result = await handleImageGenerations(innerRequest, env, realm, ctx, subGroup, subAccounts)
        if (!result.response.ok) {
          const text = await result.response.text().catch(() => '')
          let message = text
          try {
            const parsedError = JSON.parse(text) as { error?: { message?: unknown } }
            if (typeof parsedError.error?.message === 'string') message = parsedError.error.message
          } catch {
            // 非 JSON：保留原文
          }
          failImageTask(task.id, message || `生图返回 HTTP ${result.response.status}`)
          return
        }
        const data = (await result.response.json().catch(() => undefined)) as
          | { data?: Array<{ url?: unknown }> }
          | undefined
        const urls = (data?.data ?? [])
          .map((d) => (typeof d.url === 'string' ? d.url : ''))
          .filter((u) => u !== '')
        completeImageTask(task.id, urls)
      } catch (error) {
        failImageTask(task.id, error instanceof Error ? error.message : String(error))
      }
    })()
    if (ctx !== undefined) ctx.waitUntil(run.catch(() => {}))
    else void run.catch(() => {})
    return json({ id: task.id, status: task.status, model: `${task.provider}/${task.model}`, created_at: Math.floor(task.createdAt / 1000) }, 202)
  }

  if (path.startsWith('/v1/images/async-tasks/') && request.method === 'GET') {
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    const id = decodeURIComponent(path.slice('/v1/images/async-tasks/'.length))
    const task = id === '' ? undefined : getImageTask(id)
    if (task === undefined) return jsonError(404, `找不到任务「${id}」`, 'not_found')
    return json({ ...task })
  }

  // ── MJ 生图任务（第三方中转，见 `src/gateway/tasks.ts`） ──
  //
  // ⚠️ 与生图同步接口同款鉴权：`guardV1`（子密钥 Bearer / x-api-key，
  // 管理员主密钥也可调）；提交只计 1 个请求（与 `/v1/models` 同款），
  // 任务本身的用量由任务网关按次记（input/output 记 0，没有 token 数）。
  // Midjourney 没有官方 API，上游地址/KEY 都要郝爷自己导入。
  if (path === '/v1/images/tasks' && request.method === 'POST') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    // 分组硬隔离：子密钥的 group 传进去选号（主密钥时为空串 = 不分组）。
    const subGroup = guard.key?.record.limits.group ?? ''
    const subAccounts = guard.key?.record.limits.accounts ?? []
    const result = await handleMjSubmit(request, env, realm, ctx, subGroup, subAccounts)
    return result.response
  }
  if (path.startsWith('/v1/images/tasks/') && request.method === 'GET') {
    const taskId = path.slice('/v1/images/tasks/'.length)
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    const result = await handleMjPoll(env, taskId)
    return result.response
  }

  // ── 链接提视频（自研解析，不调任何第三方解析站） ──
  //
  // ⚠️ 与对话路径同款鉴权：`guardV1`（子密钥 Bearer / x-api-key，
  // 管理员主密钥也可调）；请求体里没有 model 字段，白名单检查自动跳过，
  // 只计 1 个请求（与 `/v1/models` 同款）。
  // 直链有时效（抖音约 5 分钟），解析完必须立刻下载，绝不存下来以后用。
  if (path === '/v1/extract' && request.method === 'POST') {
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    // gw.95：公开凭据只走集中解析（`resolvePublicCred`），不直接读 env。
    const result = await handleExtract(request, resolvePublicCred('YOUTUBE_API_KEY', env))
    return result.response
  }

  // ── 语音转文字（百炼 qwen3-asr-flash，见 `src/gateway/stt.ts`） ──
  //
  // ⚠️ 与 `/v1/extract` 同款鉴权：`guardV1`（子密钥 Bearer / x-api-key，
  // 管理员主密钥也可调）；请求体是原始 WAV 音频字节，没有 model 字段，
  // 白名单检查自动跳过，只计 1 个请求（与 `/v1/models` 同款）。
  // 面板先在前端把录音转成 16kHz 单声道 16-bit PCM WAV（≤60 秒）。
  if (path === '/v1/stt' && request.method === 'POST') {
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    const result = await handleStt(request, env)
    return result.response
  }

  // ── 文字转语音（目前只接 OpenAI TTS，见 `src/gateway/tts.ts`） ──
  //
  // ⚠️ 与 `/v1/stt` 同款鉴权：`guardV1`；请求体是 JSON（`{model, input, voice, response_format}`），
  // 白名单检查按 `model` 走（`openai/tts-1` / 裸 `tts-1`）；音频字节原样回传，
  // 不要在这里包装或缓冲。
  if (path === '/v1/audio/speech' && request.method === 'POST') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    // 分组硬隔离：子密钥的 group 传进去选号（主密钥时为空串 = 不分组）。
    const subGroup = guard.key?.record.limits.group ?? ''
    const subAccounts = guard.key?.record.limits.accounts ?? []
    const result = await handleTts(request, env, realm, ctx, subGroup, subAccounts)
    return result.response
  }

  // ── 向量（C 批）：embeddings / rerank ──
  //
  // ⚠️ 与对话路径同款鉴权：`guardV1`（子密钥 Bearer / x-api-key，
  // 管理员主密钥也可调）；`model` 前缀定供应商（embeddings 缺省
  // openai，rerank 缺省 openai-compatible）；上游没有该接口时如实报
  // 501，绝不伪造向量或排序结果（见 `gateway/vector.ts`）。
  if (path === '/v1/embeddings' && request.method === 'POST') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    // 分组硬隔离：子密钥的 group 传进去选号（主密钥时为空串 = 不分组）。
    const subGroup = guard.key?.record.limits.group ?? ''
    const subAccounts = guard.key?.record.limits.accounts ?? []
    const result = await handleEmbeddings(request, env, realm, ctx, subGroup, subAccounts)
    return result.response
  }
  if (path === '/v1/rerank' && request.method === 'POST') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    // 分组硬隔离：子密钥的 group 传进去选号（主密钥时为空串 = 不分组）。
    const subGroup = guard.key?.record.limits.group ?? ''
    const subAccounts = guard.key?.record.limits.accounts ?? []
    const result = await handleRerank(request, env, realm, ctx, subGroup, subAccounts)
    return result.response
  }

  // ── 实时语音（C 批）：Realtime 透传骨架 ──
  //
  // ⚠️ `GET /v1/realtime`（WebSocket 升级）目前只是骨架：路由存在、
  // 鉴权走网关 API Key，但收到升级请求时明确报 501（FC 上长连接可能
  // 受限，且入口尚未接 upgrade 事件），不假装已通。
  // `POST /v1/realtime/sessions` 是已实现的 HTTP 转发：创建会话拿
  // client_secret，客户端拿它直连上游 wss（见 `gateway/realtime.ts`）。
  if (path === '/v1/realtime/sessions' && request.method === 'POST') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    // 分组硬隔离：子密钥的 group 传进去选号（主密钥时为空串 = 不分组）。
    const subGroup = guard.key?.record.limits.group ?? ''
    const subAccounts = guard.key?.record.limits.accounts ?? []
    const result = await handleRealtimeSession(request, env, realm, ctx, subGroup, subAccounts)
    return result.response
  }
  if (path === '/v1/realtime') {
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    const result = await handleRealtime(request, env, 'cn', ctx)
    return result.response
  }

  // ── Suno 音乐任务（第三方中转，见 `src/gateway/tasks.ts`） ──
  //
  // ⚠️ 与 MJ 任务同款鉴权与记账口径（`guardV1`；任务用量按次记，
  // input/output 记 0）。Suno 没有官方开放 API，上游地址/KEY 都要郝爷自己导入。
  if (path === '/v1/audio/music' && request.method === 'POST') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    // 分组硬隔离：子密钥的 group 传进去选号（主密钥时为空串 = 不分组）。
    const subGroup = guard.key?.record.limits.group ?? ''
    const subAccounts = guard.key?.record.limits.accounts ?? []
    const result = await handleSunoSubmit(request, env, realm, ctx, subGroup, subAccounts)
    return result.response
  }
  if (path.startsWith('/v1/audio/music/') && request.method === 'GET') {
    const taskId = path.slice('/v1/audio/music/'.length)
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    const result = await handleSunoPoll(env, taskId)
    return result.response
  }

  // ── OpenAI 兼容：生视频（`/v1/videos`） ──
  //
  // 只接 B 批五家生视频任务通道（`gateway/tasks.ts`），按 `model` 前缀分流：
  // `kling/…` / `jimeng/…` / `vidu/…` / `hailuo/…` / `sora/…`。
  // Seedance 已下线（2026-11-24，v48）：带该供应商前缀或裸模型名
  // 不再受理。轮询 / 取片按任务 id 前缀分流（五家是 `kl-/jm-/vd-/hl-/sora-…`），
  // 响应形状都是 OpenAI Videos 形态。
  if (path === '/v1/videos' && request.method === 'POST') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    // 分组硬隔离：子密钥的 group 传进去选号（主密钥时为空串 = 不分组）。
    const subGroup = guard.key?.record.limits.group ?? ''
    const subAccounts = guard.key?.record.limits.accounts ?? []
    const peeked = splitModelName(await peekModel(request), providerIds(), 'kling')
    if ((VIDEO_CHANNEL_PROVIDER_IDS as readonly string[]).includes(peeked.provider)) {
      const result = await handleVideoChannelSubmit(request, env, realm, peeked.provider, ctx, subGroup, subAccounts)
      return result.response
    }
    return jsonError(400, '生视频目前只接 kling/jimeng/vidu/hailuo/sora 五家，请用 `kling/…` 这类带供应商前缀的模型名', 'video_provider_unsupported')
  }

  // ── OpenAI 兼容：生视频轮询 / 取片 ──
  if (path.startsWith('/v1/videos/') && request.method === 'GET') {
    const rest = path.slice('/v1/videos/'.length)
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    if (rest.endsWith('/content')) {
      const taskId = rest.slice(0, -'/content'.length)
      if (isVideoChannelTaskId(taskId)) {
        const result = await handleVideoChannelContent(env, taskId)
        return result.response
      }
      return jsonError(404, '视频任务不存在或已过期（任务只保留 24 小时）', 'task_not_found')
    }
    if (isVideoChannelTaskId(rest)) {
      const result = await handleVideoChannelPoll(env, rest)
      return result.response
    }
    return jsonError(404, '视频任务不存在或已过期（任务只保留 24 小时）', 'task_not_found')
  }

  // ── 火山方舟 Ark 兼容：生视频任务创建 ──
  //
  // ⚠️ Seedance 已下线（2026-11-24，v48）：Ark 生视频不再受理，
  // 请走 `/v1/videos` + kling/jimeng/vidu/hailuo/sora 五家。
  // 鉴权同样走 `guardV1`（见 `isV1` 的注释：这条路径被视同 `/v1/*`）。
  if (path === '/api/v3/contents/generations/tasks' && request.method === 'POST') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    // 分组硬隔离：子密钥的 group 传进去选号（主密钥时为空串 = 不分组）。
    const subGroup = guard.key?.record.limits.group ?? ''
    const subAccounts = guard.key?.record.limits.accounts ?? []
    return jsonError(400, '火山方舟 Ark 生视频已下线，请走 /v1/videos + kling/jimeng/vidu/hailuo/sora', 'video_provider_unsupported')
  }

  // ── 火山方舟 Ark 兼容：生视频任务轮询 ──
  if (path.startsWith('/api/v3/contents/generations/tasks/') && request.method === 'GET') {
    const taskId = path.slice('/api/v3/contents/generations/tasks/'.length)
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    return jsonError(404, '视频任务不存在或已过期（任务只保留 24 小时）', 'task_not_found')
  }

  return json({ error: { message: 'not found', path } }, 404)
}

/**
 * 把一次运行入队（`next_step_at = now`，watch dog 在 5 分钟内捡起执行）。
 *
 * ⚠️ 这里**不等待任务完成** —— 只做入队，立刻返回。
 * 实际执行发生在 `src/fc/task-runner.ts` 的 `runTask` 睡眠循环里（每次一步）。
 */
async function startRun(
  env: Env,
  input: {
    uid: string
    nickname: string
    realm: string
    accessToken: string
    plan: 'daily' | 'growth'
  },
): Promise<{ ok: boolean; queued: number; note?: string }> {
  const steps: TaskStep[] = planByName(input.plan)
  const context: RunContext = {
    uid: input.uid,
    nickname: input.nickname,
    realm: input.realm,
    accessToken: input.accessToken,
  }
  const stub = env.tasks
  await stub.start(input.uid, steps, context, Date.now())
  return {
    ok: true,
    queued: steps.length,
    note: input.accessToken === '' ? '未提供 accessToken，需要凭据的动作会失败（凭据存储见第 4 步）' : undefined,
  }
}

/**
 * 任务时点表（UTC+8）。
 *
 * ⚠️ **为什么时点在代码里而不是 cron 表达式里**：定时触发器只有 **1 条**
 * （每 5 分钟），因此用「每 5 分钟唤醒 + 按 UTC+8 小时分发」的形态。
 *
 * 时点沿用 Go 侧默认（`scheduler.go`）：签到 9/21、活跃上报 10。
 * 改时点只改这张表，**不需要改触发器配置**。
 */
const SCHEDULE_UTC8: Record<number, 'daily' | 'growth'> = {
  9: 'daily', // 签到
  10: 'growth', // 活跃上报 / 任务扫描
  21: 'daily', // 签到（第二趟）
}

/** 取当前 UTC+8 小时。用固定偏移，不依赖 `Intl`/本机时区（Workers 恒 UTC）。 */
function hourUtc8(now: number): number {
  const CST_OFFSET = 8 * 60 * 60 * 1000
  return new Date(now + CST_OFFSET).getUTCHours()
}

/** 取当前 UTC+8 分钟（cron 每 30 分钟跑一次，任务分发只在整点跑，见 scheduled()）。 */
function minuteUtc8(now: number): number {
  const CST_OFFSET = 8 * 60 * 60 * 1000
  return new Date(now + CST_OFFSET).getUTCMinutes()
}

/**
 * Cron 扇出：**只唤起，不执行**。
 *
 * ⚠️ Free 计划 Cron CPU 只有 10ms（AGENTS.md §8.2.1），故这里只做：
 * 判断时点 → 列账号 → 对每个账号调一次 `start()`（入队 + 排 alarm）→ 立即返回。
 * **任何实际的上游请求都发生在 DO 的 alarm 里。**
 */
/**
 * 提前量：凭据距过期**不足**这个时长就主动续期（1 小时）。
 *
 * ⚠️ 取值对齐参考实现（`src/refresh.ts:1-2` 的 `REFRESH_LEAD_MS = 3_600_000`，
 * 注释写明「对齐真实插件的 `36e5`」）。
 *
 * 为什么是 1 小时而不是更短：本服务的续期载体是**每小时一条 cron**。
 * 若提前量 < 1 小时，就可能出现「这次 cron 看过还没到期、下次 cron 时已过期」
 * 的空档 —— 那正是「动不动就掉登录」。取 1 小时可保证**至少被扫到一次**。
 */
const REFRESH_LEAD_MS = 3_600_000

/**
 * 未知过期时间的账号多久续一次（10 天）。
 *
 * ⚠️ `expiresAt === 0` 的账号拿不到 1 小时提前量（无从判断该不该续）。
 * 旧做法是**永远跳过**它们、只留 401 兜底 —— 但闲置账号撞不到 401，
 * 会在无人察觉时掉登录（用户报「找了个不熟的号登上去，掉了就用不了了」）。
 *
 * 取 10 天：对齐 WorkBuddy-Daily 的「距上次刷新 > 10 天自动刷新」节奏；
 * access token 约 30 天有效，10 天一续足够让链一直转下去，
 * 又不会每小时白打上游（每次续期都会轮换 refresh token，过于频繁
 * 只会增加「服务端已轮换、本地没存下新票据」的窗口）。
 */
const UNKNOWN_EXPIRY_REFRESH_INTERVAL_MS = 10 * 24 * 3600_000

/**
 * 把一次续期的结果记到账号上（面板可见），绝不抛错。
 *
 * ⚠️ 续期失败以前只记日志 —— 用户发现不了，直到调用失败才知道掉了。
 * 记到账号上后，面板能直接亮出「续期失败 + 原因」，也就能在
 * 票据彻底死掉之前处理（比如趁还能登录时重新登录）。
 *
 * ⚠️ 先重读账号再写回：扫一遍的时间里，请求路径可能刚更新过
 * 该账号的计数（成功/失败），直接写回扫开始时那份会把别人的更新顶掉。
 */
async function recordRefreshOutcome(
  pool: AccountPool,
  uid: string,
  now: number,
  errorMessage: string | null,
): Promise<void> {
  try {
    const account = await pool.getAccount(uid)
    if (account === undefined) return
    if (errorMessage === null) {
      account.lastRefreshAt = now
      account.lastRefreshError = ''
      account.lastRefreshErrorAt = 0
    } else {
      account.lastRefreshError = errorMessage.slice(0, 200)
      account.lastRefreshErrorAt = now
    }
    await pool.upsertAccount(account, now)
  } catch {
    // 记账失败不能影响主流程（续期本身已完成或已失败）。
  }
}

/**
 * 扫一遍所有账号，把**快过期**的凭据提前续掉。
 *
 * 这是「动不动就掉登录」的根治手段：把「撞到 401 才续期」变成
 * 「过期前就换好」。
 *
 * ⚠️ **只对有 `refresh` 能力的家动手**（`provider.refresh !== undefined`）——
 * 其余家（zcode 静态凭据、opencode 匿名通道、loomy 无端点）**没有可续期的
 * 东西**，硬试只会是「不实承诺」并白打上游。
 *
 * ⚠️ 逐账号 try：单条失败不影响其他账号（一个坏凭据不该让全场不续期）。
 *
 * ⚠️ `expiresAt` 为 0 表示**未知**（不是「已过期」）—— 那是导入凭据时
 * 上游没给过期时间的情形。旧做法是**不拿它去续期**，留待请求路径的 401
 * 兜底；现改为按 10 天节奏续一次（`UNKNOWN_EXPIRY_REFRESH_INTERVAL_MS`），
 * 否则闲置账号永远等不到主动续期，只能在无人察觉时掉登录。
 */
async function refreshExpiringCredentials(env: Env, now: number): Promise<void> {
  for (const realm of ['cn', 'global']) {
    const pool = env.pool
    const accounts = await pool.listAccounts(realm, now)
    for (const account of accounts) {
      // ⚠️ 停用的账号不动它 —— 用户明确说不用了，续期是多余的上游请求。
      if (account.disabled) continue
      const providerId = account.provider ?? DEFAULT_PROVIDER
      const provider = findProvider(providerId)
      // ⚠️ 没有 `refresh` 的家直接跳过（见函数注释的说明）。
      if (provider?.refresh === undefined) continue

      let credential: ProviderCredential | undefined
      try {
        credential = (await pool.getCredential(account.uid)) as ProviderCredential | undefined
      } catch {
        continue
      }
      if (credential === undefined) continue

      const expiresAt = credential.expiresAt
      // 已知过期时间：距过期不足 1 小时才续（避免每小时白打一次上游）。
      // 未知过期时间（0）：按 10 天节奏续一次 —— 否则这类账号永远等不到
      // 主动续期，只能撞 401，而闲置账号撞不到 401，会在无人察觉时掉登录。
      const unknownExpiry = !Number.isFinite(expiresAt) || expiresAt <= 0
      if (unknownExpiry) {
        if (now - (account.lastRefreshAt ?? 0) < UNKNOWN_EXPIRY_REFRESH_INTERVAL_MS) continue
      } else if (expiresAt - now > REFRESH_LEAD_MS) {
        // 还没到「提前量」窗口 ⇒ 不动它（避免每个整点都白打一次上游）。
        continue
      }

      try {
        const fresh = await provider.refresh(credential, AbortSignal.timeout(30_000))
        await pool.putCredential(account.uid, fresh, now)
        await recordRefreshOutcome(pool, account.uid, now, null)
        console.log(
          `[cron] ${providerId} ${account.uid} 主动续期成功`
            + (unknownExpiry
              ? '（过期时间未知，按 10 天节奏续期）'
              : `（原过期于 ${new Date(expiresAt).toISOString()}）`),
        )
      } catch (error) {
        // ⚠️ 如实记原因，不惩罚账号（失败可能是网络抖动，401 兜底仍在）；
        // 但要把失败记到账号上（面板可见），否则用户发现不了。
        const message = error instanceof Error ? error.message : String(error)
        console.error(`[cron] ${providerId} ${account.uid} 主动续期失败：`, message)
        await recordRefreshOutcome(pool, account.uid, now, message)
      }
    }
  }
}

/**
 * QQ 机器人主动说话（群里）：每小时整点跑一次。
 *
 * 对机器人所在的每个群：按时段（白天）、间隔（≥3 小时）、概率（20%）
 * 决定要不要主动说一句话。只在群里，私信不主动。每个群独立判断，
 * 一个群失败不影响其他群。
 *
 * ⚠️ 用户 2026-11-14 决定关掉主动说话（没人说话就别说话，只在有人
 * 说话时回）：`QQ_PROACTIVE_ENABLED` 为 false 时这里直接返回。
 */
async function maybeSendQqProactive(env: Env, now: number, ctx: FcContext): Promise<void> {
  if (!QQ_PROACTIVE_ENABLED) return
  const runtime = buildQqRuntime(env, ctx)
  const config = await runtime.getConfig().catch(() => undefined)
  if (config === undefined || !config.enabled) return
  const groups = await runtime.getQqGroups().catch(() => [] as string[])
  if (groups.length === 0) return
  const hour = hourUtc8(now)
  for (const groupOpenid of groups) {
    try {
      const state = await runtime.getQqProactiveState(groupOpenid).catch(() => ({ lastAt: 0, date: '', count: 0 }) as QqProactiveState)
      // 主动说话也要看机器人上次在这个群说话的时间（记忆里的 lastReplyAt）：
      // 刚回完人就别马上自己冒出来（ai-bot-groupmate 踩过的坑）。记忆读不到
      // 就按 0 走（旧行为），不让一次读失败堵住主动说话。
      const memory = await runtime.getMemory(groupOpenid).catch(() => undefined)
      const lastReplyAt = memory?.lastReplyAt ?? 0
      if (!shouldSendQqProactive(hour, state, now, undefined, lastReplyAt)) continue
      await sendQqGroupProactive(groupOpenid, runtime, now)
      console.log(`[cron] QQ 主动说话：群 ${groupOpenid} 已发送`)
    } catch (error) {
      console.error(`[cron] QQ 主动说话失败（群 ${groupOpenid}）：`, error instanceof Error ? error.message : String(error))
    }
  }
}

/**
 * 定时任务总入口（FC 定时触发器每 5 分钟调一次，见 `src/fc/handler.ts`）。
 *
 * 原 CF 版是 Worker 的 `scheduled(event, env, ctx)`；FC 版是普通函数，
 * 由定时触发器调（续期 + QQ 主动说话 + 任务扇出），再由同一轮触发里的
 * watch dog 把到期的任务运行捡起来执行（`src/fc/task-runner.ts`）。
 *
 * ⚠️ `cronLabel` 只用于日志（FC 定时事件里没有 `event.cron` 字段，
 * 只有 `triggerName` / `triggerTime`）。
 */
export async function runScheduledJobs(env: Env, now: number, cronLabel: string, ctx: FcContext): Promise<void> {

  // ⚠️ **主动续期扫一遍（每个整点都做，与是否有任务时点无关）。**
  //
  // ## 🔴 为什么必须主动续期（用户报「其它账号的稳定性能不能提升一下，
  //    动不动就掉登录」）
  //
  // 在此之前，本项目的续期**只有一条路径**：网关收到 401/403 时**才**续期。
  // 那意味着**每一次凭据过期，都必然先失败一批请求** —— 用户看到的就是
  // 「动不动就掉登录」，而且掉的时候是**硬失败**（要等客户端重试才恢复）。
  //
  // ⚠️ 参考实现为此专门有 `refresh-scheduler.ts`，并在 `refresh.ts:1` 写明：
  // > 在凭据过期前**提前 1 小时**触发刷新（对齐真实插件的 `36e5`）。
  //
  // 本服务的 cron 恰好是**每小时一条**，天然就是这个「提前量」的载体 ——
  // 故在这里扫一遍：**快过期的就提前换掉**，让 401 不再发生。
  //
  // ⚠️ 扫到失败**不抛**：一条 cron 不能因为某个账号续期失败就整体不跑
  //（那会让任务分发也一起停掉）。逐账号 try，如实记日志。
  try {
    await refreshExpiringCredentials(env, now)
  } catch (error) {
    console.error('[cron] 主动续期整体失败：', error instanceof Error ? error.message : String(error))
  }

  // QQ 机器人主动说话（群里）：每 5 分钟跑一次，每个群按概率决定
  // 要不要说一句话。失败只记日志，不影响后面的任务分发。
  try {
    await maybeSendQqProactive(env, now, ctx)
  } catch (error) {
    console.error('[cron] QQ 主动说话整体失败：', error instanceof Error ? error.message : String(error))
  }

  // BTC 盯盘：每次触发（每 5 分钟）都查一次现价（失败只记 lastError，
  // 等下个 5 分钟再试；checkBtcWatch 内部已 catch，失败不影响任务分发）。
  try {
    await checkBtcWatch(env.pool, now)
  } catch (error) {
    console.error('[cron] BTC 盯盘失败：', error instanceof Error ? error.message : String(error))
  }

  // 买卖信号（BTC + NVDA）：每次触发（每 5 分钟）都查一次现价与 5m K 线
  // （失败只记 lastError/candleError，等下个 5 分钟再试；checkSignals
  // 内部已 catch，从不抛错，失败不影响任务分发）。
  try {
    await checkSignals(env.pool, now)
  } catch (error) {
    console.error('[cron] 买卖信号失败：', error instanceof Error ? error.message : String(error))
  }

  // gw.33：主动探活（默认关；`PROBE_ENABLED=1` 时每轮跑一轮）。
  // 探活是只读探针（不续期、不改凭据），失败只记日志、不影响后面的任务分发
  // （与续期 / QQ / BTC 同款纪律）。
  if (parseEnabled(env.PROBE_ENABLED, false)) {
    try {
      const probed = await runProbeRound(env)
      const cooled = probed.probe.filter((p) => p.cooledUntil > Date.now()).length
      console.log(`[cron] 主动探活完成：${probed.providers.length} 家供应商，${probed.probe.length} 个账号，${cooled} 个在冷却`)
    } catch (error) {
      console.error('[cron] 主动探活失败：', error instanceof Error ? error.message : String(error))
    }
  }

  // ⚠️ 任务分发只在整点跑：cron 每 5 分钟触发一次，半点那次不分发，
  // 否则 9/10/21 点的任务会在同一小时里重复入队多次。
  if (minuteUtc8(now) !== 0) {
    console.log(`[cron] ${cronLabel} 半点触发，只做续期 + QQ 主动说话，不分发任务`)
    return
  }

  const hour = hourUtc8(now)
  const plan = SCHEDULE_UTC8[hour]

  // 非任务时点：**续期已经做过了**，这里再返回。
  // ⚠️ 注意：续期在 return **之前** —— 这正是「非任务时点也保持登录态」的关键。
  if (plan === undefined) {
    console.log(`[cron] ${cronLabel} UTC+8 ${hour} 时点无任务，已做完续期扫描`)
    return
  }

  const realm = 'cn'
  const stub = env.pool
  const accounts = await stub.listAccounts(realm, now)

  console.log(`[cron] ${cronLabel} UTC+8 ${hour} 时点 → plan=${plan}，扇出 ${accounts.length} 个账号`)

  for (const account of accounts) {
    if (account.disabled) continue
    try {
      await startRun(env, {
        uid: account.uid,
        nickname: account.nickname,
        realm: account.realm,
        accessToken: '',
        plan,
      })
    } catch (error) {
      // 单个账号失败不影响其他账号；如实记录原因（不静默）
      console.error(`[cron] 账号 ${account.uid} 入队失败：`, error instanceof Error ? error.message : String(error))
    }
  }
}

// FC 入口在 `src/fc/handler.ts`（Web 函数调 `handle`，定时触发器调 `runScheduledJobs`）。
// 这里不再 `export default { fetch, scheduled }`（那是 Worker 的形态）。
export { handle, cliChatHeaders, resolveUpstream }
