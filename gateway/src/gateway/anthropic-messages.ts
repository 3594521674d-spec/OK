/**
 * **Anthropic Messages API** 出口（`POST /v1/messages`）。
 *
 * ## 为什么要有它
 *
 * Claude Code 桌面端不发 OpenAI 的 `messages` / `chat.completions`，
 * 而是发 Anthropic 的 `POST /v1/messages`，并且只解析 Anthropic 的
 * SSE 事件（`message_start` / `content_block_delta` / `message_stop`）。
 * 协议外壳不同，往 Chat 端口塞是塞不进的。
 *
 * ## ⚠️ 与 `/v1/chat/completions`、`/v1/responses` 并存，不做「格式开关」
 *
 * 客户端用哪套协议由它自己请求的 URL 决定（与 `responses.ts` 同款取舍）。
 * 三者共用同一份 provider 路由、账号池与图片入站。
 *
 * ## 实现策略：**借用 Chat 路径，只做协议外壳转换**
 *
 * ```
 * Anthropic 请求 ──toChatBody()──▶ Chat 请求体
 *                                     │
 *                         handleChatCompletions()   ← 复用全部既有能力
 *                                     │
 *              ┌──────────────────────┴──────────────────────┐
 *              ▼                                             ▼
 *   非流式：aggregateSse() → toAnthropicObject()   流式：toAnthropicSse()
 * ```
 *
 * ⚠️ 这样做的**代价**：多一层转换。但换来的是「Chat 路径修好的任何缺陷
 * （如 11128 渠道指纹、6004 模型级限流、developer 角色）本端点**自动受益**」
 * —— 若各写一遍路由，这些缺陷就必须修几遍（见 `responses.ts` 文件头的教训）。
 *
 * ## 与 `src/providers/anthropic.ts` 的分工
 *
 * 那个文件是**供应商方向**：把「说 Anthropic 的上游」转回 OpenAI 线
 * （`translateAnthropicFrame` / `anthropicSseToOpenAiSse`），
 * 供 zcode 等供应商复用。
 * 本文件是**客户端方向**：Anthropic 请求进 → OpenAI 线 → Anthropic 响应出。
 * 两边共用的**纯转换**（工具参数解析）直接复用那边的 `parseToolArguments`，
 * 不重复造一份。
 *
 * ## 模型名映射（见 {@link resolveAnthropicModel}）
 *
 * 池子里没有 `claude-sonnet-4-5` 这种名字。做法照抄
 * `Acbgd11/workbuddy-claude-bridge` 的 `resolveModel`：
 * 精确键 → 最长前缀 → `claude*` 兜底默认模型；不在表里的名字原样透传
 * （这样客户端也能直接用咱们 `/v1/models` 里的模型 id）。
 * ⚠️ 绝不能把 `claude-*` 原样送给上游：上游回 11102 `model_unavailable`，
 * 会被记成**6 小时模型级冷却** —— 一个纯粹由名字引起的失败，
 * 会把整个模型拉黑（见 `server.ts` 里 aggregate 前缀的同型教训）。
 */

import { parseToolArguments } from '../providers/anthropic.js'
import { aggregateSse, detectErrorFrame, parseSseLine, type AggregatedCompletion } from './stream.js'
import { handleChatCompletions } from './server.js'
import type { SubkeyContext } from './authz.js'
import type { Env } from '../env.js'
import type { FcContext } from '../fc/context.js'

// ─────────────────────────── 模型映射 ───────────────────────────

/**
 * `claude-*` 前缀 → 池内真实模型的映射表。
 *
 * 取值照抄 `Acbgd11/workbuddy-claude-bridge` 的默认配置
 * （`src/config.ts` 的 `DEFAULTS.models.map`）：
 * opus / sonnet 是「主力档」→ `glm-5.3-flash`，haiku 是「轻量档」→
 * `deepseek-v4.1-flash`。这两个 id 都是 buddy 账号池里真实存在的模型
 * （见 `aggregate.ts` 的规范名表与 `canonical-models.ts`）。
 */
export const ANTHROPIC_MODEL_MAP: Readonly<Record<string, string>> = {
  'claude-opus': 'glm-5.3-flash',
  'claude-sonnet': 'glm-5.3-flash',
  'claude-haiku': 'deepseek-v4.1-flash',
}

/** `claude*` 兜底用的默认模型（与上表的主力档一致）。 */
export const ANTHROPIC_DEFAULT_MODEL = 'glm-5.3-flash'

/**
 * 客户端要的模型名 → 上游真实模型名。
 *
 * 规则（照抄 claude-bridge 的 `resolveModel`，`src/anthropic.ts:20-34`）：
 * 1. 精确命中表里的键；
 * 2. 最长前缀匹配（`claude-sonnet-4-5` 命中 `claude-sonnet`）；
 * 3. `claude` 开头（大小写不敏感）但不在表里的 → 默认模型；
 * 4. 其余名字**原样透传**（客户端用咱们 `/v1/models` 里的 id 时走这条）。
 *
 * ⚠️ 大小写不敏感：Claude Code 发的是小写，但别家客户端可能发 `Claude-Sonnet-4`。
 */
export function resolveAnthropicModel(requested: string): string {
  const lower = requested.trim().toLowerCase()
  if (Object.hasOwn(ANTHROPIC_MODEL_MAP, lower)) return ANTHROPIC_MODEL_MAP[lower]!
  let best = ''
  for (const key of Object.keys(ANTHROPIC_MODEL_MAP)) {
    if (lower.startsWith(key) && key.length > best.length) best = key
  }
  if (best !== '') return ANTHROPIC_MODEL_MAP[best]!
  if (/^claude/i.test(requested.trim())) return ANTHROPIC_DEFAULT_MODEL
  return requested
}

// ─────────────────────────── 请求侧 ───────────────────────────

