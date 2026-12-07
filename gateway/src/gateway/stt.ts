/**
 * 语音转文字：`POST /v1/stt`（百炼 qwen3-asr-flash，OpenAI 兼容接口）。
 *
 * 调用链：面板 MediaRecorder 录音 → 前端转 16kHz 单声道 16-bit PCM WAV
 * （≤60 秒，约 ≤2MB）→ 本端点 → 百炼 → `{"text": "..."}`。
 *
 * ## 为什么走 OpenAI 兼容接口而不是 DashScope 原生协议
 *
 * 阿里云官方文档（help.aliyun.com/zh/model-studio/qwen-asr-api-reference，
 * 2026-11-16 核实）：qwen3-asr-flash 同时支持 OpenAI 兼容与 DashScope 同步
 * 调用；兼容接口的请求体就是 chat completions 形态
 * （`messages[0].content[0] = {type: "input_audio", input_audio: {data}}`，
 * 顶层 `asr_options: {language: "zh"}`），结果在
 * `choices[0].message.content`。零新依赖，纯 Node fetch 即可。
 * 文档另建议从 `dashscope.aliyuncs.com` 迁移到业务空间专属域名
 * `{WorkspaceId}.cn-beijing.maas.aliyuncs.com`，但通用域名仍可用；
 * 需要时用环境变量 `DASHSCOPE_BASE_URL` 覆盖完整 chat completions 地址。
 *
 * ## 上限（官方）
 *
 * - 音频 ≤5 分钟、Base64 编码后 ≤10MB。本端点按**原始字节**卡 10MB，
 *   并按 WAV 头算时长卡 5 分钟（面板实际只发 ≤60 秒，约 ≤2MB）。
 * - 上游超时 30 秒；5xx / 网络失败只重试一次。
 *
 * ## 安全
 *
 * - key 只从环境变量 `DASHSCOPE_API_KEY` 读，不读文件、不硬编码。
 * - 失败一律中文报错，**不回传上游原始报文**（可能含请求回显），
 *   只按 HTTP 状态映射一句原因；日志里也不打 key 与上游原文。
 */

import { json, jsonError } from './http.js'
import { resolvePublicCred } from './public-credentials.js'
import type { GatewayResult } from './server.js'

/** 百炼 OpenAI 兼容 chat completions 默认地址（可被 DASHSCOPE_BASE_URL 覆盖）。 */
export const DEFAULT_DASHSCOPE_BASE_URL =
  'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'

/** 上游模型（官方文档固定值）。 */
export const STT_MODEL = 'qwen3-asr-flash'

/** 音频上限：原始字节 10MB（官方：Base64 编码后 ≤10MB，原始字节只会更小）。 */
export const MAX_AUDIO_BYTES = 10 * 1024 * 1024
/** 音频上限：5 分钟。 */
export const MAX_AUDIO_SECONDS = 300
/** 单次上游请求超时（毫秒）。 */
const FETCH_TIMEOUT_MS = 30_000
/** 上游 5xx / 网络失败的重试次数（只重试一次）。 */
const FETCH_RETRIES = 1

/** STT 需要的最小环境（`Env` 的子集，避免与 env.ts 互相 import）。 */
export interface SttEnv {
  DASHSCOPE_API_KEY?: string
  DASHSCOPE_BASE_URL?: string
}

/** 带错误码的 STT 失败（handler 按它定 HTTP 状态）。 */
export class SttError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, status: number, message: string) {
    super(message)
    this.code = code
    this.status = status
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 带超时 + 重试一次的 fetch（只重试网络层失败与 5xx，不重试 4xx）。
 * 与 `extract.ts` 的 fetchRetry 同款写法，超时 30 秒。
 */
async function fetchRetry(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
): Promise<Response> {
  let lastError: unknown
  for (let attempt = 0; attempt <= FETCH_RETRIES; attempt += 1) {
    try {
      const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
      if (res.status >= 500 && attempt < FETCH_RETRIES) {
        await sleep(500)
        continue
      }
      return res
    } catch (error) {
      lastError = error
      if (attempt < FETCH_RETRIES) await sleep(500)
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

// ─────────────────────────── WAV 校验 ───────────────────────────

/** WAV 头里读出的音频参数（时长按 data 块算）。 */
export interface WavInfo {
  /** 采样率（Hz），如 16000。 */
  sampleRate: number
  /** 声道数，面板发 1。 */
  channels: number
  /** 每采样位数，面板发 16。 */
  bitsPerSample: number
  /** 音频数据字节数（data 块声明值）。 */
  dataBytes: number
  /** 时长（秒）。 */
  durationSeconds: number
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let out = ''
  for (let i = 0; i < length; i += 1) out += String.fromCharCode(bytes[offset + i] ?? 0)
  return out
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8)
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] ?? 0)
    | ((bytes[offset + 1] ?? 0) << 8)
    | ((bytes[offset + 2] ?? 0) << 16)
    | ((bytes[offset + 3] ?? 0) * 0x1000000)
  )
}

