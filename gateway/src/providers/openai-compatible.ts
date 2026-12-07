/**
 * 通用 OpenAI 兼容上游（`openai-compatible`）供应商适配器。
 *
 * ## 定位
 *
 * 把**别家中转站 / 平台给的一个 KEY**贴进来用：对方只要暴露 OpenAI 兼容的
 * `/v1/chat/completions`（与 `/v1/models`），就能当成本站的一个上游。
 * 这是 2026-11-18 调研的结论里最缺的那块——本站原有 16 个供应商大多是
 * 账号池（WorkBuddy / Gemini 等官方或半官方接口），
 * 没有一个「拿别家 KEY 当上游」的通用渠道。
 *
 * ## 协议（OpenAI 兼容，不做任何私有转换）
 *
 * ```
 * POST {baseUrl}/v1/chat/completions     Authorization: Bearer <KEY>
 *   body: OpenAI 形态（model 已按映射换成上游名，stream 恒为 true）
 *   → 上游 SSE 原样返回，网关按 OpenAI 形状透传 / 聚合
 * GET  {baseUrl}/v1/models               Authorization: Bearer <KEY>
 *   → 模型目录（仅用于列表与连通性测试；见 listModels 的回落说明）
 * ```
 *
 * ⚠️ **Base URL 可带 `/v1` 也可不带**：`https://example.com/v1` 与
 * `https://example.com` 都接受，内部统一拼成 `…/v1/chat/completions`
 *（见 {@link chatCompletionsUrl}）。
 *
 * ## 流式
 *
 * 发往上游时 `stream` **恒为 true**（与 `opencode` 同款做法）：上游回 SSE，
 * 网关在客户端要流式时直接透传、要非流式时聚合成一个 `chat.completion`。
 * 故本文件**不需要**自己解析 SSE 或拼非流式 JSON。
 * 代价（诚实记录）：上游必须按 OpenAI 规范支持 `stream: true`；
 * 只支持非流式的上游接不进来——那不是 OpenAI 兼容端点，不在本供应商的
 * 范围内。
 *
 * ## 多 KEY 与主备
 *
 * 一份凭据 = 一个上游配置（一个 Base URL + 一组 KEY + 一套模型/映射）。
 * - **多 KEY**：`apiKeys` 里可再填多个 KEY。`chat()` 按顺序试：
 *   首个 KEY 返回 401/429 时换下一个 KEY 重发（同一次请求内完成）；
 *   其它状态（400/404 等）是请求本身的问题，换 KEY 无用，直接返回。
 *   KEY 的顺序默认是填写顺序；`apiKeys` 里的条目写成对象
 *   `{"key": "sk-…", "priority": 1, "weight": 2}` 时，按 `priority`
 *   越小越优先、`priority` 相同则 `weight` 越大越优先排序
 *   （见 {@link parseApiKeyEntries}）。
 * - **多账号轮询**：同一个上游配多个 KEY 更推荐的做法是**导入多份凭据**
 *   （每份一个 KEY），网关的账号池（`pool.pick`）会在账号间轮询，
 *   失败时按既有规则换号、冷却、熔断——那套逻辑本文件一行都不用重写。
 * - **优先级 / 权重（按凭据）**：顶层的 `priority`（整数，越小越优先）、
 *   `weight`（>0 的数，越大越优先）存在凭据的 `extras` 里。
 *   ⚠️ **已知局限**：它们目前**不参与选号**——选号是账号池的职责，
 *   它按积分加权随机选（见 `pool/account-pool.ts`），不读 `extras`
 *   里的优先级；跨账号的主备靠网关「失败换号」实现。
 *   填这两个字段的意义是把主备意图**记下来**（面板与凭据里可见，
 *   后续要做优先级选号时直接读它，不用改凭据格式）。
 *
 * ## 模型映射
 *
 * 用户填的 `modelMap` 是**上游模型名 → 对外模型名**（如
 * `{"deepseek-chat": "deepseek-v4"}`）。对外暴露（`/v1/models`、
 * 面板）用对外名；发往上游时按映射反查回上游名。没填映射时对外名
 * 就是上游名。请求里直接写上游名也能通（反查不到时原样透传）。
 *
 * ## 凭据形态（`/admin/import` 接受的 JSON）
 *
 * ```json
 * {
 *   "provider": "openai-compatible",
 *   "baseUrl": "https://example.com/v1",
 *   "apiKey": "sk-…",
 *   "apiKeys": ["sk-…（备用）"],
 *   "models": ["deepseek-chat", "gpt-…"],
 *   "modelMap": { "deepseek-chat": "deepseek-v4" },
 *   "priority": 1,
 *   "weight": 1,
 *   "nickname": "某家中转"
 * }
 * ```
 *
 * 字段别名：`baseUrl`/`base_url`/`endpoint`；`apiKey`/`api_key`/`key`；
 * `models` 也接受逗号/换行分隔的字符串；`modelMap` 也接受
 * `["上游名=对外名"]` 这种字符串数组。
 * ⚠️ **裸字符串不能导入**：没有 Base URL 的 KEY 不知道发去哪，故不接受
 *（也没有 `bareStringPattern`）。
 */

