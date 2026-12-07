/**
 * Suno 音乐任务通道（`suno`）供应商适配器。
 *
 * ## 定位
 *
 * Suno **没有官方开放 API**：这里接的是**第三方 Suno 中转**
 *（最常见的开源约定是 `suno-api` / 各家中转站的 Suno 任务接口）。
 * 上游地址与 KEY 都要郝爷自己填，本文件只做通道骨架 + mock 单测，
 * **没有连过任何真实上游**。
 *
 * ## 协议（常见第三方 Suno 中转约定）
 *
 * ```
 * POST {base}/api/generate   Authorization: Bearer <KEY>
 *   body: { "prompt": "…", "topic": "…"（可选）, "model": "…"(可选) }
 *   → { "id": "<taskId>" }（有的实现包在 data 里，或用 task_id 字段）
 * GET  {base}/api/get?ids=<id>   Authorization: Bearer <KEY>
 *   → { "data": [{ "id": "…", "status": "complete", "audio_url": "https://…" }] }
 *     （有的实现直接回数组，或把单条对象放顶层）
 * ```
 *
 * 上游任务状态归一成网关四态 `submitted | processing | success | failed`
 *（见 {@link normalizeSunoStatus}）。
 *
 * ⚠️ **约定不是标准**：不同 Suno 中转的字段形态出入比 MJ 更大
 *（生成接口有的叫 `/api/generate`、有的叫 `/api/custom_generate`；
 * 轮询有的用 `?ids=`、有的用路径参数）。解析时尽量宽容，
 * 但若某家中转的形态完全不同，仍需按那家的文档微调——
 * 改动只应发生在本文件，不应扩散到网关。
 *
 * ## 凭据形态（`/admin/import` 接受的 JSON）
 *
 * ```json
 * { "provider": "suno", "baseUrl": "https://suno.example.com", "apiKey": "…" }
 * ```
 *
 * 解析口径与 `openai-compatible.ts` 同款：Base URL 必须 http(s)、
 * 去尾部斜杠、缺 KEY 报错、`matchesShape` 只认 `provider` 字段。
 *
 * ## 能力
 *
 * `chat: false`（Suno 没有对话）、`listModels: true`
 *（静态表 + 用户填的模型列表）、`balance/checkin: false`。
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
export const SUNO_PROVIDER_ID = 'suno'

/** 上游请求超时（毫秒）：提交与轮询都是单次短请求，取 30 秒。 */
export const SUNO_TIMEOUT_MS = 30_000

/** `extras` 的键名。 */
export const EXTRA_SUNO_BASE_URL = 'baseUrl'
export const EXTRA_SUNO_MODELS = 'models'

/** 网关侧的任务四态（与 `/v1/audio/music` 的 `status` 一致）。 */
export type SunoTaskStatus = 'submitted' | 'processing' | 'success' | 'failed'

