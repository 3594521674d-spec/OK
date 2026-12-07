/**
 * 生图的网关编排：**选号 → 提交 → 记账 → 失败换号**。
 *
 * 只接 Replicate / Flux 两家同步生图（豆包 Seedream/Seedance 已下线，
 * 2026-11-24，v48）。生视频只走 B 批五家任务通道（见 `gateway/tasks.ts`），
 * 不在本文件。
 *
 * ## 与对话路径的关系
 *
 * 复用同一套闭环（见 `server.ts` 文件头），只是转发目标换成
 * 各家的 `generate*Image`（Replicate：`Prefer: wait` + 轮询兜底；
 * Flux：按凭据形态分流 fal / BFL / OpenAI 兼容）。
 * - 选号：`pool.pick({ provider, model })`，多个同家账号自动分摊；
 * - 记账：成功后记一条用量记录（token 记 0 —— 生图没有 token，
 *   用量视图只按「次」统计）；
 * - 换号：登录失效（401）落熔断、额度不足（429）换号，
 *   最多换 3 个号（`MAX_ROTATE`，与对话同口径）。
 *
 * ## 端点
 *
 * - `POST /v1/images/generations`（OpenAI Images，同步返回 URL）。
 *
 * ## 失败必须显式
 *
 * 没导入账号、账号冷却，三种「没有可用账号」的原因各自有不同的文案与状态码，
 * 绝不笼统报「没有可用账号」—— 用户看到后不知道该导入还是等明天。
 */

import { type Env } from '../env.js'
import type { FcContext } from '../fc/context.js'
import type { AccountPool } from '../pool/account-pool.js'
import { jsonError } from './http.js'
import { MAX_ROTATE } from './limits.js'
import type { GatewayResult } from './server.js'
import { providerIds } from '../providers/index.js'
import { splitModelName, type ProviderCredential } from '../providers/types.js'
import type { AccountState } from '../pool/state.js'
import { ProviderError } from '../providers/types.js'
import {
  FLUX_DEFAULT_MODEL,
  FLUX_PROVIDER_ID,
  generateFluxImage,
} from '../providers/flux.js'
import {
  generateReplicateImage,
  REPLICATE_DEFAULT_MODEL,
  REPLICATE_PROVIDER_ID,
} from '../providers/replicate.js'

/** 接了同步生图的供应商（`POST /v1/images/generations` 按 `model` 前缀分流）。 */
export const IMAGE_GENERATION_PROVIDER_IDS: readonly string[] = ['replicate', 'flux']

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/** 后台记账（有 `ctx` 就托住，没有就放行但不静默吞错）。 */
function bg(ctx: FcContext | undefined, task: Promise<unknown>): void {
  const guarded = task.catch((error: unknown) => {
    console.error('[media] 记账失败：', error instanceof Error ? error.message : String(error))
  })
  if (ctx !== undefined) ctx.waitUntil(guarded)
  else void guarded
}

/** 用户是否在面板关闭了某供应商（关闭 = 彻底关掉，与对话路径同口径）。 */
async function isProviderClosedByUser(env: Env, providerId: string): Promise<boolean> {
  try {
    const pool = env.pool
    const settings = await pool.getProviderSettings()
    return settings.disabled.includes(providerId)
  } catch {
    return false
  }
}

type PoolStub = AccountPool

/** 把一次媒体调用记进用量环（token 记 0，生图没有 token 概念）。
 * `model` 是完整模型名（含 `provider/` 前缀，调用方负责拼好）。 */
function recordMediaUsage(
  pool: PoolStub,
  ctx: FcContext | undefined,
  uid: string,
  model: string,
  ok: boolean,
  ms: number,
  errorKind?: string,
): void {
  bg(
    ctx,
    pool.recordUsage({
      at: Date.now(),
      uid,
      model,
      input: 0,
      output: 0,
      ok,
      ms,
      ...(errorKind === undefined ? {} : { errorKind }),
    }),
  )
}

// ─────────────────────────── 生图 ───────────────────────────

