/**
 * Sora 生视频任务通道（`sora`）供应商适配器。
 *
 * ## 定位
 *
 * ⚠️ **纠正一个前提：Sora 并非“没有公开 API”**。new-api 的 Sora 插件
 *（`plugins/tasks/sora/plugin.js`，见 `学习笔记-new-api.md` §1.3）走的
 * 是 **OpenAI 官方 Video API**（`POST /v1/videos`，模型 `sora-2` /
 * `sora-2-pro`），且 OpenAI 类型渠道（类型 1）也能直接跑同一套线格式。
 * 本文件按 OpenAI 官方 Video API 实现：提交视频生成任务 → 轮询。
 * **没有连过任何真实上游**（只有 mock 单测），第一次真实提交才是验证。
 *
 * ## 真正的限制：账号需开通视频权限
 *
 * Sora 的限制在**账号侧**，不在协议上：OpenAI 账号需要开通视频生成权限
 * 才能调 Video API。**未开通的账号会报 403**（见 `submitSoraVideo` /
 * `fetchSoraVideoTask` 的 403 文案）——那是权限问题，不是协议问题，
 * 动手前先在 OpenAI 控制台确认账号已开通视频权限。
 *
 * ## 鉴权
 *
 * 请求头 `Authorization: Bearer <KEY>`（OpenAI API KEY，`sk-` 开头）。
 *
 * ## 协议（OpenAI 官方 Video API）
 *
 * ```
 * POST https://api.openai.com/v1/videos   Authorization: Bearer <KEY>
 *   body: { "model": "sora-2", "prompt": "…", "seconds": 4, "size": "1280x720" }
 *   → { "id": "video_…", "object": "video", "status": "queued", "progress": 0 }
 * GET  https://api.openai.com/v1/videos/{id}   Authorization: Bearer <KEY>
 *   → { "id": "video_…", "status": "in_progress", "progress": 42 }
 *   → { "id": "video_…", "status": "completed", "progress": 100 }
 * GET  https://api.openai.com/v1/videos/{id}/content   Authorization: Bearer <KEY>
 *   → 视频字节（见 {@link fetchSoraVideoContent}）
 * ```
 *
 * `baseUrl` 填 `https://api.openai.com` 或 `https://api.openai.com/v1`
 * 都行（末尾 `/v1` 会自动归一，不会拼出双份 `/v1/v1`）。
 *
 * 上游任务状态归一成网关四态 `submitted | processing | success | failed`
 *（见 {@link normalizeSoraStatus}）。
 * ⚠️ **轮询响应里没有成片直链**：完成后的视频要走 `/content` 接口下载
 *（网关在 `GET /v1/videos/{taskId}/content` 上代理这一步，见
 * `gateway/tasks.ts` 的 `handleVideoChannelContent`）。
 * Remix（`POST /v1/videos/{id}/remix`）不在本文件里，需要时再接。
 *
 * ## 凭据形态（`/admin/import` 接受的 JSON）
 *
 * ```json
 * { "provider": "sora", "apiKey": "sk-…" }
 * ```
 *
 * `baseUrl` 可选（留空用官方默认 `https://api.openai.com/v1`）。
 * 注意：与对话供应商 `openai` 是同一套 KEY 体系、不同接口——
 * 账号必须开通视频权限，否则 403。
 *
 * ## 能力
 *
 * `chat: false`（Sora 没有对话）、`listModels: true`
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
export const SORA_PROVIDER_ID = 'sora'

/** 官方默认 Base URL（OpenAI API）。 */
export const SORA_DEFAULT_BASE_URL = 'https://api.openai.com/v1'

/** 上游请求超时（毫秒）：提交与轮询都是单次短请求，取 30 秒。 */
export const SORA_TIMEOUT_MS = 30_000

/** 缺省模型（客户端不传 `model` 时用它）。 */
export const SORA_DEFAULT_MODEL = 'sora-2'

/** `extras` 的键名。 */
export const EXTRA_SORA_BASE_URL = 'baseUrl'

/** 解析 Sora 凭据（baseUrl 可选，留空用 OpenAI 官方默认）。 */
export function parseSoraCredential(input: unknown): ProviderCredential {
  return parseVideoChannelCredential(input, {
    providerId: SORA_PROVIDER_ID,
    displayName: 'Sora',
    defaultBaseUrl: SORA_DEFAULT_BASE_URL,
    keySourceHint:
      'KEY 用 OpenAI API KEY（`sk-` 开头，platform.openai.com 申请）；'
      + '账号必须已开通视频生成权限，否则上游报 403。',
  })
}

/** 从凭据里读 Base URL（缺失返回 `''`，由调用方报错）。 */
export function soraBaseUrlOf(credential: ProviderCredential): string {
  return videoChannelBaseUrlOf(credential)
}

/** 去掉 base 尾部的 `/v1`（用户填 `https://api.openai.com` 或 `…/v1` 都行）。 */
function soraBaseRoot(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')
}

/** 拼提交地址。 */
export function soraSubmitUrl(baseUrl: string): string {
  return `${soraBaseRoot(baseUrl)}/v1/videos`
}