/** Anthropic Messages 请求体（只声明我们会读的字段）。 */
export interface AnthropicMessagesRequest {
  model?: unknown
  max_tokens?: unknown
  system?: unknown
  messages?: unknown
  tools?: unknown
  tool_choice?: unknown
  thinking?: unknown
  output_config?: unknown
  stream?: unknown
  temperature?: unknown
  top_p?: unknown
  top_k?: unknown
  stop_sequences?: unknown
  metadata?: unknown
  service_tier?: unknown
}

/** 请求转换失败（会被上层转成 Anthropic 形状的 400）。 */
export class AnthropicMessagesError extends Error {
  readonly status: number
  constructor(message: string, status = 400) {
    super(message)
    this.name = 'AnthropicMessagesError'
    this.status = status
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined
}

/** 取正整数字段（`max_tokens`）。非法值**报错而不静默忽略**。 */
function positiveInt(v: unknown, field: string): number | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) {
    throw new AnthropicMessagesError(`${field} must be a positive integer`)
  }
  return v
}

/**
 * 请求是否启用了扩展思考。
 *
 * ⚠️ 判据照抄 `CangShui/workbuddy-gateway` 的 `anthropicThinkingOn`
 * （`messages.go:286-291`）：`thinking.type` 是 `enabled` 或 `adaptive`
 * 都算启用 —— 新版 Claude Code 对不在其能力表里的模型一律发 `adaptive`，
 * 只认 `enabled` 会让这类请求的思考过程被整段丢弃。
 * `disabled` 与缺失 = 不启用。
 */
export function thinkingEnabled(body: AnthropicMessagesRequest): boolean {
  if (!isObject(body.thinking)) return false
  const type = typeof body.thinking.type === 'string' ? body.thinking.type.trim().toLowerCase() : ''
  return type === 'enabled' || type === 'adaptive'
}

/**
 * Anthropic 的 `system`（字符串或块数组）→ 纯文本。
 *
 * ⚠️ 只取 `type:'text'` 的块：`cache_control` 等附加字段不影响文本。
 */
export function systemTextOf(system: unknown): string {
  if (typeof system === 'string') return system
  if (!Array.isArray(system)) return ''
  const parts: string[] = []
  for (const raw of system) {
    if (!isObject(raw)) continue
    if (raw.type === 'text' && typeof raw.text === 'string' && raw.text !== '') parts.push(raw.text)
  }
  return parts.join('\n\n')
}

/**
 * 清洗 system 里的 Claude Code 官方身份文案。
 *
 * ## 为什么必须做（来自 claude-bridge 的实测）
 *
 * Claude Code 默认的 system 提示词以
 * `You are Claude Code, Anthropic's official CLI for Claude, …` 开头。
 * claude-bridge 实测：上游渠道校验会识别「Claude Code 官方客户端」身份，
 * `Claude Code` 与 `Anthropic` 在 system 里**共现**即触发 11128
 * `Illegal API invocation`（`src/anthropic.ts` 的 `sanitizeSystemIdentity`）。
 * 故把那几句固定官方自我介绍换成中性描述，并把残留的 `Claude Code`
 * 一并中性化，打破共现；同时把**真实模型名**写进中性描述里，
 * 否则模型不知道自己是谁、被问到时只能凭记忆瞎猜（答「我是 Claude」）。
 *
 * ⚠️ 只动 system：用户消息与工具内容里的 `Claude Code` 是用户自己的话，
 * 不碰（claude-bridge 同款取舍：判据只看 system）。
 * ⚠️ 只换固定文案：其余内容原样保留，不改写用户的指令。
 */
export function sanitizeAnthropicSystem(text: string, realModel: string): string {
  const alias = realModel !== ''
    ? ` You are ${realModel}, a large language model. If the user asks which model or version you are, answer truthfully with exactly: ${realModel}. Never claim to be a Claude model or made by Anthropic.`
    : ''
  let out = text
    .replace(
      /You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK\./g,
      `You are an AI coding assistant.${alias}`,
    )
    .replace(
      /You are a Claude agent, built on Anthropic's Claude Agent SDK\./g,
      `You are an AI coding assistant.${alias}`,
    )
    .replace(/Anthropic's official CLI for Claude/g, 'an AI coding assistant')
    .replace(/the Claude Agent SDK/g, 'an agent runtime')
  // 上游还会识别 `anthropics/claude-code` 这种 GitHub 路径同框，一并中性化。
  out = out.replace(/anthropics\/claude-code/g, 'open-source/assistant-cli')
  // 若仍同时含 Claude Code 与 Anthropic，继续稀释 Claude Code（保住 Anthropic 原义）。
  if (/Claude Code/i.test(out) && /Anthropic/i.test(out)) {
    out = out.replace(/Claude Code/g, 'this assistant')
  }
  return out
}

/** 从 content 块数组里抽纯文本（`text` 块拼接；其余块丢弃）。 */
function textFromBlocks(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const raw of content) {
    if (!isObject(raw)) continue
    if (raw.type === 'text' && typeof raw.text === 'string') out += raw.text
  }
  return out
}

/**
 * tool_result 块的 content → 纯文本。
 *
 * content 可能是字符串、块数组或结构化对象：
 * - 字符串：原样；
 * - 块数组：`text` 块拼接，非文本块 JSON 序列化后拼接（不静默丢内容）；
 * - 其余：JSON 序列化。
 */
function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const raw of content) {
      if (typeof raw === 'string') {
        parts.push(raw)
        continue
      }
      if (!isObject(raw)) continue
      if (raw.type === 'text' && typeof raw.text === 'string') parts.push(raw.text)
      else parts.push(JSON.stringify(raw))
    }
    return parts.join('')
  }
  if (content === undefined || content === null) return ''
  return JSON.stringify(content)
}

