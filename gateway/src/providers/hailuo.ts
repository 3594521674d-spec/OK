/**
 * 海螺 Hailuo / MiniMax 生视频任务通道（`hailuo`）供应商适配器。
 *
 * ## 定位
 *
 * 海螺**有官方 API**（MiniMax 开放平台，`https://api.minimax.io`），
 * 本文件按 MiniMax Hailuo v1 视频接口 + new-api 的 Hailuo 任务插件
 *（`plugins/tasks/hailuo/plugin.js`，见 `学习笔记-new-api.md` §1.3）
 * 实现：提交视频生成任务 → 轮询 → 取文件地址。
 * **没有连过任何真实上游**（只有 mock 单测），第一次真实提交才是验证。
 *
 * ## 鉴权
 *
 * 请求头 `Authorization: Bearer <KEY>`。KEY 去 MiniMax 开放平台
 *（platform.minimax.io）申请。
 *
 * ## 协议（Hailuo v1）
 *
 * ```
 * POST {base}/v1/video_generation   Authorization: Bearer <KEY>
 *   body: { "model": "MiniMax-Hailuo-2.3", "prompt": "…",
 *           "duration": 6, "resolution": "1080P" }
 *   → { "task_id": "…" }
 * GET  {base}/v1/query/video_generation?task_id=…   Authorization: Bearer <KEY>
 *   → { "task_id": "…", "status": "Success", "file_id": "…" }
 * GET  {base}/v1/files/retrieve?file_id=…   Authorization: Bearer <KEY>
 *   → { "file": { "download_url": "https://…" } }
 * ```
 *
 * 轮询状态（大小写敏感）：`Preparing` / `Queueing` / `Processing` /
 * `Success` / `Fail`（归一成网关四态，见 {@link normalizeHailuoStatus}）。
 * 成功时**没有直链**，要再调一次文件接口拿 `download_url`——
 * `fetchHailuoVideoTask` 在一次轮询里把这两步都做了（终态才调文件接口，
 * 进行中不调）。
 *
 * ⚠️ 覆盖范围：本文件只接 Hailuo v1（2.3 / 02 / 01 系列）；
 * MiniMax-H3 走 `/v2/video_generation`（`content` 数组形态，与 v1 不同），
 * 不在本文件里，需要时另建分支。Hailuo 2.3-Fast 是图生视频（要首帧图），
 * 文生走 `MiniMax-Hailuo-2.3`。
 *
 * ## 凭据形态（`/admin/import` 接受的 JSON）
 *
 * ```json
 * { "provider": "hailuo", "apiKey": "…" }
 * ```
 *
 * `baseUrl` 可选（留空用官方默认 `https://api.minimax.io`）。
 * 注意：视频 KEY 与对话 KEY 各自在 MiniMax 平台申请，不要混用。
 *
 * ## 能力
 *
 * `chat: false`（海螺视频没有对话）、`listModels: true`
 *（静态表 + 用户填的模型列表）、`balance/checkin: false`。
 */

import { ProviderError } from './types.js'
import type { ProviderCredential } from './types.js'
import {
  makeVideoChannelProvider,
  parseVideoChannelCredential,
  videoChannelBaseUrlOf,
  type VideoChannelTaskStatus,
  type VideoFetchInput,
  type VideoFetchResult,
  type VideoSubmitInput,
  type VideoSubmitResult,
} from './video-channel.js'

/** 供应商 id（注册表键、`provider/model` 前缀）。 */
export const HAILUO_PROVIDER_ID = 'hailuo'

/** 官方默认 Base URL。 */
export const HAILUO_DEFAULT_BASE_URL = 'https://api.minimax.io'

/** 上游请求超时（毫秒）：提交与轮询都是单次短请求，取 30 秒。 */
export const HAILUO_TIMEOUT_MS = 30_000

/** 缺省模型（客户端不传 `model` 时用它；文生视频）。 */
export const HAILUO_DEFAULT_MODEL = 'MiniMax-Hailuo-2.3'

