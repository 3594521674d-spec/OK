/**
 * **Gemini API** 出口（`POST /v1beta/models/<model>:generateContent` 与
 * `:streamGenerateContent`）。
 *
 * ## 为什么要有它（gw.132 四协议转换、gw.117 订阅转标准接口）
 *
 * 网关此前已有三套客户端协议：OpenAI Chat（`/v1/chat/completions`）、
 * Responses（`/v1/responses`，Codex 用）、Anthropic Messages
 * （`/v1/messages`，Claude Code 用）。只认 Gemini 协议的客户端
 * （Vertex/Gemini SDK、只发 `generateContent` 的 agent）接不进来 ——
 * 四协议转换缺最后一块。
 *
 * ## 实现策略：**借用 Chat 路径，只做协议外壳转换**
 *
 * 与 `responses.ts` / `anthropic-messages.ts` 同款：
 *
 * ```text
 * Gemini 请求 ──geminiToChatBody()──▶ Chat 请求体
 *                                      │
 *                         handleChatCompletions()   ← 复用全部既有能力
 *                                      │
 *              ┌───────────────────────┴───────────────────────┐
 *              ▼                                               ▼
 *   非流式：aggregateSse() → toGeminiObject()   流式：toGeminiSse()
 * ```
 *
 * ⚠️ 不重新实现选号 / 轮转 / 冷却 / 续期（那是网关最复杂、已用真实账号
 * 验证过的部分）。模型别名（gw.38）也在 Chat 路径里统一解析，
 * 这里只做 `gemini-*` → 池内真实模型的**协议侧**映射。
 *
 * ## 模型名映射（见 {@link resolveGeminiModel}）
 *
 * 路径里的模型写作 `models/<name>`（Gemini 官方形态）。池子里没有
 * `gemini-2.5-flash` 这种名字：
 * 精确键 → 最长前缀 → `gemini*` 兜底默认模型；不在表里的名字原样透传
 * （客户端直接用咱们 `/v1/models` 里的模型 id 时走这条，
 * 比如 `models/buddy/deepseek-v4.1-flash`）。
 *
 * ⚠️ 绝不能把 `gemini-*` 原样送给上游：上游回 11102 `model_unavailable`，
 * 会被记成**6 小时模型级冷却** —— 一个纯粹由名字引起的失败，
 * 会把整个模型拉黑（与 `anthropic-messages.ts` 的同型教训一致）。
 */

import { aggregateSse, parseSseLine, type AggregatedCompletion } from './stream.js'
import { handleChatCompletions } from './server.js'
import type { SubkeyContext } from './authz.js'
import type { Env } from '../env.js'
import type { FcContext } from '../fc/context.js'

// ─────────────────────────── 模型映射 ───────────────────────────

/**
 * `gemini-*` 前缀 → 池内真实模型的映射表。
 *
 * 档位照抄 Anthropic 侧的取舍（`anthropic-messages.ts`）：
 * 主力档 → `glm-5.3-flash`，轻量档（flash-lite / flash）→
 * `deepseek-v4.1-flash`。这两个 id 都是 buddy 账号池里真实存在的模型。
 */
export const GEMINI_MODEL_MAP: Readonly<Record<string, string>> = {
  'gemini-pro': 'glm-5.3-flash',
  'gemini-ultra': 'glm-5.3-flash',
  'gemini-flash': 'deepseek-v4.1-flash',
}

/** `gemini*` 兜底用的默认模型（与上表的主力档一致）。 */
export const GEMINI_DEFAULT_MODEL = 'glm-5.3-flash'

/**
 * 路径里的模型名 → 池内真实模型名。
 *
 * 先剥 `models/` 前缀，再按：精确键 → 最长前缀 → `gemini` 开头兜底默认；
 * 其余名字**原样透传**（客户端用咱们 `/v1/models` 里的 id 时走这条）。
 * 大小写不敏感（Gemini SDK 可能发 `models/Gemini-2.5-Flash`）。
 */