import { ProviderError } from './types.js'
import type {
  ChatRequest,
  Provider,
  ProviderCredential,
  ProviderModel,
} from './types.js'

/** 供应商 id（注册表键、`provider/model` 前缀）。 */
export const OPENAI_COMPATIBLE_PROVIDER_ID = 'openai-compatible'

/** 对话超时（毫秒）：上游是别人的中转站，排队可能比直连久，取 120 秒。 */
export const OPENAI_COMPATIBLE_CHAT_TIMEOUT_MS = 120_000
/** 模型目录超时（毫秒，与 `/admin/providers/models` 的 20 秒口径一致）。 */
export const OPENAI_COMPATIBLE_LIST_TIMEOUT_MS = 20_000

/** `extras` 的键名。 */
export const EXTRA_BASE_URL = 'baseUrl'
export const EXTRA_API_KEYS = 'apiKeys'
export const EXTRA_MODELS = 'models'
export const EXTRA_MODEL_MAP = 'modelMap'
export const EXTRA_PRIORITY = 'priority'
export const EXTRA_WEIGHT = 'weight'

// ─────────────────────────── 小工具 ───────────────────────────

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

/**
 * 稳定指纹（**非密码学**，仅用于派生 uid 与去重展示）。
 *
 * 与 `opencode.ts` 的 `fingerprint` 同款 FNV-1a 64 位 ×2（不同 offset），
 * 这里独立实现：`parseCredential` 是同步接口，不能用异步的 WebCrypto，
 * 也不宜为一个指纹把整个 opencode 模块拽进来。
 * ⚠️ 它不是安全边界：真正的秘密保护靠凭据加密存储。
 */
export function openAiCompatibleFingerprint(text: string): string {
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

// ─────────────────────────── Base URL ───────────────────────────

/**
 * 归一化 Base URL：去空白、去尾部 `/`，只接受 `http(s)://`。
 *
 * ⚠️ 末尾的 `/v1` **保留**（`chatCompletionsUrl` 会据此决定拼不拼 `/v1`），
 * 只去掉多余的尾部斜杠。
 */
export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (trimmed === '') {
    throw new ProviderError({ provider: OPENAI_COMPATIBLE_PROVIDER_ID, message: 'Base URL 不能为空' })
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new ProviderError({
      provider: OPENAI_COMPATIBLE_PROVIDER_ID,
      message: `Base URL 不是合法 URL：${trimmed.slice(0, 120)}`,
    })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ProviderError({
      provider: OPENAI_COMPATIBLE_PROVIDER_ID,
      message: `Base URL 必须是 http(s) 地址：${trimmed.slice(0, 120)}`,
    })
  }
  return trimmed
}

/** 拼对话地址：Base URL 带 `/v1` 就直接加路径，否则补 `/v1`。 */
export function chatCompletionsUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '')
  return base.endsWith('/v1') ? `${base}/chat/completions` : `${base}/v1/chat/completions`
}

