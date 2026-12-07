/**
 * Midjourney 任务通道（`midjourney`）供应商适配器。
 *
 * ## 定位
 *
 * Midjourney **没有官方 API**：这里接的是**第三方 MJ 中转**
 *（最常见的开源约定是 `midjourney-proxy`，new-api 的 Midjourney
 * 任务通道也是按同一套约定画的）。上游地址与 KEY 都要郝爷自己填，
 * 本文件只做通道骨架 + mock 单测，**没有连过任何真实上游**。
 *
 * ## 协议（midjourney-proxy 约定）
 *
 * ```
 * POST {base}/mj/submit/imagine   Authorization: Bearer <KEY>
 *   body: { "prompt": "…" }
 *   → { "code": 1, "result": "<taskId>" }（成功；code !== 1 即失败）
 * GET  {base}/mj/task/{id}/fetch  Authorization: Bearer <KEY>
 *   → { "code": 1, "result": { "id": "…", "status": "SUCCESS",
 *       "progress": "100%", "imageUrl": "https://…" } }
 * ```
 *
 * 上游任务状态（proxy 的大写枚举）：`SUBMITTED` / `IN_PROGRESS` /
 * `SUCCESS` / `FAILURE`。本文件把它们归一成网关的四态
 * `submitted | processing | success | failed`
 *（见 {@link normalizeMjStatus}）。
 *
 * ⚠️ **约定不是标准**：不同 MJ 中转的实现细节有出入（有的把任务 id
 * 放在 `id` 而不是 `result` 里、有的 `imageUrl` 字段名不同）。
 * 解析时尽量宽容（见 `submitImagine` / `fetchImagineTask` 的回落），
 * 但若某家中转的字段形态完全不同，仍需按那家的文档微调——
 * 改动只应发生在本文件，不应扩散到网关。
 *
 * ## 凭据形态（`/admin/import` 接受的 JSON）
 *
 * ```json
 * { "provider": "midjourney", "baseUrl": "https://mj.example.com", "apiKey": "…", "callbackUrl": "https://…/callback（可选）" }
 * ```
 *
 * 解析口径与 `openai-compatible.ts` 同款：Base URL 必须 http(s)、
 * 去尾部斜杠、缺 KEY 报错、`matchesShape` 只认 `provider` 字段。
 * `callbackUrl` 只是**记下来**（部分中转支持任务完成时回调它），
 * 本服务目前**不接回调**（轮询是唯一的状态来源），也不校验它是否可达。
 *
 * ## 能力
 *
 * `chat: false`（MJ 没有对话）、`listModels: true`
 *（静态表 + 用户填的模型列表）、`balance/checkin: false`。
 * 对话请求走到这里会直接抛错（网关按 `capabilities.chat` 拦在前面）。
 */

import { ProviderError } from './types.js'
import type {
  ChatRequest,
  Provider,
  ProviderCredential,
  ProviderModel,
} from './types.js'
import {
  normalizeBaseUrl,
  openAiCompatibleFingerprint,
  parseStringList,
} from './openai-compatible.js'

/** 供应商 id（注册表键、`provider/model` 前缀）。 */
export const MIDJOURNEY_PROVIDER_ID = 'midjourney'

/** 上游请求超时（毫秒）：提交与轮询都是单次短请求，取 30 秒。 */
export const MIDJOURNEY_TIMEOUT_MS = 30_000

/** `extras` 的键名。 */
export const EXTRA_MJ_BASE_URL = 'baseUrl'
export const EXTRA_MJ_CALLBACK_URL = 'callbackUrl'
export const EXTRA_MJ_MODELS = 'models'

/** 网关侧的任务四态（与 `/v1/images/tasks` 的 `status` 一致）。 */
export type MidjourneyTaskStatus = 'submitted' | 'processing' | 'success' | 'failed'

