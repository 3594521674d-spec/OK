/**
 * Flux 直连生图通道（`flux`）供应商适配器。
 *
 * ## 定位
 *
 * Flux（Black Forest Labs）没有「一家官方生图 API」可直调 ——
 * 能用的有三条形态，本文件三条都接，按凭据的 `mode` / `baseUrl`
 * 分流（见 {@link detectFluxMode}）：
 *
 * | mode | 上游 | 同步/异步 | 鉴权头 |
 * |---|---|---|---|
 * | `fal`（缺省） | fal.ai | 同步（`POST {base}/fal-ai/…` 直接回图） | `Authorization: Key <KEY>` |
 * | `bfl` | black-forest-labs 官方 `api.bfl.ai` | 异步（提交 → 轮询 `polling_url`） | `x-key: <KEY>` |
 * | `openai-compatible` | 任意 OpenAI 兼容生图端点 | 同步（OpenAI Images 形状） | `Authorization: Bearer <KEY>` |
 *
 * ⚠️ **三家都没有连过任何真实上游**（只有 mock 单测）。第一次真实提交
 * 才是验证；最可能在第一次真实调用时暴露问题的是：
 * fal 的模型路径（`fal-ai/flux-pro/v1.1` 这类名字是否与 fal 当时在架的
 * 一致）、BFL 的轮询字段（`polling_url` / `Ready` 状态名是否与文档一致）、
 * OpenAI 兼容形态那家的 `size`/`n` 是否照单全收。
 *
 * ## 各家协议（公开端点）
 *
 * ```
 * fal:  POST https://fal.run/fal-ai/flux-pro/v1.1
 *         Authorization: Key <KEY>
 *         body: { "prompt": "…", "image_size": "landscape_16_9", "num_images": 1 }
 *         → { "images": [{ "url": "https://…" }] }
 * bfl:  POST https://api.bfl.ai/v1/flux-pro-1.1
 *         x-key: <KEY>
 *         body: { "prompt": "…", "width": 1024, "height": 1024 }
 *         → { "id": "…", "polling_url": "https://api.bfl.ai/v1/get_result?id=…" }
 *       GET  {polling_url}   x-key: <KEY>
 *         → { "status": "Ready", "result": { "sample": "https://…" } }
 *         → { "status": "Pending" } / { "status": "Error", "error": "…" }
 * openai-compatible:
 *       POST {base}/images/generations
 *         Authorization: Bearer <KEY>
 *         body: { "model": "…", "prompt": "…", "size": "1024x1024", "n": 1 }
 *         → { "data": [{ "url": "https://…" }] }
 * ```
 *
 * ⚠️ fal 的鉴权头是 `Key` 不是 `Bearer`（fal 文档原样）；BFL 用
 * `x-key`。写错头上游直接 401 —— 单测锁定了这两个头。
 *
 * ## 凭据形态（`/admin/import` 接受的 JSON）
 *
 * ```json
 * { "provider": "flux", "apiKey": "…", "mode": "fal", "nickname": "我的 Flux（fal）" }
 * { "provider": "flux", "apiKey": "…", "baseUrl": "https://api.bfl.ai", "mode": "bfl" }
 * { "provider": "flux", "apiKey": "sk-…", "baseUrl": "https://example.com/v1", "mode": "openai-compatible", "models": ["flux-pro"] }
 * ```
 *
 * `baseUrl` 可选（不填时 fal 用 `https://fal.run`、bfl 用
 * `https://api.bfl.ai`、openai-compatible 必须填）；`mode` 可选，
 * 不填时按 `baseUrl` 的 host 自动判断（见 {@link detectFluxMode}），
 * 什么都没填就是 fal。KEY 去哪拿：fal 去 fal.ai → API Keys；
 * BFL 去 api.bfl.ai（Black Forest Labs 官网）申请；OpenAI 兼容形态
 * 去那家中转站复制 KEY。
 *
 * ## 能力
 *
 * `chat: false`（Flux 只生图）、`listModels: true`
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
export const FLUX_PROVIDER_ID = 'flux'

/** fal.ai 默认 Base URL（同步端点 `https://fal.run/fal-ai/…`）。 */
export const FLUX_FAL_DEFAULT_BASE_URL = 'https://fal.run'
/** BFL 官方默认 Base URL。 */
export const FLUX_BFL_DEFAULT_BASE_URL = 'https://api.bfl.ai'