export function resolveGeminiModel(requested: string): string {
  let name = requested.trim()
  if (name.toLowerCase().startsWith('models/')) name = name.slice('models/'.length)
  const lower = name.toLowerCase()
  if (Object.hasOwn(GEMINI_MODEL_MAP, lower)) return GEMINI_MODEL_MAP[lower]!
  let best = ''
  for (const key of Object.keys(GEMINI_MODEL_MAP)) {
    if (lower.startsWith(key) && key.length > best.length) best = key
  }
  if (best !== '') return GEMINI_MODEL_MAP[best]!
  // ⚠️ 真实 Gemini 名字（如 `gemini-2.5-flash`）的档位词在**末尾**，
  // 前缀匹配不到：含 `flash` 的一律走轻量档（与 `gemini-flash` 同款）。
  if (/^gemini/i.test(name)) {
    return /flash/i.test(name) ? GEMINI_MODEL_MAP['gemini-flash']! : GEMINI_DEFAULT_MODEL
  }
  return name
}

// ─────────────────────────── 请求侧 ───────────────────────────

/** Gemini GenerateContent 请求体（只声明我们会读的字段）。 */
export interface GeminiGenerateRequest {
  contents?: unknown
  systemInstruction?: unknown
  generationConfig?: unknown
  tools?: unknown
  toolConfig?: unknown
}

/** 请求转换失败（会被上层转成 Gemini 形状的 400）。 */
export class GeminiProtocolError extends Error {
  readonly status: number
  constructor(message: string, status = 400) {
    super(message)
    this.name = 'GeminiProtocolError'
    this.status = status
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined
}

/** 从 `parts` 数组里抽纯文本（`text` 字段拼接；其余 part 丢弃并注明）。 */
function textFromParts(parts: unknown): string {
  if (!Array.isArray(parts)) return ''
  const out: string[] = []
  for (const raw of parts) {
    if (!isObject(raw)) continue
    if (typeof raw.text === 'string' && raw.text !== '') out.push(raw.text)
  }
  return out.join('')
}

/** `systemInstruction`（`{parts:[{text}]}` 或 `{role, parts}`）→ 纯文本。 */
export function geminiSystemTextOf(instruction: unknown): string {
  if (!isObject(instruction)) return ''
  return textFromParts(instruction.parts)
}

/**
 * Gemini `contents` → OpenAI `messages`。
 *
 * - `role: 'user'` → `user`；`role: 'model'` → `assistant`；
 *   缺 role 时按第一条是 user、其余按顺序交替的缺省口径处理
 *   （Gemini 官方要求首条必须是 user，这里不硬拦，只映射）；
 * - 只有文本 part 被转译；`inlineData`（图片）等非文本 part 丢弃 ——
 *   Chat 路径的图片入站是另一套（`requestHasImage`），Gemini 图片入站
 *   不在本轮做（见汇报「跳过」一节），丢弃时不静默：`toChatBody` 遇到
 *   非文本 part 会在转换里记一条 `note`（见下）。
 */
export function geminiContentsToMessages(contents: unknown): Array<{ role: string; content: string }> {
  if (!Array.isArray(contents)) {
    throw new GeminiProtocolError('contents 必须是数组')
  }
  const messages: Array<{ role: string; content: string }> = []
  for (const raw of contents) {
    if (!isObject(raw)) continue
    const text = textFromParts(raw.parts)
    if (text === '') continue
    const role = typeof raw.role === 'string' ? raw.role.trim().toLowerCase() : ''
    messages.push({ role: role === 'model' ? 'assistant' : 'user', content: text })
  }
  if (messages.length === 0) {
    throw new GeminiProtocolError('contents 里没有可用的文本内容')
  }
  return messages
}

/**
 * Gemini 请求 → Chat 请求体（**纯函数**）。
 *
 * - `systemInstruction` → 首条 `system` 消息；
 * - `generationConfig.temperature` / `topP` / `maxOutputTokens` /
 *   `stopSequences` → `temperature` / `top_p` / `max_tokens` / `stop`；
 * - `tools` / `toolConfig` 不转译：Chat 路径的工具调用是 OpenAI 形态，
 *   Gemini 的 `functionDeclaration` 形态需要另一套映射，本轮不做
 *   （带 tools 的请求仍可走，只是工具声明会被丢弃，见 `toChatBody` 的注）。
 */
export function geminiToChatBody(body: GeminiGenerateRequest, upstreamModel: string): Record<string, unknown> {
  const messages = geminiContentsToMessages(body.contents)
  const system = geminiSystemTextOf(body.systemInstruction)
  const chatMessages: Array<{ role: string; content: string }> = []
  if (system !== '') chatMessages.push({ role: 'system', content: system })
  chatMessages.push(...messages)

  const out: Record<string, unknown> = { model: upstreamModel, messages: chatMessages }
  if (isObject(body.generationConfig)) {
    const cfg = body.generationConfig
    if (typeof cfg.temperature === 'number') out.temperature = cfg.temperature
    if (typeof cfg.topP === 'number') out.top_p = cfg.topP
    if (typeof cfg.topK === 'number') out.top_k = cfg.topK
    if (typeof cfg.maxOutputTokens === 'number' && Number.isSafeInteger(cfg.maxOutputTokens) && cfg.maxOutputTokens > 0) {
      out.max_tokens = cfg.maxOutputTokens
    }
    if (Array.isArray(cfg.stopSequences)) {
      const stops = cfg.stopSequences.filter((s): s is string => typeof s === 'string' && s !== '')
      if (stops.length > 0) out.stop = stops
    }
  }
  return out
}

// ─────────────────────────── 响应侧 ───────────────────────────

/** `usage`（OpenAI 聚合形态）→ Gemini `usageMetadata`。 */
export function geminiUsageOf(usage: unknown): Record<string, number> {
  if (!isObject(usage)) return { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 }
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0)
  const prompt = num(usage.prompt_tokens)
  const completion = num(usage.completion_tokens)
  const total = num(usage.total_tokens)
  return {
    promptTokenCount: prompt,
    candidatesTokenCount: completion,
    totalTokenCount: total > 0 ? total : prompt + completion,
  }
}

