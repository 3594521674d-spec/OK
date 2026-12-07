/**
 * 腾讯元宝（Yuanbao）账号直连（`yuanbao`）供应商适配器。
 *
 * ## 协议来源（逆向）
 *
 * `WebLLmTech/yuanbao-deno-api`（原 `L-Chris/yuanbao-deno-api`，Deno/TS，
 * 跟进到元宝网页 `2.83.11` / commit `0d2b8477`，2026-09 改版排查指南）。
 * 本文件只实现**纯 Cookie** 路线，不做 QIMEI 签名、不接 browserless、
 * 不移植 `getUSKeySync`—— 实测会告诉我们该账号是否被强制签名校验。
 *
 * ## 端点（base `https://yuanbao.tencent.com`）
 *
 * - 模型目录：`POST /api/agent/model/list`，body `{"agentId":"<id>"}`，无需签名。
 *   ⚠️ 该端点的**响应形状未经验证**（README 只给了请求，没给响应示例）——
 *   这里做防御性解析，解析不到就回落静态表；实测时以返回体为准。
 * - 建会话：`POST /api/user/agent/conversation/create`，body `{"agentId":"<id>"}`。
 * - 对话：`POST /api/chat/<会话 id>`，SSE 流式。`model` 字段固定写
 *   `"gpt_175B_0404"`（与 `chatModelId` 不同），真实模型走 `chatModelExtInfo`。
 * - 会话在每次对话前新建（与 deno-api 同款：一次对话一个会话），用完不删除。
 *
 * ## 凭据（`/admin/import` 接受的 JSON）
 *
 * ```json
 * { "provider": "yuanbao", "hy_user": "…", "hy_token": "…", "agentId": "…", "nickname": "我的元宝" }
 * ```
 *
 * 三个值都从浏览器里抠：登录 `yuanbao.tencent.com` 后 F12 → Application →
 * Cookies 取 `hy_user`、`hy_token`，`agentId` 取自 URL
 * `https://yuanbao.tencent.com/chat/<agentId>`。
 * 也接受：`{ "cookie": "hy_source=web; hy_user=…; hy_token=…", "agentId": "…" }`
 * （整条 Cookie 头 + agentId），以及 deno-api 的 Authorization 头字符串
 * `Bearer <hy_token> agentId:<agentId> hy_user:<hy_user>`。
 *
 * ## 凭据有效期
 *
 * `hy_token` 有时效性，过期时上游回 HTTP 401 `code: 20002 登录态已过期`——
 * **没有续期接口**，只能重新登录官网取 Cookie 再导入（与豆包同款纪律，
 * 故 `capabilities.login=false`、`refresh` 不实现）。
 *
 * ## 签名门槛（实测判据）
 *
 * 元宝网页 2.83.11 起，会话创建与聊天接口在签名白名单内。纯 Cookie 模式下
 * 本文件仍按 deno-api 的 `generateHeaders` 发 `X-Timestamp` /
 * `X-Bus-Params-Md5`（`h38` 为空时的 md5）与空 `X-Uskey`。若账号开了严格
 * 校验，上游 SSE 会回 `{"type":"error","msg":"服务繁忙，请稍后再试。"}`——
 * 本文件把这识别为**签名被强制**的明确错误（不是普通失败），以便下一步
 * 决定是移植签名算法还是放弃账号路线。
 *
 * ## 模型映射（对外名 → 元宝内部 id）
 *
 * 对外名沿用 `chenwr727/yuanbao-free-api` 的叫法（deepseek-v3 / deepseek-r1 /
 * hunyuan / hunyuan-t1…），内部 id 照 deno-api 的 `getModels()`。
 * 未列出的名字原样透传（新模型可能以内部 id 直接可用，实测为准）。
 */

import { ProviderError } from './types.js'
import type {
  ChatRequest,
  Provider,
  ProviderCredential,
  ProviderModel,
} from './types.js'
import { apiKeyFingerprint } from './api-key-chat.js'
import { md5Hex } from './md5.js'

export const YUANBAO_PROVIDER_ID = 'yuanbao'
export const YUANBAO_BASE_URL = 'https://yuanbao.tencent.com'
/** 逆向对齐的元宝网页版本（deno-api 的 `YUANBAO_WEB_VERSION` 缺省值）。 */
export const YUANBAO_WEB_VERSION = '2.83.11'
/** 逆向对齐的 commit tag（deno-api 的 `YUANBAO_COMMIT_TAG` 缺省值）。 */
export const YUANBAO_COMMIT_TAG = '0d2b8477'

/** 对话超时（毫秒）：与 `api-key-chat.ts` 同款 120 秒。 */
export const YUANBAO_CHAT_TIMEOUT_MS = 120_000
/** 模型目录 / 建会话超时（毫秒）。 */
export const YUANBAO_LIST_TIMEOUT_MS = 20_000