/** 上游请求超时（毫秒）：fal 同步约 30 秒；BFL 提交是短请求，轮询另算。 */
export const FLUX_TIMEOUT_MS = 90_000

/** 缺省模型（fal 形态的模型路径；bfl / openai-compatible 形态见各自小节）。 */
export const FLUX_DEFAULT_MODEL = 'fal-ai/flux-pro/v1.1'
/** BFL 形态的缺省模型。 */
export const FLUX_BFL_DEFAULT_MODEL = 'flux-pro-1.1'

/** 静态模型表（三种形态的模型名都列在这里；用哪条形态以凭据的 mode 为准）。 */
export const FLUX_STATIC_MODELS: readonly string[] = [
  'fal-ai/flux-pro/v1.1',
  'fal-ai/flux-schnell',
  'fal-ai/flux-dev',
  'flux-pro-1.1',
  'flux-pro',
  'flux-dev',
]

/** `extras` 的键名。 */
export const EXTRA_FLUX_BASE_URL = 'baseUrl'
export const EXTRA_FLUX_MODE = 'mode'
export const EXTRA_FLUX_MODELS = 'models'

/** Flux 的三种上游形态。 */
export type FluxMode = 'fal' | 'bfl' | 'openai-compatible'

/** BFL 轮询上限（次）× 间隔：10 次 × 3 秒（BFL 官方建议轮询间隔 500ms–数秒）。 */
export const FLUX_BFL_MAX_POLLS = 10
/** BFL 轮询间隔（毫秒）。 */
export const FLUX_BFL_POLL_INTERVAL_MS = 3_000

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

/**
 * 按 `baseUrl` 的 host 自动判断形态（`mode` 没填时用）：
 *
 * - host 含 `fal.run` / `fal.ai` → `fal`；
 * - host 含 `bfl.ai` → `bfl`；
 * - 其余 → `openai-compatible`（任意 OpenAI 兼容生图端点）。
 *
 * ⚠️ 自动判断只是省事：`mode` 显式填了就以填的为准（见
 * {@link fluxModeOf}）。
 */
export function detectFluxMode(baseUrl: string): FluxMode {
  let host = ''
  try {
    host = new URL(baseUrl).host.toLowerCase()
  } catch {
    return 'fal'
  }
  if (host.includes('fal.run') || host.includes('fal.ai')) return 'fal'
  if (host.includes('bfl.ai')) return 'bfl'
  return 'openai-compatible'
}

/** 从凭据里读形态（`mode` 没填时按 Base URL 自动判断）。 */
export function fluxModeOf(credential: ProviderCredential): FluxMode {
  const raw = credential.extras[EXTRA_FLUX_MODE]
  if (raw === 'fal' || raw === 'bfl' || raw === 'openai-compatible') return raw
  return detectFluxMode(fluxBaseUrlOf(credential))
}

/** 从凭据里读 Base URL（缺失时按形态给官方默认）。 */
export function fluxBaseUrlOf(credential: ProviderCredential): string {
  const v = credential.extras[EXTRA_FLUX_BASE_URL]
  if (typeof v === 'string' && v !== '') return v
  const mode = credential.extras[EXTRA_FLUX_MODE]
  if (mode === 'bfl') return FLUX_BFL_DEFAULT_BASE_URL
  return FLUX_FAL_DEFAULT_BASE_URL
}

