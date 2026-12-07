/**
 * 可灵 Kling 生视频任务通道（`kling`）供应商适配器。
 *
 * ## 定位
 *
 * 可灵**有官方 API**（快手 Kling AI，`https://api.klingai.com/v1`），
 * 本文件按官方形态 + new-api 的 Kling 任务插件
 *（`plugins/tasks/kling/plugin.js`，见 `学习笔记-new-api.md` §1.3）
 * 实现：提交视频生成任务 → 轮询取片。
 * **没有连过任何真实上游**（只有 mock 单测），第一次真实提交才是验证。
 *
 * ## 鉴权（两种，见 new-api 插件）
 *
 * - 直连官方：KEY 是 `accessKey|secretKey` 两段（`|` 连接），请求时用
 *   HS256 签 JWT（`iss=accessKey, exp=now+1800, nbf=now-5`），
 *   请求头 `Authorization: Bearer <JWT>` + `User-Agent: kling-sdk/1.0`。
 *   KEY 去快手 Kling 开放平台申请（AccessKey / SecretKey）。
 * - 走下游 new-api 中转：KEY 以 `sk-` 开头，直接 `Bearer <KEY>`，不签名。
 *
 * ## 协议
 *
 * ```
 * POST https://api.klingai.com/v1/videos/text2video   Authorization: Bearer <JWT 或 KEY>
 *   body: { "model_name": "kling-v2-5-turbo", "prompt": "…",
 *           "duration": "5", "aspect_ratio": "16:9" }
 *   → { "code": 0, "data": { "task_id": "…" } }（成功；code !== 0 即失败）
 * GET  https://api.klingai.com/v1/videos/text2video/{task_id}
 *   → { "code": 0, "data": { "task_id": "…", "task_status": "succeed",
 *       "task_result": { "videos": [{ "url": "https://…" }] } } }
 * ```
 *
 * `baseUrl` 填 `https://api.klingai.com` 或 `https://api.klingai.com/v1`
 * 都行（末尾 `/v1` 会自动归一，不会拼出双份 `/v1/v1`）。
 *
 * 上游任务状态归一成网关四态 `submitted | processing | success | failed`
 *（见 {@link normalizeKlingStatus}）。
 * ⚠️ 成片 URL 有有效期，拿到后应尽快下载，不要只存链接。
 *
 * ## 凭据形态（`/admin/import` 接受的 JSON）
 *
 * ```json
 * { "provider": "kling", "apiKey": "accessKey|secretKey" }
 * { "provider": "kling", "apiKey": "sk-…（下游中转）", "baseUrl": "https://…" }
 * ```
 *
 * `baseUrl` 可选（留空用官方默认 `https://api.klingai.com/v1`）。
 *
 * ## 能力
 *
 * `chat: false`（可灵没有对话）、`listModels: true`
 *（静态表 + 用户填的模型列表）、`balance/checkin: false`。
 */

import { ProviderError } from './types.js'
import type { ProviderCredential } from './types.js'
import {
  makeVideoChannelProvider,
  parseVideoChannelCredential,
  parseVideoProgress,
  videoChannelBaseUrlOf,
  type VideoChannelTaskStatus,
  type VideoFetchInput,
  type VideoFetchResult,
  type VideoSubmitInput,
  type VideoSubmitResult,
} from './video-channel.js'

/** 供应商 id（注册表键、`provider/model` 前缀）。 */
export const KLING_PROVIDER_ID = 'kling'

/** 官方默认 Base URL。 */
export const KLING_DEFAULT_BASE_URL = 'https://api.klingai.com/v1'

/** 上游请求超时（毫秒）：提交与轮询都是单次短请求，取 30 秒。 */
export const KLING_TIMEOUT_MS = 30_000

/** 缺省模型（客户端不传 `model` 时用它）。 */
export const KLING_DEFAULT_MODEL = 'kling-v2-5-turbo'

/** `extras` 的键名。 */
export const EXTRA_KLING_BASE_URL = 'baseUrl'

/** Kling KEY 的两种形态。 */
export type KlingApiKey
  = | { kind: 'official'; accessKey: string; secretKey: string }
    | { kind: 'relay'; key: string }

/**
 * 解析 Kling KEY。
 *
 * - `sk-` 开头 → 下游 new-api 中转，直接 Bearer；
 * - 含 `|` → 官方 `accessKey|secretKey` 两段；
 * - 其余 → 报错（写清两种格式）。
 */