/** 解析生图请求体（OpenAI Images 形状）。异步图片任务提交时也复用同一份校验。 */
export function parseImageBody(rawBody: unknown): { provider: string; model: string; prompt: string; size: string; n: number } {
  if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new ProviderError({ provider: 'replicate', message: '请求体必须是 JSON 对象', httpStatus: 400 })
  }
  const body = rawBody as Record<string, unknown>
  const rawModel = typeof body['model'] === 'string' ? body['model'] : ''
  const routed = splitModelName(rawModel, providerIds(), 'replicate')
  if (!(IMAGE_GENERATION_PROVIDER_IDS as readonly string[]).includes(routed.provider)) {
    throw new ProviderError({
      provider: 'replicate',
      message: `供应商「${routed.provider}」不支持生图（目前只有 Replicate、Flux 接了生图）`,
      httpStatus: 400,
    })
  }
  const defaultModel = routed.provider === REPLICATE_PROVIDER_ID
    ? REPLICATE_DEFAULT_MODEL
    : FLUX_DEFAULT_MODEL
  const model = routed.model === '' ? defaultModel : routed.model
  const prompt = typeof body['prompt'] === 'string' ? body['prompt'].trim() : ''
  if (prompt === '') {
    throw new ProviderError({ provider: 'replicate', message: '生图缺少 prompt（提示词）', httpStatus: 400 })
  }
  const responseFormat = body['response_format']
  if (responseFormat !== undefined && responseFormat !== 'url') {
    throw new ProviderError({
      provider: 'replicate',
      message: '生图仅支持 response_format=url（网关不下载图片转 base64）',
      httpStatus: 400,
    })
  }
  const size = typeof body['size'] === 'string' ? body['size'] : ''
  const nRaw = body['n']
  const n = typeof nRaw === 'number' && Number.isFinite(nRaw) && nRaw > 0 ? Math.floor(nRaw) : 1
  return { provider: routed.provider, model, prompt, size, n }
}

/**
 * 生图通道（Replicate / Flux）的失败处置：
 * - 401 登录失效 → 熔断该号，换号；
 * - 429 额度不足 → 换号；
 * - 400 请求问题 → **不换号**；
 * - 其余 → 只记账，换号重试。
 */
async function punishImageChannelFailure(
  pool: PoolStub,
  uid: string,
  fullModel: string,
  error: unknown,
  ms: number,
  ctx: FcContext | undefined,
): Promise<{ rotate: boolean; status: number; message: string }> {
  const message = error instanceof Error ? error.message : String(error)
  const status = error instanceof ProviderError ? error.httpStatus : 0
  if (error instanceof ProviderError && status === 401) {
    recordMediaUsage(pool, ctx, uid, fullModel, false, ms, 'auth_error')
    await pool.applyFailure({ uid, kind: 'breaker', now: Date.now(), reason: message.slice(0, 200) }).catch(() => {})
    return { rotate: true, status: 502, message }
  }
  if (error instanceof ProviderError && status === 429) {
    recordMediaUsage(pool, ctx, uid, fullModel, false, ms, 'quota_exhausted')
    return { rotate: true, status: 429, message }
  }
  if (error instanceof ProviderError && status === 400) {
    return { rotate: false, status: 400, message }
  }
  recordMediaUsage(pool, ctx, uid, fullModel, false, ms, 'upstream_error')
  return { rotate: true, status: status >= 400 ? status : 502, message }
}

/** realm 自动回退（生图通道版：账号一般在 `cn` 分片，没有就试另一个）。 */
async function resolveImageChannelRealm(env: Env, realm: string, providerId: string): Promise<string> {
  const has = async (r: string): Promise<boolean> => {
    try {
      const accounts = await env.pool.listAccounts(r, Date.now())
      return accounts.some((a: AccountState) => (a.provider ?? 'buddy') === providerId)
    } catch {
      return false
    }
  }
  if (await has(realm)) return realm
  const other = realm === 'cn' ? 'global' : 'cn'
  if (await has(other)) return other
  return realm
}

/**
 * `POST /v1/images/generations` 的 Replicate / Flux 分支（同步返回 URL）。
 *
 * 闭环（选号 → 提交 → 记账 → 失败换号），提交走
 * 各家的 `generate*Image`（Replicate：`Prefer: wait` + 轮询兜底；
 * Flux：按凭据形态分流 fal / BFL / OpenAI 兼容）。
 * 响应形状是 OpenAI Images：`{created, data: [{url}]}`。
 */