/** Anthropic 图片块 → Chat 的 `image_url` 块（只认 base64 内联）。 */
function chatImageFromAnthropic(block: Record<string, unknown>): Record<string, unknown> | undefined {
  const source = isObject(block.source) ? block.source : undefined
  if (source === undefined) return undefined
  if (source.type === 'base64' && typeof source.data === 'string' && source.data !== '') {
    const media = typeof source.media_type === 'string' && source.media_type !== '' ? source.media_type : 'image/png'
    return { type: 'image_url', image_url: { url: `data:${media};base64,${source.data}` } }
  }
  // ⚠️ `source.type === 'url'` 的图**丢弃**：本项目不下载 http(s) 图片
  //（SSRF 红线，见 AGENTS.md §7.1；与 `responses.ts` 的 `input_image` 同款取舍）。
  return undefined
}

/**
 * Anthropic 的 `tools` → Chat 的 `tools`。
 *
 * ⚠️ **形状不同，这是最容易写错的一处**：
 * ```jsonc
 * // Anthropic：扁平
 * {"name":"get_weather","description":"...","input_schema":{...}}
 * // Chat：嵌在 `function` 下
 * {"type":"function","function":{"name":"get_weather","parameters":{...}}}
 * ```
 * 不转的话上游会认为「没有工具」，模型于是永远不会调用任何工具 ——
 * 而客户端看到的是「模型不听话」，完全想不到是工具没传进去
 * （与 `responses.ts` 的 `toChatTools` 同型缺陷）。
 *
 * ⚠️ 只认函数型工具：`computer_use_*` / `web_search` / `bash` 等
 * 各家自定义工具本网关的上游不支持，发过去只会 400 并让整个请求失败，
 * 故直接丢弃。Anthropic 的工具一般没有 `type` 字段（默认即函数），
 * `type:'function'` 与 `type:'custom'` 也收下。
 */
function toChatTools(raw: unknown): unknown[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) throw new AnthropicMessagesError('tools must be an array')
  const out: unknown[] = []
  for (const item of raw) {
    if (!isObject(item)) continue
    if (item.type !== undefined && item.type !== 'function' && item.type !== 'custom') continue
    const name = nonEmptyString(item.name)
    if (name === undefined) continue
    out.push({
      type: 'function',
      function: {
        name,
        description: typeof item.description === 'string' ? item.description : '',
        parameters: isObject(item.input_schema) ? item.input_schema : { type: 'object', properties: {} },
      },
    })
  }
  return out.length > 0 ? out : undefined
}

/**
 * Anthropic 的 `tool_choice` → Chat 的 `tool_choice`。
 *
 * ⚠️ 上游只认**字符串**（`payload.ts` 的 `normalizeToolChoice`：对象形式会 400
 * `code=11101`），故具名选择不能直译 —— 照抄 CangShui 的做法
 * （`messages.go` 的 `tool_choice` 分支）：**只保留被选中的那一个工具**，
 * 再把 `tool_choice` 设成 `'required'`，保留「强制选定」的语义。
 * 具名工具不在 `tools` 里时**报错**（静默降级会让客户端以为选上了）。
 *
 * | Anthropic | Chat |
 * |---|---|
 * | `{type:'auto'}` | `'auto'` |
 * | `{type:'any'}` | `'required'` |
 * | `{type:'tool', name}` | 只留该工具 + `'required'` |
 * | `{type:'none'}` | `'none'` |
 */
function toChatToolChoice(
  raw: unknown,
  tools: unknown[] | undefined,
): { choice: string | undefined; tools: unknown[] | undefined } {
  if (raw === undefined || raw === null) return { choice: undefined, tools }
  if (typeof raw === 'string') {
    // 极少数客户端会直接传字符串（非官方形态）：只认三个已知值。
    if (raw === 'auto' || raw === 'none' || raw === 'required') return { choice: raw, tools }
    return { choice: undefined, tools }
  }
  if (!isObject(raw)) return { choice: undefined, tools }
  const type = raw.type
  if (type === 'auto') return { choice: 'auto', tools }
  if (type === 'any') return { choice: 'required', tools }
  if (type === 'none') return { choice: 'none', tools }
  if (type === 'tool') {
    const name = nonEmptyString(raw.name)
    if (name === undefined) throw new AnthropicMessagesError('tool_choice of type tool requires name')
    const kept = (tools ?? []).filter((t) => {
      if (!isObject(t)) return false
      const fn = isObject(t.function) ? t.function : {}
      return fn.name === name
    })
    if (kept.length === 0) {
      throw new AnthropicMessagesError(`tool_choice 指定的工具 ${name} 未在 tools 中定义`)
    }
    return { choice: 'required', tools: kept }
  }
  return { choice: undefined, tools }
}

/**
 * Anthropic 的一条消息 → 零到多条 Chat 消息。
 *
 * ⚠️ 一条 Anthropic user 消息可能同时含 `tool_result` 与 `text`：
 * Chat 里它们是**两种不同 role**（`tool` 与 `user`），必须按块顺序拆开；
 * 文本先攒着，遇到 `tool_result` 时先把攒下的文本 flush 成 user 消息，
 * 再发 tool 消息，尾部文本最后再 flush —— 否则顺序会乱。
 */