/** 从凭据里读用户填的模型列表（未填返回 `[]`）。 */
export function fluxConfiguredModelsOf(credential: ProviderCredential): string[] {
  const raw = credential.extras[EXTRA_FLUX_MODELS]
  if (typeof raw !== 'string' || raw === '') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

/** 解析 Flux 凭据（baseUrl/mode 可选，缺省 fal）。 */
export function parseFluxCredential(input: unknown): ProviderCredential {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ProviderError({
      provider: FLUX_PROVIDER_ID,
      message:
        'Flux 的凭据必须是一个 JSON 对象，至少含 `apiKey`。'
        + '示例：{"provider": "flux", "apiKey": "…", "mode": "fal"}。'
        + 'KEY 去哪拿：fal 去 fal.ai → API Keys；BFL 去 api.bfl.ai 申请；'
        + 'OpenAI 兼容形态去那家中转站复制 KEY。',
    })
  }
  const source = unwrap(input as Record<string, unknown>)
  const apiKey = readString(source, ['apiKey', 'api_key', 'key'])
  if (apiKey === undefined) {
    throw new ProviderError({
      provider: FLUX_PROVIDER_ID,
      message: '缺少 API KEY（`apiKey` / `api_key` / `key`）：fal 去 fal.ai → API Keys 建；BFL 去 api.bfl.ai 申请。',
    })
  }
  const modeRaw = readString(source, ['mode', 'endpoint', 'endpointMode'])
  let mode: FluxMode | undefined
  if (modeRaw !== undefined) {
    const m = modeRaw.trim().toLowerCase()
    if (m === 'fal' || m === 'bfl' || m === 'openai-compatible' || m === 'openai' || m === 'compatible') {
      mode = m === 'openai' || m === 'compatible' ? 'openai-compatible' : m
    } else {
      throw new ProviderError({
        provider: FLUX_PROVIDER_ID,
        message: `形态 mode 不认得「${modeRaw}」：只能填 fal（fal.ai）/ bfl（BFL 官方）/ openai-compatible。`,
      })
    }
  }
  const baseUrlRaw = readString(source, ['baseUrl', 'base_url', 'endpoint', 'url'])
  let baseUrl: string
  if (baseUrlRaw !== undefined) {
    baseUrl = normalizeBaseUrl(baseUrlRaw)
  } else if (mode === 'bfl') {
    baseUrl = FLUX_BFL_DEFAULT_BASE_URL
  } else if (mode === 'openai-compatible') {
    throw new ProviderError({
      provider: FLUX_PROVIDER_ID,
      message: 'OpenAI 兼容形态必须填 baseUrl（那家中转站给的地址，如 https://example.com/v1）。',
    })
  } else {
    baseUrl = FLUX_FAL_DEFAULT_BASE_URL
  }
  const effectiveMode = mode ?? detectFluxMode(baseUrl)
  const models = parseStringList(source['models'] ?? source['modelList'] ?? source['model_list'])
  if (models !== undefined && models.length === 0) {
    throw new ProviderError({
      provider: FLUX_PROVIDER_ID,
      message: '模型列表 `models` 填了但解析后为空：请填模型名（数组，或逗号/换行分隔）。',
    })
  }
  const nickname = readString(source, ['nickname', 'name', 'label'])
  const uid = `${FLUX_PROVIDER_ID}-${openAiCompatibleFingerprint(`${baseUrl}\0${effectiveMode}\0${apiKey}`).slice(0, 16)}`
  return {
    provider: FLUX_PROVIDER_ID,
    uid,
    accessToken: apiKey,
    refreshToken: '',
    expiresAt: 0,
    nickname: nickname ?? `Flux（${effectiveMode}）`,
    extras: {
      [EXTRA_FLUX_BASE_URL]: baseUrl,
      [EXTRA_FLUX_MODE]: effectiveMode,
      ...(models !== undefined ? { [EXTRA_FLUX_MODELS]: JSON.stringify(models) } : {}),
    },
  }
}

/** 把 OpenAI 的 `size` 换成 fal 的 `image_size` 枚举。 */
export function fluxFalImageSize(size: string): string {
  const m = /^(\d+)\s*x\s*(\d+)$/.exec(size.trim())
  if (m === null) return 'square'
  const w = Number(m[1])
  const h = Number(m[2])
  if (w <= 0 || h <= 0) return 'square'
  const ratio = w / h
  if (ratio > 1.5) return 'landscape_16_9'
  if (ratio < 0.67) return 'portrait_16_9'
  return 'square'
}