/** 上游「登录态已过期」的错误码（README 故障速查表）。 */
export const YUANBAO_LOGIN_EXPIRED_CODE = 20002
/** 上游「服务繁忙」= 签名被强制校验的标志文本（README 故障速查表）。 */
export const YUANBAO_SIGNATURE_ENFORCED_TEXT = '服务繁忙'

/** 对外模型名 → 元宝内部模型 id（deno-api `getModels()` 的 10 个）。 */
export const YUANBAO_MODEL_MAP: Readonly<Record<string, string>> = {
  'deepseek-v3': 'deep_seek_v3',
  'deepseek-v3-search': 'deep_seek_v3_search',
  'deepseek-r1': 'deep_seek',
  'deepseek-r1-search': 'deep_seek_search',
  hunyuan: 'hunyuan_gpt_175B_0404',
  'hunyuan-search': 'hunyuan_gpt_175B_0404_search',
  'hunyuan-deepsearch': 'hunyuan_gpt_175B_0404_deepsearch',
  'hunyuan-t1': 'hunyuan_t1',
  'hunyuan-t1-search': 'hunyuan_t1_search',
  'hunyuan-hy4': 'hunyuan_omnipotent_hy4',
}

/** 静态模型表（`listModels` 回落用；名字取自 deno-api 的 `getModels()`）。 */
export const YUANBAO_MODELS: ReadonlyArray<{ id: string; name: string }> = [
  { id: 'deepseek-v3', name: 'DeepSeek V3' },
  { id: 'deepseek-v3-search', name: 'DeepSeek V3（联网）' },
  { id: 'deepseek-r1', name: 'DeepSeek R1（思考）' },
  { id: 'deepseek-r1-search', name: 'DeepSeek R1（思考·联网）' },
  { id: 'hunyuan', name: '混元' },
  { id: 'hunyuan-search', name: '混元（联网）' },
  { id: 'hunyuan-deepsearch', name: '混元（深度搜索）' },
  { id: 'hunyuan-t1', name: '混元 T1（思考）' },
  { id: 'hunyuan-t1-search', name: '混元 T1（思考·联网）' },
  { id: 'hunyuan-hy4', name: '混元 HY4 预览' },
]

/** 元宝内部 id → 对外模型名（`listModels` 探测结果回填用）。 */
const YUANBAO_REVERSE_MODEL_MAP: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(YUANBAO_MODEL_MAP).map(([external, internal]) => [internal, external]),
)

/** 凭据的 `extras` 键名。 */
export const EXTRA_YUANBAO_HY_USER = 'hy_user'
export const EXTRA_YUANBAO_AGENT_ID = 'agentId'

/** 对外模型名 → 元宝内部模型 id（未列出的原样透传）。 */
export function yuanbaoInternalModelOf(externalModel: string): string {
  return YUANBAO_MODEL_MAP[externalModel] ?? externalModel
}

/** 元宝内部模型 id → 对外模型名（未列出的原样透传）。 */
export function yuanbaoExternalModelOf(internalModel: string): string {
  return YUANBAO_REVERSE_MODEL_MAP[internalModel] ?? internalModel
}

/** 取第一个非空字符串字段。 */
function readString(source: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

/** 解析 `a=b; c=d` 形态的 Cookie 头（宽容度与常见实现同款）。 */
function parseCookieHeader(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const key = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (key !== '' && value !== '') out[key] = value
  }
  return out
}

/** 由三个凭据字段拼出标准凭据对象（uid 由 hy_user 指纹派生）。 */
function yuanbaoCredentialFromParts(parts: {
  hyUser: string
  hyToken: string
  agentId: string
  nickname?: string
}): ProviderCredential {
  const uid = `${YUANBAO_PROVIDER_ID}-${apiKeyFingerprint(parts.hyUser).slice(0, 16)}`
  return {
    provider: YUANBAO_PROVIDER_ID,
    uid,
    accessToken: parts.hyToken,
    refreshToken: '',
    // ⚠️ hy_token 有寿命，但上游不给过期时刻、也没有续期接口（`expiresAt = 0` =
    // 未知）；过期时调用会报 20002，见 `chat()` / `createConversation()`。
    expiresAt: 0,
    nickname: parts.nickname ?? '元宝',
    extras: {
      [EXTRA_YUANBAO_HY_USER]: parts.hyUser,
      [EXTRA_YUANBAO_AGENT_ID]: parts.agentId,
    },
  }
}

/**
 * 解析元宝凭据。
 *
 * 接受：① JSON 对象 `{hy_user, hy_token, agentId}`（字段别名见下）；
 * ② JSON 文本；③ 整条 Cookie 头 + JSON 里的 `agentId`；
 * ④ deno-api 的 Authorization 头字符串
 * `Bearer <hy_token> agentId:<agentId> hy_user:<hy_user>`。
 * 缺任何一个关键字段都抛错 —— 不用空字符串兜底（那会产出永远 401 的假账号）。
 */
