/**
 * 文字转语音：`POST /v1/audio/speech`（OpenAI 兼容形态）。
 *
 * ## 形态
 *
 * ```
 * POST /v1/audio/speech
 *   body: { "model": "openai/tts-1" | "tts-1", "input": "…", "voice": "alloy", "response_format": "mp3" }
 *   → 音频字节原样回传（Content-Type 按上游）
 * ```
 *
 * ## 目前只支持 OpenAI TTS
 *
 * 只接 OpenAI 直连：走 `openai` 供应商的账号调
 * `POST {base}/audio/speech`（官方地址 `https://api.openai.com/v1/audio/speech`，
 * 账号可配自定义 Base URL）。其它供应商的 model 直接 400 并说明原因——
 * 各家 TTS 的协议/声音名/格式都不一样，假装通用只会静默发错请求。
 * STT 已有（`POST /v1/stt`，百炼），不在这里动。
 *
 * ## 用量
 *
 * 经 `pool.recordUsage` 记一笔：model 用 `openai/<模型名>`，
 * input 记 **input 字符数**（TTS 没有 token 数，按字符计是最诚实的量），
 * output 记 0。
 */

import { type Env } from '../env.js'
import type { FcContext } from '../fc/context.js'
import { jsonError } from './http.js'
import type { GatewayResult } from './server.js'
import { providerIds } from '../providers/index.js'
import { splitModelName, type ProviderCredential } from '../providers/types.js'
import { ProviderError } from '../providers/types.js'
import { apiKeyBaseUrlOf } from '../providers/api-key-chat.js'
import { OPENAI_CONFIG } from '../providers/openai.js'

/** TTS 输入上限（字符）：OpenAI 官方上限 4096 字符，超过直接 400。 */
export const TTS_MAX_INPUT_CHARS = 4096
/** 缺省声音（OpenAI 官方缺省）。 */
export const TTS_DEFAULT_VOICE = 'alloy'
/** 缺省格式（OpenAI 官方缺省）。 */
export const TTS_DEFAULT_FORMAT = 'mp3'

/** OpenAI TTS 支持的输出格式。 */
export const TTS_RESPONSE_FORMATS: readonly string[] = ['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm']

/** 解析 TTS 请求体（OpenAI 兼容形态）。 */
export function parseTtsBody(rawBody: unknown): {
  provider: string
  model: string
  input: string
  voice: string
  responseFormat: string
} {
  if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new ProviderError({ provider: 'openai', message: '请求体必须是 JSON 对象', httpStatus: 400 })
  }
  const body = rawBody as Record<string, unknown>
  const rawModel = typeof body['model'] === 'string' ? body['model'] : ''
  // ⚠️ 裸 `tts-1` 回落到 openai（本端点目前只接 OpenAI 直连）。
  const routed = splitModelName(rawModel, providerIds(), 'openai')
  const model = routed.model === '' ? 'tts-1' : routed.model
  const input = typeof body['input'] === 'string' ? body['input'] : ''
  if (input.trim() === '') {
    throw new ProviderError({ provider: 'openai', message: 'TTS 缺少 input（要朗读的文字）', httpStatus: 400 })
  }
  if (input.length > TTS_MAX_INPUT_CHARS) {
    throw new ProviderError({
      provider: 'openai',
      message: `TTS 输入太长（${input.length} 字符，上限 ${TTS_MAX_INPUT_CHARS} 字符，请分段调用）`,
      httpStatus: 400,
    })
  }
  const voice = typeof body['voice'] === 'string' && body['voice'].trim() !== ''
    ? (body['voice'] as string).trim()
    : TTS_DEFAULT_VOICE
  const responseFormat = typeof body['response_format'] === 'string' && body['response_format'].trim() !== ''
    ? (body['response_format'] as string).trim()
    : TTS_DEFAULT_FORMAT
  if (!TTS_RESPONSE_FORMATS.includes(responseFormat)) {
    throw new ProviderError({
      provider: 'openai',
      message: `TTS 不支持 response_format「${responseFormat}」（支持：${TTS_RESPONSE_FORMATS.join('、')}）`,
      httpStatus: 400,
    })
  }
  return { provider: routed.provider, model, input, voice, responseFormat }
}

/** 拼 TTS 地址（账号 Base URL 优先，缺省官方地址）。 */
export function ttsUrl(credential: ProviderCredential): string {
  const base = apiKeyBaseUrlOf(credential, OPENAI_CONFIG.baseUrl)
  return `${base.replace(/\/+$/, '')}/audio/speech`
}

/**
 * `POST /v1/audio/speech`：只接 OpenAI 直连，其它供应商直接 400。
 *
 * 音频字节原样回传（`Content-Type` 按上游；上游没给时按 `audio/mpeg`）。
 * 上游失败时按状态映射中文原因，不回传上游原始报文。
 */