/** 把 OpenAI 的 `size` 换成 BFL 的宽高（缺省 1024×1024；只认常见档，其余原样取整）。 */
export function fluxBflSize(size: string): { width: number; height: number } {
  const m = /^(\d+)\s*x\s*(\d+)$/.exec(size.trim())
  if (m === null) return { width: 1024, height: 1024 }
  const w = Math.max(256, Math.min(2048, Math.floor(Number(m[1]))))
  const h = Math.max(256, Math.min(2048, Math.floor(Number(m[2]))))
  if (!Number.isFinite(w) || !Number.isFinite(h)) return { width: 1024, height: 1024 }
  return { width: w, height: h }
}

/** fal 提交地址：`{base}/fal-ai/flux-pro/v1.1`（模型名就是 fal 的模型路径）。 */
export function fluxFalSubmitUrl(baseUrl: string, modelPath: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/${modelPath.replace(/^\/+/, '')}`
}

/** BFL 提交地址：`{base}/v1/flux-pro-1.1`（base 末尾的 `/v1` 会自动归一）。 */
export function fluxBflSubmitUrl(baseUrl: string, model: string): string {
  const base = baseUrl.replace(/\/+$/, '')
  return base.endsWith('/v1') ? `${base}/${model}` : `${base}/v1/${model}`
}

/** OpenAI 兼容形态的生图地址（与 openai-compatible 同款 `/v1` 处理）。 */
export function fluxOpenAiImagesUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '')
  return base.endsWith('/v1') ? `${base}/images/generations` : `${base}/v1/images/generations`
}

/** 默认 sleep（真实等待；单测传自己的空实现）。 */
async function defaultSleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

/** 生图输入。 */
export interface FluxImageInput {
  /** 模型名（不含 `flux/` 前缀；空时按形态取缺省模型）。 */
  model: string
  prompt: string
  /** OpenAI 形态的尺寸（如 `"1024x1024"`）。 */
  size?: string
  /** 要几张（缺省 1，上限 4）。 */
  n?: number
}

/** 鉴权失败的统一文案（按形态说清 KEY 去哪拿）。 */
function authFailedMessage(mode: FluxMode, status: number): string {
  if (mode === 'fal') {
    return `Flux（fal）上游鉴权失败（HTTP ${status}）：KEY 不对或已被停用，请去 fal.ai → API Keys 检查 KEY`
  }
  if (mode === 'bfl') {
    return `Flux（BFL 官方）上游鉴权失败（HTTP ${status}）：KEY 不对或已被停用，请去 api.bfl.ai 检查 KEY`
  }
  return `Flux（OpenAI 兼容）上游鉴权失败（HTTP ${status}）：KEY 不对或已被停用，请检查那家中转站给的 KEY`
}

/** fal 形态：同步提交，一次回图。 */
async function generateFluxFal(
  credential: ProviderCredential,
  input: FluxImageInput,
  fetcher: typeof fetch,
): Promise<{ urls: string[] }> {
  const baseUrl = fluxBaseUrlOf(credential)
  const modelPath = input.model.trim() === '' ? FLUX_DEFAULT_MODEL : input.model.trim()
  const n = input.n === undefined ? 1 : Math.max(1, Math.min(4, Math.floor(input.n)))
  let response: Response
  try {
    response = await fetcher(fluxFalSubmitUrl(baseUrl, modelPath), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        // ⚠️ fal 的鉴权头是 `Key`，不是 `Bearer`（fal 文档原样）。
        Authorization: `Key ${credential.accessToken}`,
      },
      body: JSON.stringify({
        prompt: input.prompt.trim(),
        image_size: fluxFalImageSize(input.size ?? ''),
        num_images: n,
      }),
      signal: AbortSignal.timeout(FLUX_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ProviderError({
      provider: FLUX_PROVIDER_ID,
      message: `Flux（fal）生图提交失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  if (response.status === 401 || response.status === 403) {
    throw new ProviderError({
      provider: FLUX_PROVIDER_ID,
      message: authFailedMessage('fal', response.status),
      httpStatus: response.status,
      retryable: true,
    })
  }
  if (response.status === 404) {
    throw new ProviderError({
      provider: FLUX_PROVIDER_ID,
      message: `Flux（fal）模型不存在（上游 404）：模型路径「${modelPath}」不对，或 fal 上该模型已下架`,
      httpStatus: 404,
    })
  }
  if (!response.ok) {
    throw new ProviderError({
      provider: FLUX_PROVIDER_ID,
      message: `Flux（fal）生图提交失败（HTTP ${response.status}）`,
      httpStatus: response.status,
      retryable: response.status >= 500,
    })
  }
  let payload: unknown
  try {
    payload = (await response.json()) as unknown
  } catch {
    throw new ProviderError({ provider: FLUX_PROVIDER_ID, message: 'Flux（fal）上游返回的不是合法 JSON' })
  }
  const obj = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
  const images = obj['images']
  const urls: string[] = []
  if (Array.isArray(images)) {
    for (const item of images) {
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        const url = (item as Record<string, unknown>)['url']
        if (typeof url === 'string' && url !== '') urls.push(url)
      }
    }
  }
  if (urls.length === 0) {
    throw new ProviderError({ provider: FLUX_PROVIDER_ID, message: 'Flux（fal）上游返回成功但没有给图地址（images 为空）' })
  }
  return { urls }
}