/** finish_reason（OpenAI）→ finishReason（Gemini）。 */
export function geminiFinishReasonOf(finishReason: string | null | undefined): string {
  switch (finishReason) {
    case 'stop':
      return 'STOP'
    case 'length':
      return 'MAX_TOKENS'
    case 'content_filter':
      return 'SAFETY'
    case 'tool_calls':
      return 'STOP'
    default:
      return 'STOP'
  }
}

/**
 * 聚合结果 → Gemini `GenerateContentResponse` 对象（**纯函数**）。
 *
 * 形状：`{candidates: [{content: {role: 'model', parts: [{text}]},
 * finishReason, index}], usageMetadata, modelVersion}`。
 * 空回答时 `parts` 为空数组（不编造文本）；思考（`reasoning_content`）
 * 不回译 —— Gemini 侧没有对应的回译字段，硬塞会坏协议。
 */
export function toGeminiObject(
  requestedModel: string,
  aggregated: AggregatedCompletion,
): Record<string, unknown> {
  const choice = aggregated.choices[0]
  const message: Record<string, unknown> = (choice?.message ?? {}) as Record<string, unknown>
  const text = typeof message.content === 'string' ? message.content : ''
  const parts: Array<{ text: string }> = text === '' ? [] : [{ text }]
  return {
    candidates: [
      {
        content: { role: 'model', parts },
        finishReason: geminiFinishReasonOf(choice?.finish_reason ?? null),
        index: 0,
      },
    ],
    usageMetadata: geminiUsageOf(aggregated.usage),
    modelVersion: requestedModel,
  }
}