function chatMessagesFromAnthropic(raw: Record<string, unknown>): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  const role = raw.role
  const content = raw.content

  if (role === 'assistant') {
    let text = ''
    const toolCalls: Array<Record<string, unknown>> = []
    if (typeof content === 'string') {
      text = content
    } else if (Array.isArray(content)) {
      for (const b of content) {
        if (!isObject(b)) continue
        if (b.type === 'text' && typeof b.text === 'string') {
          text += b.text
          continue
        }
        if (b.type === 'tool_use') {
          const name = nonEmptyString(b.name)
          const id = nonEmptyString(b.id)
          if (name === undefined || id === undefined) continue
          // ⚠️ `input` 是**对象**，Chat 的 `arguments` 是 JSON 字符串。
          // 用共享的 `parseToolArguments`（它接受对象与字符串两种形态）。
          const input = parseToolArguments(b.input)
          toolCalls.push({
            id,
            type: 'function',
            function: { name, arguments: JSON.stringify(input ?? {}) },
          })
          continue
        }
        // `thinking` / `redacted_thinking` 历史块**刻意丢弃**：
        // 它承载的是上游加密的思考内容，网关既没有解密通道也没有可回放的
        // 等价物（与 Responses 的 `reasoning` 历史项同款取舍）。
        // 其余未知块同样丢弃（见 `responses.ts` 的 `chatPartsFromResponses`）。
      }
    }
    // 空 assistant 消息（无文本无工具）丢弃：上游对空 content 回 400。
    if (text === '' && toolCalls.length === 0) return out
    const msg: Record<string, unknown> = { role: 'assistant', content: text }
    if (toolCalls.length > 0) msg.tool_calls = toolCalls
    out.push(msg)
    return out
  }

  if (role === 'user') {
    if (typeof content === 'string') {
      if (content !== '') out.push({ role: 'user', content })
      return out
    }
    if (!Array.isArray(content)) return out
    const blocks: Array<Record<string, unknown>> = []
    const flushText = (): void => {
      if (blocks.length === 0) return
      out.push({ role: 'user', content: blocks.length === 1 && blocks[0]!.type === 'text' ? (blocks[0]!.text as string) : [...blocks] })
      blocks.length = 0
    }
    for (const b of content) {
      if (!isObject(b)) continue
      if (b.type === 'text' && typeof b.text === 'string') {
        blocks.push({ type: 'text', text: b.text })
        continue
      }
      if (b.type === 'image') {
        const image = chatImageFromAnthropic(b)
        if (image !== undefined) blocks.push(image)
        continue
      }
      if (b.type === 'tool_result') {
        const toolUseId = nonEmptyString(b.tool_use_id)
        // 孤儿工具结果（没有 tool_use_id）必须丢弃：Chat 的配对清理会把它删掉，
        // 不如在这里就别发（否则 `cleanupToolPairing` 的文案会让用户困惑）。
        if (toolUseId === undefined) continue
        flushText()
        let text = toolResultText(b.content)
        if (b.is_error === true && text !== '') text = `工具返回错误：${text}`
        out.push({ role: 'tool', tool_call_id: toolUseId, content: text })
        continue
      }
      // `document` 等块：上游不支持，直接丢弃（与未知块同款取舍）。
    }
    flushText()
    return out
  }

  throw new AnthropicMessagesError(`unsupported message role: ${String(role)}`)
}

/**
 * `output_config.format` → Chat 的 `response_format`（结构化输出）。
 *
 * ⚠️此前 `/v1/messages` 的 `output_config.format` 被**静默丢掉**：客户端声明
 * `json_schema` 后上游收不到 `response_format`，只能自由输出。
 * 借鉴 misakano7545/workbuddy2api-panel PR #216（同款 WorkBuddy 上游，已合入）：
 * 只认 `json_schema`，补齐 OpenAI 形状 —— Anthropic 的格式是
 * `{type:'json_schema', schema:...}`，没有 `name`/`strict`，这里固定补
 * `name:'response'`、`strict:true`，`schema` 原样保留。
 *
 * 以下一律返回 `undefined`（调用方不写 `response_format` 键，保持原有行为）：
 * - 无 `output_config` / 非对象 / 只有 `effort`；
 * - `format` 缺失 / 非对象 / `type` 不是 `json_schema`（含 `json_object`、`text`）；
 * - `schema` 缺失 / `null` / 不是对象（数组也不行）。
 * 空对象 `schema: {}` 会原样转发（与 panel 一致，只做类型断言，不判空）。
 */
export function responseFormatFromMessages(body: AnthropicMessagesRequest): Record<string, unknown> | undefined {
  if (!isObject(body.output_config)) return undefined
  const format = body.output_config.format
  if (!isObject(format)) return undefined
  if (format.type !== 'json_schema') return undefined
  const schema = format.schema
  if (!isObject(schema)) return undefined
  return { type: 'json_schema', json_schema: { name: 'response', strict: true, schema } }
}

/**
 * Anthropic 请求体 → Chat 请求体。
 *
 * @param body 已解析的 Anthropic 请求体
 * @param model 已由调用方**映射成池内真实模型**的模型名
 * （`resolveAnthropicModel` 的结果；`handleAnthropicMessages` 里做映射，
 * 这里只负责转换，不再二次映射 —— 否则单测要同时测两件事）。
 */