/** 存在账号池里的 Suno 任务记录（与豆包视频任务同款单 key 映射存储）。 */
export interface SunoTaskRecord {
  /** 本服务任务 id（`suno-<24位hex>`，对外暴露的 `task_id`）。 */
  id: string
  /** 上游任务 id（轮询时用）。 */
  upstreamId: string
  /** 提交用的账号 uid（用量记给谁）。 */
  uid: string
  /** 对外模型名（`suno/<模型名>` 里的模型部分）。 */
  model: string
  prompt: string
  status: SunoTaskStatus
  /** 完成时的音频地址。 */
  audioUrl?: string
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
export function sunoBaseUrlOf(credential: ProviderCredential): string {
  const v = credential.extras[EXTRA_SUNO_BASE_URL]
  return typeof v === 'string' ? v : ''
}

/** 从凭据里读用户填的模型列表（未填返回 `[]`）。 */
export function sunoConfiguredModelsOf(credential: ProviderCredential): string[] {
  const raw = credential.extras[EXTRA_SUNO_MODELS]
  if (typeof raw !== 'string' || raw === '') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

/** 解析 Suno 凭据（口径与 openai-compatible 同款）。 */
export function parseSunoCredential(input: unknown): ProviderCredential {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ProviderError({
      provider: SUNO_PROVIDER_ID,
      message:
        'Suno 的凭据必须是一个 JSON 对象，至少含 `baseUrl` 与 `apiKey`。'
        + '示例：{"provider": "suno", "baseUrl": "https://suno.example.com", "apiKey": "…"}。'
        + '注意：Suno 没有官方开放 API，baseUrl 必须是第三方 Suno 中转地址。',
    })
  }
  const source = unwrap(input as Record<string, unknown>)
  const baseUrlRaw = readString(source, ['baseUrl', 'base_url', 'endpoint', 'url'])
  if (baseUrlRaw === undefined) {
    throw new ProviderError({
      provider: SUNO_PROVIDER_ID,
      message: '缺少 Base URL：请填第三方 Suno 中转的地址（`baseUrl`，如 https://suno.example.com）。',
    })
  }
  const baseUrl = normalizeBaseUrl(baseUrlRaw)
  const apiKey = readString(source, ['apiKey', 'api_key', 'key'])
  if (apiKey === undefined) {
    throw new ProviderError({
      provider: SUNO_PROVIDER_ID,
      message: '缺少 API KEY（`apiKey` / `api_key` / `key`）：请填第三方 Suno 中转给的 KEY。',
    })
  }
  const models = parseStringList(source['models'] ?? source['modelList'] ?? source['model_list'])
  if (models !== undefined && models.length === 0) {
    throw new ProviderError({
      provider: SUNO_PROVIDER_ID,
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
  const uid = `${SUNO_PROVIDER_ID}-${openAiCompatibleFingerprint(`${baseUrl}\0${apiKey}`).slice(0, 16)}`
  return {
    provider: SUNO_PROVIDER_ID,
    uid,
    accessToken: apiKey,
    refreshToken: '',
    expiresAt: 0,
    nickname: nickname ?? (host !== '' ? `Suno（${host}）` : 'Suno 中转'),
    extras: {
      [EXTRA_SUNO_BASE_URL]: baseUrl,
      ...(models !== undefined ? { [EXTRA_SUNO_MODELS]: JSON.stringify(models) } : {}),
    },
  }
}

/** 拼提交地址。 */
export function sunoGenerateUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/api/generate`
}

/** 拼轮询地址。 */
export function sunoGetUrl(baseUrl: string, taskId: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/api/get?ids=${encodeURIComponent(taskId)}`
}

// ─────────────────────────── 上游状态归一 ───────────────────────────

/**
 * 把上游任务状态归一成网关四态。
 *
 * 接受 `complete` / `completed` / `success` / `succeeded`（完成）、
 * `failed` / `failure` / `error`（失败）、`submitted` / `queued` /
 * `pending`（已提交）、其余非空状态一律当 `processing`
 *（任务还在跑是最安全的假设，客户端会继续轮询）。
 */
export function normalizeSunoStatus(raw: unknown): SunoTaskStatus {
  if (typeof raw !== 'string') return 'processing'
  const s = raw.trim().toLowerCase()
  if (s === 'complete' || s === 'completed' || s === 'success' || s === 'succeeded' || s === 'done') return 'success'
  if (s === 'failed' || s === 'failure' || s === 'error') return 'failed'
  if (s === 'submitted' || s === 'queued' || s === 'pending') return 'submitted'
  return 'processing'
}

// ─────────────────────────── 提交 / 轮询 ───────────────────────────

/** 提交音乐任务的结果（上游任务 id）。 */
export interface SunoSubmitResult {
  upstreamId: string
}

/**
 * 提交音乐任务（`POST {base}/api/generate`）。
 *
 * 成功时上游回 `{id: "<taskId>"}`；有的实现包在 `data` 里、
 * 或用 `task_id` 字段——都认。401/403 单独给鉴权文案（单测锁定这句）。
 */
export async function submitMusic(
  credential: ProviderCredential,
  input: { prompt: string; topic?: string; model?: string },
  fetcher: typeof fetch = fetch,
): Promise<SunoSubmitResult> {
  const baseUrl = sunoBaseUrlOf(credential)
  if (baseUrl === '') {
    throw new ProviderError({
      provider: SUNO_PROVIDER_ID,
      message: 'Suno 凭据里没有 Base URL，请重新导入',
    })
  }
  const prompt = input.prompt.trim()
  if (prompt === '') {
    throw new ProviderError({ provider: SUNO_PROVIDER_ID, message: '音乐任务缺少 prompt（提示词/主题）', httpStatus: 400 })
  }
  let response: Response
  try {
    response = await fetcher(sunoGenerateUrl(baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${credential.accessToken}`,
      },
      body: JSON.stringify({
        prompt,
        ...(input.topic !== undefined && input.topic !== '' ? { topic: input.topic } : {}),
        ...(input.model !== undefined && input.model !== '' ? { model: input.model } : {}),
      }),
      signal: AbortSignal.timeout(SUNO_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ProviderError({
      provider: SUNO_PROVIDER_ID,
      message: `Suno 任务提交失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  if (response.status === 401 || response.status === 403) {
    throw new ProviderError({
      provider: SUNO_PROVIDER_ID,
      message: `Suno 上游鉴权失败（HTTP ${response.status}）：KEY 不对或已被上游停用，请检查 apiKey 是否填对、上游地址是否为第三方 Suno 中转`,
      httpStatus: response.status,
      retryable: true,
    })
  }
  if (!response.ok) {
    throw new ProviderError({
      provider: SUNO_PROVIDER_ID,
      message: `Suno 任务提交失败（HTTP ${response.status}）`,
      httpStatus: response.status,
      retryable: response.status >= 500,
    })
  }
  let payload: unknown
  try {
    payload = (await response.json()) as unknown
  } catch {
    throw new ProviderError({
      provider: SUNO_PROVIDER_ID,
      message: 'Suno 上游提交接口返回的不是合法 JSON',
    })
  }
  const top = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
  const inner = top['data'] !== null && typeof top['data'] === 'object' && !Array.isArray(top['data'])
    ? (top['data'] as Record<string, unknown>)
    : top
  const upstreamId = typeof inner['id'] === 'string' && inner['id'] !== ''
    ? (inner['id'] as string)
    : typeof inner['task_id'] === 'string' && inner['task_id'] !== ''
      ? (inner['task_id'] as string)
      : typeof inner['taskId'] === 'string' && inner['taskId'] !== ''
        ? (inner['taskId'] as string)
        : ''
  if (upstreamId === '') {
    throw new ProviderError({
      provider: SUNO_PROVIDER_ID,
      message: 'Suno 上游提交成功但没有返回任务 id（id/task_id 字段缺失）',
    })
  }
  return { upstreamId }
}

/** 轮询一次的结果（已归一）。 */
export interface SunoFetchResult {
  upstreamId: string
  status: SunoTaskStatus
  audioUrl?: string
  error?: string
}

/**
 * 轮询音乐任务（`GET {base}/api/get?ids=<id>`）。
 *
 * 上游回 `{data: [{id, status, audio_url}]}`；有的实现直接回数组、
 * 或把单条对象放顶层——都认；多条时取与 id 匹配的那条，匹配不到取第一条。
 */
export async function fetchMusicTask(
  credential: ProviderCredential,
  upstreamId: string,
  fetcher: typeof fetch = fetch,
): Promise<SunoFetchResult> {
  const baseUrl = sunoBaseUrlOf(credential)
  if (baseUrl === '') {
    throw new ProviderError({
      provider: SUNO_PROVIDER_ID,
      message: 'Suno 凭据里没有 Base URL，请重新导入',
    })
  }
  let response: Response
  try {
    response = await fetcher(sunoGetUrl(baseUrl, upstreamId), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${credential.accessToken}`,
      },
      signal: AbortSignal.timeout(SUNO_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ProviderError({
      provider: SUNO_PROVIDER_ID,
      message: `Suno 任务轮询失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  if (response.status === 401 || response.status === 403) {
    throw new ProviderError({
      provider: SUNO_PROVIDER_ID,
      message: `Suno 上游鉴权失败（HTTP ${response.status}）：KEY 不对或已被上游停用，请检查 apiKey 是否填对、上游地址是否为第三方 Suno 中转`,
      httpStatus: response.status,
      retryable: true,
    })
  }
  if (response.status === 404) {
    throw new ProviderError({
      provider: SUNO_PROVIDER_ID,
      message: `Suno 任务不存在（上游 404，任务 id ${upstreamId.slice(0, 40)} 可能已过期或不属于该中转）`,
      httpStatus: 404,
    })
  }
  if (!response.ok) {
    throw new ProviderError({
      provider: SUNO_PROVIDER_ID,
      message: `Suno 任务轮询失败（HTTP ${response.status}）`,
      httpStatus: response.status,
      retryable: response.status >= 500,
    })
  }
  let payload: unknown
  try {
    payload = (await response.json()) as unknown
  } catch {
    throw new ProviderError({
      provider: SUNO_PROVIDER_ID,
      message: 'Suno 上游轮询接口返回的不是合法 JSON',
    })
  }
  let entry: Record<string, unknown> | undefined
  if (Array.isArray(payload)) {
    entry = payload.find((x): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x) && (x as Record<string, unknown>)['id'] === upstreamId)
      ?? (payload[0] as Record<string, unknown> | undefined)
  } else if (payload !== null && typeof payload === 'object') {
    const top = payload as Record<string, unknown>
    const data = top['data']
    if (Array.isArray(data)) {
      entry = data.find((x): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x) && (x as Record<string, unknown>)['id'] === upstreamId)
        ?? (data[0] as Record<string, unknown> | undefined)
    } else if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
      entry = data as Record<string, unknown>
    } else {
      entry = top
    }
  }
  if (entry === undefined) {
    throw new ProviderError({
      provider: SUNO_PROVIDER_ID,
      message: 'Suno 上游轮询返回里没有任务记录',
    })
  }
  const status = normalizeSunoStatus(entry['status'])
  const audioUrl = typeof entry['audio_url'] === 'string' && entry['audio_url'] !== ''
    ? (entry['audio_url'] as string)
    : typeof entry['audioUrl'] === 'string' && entry['audioUrl'] !== ''
      ? (entry['audioUrl'] as string)
      : typeof entry['url'] === 'string' && entry['url'] !== ''
        ? (entry['url'] as string)
        : undefined
  const error = typeof entry['error'] === 'string' && entry['error'] !== ''
    ? (entry['error'] as string).slice(0, 200)
    : typeof entry['failReason'] === 'string' && entry['failReason'] !== ''
      ? (entry['failReason'] as string).slice(0, 200)
      : undefined
  return {
    upstreamId: typeof entry['id'] === 'string' && entry['id'] !== '' ? (entry['id'] as string) : upstreamId,
    status,
    ...(audioUrl !== undefined ? { audioUrl } : {}),
    ...(error !== undefined ? { error } : {}),
  }
}

// ─────────────────────────── Provider ───────────────────────────

async function listModels(credential: ProviderCredential, _signal: AbortSignal): Promise<ProviderModel[]> {
  const configured = sunoConfiguredModelsOf(credential)
  const ids = configured.length > 0 ? configured : ['suno-v4.5', 'suno-v4', 'suno-v3.5']
  return ids.map((id) => ({
    id,
    name: id,
    contextWindow: 0,
    maxOutput: 0,
    supportsImage: false,
    isFree: false,
  }))
}

async function chat(_credential: ProviderCredential, _request: ChatRequest): Promise<Response> {
  throw new ProviderError({
    provider: SUNO_PROVIDER_ID,
    message: 'Suno 不支持对话（只支持音乐任务：POST /v1/audio/music）',
    httpStatus: 501,
  })
}

export const sunoProvider: Provider = {
  matchesShape(input) {
    return input['provider'] === SUNO_PROVIDER_ID
  },
  id: SUNO_PROVIDER_ID,
  name: 'Suno（第三方中转）',
  capabilities: {
    login: false,
    loginBlockedReason: 'Suno 没有官方开放 API 与登录流程——请从第三方 Suno 中转复制 Base URL 与 KEY，粘贴导入。',
    listModels: true,
    chat: false,
    balance: false,
    checkin: false,
    checkinBlockedReason: 'Suno 第三方中转没有统一的签到机制。',
  },
  parseCredential: parseSunoCredential,
  listModels,
  chat,
  shouldRotate(status, _bodyText) {
    if (status === 401 || status === 403 || status === 429 || status === 402) return true
    return status >= 500
  },
}
