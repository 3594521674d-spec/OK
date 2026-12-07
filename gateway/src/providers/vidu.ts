/**
 * Vidu 生数生视频任务通道（`vidu`）供应商适配器。
 *
 * ## 定位
 *
 * Vidu **有官方 API**（生数科技，`https://api.vidu.com`），本文件按
 * 官方 ent/v2 接口 + new-api 的 Vidu 任务插件
 *（`plugins/tasks/vidu/plugin.js`，见 `学习笔记-new-api.md` §1.3）
 * 实现：提交视频生成任务 → 轮询取片。
 * **没有连过任何真实上游**（只有 mock 单测），第一次真实提交才是验证。
 *
 * ## 鉴权
 *
 * 请求头 `Authorization: Token <KEY>`——**注意不是 Bearer**。
 * KEY 去 Vidu 官网（platform.vidu.com）「API Keys」里创建（`vda_` 开头）。
 * 走下游 new-api 中转时才用 `Bearer <KEY>` 且路径前加 `/vidu`——
 * 本文件只实现直连官方形态（中转形态见学习笔记 §1.3，不在此展开）。
 *
 * ## 协议
 *
 * ```
 * POST {base}/ent/v2/text2video   Authorization: Token <KEY>
 *   body: { "model": "viduq3-pro", "prompt": "…", "duration": 5,
 *           "resolution": "1080p", "aspect_ratio": "16:9" }
 *   → { "task_id": "…" }
 * GET  {base}/ent/v2/tasks/{task_id}/creations   Authorization: Token <KEY>
 *   → { "state": "success",
 *       "creations": [{ "url": "https://…", "cover_url": "https://…" }] }
 * ```
 *
 * 任务生命周期：`created → queueing → processing → success | failed`
 *（归一成网关四态，见 {@link normalizeViduStatus}）。
 * ⚠️ 成片与封面链接 24 小时后过期，拿到后应尽快下载。
 *
 * ## 凭据形态（`/admin/import` 接受的 JSON）
 *
 * ```json
 * { "provider": "vidu", "apiKey": "vda-…" }
 * ```
 *
 * `baseUrl` 可选（留空用官方默认 `https://api.vidu.com`）。
 *
 * ## 能力
 *
 * `chat: false`（Vidu 没有对话）、`listModels: true`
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
export const VIDU_PROVIDER_ID = 'vidu'

/** 官方默认 Base URL。 */
export const VIDU_DEFAULT_BASE_URL = 'https://api.vidu.com'

/** 上游请求超时（毫秒）：提交与轮询都是单次短请求，取 30 秒。 */
export const VIDU_TIMEOUT_MS = 30_000

/** 缺省模型（客户端不传 `model` 时用它）。 */
export const VIDU_DEFAULT_MODEL = 'viduq3-pro'

/** `extras` 的键名。 */
export const EXTRA_VIDU_BASE_URL = 'baseUrl'

/** 解析 Vidu 凭据（baseUrl 可选，留空用官方默认）。 */
export function parseViduCredential(input: unknown): ProviderCredential {
  return parseVideoChannelCredential(input, {
    providerId: VIDU_PROVIDER_ID,
    displayName: 'Vidu 生数',
    defaultBaseUrl: VIDU_DEFAULT_BASE_URL,
    keySourceHint: 'KEY 去 Vidu 官网 platform.vidu.com「API Keys」里创建（`vda_` 开头）。',
  })
}

/** 从凭据里读 Base URL（缺失返回 `''`，由调用方报错）。 */
export function viduBaseUrlOf(credential: ProviderCredential): string {
  return videoChannelBaseUrlOf(credential)
}

/** 拼提交地址。 */
export function viduSubmitUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/ent/v2/text2video`
}

/** 拼轮询地址。 */
export function viduFetchUrl(baseUrl: string, taskId: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/ent/v2/tasks/${encodeURIComponent(taskId)}/creations`
}

// ─────────────────────────── 上游状态归一 ───────────────────────────

/**
 * 把上游任务状态归一成网关四态。
 *
 * 接受官方形态（`created` / `queueing` / `processing` / `success` /
 * `failed`）与通用形态（`submitted` / `succeed`）；认不出的非空状态
 * 一律当 `processing`（任务还在跑是最安全的假设，客户端会继续轮询）。
 */