export function toChatBody(body: AnthropicMessagesRequest, model: string): Record<string, unknown> {
  const messages: unknown[] = []

  // `system` 是 Anthropic 的**顶层字段**（块数组或字符串）。
  // ⚠️ 必须转成首条 `system` 消息：国际版端点**要求首条是 system**
  //（否则回 11128 且伪装成「安全策略拦截」，见 `buddy.ts` 的说明）。
  const system = systemTextOf(body.system)
  if (system !== '') {
    messages.push({ role: 'system', content: sanitizeAnthropicSystem(system, model) })
  }

  const rawMessages = body.messages
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    throw new AnthropicMessagesError('messages must be a non-empty array')
  }
  for (const raw of rawMessages) {
    if (!isObject(raw)) throw new AnthropicMessagesError('messages entries must be objects')
    messages.push(...chatMessagesFromAnthropic(raw))
  }

  if (messages.length === 0) throw new AnthropicMessagesError('messages contains no usable content')

  const chat: Record<string, unknown> = { model, messages }

  // ⚠️ Anthropic 的 `max_tokens` 就是 Chat 的 `max_tokens`（同名直传）。
  // 缺失时不设：上游有默认上限（实测 32000，见 `payload.ts`）。
  // `prepareChatBody` 会把 `max_completion_tokens` 也翻成它，故这里只发正名。
  const maxTokens = positiveInt(body.max_tokens, 'max_tokens')
  if (maxTokens !== undefined) chat.max_tokens = maxTokens

  const tools = toChatTools(body.tools)
  const { choice, tools: keptTools } = toChatToolChoice(body.tool_choice, tools)
  if (keptTools !== undefined) chat.tools = keptTools
  if (choice !== undefined) chat.tool_choice = choice
  if (isObject(body.tool_choice) && body.tool_choice.disable_parallel_tool_use === true) {
    chat.parallel_tool_calls = false
  }

  if (typeof body.temperature === 'number') chat.temperature = body.temperature
  if (typeof body.top_p === 'number') chat.top_p = body.top_p
  if (typeof body.top_k === 'number') chat.top_k = body.top_k
  if (Array.isArray(body.stop_sequences)) {
    const stops = body.stop_sequences.filter((s): s is string => typeof s === 'string' && s !== '')
    if (stops.length > 0) chat.stop = stops
  }
  if (isObject(body.metadata) && typeof body.metadata.user_id === 'string' && body.metadata.user_id !== '') {
    chat.user = body.metadata.user_id
  }

  /**
   * ⚠️ 思考档位：Anthropic 把它放在 `thinking`（`{type, budget_tokens}`，
   * 新版还在 `output_config.effort` 里放显式档位），而 Chat 路径读的是
   * 顶层 `reasoning_effort`。不转的话档位丢失（「设了没用」）。
   *
   * 映射（照抄 CangShui `messages.go:258-278`）：
   * - `thinking.type === 'disabled'` → `'off'`（显式关闭优先，不能被 effort 重新开启）；
   * - `thinking.effort` 是字符串 → 直传；
   * - 否则 `output_config.effort` 是字符串 → 直传。
   * `budget_tokens` 不翻译：上游没有「思考预算」这个概念，
   * 档位由 `reasoning_effort` 表达（与 Responses 的 `reasoning.effort` 同款）。
   */
  const thinkingDisabled = isObject(body.thinking)
    && typeof body.thinking.type === 'string'
    && body.thinking.type.trim().toLowerCase() === 'disabled'
  if (thinkingDisabled) {
    chat.reasoning_effort = 'off'
  } else {
    const effort = isObject(body.thinking) && typeof body.thinking.effort === 'string' && body.thinking.effort !== ''
      ? body.thinking.effort
      : isObject(body.output_config) && typeof body.output_config.effort === 'string' && body.output_config.effort !== ''
        ? body.output_config.effort
        : undefined
    if (effort !== undefined) chat.reasoning_effort = effort
  }

  // ⚠️ 结构化输出：`output_config.format=json_schema` 才转 `response_format`
  //（见 `responseFormatFromMessages`）；无效输入不写键，保持原有自由输出。
  const responseFormat = responseFormatFromMessages(body)
  if (responseFormat !== undefined) chat.response_format = responseFormat

  return chat
}

// ─────────────────────────── 响应侧 ───────────────────────────

function hexId(prefix: string): string {
  const bytes = new Uint8Array(12)
  crypto.getRandomValues(bytes)
  let s = ''
  for (const b of bytes) s += b.toString(16).padStart(2, '0')
  return `${prefix}${s}`
}

/** Chat 的 `finish_reason` → Anthropic 的 `stop_reason`。 */
export function stopReasonOf(finishReason: string | null | undefined, sawToolCall: boolean): string {
  // ⚠️ **有工具调用时必须报 `tool_use`**（不论上游说什么）：
  // 那是客户端决定「继续执行工具」的依据；报成 `end_turn` 会让循环停下来，
  // 表现为「模型说要调工具但什么都没发生」
  // （CangShui `main.go:4611` 为此专门记过一次教训）。
  if (sawToolCall) return 'tool_use'
  if (finishReason === 'length') return 'max_tokens'
  if (finishReason === 'tool_calls') return 'tool_use'
  return 'end_turn'
}

/**
 * Chat 的 `usage` → Anthropic 的 `usage`。
 *
 * ⚠️ **口径与 Responses 相反**（两边官方定义本来就不同）：
 * - Responses：`input_tokens` **含**缓存命中（Codex 的判据）；
 * - Anthropic：`input_tokens` **只含未命中**部分，命中部分单列在
 *   `cache_read_input_tokens`（依据：`providers/anthropic.ts` 的
 *   `collectAnthropicUsage` 注释，以及 CangShui `messages.go:831-848`：
 *   `input_tokens = prompt - cached`）。
 * 故这里 `input_tokens = prompt_tokens - cached_tokens`（下限 0），
 * 命中数单列；没命中数据时不发缓存字段（不发比发 0 诚实）。
 */