export async function handleTts(
  request: Request,
  env: Env,
  _realm = 'cn',
  _ctx?: FcContext,
  /** 分组硬隔离：子密钥的 group，非空时只选同组账号（见 `pool.pick`）。 */
  group = '',
  /** 直连账号白名单：非空时只选表里的账号，优先级高于分组（见 `pool.pick`）。 */
  accounts: string[] = [],
  fetcher: typeof fetch = fetch,
): Promise<GatewayResult> {
  let rawBody: unknown
  try {
    rawBody = await request.json()
  } catch {
    return { response: jsonError(400, '请求体必须是合法 JSON', 'invalid_request_error') }
  }
  let parsed: ReturnType<typeof parseTtsBody>
  try {
    parsed = parseTtsBody(rawBody)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { response: jsonError(400, message, 'invalid_request_error') }
  }
  if (parsed.provider !== 'openai') {
    return {
      response: jsonError(
        400,
        `TTS 目前只支持 OpenAI（model 请用 openai/tts-1 或 tts-1），供应商「${parsed.provider}」的 TTS 暂未接入`,
        'tts_provider_unsupported',
      ),
    }
  }
  // realm 自动回退（与对话路径同理）：openai 账号一般在 cn 分片，
  // 该分片没有时试另一个分片。
  let activeRealm = _realm
  {
    const hasHere = (await env.pool.listAccounts(_realm, Date.now()).catch(() => []))
      .some((a) => (a.provider ?? 'buddy') === 'openai')
    if (!hasHere) {
      const other = _realm === 'cn' ? 'global' : 'cn'
      const hasOther = (await env.pool.listAccounts(other, Date.now()).catch(() => []))
        .some((a) => (a.provider ?? 'buddy') === 'openai')
      if (hasOther) activeRealm = other
    }
  }
  const pool = env.pool
  const picked = await pool.pick({ realm: activeRealm, provider: 'openai', model: parsed.model, exclude: [], now: Date.now(), ...(group !== '' ? { group } : {}), ...(accounts.length > 0 ? { accounts } : {}) })
  if (picked === undefined) {
    const anyOpenAi = (await pool.listAccounts(activeRealm, Date.now()).catch(() => []))
      .some((a) => (a.provider ?? 'buddy') === 'openai')
    if (!anyOpenAi) {
      return { response: jsonError(503, '还没有导入 OpenAI 账号：请在面板「供应商」里导入 openai 的 KEY，导入后才能用 TTS', 'no_openai_account') }
    }
    return { response: jsonError(503, 'OpenAI 账号暂不可用（可能在冷却中），请稍后再试', 'openai_account_unavailable') }
  }
  const credential = (await pool.getCredential(picked.uid)) as ProviderCredential | undefined
  if (credential === undefined) {
    return { response: jsonError(502, 'OpenAI 账号凭据已丢失，请重新导入', 'credential_missing') }
  }
  const startedAt = Date.now()
  const fullModel = `openai/${parsed.model}`
  // 用量记账（input 记 input 字符数，output 记 0：TTS 没有 token 数）。
  const record = async (ok: boolean, errorKind?: string): Promise<void> => {
    try {
      await pool.recordUsage({
        at: Date.now(),
        uid: picked.uid,
        model: fullModel,
        input: parsed.input.length,
        output: 0,
        ok,
        ms: Date.now() - startedAt,
        ...(errorKind === undefined ? {} : { errorKind }),
      })
    } catch (error) {
      console.error('[tts] 用量记账失败：', error instanceof Error ? error.message : String(error))
    }
  }
  let upstream: Response
  try {
    upstream = await fetcher(ttsUrl(credential), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: '*/*',
        Authorization: `Bearer ${credential.accessToken}`,
      },
      body: JSON.stringify({
        model: parsed.model,
        input: parsed.input,
        voice: parsed.voice,
        response_format: parsed.responseFormat,
      }),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(120_000)]),
    })
  } catch (error) {
    await record(false, 'upstream_error')
    return { response: jsonError(502, `TTS 上游请求失败（网络）：${error instanceof Error ? error.message : String(error)}`, 'upstream_error') }
  }
  if (!upstream.ok) {
    await record(false, upstream.status === 401 || upstream.status === 403 ? 'auth_error' : 'upstream_error')
    if (upstream.status === 401 || upstream.status === 403) {
      return { response: jsonError(502, `TTS 鉴权失败（上游 ${upstream.status}）：OpenAI KEY 不对或已被停用，请检查后重新导入`, 'upstream_error') }
    }
    if (upstream.status === 429) {
      return { response: jsonError(502, 'TTS 上游繁忙（429），请稍后再试', 'upstream_error') }
    }
    return { response: jsonError(502, `TTS 上游失败（HTTP ${upstream.status}），请稍后再试`, 'upstream_error') }
  }
  const bytes = new Uint8Array(await upstream.arrayBuffer())
  await record(true)
  const contentType = upstream.headers.get('content-type') ?? 'audio/mpeg'
  return {
    response: new Response(bytes, {
      status: 200,
      headers: { 'content-type': contentType, 'cache-control': 'no-store' },
    }),
  }
}