export function parseYuanbaoCredential(input: unknown): ProviderCredential {
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (trimmed === '') {
      throw new ProviderError({ provider: YUANBAO_PROVIDER_ID, message: '元宝凭据不能为空' })
    }
    if (trimmed.startsWith('{')) {
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        throw new ProviderError({ provider: YUANBAO_PROVIDER_ID, message: '元宝凭据看起来是 JSON 但解析失败' })
      }
      return parseYuanbaoCredential(parsed)
    }
    // deno-api 的 Authorization 头形态。
    const authMatch = /^Bearer\s+(\S+)\s+agentId:(\S+)\s+hy_user:(\S+)\s*$/.exec(trimmed)
    if (authMatch !== null) {
      return yuanbaoCredentialFromParts({
        hyToken: authMatch[1] as string,
        agentId: authMatch[2] as string,
        hyUser: authMatch[3] as string,
      })
    }
    // 整条 Cookie 头形态：agentId 不在 Cookie 里，给不出就明说。
    const cookies = parseCookieHeader(trimmed)
    if ((cookies['hy_user'] ?? '') !== '' && (cookies['hy_token'] ?? '') !== '') {
      throw new ProviderError({
        provider: YUANBAO_PROVIDER_ID,
        message: 'Cookie 里有 hy_user 与 hy_token，但缺 agentId：请用完整 JSON 导入，{"provider": "yuanbao", "hy_user": "…", "hy_token": "…", "agentId": "…"}（agentId 在元宝官网 URL https://yuanbao.tencent.com/chat/<agentId> 里）。',
      })
    }
    throw new ProviderError({
      provider: YUANBAO_PROVIDER_ID,
      message: '元宝凭据无法识别：请用完整 JSON 导入，{"provider": "yuanbao", "hy_user": "…", "hy_token": "…", "agentId": "…"}（hy_user 与 hy_token 在浏览器 Cookie 里，agentId 在元宝官网 URL 里）。',
    })
  }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ProviderError({
      provider: YUANBAO_PROVIDER_ID,
      message: '元宝的凭据必须是一个 JSON 对象，至少含 `hy_user`、`hy_token`、`agentId`。示例：{"provider": "yuanbao", "hy_user": "…", "hy_token": "…", "agentId": "…"}。',
    })
  }
  const record = input as Record<string, unknown>
  // `cookie` 字段：整条 Cookie 头（DevTools 里复制的那种）。
  const cookieRaw = readString(record, ['cookie', 'Cookie', 'cookies'])
  let hyUser = readString(record, ['hy_user', 'hyUser', 'hy-user', 'userId', 'user_id'])
  let hyToken = readString(record, ['hy_token', 'hyToken', 'hy-token', 'token', 'accessToken'])
  if (cookieRaw !== undefined) {
    const cookies = parseCookieHeader(cookieRaw)
    hyUser = hyUser ?? cookies['hy_user']
    hyToken = hyToken ?? cookies['hy_token']
  }
  const agentId = readString(record, ['agentId', 'agent_id', 'agentID', 'agent'])
  const nickname = readString(record, ['nickname', 'name', 'label'])
  if (hyUser === undefined || hyUser === '') {
    throw new ProviderError({ provider: YUANBAO_PROVIDER_ID, message: '元宝凭据缺少 `hy_user`：登录 yuanbao.tencent.com 后在浏览器 Cookie 里找 hy_user。' })
  }
  if (hyToken === undefined || hyToken === '') {
    throw new ProviderError({ provider: YUANBAO_PROVIDER_ID, message: '元宝凭据缺少 `hy_token`：登录 yuanbao.tencent.com 后在浏览器 Cookie 里找 hy_token。' })
  }
  if (agentId === undefined || agentId === '') {
    throw new ProviderError({ provider: YUANBAO_PROVIDER_ID, message: '元宝凭据缺少 `agentId`：在元宝官网 URL https://yuanbao.tencent.com/chat/<agentId> 里取 chat/ 后面的部分。' })
  }
  return yuanbaoCredentialFromParts({ hyUser, hyToken, agentId, nickname })
}

/** 从凭据里取会话字段（chat / listModels 共用）。 */
function sessionFromCredential(credential: ProviderCredential): {
  hyUser: string
  hyToken: string
  agentId: string
} {
  return {
    hyUser: credential.extras[EXTRA_YUANBAO_HY_USER] ?? '',
    hyToken: credential.accessToken,
    agentId: credential.extras[EXTRA_YUANBAO_AGENT_ID] ?? '',
  }
}

/**
 * 元宝请求头（照 deno-api 的 `generateHeaders`，纯 Cookie 模式）。
 *
 * ⚠️ 纯 Cookie 模式下仍发 `X-Timestamp` / `X-Bus-Params-Md5`（`h38` 为空时
 * 的 md5）与空 `X-Uskey`—— 这是 deno-api 无 browserless 时的实际行为，
 * 不是我们自创的；真正的 QIMEI 签名（非空 `X-Uskey` / `X-HY92`）需要
 * 浏览器里的 `getUSKeySync`，本文件不做。
 */
