/**
 * 即梦 Jimeng 生视频任务通道（`jimeng`）供应商适配器。
 *
 * ## 定位
 *
 * 即梦**有官方 API**（火山引擎视觉智能，即梦视频生成），本文件按
 * new-api 的 Jimeng 任务插件（`plugins/tasks/jimeng/plugin.js`，
 * 见 `学习笔记-new-api.md` §1.3）实现：提交视频生成任务 → 轮询取片。
 * **没有连过任何真实上游**（只有 mock 单测），第一次真实提交才是验证。
 *
 * ## 鉴权（两种，见 new-api 插件）
 *
 * - 直连火山：KEY 是 `AK|SK` 两段（`|` 连接），用火山引擎 SigV4 签名
 *  （`HMAC-SHA256`，service `cv`、region `cn-north-1`，见
 *   {@link signVolcRequest}）；签名算法与本地 `codearts.ts` 的
 *   AK/SK 签名同款思路（`crypto.subtle` 的 HMAC-SHA256），只是协议
 *   不同（华为 `SDK-HMAC-SHA256` vs 火山 SigV4），不要混用。
 *   AK/SK 去火山引擎控制台开（即梦视频生成应用）。
 * - 走下游中转：KEY 以 `sk-` 开头，直接 `Bearer <KEY>`，不签名。
 *
 * ## 协议（new-api 插件形态）
 *
 * ```
 * POST {base}/api/common/v3/submit_task_v2   （CVSync2AsyncSubmitTask）
 *   body: { "req_key": "jimeng_t2v_v30", "prompt": "…", "duration": 5 }
 *   → { "code": 10000, "data": { "task_id": "…" } }（成功标志 code === 10000）
 * POST {base}/api/common/v3/get_result_v2    （CVSync2AsyncGetResult，轮询也是 POST）
 *   body: { "req_key": "jimeng_t2v_v30", "task_id": "…" }
 *   → { "code": 10000, "data": { "status": "done", "video_url": "https://…" } }
 * ```
 *
 * 模型名即上游 `req_key`（如 `jimeng_t2v_v30` 文生视频 3.0），
 * 不同的 `req_key` 对应不同的产品档位（见学习笔记 §1.3 的计费小节）。
 * 轮询也要带提交时的 `req_key`，故 `fetchJimengVideoTask` 的输入里有 `model`。
 *
 * ⚠️ **形态存疑点**：火山官方 CV 接口另有 `?Action=CVSync2AsyncSubmitTask`
 * 查询参数形态；上面两条 `/api/common/v3/…` 路径是 new-api 插件声明的
 * 相对路径。若第一次真实提交报 404 / 非法 Action，按当时火山文档把
 * 路径改成本文件内的查询参数形态 —— 改动只应发生在本文件。
 *
 * ## 凭据形态（`/admin/import` 接受的 JSON）
 *
 * ```json
 * { "provider": "jimeng", "apiKey": "AK|SK" }
 * { "provider": "jimeng", "apiKey": "sk-…（下游中转）", "baseUrl": "https://…" }
 * ```
 *
 * `baseUrl` 可选（留空用火山视觉端点 `https://visual.volcengineapi.com`）。
 *
 * ## 能力
 *
 * `chat: false`（即梦没有对话）、`listModels: true`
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
export const JIMENG_PROVIDER_ID = 'jimeng'

/** 火山视觉端点（官方默认 Base URL）。 */
export const JIMENG_DEFAULT_BASE_URL = 'https://visual.volcengineapi.com'

/** 上游请求超时（毫秒）：提交与轮询都是单次短请求，取 30 秒。 */
export const JIMENG_TIMEOUT_MS = 30_000

/** 缺省模型（即上游 req_key，文生视频 3.0）。 */
export const JIMENG_DEFAULT_MODEL = 'jimeng_t2v_v30'

/** `extras` 的键名。 */
export const EXTRA_JIMENG_BASE_URL = 'baseUrl'