/**
 * 校验 WAV 头并算出时长（纯函数，可单测）。
 *
 * 只认标准 RIFF/WAVE + PCM（format 1）/ IEEE float（format 3 不认，
 * 面板只发 PCM）；fmt/data 块按 chunk 逐个跳过找，不假设固定偏移。
 * 失败一律 `SttError('invalid_audio', 400, 中文原因)`。
 */
export function validateWav(bytes: Uint8Array): WavInfo {
  if (bytes.length > MAX_AUDIO_BYTES) {
    throw new SttError('invalid_audio', 400, '音频太大了（上限 10MB，请发 60 秒以内的录音）')
  }
  if (bytes.length < 44) {
    throw new SttError('invalid_audio', 400, '音频不是有效的 WAV 文件（文件太短，读不到 WAV 头）')
  }
  if (readAscii(bytes, 0, 4) !== 'RIFF' || readAscii(bytes, 8, 4) !== 'WAVE') {
    throw new SttError('invalid_audio', 400, '音频不是 WAV 格式（请发 WAV 录音）')
  }
  let offset = 12
  let audioFormat: number | undefined
  let channels: number | undefined
  let sampleRate: number | undefined
  let bitsPerSample: number | undefined
  let dataBytes: number | undefined
  while (offset + 8 <= bytes.length) {
    const chunkId = readAscii(bytes, offset, 4)
    const chunkSize = readU32LE(bytes, offset + 4)
    const chunkStart = offset + 8
    if (chunkId === 'fmt ') {
      if (chunkSize < 16 || chunkStart + 16 > bytes.length) break
      audioFormat = readU16LE(bytes, chunkStart)
      channels = readU16LE(bytes, chunkStart + 2)
      sampleRate = readU32LE(bytes, chunkStart + 4)
      bitsPerSample = readU16LE(bytes, chunkStart + 14)
    } else if (chunkId === 'data') {
      dataBytes = chunkSize
      break
    }
    // chunk 按偶数对齐（奇数长度后补 1 字节 pad）。
    offset = chunkStart + chunkSize + (chunkSize % 2)
  }
  if (
    audioFormat === undefined
    || channels === undefined
    || sampleRate === undefined
    || bitsPerSample === undefined
    || dataBytes === undefined
  ) {
    throw new SttError('invalid_audio', 400, '音频不是有效的 WAV 文件（缺 fmt 或 data 块）')
  }
  if (audioFormat !== 1) {
    throw new SttError('invalid_audio', 400, '只支持 PCM 编码的 WAV（请发 16-bit PCM 录音）')
  }
  if (channels === 0 || sampleRate === 0 || bitsPerSample === 0) {
    throw new SttError('invalid_audio', 400, '音频不是有效的 WAV 文件（采样参数异常）')
  }
  const bytesPerSecond = (sampleRate * channels * bitsPerSample) / 8
  const durationSeconds = dataBytes / bytesPerSecond
  if (durationSeconds > MAX_AUDIO_SECONDS) {
    throw new SttError('invalid_audio', 400, '音频太长了（上限 5 分钟，请发 60 秒以内的录音）')
  }
  // data 块最少从偏移 44 开始（12 字节 RIFF 头 + 24 字节 fmt 块 + 8 字节 data 头），
  // 完整文件长度必然 ≥ 44 + dataBytes；短了就是截断。
  if (bytes.length < 44 + dataBytes) {
    throw new SttError('invalid_audio', 400, '音频不完整（WAV 头声明的数据比实际收到的长）')
  }
  return { sampleRate, channels, bitsPerSample, dataBytes, durationSeconds }
}

// ─────────────────────────── 上游请求组装与解析 ───────────────────────────

/** WAV 字节 → `data:audio/wav;base64,...`（官方文档规定的 Data URI 形态）。 */
export function buildAudioDataUri(bytes: Uint8Array): string {
  return `data:audio/wav;base64,${Buffer.from(bytes).toString('base64')}`
}

/** 组装百炼 chat completions 请求体（纯函数，可单测）。 */
export function buildSttRequestBody(dataUri: string): Record<string, unknown> {
  return {
    model: STT_MODEL,
    messages: [
      {
        role: 'user',
        content: [{ type: 'input_audio', input_audio: { data: dataUri } }],
      },
    ],
    asr_options: { language: 'zh' },
  }
}

