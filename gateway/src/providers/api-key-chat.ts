/**
 * API KEY 直连型官方上游的共享助手（OpenAI 形态端点）。
 *
 * ## 定位
 *
 * OpenAI / DeepSeek / Gemini（AI Studio 的 OpenAI 兼容端点）三家
 * 说的都是同一套协议：`Authorization: Bearer <KEY>`（Gemini 用
 * `x-goog-api-key` 头）+ `POST {base}/chat/completions`（`stream: true`）
 * + `GET {base}/models`。各家真正的差异只有三处：Base URL、鉴权头、
 * 静态模型表 —— 故把解析 / 列表 / 对话 / 轮换收敛到这里，
 * 每家只剩一个薄配置文件（见 `openai.ts` / `deepseek.ts` /
 * `gemini-api.ts`）。Claude 不走这条路（Anthropic Messages 协议，
 * 见 `claude.ts`）。
 *
 * ## 凭据形态（`/admin/import` 接受的 JSON）
 *
 * ```json
 * { "provider": "openai", "apiKey": "sk-…", "models": ["gpt-5"], "nickname": "我的 OpenAI" }
 * ```
 *
 * - `apiKey` 必填（别名 `api_key` / `key`）；`baseUrl` 可选（不填用官方默认）；
 * - `models` 可选（填了就以填的为准，否则用静态表；上游 `/v1/models`
 *   拉得到时也只用来确认 KEY 有效，不改写用户填的表）；
 * - `modelMap` 可选（上游模型名 → 对外模型名，与 openai-compatible 同款语义：
 *   对外暴露用对外名，发往上游时反查回上游名；对象或 `["上游名=对外名"]` 数组）；
 * - ⚠️ **不支持裸字符串导入**：`sk-…` 无法区分 OpenAI 与 DeepSeek
 *   （两家前缀相同），裸贴只能靠顺序猜，猜错就是永远 401 的假账号
 *   —— 与 `openai-compatible.ts` 同款纪律，必须给完整 JSON
 *   （面板里显式选供应商后粘贴，`parseCredentialAnywhere` 走
 *   `expected` 分支时同样不校验裸串）。
 * - `matchesShape` 只认 `provider` 字段等于本家 id —— 同样是为了
 *   不抢别家的凭据（见 `types.ts` 的判别式纪律）。
 */

import { ProviderError } from './types.js'
import type {
  ChatRequest,
  Provider,
  ProviderCredential,
  ProviderModel,
} from './types.js'
import { parseModelMap } from './openai-compatible.js'

/** 鉴权头形态。 */
export type ApiKeyAuthStyle = 'bearer' | 'x-goog-api-key'

/** 静态模型表的一条。 */
export interface ApiKeyModelEntry {
  id: string
  name?: string
  contextWindow?: number
  maxOutput?: number
  supportsImage?: boolean
  isFree?: boolean
}

/** 直连型官方上游的配置（每家一份）。 */
export interface ApiKeyProviderConfig {
  id: string
  name: string
  /** 官方 Base URL（不带尾部 `/`；含 `/v1` 或 `/v1beta/openai` 均可，内部会处理）。 */
  baseUrl: string
  authStyle: ApiKeyAuthStyle
  models: readonly ApiKeyModelEntry[]
  /** 连通性/对话超时（毫秒）。 */
  timeoutMs?: number
  /** 登录不可用的可读原因（直连 KEY 没有登录流程）。 */
  loginBlockedReason: string
  /** 签到不可用时的可读原因（不填用通用文案：官方 KEY 没有签到机制，按量计费）。 */
  checkinBlockedReason?: string
}

/** 对话超时缺省（毫秒）：官方直连一般比中转快，取 120 秒。 */
export const API_KEY_CHAT_TIMEOUT_MS = 120_000
/** 模型目录超时（毫秒，与 `/admin/providers/models` 的 20 秒口径一致）。 */
export const API_KEY_LIST_TIMEOUT_MS = 20_000

/** `extras` 的键名。 */
export const EXTRA_API_KEY_BASE_URL = 'baseUrl'
export const EXTRA_API_KEY_MODELS = 'models'
/** 模型映射的 `extras` 键名（上游模型名 → 对外模型名，与 openai-compatible 同款语义）。 */
export const EXTRA_API_KEY_MODEL_MAP = 'modelMap'

/** 取第一个非空字符串字段。 */
function readString(source: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

/** 剥离 `{credential:{…}}` / `{credentials:{…}}` / `{data:{…}}` 这类包装层。 */
function unwrap(source: Record<string, unknown>): Record<string, unknown> {
  for (const key of ['credential', 'credentials', 'data']) {
    const nested = source[key]
    if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
      return nested as Record<string, unknown>
    }
  }
  return source
}