export function parseKlingApiKey(apiKey: string): KlingApiKey {
  if (apiKey.startsWith('sk-')) return { kind: 'relay', key: apiKey }
  const bar = apiKey.indexOf('|')
  if (bar > 0) {
    const accessKey = apiKey.slice(0, bar).trim()
    const secretKey = apiKey.slice(bar + 1).trim()
    if (accessKey !== '' && secretKey !== '') return { kind: 'official', accessKey, secretKey }
  }
  throw new ProviderError({
    provider: KLING_PROVIDER_ID,
    message:
      'Kling 的 KEY 格式不对：直连官方请填 `accessKey|secretKey` 两段'
      + '（`|` 连接，AccessKey 与 SecretKey 去快手 Kling 开放平台申请）；'
      + '走下游 new-api 中转请填 `sk-` 开头的 KEY。',
  })
}

/** 解析 Kling 凭据（baseUrl 可选，留空用官方默认）。 */
export function parseKlingCredential(input: unknown): ProviderCredential {
  return parseVideoChannelCredential(input, {
    providerId: KLING_PROVIDER_ID,
    displayName: 'Kling 可灵',
    defaultBaseUrl: KLING_DEFAULT_BASE_URL,
    keySourceHint:
      'KEY 去快手 Kling 开放平台申请（AccessKey 与 SecretKey，填成 `accessKey|secretKey`）；'
      + '走下游 new-api 中转则填 `sk-` 开头的 KEY。',
    validateApiKey(apiKey) {
      try {
        parseKlingApiKey(apiKey)
        return undefined
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    },
  })
}

/** 从凭据里读 Base URL（缺失返回 `''`，由调用方报错）。 */
export function klingBaseUrlOf(credential: ProviderCredential): string {
  return videoChannelBaseUrlOf(credential)
}

/** 去掉 base 尾部的 `/v1`（用户填 `https://api.klingai.com` 或 `…/v1` 都行）。 */
function klingBaseRoot(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')
}

/** 拼提交地址。 */
export function klingSubmitUrl(baseUrl: string): string {
  return `${klingBaseRoot(baseUrl)}/v1/videos/text2video`
}

/** 拼轮询地址。 */
export function klingFetchUrl(baseUrl: string, taskId: string): string {
  return `${klingBaseRoot(baseUrl)}/v1/videos/text2video/${encodeURIComponent(taskId)}`
}

// ─────────────────────────── JWT 签名（官方直连） ───────────────────────────

/** 字节数组 → base64url（JWT 用，无填充）。 */
function base64url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

/**
 * 给官方直连签 JWT（HS256）。
 *
 * 载荷按 new-api 插件：`iss=accessKey, exp=now+1800, nbf=now-5`
 *（`now` 为秒）。用 `crypto.subtle`（Workers 原生支持），不引第三方库。
 */
export async function signKlingJwt(
  accessKey: string,
  secretKey: string,
  nowMs: number = Date.now(),
): Promise<string> {
  const header = base64url(new TextEncoder().encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })))
  const nowSec = Math.floor(nowMs / 1000)
  const payload = base64url(new TextEncoder().encode(JSON.stringify({
    iss: accessKey,
    exp: nowSec + 1800,
    nbf: nowSec - 5,
  })))
  const data = `${header}.${payload}`
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secretKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data))
  return `${data}.${base64url(new Uint8Array(sig))}`
}

/** 按 KEY 形态拼 `Authorization` 头（官方直连先签 JWT，中转直接 Bearer）。 */
export async function klingAuthHeader(credential: ProviderCredential): Promise<string> {
  const parsed = parseKlingApiKey(credential.accessToken)
  if (parsed.kind === 'relay') return `Bearer ${parsed.key}`
  const jwt = await signKlingJwt(parsed.accessKey, parsed.secretKey)
  return `Bearer ${jwt}`
}

// ─────────────────────────── 上游状态归一 ───────────────────────────

/**
 * 把上游任务状态归一成网关四态。
 *
 * 接受官方形态（`succeed` / `failed` / `processing` / `submitted`）与
 * new-api 插件的大写枚举（`SUCCESS` / `FAILURE` / `IN_PROGRESS` /
 * `SUBMITTED` / `QUEUED` / `NOT_START`）；认不出的非空状态一律当
 * `processing`（任务还在跑是最安全的假设，客户端会继续轮询）。
 */
export function normalizeKlingStatus(raw: unknown): VideoChannelTaskStatus {
  if (typeof raw !== 'string') return 'processing'
  const s = raw.trim().toUpperCase()
  if (s === 'SUCCEED' || s === 'SUCCESS' || s === 'SUCCEEDED' || s === 'COMPLETED' || s === 'DONE') return 'success'
  if (s === 'FAILED' || s === 'FAILURE' || s === 'ERROR') return 'failed'
  if (s === 'SUBMITTED' || s === 'QUEUED' || s === 'NOT_START' || s === 'PENDING') return 'submitted'
  return 'processing'
}