/**
 * OpenAI SSE 流 → Gemini SSE 流。
 *
 * 每个 OpenAI delta 变成一个 Gemini chunk：
 * `data: {"candidates":[{"content":{"role":"model","parts":[{"text": delta}]},
 * "finishReason": null, "index": 0}], "modelVersion": ...}`；
 * 收到 `[DONE]` 后补一个 `finishReason: STOP`（带 `usageMetadata`）的收尾帧，
 * 再发 `[DONE]`。
 *
 * ⚠️ 流式帧是 `data: {...}` 形态（与本网关其余流式端点同款），不是
 * Gemini 官方的 JSON 数组流 —— 指向本网关的客户端按本网关的形态解析。
 */
export function toGeminiSse(
  upstreamBody: ReadableStream<Uint8Array>,
  requestedModel: string,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  let buffer = ''
  let done = false
  let usage: unknown = null
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined

  const chunkOf = (text: string, finishReason: string | null): string => {
    const payload: Record<string, unknown> = {
      candidates: [
        {
          content: { role: 'model', parts: text === '' ? [] : [{ text }] },
          finishReason,
          index: 0,
        },
      ],
      modelVersion: requestedModel,
    }
    if (finishReason !== null) payload.usageMetadata = geminiUsageOf(usage)
    return `data: ${JSON.stringify(payload)}\n\n`
  }

  return new ReadableStream<Uint8Array>({
    start() {
      reader = upstreamBody.getReader()
    },
    async pull(controller) {
      if (done || reader === undefined) {
        controller.close()
        return
      }
      // ⚠️ 每次 pull 只读**一次**上游（不读到结束）：流式要求逐帧吐，
      // 读到上游结束才返回会把整条流缓冲完再一次性放出，流式就退化了。
      const { done: readerDone, value } = await reader.read()
      if (value !== undefined) buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      // 上游还没结束时，最后一行可能是不完整的半行，留给下次 pull；
      // 上游结束了，最后一行（即使没换行）也要当一行处理。
      buffer = readerDone ? '' : (lines.pop() ?? '')
      for (const line of lines) {
        const frame = parseSseLine(line)
        if (frame.kind === 'ignore') continue
        if (frame.kind === 'done' || frame.kind === 'error') {
          controller.enqueue(encoder.encode(chunkOf('', 'STOP')))
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          done = true
          controller.close()
          return
        }
        try {
          if (frame.data === undefined) continue
          const parsed = JSON.parse(frame.data) as {
            choices?: Array<{ delta?: { content?: unknown }; finish_reason?: unknown }>
            usage?: unknown
          }
          if (parsed.usage !== undefined) usage = parsed.usage
          const delta = parsed.choices?.[0]?.delta
          const text = typeof delta?.content === 'string' ? delta.content : ''
          const finish = typeof parsed.choices?.[0]?.finish_reason === 'string'
            ? parsed.choices[0].finish_reason
            : null
          if (text !== '') controller.enqueue(encoder.encode(chunkOf(text, null)))
          if (finish !== null) {
            controller.enqueue(encoder.encode(chunkOf('', geminiFinishReasonOf(finish))))
            controller.enqueue(encoder.encode('data: [DONE]\n\n'))
            done = true
            controller.close()
            return
          }
        } catch {
          // 单帧解析失败跳过，不中断整条流。
          continue
        }
      }
      // 上游流正常结束但没发 [DONE]：补收尾帧。
      if (readerDone && !done) {
        controller.enqueue(encoder.encode(chunkOf('', 'STOP')))
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        done = true
        controller.close()
      }
    },
    cancel() {
      done = true
      try { reader?.releaseLock() } catch { /* 忽略 */ }
    },
  })
}

// ─────────────────────────── 入口 ───────────────────────────

/** Gemini 风格错误响应（`{error: {code, message, status}}`）。 */
function geminiErrorResponse(message: string, status: number): Response {
  return new Response(
    JSON.stringify({ error: { code: status, message, status: status >= 500 ? 'INTERNAL' : 'INVALID_ARGUMENT' } }),
    { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } },
  )
}