/** 火山 SigV4 的 service / region（即梦属视觉智能 cv，华北）。 */
export const JIMENG_VOLC_SERVICE = 'cv'
export const JIMENG_VOLC_REGION = 'cn-north-1'

/** 即梦 KEY 的两种形态。 */
export type JimengApiKey
  = | { kind: 'official'; accessKey: string; secretKey: string }
    | { kind: 'relay'; key: string }

/**
 * 解析即梦 KEY。
 *
 * - `sk-` 开头 → 下游中转，直接 Bearer；
 * - 含 `|` → 火山 `AK|SK` 两段；
 * - 其余 → 报错（写清两种格式）。
 */
export function parseJimengApiKey(apiKey: string): JimengApiKey {
  if (apiKey.startsWith('sk-')) return { kind: 'relay', key: apiKey }
  const bar = apiKey.indexOf('|')
  if (bar > 0) {
    const accessKey = apiKey.slice(0, bar).trim()
    const secretKey = apiKey.slice(bar + 1).trim()
    if (accessKey !== '' && secretKey !== '') return { kind: 'official', accessKey, secretKey }
  }
  throw new ProviderError({
    provider: JIMENG_PROVIDER_ID,
    message:
      '即梦的 KEY 格式不对：直连火山请填 `AK|SK` 两段'
      + '（`|` 连接，AK/SK 去火山引擎控制台开即梦视频生成应用）；'
      + '走下游中转请填 `sk-` 开头的 KEY。',
  })
}

/** 解析即梦凭据（baseUrl 可选，留空用火山视觉端点）。 */
export function parseJimengCredential(input: unknown): ProviderCredential {
  return parseVideoChannelCredential(input, {
    providerId: JIMENG_PROVIDER_ID,
    displayName: '即梦 Jimeng',
    defaultBaseUrl: JIMENG_DEFAULT_BASE_URL,
    keySourceHint:
      'KEY 去火山引擎控制台开即梦视频生成应用（AK 与 SK，填成 `AK|SK`）；'
      + '走下游中转则填 `sk-` 开头的 KEY。',
    validateApiKey(apiKey) {
      try {
        parseJimengApiKey(apiKey)
        return undefined
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    },
  })
}

/** 从凭据里读 Base URL（缺失返回 `''`，由调用方报错）。 */
export function jimengBaseUrlOf(credential: ProviderCredential): string {
  return videoChannelBaseUrlOf(credential)
}

/** 拼提交地址。 */
export function jimengSubmitUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/api/common/v3/submit_task_v2`
}

/** 拼轮询地址（轮询也是 POST，不是 GET）。 */
export function jimengFetchUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/api/common/v3/get_result_v2`
}

// ─────────────────────────── 火山 SigV4 签名 ───────────────────────────

/** 字节数组 → 小写 hex。 */
function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** `SHA-256` 摘要的 hex（Workers 原生支持 `crypto.subtle.digest`）。 */
async function sha256Hex(data: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', data.slice().buffer as ArrayBuffer)
  return toHex(new Uint8Array(hash))
}

/** `HMAC-SHA256`（返回原始字节，供密钥链式派生用）。 */
async function hmacBytes(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    key.slice().buffer as ArrayBuffer,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, data.slice().buffer as ArrayBuffer)
  return new Uint8Array(sig)
}

/**
 * 用火山引擎 SigV4 签一个请求，返回**需要合并到请求里的头**。
 *
 * 协议（火山标准 SigV4，与 AWS SigV4 同形、两处不同）：
 * - 算法是 `HMAC-SHA256`（不是 `AWS4-HMAC-SHA256`），
 *   派生链末端是 `"request"`（不是 `"aws4_request"`）；
 * - 参与签名的头：`host`、`x-date`、`x-content-sha256`、`content-type`，
 *   均按头名小写字典序进 canonical request。
 *
 * ⚠️ 不要拿 `codearts.ts` 的华为 `SDK-HMAC-SHA256` 签名直接套 ——
 * 两家算法名、派生链、头集合都不同，套了必 401。
 */
