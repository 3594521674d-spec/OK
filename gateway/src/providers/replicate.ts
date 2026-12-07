/**
 * Replicate 生图通道（`replicate`）供应商适配器。
 *
 * ## 定位
 *
 * Replicate 是**有官方 API**的模型托管平台：同一个 KEY 能调上面托管的
 * 几乎所有开源模型（含 Black Forest Labs 的 Flux 系列）。本文件只接
 * **同步生图**（`POST /v1/images/generations` 的后端），模型默认
 * `black-forest-labs/flux-1.1-pro`。
 *
 * ## 协议（Replicate 官方 API，公开端点）
 *
 * ```
 * POST https://api.replicate.com/v1/models/{owner}/{name}/predictions
 *   Authorization: Bearer <KEY>
 *   Prefer: wait                      ← 要求上游等最多 60 秒再回（同步形态）
 *   body: { "input": { "prompt": "…", "aspect_ratio": "16:9", "output_format": "jpg" } }
 *   → { "id": "…", "status": "succeeded", "output": "https://…png" }
 *      或 { "status": "processing", … }（60 秒还没跑完时也会这样回）
 * GET  https://api.replicate.com/v1/predictions/{id}
 *   Authorization: Bearer <KEY>
 *   → 轮询同一份 prediction（`status` / `output` / `error`）
 * ```
 *
 * 模型名里带版本号（`owner/name:版本 hash`）时走另一条提交地址：
 * `POST /v1/predictions`，body 为 `{ "version": "<hash>", "input": {…} }`
 *（Replicate 官方文档的另一形态；轮询地址与上面相同）。
 *
 * ⚠️ **没有连过任何真实上游**（只有 mock 单测）。第一次真实提交才是验证；
 * 最可能在第一次真实调用时暴露问题的是：`Prefer: wait` 是否被该模型
 * 认（个别模型不支持时上游会忽略它、直接回 processing，本文件会转轮询，
 * 行为仍正确，只是多几次请求）、`output` 的形态（有的模型回单个 URL
 * 字符串，有的回 URL 数组，见 {@link extractReplicateOutputUrls}）。
 *
 * ## 凭据形态（`/admin/import` 接受的 JSON）
 *
 * ```json
 * { "provider": "replicate", "apiKey": "r8_…", "models": ["black-forest-labs/flux-1.1-pro"], "nickname": "我的 Replicate" }
 * ```
 *
 * `baseUrl` 可选（留空用官方默认 `https://api.replicate.com/v1`）；
 * `models` 可选（填了就以填的为准，否则用静态表）。
 * KEY 去 replicate.com → 头像 → API tokens 里建（`r8_` 开头）。
 *
 * ## 能力
 *
 * `chat: false`（Replicate 没有对话）、`listModels: true`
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
export const REPLICATE_PROVIDER_ID = 'replicate'

/** 官方默认 Base URL。 */
export const REPLICATE_DEFAULT_BASE_URL = 'https://api.replicate.com/v1'

/** 上游请求超时（毫秒）：提交带 `Prefer: wait`，上游最多等 60 秒，取 90 秒。 */
export const REPLICATE_TIMEOUT_MS = 90_000

/** 缺省模型（客户端不传 `model` 时用它）。 */
export const REPLICATE_DEFAULT_MODEL = 'black-forest-labs/flux-1.1-pro'

/** 静态模型表（Flux 系列；名字取自 Replicate 官方公开的模型页）。 */
export const REPLICATE_STATIC_MODELS: readonly string[] = [
  'black-forest-labs/flux-1.1-pro',
  'black-forest-labs/flux-pro',
  'black-forest-labs/flux-dev',
  'black-forest-labs/flux-schnell',
]

/** `extras` 的键名。 */
export const EXTRA_REPLICATE_BASE_URL = 'baseUrl'
export const EXTRA_REPLICATE_MODELS = 'models'

/** 轮询上限（次）：`Prefer: wait` 已等过 60 秒，轮询只是兜底，6 次 × 5 秒。 */
export const REPLICATE_MAX_POLLS = 6
/** 轮询间隔（毫秒）。 */
export const REPLICATE_POLL_INTERVAL_MS = 5_000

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

/** 从凭据里读 Base URL（缺失返回官方默认）。 */
export function replicateBaseUrlOf(credential: ProviderCredential): string {
  const v = credential.extras[EXTRA_REPLICATE_BASE_URL]
  return typeof v === 'string' && v !== '' ? v : REPLICATE_DEFAULT_BASE_URL
}