/** FNV-1a 64 位 ×2 指纹（与 `openai-compatible.ts` 同款，仅用于派生 uid）。 */
export function apiKeyFingerprint(text: string): string {
  const prime = 0x100000001b3n
  const mask = 0xffffffffffffffffn
  const hash = (offset: bigint): bigint => {
    let h = offset
    for (let i = 0; i < text.length; i += 1) {
      h = (h ^ BigInt(text.charCodeAt(i))) & mask
      h = (h * prime) & mask
    }
    return h
  }
  const a = hash(0xcbf29ce484222325n).toString(16).padStart(16, '0')
  const b = hash(0x84222325cbf29ce4n).toString(16).padStart(16, '0')
  return `${a}${b}`
}

/** 归一化 Base URL（去空白、去尾部 `/`，只接受 `http(s)://`）。 */
export function normalizeApiKeyBaseUrl(raw: string, provider: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (trimmed === '') throw new ProviderError({ provider, message: 'Base URL 不能为空' })
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new ProviderError({ provider, message: `Base URL 不是合法 URL：${trimmed.slice(0, 120)}` })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ProviderError({ provider, message: `Base URL 必须是 http(s) 地址：${trimmed.slice(0, 120)}` })
  }
  return trimmed
}

/** 拼对话地址：Base URL 末尾已是 `/chat/completions` 的父路径时直接加，否则补。 */
export function apiKeyChatUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/chat/completions`
}

/** 拼模型目录地址。 */
export function apiKeyModelsUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/models`
}

/** 解析字符串列表（数组，或逗号/换行分隔的字符串）。 */
export function parseApiKeyStringList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const out: string[] = []
    for (const item of value) {
      if (typeof item !== 'string') return undefined
      const t = item.trim()
      if (t !== '' && !out.includes(t)) out.push(t)
    }
    return out
  }
  if (typeof value === 'string') {
    const out: string[] = []
    for (const part of value.split(/[,\n]/)) {
      const t = part.trim()
      if (t !== '' && !out.includes(t)) out.push(t)
    }
    return out
  }
  return undefined
}

/** 从凭据里读 Base URL（缺失时返回 `''`）。 */
export function apiKeyBaseUrlOf(credential: ProviderCredential, fallback: string): string {
  const v = credential.extras[EXTRA_API_KEY_BASE_URL]
  return typeof v === 'string' && v !== '' ? v : fallback
}