export async function signVolcRequest(
  accessKey: string,
  secretKey: string,
  method: string,
  urlStr: string,
  body: Uint8Array,
  now: Date = new Date(),
): Promise<Map<string, string>> {
  const url = new URL(urlStr)
  const encoder = new TextEncoder()
  const dateStamp = now.toISOString().slice(0, 10).replaceAll('-', '')
  const xDate = `${dateStamp}T${now.toISOString().slice(11, 19).replaceAll(':', '')}Z`
  const payloadHash = await sha256Hex(body)

  const headers = new Map<string, string>()
  headers.set('host', url.host)
  headers.set('x-date', xDate)
  headers.set('x-content-sha256', payloadHash)
  headers.set('content-type', 'application/json')

  const signedHeaders: string[] = []
  headers.forEach((_, k) => signedHeaders.push(k))
  signedHeaders.sort()
  const headerLines = signedHeaders.map((k) => `${k}:${headers.get(k) ?? ''}`)
  const canonicalRequest = [
    method.toUpperCase(),
    url.pathname,
    url.search.slice(1),
    headerLines.join('\n'),
    '',
    signedHeaders.join(';'),
    payloadHash,
  ].join('\n')

  const scope = `${dateStamp}/${JIMENG_VOLC_REGION}/${JIMENG_VOLC_SERVICE}/request`
  const canonicalHash = await sha256Hex(encoder.encode(canonicalRequest))
  const stringToSign = `HMAC-SHA256\n${xDate}\n${scope}\n${canonicalHash}`
  const kDate = await hmacBytes(encoder.encode(secretKey), encoder.encode(dateStamp))
  const kRegion = await hmacBytes(kDate, encoder.encode(JIMENG_VOLC_REGION))
  const kService = await hmacBytes(kRegion, encoder.encode(JIMENG_VOLC_SERVICE))
  const kSigning = await hmacBytes(kService, encoder.encode('request'))
  const signature = toHex(await hmacBytes(kSigning, encoder.encode(stringToSign)))

  headers.set(
    'Authorization',
    `HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders.join(';')}, Signature=${signature}`,
  )
  return headers
}

/**
 * 按 KEY 形态拼请求头（官方直连先 SigV4 签名，中转直接 Bearer）。
 *
 * 返回 `Headers`：含 `Authorization` 与 `content-type`
 *（签名时这两个头都参与了签名，发送时必须原样带上）。
 */
export async function jimengAuthHeaders(
  credential: ProviderCredential,
  method: string,
  url: string,
  body: Uint8Array,
): Promise<Headers> {
  const parsed = parseJimengApiKey(credential.accessToken)
  const headers = new Headers()
  if (parsed.kind === 'relay') {
    headers.set('Authorization', `Bearer ${parsed.key}`)
    headers.set('Content-Type', 'application/json')
    headers.set('Accept', 'application/json')
    return headers
  }
  const signed = await signVolcRequest(parsed.accessKey, parsed.secretKey, method, url, body)
  signed.forEach((value, key) => {
    // `host` 由运行时按连接目标生成，手工设置会被 fetch 拒绝/忽略。
    if (key !== 'host') headers.set(key, value)
  })
  headers.set('Accept', 'application/json')
  return headers
}

// ─────────────────────────── 上游状态归一 ───────────────────────────

/**
 * 把上游任务状态归一成网关四态。
 *
 * 接受即梦 CV 接口形态（`done` / `failed` / `generating` /
 * `in_queue` / `submitted`）与通用形态（`success` / `processing` /
 * `queued`）；认不出的非空状态一律当 `processing`。
 */