/** 存在账号池里的 MJ 任务记录（与豆包视频任务同款单 key 映射存储）。 */
export interface MidjourneyTaskRecord {
  /** 本服务任务 id（`mj-<24位hex>`，对外暴露的 `task_id`）。 */
  id: string
  /** 上游任务 id（轮询时用）。 */
  upstreamId: string
  /** 提交用的账号 uid（用量记给谁）。 */
  uid: string
  /** 对外模型名（`midjourney/<模型名>` 里的模型部分）。 */
  model: string
  prompt: string
  status: MidjourneyTaskStatus
  /** 进度 0–100（上游没给时为 undefined）。 */
  progress?: number
  /** 完成时的图地址。 */
  imageUrl?: string
  /** 失败原因（上游原文截断）。 */
  error?: string
  createdAt: number
  updatedAt: number
}

/** 取第一个非空字符串字段。 */
function readString(source: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

/** 剥离 `{credential:{…}}` / `{credentials:{…}}` / `{data:{…}}` 包装层。 */
function unwrap(source: Record<string, unknown>): Record<string, unknown> {
  for (const key of ['credential', 'credentials', 'data']) {
    const nested = source[key]
    if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
      return nested as Record<string, unknown>
    }
  }
  return source
}

/** 从凭据里读 Base URL（缺失返回 `''`，由调用方报错）。 */
export function mjBaseUrlOf(credential: ProviderCredential): string {
  const v = credential.extras[EXTRA_MJ_BASE_URL]
  return typeof v === 'string' ? v : ''
}

/** 从凭据里读用户填的模型列表（未填返回 `[]`）。 */
export function mjConfiguredModelsOf(credential: ProviderCredential): string[] {
  const raw = credential.extras[EXTRA_MJ_MODELS]
  if (typeof raw !== 'string' || raw === '') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

/** 解析 Midjourney 凭据（口径与 openai-compatible 同款）。 */
export function parseMidjourneyCredential(input: unknown): ProviderCredential {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ProviderError({
      provider: MIDJOURNEY_PROVIDER_ID,
      message:
        'Midjourney 的凭据必须是一个 JSON 对象，至少含 `baseUrl` 与 `apiKey`。'
        + '示例：{"provider": "midjourney", "baseUrl": "https://mj.example.com", "apiKey": "…"}。'
        + '注意：Midjourney 没有官方 API，baseUrl 必须是第三方 MJ 中转地址。',
    })
  }
  const source = unwrap(input as Record<string, unknown>)
  const baseUrlRaw = readString(source, ['baseUrl', 'base_url', 'endpoint', 'url'])
  if (baseUrlRaw === undefined) {
    throw new ProviderError({
      provider: MIDJOURNEY_PROVIDER_ID,
      message: '缺少 Base URL：请填第三方 MJ 中转的地址（`baseUrl`，如 https://mj.example.com）。',
    })
  }
  const baseUrl = normalizeBaseUrl(baseUrlRaw)
  const apiKey = readString(source, ['apiKey', 'api_key', 'key'])
  if (apiKey === undefined) {
    throw new ProviderError({
      provider: MIDJOURNEY_PROVIDER_ID,
      message: '缺少 API KEY（`apiKey` / `api_key` / `key`）：请填第三方 MJ 中转给的 KEY。',
    })
  }
  const callbackUrlRaw = readString(source, ['callbackUrl', 'callback_url', 'notifyUrl', 'notify_url'])
  const callbackUrl = callbackUrlRaw === undefined ? undefined : normalizeBaseUrl(callbackUrlRaw)
  const models = parseStringList(source['models'] ?? source['modelList'] ?? source['model_list'])
  if (models !== undefined && models.length === 0) {
    throw new ProviderError({
      provider: MIDJOURNEY_PROVIDER_ID,
      message: '模型列表 `models` 填了但解析后为空：请填模型名（数组，或逗号/换行分隔）。',
    })
  }
  const nickname = readString(source, ['nickname', 'name', 'label'])
  let host = ''
  try {
    host = new URL(baseUrl).host
  } catch {
    host = ''
  }
  const uid = `${MIDJOURNEY_PROVIDER_ID}-${openAiCompatibleFingerprint(`${baseUrl}\0${apiKey}`).slice(0, 16)}`
  return {
    provider: MIDJOURNEY_PROVIDER_ID,
    uid,
    accessToken: apiKey,
    refreshToken: '',
    expiresAt: 0,
    nickname: nickname ?? (host !== '' ? `Midjourney（${host}）` : 'Midjourney 中转'),
    extras: {
      [EXTRA_MJ_BASE_URL]: baseUrl,
      ...(callbackUrl !== undefined ? { [EXTRA_MJ_CALLBACK_URL]: callbackUrl } : {}),
      ...(models !== undefined ? { [EXTRA_MJ_MODELS]: JSON.stringify(models) } : {}),
    },
  }
}