export function yuanbaoHeaders(session: { hyUser: string; hyToken: string; agentId: string }): Record<string, string> {
  const timestamp = String(Date.now())
  const busParams = `h38=&timestamp=${timestamp}&platform=web`
  return {
    Cookie: `hy_source=web; hy_user=${session.hyUser}; hy_token=${session.hyToken}`,
    chat_version: 'v1',
    'x-agentid': session.agentId,
    'x-id': session.hyUser,
    't-userid': session.hyUser,
    'x-requested-with': 'XMLHttpRequest',
    'x-source': 'web',
    'x-platform': 'win',
    'x-language': 'zh-CN',
    'x-webversion': YUANBAO_WEB_VERSION,
    'x-commit-tag': YUANBAO_COMMIT_TAG,
    'x-instance-id': '5',
    'x-ybuitest': '0',
    'x-webdriver': '0',
    'x-web-third-source': 'main',
    'x-os-version': 'Windows(10)-Blink',
    'content-type': 'application/json',
    Accept: 'application/json, text/plain, */*',
    'Accept-Encoding': 'gzip',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'Cache-Control': 'no-cache',
    Origin: 'https://yuanbao.tencent.com',
    Pragma: 'no-cache',
    'Sec-Ch-Ua': '"Chromium";v="148", "Microsoft Edge";v="148", "Not/A)Brand";v="99"',
    'Sec-Ch-Ua-Mobile': '?0',
    'Sec-Ch-Ua-Platform': '"Windows"',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
    Referer: 'https://yuanbao.tencent.com',
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36 Edg/148.0.0.0',
    'X-Timestamp': timestamp,
    'X-Bus-Params-Md5': md5Hex(new TextEncoder().encode(busParams)),
    'X-Uskey': '',
  }
}

/** 凭据过期错误的统一文案（`code: 20002`，无续期接口）。 */
function loginExpiredError(): ProviderError {
  return new ProviderError({
    provider: YUANBAO_PROVIDER_ID,
    httpStatus: 401,
    message: '元宝登录已过期（code 20002）：hy_token 已失效，请重新登录 yuanbao.tencent.com 取 Cookie 后重新导入（元宝没有续期接口）。',
  })
}

/** 签名被强制校验的错误（纯 Cookie 方式在此账号上行不通的判据）。 */
function signatureEnforcedError(): ProviderError {
  return new ProviderError({
    provider: YUANBAO_PROVIDER_ID,
    message: '元宝上游返回“服务繁忙”：该账号被强制 QIMEI 签名校验，纯 Cookie 方式行不通。下一步：移植签名算法（`getUSKeySync`），或放弃账号路线、改用官方混元 API（网关已有 hunyuan 供应商）。',
  })
}

/** 从一段响应文本里识别「登录过期」或「服务繁忙」，有则返回对应错误。 */
function errorFromBodyText(text: string, httpStatus: number): ProviderError | undefined {
  let parsed: unknown = undefined
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>
    const code = record['code']
    if (code === YUANBAO_LOGIN_EXPIRED_CODE || code === String(YUANBAO_LOGIN_EXPIRED_CODE)) return loginExpiredError()
    const data = record['data']
    if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
      const innerCode = (data as Record<string, unknown>)['code']
      if (innerCode === YUANBAO_LOGIN_EXPIRED_CODE || innerCode === String(YUANBAO_LOGIN_EXPIRED_CODE)) return loginExpiredError()
    }
    const msg = typeof record['msg'] === 'string'
      ? record['msg']
      : typeof record['message'] === 'string'
        ? record['message']
        : ''
    if (msg.includes(YUANBAO_SIGNATURE_ENFORCED_TEXT)) return signatureEnforcedError()
  }
  if (text.includes(YUANBAO_SIGNATURE_ENFORCED_TEXT)) return signatureEnforcedError()
  if (httpStatus === 401) return loginExpiredError()
  return undefined
}

