/**
 * 向量 / 重排网关：**选号 → 转发 → 记账**。
 *
 * ## 端点
 *
 * - `POST /v1/embeddings`（OpenAI Embeddings，同步返回向量）；
 * - `POST /v1/rerank`（重排，OpenAI 兼容形态——注意 OpenAI 自己没有
 *   rerank 端点，本接口是「把各家的 rerank 收到同一个入口」）。
 *
 * ## 与对话路径的关系
 *
 * 复用同一套闭环（见 `server.ts` 文件头）：鉴权走 `guardV1`（子密钥
 * Bearer / x-api-key，管理员主密钥也可调）；选号走账号池
 * （`pool.pick({ provider })`，按 `model` 前缀定供应商）；用量走
 * `pool.recordUsage`（embeddings 按上游回的 `usage.prompt_tokens`
 * 记 input，output 记 0；rerank 没有 token 数，按次记 0）。
 *
 * ## 供应商怎么定
 *
 * `model` 前缀定供应商（`splitModelName`，与对话路径同款）：
 * - embeddings 缺省供应商是 `openai`（裸模型名如
 *   `text-embedding-3-small` 即 `openai/text-embedding-3-small`）；
 * - rerank 缺省供应商是 `openai-compatible`（裸模型名直接透传给那家
 *   中转站）；`siliconflow/BAAI/bge-reranker-v2-m3` 这类前缀则走对应家。
 * 凭据里必须有 Base URL（`extras['baseUrl']`）：直连型官方上游
 * （openai / siliconflow / …）导入时就存了它；openai-compatible
 * 导入时必填它。没有 Base URL 的供应商（WorkBuddy 等账号池家）
 * 在这里会明确报 501，而不是拿凭据去撞一个不存在的端点。
 *
 * ## 各家路径差异（rerank，先说清楚再写代码）
 *
 * | 上游 | 路径 | 请求体 | 备注 |
 * |---|---|---|---|
 * | SiliconFlow / Jina / Voyage | `POST {base}/v1/rerank` | `{model, query, documents, top_n}` | 与本接口同款 |
 * | Cohere 官方 | `POST https://api.cohere.com/v2/rerank` | 同上（`return_documents` 等） | 路径是 `/v2/rerank` 不是 `/v1/rerank` |
 * | OpenAI | —— | —— | **OpenAI 自己没有 rerank 端点**，`openai/…` 前缀调 rerank 会如实报 501 |
 *
 * 本文件只实现 `/v1/rerank` 形态（SiliconFlow / Jina / Voyage /
 * 通用 OpenAI 兼容中转站都认这个）。Cohere 官方要接时，应单开
 * `cohere` 供应商把路径写成 `/v2/rerank`，不要在本文件里按 host
 * 猜路径 —— 猜错路径比报 501 更难排查。
 *
 * ## 失败必须显式
 *
 * 上游没有该接口（404/405/501）时**如实报 501**，绝不伪造向量或
 * 伪造排序结果 —— 假向量比报错更糟（下游拿去建索引，错得悄无声息）。
 * 没导入账号、账号冷却、KEY 失效（上游 401）各自有不同的文案与状态码。
 */

import { type Env } from '../env.js'
import type { FcContext } from '../fc/context.js'
import type { AccountPool } from '../pool/account-pool.js'
import { json, jsonError } from './http.js'
import type { GatewayResult } from './server.js'
import { providerIds } from '../providers/index.js'
import { splitModelName, type ProviderCredential } from '../providers/types.js'
import { ProviderError } from '../providers/types.js'
import { upstreamModelOf } from '../providers/openai-compatible.js'

/** embeddings 缺省供应商（裸模型名回落到它）。 */
export const DEFAULT_EMBEDDINGS_PROVIDER = 'openai'
/** embeddings 缺省模型（客户端不传 `model` 时用它）。 */
export const DEFAULT_EMBEDDINGS_MODEL = 'text-embedding-3-small'
/** rerank 缺省供应商（裸模型名回落到它）。 */
export const DEFAULT_RERANK_PROVIDER = 'openai-compatible'
/** rerank 缺省模型（客户端不传 `model` 时用它；硅基流动上架的常用重排模型）。 */
export const DEFAULT_RERANK_MODEL = 'BAAI/bge-reranker-v2-m3'

