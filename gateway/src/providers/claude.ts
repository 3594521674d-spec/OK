/**
 * Claude 官方直连（`claude`）供应商适配器。
 *
 * ## 协议（Anthropic Messages API，官方文档）
 *
 * - 对话：`POST https://api.anthropic.com/v1/messages`，
 *   头 `x-api-key: <KEY>` + `anthropic-version: 2023-06-01`；
 * - 模型目录：`GET https://api.anthropic.com/v1/models`（同款鉴权头）。
 *
 * ## 转换（复用本项目已有的共享层，不重复实现）
 *
 * - 请求：OpenAI 形态 → Anthropic 形态用 `anthropic.ts` 的
 *   `splitSystemMessages` / `toAnthropicMessages` / `toAnthropicTools` /
 *   `toAnthropicToolChoice`（与 `zcode` 同款口径）；
 * - 流式响应：Anthropic SSE → OpenAI SSE 用 `anthropicSseToOpenAiSse`
 *   （与 `zcode` 同款，否则客户端读不到正文，见 `anthropic.ts` 的
 *   静默失败说明）；
 * - 非流式响应：本文件内把 Anthropic JSON 转成 OpenAI `chat.completion`
 *   JSON（`claudeJsonToOpenAi`，纯函数，可单测）。
 *
 * ## 模型表（静态回落）
 *
 * `claude-sonnet-4-5` / `claude-opus-4-5` / `claude-haiku-4-5`，
 * 名字取自 Anthropic 官方公开的模型名。`contextWindow` / `maxOutput`
 * 未填 = 0（未知，不编数字）。
 *
 * ## 凭据
 *
 * ```json
 * { "provider": "claude", "apiKey": "sk-ant-…", "nickname": "我的 Claude" }
 * ```
 * `sk-ant-` 前缀是 Anthropic 独有的，裸字符串与对象形态都可判别，
 * 但为与其它直连家口径一致，面板仍走显式声明导入。
 */

import { ProviderError } from './types.js'
import type {
  ChatRequest,
  Provider,
  ProviderCredential,
  ProviderModel,
} from './types.js'
import {
  anthropicSseToOpenAiSse,
  splitSystemMessages,
  toAnthropicMessages,
  toAnthropicToolChoice,
  toAnthropicTools,
} from './anthropic.js'

export const CLAUDE_PROVIDER_ID = 'claude'
export const CLAUDE_BASE_URL = 'https://api.anthropic.com'
export const CLAUDE_API_VERSION = '2023-06-01'
export const CLAUDE_CHAT_TIMEOUT_MS = 120_000
export const CLAUDE_LIST_TIMEOUT_MS = 20_000