/** 从凭据里读用户填的模型列表（上游模型名；未填返回 `[]`）。 */
export function apiKeyConfiguredModelsOf(credential: ProviderCredential): string[] {
  const raw = credential.extras[EXTRA_API_KEY_MODELS]
  if (typeof raw !== 'string' || raw === '') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

/**
 * 从凭据里读模型映射（上游模型名 → 对外模型名；未填返回 `{}`）。
 *
 * 语义与 `openai-compatible.ts` 的 `modelMapOf` 完全一致：
 * 对外暴露（`/v1/models`、面板）用对外名；发往上游时按映射反查回上游名。
 */
export function apiKeyModelMapOf(credential: ProviderCredential): Record<string, string> {
  const raw = credential.extras[EXTRA_API_KEY_MODEL_MAP]
  if (typeof raw !== 'string' || raw === '') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v !== '') out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

/** 上游模型名 → 对外模型名（无映射时原样）。 */
export function apiKeyExternalModelOf(credential: ProviderCredential, upstreamModel: string): string {
  const map = apiKeyModelMapOf(credential)
  return Object.hasOwn(map, upstreamModel) ? (map[upstreamModel] as string) : upstreamModel
}

/**
 * 对外模型名 → 上游模型名（发请求前用）。
 *
 * 顺序与 openai-compatible 的 `upstreamModelOf` 同款：
 * ① 请求名本身就是上游名 → 原样；② 请求名是某个对外名 → 反查回上游名；
 * ③ 都不是 → 原样透传。
 */
export function apiKeyUpstreamModelOf(credential: ProviderCredential, externalModel: string): string {
  const map = apiKeyModelMapOf(credential)
  if (Object.hasOwn(map, externalModel)) return externalModel
  for (const [upstream, external] of Object.entries(map)) {
    if (external === externalModel) return upstream
  }
  return externalModel
}

/** 鉴权头（Bearer 或 `x-goog-api-key`）。 */
export function apiKeyAuthHeaders(style: ApiKeyAuthStyle, key: string): Record<string, string> {
  return style === 'bearer'
    ? { Authorization: `Bearer ${key}` }
    : { 'x-goog-api-key': key }
}

/** 把静态表 / 用户填的列表转成 `ProviderModel[]`。 */
export function apiKeyToProviderModels(
  entries: readonly ApiKeyModelEntry[],
): ProviderModel[] {
  return entries.map((e) => ({
    id: e.id,
    name: e.name ?? e.id,
    contextWindow: e.contextWindow ?? 0,
    maxOutput: e.maxOutput ?? 0,
    supportsImage: e.supportsImage ?? false,
    isFree: e.isFree ?? false,
  }))
}

/** 解析直连型官方上游的凭据（配置无关的部分共用）。 */
export function parseApiKeyCredential(config: ApiKeyProviderConfig, input: unknown): ProviderCredential {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ProviderError({
      provider: config.id,
      message: `${config.name}的凭据必须是一个 JSON 对象，至少含 \`apiKey\`。示例：{"provider": "${config.id}", "apiKey": "…"}。`,
    })
  }
  const source = unwrap(input as Record<string, unknown>)
  const apiKey = readString(source, ['apiKey', 'api_key', 'key'])
  if (apiKey === undefined) {
    throw new ProviderError({
      provider: config.id,
      message: `缺少 API KEY（\`apiKey\` / \`api_key\` / \`key\`）：请填${config.name}官方给的 KEY。`,
    })
  }
  const baseUrlRaw = readString(source, ['baseUrl', 'base_url', 'endpoint', 'url'])
  const baseUrl = baseUrlRaw === undefined
    ? config.baseUrl
    : normalizeApiKeyBaseUrl(baseUrlRaw, config.id)
  const models = parseApiKeyStringList(source['models'] ?? source['modelList'] ?? source['model_list'])
  if (models !== undefined && models.length === 0) {
    throw new ProviderError({
      provider: config.id,
      message: '模型列表 `models` 填了但解析后为空：请填模型名（数组，或逗号/换行分隔）。',
    })
  }
  // 模型映射（上游模型名 → 对外模型名，与 openai-compatible 同款语义）：
  // 对象 `{"gpt-5": "gpt5"}` 或 `["gpt-5=gpt5"]` 数组；空映射（`{}`）合法、不报错。
  const modelMap = parseModelMap(source['modelMap'] ?? source['model_map'] ?? source['modelMapping'] ?? source['model_mapping'])
  if (modelMap === undefined && (source['modelMap'] !== undefined || source['model_map'] !== undefined || source['modelMapping'] !== undefined || source['model_mapping'] !== undefined)) {
    throw new ProviderError({
      provider: config.id,
      message: '模型映射 `modelMap` 格式不对：请用对象 {"上游模型名": "对外模型名"}，或 ["上游名=对外名"] 数组。',
    })
  }
  const nickname = readString(source, ['nickname', 'name', 'label'])
  const uid = `${config.id}-${apiKeyFingerprint(`${baseUrl}\0${apiKey}`).slice(0, 16)}`
  return {
    provider: config.id,
    uid,
    accessToken: apiKey,
    refreshToken: '',
    // 静态 KEY：官方 KEY 没有续期机制（`expiresAt = 0` = 未知/不过期）。
    expiresAt: 0,
    nickname: nickname ?? config.name,
    extras: {
      [EXTRA_API_KEY_BASE_URL]: baseUrl,
      ...(models !== undefined ? { [EXTRA_API_KEY_MODELS]: JSON.stringify(models) } : {}),
      ...(modelMap !== undefined && Object.keys(modelMap).length > 0
        ? { [EXTRA_API_KEY_MODEL_MAP]: JSON.stringify(modelMap) }
        : {}),
    },
  }
}

/**
 * 探测上游的 `GET {base}/models`（连通性测试与 `listModels` 共用）。
 *
 * 返回 `{ ok, models, detail }`：`ok=false` 时 `detail` 说明是鉴权失败、
 * 连不上还是「上游没有目录接口」（后者不等于不能对话，见调用方）。
 */