/** 拼提交地址。 */
export function mjSubmitUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/mj/submit/imagine`
}

/** 拼轮询地址。 */
export function mjFetchUrl(baseUrl: string, taskId: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/mj/task/${encodeURIComponent(taskId)}/fetch`
}

// ─────────────────────────── 上游状态归一 ───────────────────────────

/**
 * 把上游任务状态归一成网关四态。
 *
 * 接受大写枚举（`SUCCESS` / `FAILURE` / `IN_PROGRESS` / `SUBMITTED`）
 * 与小写形态（`success` / `failed` / `processing` / `submitted`）；
 * 认不出的非空状态一律当 `processing`（任务还在跑是最安全的假设，
 * 客户端会继续轮询；若上游真的失败了，下一次轮询仍会拿到终态）。
 */
export function normalizeMjStatus(raw: unknown): MidjourneyTaskStatus {
  if (typeof raw !== 'string') return 'processing'
  const s = raw.trim().toUpperCase()
  if (s === 'SUCCESS' || s === 'COMPLETED' || s === 'DONE') return 'success'
  if (s === 'FAILURE' || s === 'FAILED' || s === 'ERROR') return 'failed'
  if (s === 'SUBMITTED' || s === 'QUEUED' || s === 'PENDING') return 'submitted'
  return 'processing'
}

/** 解析进度：接受数字、`"45%"` 字符串；解析不出返回 undefined。 */
export function parseMjProgress(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(0, Math.min(100, Math.round(raw)))
  }
  if (typeof raw === 'string') {
    const n = Number(raw.replace('%', '').trim())
    if (Number.isFinite(n)) return Math.max(0, Math.min(100, Math.round(n)))
  }
  return undefined
}

// ─────────────────────────── 提交 / 轮询 ───────────────────────────

/** 提交 imagine 的结果（上游任务 id）。 */
export interface MidjourneySubmitResult {
  upstreamId: string
}

/**
 * 提交 imagine（`POST {base}/mj/submit/imagine`）。
 *
 * 成功时上游回 `{code: 1, result: "<taskId>"}`；有的实现把 id 放 `id`
 * 字段——两者都认。`code !== 1` 时按上游 `description` 抛错。
 * 401/403 单独给鉴权文案（单测锁定这句）。
 */