export function normalizeViduStatus(raw: unknown): VideoChannelTaskStatus {
  if (typeof raw !== 'string') return 'processing'
  const s = raw.trim().toLowerCase()
  if (s === 'success' || s === 'succeed' || s === 'succeeded' || s === 'completed' || s === 'done') return 'success'
  if (s === 'failed' || s === 'fail' || s === 'failure' || s === 'error') return 'failed'
  if (s === 'created' || s === 'queueing' || s === 'queued' || s === 'submitted' || s === 'pending') return 'submitted'
  return 'processing'
}

// ─────────────────────────── 提交 / 轮询 ───────────────────────────

/**
 * 提交文生视频任务（`POST {base}/ent/v2/text2video`）。
 *
 * 成功时上游回 `{task_id}`（有的实现包在 `data` 里）；401/403 单独给
 * 鉴权文案（单测锁定这句；注意 Vidu 的头是 `Token <KEY>`，不是 Bearer）。
 */
export async function submitViduVideo(
  credential: ProviderCredential,
  input: VideoSubmitInput,
  fetcher: typeof fetch = fetch,
): Promise<VideoSubmitResult> {
  const baseUrl = viduBaseUrlOf(credential)
  if (baseUrl === '') {
    throw new ProviderError({
      provider: VIDU_PROVIDER_ID,
      message: 'Vidu 凭据里没有 Base URL，请重新导入',
    })
  }
  const prompt = input.prompt.trim()
  if (prompt === '') {
    throw new ProviderError({ provider: VIDU_PROVIDER_ID, message: '生视频缺少 prompt（提示词）', httpStatus: 400 })
  }
  let response: Response
  try {
    response = await fetcher(viduSubmitUrl(baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Token ${credential.accessToken}`,
      },
      body: JSON.stringify({
        model: input.model,
        prompt,
        duration: input.duration !== undefined && Number.isFinite(input.duration) ? Math.floor(input.duration) : 5,
        resolution: '1080p',
        ...(input.ratio !== undefined && input.ratio !== '' ? { aspect_ratio: input.ratio } : {}),
      }),
      signal: AbortSignal.timeout(VIDU_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ProviderError({
      provider: VIDU_PROVIDER_ID,
      message: `Vidu 任务提交失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  if (response.status === 401 || response.status === 403) {
    throw new ProviderError({
      provider: VIDU_PROVIDER_ID,
      message: `Vidu 上游鉴权失败（HTTP ${response.status}）：KEY 不对或已被上游停用，`
        + '请检查 apiKey 是否填对（Vidu 的头是 `Token <KEY>`，不是 Bearer）',
      httpStatus: response.status,
      retryable: true,
    })
  }
  if (!response.ok) {
    throw new ProviderError({
      provider: VIDU_PROVIDER_ID,
      message: `Vidu 任务提交失败（HTTP ${response.status}）`,
      httpStatus: response.status,
      retryable: response.status >= 500,
    })
  }
  let payload: unknown
  try {
    payload = (await response.json()) as unknown
  } catch {
    throw new ProviderError({
      provider: VIDU_PROVIDER_ID,
      message: 'Vidu 上游提交接口返回的不是合法 JSON',
    })
  }
  const top = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
  const data = top['data'] !== null && typeof top['data'] === 'object' && !Array.isArray(top['data'])
    ? (top['data'] as Record<string, unknown>)
    : top
  const upstreamId = typeof data['task_id'] === 'string' && data['task_id'] !== ''
    ? (data['task_id'] as string)
    : typeof data['taskId'] === 'string' && data['taskId'] !== ''
      ? (data['taskId'] as string)
      : typeof data['id'] === 'string' && data['id'] !== ''
        ? (data['id'] as string)
        : ''
  if (upstreamId === '') {
    throw new ProviderError({
      provider: VIDU_PROVIDER_ID,
      message: 'Vidu 上游提交成功但没有返回任务 id（task_id 字段缺失）',
    })
  }
  return { upstreamId }
}

/**
 * 轮询视频任务（`GET {base}/ent/v2/tasks/{id}/creations`）。
 *
 * 上游回 `{state, creations: [{url, cover_url}]}`；成功时取第一条
 * 成片的 URL（`url` 缺失时回落 `video_url` / `nomark_uri`）。
 */
export async function fetchViduVideoTask(
  credential: ProviderCredential,
  input: VideoFetchInput,
  fetcher: typeof fetch = fetch,
): Promise<VideoFetchResult> {
  const upstreamId = input.upstreamId
  const baseUrl = viduBaseUrlOf(credential)
  if (baseUrl === '') {
    throw new ProviderError({
      provider: VIDU_PROVIDER_ID,
      message: 'Vidu 凭据里没有 Base URL，请重新导入',
    })
  }
  let response: Response
  try {
    response = await fetcher(viduFetchUrl(baseUrl, upstreamId), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Token ${credential.accessToken}`,
      },
      signal: AbortSignal.timeout(VIDU_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ProviderError({
      provider: VIDU_PROVIDER_ID,
      message: `Vidu 任务轮询失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  if (response.status === 401 || response.status === 403) {
    throw new ProviderError({
      provider: VIDU_PROVIDER_ID,
      message: `Vidu 上游鉴权失败（HTTP ${response.status}）：KEY 不对或已被上游停用，请检查 apiKey 是否填对`,
      httpStatus: response.status,
      retryable: true,
    })
  }
  if (response.status === 404) {
    throw new ProviderError({
      provider: VIDU_PROVIDER_ID,
      message: `Vidu 任务不存在（上游 404，任务 id ${upstreamId.slice(0, 40)} 可能已过期或不属于该账号）`,
      httpStatus: 404,
    })
  }
  if (!response.ok) {
    throw new ProviderError({
      provider: VIDU_PROVIDER_ID,
      message: `Vidu 任务轮询失败（HTTP ${response.status}）`,
      httpStatus: response.status,
      retryable: response.status >= 500,
    })
  }
  let payload: unknown
  try {
    payload = (await response.json()) as unknown
  } catch {
    throw new ProviderError({
      provider: VIDU_PROVIDER_ID,
      message: 'Vidu 上游轮询接口返回的不是合法 JSON',
    })
  }
  const top = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
  const data = top['data'] !== null && typeof top['data'] === 'object' && !Array.isArray(top['data'])
    ? (top['data'] as Record<string, unknown>)
    : top
  const status = normalizeViduStatus(data['state'] ?? data['status'])
  let videoUrl: string | undefined
  const creations = data['creations']
  if (Array.isArray(creations) && creations.length > 0) {
    const first = creations[0] as Record<string, unknown>
    for (const key of ['url', 'video_url', 'nomark_uri']) {
      if (typeof first[key] === 'string' && (first[key] as string) !== '') {
        videoUrl = first[key] as string
        break
      }
    }
  }
  if (videoUrl === undefined && typeof data['video_url'] === 'string' && (data['video_url'] as string) !== '') {
    videoUrl = data['video_url'] as string
  }
  const error = typeof data['err_msg'] === 'string' && data['err_msg'] !== ''
    ? (data['err_msg'] as string).slice(0, 200)
    : typeof data['error'] === 'string' && data['error'] !== ''
      ? (data['error'] as string).slice(0, 200)
      : undefined
  return {
    upstreamId: typeof data['task_id'] === 'string' && data['task_id'] !== '' ? (data['task_id'] as string) : upstreamId,
    status,
    ...(videoUrl !== undefined ? { videoUrl } : {}),
    ...(error !== undefined ? { error } : {}),
  }
}

// ─────────────────────────── Provider ───────────────────────────

export const viduProvider = {
  ...makeVideoChannelProvider({
  id: VIDU_PROVIDER_ID,
  name: 'Vidu 生数',
  loginBlockedReason:
    'Vidu 没有登录流程——请去 Vidu 官网 platform.vidu.com「API Keys」里创建 KEY，粘贴导入。',
  checkinBlockedReason: 'Vidu 官方没有签到机制。',
  parseCredential: parseViduCredential,
  defaultModels: ['viduq3-pro', 'viduq3-turbo', 'viduq2'],
  chatHint: '只支持生视频任务：POST /v1/videos（model 用 vidu/…）',
}),
  matchesShape(input: Record<string, unknown>) {
    return input['provider'] === 'vidu'
  },
}