/** 建会话（`POST /api/user/agent/conversation/create`），返回会话 id。 */
async function createConversation(
  session: { hyUser: string; hyToken: string; agentId: string },
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<string> {
  let response: Response
  try {
    response = await fetcher(`${YUANBAO_BASE_URL}/api/user/agent/conversation/create`, {
      method: 'POST',
      headers: yuanbaoHeaders(session),
      body: JSON.stringify({ agentId: session.agentId }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(YUANBAO_LIST_TIMEOUT_MS)]),
    })
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw error
    throw new ProviderError({
      provider: YUANBAO_PROVIDER_ID,
      message: `元宝建会话请求失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  const text = await response.text().catch(() => '')
  if (!response.ok) {
    const known = errorFromBodyText(text, response.status)
    if (known !== undefined) throw known
    throw new ProviderError({
      provider: YUANBAO_PROVIDER_ID,
      httpStatus: response.status,
      message: `元宝建会话失败（HTTP ${response.status}）：${text.slice(0, 200)}`,
      retryable: response.status === 429 || response.status >= 500,
    })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    throw new ProviderError({ provider: YUANBAO_PROVIDER_ID, message: `元宝建会话返回的不是合法 JSON：${text.slice(0, 200)}` })
  }
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>
    const id = typeof record['id'] === 'string' ? record['id'] : undefined
    const data = record['data']
    const dataId = data !== null && typeof data === 'object' && !Array.isArray(data) && typeof (data as Record<string, unknown>)['id'] === 'string'
      ? (data as Record<string, unknown>)['id'] as string
      : undefined
    if (id !== undefined && id !== '') return id
    if (dataId !== undefined && dataId !== '') return dataId
    const code = record['code']
    if (code === YUANBAO_LOGIN_EXPIRED_CODE || code === String(YUANBAO_LOGIN_EXPIRED_CODE)) throw loginExpiredError()
    const msg = typeof record['message'] === 'string' ? record['message'] : typeof record['msg'] === 'string' ? record['msg'] : ''
    throw new ProviderError({
      provider: YUANBAO_PROVIDER_ID,
      message: `元宝建会话失败（code=${String(code ?? 'unknown')}）：${msg || '未返回会话 id'}。${msg.includes(YUANBAO_SIGNATURE_ENFORCED_TEXT) ? '这是签名被强制的标志。' : ''}`,
    })
  }
  throw new ProviderError({ provider: YUANBAO_PROVIDER_ID, message: `元宝建会话返回了非预期的响应：${text.slice(0, 200)}` })
}

/** 把 OpenAI 形态的 messages 压成元宝要的单条 prompt（照 deno-api：直接拼接，不加角色标签）。 */
export function flattenYuanbaoMessages(messages: unknown): string {
  if (!Array.isArray(messages)) return ''
  const parts: string[] = []
  for (const item of messages) {
    if (item === null || typeof item !== 'object') continue
    const content = (item as Record<string, unknown>)['content']
    if (typeof content === 'string') {
      parts.push(content)
    } else if (Array.isArray(content)) {
      for (const piece of content) {
        if (piece !== null && typeof piece === 'object' && typeof (piece as Record<string, unknown>)['text'] === 'string') {
          parts.push((piece as Record<string, unknown>)['text'] as string)
        }
      }
    }
  }
  return parts.join('')
}

/** 拼对话请求体（照 deno-api 的 `buildCompletionBody`）。 */
export function buildYuanbaoChatBody(params: {
  prompt: string
  internalModel: string
  agentId: string
  conversationId: string
}): Record<string, unknown> {
  const { prompt, internalModel, agentId, conversationId } = params
  const isSearch = internalModel.endsWith('_search')
  const isDeepSearch = internalModel.endsWith('_deepsearch')
  const internetSearch = isSearch || isDeepSearch ? 'openInternetSearch' : 'autoInternetSearch'
  const isHunyuanAgentMode = internalModel === 'hunyuan_t1'
  const chatModelExtInfo = {
    modelId: isHunyuanAgentMode ? 'hunyuan_gpt_175B_0404' : internalModel,
    ...(isHunyuanAgentMode
      ? { agentModeModelSetting: { modelId: internalModel } }
      : { subModelId: '' }),
    supportFunctions: {
      internetSearch: isSearch || isDeepSearch ? 'openInternetSearch' : '',
    },
    internetSearch,
  }
  return {
    model: 'gpt_175B_0404',
    prompt,
    plugin: '',
    displayPrompt: prompt,
    displayPromptType: 1,
    options: {
      imageIntention: {
        needIntentionModel: true,
        backendUpdateFlag: 2,
        intentionStatus: true,
      },
    },
    multimedia: [],
    agentId,
    projectId: '',
    isTemporary: false,
    docOpenid: '',
    applicationIdList: [],
    chatModelExtInfo: JSON.stringify(chatModelExtInfo),
    supportHint: 1,
    version: 'v2',
    chatModelId: internalModel,
    supportFunctions: ['openAutoSearchSwitch', internetSearch],
    extReportParams: null,
    isAtomInput: false,
    conversationId,
    offsetOfHour: 8,
    offsetOfMinute: 0,
    ...(isDeepSearch
      ? {
          isAiDeepSearch: true,
          searchDeepMode: true,
          searchDeepModeParentCid: conversationId,
          searchDeepModeParentIndex: 2,
          searchDeepModeParentRepeatIndex: 0,
          speechMode: 5,
        }
      : {}),
  }
}

/** 元宝私有富文本标记清洗（照 deno-api `chunk-transformer.ts` 的 `cleanMarkers` + `formatLink`）。 */
export function cleanYuanbaoMarkers(text: string): string {
  return text
    .replace(/\[(\d+(?:,\d+)*)\]\(@ref\)/g, (_match, numbers: string) =>
      numbers.split(',').map((number) => `[${number}]`).join(''),
    )
    .replace(/\[[^\[\]]*\]\(@mark_[^)]*\)/g, '')
    .replace(/\[citation:\d+\]/g, '')
}

/** OpenAI 兼容的 SSE chunk（标准形状）。 */
function buildOpenAIChunk(
  id: string,
  model: string,
  delta: Record<string, unknown>,
  finishReason?: string,
): string {
  return `data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
  })}\n\n`
}

const OPENAI_DONE = 'data: [DONE]\n\n'

/** OpenAI 形态的上游错误 chunk（标准形状）。 */
function buildOpenAIErrorChunk(message: string): string {
  return `data: ${JSON.stringify({ error: { message, type: 'upstream_error' } })}\n\n`
}

/**
 * 元宝 SSE → OpenAI SSE 的转换流（照 deno-api `chunk-transformer.ts` 的映射）。
 *
 * - `text` → 正文（洗掉 `[](@mark_*)` / `[n,m](@ref)` / `[citation:N]`）；
 * - `think` / `deepSearch` → `reasoning_content`；
 * - `outline` / `dividerLine` / `relevantEntities` → 渲染成 Markdown 正文；
 * - `meta` / `step` / `components` / `mindmap` / `timeline` → 忽略；
 * - `searchGuid` → 引用链接，OpenAI chunk 装不下，忽略；
 * - `error` → 上游错误 chunk + `[DONE]`（`服务繁忙` 时文案明确标为签名被强制）。
 */
export function createYuanbaoToOpenAiTransform(model: string): TransformStream<Uint8Array, Uint8Array> {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const id = `chatcmpl-${crypto.randomUUID().replaceAll('-', '')}`
  let buffer = ''
  let currentEvent = 'message'
  let currentDataLines: string[] = []
  let finished = false

  const emitText = (controller: TransformStreamDefaultController<Uint8Array>, text: string, reasoning = false): void => {
    if (text === '') return
    const delta: Record<string, unknown> = reasoning
      ? { reasoning_content: text }
      : { role: 'assistant', content: text }
    controller.enqueue(encoder.encode(buildOpenAIChunk(id, model, delta)))
  }

  const emitError = (controller: TransformStreamDefaultController<Uint8Array>, message: string): void => {
    finished = true
    controller.enqueue(encoder.encode(buildOpenAIErrorChunk(message)))
    controller.enqueue(encoder.encode(OPENAI_DONE))
  }

  const emitEvent = (controller: TransformStreamDefaultController<Uint8Array>): void => {
    void currentEvent
    const dataText = currentDataLines.join('\n')
    currentEvent = 'message'
    currentDataLines = []
    if (dataText.trim() === '' || dataText.trim() === '[DONE]') return
    // ⚠️ deno-api 的 `skipNonJsonEvent`：data 以 `[` 或小写字母开头的是非 JSON 事件，直接跳过。
    if (/^[[a-z]/.test(dataText.trim())) return
    let data: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(dataText)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
      data = parsed as Record<string, unknown>
    } catch {
      return
    }
    // 流内错误（上游用 `{"type":"error","msg":"…"}` 报错）。
    if (data['type'] === 'error') {
      const msg = typeof data['msg'] === 'string' ? data['msg'] : typeof data['message'] === 'string' ? data['message'] : '未知错误'
      if (msg.includes(YUANBAO_SIGNATURE_ENFORCED_TEXT)) {
        emitError(controller, 'yuanbao: 上游返回“服务繁忙”——该账号被强制 QIMEI 签名校验，纯 Cookie 方式行不通。下一步：移植签名算法（`getUSKeySync`），或放弃账号路线、改用官方混元 API（网关已有 hunyuan 供应商）。')
      } else {
        emitError(controller, `yuanbao: 上游错误：${msg}`)
      }
      return
    }
    // 流内鉴权过期（`code: 20002` 也可能以事件形态出现）。
    const code = data['code']
    if (code === YUANBAO_LOGIN_EXPIRED_CODE || code === String(YUANBAO_LOGIN_EXPIRED_CODE)) {
      emitError(controller, '元宝登录已过期（code 20002）：hy_token 已失效，请重新登录 yuanbao.tencent.com 取 Cookie 后重新导入（元宝没有续期接口）。')
      return
    }
    const type = typeof data['type'] === 'string' ? data['type'] : ''
    switch (type) {
      case 'text': {
        const msg = typeof data['msg'] === 'string' ? data['msg'] : ''
        if (msg !== '') emitText(controller, cleanYuanbaoMarkers(msg))
        return
      }
      case 'think': {
        const content = typeof data['content'] === 'string' ? data['content'] : ''
        if (content !== '') emitText(controller, content, true)
        return
      }
      case 'deepSearch': {
        const contents = data['contents']
        const first = Array.isArray(contents) ? contents[0] : undefined
        const msg = first !== null && typeof first === 'object' && !Array.isArray(first) && typeof (first as Record<string, unknown>)['msg'] === 'string'
          ? (first as Record<string, unknown>)['msg'] as string
          : ''
        if (msg !== '') emitText(controller, msg, true)
        return
      }
      case 'outline': {
        const list = data['outlineList']
        if (Array.isArray(list) && list.length > 0) {
          emitText(controller, `# 研究大纲\n${list.map((item) => `- ${String(item)}`).join('\n')}`)
        }
        return
      }
      case 'dividerLine': {
        const text = typeof data['dividerText'] === 'string' ? data['dividerText'] : ''
        if (text !== '') emitText(controller, `\n# ${text}\n`)
        return
      }
      case 'relevantEntities': {
        const list = data['entityList']
        if (Array.isArray(list) && list.length > 0) {
          const rows = list.map((item) => {
            const record = item !== null && typeof item === 'object' && !Array.isArray(item)
              ? (item as Record<string, unknown>)
              : {}
            const name = typeof record['name'] === 'string' ? cleanYuanbaoMarkers(record['name']) : ''
            const desc = typeof record['desc'] === 'string' ? cleanYuanbaoMarkers(record['desc']) : ''
            return `| ${name} | ${desc} |`
          })
          emitText(controller, `\n# 相关组织及人物\n| name | desc |\n| --- | --- |\n${rows.join('\n')}`)
        }
        return
      }
      default:
        // `meta` / `step` / `components` / `mindmap` / `timeline` / `searchGuid`：忽略。
        return
    }
  }

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (finished) return
      buffer += decoder.decode(chunk, { stream: true })
      let newlineIndex = buffer.indexOf('\n')
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).replace(/\r$/, '')
        buffer = buffer.slice(newlineIndex + 1)
        if (line === '') {
          emitEvent(controller)
          if (finished) return
        } else if (line.startsWith('event:')) {
          currentEvent = line.slice('event:'.length).trim()
        } else if (line.startsWith('data:')) {
          currentDataLines.push(line.slice('data:'.length).trim())
        }
        // `:` 开头的注释行（如 `: ping`）直接丢弃。
        newlineIndex = buffer.indexOf('\n')
      }
    },
    flush(controller) {
      buffer += decoder.decode()
      if (buffer.trim() !== '') {
        for (const line of buffer.split('\n')) {
          const trimmed = line.replace(/\r$/, '')
          if (trimmed.startsWith('data:')) currentDataLines.push(trimmed.slice('data:'.length).trim())
        }
        emitEvent(controller)
      }
      if (!finished) {
        controller.enqueue(encoder.encode(buildOpenAIChunk(id, model, {}, 'stop')))
        controller.enqueue(encoder.encode(OPENAI_DONE))
      }
    },
  })
}