/** 时长钳制：可灵文生视频只支持 5 / 10 秒（`duration` 是字符串字段）。 */
export function klingDurationSeconds(input?: number): string {
  if (input === undefined || !Number.isFinite(input) || input <= 5) return '5'
  return '10'
}

// ─────────────────────────── 提交 / 轮询 ───────────────────────────

/**
 * 提交文生视频任务（`POST {base}/v1/videos/text2video`）。
 *
 * 成功时上游回 `{code: 0, data: {task_id}}`；`code !== 0` 时按上游
 * `message` 抛错。401/403 单独给鉴权文案（单测锁定这句）。
 */
export async function submitKlingVideo(
  credential: ProviderCredential,
  input: VideoSubmitInput,
  fetcher: typeof fetch = fetch,
): Promise<VideoSubmitResult> {
  const baseUrl = klingBaseUrlOf(credential)
  if (baseUrl === '') {
    throw new ProviderError({
      provider: KLING_PROVIDER_ID,
      message: 'Kling 凭据里没有 Base URL，请重新导入',
    })
  }
  const prompt = input.prompt.trim()
  if (prompt === '') {
    throw new ProviderError({ provider: KLING_PROVIDER_ID, message: '生视频缺少 prompt（提示词）', httpStatus: 400 })
  }
  const authorization = await klingAuthHeader(credential)
  let response: Response
  try {
    response = await fetcher(klingSubmitUrl(baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: authorization,
        'User-Agent': 'kling-sdk/1.0',
      },
      body: JSON.stringify({
        model_name: input.model,
        prompt,
        duration: klingDurationSeconds(input.duration),
        aspect_ratio: input.ratio ?? '16:9',
      }),
      signal: AbortSignal.timeout(KLING_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ProviderError({
      provider: KLING_PROVIDER_ID,
      message: `Kling 任务提交失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  if (response.status === 401 || response.status === 403) {
    throw new ProviderError({
      provider: KLING_PROVIDER_ID,
      message: `Kling 上游鉴权失败（HTTP ${response.status}）：KEY 不对或已被上游停用，`
        + '直连官方请检查 apiKey 是否为 `accessKey|secretKey` 两段、是否过期，'
        + '走中转请检查 `sk-` KEY 是否填对',
      httpStatus: response.status,
      retryable: true,
    })
  }
  if (!response.ok) {
    throw new ProviderError({
      provider: KLING_PROVIDER_ID,
      message: `Kling 任务提交失败（HTTP ${response.status}）`,
      httpStatus: response.status,
      retryable: response.status >= 500,
    })
  }
  let payload: unknown
  try {
    payload = (await response.json()) as unknown
  } catch {
    throw new ProviderError({
      provider: KLING_PROVIDER_ID,
      message: 'Kling 上游提交接口返回的不是合法 JSON',
    })
  }
  const top = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
  const code = top['code']
  if (code !== undefined && code !== 0 && code !== '0') {
    const message = typeof top['message'] === 'string' ? top['message'] : ''
    throw new ProviderError({
      provider: KLING_PROVIDER_ID,
      message: `Kling 任务提交被上游拒绝：${message === '' ? `code=${String(code)}` : message.slice(0, 200)}`,
    })
  }
  const data = top['data'] !== null && typeof top['data'] === 'object' && !Array.isArray(top['data'])
    ? (top['data'] as Record<string, unknown>)
    : top
  const upstreamId = typeof data['task_id'] === 'string' && data['task_id'] !== ''
    ? (data['task_id'] as string)
    : typeof data['taskId'] === 'string' && data['taskId'] !== ''
      ? (data['taskId'] as string)
      : ''
  if (upstreamId === '') {
    throw new ProviderError({
      provider: KLING_PROVIDER_ID,
      message: 'Kling 上游提交成功但没有返回任务 id（data.task_id 字段缺失）',
    })
  }
  return { upstreamId }
}

/**
 * 轮询视频任务（`GET {base}/v1/videos/text2video/{id}`）。
 *
 * 上游回 `{code: 0, data: {task_id, task_status, task_result: {videos: [{url}]}}}`；
 * 成功时取第一条视频的 URL（上游没给时 `videoUrl` 为 undefined）。
 */
export async function fetchKlingVideoTask(
  credential: ProviderCredential,
  input: VideoFetchInput,
  fetcher: typeof fetch = fetch,
): Promise<VideoFetchResult> {
  const upstreamId = input.upstreamId
  const baseUrl = klingBaseUrlOf(credential)
  if (baseUrl === '') {
    throw new ProviderError({
      provider: KLING_PROVIDER_ID,
      message: 'Kling 凭据里没有 Base URL，请重新导入',
    })
  }
  const authorization = await klingAuthHeader(credential)
  let response: Response
  try {
    response = await fetcher(klingFetchUrl(baseUrl, upstreamId), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: authorization,
        'User-Agent': 'kling-sdk/1.0',
      },
      signal: AbortSignal.timeout(KLING_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ProviderError({
      provider: KLING_PROVIDER_ID,
      message: `Kling 任务轮询失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  if (response.status === 401 || response.status === 403) {
    throw new ProviderError({
      provider: KLING_PROVIDER_ID,
      message: `Kling 上游鉴权失败（HTTP ${response.status}）：KEY 不对或已被上游停用，请检查 apiKey 是否填对`,
      httpStatus: response.status,
      retryable: true,
    })
  }
  if (response.status === 404) {
    throw new ProviderError({
      provider: KLING_PROVIDER_ID,
      message: `Kling 任务不存在（上游 404，任务 id ${upstreamId.slice(0, 40)} 可能已过期或不属于该账号）`,
      httpStatus: 404,
    })
  }
  if (!response.ok) {
    throw new ProviderError({
      provider: KLING_PROVIDER_ID,
      message: `Kling 任务轮询失败（HTTP ${response.status}）`,
      httpStatus: response.status,
      retryable: response.status >= 500,
    })
  }
  let payload: unknown
  try {
    payload = (await response.json()) as unknown
  } catch {
    throw new ProviderError({
      provider: KLING_PROVIDER_ID,
      message: 'Kling 上游轮询接口返回的不是合法 JSON',
    })
  }
  const top = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
  const data = top['data'] !== null && typeof top['data'] === 'object' && !Array.isArray(top['data'])
    ? (top['data'] as Record<string, unknown>)
    : top
  const status = normalizeKlingStatus(data['task_status'])
  const progress = parseVideoProgress(data['progress'])
  let videoUrl: string | undefined
  const result = data['task_result']
  if (result !== null && typeof result === 'object' && !Array.isArray(result)) {
    const videos = (result as Record<string, unknown>)['videos']
    if (Array.isArray(videos) && videos.length > 0) {
      const first = videos[0] as Record<string, unknown>
      if (typeof first['url'] === 'string' && (first['url'] as string) !== '') videoUrl = first['url'] as string
    }
    if (videoUrl === undefined && typeof (result as Record<string, unknown>)['video_url'] === 'string') {
      videoUrl = (result as Record<string, unknown>)['video_url'] as string
    }
  }
  if (videoUrl === undefined && typeof data['video_url'] === 'string' && (data['video_url'] as string) !== '') {
    videoUrl = data['video_url'] as string
  }
  const error = typeof data['fail_reason'] === 'string' && data['fail_reason'] !== ''
    ? (data['fail_reason'] as string).slice(0, 200)
    : typeof data['error'] === 'string' && data['error'] !== ''
      ? (data['error'] as string).slice(0, 200)
      : undefined
  return {
    upstreamId: typeof data['task_id'] === 'string' && data['task_id'] !== '' ? (data['task_id'] as string) : upstreamId,
    status,
    ...(progress !== undefined ? { progress } : {}),
    ...(videoUrl !== undefined ? { videoUrl } : {}),
    ...(error !== undefined ? { error } : {}),
  }
}

// ─────────────────────────── Provider ───────────────────────────

export const klingProvider = {
  ...makeVideoChannelProvider({
  id: KLING_PROVIDER_ID,
  name: 'Kling 可灵',
  loginBlockedReason:
    'Kling 没有登录流程——请去快手 Kling 开放平台申请 AccessKey 与 SecretKey，'
    + '填成 `accessKey|secretKey` 粘贴导入；走下游 new-api 中转则填 `sk-` 开头的 KEY。',
  checkinBlockedReason: 'Kling 官方没有签到机制。',
  parseCredential: parseKlingCredential,
  defaultModels: ['kling-v2-5-turbo', 'kling-v2-6'],
  chatHint: '只支持生视频任务：POST /v1/videos（model 用 kling/…）',
}),
  matchesShape(input: Record<string, unknown>) {
    return input['provider'] === 'kling'
  },
}