export async function probeApiKeyModels(
  config: ApiKeyProviderConfig,
  credential: ProviderCredential,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<{ ok: boolean; models: string[]; detail: string; authFailed: boolean }> {
  const baseUrl = apiKeyBaseUrlOf(credential, config.baseUrl)
  let response: Response
  try {
    response = await fetcher(apiKeyModelsUrl(baseUrl), {
      method: 'GET',
      headers: { Accept: 'application/json', ...apiKeyAuthHeaders(config.authStyle, credential.accessToken) },
      signal: AbortSignal.any([signal, AbortSignal.timeout(API_KEY_LIST_TIMEOUT_MS)]),
    })
  } catch (error) {
    return {
      ok: false, models: [], authFailed: false,
      detail: `连不上${config.name}（${error instanceof Error ? error.message : String(error)}），请检查网络与 Base URL`,
    }
  }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, models: [], authFailed: true, detail: `${config.name}拒绝鉴权（HTTP ${response.status}）：KEY 不对或已被停用` }
  }
  if (!response.ok) {
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      return { ok: false, models: [], authFailed: false, detail: `${config.name}没有 /models 接口（HTTP ${response.status}）` }
    }
    return { ok: false, models: [], authFailed: false, detail: `${config.name}模型目录请求失败（HTTP ${response.status}）` }
  }
  let parsed: unknown
  try {
    parsed = (await response.json()) as unknown
  } catch {
    return { ok: false, models: [], authFailed: false, detail: `${config.name}的 /models 返回的不是合法 JSON` }
  }
  const data = parsed !== null && typeof parsed === 'object'
    ? (parsed as Record<string, unknown>)['data']
    : undefined
  if (!Array.isArray(data)) {
    return { ok: false, models: [], authFailed: false, detail: `${config.name}的 /models 响应里没有 data 数组` }
  }
  const models: string[] = []
  for (const item of data) {
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      const id = (item as Record<string, unknown>)['id']
      if (typeof id === 'string' && id !== '' && !models.includes(id)) models.push(id)
    }
  }
  return { ok: true, models, authFailed: false, detail: `模型目录正常，共 ${models.length} 个模型` }
}

/** 用共享助手造一个直连型官方上游 Provider。 */
export function makeApiKeyProvider(config: ApiKeyProviderConfig): Provider {
  const timeoutMs = config.timeoutMs ?? API_KEY_CHAT_TIMEOUT_MS

  async function listModels(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderModel[]> {
    const configured = apiKeyConfiguredModelsOf(credential)
    if (configured.length > 0) {
      // 用户填了表就以填的为准（上游目录只用来确认 KEY 有效，不改写用户表）。
      // ⚠️ 填的是**上游名**，对外展示要按映射换成对外名。
      return apiKeyToProviderModels(configured.map((id) => ({ id: apiKeyExternalModelOf(credential, id) })))
    }
    const probe = await probeApiKeyModels(config, credential, signal)
    if (probe.ok && probe.models.length > 0) return apiKeyToProviderModels(probe.models.map((id) => ({ id: apiKeyExternalModelOf(credential, id) })))
    if (probe.authFailed) {
      throw new ProviderError({ provider: config.id, message: probe.detail, httpStatus: 401 })
    }
    // 上游没给目录（或目录为空）→ 回落静态表；静态表是官方公开的模型名，
    // 不是编造的（见各家配置文件头的来源说明）。
    // ⚠️ 静态表也是上游名，对外展示同样按映射换名。
    return apiKeyToProviderModels(config.models.map((e) => ({ ...e, id: apiKeyExternalModelOf(credential, e.id) })))
  }

  async function chat(credential: ProviderCredential, request: ChatRequest): Promise<Response> {
    const baseUrl = apiKeyBaseUrlOf(credential, config.baseUrl)
    const payload: Record<string, unknown> = {
      ...request.body,
      // ⚠️ 模型名按映射反查成上游名（与 openai-compatible 同款）；
      // 未映射时原样透传。
      model: apiKeyUpstreamModelOf(credential, request.model),
      // ⚠️ 恒 true：与 `openai-compatible` 同款，上游回 SSE，
      // 网关在客户端要流式时透传、要非流式时聚合。
      stream: true,
    }
    let response: Response
    try {
      response = await fetch(apiKeyChatUrl(baseUrl), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          ...apiKeyAuthHeaders(config.authStyle, credential.accessToken),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)]),
      })
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') throw error
      throw new ProviderError({
        provider: config.id,
        message: `${config.name}请求失败（网络）：${error instanceof Error ? error.message : String(error)}`,
        retryable: true,
      })
    }
    return response
  }

  return {
    // ⚠️ 只认 `provider` 字段等于本家 id：`sk-…` 在 OpenAI/DeepSeek
    // 两家前缀相同，靠 KEY 形状无法区分，绝不能按 KEY 抢凭据。
    matchesShape(input) {
      return input['provider'] === config.id
    },
    // ⚠️ 没有 `bareStringPattern`：见文件头「不支持裸字符串导入」。
    id: config.id,
    name: config.name,
    capabilities: {
      login: false,
      loginBlockedReason: config.loginBlockedReason,
      listModels: true,
      chat: true,
      balance: false,
      checkin: false,
      checkinBlockedReason: config.checkinBlockedReason
        ?? `${config.name}官方 KEY 没有签到机制（按量计费，用多少扣多少）。`,
    },
    parseCredential: (input: unknown) => parseApiKeyCredential(config, input),
    listModels,
    chat,
    shouldRotate(status, _bodyText) {
      if (status === 401 || status === 403 || status === 429 || status === 402) return true
      return status >= 500
    },
  }
}