/** 上游请求超时（毫秒）：向量/重排都是单次短请求，取 60 秒。 */
export const VECTOR_TIMEOUT_MS = 60_000

/**
 * 没有 Base URL 时的官方默认地址（凭据里没存 Base URL 的老账号用）。
 *
 * ⚠️ 只给「公开的 OpenAI 兼容端点」写默认值；WorkBuddy / 豆包这类
 * 账号池供应商不在这里 —— 它们根本没有这个接口，写了也是错的。
 */
export const VECTOR_DEFAULT_BASE_URLS: Readonly<Record<string, string>> = {
  openai: 'https://api.openai.com/v1',
  siliconflow: 'https://api.siliconflow.cn/v1',
  deepseek: 'https://api.deepseek.com/v1',
  qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  glm: 'https://open.bigmodel.cn/api/paas/v4',
  kimi: 'https://api.moonshot.cn/v1',
  mistral: 'https://api.mistral.ai/v1',
  grok: 'https://api.x.ai/v1',
  perplexity: 'https://api.perplexity.ai',
}

/** 从凭据里读 Base URL（没有返回 `''`，由调用方报 501）。 */
export function vectorBaseUrlOf(credential: ProviderCredential, providerId: string): string {
  const v = credential.extras['baseUrl']
  if (typeof v === 'string' && v !== '') return v
  return VECTOR_DEFAULT_BASE_URLS[providerId] ?? ''
}

/** 拼 `{base}/v1/embeddings`（Base URL 带 `/v1` 就直接加，否则补 `/v1`）。 */
export function embeddingsUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '')
  return base.endsWith('/v1') ? `${base}/embeddings` : `${base}/v1/embeddings`
}

/** 拼 `{base}/v1/rerank`（与 embeddings 同款 `/v1` 处理）。 */
export function rerankUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '')
  return base.endsWith('/v1') ? `${base}/rerank` : `${base}/v1/rerank`
}

/** 用户是否在面板关闭了某供应商（关闭 = 彻底关掉，与对话路径同口径）。 */
async function isProviderClosed(env: Env, providerId: string): Promise<boolean> {
  try {
    const settings = await env.pool.getProviderSettings()
    return settings.disabled.includes(providerId)
  } catch {
    return false
  }
}

/**
 * realm 自动回退（与任务网关同理）：账号一般在 `cn` 分片；若该分片
 * 一个该供应商的号都没有，试另一个分片。
 */
async function resolveVectorRealm(env: Env, realm: string, providerId: string): Promise<string> {
  const has = async (r: string): Promise<boolean> => {
    try {
      const accounts = await env.pool.listAccounts(r, Date.now())
      return accounts.some((a) => (a.provider ?? 'buddy') === providerId)
    } catch {
      return false
    }
  }
  if (await has(realm)) return realm
  const other = realm === 'cn' ? 'global' : 'cn'
  if (await has(other)) return other
  return realm
}

/** 「没有可用账号」的具体原因：`none`（一个号都没导入）或 `cooling`（有号但不可用）。 */
async function vectorAvailability(
  env: Env,
  realm: string,
  providerId: string,
): Promise<'none' | 'cooling'> {
  let accounts: Array<{ provider?: string }> = []
  try {
    accounts = await env.pool.listAccounts(realm, Date.now())
  } catch {
    return 'cooling'
  }
  return accounts.some((a) => (a.provider ?? 'buddy') === providerId) ? 'cooling' : 'none'
}

/** 选一个该供应商的账号并取凭据（无号返回 undefined；凭据缺失也算无号）。 */
async function pickVectorCandidate(
  pool: AccountPool,
  realm: string,
  providerId: string,
  model: string,
  /** 分组硬隔离：子密钥的 group，非空时只选同组账号（见 `pool.pick`）。 */
  group = '',
  /** 直连账号白名单：非空时只选表里的账号，优先级高于分组（见 `pool.pick`）。 */
  accounts: string[] = [],
): Promise<{ uid: string; credential: ProviderCredential } | undefined> {
  const picked = await pool.pick({ realm, provider: providerId, model, exclude: [], now: Date.now(), ...(group !== '' ? { group } : {}), ...(accounts.length > 0 ? { accounts } : {}) })
  if (picked === undefined) return undefined
  const credential = (await pool.getCredential(picked.uid)) as ProviderCredential | undefined
  if (credential === undefined) return undefined
  return { uid: picked.uid, credential }
}