/** 从凭据里读用户填的模型列表（未填返回 `[]`）。 */
export function replicateConfiguredModelsOf(credential: ProviderCredential): string[] {
  const raw = credential.extras[EXTRA_REPLICATE_MODELS]
  if (typeof raw !== 'string' || raw === '') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

/** 解析 Replicate 凭据（baseUrl 可选，留空用官方默认）。 */
export function parseReplicateCredential(input: unknown): ProviderCredential {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ProviderError({
      provider: REPLICATE_PROVIDER_ID,
      message:
        'Replicate 的凭据必须是一个 JSON 对象，至少含 `apiKey`。'
        + '示例：{"provider": "replicate", "apiKey": "r8_…"}。'
        + 'KEY 去 replicate.com → API tokens 里建。',
    })
  }
  const source = unwrap(input as Record<string, unknown>)
  const apiKey = readString(source, ['apiKey', 'api_key', 'key', 'token'])
  if (apiKey === undefined) {
    throw new ProviderError({
      provider: REPLICATE_PROVIDER_ID,
      message: '缺少 API KEY（`apiKey` / `api_key` / `key`）：请填 Replicate 官网 API tokens 里建的 KEY（`r8_` 开头）。',
    })
  }
  const baseUrlRaw = readString(source, ['baseUrl', 'base_url', 'endpoint', 'url'])
  const baseUrl = baseUrlRaw === undefined ? REPLICATE_DEFAULT_BASE_URL : normalizeBaseUrl(baseUrlRaw)
  const models = parseStringList(source['models'] ?? source['modelList'] ?? source['model_list'])
  if (models !== undefined && models.length === 0) {
    throw new ProviderError({
      provider: REPLICATE_PROVIDER_ID,
      message: '模型列表 `models` 填了但解析后为空：请填模型名（数组，或逗号/换行分隔）。',
    })
  }
  const nickname = readString(source, ['nickname', 'name', 'label'])
  const uid = `${REPLICATE_PROVIDER_ID}-${openAiCompatibleFingerprint(`${baseUrl}\0${apiKey}`).slice(0, 16)}`
  return {
    provider: REPLICATE_PROVIDER_ID,
    uid,
    accessToken: apiKey,
    refreshToken: '',
    expiresAt: 0,
    nickname: nickname ?? 'Replicate',
    extras: {
      [EXTRA_REPLICATE_BASE_URL]: baseUrl,
      ...(models !== undefined ? { [EXTRA_REPLICATE_MODELS]: JSON.stringify(models) } : {}),
    },
  }
}

/**
 * 把 OpenAI 的 `size`（`"1024x1024"` / `"1792x1024"`）换成 Flux 的
 * `aspect_ratio`（`"1:1"` / `"16:9"` / `"9:16"`）。解析不出时回 `"1:1"`。
 */
export function replicateAspectRatio(size: string): string {
  const m = /^(\d+)\s*x\s*(\d+)$/.exec(size.trim())
  if (m === null) return '1:1'
  const w = Number(m[1])
  const h = Number(m[2])
  if (w <= 0 || h <= 0) return '1:1'
  const ratio = w / h
  if (ratio > 1.5) return '16:9'
  if (ratio < 0.67) return '9:16'
  if (Math.abs(ratio - 1) < 0.2) return '1:1'
  if (ratio > 1) return '16:9'
  return '9:16'
}

/** 拼模型提交地址（`owner/name` 形态；带 `:版本` 时调用方改走 `/predictions`）。 */
export function replicateModelPredictionsUrl(baseUrl: string, model: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/models/${model}/predictions`
}

/** 拼通用提交地址（带版本号的模型用）。 */
export function replicatePredictionsUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/predictions`
}