/** 拼模型目录地址（与对话地址同款 `/v1` 处理）。 */
export function modelsUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '')
  return base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`
}

// ─────────────────────────── 列表 / 映射解析 ───────────────────────────

/**
 * 解析字符串列表：接受字符串数组，或逗号/换行分隔的字符串。
 * 空项丢弃、去重、保序。非法形态返回 `undefined`（由调用方决定是否报错）。
 */
export function parseStringList(value: unknown): string[] | undefined {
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

/**
 * 解析模型映射（上游模型名 → 对外模型名）。
 *
 * 接受两种形态：
 * 1. 对象：`{"deepseek-chat": "deepseek-v4"}`；
 * 2. 字符串数组：`["deepseek-chat=deepseek-v4"]`（面板表单就拼这种）。
 * 键或值为空的条目直接丢弃（不报错：面板里空行很常见）。
 */
export function parseModelMap(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'object' && !Array.isArray(value)) {
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const key = k.trim()
      if (key === '' || typeof v !== 'string' || v.trim() === '') continue
      out[key] = v.trim()
    }
    return out
  }
  if (Array.isArray(value)) {
    const out: Record<string, string> = {}
    for (const item of value) {
      if (typeof item !== 'string') return undefined
      const eq = item.indexOf('=')
      if (eq <= 0) continue
      const key = item.slice(0, eq).trim()
      const val = item.slice(eq + 1).trim()
      if (key === '' || val === '') continue
      out[key] = val
    }
    return out
  }
  return undefined
}

/**
 * 解析备用 KEY 列表。
 *
 * 接受：字符串数组（`"sk-…"`，按填写顺序试）、逗号/换行分隔的字符串、
 * 或对象数组 `[{"key": "sk-…", "priority": 1, "weight": 2}]`。
 * 对象形态按 `priority` 越小越优先、`priority` 相同则 `weight` 越大越优先
 * 排序后返回纯 KEY 字符串数组（排序在**导入时**做一次，`chat()` 只按
 * 存好的顺序试，不用每请求重排）。非法条目（对象里没有 KEY）返回 `undefined`。
 */
export function parseApiKeyEntries(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return []
  if (typeof value === 'string') return parseStringList(value)
  if (!Array.isArray(value)) return undefined
  const entries: Array<{ key: string; priority: number; weight: number; index: number }> = []
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i]
    if (typeof item === 'string') {
      const t = item.trim()
      if (t === '') continue
      entries.push({ key: t, priority: Number.POSITIVE_INFINITY, weight: 1, index: i })
      continue
    }
    if (typeof item === 'object' && item !== null) {
      const record = item as Record<string, unknown>
      const key = readString(record, ['key', 'apiKey', 'api_key'])
      if (key === undefined) return undefined
      const priority = parseIntField(record['priority'])
      if (record['priority'] !== undefined && priority === undefined) return undefined
      const weight = parsePositiveField(record['weight'])
      if (record['weight'] !== undefined && weight === undefined) return undefined
      entries.push({
        key,
        priority: priority ?? Number.POSITIVE_INFINITY,
        weight: weight ?? 1,
        index: i,
      })
      continue
    }
    return undefined
  }
  entries.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority
    if (a.weight !== b.weight) return b.weight - a.weight
    return a.index - b.index
  })
  const out: string[] = []
  for (const e of entries) if (!out.includes(e.key)) out.push(e.key)
  return out
}

/** 解析整数（`priority` 用）：非法 → `undefined`。 */
function parseIntField(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim())
    if (Number.isInteger(n)) return n
  }
  return undefined
}

/** 解析正数（`weight` 用）：非法或 ≤0 → `undefined`。 */
function parsePositiveField(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim())
    if (Number.isFinite(n) && n > 0) return n
  }
  return undefined
}

// ─────────────────────────── 凭据 ───────────────────────────

/**
 * 解析通用 OpenAI 兼容上游的凭据。
 *
 * 必填：`baseUrl`（http(s) 地址）、`apiKey`（非空）。
 * 可选：`apiKeys`（备用 KEY 列表）、`models`（模型列表）、
 * `modelMap`（上游名 → 对外名）、`priority`、`weight`、`nickname`。
 *
 * ⚠️ `accessToken` 绝不兜底成 `''`（见 `types.ts` 的纪律）——
 * 空 KEY 产出的是「永远 401」的凭据，比直接报错难排查得多。
 * ⚠️ 判别式（`matchesShape`）与本函数**共用同一份**必需字段判断：
 * 必须同时有 Base URL 与 KEY 才认领，否则会把别家凭据抢走。
 */
export function parseCredential(input: unknown): ProviderCredential {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ProviderError({
      provider: OPENAI_COMPATIBLE_PROVIDER_ID,
      message:
        '通用 OpenAI 兼容上游的凭据必须是一个 JSON 对象，至少含 `baseUrl` 与 `apiKey`。'
        + '示例：{"baseUrl": "https://example.com/v1", "apiKey": "sk-…", "models": ["deepseek-chat"]}',
    })
  }
  const source = unwrap(input as Record<string, unknown>)

  const baseUrlRaw = readString(source, ['baseUrl', 'base_url', 'upstreamBaseUrl', 'upstream_base_url', 'endpoint', 'url'])
  if (baseUrlRaw === undefined) {
    throw new ProviderError({
      provider: OPENAI_COMPATIBLE_PROVIDER_ID,
      message: '缺少 Base URL：请填上游给的地址（`baseUrl`，如 https://example.com/v1，可带 /v1 也可不带）。',
    })
  }
  const baseUrl = normalizeBaseUrl(baseUrlRaw)

  const apiKey = readString(source, ['apiKey', 'api_key', 'key'])
  if (apiKey === undefined) {
    throw new ProviderError({
      provider: OPENAI_COMPATIBLE_PROVIDER_ID,
      message: '缺少 API KEY（`apiKey` / `api_key` / `key`）：请填上游给的 KEY。',
    })
  }

  const extraKeys = parseApiKeyEntries(source['apiKeys'] ?? source['keys'] ?? source['api_keys'])
  if (extraKeys === undefined) {
    throw new ProviderError({
      provider: OPENAI_COMPATIBLE_PROVIDER_ID,
      message: '备用 KEY 列表 `apiKeys` 格式不对：请用字符串数组 ["sk-…"]，或对象数组 [{"key": "sk-…", "priority": 1, "weight": 2}]。',
    })
  }
  const models = parseStringList(source['models'] ?? source['modelList'] ?? source['model_list'])
  if (models !== undefined && models.length === 0) {
    throw new ProviderError({
      provider: OPENAI_COMPATIBLE_PROVIDER_ID,
      message: '模型列表 `models` 填了但解析后为空：请填上游模型名（数组，或逗号/换行分隔）。',
    })
  }
  const modelMap = parseModelMap(source['modelMap'] ?? source['model_map'] ?? source['modelMapping'] ?? source['model_mapping'])
  if (modelMap === undefined && (source['modelMap'] !== undefined || source['model_map'] !== undefined || source['modelMapping'] !== undefined || source['model_mapping'] !== undefined)) {
    throw new ProviderError({
      provider: OPENAI_COMPATIBLE_PROVIDER_ID,
      message: '模型映射 `modelMap` 格式不对：请用对象 {"上游模型名": "对外模型名"}，或 ["上游名=对外名"] 数组。',
    })
  }
  const priority = parseIntField(source['priority'])
  if (source['priority'] !== undefined && priority === undefined) {
    throw new ProviderError({
      provider: OPENAI_COMPATIBLE_PROVIDER_ID,
      message: '优先级 `priority` 必须是整数（越小越优先）。',
    })
  }
  const weight = parsePositiveField(source['weight'])
  if (source['weight'] !== undefined && weight === undefined) {
    throw new ProviderError({
      provider: OPENAI_COMPATIBLE_PROVIDER_ID,
      message: '权重 `weight` 必须是大于 0 的数字（越大越优先）。',
    })
  }

  const nickname = readString(source, ['nickname', 'name', 'label'])
  let host = ''
  try {
    host = new URL(baseUrl).host
  } catch {
    host = ''
  }

  // ⚠️ uid 不能直接用 KEY（uid 会出现在面板/日志里），用 Base URL + 首个 KEY
  // 的指纹派生；同一份配置恒得同一 uid（去重键），KEY 本身仍加密存储。
  const uid = `${OPENAI_COMPATIBLE_PROVIDER_ID}-${openAiCompatibleFingerprint(`${baseUrl}\0${apiKey}`).slice(0, 16)}`

  return {
    provider: OPENAI_COMPATIBLE_PROVIDER_ID,
    uid,
    accessToken: apiKey,
    refreshToken: '',
    // ⚠️ 静态 KEY：上游给的 KEY 没有续期机制（`expiresAt = 0` = 未知/不过期）。
    // 真失效时上游回 401，由 `shouldRotate` 换号处理，不做本地猜测。
    expiresAt: 0,
    nickname: nickname ?? (host !== '' ? `OpenAI 兼容（${host}）` : 'OpenAI 兼容上游'),
    extras: {
      [EXTRA_BASE_URL]: baseUrl,
      ...(extraKeys.length > 0 ? { [EXTRA_API_KEYS]: JSON.stringify(extraKeys) } : {}),
      ...(models !== undefined ? { [EXTRA_MODELS]: JSON.stringify(models) } : {}),
      ...(modelMap !== undefined && Object.keys(modelMap).length > 0
        ? { [EXTRA_MODEL_MAP]: JSON.stringify(modelMap) }
        : {}),
      ...(priority !== undefined ? { [EXTRA_PRIORITY]: String(priority) } : {}),
      ...(weight !== undefined ? { [EXTRA_WEIGHT]: String(weight) } : {}),
    },
  }
}

/** 从凭据里读 Base URL（缺失时返回 `''`，由调用方报错）。 */
export function baseUrlOf(credential: ProviderCredential): string {
  const v = credential.extras[EXTRA_BASE_URL]
  return typeof v === 'string' ? v : ''
}

/** 从凭据里读配置的模型列表（上游模型名；未填返回 `[]`）。 */
export function configuredModelsOf(credential: ProviderCredential): string[] {
  const raw = credential.extras[EXTRA_MODELS]
  if (typeof raw !== 'string' || raw === '') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

/** 从凭据里读模型映射（上游模型名 → 对外模型名；未填返回 `{}`）。 */
export function modelMapOf(credential: ProviderCredential): Record<string, string> {
  const raw = credential.extras[EXTRA_MODEL_MAP]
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

/** 从凭据里读优先级（越小越优先；未填返回 `undefined`）。 */
export function priorityOf(credential: ProviderCredential): number | undefined {
  const raw = credential.extras[EXTRA_PRIORITY]
  if (typeof raw !== 'string' || raw === '') return undefined
  const n = Number(raw)
  return Number.isInteger(n) ? n : undefined
}

/** 从凭据里读权重（越大越优先；未填返回 `undefined`）。 */
export function weightOf(credential: ProviderCredential): number | undefined {
  const raw = credential.extras[EXTRA_WEIGHT]
  if (typeof raw !== 'string' || raw === '') return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

/**
 * 一份凭据内的全部 KEY（主 KEY 在前，备用 KEY 在后）。
 *
 * ⚠️ 顺序即主备顺序：备用 KEY 在导入时已按 `priority`/`weight` 排过序
 * （见 {@link parseApiKeyEntries}），这里只按存好的顺序返回，不重排。
 * 顶层的 `priority`/`weight` 是**按凭据**的字段，不参与这里的排序
 * （见文件头「优先级 / 权重（按凭据）」的已知局限说明）。
 */
export function apiKeysOf(credential: ProviderCredential): string[] {
  const keys = [credential.accessToken]
  const raw = credential.extras[EXTRA_API_KEYS]
  if (typeof raw === 'string' && raw !== '') {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        for (const k of parsed) {
          if (typeof k === 'string' && k !== '' && !keys.includes(k)) keys.push(k)
        }
      }
    } catch {
      // 解析失败就只用主 KEY（不因此让整份凭据不可用）
    }
  }
  return keys
}

/** 上游模型名 → 对外模型名（无映射时原样）。 */
export function externalModelOf(credential: ProviderCredential, upstreamModel: string): string {
  const map = modelMapOf(credential)
  return Object.hasOwn(map, upstreamModel) ? (map[upstreamModel] as string) : upstreamModel
}

/**
 * 对外模型名 → 上游模型名（发请求前用）。
 *
 * 顺序：① 请求名本身就是上游名（在映射的键里）→ 原样；
 * ② 请求名是某个对外名 → 反查回上游名；
 * ③ 都不是 → 原样透传（上游可能本来就认这个名字，拦下来只会误伤）。
 */
export function upstreamModelOf(credential: ProviderCredential, externalModel: string): string {
  const map = modelMapOf(credential)
  if (Object.hasOwn(map, externalModel)) return externalModel
  for (const [upstream, external] of Object.entries(map)) {
    if (external === externalModel) return upstream
  }
  return externalModel
}

/** 把上游模型名列表转成 `ProviderModel[]`（对外名展示）。 */
export function toProviderModels(credential: ProviderCredential, upstreamModels: readonly string[]): ProviderModel[] {
  return upstreamModels.map((id) => ({
    id: externalModelOf(credential, id),
    name: externalModelOf(credential, id),
    // ⚠️ 上下文窗口 / 输出上限 / 图片支持：通用上游**没给**这些信息，
    // `0` / `false` 是「未知」的诚实值，不是「不支持」——不要编造数字。
    contextWindow: 0,
    maxOutput: 0,
    supportsImage: false,
    isFree: false,
  }))
}

// ─────────────────────────── 模型目录探测 ───────────────────────────

/** 模型目录探测结果（`listModels` 与连通性测试共用）。 */
export type ModelsProbeStatus = 'ok' | 'auth-failed' | 'missing' | 'unreachable'

export interface ModelsProbe {
  status: ModelsProbeStatus
  /** 上游 `/v1/models` 返回的模型名（上游名；探测失败时为空）。 */
  models: string[]
  /** 可读说明（会原样显示在面板测试结果里）。 */
  detail: string
}

/**
 * 探测上游的 `GET /v1/models`。
 *
 * ⚠️ 状态分得细是有意的——面板测试要能区分「KEY 错了」「上游没这个接口」
 * 与「连不上」三种完全不同的下一步：
 * - `ok`：上游给了目录；
 * - `auth-failed`：401/403，KEY 不对（或被上游拒了）；
 * - `missing`：404/405/501 或响应不是 OpenAI 目录形状——很多中转站
 *   只实现对话、不实现模型目录，**不是**「上游坏了」；
 * - `unreachable`：网络层失败（DNS、连接被拒、超时）或 429/5xx。
 */
export async function probeModelsEndpoint(
  credential: ProviderCredential,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<ModelsProbe> {
  const baseUrl = baseUrlOf(credential)
  if (baseUrl === '') {
    return { status: 'unreachable', models: [], detail: '凭据里没有 Base URL，请重新导入' }
  }
  const keys = apiKeysOf(credential)
  const key = keys[0] ?? ''
  let response: Response
  try {
    response = await fetcher(modelsUrl(baseUrl), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...(key === '' ? {} : { Authorization: `Bearer ${key}` }),
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(OPENAI_COMPATIBLE_LIST_TIMEOUT_MS)]),
    })
  } catch (error) {
    return {
      status: 'unreachable',
      models: [],
      detail: `连不上上游（${error instanceof Error ? error.message : String(error)}），请检查 Base URL 与网络`,
    }
  }
  if (response.status === 401 || response.status === 403) {
    return { status: 'auth-failed', models: [], detail: `上游拒绝鉴权（HTTP ${response.status}）：KEY 不对或已被上游停用` }
  }
  if (!response.ok) {
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      return { status: 'missing', models: [], detail: `上游没有 /v1/models 接口（HTTP ${response.status}）：该中转站可能只支持对话` }
    }
    return { status: 'unreachable', models: [], detail: `上游模型目录请求失败（HTTP ${response.status}）` }
  }
  let parsed: unknown
  try {
    parsed = (await response.json()) as unknown
  } catch {
    return { status: 'missing', models: [], detail: '上游 /v1/models 返回的不是合法 JSON' }
  }
  const data = parsed !== null && typeof parsed === 'object'
    ? (parsed as Record<string, unknown>)['data']
    : undefined
  if (!Array.isArray(data)) {
    return { status: 'missing', models: [], detail: '上游 /v1/models 的响应里没有 data 数组' }
  }
  const models: string[] = []
  for (const item of data) {
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      const id = (item as Record<string, unknown>)['id']
      if (typeof id === 'string' && id !== '' && !models.includes(id)) models.push(id)
    }
  }
  return { status: 'ok', models, detail: `模型目录正常，共 ${models.length} 个模型` }
}

/**
 * 连通性测试（面板「测试」按钮与 `/admin/providers/test` 共用）。
 *
 * 判定口径（见 {@link probeModelsEndpoint} 的状态说明）：
 * - 目录正常 → 通过，返回上游模型（已按映射转成对外名）；
 * - 上游没有 `/v1/models`，但用户填了模型列表 → **通过（带提醒）**：
 *   很多中转站只实现对话，目录缺失不等于不能用；是否真能对话以首次
 *   调用为准（提醒里写明）；
 * - 上游没有 `/v1/models`，且用户也没填模型列表 → 不通过（没法知道能调什么）；
 * - 鉴权失败 / 连不上 → 不通过。
 */
export interface OpenAiCompatibleTestResult {
  ok: boolean
  modelsEndpoint: ModelsProbeStatus
  /** 对外模型名列表。 */
  models: string[]
  detail: string
}

export async function testOpenAiCompatibleConnection(
  credential: ProviderCredential,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<OpenAiCompatibleTestResult> {
  const probe = await probeModelsEndpoint(credential, signal, fetcher)
  const configured = configuredModelsOf(credential)
  if (probe.status === 'ok') {
    const models = probe.models.map((m) => externalModelOf(credential, m))
    return { ok: true, modelsEndpoint: 'ok', models, detail: probe.detail }
  }
  if (probe.status === 'auth-failed' || probe.status === 'unreachable') {
    return { ok: false, modelsEndpoint: probe.status, models: [], detail: probe.detail }
  }
  // missing：上游没有目录接口
  if (configured.length > 0) {
    return {
      ok: true,
      modelsEndpoint: 'missing',
      models: configured.map((m) => externalModelOf(credential, m)),
      detail: `${probe.detail}；已用你填的模型列表（${configured.length} 个），是否真能对话以首次调用为准`,
    }
  }
  return {
    ok: false,
    modelsEndpoint: 'missing',
    models: [],
    detail: `${probe.detail}；且你没有填模型列表——请在模型列表里填上游模型名，或换一个支持 /v1/models 的上游`,
  }
}

// ─────────────────────────── Provider ───────────────────────────

/**
 * 列出模型目录。
 *
 * - 上游有 `/v1/models` → 用上游目录；用户填了模型列表时只留交集…
 *   不，**用户填的列表为准**：若用户填了，就直接返回填的列表（已按映射
 *   转对外名），上游目录只用来确认「KEY 有效、连得上」；
 *   若用户没填，就返回上游目录。
 * - 上游没有 `/v1/models` → 回落到用户填的列表；也没填就抛错（见测试口径）。
 * - 鉴权失败 / 连不上 → 抛错（面板模型页会如实显示原因）。
 */
async function listModels(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderModel[]> {
  const probe = await probeModelsEndpoint(credential, signal)
  const configured = configuredModelsOf(credential)
  if (probe.status === 'auth-failed' || probe.status === 'unreachable') {
    throw new ProviderError({
      provider: OPENAI_COMPATIBLE_PROVIDER_ID,
      message: `通用 OpenAI 兼容上游模型目录拉取失败：${probe.detail}`,
      httpStatus: probe.status === 'auth-failed' ? 401 : 0,
      retryable: probe.status === 'unreachable',
    })
  }
  if (probe.status === 'ok') {
    if (configured.length > 0) return toProviderModels(credential, configured)
    return toProviderModels(credential, probe.models)
  }
  // missing：上游没有目录接口
  if (configured.length > 0) return toProviderModels(credential, configured)
  throw new ProviderError({
    provider: OPENAI_COMPATIBLE_PROVIDER_ID,
    message: `通用 OpenAI 兼容上游模型目录拉取失败：${probe.detail}；且没有填写模型列表`,
  })
}

/**
 * 发起对话：按 OpenAI 格式转发到上游，返回上游原始响应。
 *
 * - `model` 按映射反查成上游名（见 {@link upstreamModelOf}）；
 * - `stream` **恒为 true**（见文件头「流式」一节）：上游回 SSE，
 *   网关在客户端要流式时透传、要非流式时聚合——与 `opencode` 同款；
 * - 多 KEY：首个 KEY 返回 401/429 时换下一个 KEY 重发；其它状态直接返回，
 *   由网关的 `!upstream.ok` 分支做失败记账与换号。
 */
async function chat(credential: ProviderCredential, request: ChatRequest): Promise<Response> {
  const baseUrl = baseUrlOf(credential)
  if (baseUrl === '') {
    throw new ProviderError({
      provider: OPENAI_COMPATIBLE_PROVIDER_ID,
      message: '通用 OpenAI 兼容上游凭据里没有 Base URL，请重新导入',
    })
  }
  const payload: Record<string, unknown> = {
    ...request.body,
    model: upstreamModelOf(credential, request.model),
    // ⚠️ 恒 true：见文件头。网关会按客户端的要求透传或聚合。
    stream: true,
  }
  const keys = apiKeysOf(credential)
  let lastResponse: Response | undefined
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i] as string
    let response: Response
    try {
      response = await fetch(chatCompletionsUrl(baseUrl), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(OPENAI_COMPATIBLE_CHAT_TIMEOUT_MS)]),
      })
    } catch (error) {
      // 网络层失败：有备用 KEY 也救不了（同一上游），直接抛给网关换号。
      if ((error as Error)?.name === 'AbortError') throw error
      throw new ProviderError({
        provider: OPENAI_COMPATIBLE_PROVIDER_ID,
        message: `通用 OpenAI 兼容上游请求失败（网络）：${error instanceof Error ? error.message : String(error)}`,
        retryable: true,
      })
    }
    if (response.ok) return response
    lastResponse = response
    // 401/429 才换下一个 KEY；其它状态是请求本身的问题，换 KEY 无用。
    const hasNext = i < keys.length - 1
    if (!hasNext || (response.status !== 401 && response.status !== 429)) return response
    // 继续循环前把已读到一半的 body 取消掉，避免连接挂起。
    try {
      await response.body?.cancel()
    } catch {
      // 忽略
    }
  }
  // keys 为空理论上到不了这里（parseCredential 保证至少一个 KEY）；
  // 兜底：返回最后一次响应，实在没有就抛错。
  if (lastResponse !== undefined) return lastResponse
  throw new ProviderError({
    provider: OPENAI_COMPATIBLE_PROVIDER_ID,
    message: '通用 OpenAI 兼容上游没有可用的 API KEY，请重新导入',
  })
}

export const openAiCompatibleProvider: Provider = {
  /**
   * 对象判别式：**必须同时**有 Base URL 与 KEY 字段才命中。
   *
   * ⚠️ 只认其中一个会抢走别家凭据（别家也有 `apiKey`/`key` 字段名，
   * 只是没有 Base URL）。两个字段同时出现是本供应商独有的形状。
   */
  matchesShape(input) {
    const hasBase = ['baseUrl', 'base_url', 'upstreamBaseUrl', 'endpoint'].some(
      (k) => typeof input[k] === 'string' && (input[k] as string).trim() !== '',
    )
    if (!hasBase) return false
    return ['apiKey', 'api_key', 'key'].some(
      (k) => typeof input[k] === 'string' && (input[k] as string).trim() !== '',
    )
  },

  // ⚠️ 没有 `bareStringPattern`：裸字符串没有 Base URL，不知道发去哪，
  // 故**不支持**直接粘贴 KEY 字符串，必须给完整 JSON（见文件头）。

  id: OPENAI_COMPATIBLE_PROVIDER_ID,
  name: 'OpenAI 兼容上游',
  capabilities: {
    /**
     * ❌ **没有登录流程**（不是「登录不可移植」，而是**上游本就没有**）。
     * 凭据就是用户从别家中转站/平台复制来的 KEY，直接贴进来。
     */
    login: false,
    loginBlockedReason: '通用 OpenAI 兼容上游没有登录流程——请从别家中转站/平台复制一个 KEY，'
      + '连同它的 Base URL 一起粘贴导入（面板里有专门的表单，也可直接贴 JSON）。',
    listModels: true,
    chat: true,
    /** ❌ 通用上游没有统一的余额端点（各家中转站的余额接口各不相同）。 */
    balance: false,
    /** ❌ 同上：没有统一的签到/领取机制。 */
    checkin: false,
    checkinBlockedReason: '通用 OpenAI 兼容上游没有统一的签到 API（各家中转站的规则各不相同）。',
  },
  parseCredential,
  listModels,
  chat,
  shouldRotate(status, _bodyText) {
    // 401/403：KEY 坏了，换一个账号（另一份 KEY）可能有用；
    // 429/402/5xx：限流/欠费/服务端故障，换号是既定策略；
    // 400/404：请求本身的问题，换号无用。
    if (status === 401 || status === 403 || status === 429 || status === 402) return true
    return status >= 500
  },
}

// ⚠️ `balance` / `checkin` / `refresh` 在 `Provider` 接口里是**可选方法**，
// 这里**有意不实现**（`capabilities.balance = false`、`checkin = false`，
// KEY 是静态的、无续期机制）。不写「空实现」是有意的：空实现会让网关
// 以为调用是安全的，而 `capabilities` 为 false 时不该被调用。