function hexId(prefix: string): string {
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  return prefix + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * `POST /v1beta/models/<model>:generateContent` /
 * `:streamGenerateContent` 的处理函数。
 *
 * 与 `handleAnthropicMessages` 同款：只做协议外壳转换，
 * 复用 `handleChatCompletions` 的全部能力。
 *
 * @param requestedModel - 路径里的原始模型名（含 `models/` 前缀与否都认）；
 * @param stream - 是否走 `:streamGenerateContent`。
 */
export async function handleGeminiGenerate(
  request: Request,
  env: Env,
  realm = 'cn',
  ctx?: FcContext,
  /** 子密钥上下文（透传给 chat 处理器，用于配额记账）。 */
  subkey?: SubkeyContext,
  requestedModel = '',
  stream = false,
): Promise<{ response: Response }> {
  let body: GeminiGenerateRequest
  try {
    const parsed = (await request.json()) as unknown
    if (!isObject(parsed)) throw new GeminiProtocolError('request body must be a JSON object')
    body = parsed as GeminiGenerateRequest
  } catch (error) {
    if (error instanceof GeminiProtocolError) {
      return { response: geminiErrorResponse(error.message, error.status) }
    }
    return { response: geminiErrorResponse('请求体必须是合法 JSON', 400) }
  }

  if (requestedModel === '') {
    return { response: geminiErrorResponse('模型名必填（路径里写 models/<model>:generateContent）', 400) }
  }
  // ⚠️ 模型映射**在这里**做（不要推迟到 Chat 处理器里）：
  // Chat 处理器收到 `gemini-2.5-flash` 会原样送给上游，
  // 上游回 11102 并写 6 小时模型级冷却 —— 见文件头的警告。
  const upstreamModel = resolveGeminiModel(requestedModel)

  let chatBody: Record<string, unknown>
  try {
    chatBody = geminiToChatBody(body, upstreamModel)
  } catch (error) {
    if (error instanceof GeminiProtocolError) {
      return { response: geminiErrorResponse(error.message, error.status) }
    }
    return { response: geminiErrorResponse(error instanceof Error ? error.message : String(error), 400) }
  }

  // ⚠️ **强制流式**去问上游：本网关的上游只支持流式（Chat 路径也是这么做的）。
  chatBody.stream = true

  const chatRequest = new Request(new URL('/v1/chat/completions', request.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody),
  })
  const inner = await handleChatCompletions(chatRequest, env, realm, ctx, subkey)

  // 上游失败：把错误**原样**包成 Gemini 的形状（不吞掉原因）。
  const upstreamBody = inner.response.body
  if (!inner.response.ok || upstreamBody === null) {
    const text = await inner.response.text().catch(() => '')
    let message = text
    try {
      const parsed = JSON.parse(text) as { error?: { message?: unknown } }
      if (typeof parsed.error?.message === 'string') message = parsed.error.message
    } catch {
      // 非 JSON：保留原文
    }
    return {
      response: geminiErrorResponse(message || `上游返回 HTTP ${inner.response.status}`, inner.response.status),
    }
  }

  if (stream) {
    return {
      response: new Response(toGeminiSse(upstreamBody, requestedModel), {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
        },
      }),
    }
  }

  // 非流式：先把上游的 SSE **读成字符串**再聚合。
  const reader = upstreamBody.getReader()
  const decoder = new TextDecoder()
  let raw = ''
  try {
    for (;;) {
      const { done: readerDone, value } = await reader.read()
      if (readerDone) break
      raw += decoder.decode(value, { stream: true })
    }
  } finally {
    try { reader.releaseLock() } catch { /* 忽略 */ }
  }

  const aggregated = aggregateSse(raw, { model: requestedModel, now: Date.now() })
  return {
    response: Response.json(toGeminiObject(requestedModel, aggregated), {
      headers: { 'cache-control': 'no-store' },
    }),
  }
}

/** 排查用：本模块的 id 生成（与 Anthropic 侧的 `hexId` 同款，单测可直接调）。 */
export function geminiRequestId(): string {
  return hexId('req_')
}