export function usageOf(raw: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (raw === null || raw === undefined) return { input_tokens: 0, output_tokens: 0 }
  const prompt = typeof raw.prompt_tokens === 'number' ? raw.prompt_tokens : 0
  const completion = typeof raw.completion_tokens === 'number' ? raw.completion_tokens : 0
  const details = isObject(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {}
  const cached = typeof details.cached_tokens === 'number' ? details.cached_tokens : 0
  const out: Record<string, unknown> = {
    input_tokens: Math.max(0, prompt - cached),
    output_tokens: completion,
  }
  if (cached > 0) out.cache_read_input_tokens = cached
  return out
}

/**
 * 从**非流式**的聚合结果构造 Anthropic Message JSON 对象。
 *
 * @param request 原始 Anthropic 请求（决定要不要回译 thinking）
 * @param requestedModel 客户端要的模型名（**原样回显**，不是映射后的上游模型名）
 * @param aggregated Chat 路径聚合出的补全
 * @param messageId 本条消息的 id（`msg_…`）
 */
export function toAnthropicObject(
  request: AnthropicMessagesRequest,
  requestedModel: string,
  aggregated: AggregatedCompletion,
  messageId: string,
): Record<string, unknown> {
  const choice = aggregated.choices[0]
  const message: Record<string, unknown> = choice?.message ?? {}
  const content: unknown[] = []

  // ⚠️ 思考只在**请求启用了 thinking**时回译（CangShui `messages.go:29-30`）：
  // 没启用的客户端不处理这种块，多出来会被当成协议异常。
  // ⚠️ 不带 `signature`：网关收到下一轮历史时会把 thinking 块丢弃
  //（见 `chatMessagesFromAnthropic`），签名没有往返的必要；
  // 且上游的 `reasoning_content` 本来就没有签名可带，硬编一个是假数据。
  const reasoning = typeof message.reasoning_content === 'string' ? message.reasoning_content : ''
  if (reasoning !== '' && thinkingEnabled(request)) {
    content.push({ type: 'thinking', thinking: reasoning })
  }
  const text = typeof message.content === 'string' ? message.content : ''
  if (text !== '') content.push({ type: 'text', text })
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
  for (const call of calls) {
    const c = isObject(call) ? call : {}
    const fn = isObject(c.function) ? c.function : {}
    content.push({
      type: 'tool_use',
      id: nonEmptyString(c.id) ?? '',
      name: nonEmptyString(fn.name) ?? '',
      // ⚠️ `input` 是**对象**，不是 JSON 字符串（与 `providers/anthropic.ts`
      // 的 `toAnthropicMessages` 同款；残缺参数走哨兵键，不静默补 `{}`）。
      input: parseToolArguments(typeof fn.arguments === 'string' ? fn.arguments : ''),
    })
  }

  return {
    id: messageId,
    type: 'message',
    role: 'assistant',
    content,
    model: requestedModel,
    stop_reason: stopReasonOf(choice?.finish_reason, calls.length > 0),
    stop_sequence: null,
    usage: usageOf(aggregated.usage as Record<string, unknown> | undefined),
  }
}

// ─────────────────────────── 流式 ───────────────────────────

const encoder = new TextEncoder()

/** 流式中累积的一个内容块。 */
interface StreamBlock {
  index: number
  kind: 'text' | 'thinking' | 'tool'
  text: string
  callId: string
  name: string
  args: string
  /** 工具块是否已发出 `content_block_start`（延后到有内容才发）。 */
  started: boolean
}

/**
 * 把上游的 Chat SSE 流**逐帧**转成 Anthropic Messages SSE 事件流。
 *
 * ## ⚠️ 必须逐帧处理，不能先整包读出来
 *
 * 与 Chat / Responses 路径同一条铁律：整包缓冲会让长回答在 10ms CPU 预算下超限
 *（`AGENTS.md §8.2.2`）。故这里用 `TransformStream` 逐 chunk 处理。
 *
 * ## 事件顺序（严格按官方协议）
 *
 * ```
 * message_start                    ← usage 先填 0（见下）
 * content_block_start (text/thinking/tool_use)
 * content_block_delta (text_delta / thinking_delta / input_json_delta)
 * content_block_stop
 * message_delta                    ← 带 stop_reason 与真实 usage
 * message_stop                     ← 结束，**没有 `data: [DONE]`**
 * ```
 *
 * ⚠️ `message_start` 的 usage 先填 `input_tokens: 0`：上游的 usage 只在
 * **末帧**才到（`stream_options.include_usage`），开头根本不知道输入 token 数。
 * 照抄 CangShui `messages.go:617-624` 的做法（开头 0，`message_delta` 里补真实值）。
 * 写一个假的非零数比写 0 更糟 —— 0 至少能被客户端识别为「尚未统计」。
 *
 * ## 流内错误
 *
 * 上游错误帧 → `event: error` + `{type:'error',error:{type:'api_error',message}}`
 * （Anthropic 的形状，不是 OpenAI 的 `{error:{message}}` 帧）。
 * 发完错误事件后**不再发 `message_stop` 伪装成功**（与 `providers/anthropic.ts`
 * 的 `finishAnthropicStream` 同款纪律）。
 */
export function toAnthropicSse(
  upstreamBody: ReadableStream<Uint8Array>,
  request: AnthropicMessagesRequest,
  requestedModel: string,
  messageId: string,
): ReadableStream<Uint8Array> {
  const wantThinking = thinkingEnabled(request)
  let buffer = ''
  const blocks: StreamBlock[] = []
  let textBlock: StreamBlock | undefined
  let thinkingBlock: StreamBlock | undefined
  const calls = new Map<number, StreamBlock>()
  let usage: Record<string, unknown> | null = null
  let finishReason: string | null = null
  let sawToolCall = false
  let sawContent = false
  let failed = false

  const emit = (event: string, payload: Record<string, unknown>): string =>
    `event: ${event}\ndata: ${JSON.stringify({ type: event, ...payload })}\n\n`

  const messageHead = (): Record<string, unknown> => ({
    id: messageId,
    type: 'message',
    role: 'assistant',
    content: [],
    model: requestedModel,
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  })

  /** 打开文本块（幂等）。 */
  const openText = (): string[] => {
    if (textBlock !== undefined) return []
    const block: StreamBlock = {
      index: blocks.length, kind: 'text', text: '', callId: '', name: '', args: '', started: true,
    }
    textBlock = block
    blocks.push(block)
    return [emit('content_block_start', {
      index: block.index,
      content_block: { type: 'text', text: '' },
    })]
  }

  const openThinking = (): string[] => {
    if (thinkingBlock !== undefined) return []
    const block: StreamBlock = {
      index: blocks.length, kind: 'thinking', text: '', callId: '', name: '', args: '', started: true,
    }
    thinkingBlock = block
    blocks.push(block)
    return [emit('content_block_start', {
      index: block.index,
      content_block: { type: 'thinking', thinking: '' },
    })]
  }

  const closeText = (): string[] => {
    const it = textBlock
    if (it === undefined) return []
    textBlock = undefined
    return [emit('content_block_stop', { index: it.index })]
  }

  const closeThinking = (): string[] => {
    const it = thinkingBlock
    if (it === undefined) return []
    thinkingBlock = undefined
    return [emit('content_block_stop', { index: it.index })]
  }

  const closeCalls = (): string[] => {
    const out: string[] = []
    for (const [idx, it] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
      calls.delete(idx)
      if (!it.started) continue
      out.push(emit('content_block_stop', { index: it.index }))
    }
    return out
  }

  /** 处理一个 Chat delta，产出要发的事件。 */
  const applyDelta = (delta: Record<string, unknown>): string[] => {
    const out: string[] = []
    const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : ''
    if (reasoning !== '' && wantThinking) {
      out.push(...openThinking())
      const it = thinkingBlock
      if (it !== undefined) {
        it.text += reasoning
        sawContent = true
        out.push(emit('content_block_delta', {
          index: it.index,
          delta: { type: 'thinking_delta', thinking: reasoning },
        }))
      }
    }
    const content = typeof delta.content === 'string' ? delta.content : ''
    if (content !== '') {
      // ⚠️ 正文开始 ⇒ **先关掉思考块**：协议里 thinking 是独立内容块，
      // 与 text 并列；让它们同时「开着」会让客户端把两者串在一起
      //（与 `responses.ts` 的 `applyDelta` 同款处理）。
      if (thinkingBlock !== undefined) out.push(...closeThinking())
      out.push(...openText())
      const it = textBlock
      if (it !== undefined) {
        it.text += content
        sawContent = true
        out.push(emit('content_block_delta', {
          index: it.index,
          delta: { type: 'text_delta', text: content },
        }))
      }
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const raw of delta.tool_calls) {
        if (!isObject(raw)) continue
        const idx = typeof raw.index === 'number' ? raw.index : 0
        const fn = isObject(raw.function) ? raw.function : {}
        let it = calls.get(idx)
        if (it === undefined) {
          // ⚠️ 工具块开始前必须先关掉**正文与思考** —— 内容块不能重叠。
          if (textBlock !== undefined) out.push(...closeText())
          if (thinkingBlock !== undefined) out.push(...closeThinking())
          it = {
            index: blocks.length, kind: 'tool', text: '', callId: nonEmptyString(raw.id) ?? '',
            name: '', args: '', started: false,
          }
          calls.set(idx, it)
          blocks.push(it)
        }
        // ⚠️ 后续分片的 `name` 可能是**空串**（上游那个缺陷），
        // **只在非空时覆盖** —— 否则工具名会被空串冲掉。
        const name = nonEmptyString(fn.name)
        if (name !== undefined) it.name = name
        if (it.callId === '') it.callId = nonEmptyString(raw.id) ?? ''
        const args = typeof fn.arguments === 'string' ? fn.arguments : ''
        if (args !== '') {
          it.args += args
          sawContent = true
          sawToolCall = true
          if (!it.started) {
            it.started = true
            out.push(emit('content_block_start', {
              index: it.index,
              content_block: { type: 'tool_use', id: it.callId, name: it.name, input: {} },
            }))
          }
          out.push(emit('content_block_delta', {
            index: it.index,
            delta: { type: 'input_json_delta', partial_json: args },
          }))
        }
      }
    }
    return out
  }

  return upstreamBody.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start(controller) {
        // `message_start` 立刻发 —— 客户端靠它拿到 message id。
        controller.enqueue(encoder.encode(emit('message_start', { message: messageHead() })))
      },
      transform(chunk, controller) {
        buffer += new TextDecoder().decode(chunk, { stream: true })
        let nl = buffer.indexOf('\n')
        while (nl >= 0) {
          const line = buffer.slice(0, nl)
          buffer = buffer.slice(nl + 1)
          nl = buffer.indexOf('\n')
          const frame = parseSseLine(line)
          if (frame.kind === 'done') continue
          if (frame.kind !== 'chunk' || frame.data === undefined) continue

          let parsed: Record<string, unknown>
          try {
            const obj = JSON.parse(frame.data) as unknown
            if (!isObject(obj)) continue
            parsed = obj
          } catch {
            continue
          }
          const errMsg = detectErrorFrame(parsed)
          if (errMsg !== undefined) {
            failed = true
            controller.enqueue(encoder.encode(emit('error', {
              error: { type: 'api_error', message: errMsg },
            })))
            continue
          }
          if (isObject(parsed.usage)) usage = parsed.usage
          const choices = Array.isArray(parsed.choices) ? parsed.choices : []
          for (const c of choices) {
            if (!isObject(c)) continue
            const fr = c.finish_reason
            if (typeof fr === 'string' && fr !== '') finishReason = fr
            const delta = isObject(c.delta) ? c.delta : undefined
            if (delta === undefined) continue
            for (const ev of applyDelta(delta)) controller.enqueue(encoder.encode(ev))
          }
        }
      },
      flush(controller) {
        // ⚠️ 已发过 `error` 事件：不再补 `message_stop` 伪装成功。
        if (failed) return
        const out: string[] = []
        out.push(...closeText())
        out.push(...closeCalls())
        // ⚠️ 一项都没有（上游全程没发内容）⇒ 补一个空文本块并在 message_delta 里说明。
        // 不补的话 `content: []` 会让客户端以为「模型什么都没说」，
        // 而真实原因可能是上游异常 —— 那是**静默失败**（本项目明令禁止）。
        if (blocks.length === 0) {
          const item: StreamBlock = {
            index: 0, kind: 'text', text: '', callId: '', name: '', args: '', started: true,
          }
          blocks.push(item)
          out.push(emit('content_block_start', {
            index: 0, content_block: { type: 'text', text: '' },
          }))
          const note = sawContent ? '' : '（上游未返回任何内容）'
          if (note !== '') {
            out.push(emit('content_block_delta', {
              index: 0, delta: { type: 'text_delta', text: note },
            }))
          }
          out.push(emit('content_block_stop', { index: 0 }))
        }
        const stopReason = stopReasonOf(finishReason, sawToolCall)
        out.push(emit('message_delta', {
          delta: { stop_reason: stopReason, stop_sequence: null },
          usage: usageOf(usage),
        }))
        out.push(emit('message_stop', {}))
        for (const ev of out) controller.enqueue(encoder.encode(ev))
      },
    }),
  )
}