/** 拼轮询地址。 */
export function soraFetchUrl(baseUrl: string, videoId: string): string {
  return `${soraBaseRoot(baseUrl)}/v1/videos/${encodeURIComponent(videoId)}`
}

/** 拼取片地址（完成后的视频字节）。 */
export function soraContentUrl(baseUrl: string, videoId: string): string {
  return `${soraBaseRoot(baseUrl)}/v1/videos/${encodeURIComponent(videoId)}/content`
}

// ─────────────────────────── 上游状态归一 ───────────────────────────

/**
 * 把上游任务状态归一成网关四态。
 *
 * 接受 OpenAI Video API 形态（`queued` / `in_progress` / `completed` /
 * `failed`）与通用形态（`processing` / `success` / `cancelled`）；
 * 认不出的非空状态一律当 `processing`。
 */
export function normalizeSoraStatus(raw: unknown): VideoChannelTaskStatus {
  if (typeof raw !== 'string') return 'processing'
  const s = raw.trim().toLowerCase()
  if (s === 'completed' || s === 'complete' || s === 'success' || s === 'succeed' || s === 'succeeded' || s === 'done') return 'success'
  if (s === 'failed' || s === 'fail' || s === 'failure' || s === 'error' || s === 'cancelled') return 'failed'
  if (s === 'queued' || s === 'pending' || s === 'submitted' || s === 'created') return 'submitted'
  return 'processing'
}

/** 时长钳制：Sora 只支持 4 / 8 / 12 秒。 */
export function soraSeconds(input?: number): number {
  if (input === undefined || !Number.isFinite(input) || input <= 4) return 4
  if (input <= 8) return 8
  return 12
}

/** 画幅 → OpenAI `size`（只支持四档，其余回落 1280x720）。 */
export function soraSize(ratio?: string): string {
  if (ratio === '720x1280' || ratio === '1280x720' || ratio === '1024x1792' || ratio === '1792x1024') return ratio
  if (ratio === '9:16') return '720x1280'
  return '1280x720'
}

// ─────────────────────────── 提交 / 轮询 / 取片 ───────────────────────────

/** 上游 401/403 的鉴权文案（403 单独点出“账号未开通视频权限”）。 */
function soraAuthError(status: number): ProviderError {
  if (status === 403) {
    return new ProviderError({
      provider: SORA_PROVIDER_ID,
      message:
        'Sora 上游拒绝访问（HTTP 403）：该 OpenAI 账号**未开通视频生成权限**'
        + '——这是账号权限问题，不是协议问题；请先在 OpenAI 控制台确认账号已开通视频权限，'
        + '再检查 apiKey 是否填对',
      httpStatus: 403,
      retryable: true,
    })
  }
  return new ProviderError({
    provider: SORA_PROVIDER_ID,
    message: `Sora 上游鉴权失败（HTTP ${status}）：KEY 不对或已被上游停用，请检查 apiKey 是否填对`,
    httpStatus: status,
    retryable: true,
  })
}

/**
 * 提交视频生成任务（`POST {base}/v1/videos`）。
 *
 * 成功时上游回 `{id: "video_…", status: "queued"}`；403 说明账号
 * 未开通视频权限（单测锁定这句）。
 */