/** 记一笔向量/重排用量（await，失败不拖垮主流程）。 */
async function recordVectorUsage(
  pool: AccountPool,
  uid: string,
  model: string,
  inputTokens: number,
  ok: boolean,
  ms: number,
  errorKind?: string,
): Promise<void> {
  try {
    await pool.recordUsage({
      at: Date.now(),
      uid,
      model,
      input: inputTokens,
      output: 0,
      ok,
      ms,
      ...(errorKind === undefined ? {} : { errorKind }),
    })
  } catch (error) {
    console.error('[vector] 用量记账失败：', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 上游错误 → 网关响应的映射（embeddings 与 rerank 共用）。
 *
 * - 404/405/501：上游没有这个接口 → **501，如实说「上游没有」**，
 *   绝不伪造结果；
 * - 401/403：KEY 问题 → 502 + 鉴权文案（不把网关故障伪装成客户端错误，
 *   与任务网关的 `upstreamStatusOf` 同款口径）；
 * - 其余 → 502。
 */
function upstreamErrorResponse(
  error: unknown,
  kind: 'embeddings' | 'rerank',
  providerId: string,
): { status: number; message: string } {
  const what = kind === 'embeddings' ? 'embeddings' : 'rerank'
  if (error instanceof ProviderError) {
    return { status: error.httpStatus >= 400 ? error.httpStatus : 502, message: error.message }
  }
  if (error instanceof Response) {
    return { status: 502, message: `上游 ${what} 请求失败（HTTP ${error.status}）` }
  }
  const message = error instanceof Error ? error.message : String(error)
  const m = /HTTP (\d+)/.exec(message)
  const status = m !== null ? Number(m[1]) : 0
  if (status === 404 || status === 405 || status === 501) {
    return {
      status: 501,
      message: `上游「${providerId}」没有 ${what} 接口（HTTP ${status}）：该上游可能只支持对话，`
        + (kind === 'embeddings'
          ? '本网关不伪造向量，请换一个支持 embeddings 的上游（如 openai / siliconflow）'
          : '本网关不伪造排序结果，请换一个支持 rerank 的上游（如 siliconflow / 通用 OpenAI 兼容中转站）'),
    }
  }
  if (status === 401 || status === 403) {
    return { status: 502, message: `上游「${providerId}」鉴权失败（HTTP ${status}）：KEY 不对或已被停用` }
  }
  return { status: 502, message: `上游 ${what} 请求失败：${message.slice(0, 200)}` }
}

// ─────────────────────────── embeddings ───────────────────────────

/** 解析 embeddings 请求体。 */
function parseEmbeddingsBody(rawBody: unknown): { model: string; input: string | string[]; dimensions?: number; encodingFormat?: string } {
  if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new ProviderError({ provider: 'vector', message: '请求体必须是 JSON 对象', httpStatus: 400 })
  }
  const body = rawBody as Record<string, unknown>
  const rawModel = typeof body['model'] === 'string' ? body['model'] : ''
  const model = rawModel === '' ? DEFAULT_EMBEDDINGS_MODEL : rawModel
  const input = body['input']
  if (typeof input !== 'string' && !Array.isArray(input)) {
    throw new ProviderError({ provider: 'vector', message: 'embeddings 缺少 input（要向量化的文本，字符串或字符串数组）', httpStatus: 400 })
  }
  if (typeof input === 'string' && input.trim() === '') {
    throw new ProviderError({ provider: 'vector', message: 'embeddings 的 input 不能为空', httpStatus: 400 })
  }
  if (Array.isArray(input)) {
    if (input.length === 0) {
      throw new ProviderError({ provider: 'vector', message: 'embeddings 的 input 数组不能为空', httpStatus: 400 })
    }
    for (const item of input) {
      if (typeof item !== 'string') {
        throw new ProviderError({ provider: 'vector', message: 'embeddings 的 input 数组里只能是字符串', httpStatus: 400 })
      }
    }
  }
  const dimensionsRaw = body['dimensions']
  const dimensions = typeof dimensionsRaw === 'number' && Number.isFinite(dimensionsRaw) && dimensionsRaw > 0
    ? Math.floor(dimensionsRaw)
    : undefined
  const encodingFormat = typeof body['encoding_format'] === 'string' ? body['encoding_format'] : undefined
  return { model, input: input as string | string[], ...(dimensions !== undefined ? { dimensions } : {}), ...(encodingFormat !== undefined ? { encodingFormat } : {}) }
}

/** `POST /v1/embeddings`（OpenAI Embeddings，同步返回向量）。 */
export async function handleEmbeddings(
  request: Request,
  env: Env,
  realm = 'cn',
  _ctx?: FcContext,
  /** 分组硬隔离：子密钥的 group，非空时只选同组账号（见 `pool.pick`）。 */
  group = '',
  /** 直连账号白名单：非空时只选表里的账号，优先级高于分组（见 `pool.pick`）。 */
  accounts: string[] = [],
  fetcher: typeof fetch = fetch,
): Promise<GatewayResult> {
  let rawBody: unknown
  try {
    rawBody = await request.json()
  } catch {
    return { response: jsonError(400, '请求体必须是合法 JSON', 'invalid_request_error') }
  }
  let parsed: { model: string; input: string | string[]; dimensions?: number; encodingFormat?: string }
  try {
    parsed = parseEmbeddingsBody(rawBody)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { response: jsonError(400, message, 'invalid_request_error') }
  }
  const routed = splitModelName(parsed.model, providerIds(), DEFAULT_EMBEDDINGS_PROVIDER)
  const providerId = routed.provider
  if (await isProviderClosed(env, providerId)) {
    return { response: jsonError(403, `供应商「${providerId}」已被用户关闭（面板里重新启用后可用）`, 'provider_disabled') }
  }
  const activeRealm = await resolveVectorRealm(env, realm, providerId)
  const pool = env.pool
  const candidate = await pickVectorCandidate(pool, activeRealm, providerId, routed.model, group, accounts)
  if (candidate === undefined) {
    const availability = await vectorAvailability(env, activeRealm, providerId)
    if (availability === 'none') {
      return { response: jsonError(503, `还没有导入「${providerId}」账号：请在面板「供应商」里导入该供应商的 KEY，导入后才能调 embeddings`, 'no_vector_account') }
    }
    return { response: jsonError(503, `「${providerId}」账号暂不可用（可能在冷却中或登录已失效），请稍后再试或重新导入`, 'vector_account_unavailable') }
  }
  const baseUrl = vectorBaseUrlOf(candidate.credential, providerId)
  if (baseUrl === '') {
    return { response: jsonError(501, `供应商「${providerId}」没有 OpenAI 兼容的 embeddings 端点（凭据里没有 Base URL，也没有已知的官方地址）`, 'embeddings_not_supported') }
  }
  // openai-compatible 的模型映射：对外名 → 上游名（与对话路径同款语义）。
  const modelForUpstream = providerId === 'openai-compatible'
    ? upstreamModelOf(candidate.credential, routed.model)
    : routed.model
  const startedAt = Date.now()
  const fullModel = `${providerId}/${routed.model}`
  let response: Response
  try {
    response = await fetcher(embeddingsUrl(baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${candidate.credential.accessToken}`,
      },
      body: JSON.stringify({
        model: modelForUpstream,
        input: parsed.input,
        ...(parsed.dimensions !== undefined ? { dimensions: parsed.dimensions } : {}),
        ...(parsed.encodingFormat !== undefined ? { encoding_format: parsed.encodingFormat } : {}),
      }),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(VECTOR_TIMEOUT_MS)]),
    })
  } catch (error) {
    await recordVectorUsage(pool, candidate.uid, fullModel, 0, false, Date.now() - startedAt, 'upstream_error')
    const message = error instanceof Error ? error.message : String(error)
    return { response: jsonError(502, `上游 embeddings 请求失败（网络）：${message.slice(0, 200)}`, 'upstream_error') }
  }
  if (!response.ok) {
    await recordVectorUsage(pool, candidate.uid, fullModel, 0, false, Date.now() - startedAt, 'upstream_error')
    const mapped = upstreamErrorResponse(new Error(`上游 embeddings 请求失败（HTTP ${response.status}）`), 'embeddings', providerId)
    // ⚠️ 上游 401/403 时把 body 里的原文也带一句（便于定位是 KEY 错还是额度问题），
    // 但截断到 200 字，不把上游大段原文全倒出来。
    let detail = mapped.message
    if (response.status === 401 || response.status === 403) {
      try {
        const text = await response.text()
        if (text.trim() !== '') detail += `（上游原文：${text.slice(0, 200)}）`
      } catch {
        // 读不到原文就用映射文案
      }
    }
    return { response: jsonError(mapped.status, detail, mapped.status === 501 ? 'embeddings_not_supported' : 'upstream_error') }
  }
  let payload: unknown
  try {
    payload = (await response.json()) as unknown
  } catch {
    await recordVectorUsage(pool, candidate.uid, fullModel, 0, false, Date.now() - startedAt, 'upstream_error')
    return { response: jsonError(502, '上游 embeddings 接口返回的不是合法 JSON', 'upstream_error') }
  }
  const obj = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
  // ⚠️ 上游回的不是 OpenAI Embeddings 形状（没有 data 数组）时不伪造：
  // 直接报 502，让调用方知道这家上游的 embeddings 形态不对。
  if (!Array.isArray(obj['data'])) {
    await recordVectorUsage(pool, candidate.uid, fullModel, 0, false, Date.now() - startedAt, 'upstream_error')
    return { response: jsonError(502, `上游「${providerId}」的 embeddings 响应里没有 data 数组（形态不对），本网关不伪造向量`, 'upstream_error') }
  }
  const usage = obj['usage'] !== null && typeof obj['usage'] === 'object' && !Array.isArray(obj['usage'])
    ? (obj['usage'] as Record<string, unknown>)
    : {}
  const promptTokens = typeof usage['prompt_tokens'] === 'number' ? usage['prompt_tokens'] : 0
  await recordVectorUsage(pool, candidate.uid, fullModel, promptTokens, true, Date.now() - startedAt)
  return { response: json(payload) }
}

// ─────────────────────────── rerank ───────────────────────────

/** 解析 rerank 请求体。 */
function parseRerankBody(rawBody: unknown): { model: string; query: string; documents: string[]; topN?: number; returnDocuments?: boolean } {
  if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new ProviderError({ provider: 'vector', message: '请求体必须是 JSON 对象', httpStatus: 400 })
  }
  const body = rawBody as Record<string, unknown>
  const rawModel = typeof body['model'] === 'string' ? body['model'] : ''
  const model = rawModel === '' ? DEFAULT_RERANK_MODEL : rawModel
  const query = typeof body['query'] === 'string' ? body['query'].trim() : ''
  if (query === '') {
    throw new ProviderError({ provider: 'vector', message: 'rerank 缺少 query（查询文本）', httpStatus: 400 })
  }
  const documents = body['documents']
  if (!Array.isArray(documents) || documents.length === 0) {
    throw new ProviderError({ provider: 'vector', message: 'rerank 缺少 documents（待排序的文档，非空字符串数组）', httpStatus: 400 })
  }
  for (const item of documents) {
    if (typeof item !== 'string') {
      throw new ProviderError({ provider: 'vector', message: 'rerank 的 documents 数组里只能是字符串', httpStatus: 400 })
    }
  }
  const topNRaw = body['top_n']
  const topN = typeof topNRaw === 'number' && Number.isFinite(topNRaw) && topNRaw > 0
    ? Math.floor(topNRaw)
    : undefined
  const returnDocuments = typeof body['return_documents'] === 'boolean' ? body['return_documents'] : undefined
  return {
    model,
    query,
    documents: documents as string[],
    ...(topN !== undefined ? { topN } : {}),
    ...(returnDocuments !== undefined ? { returnDocuments } : {}),
  }
}

/** `POST /v1/rerank`（OpenAI 兼容形态的重排，同步返回排序结果）。 */
export async function handleRerank(
  request: Request,
  env: Env,
  realm = 'cn',
  _ctx?: FcContext,
  /** 分组硬隔离：子密钥的 group，非空时只选同组账号（见 `pool.pick`）。 */
  group = '',
  /** 直连账号白名单：非空时只选表里的账号，优先级高于分组（见 `pool.pick`）。 */
  accounts: string[] = [],
  fetcher: typeof fetch = fetch,
): Promise<GatewayResult> {
  let rawBody: unknown
  try {
    rawBody = await request.json()
  } catch {
    return { response: jsonError(400, '请求体必须是合法 JSON', 'invalid_request_error') }
  }
  let parsed: { model: string; query: string; documents: string[]; topN?: number; returnDocuments?: boolean }
  try {
    parsed = parseRerankBody(rawBody)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { response: jsonError(400, message, 'invalid_request_error') }
  }
  const routed = splitModelName(parsed.model, providerIds(), DEFAULT_RERANK_PROVIDER)
  const providerId = routed.provider
  if (await isProviderClosed(env, providerId)) {
    return { response: jsonError(403, `供应商「${providerId}」已被用户关闭（面板里重新启用后可用）`, 'provider_disabled') }
  }
  const activeRealm = await resolveVectorRealm(env, realm, providerId)
  const pool = env.pool
  const candidate = await pickVectorCandidate(pool, activeRealm, providerId, routed.model, group, accounts)
  if (candidate === undefined) {
    const availability = await vectorAvailability(env, activeRealm, providerId)
    if (availability === 'none') {
      return { response: jsonError(503, `还没有导入「${providerId}」账号：请在面板「供应商」里导入该供应商的 KEY，导入后才能调 rerank`, 'no_vector_account') }
    }
    return { response: jsonError(503, `「${providerId}」账号暂不可用（可能在冷却中或登录已失效），请稍后再试或重新导入`, 'vector_account_unavailable') }
  }
  const baseUrl = vectorBaseUrlOf(candidate.credential, providerId)
  if (baseUrl === '') {
    return { response: jsonError(501, `供应商「${providerId}」没有 OpenAI 兼容的 rerank 端点（凭据里没有 Base URL，也没有已知的官方地址）`, 'rerank_not_supported') }
  }
  // openai-compatible 的模型映射：对外名 → 上游名（与对话路径同款语义）。
  const modelForUpstream = providerId === 'openai-compatible'
    ? upstreamModelOf(candidate.credential, routed.model)
    : routed.model
  const startedAt = Date.now()
  const fullModel = `${providerId}/${routed.model}`
  let response: Response
  try {
    response = await fetcher(rerankUrl(baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${candidate.credential.accessToken}`,
      },
      body: JSON.stringify({
        model: modelForUpstream,
        query: parsed.query,
        documents: parsed.documents,
        ...(parsed.topN !== undefined ? { top_n: parsed.topN } : {}),
        ...(parsed.returnDocuments !== undefined ? { return_documents: parsed.returnDocuments } : {}),
      }),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(VECTOR_TIMEOUT_MS)]),
    })
  } catch (error) {
    await recordVectorUsage(pool, candidate.uid, fullModel, 0, false, Date.now() - startedAt, 'upstream_error')
    const message = error instanceof Error ? error.message : String(error)
    return { response: jsonError(502, `上游 rerank 请求失败（网络）：${message.slice(0, 200)}`, 'upstream_error') }
  }
  if (!response.ok) {
    await recordVectorUsage(pool, candidate.uid, fullModel, 0, false, Date.now() - startedAt, 'upstream_error')
    const mapped = upstreamErrorResponse(new Error(`上游 rerank 请求失败（HTTP ${response.status}）`), 'rerank', providerId)
    return { response: jsonError(mapped.status, mapped.message, mapped.status === 501 ? 'rerank_not_supported' : 'upstream_error') }
  }
  let payload: unknown
  try {
    payload = (await response.json()) as unknown
  } catch {
    await recordVectorUsage(pool, candidate.uid, fullModel, 0, false, Date.now() - startedAt, 'upstream_error')
    return { response: jsonError(502, '上游 rerank 接口返回的不是合法 JSON', 'upstream_error') }
  }
  const obj = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
  // ⚠️ 上游回的不是 rerank 形状（没有 results 数组）时不伪造排序：
  // 直接报 502，让调用方知道这家上游的 rerank 形态不对。
  if (!Array.isArray(obj['results'])) {
    await recordVectorUsage(pool, candidate.uid, fullModel, 0, false, Date.now() - startedAt, 'upstream_error')
    return { response: jsonError(502, `上游「${providerId}」的 rerank 响应里没有 results 数组（形态不对），本网关不伪造排序结果`, 'upstream_error') }
  }
  await recordVectorUsage(pool, candidate.uid, fullModel, 0, true, Date.now() - startedAt)
  return { response: json(payload) }
}