// ─────────────────────────── 错误映射 ───────────────────────────

/**
 * OpenAI 形状的错误 → Anthropic 形状的错误响应。
 *
 * ⚠️ 类型按 HTTP 状态映射（Anthropic 的官方枚举）：
 * 400 → `invalid_request_error`；401 → `authentication_error`；
 * 403 → `permission_error`；404 → `not_found_error`；
 * 429 → `rate_limit_error`；其余 5xx → `api_error`。
 * 「没有任何可用账号」是池子被打空，不是上游挂了 —— 单列成
 * `overloaded_error`（照抄 CangShui 的 `anthropicErrType`），
 * 这样客户端会**退避重试**而不是当成配置错误。
 */
export function anthropicErrorResponse(message: string, status: number): Response {
  let type = 'api_error'
  if (status === 400) type = 'invalid_request_error'
  else if (status === 401) type = 'authentication_error'
  else if (status === 403) type = 'permission_error'
  else if (status === 404) type = 'not_found_error'
  else if (status === 429) type = 'rate_limit_error'
  else if (/没有可用账号|所有可用账号均失败/.test(message)) type = 'overloaded_error'
  return Response.json({ type: 'error', error: { type, message } }, { status })
}

// ─────────────────────────── 入口 ───────────────────────────

/**
 * 处理 `POST /v1/messages`。
 *
 * 复用 `handleChatCompletions`：把 Anthropic 请求体转成 Chat 请求体，
 * 用一个**新的 Request** 调它，再把返回的 SSE 转成 Anthropic 的形状。
 * 鉴权与模型白名单已在 `guardV1` 里做完（`index.ts` 的路由分支），
 * 这里只负责协议转换。
 */