async function listModels(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderModel[]> {
  const session = sessionFromCredential(credential)
  const fallback = (): ProviderModel[] =>
    YUANBAO_MODELS.map((m) => ({
      id: m.id,
      name: m.name,
      contextWindow: 0,
      maxOutput: 0,
      supportsImage: false,
      isFree: true,
    }))
  let response: Response
  try {
    response = await fetch(`${YUANBAO_BASE_URL}/api/agent/model/list`, {
      method: 'POST',
      headers: yuanbaoHeaders(session),
      body: JSON.stringify({ agentId: session.agentId }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(YUANBAO_LIST_TIMEOUT_MS)]),
    })
  } catch {
    // 连不上 → 回落静态表（目录拉不到不等于不能对话）。
    return fallback()
  }
  if (!response.ok) {
    if (response.status === 401) throw loginExpiredError()
    return fallback()
  }
  let parsed: unknown
  try {
    parsed = (await response.json()) as unknown
  } catch {
    return fallback()
  }
  // ⚠️ 响应形状未经验证：防御性解析 —— `data` 数组里找 `id` / `modelId` / `name`。
  const candidates: unknown[] = []
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>
    const data = record['data']
    if (Array.isArray(data)) candidates.push(...data)
    else if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
      const models = (data as Record<string, unknown>)['models']
      if (Array.isArray(models)) candidates.push(...models)
    }
  } else if (Array.isArray(parsed)) {
    candidates.push(...parsed)
  }
  const ids: string[] = []
  for (const item of candidates) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    const id = typeof record['id'] === 'string'
      ? record['id']
      : typeof record['modelId'] === 'string'
        ? record['modelId']
        : typeof record['model_id'] === 'string'
          ? record['model_id']
          : typeof record['name'] === 'string'
            ? record['name']
            : undefined
    if (id !== undefined && id !== '' && !ids.includes(id)) ids.push(id)
  }
  if (ids.length === 0) return fallback()
  return ids.map((id) => {
    const external = yuanbaoExternalModelOf(id)
    const known = YUANBAO_MODELS.find((m) => m.id === external)
    return {
      id: external,
      name: known?.name ?? external,
      contextWindow: 0,
      maxOutput: 0,
      supportsImage: false,
      isFree: true,
    }
  })
}