export async function submitSoraVideo(
  credential: ProviderCredential,
  input: VideoSubmitInput,
  fetcher: typeof fetch = fetch,
): Promise<VideoSubmitResult> {
  const baseUrl = soraBaseUrlOf(credential)
  if (baseUrl === '') {
    throw new ProviderError({
      provider: SORA_PROVIDER_ID,
      message: 'Sora 凭据里没有 Base URL，请重新导入',
    })
  }
  const prompt = input.prompt.trim()
  if (prompt === '') {
    throw new ProviderError({ provider: SORA_PROVIDER_ID, message: '生视频缺少 prompt（提示词）', httpStatus: 400 })
  }
  let response: Response
  try {
    response = await fetcher(soraSubmitUrl(baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${credential.accessToken}`,
      },
      body: JSON.stringify({
        model: input.model,
        prompt,
        seconds: soraSeconds(input.duration),
        size: soraSize(input.ratio),
      }),
      signal: AbortSignal.timeout(SORA_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ProviderError({
      provider: SORA_PROVIDER_ID,
      message: `Sora 任务提交失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  if (response.status === 401 || response.status === 403) throw soraAuthError(response.status)
  if (!response.ok) {
    throw new ProviderError({
      provider: SORA_PROVIDER_ID,
      message: `Sora 任务提交失败（HTTP ${response.status}）`,
      httpStatus: response.status,
      retryable: response.status >= 500,
    })
  }
  let payload: unknown
  try {
    payload = (await response.json()) as unknown
  } catch {
    throw new ProviderError({
      provider: SORA_PROVIDER_ID,
      message: 'Sora 上游提交接口返回的不是合法 JSON',
    })
  }
  const top = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
  const upstreamId = typeof top['id'] === 'string' && top['id'] !== ''
    ? (top['id'] as string)
    : typeof top['task_id'] === 'string' && top['task_id'] !== ''
      ? (top['task_id'] as string)
      : ''
  if (upstreamId === '') {
    throw new ProviderError({
      provider: SORA_PROVIDER_ID,
      message: 'Sora 上游提交成功但没有返回视频 id（id 字段缺失）',
    })
  }
  return { upstreamId }
}

/**
 * 轮询视频任务（`GET {base}/v1/videos/{id}`）。
 *
 * 上游回 `{id, status, progress, error?}`；完成时没有直链
 *（`videoUrl` 恒为 undefined，取片走 `/content`，见
 * {@link fetchSoraVideoContent}）。
 */
export async function fetchSoraVideoTask(
  credential: ProviderCredential,
  input: VideoFetchInput,
  fetcher: typeof fetch = fetch,
): Promise<VideoFetchResult> {
  const upstreamId = input.upstreamId
  const baseUrl = soraBaseUrlOf(credential)
  if (baseUrl === '') {
    throw new ProviderError({
      provider: SORA_PROVIDER_ID,
      message: 'Sora 凭据里没有 Base URL，请重新导入',
    })
  }
  let response: Response
  try {
    response = await fetcher(soraFetchUrl(baseUrl, upstreamId), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${credential.accessToken}`,
      },
      signal: AbortSignal.timeout(SORA_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ProviderError({
      provider: SORA_PROVIDER_ID,
      message: `Sora 任务轮询失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  if (response.status === 401 || response.status === 403) throw soraAuthError(response.status)
  if (response.status === 404) {
    throw new ProviderError({
      provider: SORA_PROVIDER_ID,
      message: `Sora 视频不存在（上游 404，视频 id ${upstreamId.slice(0, 40)} 可能已过期或不属于该账号）`,
      httpStatus: 404,
    })
  }
  if (!response.ok) {
    throw new ProviderError({
      provider: SORA_PROVIDER_ID,
      message: `Sora 任务轮询失败（HTTP ${response.status}）`,
      httpStatus: response.status,
      retryable: response.status >= 500,
    })
  }
  let payload: unknown
  try {
    payload = (await response.json()) as unknown
  } catch {
    throw new ProviderError({
      provider: SORA_PROVIDER_ID,
      message: 'Sora 上游轮询接口返回的不是合法 JSON',
    })
  }
  const top = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
  const status = normalizeSoraStatus(top['status'])
  const progress = parseVideoProgress(top['progress'])
  let error: string | undefined
  const rawError = top['error']
  if (typeof rawError === 'string' && rawError !== '') error = rawError.slice(0, 200)
  else if (rawError !== null && typeof rawError === 'object' && !Array.isArray(rawError)) {
    const message = (rawError as Record<string, unknown>)['message']
    if (typeof message === 'string' && message !== '') error = message.slice(0, 200)
  }
  return {
    upstreamId: typeof top['id'] === 'string' && top['id'] !== '' ? (top['id'] as string) : upstreamId,
    status,
    ...(progress !== undefined ? { progress } : {}),
    ...(error !== undefined ? { error } : {}),
  }
}

/**
 * 取完成后的视频字节（`GET {base}/v1/videos/{id}/content`）。
 *
 * 上游直接回视频字节（不是 JSON）；网关在
 * `GET /v1/videos/{taskId}/content` 上把这个响应原样透传给客户端。
 * 未完成时上游一般报 4xx，由调用方按状态码处理。
 */
export async function fetchSoraVideoContent(
  credential: ProviderCredential,
  upstreamId: string,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  const baseUrl = soraBaseUrlOf(credential)
  if (baseUrl === '') {
    throw new ProviderError({
      provider: SORA_PROVIDER_ID,
      message: 'Sora 凭据里没有 Base URL，请重新导入',
    })
  }
  let response: Response
  try {
    response = await fetcher(soraContentUrl(baseUrl, upstreamId), {
      method: 'GET',
      headers: {
        Accept: 'video/*',
        Authorization: `Bearer ${credential.accessToken}`,
      },
      signal: AbortSignal.timeout(SORA_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ProviderError({
      provider: SORA_PROVIDER_ID,
      message: `Sora 取片失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  if (response.status === 401 || response.status === 403) throw soraAuthError(response.status)
  if (!response.ok) {
    throw new ProviderError({
      provider: SORA_PROVIDER_ID,
      message: `Sora 取片失败（HTTP ${response.status}）`,
      httpStatus: response.status,
      retryable: response.status >= 500,
    })
  }
  return response
}

// ─────────────────────────── Provider ───────────────────────────

export const soraProvider = {
  ...makeVideoChannelProvider({
  id: SORA_PROVIDER_ID,
  name: 'Sora',
  loginBlockedReason:
    'Sora 没有登录流程——请用 OpenAI API KEY（`sk-` 开头，platform.openai.com 申请）粘贴导入；'
    + '账号必须已开通视频生成权限，否则上游报 403。',
  checkinBlockedReason: 'Sora 官方没有签到机制。',
  parseCredential: parseSoraCredential,
  defaultModels: ['sora-2', 'sora-2-pro'],
  chatHint: '只支持生视频任务：POST /v1/videos（model 用 sora/…）',
}),
  matchesShape(input: Record<string, unknown>) {
    return input['provider'] === 'sora'
  },
}