/** 拼轮询地址。 */
export function replicatePredictionUrl(baseUrl: string, predictionId: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/predictions/${encodeURIComponent(predictionId)}`
}

/** Replicate prediction 的终态。 */
export type ReplicatePredictionStatus = 'starting' | 'processing' | 'succeeded' | 'failed' | 'canceled'

/** 把上游 `status` 归一（认不出的非空状态当 `processing`，客户端继续等）。 */
export function normalizeReplicateStatus(raw: unknown): ReplicatePredictionStatus {
  if (typeof raw !== 'string') return 'processing'
  const s = raw.trim().toLowerCase()
  if (s === 'succeeded') return 'succeeded'
  if (s === 'failed') return 'failed'
  if (s === 'canceled' || s === 'cancelled') return 'canceled'
  if (s === 'starting') return 'starting'
  return 'processing'
}

/**
 * 从 prediction 的 `output` 里抽图地址。
 *
 * ⚠️ 各模型形态不一：Flux 回单个 URL 字符串或 URL 数组；有的模型回
 * `[{url: "…"}]`。三种都认；抽不出返回 `[]`（由调用方报「上游成功但
 * 没给图地址」，而不是静默回空数组冒充成功）。
 */
export function extractReplicateOutputUrls(output: unknown): string[] {
  if (typeof output === 'string') return output === '' ? [] : [output]
  if (!Array.isArray(output)) return []
  const out: string[] = []
  for (const item of output) {
    if (typeof item === 'string' && item !== '') out.push(item)
    else if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      const url = (item as Record<string, unknown>)['url']
      if (typeof url === 'string' && url !== '') out.push(url)
    }
  }
  return out
}

/** 默认 sleep（真实等待；单测传自己的空实现）。 */
async function defaultSleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

/** 解析一次 prediction 响应体（提交与轮询共用）。 */
function parsePrediction(payload: unknown): { id: string; status: ReplicatePredictionStatus; urls: string[]; error?: string } {
  const obj = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
  const status = normalizeReplicateStatus(obj['status'])
  const urls = extractReplicateOutputUrls(obj['output'])
  const error = typeof obj['error'] === 'string' && obj['error'] !== ''
    ? (obj['error'] as string).slice(0, 200)
    : undefined
  return {
    id: typeof obj['id'] === 'string' ? (obj['id'] as string) : '',
    status,
    urls,
    ...(error !== undefined ? { error } : {}),
  }
}

/** 生图输入。 */
export interface ReplicateImageInput {
  /** 模型名（不含 `replicate/` 前缀；空时用缺省模型）。 */
  model: string
  prompt: string
  /** OpenAI 形态的尺寸（如 `"1024x1024"`；空时用 `1:1`）。 */
  size?: string
  /** 要几张（缺省 1，上限 4：每张是一次 prediction，多了烧钱又慢）。 */
  n?: number
}

/**
 * 同步生图：提交（`Prefer: wait`）→ 若未完成则轮询至终态。
 *
 * - `n > 1` 时顺序提交 n 次 prediction（Replicate 的模型端点一次只出一张）；
 * - 轮询用 `sleep` 注入（单测传空实现，不真等 5 秒）；
 * - 上游 `failed` / `canceled` 时按上游 `error` 抛错；轮询耗尽时抛
 *   「仍在生成，请稍后重试」（不返回半成品）。
 */
export async function generateReplicateImage(
  credential: ProviderCredential,
  input: ReplicateImageInput,
  fetcher: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<{ urls: string[] }> {
  const baseUrl = replicateBaseUrlOf(credential)
  const model = input.model.trim() === '' ? REPLICATE_DEFAULT_MODEL : input.model.trim()
  const prompt = input.prompt.trim()
  if (prompt === '') {
    throw new ProviderError({ provider: REPLICATE_PROVIDER_ID, message: '生图缺少 prompt（提示词）', httpStatus: 400 })
  }
  const n = input.n === undefined ? 1 : Math.max(1, Math.min(4, Math.floor(input.n)))
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: `Bearer ${credential.accessToken}`,
    // ⚠️ 同步形态的关键：要求上游等最多 60 秒再回；不支持的模型会忽略它。
    Prefer: 'wait',
  }
  const body = JSON.stringify({
    input: {
      prompt,
      aspect_ratio: replicateAspectRatio(input.size ?? ''),
      output_format: 'jpg',
    },
  })
  // 模型名带 `:版本 hash` → 走通用 `/predictions`（body 里带 version）；
  // 否则走 `/models/{owner}/{name}/predictions`。
  const colon = model.indexOf(':')
  const submitUrl = colon > 0
    ? replicatePredictionsUrl(baseUrl)
    : replicateModelPredictionsUrl(baseUrl, model)
  const submitBody = colon > 0
    ? JSON.stringify({ version: model.slice(colon + 1), input: JSON.parse(body)['input'] })
    : body

  const urls: string[] = []
  for (let i = 0; i < n; i += 1) {
    let response: Response
    try {
      response = await fetcher(submitUrl, {
        method: 'POST',
        headers,
        body: submitBody,
        signal: AbortSignal.timeout(REPLICATE_TIMEOUT_MS),
      })
    } catch (error) {
      throw new ProviderError({
        provider: REPLICATE_PROVIDER_ID,
        message: `Replicate 生图提交失败（网络）：${error instanceof Error ? error.message : String(error)}`,
        retryable: true,
      })
    }
    if (response.status === 401 || response.status === 403) {
      throw new ProviderError({
        provider: REPLICATE_PROVIDER_ID,
        message: `Replicate 上游鉴权失败（HTTP ${response.status}）：KEY 不对或已被停用，请去 replicate.com → API tokens 检查 KEY（\`r8_\` 开头）`,
        httpStatus: response.status,
        retryable: true,
      })
    }
    if (response.status === 404) {
      throw new ProviderError({
        provider: REPLICATE_PROVIDER_ID,
        message: `Replicate 模型不存在（上游 404）：模型名「${model}」不对，或该模型在 Replicate 上不存在/已下架`,
        httpStatus: 404,
      })
    }
    if (!response.ok) {
      throw new ProviderError({
        provider: REPLICATE_PROVIDER_ID,
        message: `Replicate 生图提交失败（HTTP ${response.status}）`,
        httpStatus: response.status,
        retryable: response.status >= 500,
      })
    }
    let payload: unknown
    try {
      payload = (await response.json()) as unknown
    } catch {
      throw new ProviderError({
        provider: REPLICATE_PROVIDER_ID,
        message: 'Replicate 上游提交接口返回的不是合法 JSON',
      })
    }
    let current = parsePrediction(payload)
    // `Prefer: wait` 没等完时上游回 processing → 轮询至终态。
    let polls = 0
    while ((current.status === 'processing' || current.status === 'starting') && polls < REPLICATE_MAX_POLLS) {
      if (current.id === '') {
        throw new ProviderError({
          provider: REPLICATE_PROVIDER_ID,
          message: 'Replicate 上游提交成功但没有返回 prediction id，无法轮询',
        })
      }
      await sleep(REPLICATE_POLL_INTERVAL_MS)
      polls += 1
      let pollResponse: Response
      try {
        pollResponse = await fetcher(replicatePredictionUrl(baseUrl, current.id), {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${credential.accessToken}`,
          },
          signal: AbortSignal.timeout(REPLICATE_TIMEOUT_MS),
        })
      } catch (error) {
        throw new ProviderError({
          provider: REPLICATE_PROVIDER_ID,
          message: `Replicate 生图轮询失败（网络）：${error instanceof Error ? error.message : String(error)}`,
          retryable: true,
        })
      }
      if (!pollResponse.ok) {
        throw new ProviderError({
          provider: REPLICATE_PROVIDER_ID,
          message: `Replicate 生图轮询失败（HTTP ${pollResponse.status}）`,
          httpStatus: pollResponse.status,
          retryable: pollResponse.status >= 500,
        })
      }
      try {
        current = parsePrediction((await pollResponse.json()) as unknown)
      } catch {
        throw new ProviderError({
          provider: REPLICATE_PROVIDER_ID,
          message: 'Replicate 上游轮询接口返回的不是合法 JSON',
        })
      }
    }
    if (current.status === 'failed' || current.status === 'canceled') {
      throw new ProviderError({
        provider: REPLICATE_PROVIDER_ID,
        message: `Replicate 生图失败：${current.error ?? `上游状态 ${current.status}`}`,
      })
    }
    if (current.status !== 'succeeded') {
      throw new ProviderError({
        provider: REPLICATE_PROVIDER_ID,
        message: `Replicate 生图仍在生成（已等 ${60 + polls * 5} 秒）：请稍后重试（上游 prediction id ${current.id.slice(0, 24)}）`,
        retryable: true,
      })
    }
    if (current.urls.length === 0) {
      throw new ProviderError({
        provider: REPLICATE_PROVIDER_ID,
        message: 'Replicate 上游返回成功但没有给图地址（output 为空）',
      })
    }
    urls.push(...current.urls)
  }
  return { urls }
}

// ─────────────────────────── Provider ───────────────────────────

async function listModels(credential: ProviderCredential, _signal: AbortSignal): Promise<ProviderModel[]> {
  const configured = replicateConfiguredModelsOf(credential)
  const ids = configured.length > 0 ? configured : [...REPLICATE_STATIC_MODELS]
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
    provider: REPLICATE_PROVIDER_ID,
    message: 'Replicate 不支持对话（只支持生图：POST /v1/images/generations，模型如 replicate/black-forest-labs/flux-1.1-pro）',
    httpStatus: 501,
  })
}

export const replicateProvider: Provider = {
  matchesShape(input) {
    return input['provider'] === REPLICATE_PROVIDER_ID
  },
  id: REPLICATE_PROVIDER_ID,
  name: 'Replicate',
  capabilities: {
    login: false,
    loginBlockedReason: 'Replicate 没有本服务可发起的登录流程——请去 replicate.com → API tokens 建一个 KEY（`r8_` 开头），粘贴导入。',
    listModels: true,
    chat: false,
    balance: false,
    checkin: false,
    checkinBlockedReason: 'Replicate 是按量计费的托管平台，没有签到机制。',
  },
  parseCredential: parseReplicateCredential,
  listModels,
  chat,
  shouldRotate(status, _bodyText) {
    if (status === 401 || status === 403 || status === 429 || status === 402) return true
    return status >= 500
  },
}