async function chat(credential: ProviderCredential, request: ChatRequest): Promise<Response> {
  const session = sessionFromCredential(credential)
  if (session.hyUser === '' || session.hyToken === '' || session.agentId === '') {
    throw new ProviderError({
      provider: YUANBAO_PROVIDER_ID,
      message: '元宝凭据不完整（缺 hy_user / hy_token / agentId）：请重新导入完整凭据。',
    })
  }
  const internalModel = yuanbaoInternalModelOf(request.model)
  const prompt = flattenYuanbaoMessages(request.body['messages'])
  const conversationId = await createConversation(session, request.signal)
  const body = buildYuanbaoChatBody({
    prompt,
    internalModel,
    agentId: session.agentId,
    conversationId,
  })
  const headers: Record<string, string> = {
    ...yuanbaoHeaders(session),
    Accept: 'text/event-stream',
    'X-Input-Type': 'text',
    'X-Event-Input-Type': '11',
    'X-Traceparent': crypto.randomUUID().replaceAll('-', ''),
  }
  let response: Response
  try {
    response = await fetch(`${YUANBAO_BASE_URL}/api/chat/${conversationId}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(YUANBAO_CHAT_TIMEOUT_MS)]),
    })
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw error
    throw new ProviderError({
      provider: YUANBAO_PROVIDER_ID,
      message: `元宝对话请求失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    const known = errorFromBodyText(text, response.status)
    if (known !== undefined) throw known
    throw new ProviderError({
      provider: YUANBAO_PROVIDER_ID,
      httpStatus: response.status,
      message: `元宝对话请求失败（HTTP ${response.status}）：${text.slice(0, 200)}`,
      retryable: response.status === 429 || response.status >= 500,
    })
  }
  const contentType = response.headers.get('content-type') ?? ''
  // ⚠️ 必须在**读 body 之前**分流：`res.text()` 会消费掉 body。
  // 非 SSE 一律在这里抛错（多半是 JSON 形态的鉴权/签名错误），不回落到 SSE 路径。
  if (!contentType.includes('text/event-stream') && contentType !== '') {
    const text = await response.text().catch(() => '')
    const known = errorFromBodyText(text, response.status)
    if (known !== undefined) throw known
    throw new ProviderError({
      provider: YUANBAO_PROVIDER_ID,
      message: `元宝返回了非预期的响应（content-type=${contentType}）：${text.slice(0, 200)}`,
    })
  }
  if (response.body === null) {
    throw new ProviderError({ provider: YUANBAO_PROVIDER_ID, message: '元宝返回了空 body' })
  }
  return new Response(response.body.pipeThrough(createYuanbaoToOpenAiTransform(request.model)), {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' },
  })
}

/**
 * 元宝供应商。
 *
 * ## 能力声明（必须如实）
 *
 * - `login: false` —— 元宝网页没有网关可发起的短信/扫码登录 API；
 *   凭据只能从浏览器 Cookie 里抠出来粘贴导入（见文件头）。
 * - `balance: false` —— 元宝网页端没有公开额度接口。
 * - `checkin: false` —— 元宝没有每日签到积分体系。
 * - 无 `refresh` —— 上游没有续期端点，`hy_token` 过期只能重新登录取 Cookie。
 */
export const yuanbaoProvider: Provider = {
  id: YUANBAO_PROVIDER_ID,
  name: '元宝',
  capabilities: {
    login: false,
    loginBlockedReason: '元宝没有网关可发起的短信/扫码登录：请先在浏览器里登录 yuanbao.tencent.com，再把 Cookie 里的 hy_user、hy_token 和 URL 里的 agentId 粘贴导入。',
    listModels: true,
    chat: true,
    balance: false,
    checkin: false,
    checkinBlockedReason: '元宝没有每日签到积分体系（上游无签到接口）——这是上游产品形态，不是本服务的缺失。',
  },
  /**
   * 判别式：只认 `provider` 字段等于本家 id —— hy_user / hy_token 是
   * 通用 Cookie 字段名，靠它们无法区分供应商，绝不能按字段抢凭据。
   */
  matchesShape(input: Record<string, unknown>) {
    return input['provider'] === YUANBAO_PROVIDER_ID
  },
  parseCredential: parseYuanbaoCredential,
  listModels,
  chat,
  shouldRotate(status, _bodyText) {
    // 401：这份 hy_token 过了期，换另一个账号可能还有效；429 / 5xx 同理。
    if (status === 401 || status === 403 || status === 429) return true
    return status >= 500
  },
}