/**
 * 从百炼返回里取识别文本（纯函数，可单测）。
 * 官方结构：`choices[0].message.content`；静音 / 无语音时 content 为空串。
 * 结构不对（缺 choices / content 非字符串）→ 空串，不抛错——
 * 识别不到语音本来就该返回 `{"text": ""}`。
 */
export function parseSttResponse(payload: unknown): string {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return ''
  const choices = (payload as Record<string, unknown>)['choices']
  if (!Array.isArray(choices) || choices.length === 0) return ''
  const first = choices[0] as unknown
  if (first === null || typeof first !== 'object' || Array.isArray(first)) return ''
  const message = (first as Record<string, unknown>)['message']
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return ''
  const content = (message as Record<string, unknown>)['content']
  return typeof content === 'string' ? content.trim() : ''
}

/**
 * 上游 HTTP 状态 → 中文原因（纯函数，可单测）。
 * ⚠️ 只按状态映射一句中文，**绝不回传上游原始报文**（不泄露 key 与原文）。
 */
export function mapUpstreamError(status: number): SttError {
  if (status === 400) {
    return new SttError('upstream_error', 502, `语音识别失败：音频格式不受支持（请发 WAV 录音，上游 ${status}）`)
  }
  if (status === 401 || status === 403) {
    return new SttError('upstream_error', 502, `语音服务鉴权失败（上游 ${status}，请检查百炼 API Key 是否配好）`)
  }
  if (status === 429) {
    return new SttError('upstream_error', 502, `语音服务繁忙，请稍后再试（上游 ${status}）`)
  }
  return new SttError('upstream_error', 502, `语音识别服务暂时不可用，请稍后再试（上游 ${status}）`)
}

/** 解析百炼 base URL（环境变量覆盖；空串视为未设置，用默认地址）。 */
export function resolveDashscopeBaseUrl(env: SttEnv): string {
  const raw = env.DASHSCOPE_BASE_URL
  if (raw === undefined) return DEFAULT_DASHSCOPE_BASE_URL
  const trimmed = raw.trim()
  return trimmed === '' ? DEFAULT_DASHSCOPE_BASE_URL : trimmed
}

/**
 * 调百炼转写一段已校验过的 WAV（fetch 可注入桩，单测不发真实请求）。
 * key 未配置 → 503「语音服务还没配好」；上游失败 → 502 中文原因。
 */
export async function transcribeAudio(
  bytes: Uint8Array,
  env: SttEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  // gw.95：公开凭据只走集中解析（`resolvePublicCred`），不直接读 env。
  const apiKey = resolvePublicCred('DASHSCOPE_API_KEY', env) ?? ''
  if (apiKey === '') {
    throw new SttError('stt_not_configured', 503, '语音服务还没配好（百炼 API Key 未配置）')
  }
  const url = resolveDashscopeBaseUrl(env)
  let res: Response
  try {
    res = await fetchRetry(
      url,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(buildSttRequestBody(buildAudioDataUri(bytes))),
      },
      fetchImpl,
    )
  } catch (error) {
    throw new SttError(
      'upstream_error',
      502,
      `语音识别服务暂时不可用，请稍后再试（${error instanceof Error ? error.message : String(error)}）`,
    )
  }
  if (!res.ok) {
    // ⚠️ 上游原始报文不回传、不记日志：只按状态映射中文原因。
    throw mapUpstreamError(res.status)
  }
  let payload: unknown
  try {
    payload = await res.json()
  } catch {
    throw new SttError('upstream_error', 502, '语音识别服务返回了无法解析的响应，请稍后再试')
  }
  return parseSttResponse(payload)
}

/**
 * `POST /v1/stt`：请求体就是原始 WAV 音频字节（`Content-Type: audio/wav`）。
 * 成功 `{"text": "..."}`；静音 / 无语音 `{"text": ""}`。
 * 鉴权由路由层的 `guardV1` 做（与 `/v1/extract` 同款），这里只做业务校验。
 */
export async function handleStt(
  request: Request,
  env: SttEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<GatewayResult> {
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(await request.arrayBuffer())
  } catch {
    return { response: jsonError(400, '读不到音频数据（请重新录音再发）', 'invalid_audio') }
  }
  try {
    validateWav(bytes)
    const text = await transcribeAudio(bytes, env, fetchImpl)
    return { response: json({ text }) }
  } catch (error) {
    if (error instanceof SttError) {
      return { response: jsonError(error.status, error.message, error.code) }
    }
    return { response: jsonError(502, '语音识别失败，请稍后再试', 'upstream_error') }
  }
}