export const CLAUDE_MODELS: readonly { id: string; name: string }[] = [
  { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
  { id: 'claude-opus-4-5', name: 'Claude Opus 4.5' },
  { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5' },
]

/** FNV-1a 64 位 ×2 指纹（与 `openai-compatible.ts` 同款，仅用于派生 uid）。 */
function claudeFingerprint(text: string): string {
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

function readString(source: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

function unwrap(source: Record<string, unknown>): Record<string, unknown> {
  for (const key of ['credential', 'credentials', 'data']) {
    const nested = source[key]
    if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
      return nested as Record<string, unknown>
    }
  }
  return source
}

function parseStringList(value: unknown): string[] | undefined {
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

export function parseClaudeCredential(input: unknown): ProviderCredential {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ProviderError({
      provider: CLAUDE_PROVIDER_ID,
      message: 'Claude 的凭据必须是一个 JSON 对象，至少含 `apiKey`。示例：{"provider": "claude", "apiKey": "sk-ant-…"}。',
    })
  }
  const source = unwrap(input as Record<string, unknown>)
  const apiKey = readString(source, ['apiKey', 'api_key', 'key', 'x-api-key'])
  if (apiKey === undefined) {
    throw new ProviderError({
      provider: CLAUDE_PROVIDER_ID,
      message: '缺少 API KEY（`apiKey`）：请填 Anthropic 官方给的 KEY（sk-ant-…）。',
    })
  }
  const models = parseStringList(source['models'] ?? source['modelList'])
  if (models !== undefined && models.length === 0) {
    throw new ProviderError({
      provider: CLAUDE_PROVIDER_ID,
      message: '模型列表 `models` 填了但解析后为空。',
    })
  }
  const nickname = readString(source, ['nickname', 'name', 'label'])
  return {
    provider: CLAUDE_PROVIDER_ID,
    uid: `${CLAUDE_PROVIDER_ID}-${claudeFingerprint(apiKey).slice(0, 16)}`,
    accessToken: apiKey,
    refreshToken: '',
    expiresAt: 0,
    nickname: nickname ?? 'Claude',
    extras: {
      ...(models !== undefined ? { models: JSON.stringify(models) } : {}),
    },
  }
}

function configuredModelsOf(credential: ProviderCredential): string[] {
  const raw = credential.extras['models']
  if (typeof raw !== 'string' || raw === '') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function toProviderModels(ids: readonly string[]): ProviderModel[] {
  return ids.map((id) => {
    const known = CLAUDE_MODELS.find((m) => m.id === id)
    return { id, name: known?.name ?? id, contextWindow: 0, maxOutput: 0, supportsImage: true, isFree: false }
  })
}

/** Anthropic 非流式 JSON → OpenAI `chat.completion` JSON（纯函数）。 */
export function claudeJsonToOpenAi(payload: Record<string, unknown>, model: string): Record<string, unknown> {
  const content = Array.isArray(payload['content']) ? (payload['content'] as Array<Record<string, unknown>>) : []
  let text = ''
  const toolCalls: Array<Record<string, unknown>> = []
  let ordinal = 0
  for (const block of content) {
    if (block['type'] === 'text' && typeof block['text'] === 'string') text += block['text'] as string
    if (block['type'] === 'tool_use') {
      toolCalls.push({
        id: typeof block['id'] === 'string' ? block['id'] : `call_${ordinal}`,
        type: 'function',
        function: {
          name: typeof block['name'] === 'string' ? block['name'] : '',
          arguments: typeof block['input'] === 'string' ? block['input'] : JSON.stringify(block['input'] ?? {}),
        },
      })
      ordinal += 1
    }
  }
  const stopReason = payload['stop_reason']
  const finishReason = toolCalls.length > 0
    ? 'tool_calls'
    : stopReason === 'max_tokens'
      ? 'length'
      : 'stop'
  const usage = (payload['usage'] as Record<string, unknown> | undefined) ?? {}
  const inputTokens = typeof usage['input_tokens'] === 'number' ? usage['input_tokens'] : 0
  const outputTokens = typeof usage['output_tokens'] === 'number' ? usage['output_tokens'] : 0
  return {
    id: typeof payload['id'] === 'string' ? payload['id'] : `chatcmpl-${crypto.randomUUID().replaceAll('-', '')}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          ...(text === '' ? {} : { content: text }),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: finishReason,
      },
    ],
    usage: {
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
    },
  }
}

async function listModels(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderModel[]> {
  const configured = configuredModelsOf(credential)
  if (configured.length > 0) return toProviderModels(configured)
  let response: Response
  try {
    response = await fetch(`${CLAUDE_BASE_URL}/v1/models`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'x-api-key': credential.accessToken,
        'anthropic-version': CLAUDE_API_VERSION,
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(CLAUDE_LIST_TIMEOUT_MS)]),
    })
  } catch {
    return toProviderModels(CLAUDE_MODELS.map((m) => m.id))
  }
  if (!response.ok) return toProviderModels(CLAUDE_MODELS.map((m) => m.id))
  try {
    const parsed = (await response.json()) as unknown
    const data = parsed !== null && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)['data']
      : undefined
    if (!Array.isArray(data)) return toProviderModels(CLAUDE_MODELS.map((m) => m.id))
    const ids: string[] = []
    for (const item of data) {
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        const id = (item as Record<string, unknown>)['id']
        if (typeof id === 'string' && id !== '' && !ids.includes(id)) ids.push(id)
      }
    }
    return ids.length > 0 ? toProviderModels(ids) : toProviderModels(CLAUDE_MODELS.map((m) => m.id))
  } catch {
    return toProviderModels(CLAUDE_MODELS.map((m) => m.id))
  }
}

async function chat(credential: ProviderCredential, request: ChatRequest): Promise<Response> {
  const body = (request.body !== null && typeof request.body === 'object' && !Array.isArray(request.body)
    ? request.body as Record<string, unknown>
    : {}) as Record<string, unknown>
  const messages = Array.isArray(body['messages']) ? (body['messages'] as Array<Record<string, unknown>>) : []
  const { system, rest } = splitSystemMessages(messages)
  const anthropicMessages = toAnthropicMessages(rest)
  const toolsRaw = Array.isArray(body['tools']) ? (body['tools'] as Array<Record<string, unknown>>) : []
  const anthropicTools = toolsRaw.length > 0 ? toAnthropicTools(toolsRaw) : undefined
  const toolChoice = toAnthropicToolChoice(body['tool_choice'])
  const maxTokens = typeof body['max_tokens'] === 'number' && Number.isFinite(body['max_tokens'])
    ? Math.max(1, Math.floor(body['max_tokens'] as number))
    : 4096
  const payload: Record<string, unknown> = {
    model: request.model,
    max_tokens: maxTokens,
    messages: anthropicMessages,
    stream: true,
    ...(system !== undefined ? { system: [{ type: 'text', text: system }] } : {}),
    ...(typeof body['temperature'] === 'number' ? { temperature: body['temperature'] } : {}),
    ...(anthropicTools !== undefined ? { tools: anthropicTools } : {}),
    ...(toolChoice !== undefined && anthropicTools !== undefined ? { tool_choice: toolChoice } : {}),
  }
  let response: Response
  try {
    response = await fetch(`${CLAUDE_BASE_URL}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'x-api-key': credential.accessToken,
        'anthropic-version': CLAUDE_API_VERSION,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(CLAUDE_CHAT_TIMEOUT_MS)]),
    })
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw error
    throw new ProviderError({
      provider: CLAUDE_PROVIDER_ID,
      message: `Claude 请求失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  if (!response.ok) return response
  if (response.body === null) {
    throw new ProviderError({ provider: CLAUDE_PROVIDER_ID, httpStatus: response.status, message: 'Claude 返回 200 但没有响应体' })
  }
  // 网关层按客户端要求透传流式 / 聚合非流式：这里统一把 Anthropic SSE
  // 转成 OpenAI SSE（与其它家同款），网关的 streamResponse 再处理。
  const converted = anthropicSseToOpenAiSse(response.body, request.model)
  return new Response(converted, {
    status: response.status,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    },
  })
}

export const claudeProvider: Provider = {
  matchesShape(input) {
    if (input['provider'] === CLAUDE_PROVIDER_ID) return true
    // `sk-ant-` 是 Anthropic 独有的前缀，其它家没有，可作判别。
    const key = input['apiKey'] ?? input['api_key'] ?? input['key']
    return typeof key === 'string' && key.startsWith('sk-ant-')
  },
  // ⚠️ 没有 `bareStringPattern`：与其它直连家口径一致，走显式声明导入。
  id: CLAUDE_PROVIDER_ID,
  name: 'Claude',
  capabilities: {
    login: false,
    loginBlockedReason: 'Claude 官方没有本服务可发起的登录流程——请去 console.anthropic.com 建一个 API KEY 后粘贴导入。',
    listModels: true,
    chat: true,
    balance: false,
    checkin: false,
    checkinBlockedReason: 'Claude 官方 KEY 没有签到机制（按量计费，用多少扣多少）。',
  },
  parseCredential: parseClaudeCredential,
  listModels,
  chat,
  shouldRotate(status, _bodyText) {
    if (status === 401 || status === 403 || status === 429 || status === 402) return true
    return status >= 500
  },
}