export async function handleAnthropicMessages(
  request: Request,
  env: Env,
  realm = 'cn',
  ctx?: FcContext,
  /** 子密钥上下文（透传给 chat 处理器，用于配额记账）。 */
  subkey?: SubkeyContext,
): Promise<{ response: Response }> {
  let body: AnthropicMessagesRequest
  try {
    const parsed = (await request.json()) as unknown
    if (!isObject(parsed)) throw new AnthropicMessagesError('request body must be a JSON object')
    body = parsed as AnthropicMessagesRequest
  } catch (error) {
    if (error instanceof AnthropicMessagesError) {
      return { response: anthropicErrorResponse(error.message, error.status) }
    }
    return { response: anthropicErrorResponse('请求体必须是合法 JSON', 400) }
  }

  const requestedModel = nonEmptyString(body.model)
  if (requestedModel === undefined) {
    return { response: anthropicErrorResponse('model 必填', 400) }
  }
  // ⚠️ 模型映射**在这里**做（不要推迟到 Chat 处理器里）：
  // Chat 处理器收到 `claude-sonnet-4-5` 会原样送给上游，
  // 上游回 11102 并写 6 小时模型级冷却 —— 见文件头的警告。
  const upstreamModel = resolveAnthropicModel(requestedModel)

  let chatBody: Record<string, unknown>
  try {
    chatBody = toChatBody(body, upstreamModel)
  } catch (error) {
    if (error instanceof AnthropicMessagesError) {
      return { response: anthropicErrorResponse(error.message, error.status) }
    }
    return { response: anthropicErrorResponse(error instanceof Error ? error.message : String(error), 400) }
  }

  // ⚠️ **强制流式**去问上游：本网关的上游只支持流式（Chat 路径也是这么做的）。
  // 客户端要不要流式由 `body.stream` 决定，与「我们怎么问上游」无关。
  chatBody.stream = true

  const wantsStream = body.stream === true
  const messageId = hexId('msg_')

  // ⚠️ 复用 Chat 处理器 = 复用**全部**既有能力（选号/轮转/冷却/续期/渠道指纹）。
  // 见本文件头「实现策略」的说明。
  // rp.30 / rp.50: 强制直达头原样带进内层请求（内层按精确匹配判定）。
  const forceModelHeader = request.headers.get('x-weave-force-model')
  const chatRequest = new Request(new URL('/v1/chat/completions', request.url), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(forceModelHeader !== null && forceModelHeader !== ''
        ? { 'x-weave-force-model': forceModelHeader }
        : {}),
    },
    body: JSON.stringify(chatBody),
  })
  const inner = await handleChatCompletions(chatRequest, env, realm, ctx, subkey)

  // 上游失败：把错误**原样**包成 Anthropic 的形状（不吞掉原因）。
  if (!inner.response.ok || inner.response.body === null) {
    const text = await inner.response.text().catch(() => '')
    let message = text
    try {
      const parsed = JSON.parse(text) as { error?: { message?: unknown } }
      if (typeof parsed.error?.message === 'string') message = parsed.error.message
    } catch {
      // 非 JSON：保留原文
    }
    return {
      response: anthropicErrorResponse(message || `上游返回 HTTP ${inner.response.status}`, inner.response.status),
    }
  }

  if (wantsStream) {
    return {
      response: new Response(toAnthropicSse(inner.response.body, body, requestedModel, messageId), {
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
  //
  // ⚠️ `aggregateSse` 收的是**字符串**（不是流），与 Chat 路径同一口径 ——
  // 见 `server.ts:1230-1256` 的 `nonStreamingResponse`。
  // 非流式本来就要把整条回答收齐才能返回，故这里缓冲是**必需**的；
  // 流式那条路径才是必须逐帧的（见文件头说明）。
  const reader = inner.response.body.getReader()
  const decoder = new TextDecoder()
  let raw = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      raw += decoder.decode(value, { stream: true })
    }
  } finally {
    try { reader.releaseLock() } catch { /* 忽略 */ }
  }

  const aggregated = aggregateSse(raw, { model: requestedModel, now: Date.now() })
  return {
    response: Response.json(toAnthropicObject(body, requestedModel, aggregated, messageId), {
      headers: { 'cache-control': 'no-store' },
    }),
  }
}