export function normalizeJimengStatus(raw: unknown): VideoChannelTaskStatus {
  if (typeof raw !== 'string') return 'processing'
  const s = raw.trim().toLowerCase()
  if (s === 'done' || s === 'success' || s === 'succeed' || s === 'succeeded' || s === 'completed') return 'success'
  if (s === 'failed' || s === 'fail' || s === 'failure' || s === 'error') return 'failed'
  if (s === 'submitted' || s === 'queued' || s === 'in_queue' || s === 'queueing' || s === 'pending' || s === 'created') return 'submitted'
  return 'processing'
}

// ─────────────────────────── 提交 / 轮询 ───────────────────────────

/** 从上游响应里取 `{code, data}`（`data` 非对象时当空对象）。 */
function codeAndData(payload: unknown): { code: unknown; data: Record<string, unknown>; message: string } {
  const top = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
  const data = top['data'] !== null && typeof top['data'] === 'object' && !Array.isArray(top['data'])
    ? (top['data'] as Record<string, unknown>)
    : {}
  return {
    code: top['code'],
    data,
    message: typeof top['message'] === 'string' ? top['message'] : '',
  }
}

/** 发一次带签名的 POST（提交与轮询共用；`body` 同时进签名与请求体）。 */
async function postJimeng(
  credential: ProviderCredential,
  url: string,
  body: Record<string, unknown>,
  fetcher: typeof fetch,
): Promise<unknown> {
  const raw = JSON.stringify(body)
  const headers = await jimengAuthHeaders(credential, 'POST', url, new TextEncoder().encode(raw))
  let response: Response
  try {
    response = await fetcher(url, {
      method: 'POST',
      headers,
      body: raw,
      signal: AbortSignal.timeout(JIMENG_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ProviderError({
      provider: JIMENG_PROVIDER_ID,
      message: `即梦任务请求失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  if (response.status === 401 || response.status === 403) {
    throw new ProviderError({
      provider: JIMENG_PROVIDER_ID,
      message: `即梦上游鉴权失败（HTTP ${response.status}）：AK/SK 不对、签名不对或应用没开视频生成权限，`
        + '请检查 apiKey 是否为 `AK|SK` 两段、应用是否开通',
      httpStatus: response.status,
      retryable: true,
    })
  }
  if (!response.ok) {
    throw new ProviderError({
      provider: JIMENG_PROVIDER_ID,
      message: `即梦任务请求失败（HTTP ${response.status}）`,
      httpStatus: response.status,
      retryable: response.status >= 500,
    })
  }
  try {
    return (await response.json()) as unknown
  } catch {
    throw new ProviderError({
      provider: JIMENG_PROVIDER_ID,
      message: '即梦上游接口返回的不是合法 JSON',
    })
  }
}

/**
 * 提交视频生成任务（`POST {base}/api/common/v3/submit_task_v2`）。
 *
 * 成功标志是 `code === 10000`，任务 id 在 `data.task_id`；
 * `code` 不对时按上游 `message` 抛错。
 */
export async function submitJimengVideo(
  credential: ProviderCredential,
  input: VideoSubmitInput,
  fetcher: typeof fetch = fetch,
): Promise<VideoSubmitResult> {
  const baseUrl = jimengBaseUrlOf(credential)
  if (baseUrl === '') {
    throw new ProviderError({
      provider: JIMENG_PROVIDER_ID,
      message: '即梦凭据里没有 Base URL，请重新导入',
    })
  }
  const prompt = input.prompt.trim()
  if (prompt === '') {
    throw new ProviderError({ provider: JIMENG_PROVIDER_ID, message: '生视频缺少 prompt（提示词）', httpStatus: 400 })
  }
  const payload = await postJimeng(credential, jimengSubmitUrl(baseUrl), {
    req_key: input.model,
    prompt,
    ...(input.duration !== undefined && Number.isFinite(input.duration) ? { duration: Math.floor(input.duration) } : {}),
    ...(input.ratio !== undefined && input.ratio !== '' ? { aspect_ratio: input.ratio } : {}),
  }, fetcher)
  const { code, data, message } = codeAndData(payload)
  if (code !== 10000 && code !== '10000') {
    throw new ProviderError({
      provider: JIMENG_PROVIDER_ID,
      message: `即梦任务提交被上游拒绝：${message === '' ? `code=${String(code)}` : message.slice(0, 200)}`,
    })
  }
  const upstreamId = typeof data['task_id'] === 'string' && data['task_id'] !== ''
    ? (data['task_id'] as string)
    : typeof data['taskId'] === 'string' && data['taskId'] !== ''
      ? (data['taskId'] as string)
      : ''
  if (upstreamId === '') {
    throw new ProviderError({
      provider: JIMENG_PROVIDER_ID,
      message: '即梦上游提交成功但没有返回任务 id（data.task_id 字段缺失）',
    })
  }
  return { upstreamId }
}

/**
 * 轮询视频任务（`POST {base}/api/common/v3/get_result_v2`，轮询也是 POST）。
 *
 * 上游回 `{code: 10000, data: {status: "done", video_url}}`；
 * `code` 不对时按上游 `message` 抛错。轮询也要带提交时的 `req_key`
 *（`input.model`，缺省用默认模型）。
 */
export async function fetchJimengVideoTask(
  credential: ProviderCredential,
  input: VideoFetchInput,
  fetcher: typeof fetch = fetch,
): Promise<VideoFetchResult> {
  const baseUrl = jimengBaseUrlOf(credential)
  if (baseUrl === '') {
    throw new ProviderError({
      provider: JIMENG_PROVIDER_ID,
      message: '即梦凭据里没有 Base URL，请重新导入',
    })
  }
  const payload = await postJimeng(credential, jimengFetchUrl(baseUrl), {
    req_key: input.model ?? JIMENG_DEFAULT_MODEL,
    task_id: input.upstreamId,
  }, fetcher)
  const { code, data, message } = codeAndData(payload)
  if (code !== 10000 && code !== '10000') {
    throw new ProviderError({
      provider: JIMENG_PROVIDER_ID,
      message: `即梦任务轮询被上游拒绝：${message === '' ? `code=${String(code)}` : message.slice(0, 200)}`,
    })
  }
  const status = normalizeJimengStatus(data['status'])
  const videoUrl = typeof data['video_url'] === 'string' && data['video_url'] !== ''
    ? (data['video_url'] as string)
    : typeof data['url'] === 'string' && data['url'] !== ''
      ? (data['url'] as string)
      : undefined
  const error = typeof data['fail_reason'] === 'string' && data['fail_reason'] !== ''
    ? (data['fail_reason'] as string).slice(0, 200)
    : typeof data['message'] === 'string' && data['message'] !== '' && status === 'failed'
      ? (data['message'] as string).slice(0, 200)
      : undefined
  return {
    upstreamId: typeof data['task_id'] === 'string' && data['task_id'] !== '' ? (data['task_id'] as string) : input.upstreamId,
    status,
    ...(videoUrl !== undefined ? { videoUrl } : {}),
    ...(error !== undefined ? { error } : {}),
  }
}

// ─────────────────────────── Provider ───────────────────────────

export const jimengProvider = {
  ...makeVideoChannelProvider({
  id: JIMENG_PROVIDER_ID,
  name: '即梦 Jimeng',
  loginBlockedReason:
    '即梦没有登录流程——请去火山引擎控制台开即梦视频生成应用，'
    + '把 AK 与 SK 填成 `AK|SK` 粘贴导入；走下游中转则填 `sk-` 开头的 KEY。',
  checkinBlockedReason: '即梦官方没有签到机制。',
  parseCredential: parseJimengCredential,
  defaultModels: ['jimeng_t2v_v30'],
  chatHint: '只支持生视频任务：POST /v1/videos（model 用 jimeng/…）',
}),
  matchesShape(input: Record<string, unknown>) {
    return input['provider'] === 'jimeng'
  },
}