/** BFL 形态：提交拿 `polling_url` → 轮询至 Ready。 */
async function generateFluxBfl(
  credential: ProviderCredential,
  input: FluxImageInput,
  fetcher: typeof fetch,
  sleep: (ms: number) => Promise<void>,
): Promise<{ urls: string[] }> {
  const baseUrl = fluxBaseUrlOf(credential)
  const model = input.model.trim() === '' ? FLUX_BFL_DEFAULT_MODEL : input.model.trim()
  const { width, height } = fluxBflSize(input.size ?? '')
  let response: Response
  try {
    response = await fetcher(fluxBflSubmitUrl(baseUrl, model), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        // ⚠️ BFL 的鉴权头是 `x-key`（BFL 文档原样）。
        'x-key': credential.accessToken,
      },
      body: JSON.stringify({ prompt: input.prompt.trim(), width, height }),
      signal: AbortSignal.timeout(FLUX_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ProviderError({
      provider: FLUX_PROVIDER_ID,
      message: `Flux（BFL）生图提交失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  if (response.status === 401 || response.status === 403) {
    throw new ProviderError({
      provider: FLUX_PROVIDER_ID,
      message: authFailedMessage('bfl', response.status),
      httpStatus: response.status,
      retryable: true,
    })
  }
  if (response.status === 404) {
    throw new ProviderError({
      provider: FLUX_PROVIDER_ID,
      message: `Flux（BFL）模型不存在（上游 404）：模型名「${model}」不对，或 BFL 上该模型已下架`,
      httpStatus: 404,
    })
  }
  if (!response.ok) {
    throw new ProviderError({
      provider: FLUX_PROVIDER_ID,
      message: `Flux（BFL）生图提交失败（HTTP ${response.status}）`,
      httpStatus: response.status,
      retryable: response.status >= 500,
    })
  }
  let payload: unknown
  try {
    payload = (await response.json()) as unknown
  } catch {
    throw new ProviderError({ provider: FLUX_PROVIDER_ID, message: 'Flux（BFL）上游提交接口返回的不是合法 JSON' })
  }
  const obj = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
  const pollingUrl = typeof obj['polling_url'] === 'string' && obj['polling_url'] !== ''
    ? (obj['polling_url'] as string)
    : ''
  if (pollingUrl === '') {
    throw new ProviderError({ provider: FLUX_PROVIDER_ID, message: 'Flux（BFL）上游提交成功但没有返回 polling_url，无法轮询' })
  }
  for (let i = 0; i < FLUX_BFL_MAX_POLLS; i += 1) {
    await sleep(FLUX_BFL_POLL_INTERVAL_MS)
    let pollResponse: Response
    try {
      pollResponse = await fetcher(pollingUrl, {
        method: 'GET',
        headers: { Accept: 'application/json', 'x-key': credential.accessToken },
        signal: AbortSignal.timeout(FLUX_TIMEOUT_MS),
      })
    } catch (error) {
      throw new ProviderError({
        provider: FLUX_PROVIDER_ID,
        message: `Flux（BFL）生图轮询失败（网络）：${error instanceof Error ? error.message : String(error)}`,
        retryable: true,
      })
    }
    if (!pollResponse.ok) {
      throw new ProviderError({
        provider: FLUX_PROVIDER_ID,
        message: `Flux（BFL）生图轮询失败（HTTP ${pollResponse.status}）`,
        httpStatus: pollResponse.status,
        retryable: pollResponse.status >= 500,
      })
    }
    let pollPayload: unknown
    try {
      pollPayload = (await pollResponse.json()) as unknown
    } catch {
      throw new ProviderError({ provider: FLUX_PROVIDER_ID, message: 'Flux（BFL）上游轮询接口返回的不是合法 JSON' })
    }
    const poll = pollPayload !== null && typeof pollPayload === 'object' && !Array.isArray(pollPayload)
      ? (pollPayload as Record<string, unknown>)
      : {}
    const status = typeof poll['status'] === 'string' ? (poll['status'] as string) : ''
    if (status === 'Ready') {
      const result = poll['result'] !== null && typeof poll['result'] === 'object' && !Array.isArray(poll['result'])
        ? (poll['result'] as Record<string, unknown>)
        : {}
      const sample = typeof result['sample'] === 'string' && result['sample'] !== ''
        ? (result['sample'] as string)
        : ''
      if (sample === '') {
        throw new ProviderError({ provider: FLUX_PROVIDER_ID, message: 'Flux（BFL）上游返回 Ready 但没有给图地址（result.sample 为空）' })
      }
      return { urls: [sample] }
    }
    if (status === 'Error' || status === 'Failed' || status === 'failed') {
      const detail = typeof poll['error'] === 'string' ? (poll['error'] as string).slice(0, 200) : ''
      throw new ProviderError({
        provider: FLUX_PROVIDER_ID,
        message: `Flux（BFL）生图失败：${detail === '' ? `上游状态 ${status}` : detail}`,
      })
    }
    // Pending / 其它：继续轮询。
  }
  throw new ProviderError({
    provider: FLUX_PROVIDER_ID,
    message: `Flux（BFL）生图仍在生成（已轮询 ${FLUX_BFL_MAX_POLLS} 次）：请稍后重试`,
    retryable: true,
  })
}

/** OpenAI 兼容形态：按 OpenAI Images 形状转发，同步回图。 */
async function generateFluxOpenAiCompatible(
  credential: ProviderCredential,
  input: FluxImageInput,
  fetcher: typeof fetch,
): Promise<{ urls: string[] }> {
  const baseUrl = fluxBaseUrlOf(credential)
  const model = input.model.trim() === '' ? FLUX_DEFAULT_MODEL : input.model.trim()
  const n = input.n === undefined ? 1 : Math.max(1, Math.min(4, Math.floor(input.n)))
  let response: Response
  try {
    response = await fetcher(fluxOpenAiImagesUrl(baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${credential.accessToken}`,
      },
      body: JSON.stringify({
        model,
        prompt: input.prompt.trim(),
        ...(input.size !== undefined && input.size !== '' ? { size: input.size } : {}),
        n,
      }),
      signal: AbortSignal.timeout(FLUX_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ProviderError({
      provider: FLUX_PROVIDER_ID,
      message: `Flux（OpenAI 兼容）生图提交失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  if (response.status === 401 || response.status === 403) {
    throw new ProviderError({
      provider: FLUX_PROVIDER_ID,
      message: authFailedMessage('openai-compatible', response.status),
      httpStatus: response.status,
      retryable: true,
    })
  }
  if (response.status === 404 || response.status === 405 || response.status === 501) {
    throw new ProviderError({
      provider: FLUX_PROVIDER_ID,
      message: `Flux（OpenAI 兼容）上游没有生图接口（HTTP ${response.status}）：该端点可能只支持对话，请换 fal 或 BFL 形态`,
      httpStatus: response.status,
    })
  }
  if (!response.ok) {
    throw new ProviderError({
      provider: FLUX_PROVIDER_ID,
      message: `Flux（OpenAI 兼容）生图提交失败（HTTP ${response.status}）`,
      httpStatus: response.status,
      retryable: response.status >= 500,
    })
  }
  let payload: unknown
  try {
    payload = (await response.json()) as unknown
  } catch {
    throw new ProviderError({ provider: FLUX_PROVIDER_ID, message: 'Flux（OpenAI 兼容）上游返回的不是合法 JSON' })
  }
  const obj = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
  const data = obj['data']
  const urls: string[] = []
  if (Array.isArray(data)) {
    for (const item of data) {
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        const url = (item as Record<string, unknown>)['url']
        if (typeof url === 'string' && url !== '') urls.push(url)
      }
    }
  }
  if (urls.length === 0) {
    throw new ProviderError({ provider: FLUX_PROVIDER_ID, message: 'Flux（OpenAI 兼容）上游返回成功但没有给图地址（data 为空）' })
  }
  return { urls }
}

/**
 * 同步生图（按凭据的形态分流到 fal / BFL / OpenAI 兼容三条线）。
 *
 * ⚠️ `n > 1` 时只有 fal 与 OpenAI 兼容形态能一次要多张；BFL 一次
 * 只出一张（`n` 在 BFL 形态下被忽略，只出一张——多张请调多次）。
 */
export async function generateFluxImage(
  credential: ProviderCredential,
  input: FluxImageInput,
  fetcher: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<{ urls: string[] }> {
  if (input.prompt.trim() === '') {
    throw new ProviderError({ provider: FLUX_PROVIDER_ID, message: '生图缺少 prompt（提示词）', httpStatus: 400 })
  }
  const mode = fluxModeOf(credential)
  if (mode === 'fal') return generateFluxFal(credential, input, fetcher)
  if (mode === 'bfl') return generateFluxBfl(credential, input, fetcher, sleep)
  return generateFluxOpenAiCompatible(credential, input, fetcher)
}

// ─────────────────────────── Provider ───────────────────────────

async function listModels(credential: ProviderCredential, _signal: AbortSignal): Promise<ProviderModel[]> {
  const configured = fluxConfiguredModelsOf(credential)
  const ids = configured.length > 0 ? configured : [...FLUX_STATIC_MODELS]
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
    provider: FLUX_PROVIDER_ID,
    message: 'Flux 不支持对话（只支持生图：POST /v1/images/generations，模型如 flux/fal-ai/flux-pro/v1.1）',
    httpStatus: 501,
  })
}

export const fluxProvider: Provider = {
  matchesShape(input) {
    return input['provider'] === FLUX_PROVIDER_ID
  },
  id: FLUX_PROVIDER_ID,
  name: 'Flux（fal.ai / BFL 直连）',
  capabilities: {
    login: false,
    loginBlockedReason: 'Flux 没有本服务可发起的登录流程——fal 去 fal.ai → API Keys 建 KEY；BFL 去 api.bfl.ai 申请；OpenAI 兼容形态去那家中转站复制 KEY，粘贴导入时填 mode（fal / bfl / openai-compatible）。',
    listModels: true,
    chat: false,
    balance: false,
    checkin: false,
    checkinBlockedReason: 'Flux 三种形态都是按量计费，没有签到机制。',
  },
  parseCredential: parseFluxCredential,
  listModels,
  chat,
  shouldRotate(status, _bodyText) {
    if (status === 401 || status === 403 || status === 429 || status === 402) return true
    return status >= 500
  },
}