export async function submitImagine(
  credential: ProviderCredential,
  input: { prompt: string },
  fetcher: typeof fetch = fetch,
): Promise<MidjourneySubmitResult> {
  const baseUrl = mjBaseUrlOf(credential)
  if (baseUrl === '') {
    throw new ProviderError({
      provider: MIDJOURNEY_PROVIDER_ID,
      message: 'Midjourney 凭据里没有 Base URL，请重新导入',
    })
  }
  const prompt = input.prompt.trim()
  if (prompt === '') {
    throw new ProviderError({ provider: MIDJOURNEY_PROVIDER_ID, message: '生图缺少 prompt（提示词）', httpStatus: 400 })
  }
  let response: Response
  try {
    response = await fetcher(mjSubmitUrl(baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${credential.accessToken}`,
      },
      body: JSON.stringify({ prompt }),
      signal: AbortSignal.timeout(MIDJOURNEY_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ProviderError({
      provider: MIDJOURNEY_PROVIDER_ID,
      message: `Midjourney 任务提交失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  if (response.status === 401 || response.status === 403) {
    throw new ProviderError({
      provider: MIDJOURNEY_PROVIDER_ID,
      message: `Midjourney 上游鉴权失败（HTTP ${response.status}）：KEY 不对或已被上游停用，请检查 apiKey 是否填对、上游地址是否为第三方 MJ 中转`,
      httpStatus: response.status,
      retryable: true,
    })
  }
  if (!response.ok) {
    throw new ProviderError({
      provider: MIDJOURNEY_PROVIDER_ID,
      message: `Midjourney 任务提交失败（HTTP ${response.status}）`,
      httpStatus: response.status,
      retryable: response.status >= 500,
    })
  }
  let payload: unknown
  try {
    payload = (await response.json()) as unknown
  } catch {
    throw new ProviderError({
      provider: MIDJOURNEY_PROVIDER_ID,
      message: 'Midjourney 上游提交接口返回的不是合法 JSON',
    })
  }
  const obj = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
  const code = obj['code']
  if (code !== undefined && code !== 1 && code !== '1') {
    const description = typeof obj['description'] === 'string' ? obj['description'] : ''
    throw new ProviderError({
      provider: MIDJOURNEY_PROVIDER_ID,
      message: `Midjourney 任务提交被上游拒绝：${description === '' ? `code=${String(code)}` : description.slice(0, 200)}`,
    })
  }
  const result = obj['result']
  const upstreamId = typeof result === 'string' && result !== ''
    ? result
    : typeof obj['id'] === 'string' && obj['id'] !== ''
      ? (obj['id'] as string)
      : ''
  if (upstreamId === '') {
    throw new ProviderError({
      provider: MIDJOURNEY_PROVIDER_ID,
      message: 'Midjourney 上游提交成功但没有返回任务 id（result/id 字段缺失）',
    })
  }
  return { upstreamId }
}

/** 轮询一次的结果（已归一）。 */
export interface MidjourneyFetchResult {
  upstreamId: string
  status: MidjourneyTaskStatus
  progress?: number
  imageUrl?: string
  error?: string
}

/**
 * 轮询任务（`GET {base}/mj/task/{id}/fetch`）。
 *
 * 上游回 `{code: 1, result: {id, status, progress, imageUrl, failReason}}`；
 * 有的实现把任务对象直接放在顶层——两者都认。
 */
export async function fetchImagineTask(
  credential: ProviderCredential,
  upstreamId: string,
  fetcher: typeof fetch = fetch,
): Promise<MidjourneyFetchResult> {
  const baseUrl = mjBaseUrlOf(credential)
  if (baseUrl === '') {
    throw new ProviderError({
      provider: MIDJOURNEY_PROVIDER_ID,
      message: 'Midjourney 凭据里没有 Base URL，请重新导入',
    })
  }
  let response: Response
  try {
    response = await fetcher(mjFetchUrl(baseUrl, upstreamId), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${credential.accessToken}`,
      },
      signal: AbortSignal.timeout(MIDJOURNEY_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ProviderError({
      provider: MIDJOURNEY_PROVIDER_ID,
      message: `Midjourney 任务轮询失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  if (response.status === 401 || response.status === 403) {
    throw new ProviderError({
      provider: MIDJOURNEY_PROVIDER_ID,
      message: `Midjourney 上游鉴权失败（HTTP ${response.status}）：KEY 不对或已被上游停用，请检查 apiKey 是否填对、上游地址是否为第三方 MJ 中转`,
      httpStatus: response.status,
      retryable: true,
    })
  }
  if (response.status === 404) {
    throw new ProviderError({
      provider: MIDJOURNEY_PROVIDER_ID,
      message: `Midjourney 任务不存在（上游 404，任务 id ${upstreamId.slice(0, 40)} 可能已过期或不属于该中转）`,
      httpStatus: 404,
    })
  }
  if (!response.ok) {
    throw new ProviderError({
      provider: MIDJOURNEY_PROVIDER_ID,
      message: `Midjourney 任务轮询失败（HTTP ${response.status}）`,
      httpStatus: response.status,
      retryable: response.status >= 500,
    })
  }
  let payload: unknown
  try {
    payload = (await response.json()) as unknown
  } catch {
    throw new ProviderError({
      provider: MIDJOURNEY_PROVIDER_ID,
      message: 'Midjourney 上游轮询接口返回的不是合法 JSON',
    })
  }
  const top = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
  const inner = top['result'] !== null && typeof top['result'] === 'object' && !Array.isArray(top['result'])
    ? (top['result'] as Record<string, unknown>)
    : top
  const status = normalizeMjStatus(inner['status'])
  const progress = parseMjProgress(inner['progress'])
  const imageUrl = typeof inner['imageUrl'] === 'string' && inner['imageUrl'] !== ''
    ? (inner['imageUrl'] as string)
    : typeof inner['finalImageUrl'] === 'string' && inner['finalImageUrl'] !== ''
      ? (inner['finalImageUrl'] as string)
      : typeof inner['url'] === 'string' && inner['url'] !== ''
        ? (inner['url'] as string)
        : undefined
  const error = typeof inner['failReason'] === 'string' && inner['failReason'] !== ''
    ? (inner['failReason'] as string).slice(0, 200)
    : typeof inner['error'] === 'string' && inner['error'] !== ''
      ? (inner['error'] as string).slice(0, 200)
      : undefined
  return {
    upstreamId: typeof inner['id'] === 'string' && inner['id'] !== '' ? (inner['id'] as string) : upstreamId,
    status,
    ...(progress !== undefined ? { progress } : {}),
    ...(imageUrl !== undefined ? { imageUrl } : {}),
    ...(error !== undefined ? { error } : {}),
  }
}

// ─────────────────────────── Provider ───────────────────────────

async function listModels(credential: ProviderCredential, _signal: AbortSignal): Promise<ProviderModel[]> {
  const configured = mjConfiguredModelsOf(credential)
  const ids = configured.length > 0 ? configured : ['midjourney', 'niji']
  return ids.map((id) => ({
    id,
    name: id,
    kind: 'image' as const,
    contextWindow: 0,
    maxOutput: 0,
    supportsImage: false,
    isFree: false,
  }))
}

async function chat(_credential: ProviderCredential, _request: ChatRequest): Promise<Response> {
  throw new ProviderError({
    provider: MIDJOURNEY_PROVIDER_ID,
    message: 'Midjourney 不支持对话（只支持生图任务：POST /v1/images/tasks）',
    httpStatus: 501,
  })
}

export const midjourneyProvider: Provider = {
  matchesShape(input) {
    return input['provider'] === MIDJOURNEY_PROVIDER_ID
  },
  id: MIDJOURNEY_PROVIDER_ID,
  name: 'Midjourney（第三方中转）',
  capabilities: {
    login: false,
    loginBlockedReason: 'Midjourney 没有官方 API 与登录流程——请从第三方 MJ 中转复制 Base URL 与 KEY，粘贴导入。',
    listModels: true,
    chat: false,
    balance: false,
    checkin: false,
    checkinBlockedReason: 'Midjourney 第三方中转没有统一的签到机制。',
  },
  parseCredential: parseMidjourneyCredential,
  listModels,
  chat,
  shouldRotate(status, _bodyText) {
    if (status === 401 || status === 403 || status === 429 || status === 402) return true
    return status >= 500
  },
}