async function handleImageChannelGenerations(
  parsed: { provider: string; model: string; prompt: string; size: string; n: number },
  signal: AbortSignal,
  env: Env,
  realm: string,
  ctx?: FcContext,
  /** 分组硬隔离：子密钥的 group，非空时只选同组账号（见 `pool.pick`）。 */
  group = '',
  /** 直连账号白名单：非空时只选表里的账号，优先级高于分组（见 `pool.pick`）。 */
  accounts: string[] = [],
): Promise<GatewayResult> {
  const providerId = parsed.provider
  const fullModel = `${providerId}/${parsed.model}`
  if (await isProviderClosedByUser(env, providerId)) {
    return { response: jsonError(403, `供应商「${providerId}」已被用户关闭（面板里重新启用后可用）`, 'provider_disabled') }
  }
  const activeRealm = await resolveImageChannelRealm(env, realm, providerId)
  const pool = env.pool
  const tried: string[] = []
  let lastError: { status: number; message: string } | undefined

  for (let attempt = 0; attempt <= MAX_ROTATE; attempt += 1) {
    const picked = await pool.pick({ realm: activeRealm, provider: providerId, model: parsed.model, exclude: tried, now: Date.now(), ...(group !== '' ? { group } : {}), ...(accounts.length > 0 ? { accounts } : {}) })
    if (picked === undefined) break
    const credential = (await pool.getCredential(picked.uid)) as ProviderCredential | undefined
    if (credential === undefined) break
    tried.push(picked.uid)
    const startedAt = Date.now()
    try {
      const result = providerId === REPLICATE_PROVIDER_ID
        ? await generateReplicateImage(credential, { model: parsed.model, prompt: parsed.prompt, size: parsed.size, n: parsed.n })
        : await generateFluxImage(credential, { model: parsed.model, prompt: parsed.prompt, size: parsed.size, n: parsed.n })
      bg(ctx, pool.noteSuccess(picked.uid, Date.now()))
      // rp.33: 图片数计入该 Key 的本地限额。
      pool.noteKeyImages(picked.uid, result.urls.length, Date.now())
      recordMediaUsage(pool, ctx, picked.uid, fullModel, true, Date.now() - startedAt)
      return {
        response: json({
          created: Math.floor(Date.now() / 1000),
          data: result.urls.map((url) => ({ url })),
        }),
      }
    } catch (error) {
      // ⚠️ 客户端已断开：不要换号重试（响应已无处可去，重试只会白烧上游额度）。
      if (signal.aborted === true) break
      const handled = await punishImageChannelFailure(pool, picked.uid, fullModel, error, Date.now() - startedAt, ctx)
      lastError = { status: handled.status, message: handled.message }
      if (!handled.rotate) break
    }
  }

  if (lastError !== undefined && lastError.status === 400) {
    return { response: jsonError(400, lastError.message, 'invalid_request_error') }
  }
  let hasAccount = false
  try {
    const accounts = await pool.listAccounts(activeRealm, Date.now())
    hasAccount = accounts.some((a: AccountState) => (a.provider ?? 'buddy') === providerId)
  } catch {
    hasAccount = false
  }
  if (!hasAccount) {
    const hint = providerId === REPLICATE_PROVIDER_ID
      ? '请在面板「供应商」里粘贴 Replicate 的 KEY（replicate.com → API tokens，`r8_` 开头）'
      : '请在面板「供应商」里粘贴 Flux 的 KEY（fal 去 fal.ai → API Keys；BFL 去 api.bfl.ai 申请；OpenAI 兼容形态去那家中转站复制 KEY）'
    return { response: jsonError(503, `还没有导入「${providerId}」账号：${hint}，导入后才能生图`, 'no_image_channel_account') }
  }
  if (lastError !== undefined) {
    return { response: jsonError(lastError.status, lastError.message, 'upstream_error') }
  }
  return { response: jsonError(503, `「${providerId}」账号暂不可用（可能在冷却中或登录已失效），请稍后再试或重新导入`, 'image_channel_unavailable') }
}

/** `POST /v1/images/generations`（OpenAI Images，同步返回 URL）。 */
export async function handleImageGenerations(
  request: Request,
  env: Env,
  realm = 'cn',
  ctx?: FcContext,
  /** 分组硬隔离：子密钥的 group，非空时只选同组账号（见 `pool.pick`）。 */
  group = '',
  /** 直连账号白名单：非空时只选表里的账号，优先级高于分组（见 `pool.pick`）。 */
  accounts: string[] = [],
): Promise<GatewayResult> {
  let rawBody: unknown
  try {
    rawBody = await request.json()
  } catch {
    return { response: jsonError(400, '请求体必须是合法 JSON', 'invalid_request_error') }
  }
  let parsed: { provider: string; model: string; prompt: string; size: string; n: number }
  try {
    parsed = parseImageBody(rawBody)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { response: jsonError(400, message, 'invalid_request_error') }
  }
  return handleImageChannelGenerations(parsed, request.signal, env, realm, ctx, group, accounts)
}