/** `extras` 的键名。 */
export const EXTRA_HAILUO_BASE_URL = 'baseUrl'

/** 解析海螺凭据（baseUrl 可选，留空用官方默认）。 */
export function parseHailuoCredential(input: unknown): ProviderCredential {
  return parseVideoChannelCredential(input, {
    providerId: HAILUO_PROVIDER_ID,
    displayName: '海螺 Hailuo',
    defaultBaseUrl: HAILUO_DEFAULT_BASE_URL,
    keySourceHint: 'KEY 去 MiniMax 开放平台 platform.minimax.io 申请（视频接口与对话接口的 KEY 各自申请，不要混用）。',
  })
}

/** 从凭据里读 Base URL（缺失返回 `''`，由调用方报错）。 */
export function hailuoBaseUrlOf(credential: ProviderCredential): string {
  return videoChannelBaseUrlOf(credential)
}

/** 拼提交地址。 */
export function hailuoSubmitUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/v1/video_generation`
}

/** 拼轮询地址。 */
export function hailuoQueryUrl(baseUrl: string, taskId: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/v1/query/video_generation?task_id=${encodeURIComponent(taskId)}`
}

/** 拼文件取回地址（成功后拿下载链接）。 */
export function hailuoRetrieveUrl(baseUrl: string, fileId: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/v1/files/retrieve?file_id=${encodeURIComponent(fileId)}`
}

// ─────────────────────────── 上游状态归一 ───────────────────────────

/**
 * 把上游任务状态归一成网关四态。
 *
 * 接受 v1 形态（`Preparing` / `Queueing` / `Processing` / `Success` /
 * `Fail`）与小写形态（`succeeded` / `failed` / `running` / `queued`）；
 * 认不出的非空状态一律当 `processing`。
 */
export function normalizeHailuoStatus(raw: unknown): VideoChannelTaskStatus {
  if (typeof raw !== 'string') return 'processing'
  const s = raw.trim().toLowerCase()
  if (s === 'success' || s === 'succeed' || s === 'succeeded' || s === 'completed' || s === 'done') return 'success'
  if (s === 'fail' || s === 'failed' || s === 'failure' || s === 'error' || s === 'cancelled') return 'failed'
  if (s === 'preparing' || s === 'queueing' || s === 'queued' || s === 'submitted' || s === 'pending' || s === 'created') return 'submitted'
  return 'processing'
}

/** 时长钳制：Hailuo 2.3 文生视频只支持 6 / 10 秒。 */
export function hailuoDurationSeconds(input?: number): number {
  if (input === undefined || !Number.isFinite(input) || input <= 6) return 6
  return 10
}

// ─────────────────────────── 提交 / 轮询 ───────────────────────────

/** 上游 401/403 的鉴权文案（提交、轮询、取文件三处共用）。 */
function hailuoAuthError(status: number): ProviderError {
  return new ProviderError({
    provider: HAILUO_PROVIDER_ID,
    message: `海螺上游鉴权失败（HTTP ${status}）：KEY 不对或已被上游停用，`
      + '请检查 apiKey 是否填对（MiniMax 视频 KEY 与对话 KEY 各自申请，不要混用）',
    httpStatus: status,
    retryable: true,
  })
}

/**
 * 提交视频生成任务（`POST {base}/v1/video_generation`）。
 *
 * 成功时上游回 `{task_id}`；401/403 单独给鉴权文案（单测锁定这句）。
 */
export async function submitHailuoVideo(
  credential: ProviderCredential,
  input: VideoSubmitInput,
  fetcher: typeof fetch = fetch,
): Promise<VideoSubmitResult> {
  const baseUrl = hailuoBaseUrlOf(credential)
  if (baseUrl === '') {
    throw new ProviderError({
      provider: HAILUO_PROVIDER_ID,
      message: '海螺凭据里没有 Base URL，请重新导入',
    })
  }
  const prompt = input.prompt.trim()
  if (prompt === '') {
    throw new ProviderError({ provider: HAILUO_PROVIDER_ID, message: '生视频缺少 prompt（提示词）', httpStatus: 400 })
  }
  let response: Response
  try {
    response = await fetcher(hailuoSubmitUrl(baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${credential.accessToken}`,
      },
      body: JSON.stringify({
        model: input.model,
        prompt,
        duration: hailuoDurationSeconds(input.duration),
        resolution: '1080P',
      }),
      signal: AbortSignal.timeout(HAILUO_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ProviderError({
      provider: HAILUO_PROVIDER_ID,
      message: `海螺任务提交失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  if (response.status === 401 || response.status === 403) throw hailuoAuthError(response.status)
  if (!response.ok) {
    throw new ProviderError({
      provider: HAILUO_PROVIDER_ID,
      message: `海螺任务提交失败（HTTP ${response.status}）`,
      httpStatus: response.status,
      retryable: response.status >= 500,
    })
  }
  let payload: unknown
  try {
    payload = (await response.json()) as unknown
  } catch {
    throw new ProviderError({
      provider: HAILUO_PROVIDER_ID,
      message: '海螺上游提交接口返回的不是合法 JSON',
    })
  }
  const top = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
  const upstreamId = typeof top['task_id'] === 'string' && top['task_id'] !== ''
    ? (top['task_id'] as string)
    : typeof top['taskId'] === 'string' && top['taskId'] !== ''
      ? (top['taskId'] as string)
      : typeof top['id'] === 'string' && top['id'] !== ''
        ? (top['id'] as string)
        : ''
  if (upstreamId === '') {
    throw new ProviderError({
      provider: HAILUO_PROVIDER_ID,
      message: '海螺上游提交成功但没有返回任务 id（task_id 字段缺失）',
    })
  }
  return { upstreamId }
}

/**
 * 成功后取文件下载地址（`GET {base}/v1/files/retrieve?file_id=`）。
 *
 * 上游回 `{file: {download_url}}`；只在轮询已是终态成功时调。
 */
export async function retrieveHailuoFile(
  credential: ProviderCredential,
  fileId: string,
  fetcher: typeof fetch = fetch,
): Promise<string> {
  const baseUrl = hailuoBaseUrlOf(credential)
  if (baseUrl === '') {
    throw new ProviderError({
      provider: HAILUO_PROVIDER_ID,
      message: '海螺凭据里没有 Base URL，请重新导入',
    })
  }
  let response: Response
  try {
    response = await fetcher(hailuoRetrieveUrl(baseUrl, fileId), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${credential.accessToken}`,
      },
      signal: AbortSignal.timeout(HAILUO_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ProviderError({
      provider: HAILUO_PROVIDER_ID,
      message: `海螺文件取回失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  if (response.status === 401 || response.status === 403) throw hailuoAuthError(response.status)
  if (!response.ok) {
    throw new ProviderError({
      provider: HAILUO_PROVIDER_ID,
      message: `海螺文件取回失败（HTTP ${response.status}）`,
      httpStatus: response.status,
      retryable: response.status >= 500,
    })
  }
  let payload: unknown
  try {
    payload = (await response.json()) as unknown
  } catch {
    throw new ProviderError({
      provider: HAILUO_PROVIDER_ID,
      message: '海螺文件接口返回的不是合法 JSON',
    })
  }
  const top = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
  const file = top['file'] !== null && typeof top['file'] === 'object' && !Array.isArray(top['file'])
    ? (top['file'] as Record<string, unknown>)
    : top
  const url = typeof file['download_url'] === 'string' && file['download_url'] !== ''
    ? (file['download_url'] as string)
    : typeof file['url'] === 'string' && file['url'] !== ''
      ? (file['url'] as string)
      : ''
  if (url === '') {
    throw new ProviderError({
      provider: HAILUO_PROVIDER_ID,
      message: '海螺文件接口成功但没有返回下载地址（file.download_url 字段缺失）',
    })
  }
  return url
}

/**
 * 轮询视频任务（`GET {base}/v1/query/video_generation?task_id=`）。
 *
 * 成功时再调一次文件接口拿 `download_url`（进行中不调）；
 * 失败时取上游的错误原因（`error` / `message` 字段）。
 */
export async function fetchHailuoVideoTask(
  credential: ProviderCredential,
  input: VideoFetchInput,
  fetcher: typeof fetch = fetch,
): Promise<VideoFetchResult> {
  const upstreamId = input.upstreamId
  const baseUrl = hailuoBaseUrlOf(credential)
  if (baseUrl === '') {
    throw new ProviderError({
      provider: HAILUO_PROVIDER_ID,
      message: '海螺凭据里没有 Base URL，请重新导入',
    })
  }
  let response: Response
  try {
    response = await fetcher(hailuoQueryUrl(baseUrl, upstreamId), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${credential.accessToken}`,
      },
      signal: AbortSignal.timeout(HAILUO_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ProviderError({
      provider: HAILUO_PROVIDER_ID,
      message: `海螺任务轮询失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  if (response.status === 401 || response.status === 403) throw hailuoAuthError(response.status)
  if (response.status === 404) {
    throw new ProviderError({
      provider: HAILUO_PROVIDER_ID,
      message: `海螺任务不存在（上游 404，任务 id ${upstreamId.slice(0, 40)} 可能已过期或不属于该账号）`,
      httpStatus: 404,
    })
  }
  if (!response.ok) {
    throw new ProviderError({
      provider: HAILUO_PROVIDER_ID,
      message: `海螺任务轮询失败（HTTP ${response.status}）`,
      httpStatus: response.status,
      retryable: response.status >= 500,
    })
  }
  let payload: unknown
  try {
    payload = (await response.json()) as unknown
  } catch {
    throw new ProviderError({
      provider: HAILUO_PROVIDER_ID,
      message: '海螺上游轮询接口返回的不是合法 JSON',
    })
  }
  const top = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
  const status = normalizeHailuoStatus(top['status'])
  const error = typeof top['error'] === 'string' && top['error'] !== ''
    ? (top['error'] as string).slice(0, 200)
    : typeof top['message'] === 'string' && top['message'] !== '' && status === 'failed'
      ? (top['message'] as string).slice(0, 200)
      : undefined
  if (status !== 'success') {
    return {
      upstreamId: typeof top['task_id'] === 'string' && top['task_id'] !== '' ? (top['task_id'] as string) : upstreamId,
      status,
      ...(error !== undefined ? { error } : {}),
    }
  }
  const fileId = typeof top['file_id'] === 'string' && top['file_id'] !== ''
    ? (top['file_id'] as string)
    : ''
  if (fileId === '') {
    throw new ProviderError({
      provider: HAILUO_PROVIDER_ID,
      message: '海螺任务已成功但上游没给 file_id，拿不到成片地址',
    })
  }
  const videoUrl = await retrieveHailuoFile(credential, fileId, fetcher)
  return {
    upstreamId: typeof top['task_id'] === 'string' && top['task_id'] !== '' ? (top['task_id'] as string) : upstreamId,
    status: 'success',
    videoUrl,
  }
}

// ─────────────────────────── Provider ───────────────────────────

export const hailuoProvider = {
  ...makeVideoChannelProvider({
  id: HAILUO_PROVIDER_ID,
  name: '海螺 Hailuo',
  loginBlockedReason:
    '海螺没有登录流程——请去 MiniMax 开放平台 platform.minimax.io 申请视频 KEY，粘贴导入'
    + '（视频 KEY 与对话 KEY 各自申请，不要混用）。',
  checkinBlockedReason: '海螺官方没有签到机制。',
  parseCredential: parseHailuoCredential,
  defaultModels: ['MiniMax-Hailuo-2.3', 'MiniMax-Hailuo-02'],
  chatHint: '只支持生视频任务：POST /v1/videos（model 用 hailuo/…）',
}),
  matchesShape(input: Record<string, unknown>) {
    return input['provider'] === 'hailuo'
  },
}
