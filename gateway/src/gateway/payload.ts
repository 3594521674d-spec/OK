/**
 * 出站请求体准备（**纯函数**）。
 *
 * ## 为什么需要这一层
 *
 * OpenAI 客户端发的请求体**不能原样**转给 WorkBuddy 上游，有四处硬性差异
 * （逐条来自 Go 侧实测，AGENTS.md §6）：
 *
 * | 差异 | 后果（若不处理） |
 * |---|---|
 * | 上游**只认 `max_tokens`**，不认 `max_completion_tokens` | 别名被忽略 → 回落默认输出上限（实测 32000）→ **长流被截断** |
 * | 上游要求 **`stream: true`** | 非流式请求被上游按流式处理不当 |
 * | `tool_choice` 只认**字符串** | 对象形式 → **400 code=11101** |
 * | `stream_options.include_usage` 缺省需补 | 末帧不返回 usage → 用量统计恒为 0 |
 *
 * ## 分层纪律
 *
 * 纯函数、无网络、无存储 —— 上游改判据时**只改这个文件**，网关逻辑不动。
 */

/** 需要翻译的字段名（OpenAI 新字段 → 上游认的旧字段）。 */
export function translateMaxCompletionTokens(body: Record<string, unknown>): void {
  const alias = body.max_completion_tokens
  delete body.max_completion_tokens

  // ⚠️ 显式 max_tokens 优先：别名只删不译（避免把别名值覆盖掉用户显式给的值）
  if (body.max_tokens !== undefined) return

  // 只有正整数才翻译。0/null 是「未设置」语义，负数是非法值 —— 都不该变成 max_tokens
  if (typeof alias === 'number' && Number.isSafeInteger(alias) && alias > 0) {
    body.max_tokens = alias
  }
}

/**
 * 归一化 `tool_choice`：上游该字段是 **string**，对象形式会 400 `code=11101`。
 *
 * - `'auto'` / `'none'` / `'required'` → 原样透传；
 * - 对象形式（`{type:'function', function:{name}}`）→ 降级为 `'auto'`（**不是**报错：
 *   降级能让请求成功，报错会让整个对话失败。而具名选择在多数客户端里只影响
 *   偏好，不影响正确性）；
 * - 其他未知形态 → 删除该字段（缺省即 `auto`）。
 */
export function normalizeToolChoice(body: Record<string, unknown>): void {
  const choice = body.tool_choice
  if (choice === undefined) return

  if (typeof choice === 'string') {
    if (choice === 'auto' || choice === 'none' || choice === 'required') return
    // 未知字符串：删掉（缺省即 auto），比传给上游被拒好
    delete body.tool_choice
    return
  }

  // 对象形式（含具名函数）：降级为 auto
  delete body.tool_choice
  body.tool_choice = 'auto'
}

/**
 * 补齐 `stream_options.include_usage`。
 *
 * 只有**显式没带**时才补：用户显式设了 `include_usage: false` 就尊重它。
 */
export function ensureStreamOptions(body: Record<string, unknown>): void {
  if (body.stream_options !== undefined) return
  body.stream_options = { include_usage: true }
}

/**
 * 工具配对清理：剔除「孤儿」`tool` 消息与不完整的 `tool_calls`。
 *
 * ## 为什么必须做（Go 侧 `tool_pairing.go` 记录的严重缺陷）
 *
 * OpenAI 规范要求每个 `role:'tool'` 消息都有一个**前序** assistant 消息里的
 * `tool_calls` 与之配对（靠 `tool_call_id`）。
 *
 * 若配对不完整，上游会**对之后每条消息都返 400** ——
 * 也就是整条会话报废，且错误信息不指出是哪个字段。
 *
 * 客户端在中断/重试/切模型时很容易产生孤儿 tool 消息，故必须先行清理。
 *
 * @returns 清理后的消息数组（无改动时返回原数组）
 */
export function cleanupToolPairing(messages: unknown[]): unknown[] {
  // 第一遍：收集所有 assistant 消息声明的 tool_call id
  const declared = new Set<string>()
  for (const raw of messages) {
    if (raw === null || typeof raw !== 'object') continue
    const msg = raw as Record<string, unknown>
    if (msg.role !== 'assistant') continue
    const calls = msg.tool_calls
    if (!Array.isArray(calls)) continue
    for (const call of calls) {
      if (call === null || typeof call !== 'object') continue
      const id = (call as Record<string, unknown>).id
      if (typeof id === 'string' && id !== '') declared.add(id)
    }
  }

  const out: unknown[] = []
  let changed = false

  for (const raw of messages) {
    if (raw === null || typeof raw !== 'object') {
      out.push(raw)
      continue
    }
    const msg = raw as Record<string, unknown>

    // ⚠️ **丢弃 `role: 'developer'` 消息**（实测缺陷，用户报两处 11128）。
    //
    // ## 为什么必须丢
    //
    // OpenAI 的**新**规范引入了 `developer` 角色，而**上游只认**
    // `system` / `user` / `assistant` / `tool`。
    // 实测：pi（`pi-coding-agent`）把系统提示词放在
    // `{role:'developer', content:'You are an expert coding assistant…'}` 里，
    // 我们原样转发 ⇒ 上游判定「首条不是 system」⇒ 国际版回
    // `11128 Illegal API invocation from an unapproved channel`
    //（而 `displayMsg` 把它**伪装成「安全策略拦截」**，极易误判成账号被封）。
    //
    // ## 为什么是「丢弃」而不是「改名为 system」
    //
    // 参考实现（`deepseek-harness-codearts/src/message-shape.ts:99,125`）的做法
    // 就是**丢弃**，理由写得明确：
    // > `role:'developer'` 只承载工具增删元数据（`tool-addition` / `tool-removal`），
    // > 不是对话内容。
    //
    // ⚠️ 而 pi 那条 developer **确实承载了系统提示词**，丢掉会让模型失去行为约束。
    // 故这里比参考实现**多做一步**：内容非空时**降级为 `system`**（保住语义），
    // 只有空内容才真正丢弃。这样两种来源（元数据 / 真提示词）都得到正确处理。
    if (msg.role === 'developer') {
      const content = msg.content
      const text = typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.map((b) => {
              const o = b as Record<string, unknown> | null
              return o !== null && typeof o === 'object' && typeof o.text === 'string' ? o.text : ''
            }).join('')
          : ''
      changed = true
      if (text.trim() === '') continue // 纯元数据 ⇒ 丢弃
      // 有真实内容 ⇒ 降级为 system（保住提示词语义）
      out.push({ role: 'system', content: msg.content })
      continue
    }

    // 剔除孤儿 tool 消息（tool_call_id 未被子集声明）
    if (msg.role === 'tool') {
      const id = msg.tool_call_id
      if (typeof id !== 'string' || id === '' || !declared.has(id)) {
        changed = true
        continue // 丢弃
      }
    }

    // 剔除 assistant 消息里**名字为空**的 tool_call（Go 侧记录过它跨 provider 传染）
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      const kept = (msg.tool_calls as unknown[]).filter((call) => {
        if (call === null || typeof call !== 'object') return false
        const c = call as Record<string, unknown>
        const fn = c.function
        if (fn === null || typeof fn !== 'object') return false
        const name = (fn as Record<string, unknown>).name
        // ⚠️ 名称为空的 tool_call 会让整条会话报废（上游报 11133 且不指出字段）
        return typeof name === 'string' && name !== ''
      })
      if (kept.length !== msg.tool_calls.length) {
        changed = true
        if (kept.length === 0) {
          delete msg.tool_calls
        } else {
          msg.tool_calls = kept
        }
      }
    }

    out.push(msg)
  }

  return changed ? out : messages
}

/**
 * 空文本段补位：上游对 content 里每个 `type:'text'` 段做长度校验，`text` 为 `''`、
 * `null` 或缺失时回 `400 / 11151「a message has empty content」`，且这条历史每一轮
 * 都会重放，会话就此退役（M-strange/workbuddy2api-hub v2.2.0 合并的上游修复，
 * `build_upstream_body()` 后的 `guard_empty_text_parts()`）。
 *
 * 触发点不只是客户端真的发了 parts 数组：上游会把**字符串** content 里以 `[` 开头
 * 的 JSON 数组当 parts 解析，于是工具结果里常见的表单 / 按钮抓取
 * （`[{"type":"text","text":""}]`）被当成一个空文本段。
 *
 * 做法（照对方实现）：真实 parts 列表与被嗅探的字符串数组里的空 text 段填成一个
 * 空格（上游只校验长度非零，模型看不到任何内容）；未知 type、非数组 JSON、纯文本
 * 与 `text` 非空的部分逐字节不变，两次执行结果相同。
 *
 * ⚠️ 只处理 parts 形态：纯字符串 content `""` 不动（带 tool_calls 的 assistant
 * 消息常带空 content，实测上游放行；动它反而可能改坏配对）。
 */
export function guardEmptyTextParts(messages: unknown[]): unknown[] {
  let changed = false
  const out: unknown[] = []

  for (const raw of messages) {
    if (raw === null || typeof raw !== 'object') {
      out.push(raw)
      continue
    }
    const msg = raw as Record<string, unknown>
    const content = msg.content

    if (Array.isArray(content)) {
      const fixed = fillEmptyTextParts(content)
      if (fixed !== content) {
        changed = true
        out.push({ ...msg, content: fixed })
        continue
      }
      out.push(msg)
      continue
    }

    // 上游会把以 `[` 开头的字符串 content 当 parts 数组解析 —— 先嗅探再补位。
    if (typeof content === 'string' && content.trimStart().startsWith('[')) {
      let parsed: unknown
      try {
        parsed = JSON.parse(content.trim())
      } catch {
        out.push(msg)
        continue
      }
      if (!Array.isArray(parsed)) {
        out.push(msg)
        continue
      }
      const fixed = fillEmptyTextParts(parsed)
      if (fixed !== parsed) {
        changed = true
        out.push({ ...msg, content: JSON.stringify(fixed) })
        continue
      }
    }

    out.push(msg)
  }

  return changed ? out : messages
}

/** parts 列表里的空 text 段填一个空格；无改动时返回原数组。 */
function fillEmptyTextParts(parts: unknown[]): unknown[] {
  let changed = false
  const out = parts.map((part) => {
    if (part === null || typeof part !== 'object') return part
    const p = part as Record<string, unknown>
    if (p.type !== 'text') return part
    if (typeof p.text === 'string' && p.text !== '') return part
    changed = true
    return { ...p, text: ' ' }
  })
  return changed ? out : parts
}

/** 准备结果。 */
export interface PrepareResult {
  body: string
  /** 做过的改写（供日志与排查）。 */
  applied: string[]
}

/**
 * 完整准备管线。
 *
 * ⚠️ 顺序即语义：先翻译字段名（影响后续判断），再清理工具配对
 * （配对错误会让整个请求失败，必须最先修好内容）。
 */
/**
 * 请求里**是否带图片**（纯函数）。
 *
 * ## 为什么需要它
 *
 * 用户报「为什么自动 DeepSeek 模型不支持图像识别」。查下来：
 * 渠道 `codearts` 的 DeepSeek **确实不支持图片**，而聚合目录此前用
 * 「全部候选都支持才算支持」的保守口径 ⇒ 整个规范名被标成不支持。
 *
 * ⚠️ 单纯把口径改成「任一支持」是**错的** —— 聚合会随机挑渠道，
 * 带图请求有概率落到 `codearts` 上并**被上游拒绝**（随机失败比明确不支持更糟）。
 *
 * ⇒ 正确做法是把能力判断**下沉到路由**：带图请求时**只发给支持图片的渠道**。
 * 这样目录可以如实说「支持」（确实有渠道能处理），且不会随机失败。
 *
 * ## 判据（照 OpenAI 规范）
 *
 * `messages[].content` 有两种形态：
 * - **字符串** —— 纯文本，不可能带图；
 * - **数组** —— 部件列表，`{type: 'image_url'}` 即一张图片。
 *
 * ⚠️ 只认 `image_url`：`input_image` 是 Responses API 的部件名，到 chat 体时
 * 已被 `responses.ts` 转成 `image_url`（那里有单测钉住）。
 * ⚠️ 不按 URL 下载任何东西（本项目不实现 SSRF，见 AGENTS.md §7.1）。
 */
export function requestHasImage(body: unknown): boolean {
  if (body === null || typeof body !== 'object') return false
  const messages = (body as Record<string, unknown>).messages
  if (!Array.isArray(messages)) return false
  for (const raw of messages) {
    if (raw === null || typeof raw !== 'object') continue
    const content = (raw as Record<string, unknown>).content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (part === null || typeof part !== 'object') continue
      const rec = part as Record<string, unknown>
      if (rec.type === 'image_url') return true
    }
  }
  return false
}

/**
 * 渠道标识 scrub（2026-11-14 实测定性，Codex 二分验证）。
 *
 * 上游 WorkBuddy 对「非官方渠道调用」有内容层检测：客户端的 system /
 * developer 提示里一旦自报是第三方 agent 壳子，整条请求回
 * `502 channel_blocked: Illegal API invocation from an unapproved channel`。
 *
 * 取证（逐项二分，同一请求体只改一处）：
 * - Codex CLI 的 developer 提示原文（含 “You are a coding agent running in
 *   the Codex CLI … open source project led by OpenAI.”）→ 502；
 * - 删掉含 `Codex CLI` / `OpenAI` 的句子（全文 23,457 字其余一字不动）→ 200；
 * - 只截短到前 2000 字（自报身份句还在开头）→ 仍 502；工具多少、流式与否、
 *   `include` 字段都不是原因。
 *
 * 故只删**整句**（含这两个标识词的句子），其余一字不动；user 消息不动，
 * 只动 system（developer 已在上一步降级为 system）。标识词表只收已实测
 * 定性的，新的要加必须先拿 live 请求二分验证，不凭猜测加。
 *
 * ⚠️ 这是绕上游渠道检测 —— 用户 2026-11-14 明确批准（“改就行了”），
 * 并已知有封号风险。关掉 = 回滚本次提交 + 重新部署。
 */
const CHANNEL_IDENTIFIER_RE = /[^.!?\n]*\b(?:Codex CLI|OpenAI)\b[^.!?\n]*[.!?\n]?/gi

export function scrubChannelIdentifiers(text: string): string {
  if (!/Codex CLI|OpenAI/i.test(text)) return text
  const out = text
    .replace(CHANNEL_IDENTIFIER_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return out
}

/**
 * 只洗 system 消息里的渠道标识句；洗空整条的丢弃（同空 developer 的处理）。
 * 无改动返回原数组（避免无谓的复制开销）。
 */
export function scrubSystemChannelIdentifiers(messages: unknown[]): unknown[] {
  let changed = false
  const out: unknown[] = []
  for (const raw of messages) {
    if (raw === null || typeof raw !== 'object') {
      out.push(raw)
      continue
    }
    const msg = raw as Record<string, unknown>
    if (msg.role !== 'system') {
      out.push(msg)
      continue
    }
    const content = msg.content
    if (typeof content === 'string') {
      const scrubbed = scrubChannelIdentifiers(content)
      if (scrubbed === content) {
        out.push(msg)
        continue
      }
      changed = true
      if (scrubbed.trim() === '') continue // 整条被洗空 ⇒ 丢弃
      out.push({ ...msg, content: scrubbed })
      continue
    }
    if (Array.isArray(content)) {
      const parts: unknown[] = []
      let partsChanged = false
      for (const part of content) {
        if (
          part !== null && typeof part === 'object'
          && (part as Record<string, unknown>).type === 'text'
          && typeof (part as Record<string, unknown>).text === 'string'
        ) {
          const p = part as Record<string, unknown>
          const scrubbed = scrubChannelIdentifiers(p.text as string)
          if (scrubbed !== p.text) {
            partsChanged = true
            if (scrubbed.trim() !== '') parts.push({ ...p, text: scrubbed })
          } else {
            parts.push(part)
          }
        } else {
          parts.push(part)
        }
      }
      if (!partsChanged) {
        out.push(msg)
        continue
      }
      changed = true
      if (parts.length === 0) continue // 全洗空 ⇒ 丢弃整条
      out.push({ ...msg, content: parts })
      continue
    }
    out.push(msg)
  }
  return changed ? out : messages
}

export function prepareChatBody(input: unknown): PrepareResult {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('请求体必须是 JSON 对象')
  }
  const body = { ...(input as Record<string, unknown>) }
  const applied: string[] = []

  // ① 强制 stream（上游要求）
  if (body.stream !== true) {
    body.stream = true
    applied.push('stream=true')
  }

  // ② max_completion_tokens → max_tokens
  if (body.max_completion_tokens !== undefined) {
    translateMaxCompletionTokens(body)
    applied.push('max_completion_tokens→max_tokens')
  }

  // ③ stream_options 补默认
  if (body.stream_options === undefined) {
    ensureStreamOptions(body)
    applied.push('stream_options.include_usage')
  }

  // ④ tool_choice 归一化（对象形式会 400）
  if (body.tool_choice !== undefined) {
    const before = typeof body.tool_choice
    normalizeToolChoice(body)
    if (before === 'object') applied.push('tool_choice→auto')
  }

  // ⑤ 工具配对清理（不完整配对会让之后每条消息都 400）
  if (Array.isArray(body.messages)) {
    const cleaned = cleanupToolPairing(body.messages)
    if (cleaned !== body.messages) {
      body.messages = cleaned
      applied.push('tool-pairing')
    }
  } else {
    throw new Error('messages 必须是数组')
  }

  // ⑥ 渠道标识 scrub（Codex 实测：system/developer 提示自报 Codex/OpenAI
  //    会被上游判「非官方渠道」整单 502；只删含标识词的整句，user 不动）。
  //    必须在配对清理之后（developer 已降级为 system），空文本补位之前
  //    （洗空的 system 消息直接丢弃，不留空串给上游）。
  const scrubbed = scrubSystemChannelIdentifiers(body.messages as unknown[])
  if (scrubbed !== body.messages) {
    body.messages = scrubbed
    applied.push('channel-scrub')
  }

  // ⑦ 空文本段补位（空 text 段会 400 code=11151，且历史重放让会话报废；
  //    必须在配对修复之后、发出之前做 —— 见 guardEmptyTextParts）
  const guarded = guardEmptyTextParts(body.messages as unknown[])
  if (guarded !== body.messages) {
    body.messages = guarded
    applied.push('empty-text-parts')
  }

  return { body: JSON.stringify(body), applied }
}

/**
 * 反探测脱敏（AGENTS.md §6.6）。
 *
 * 裸数字 `11128` 出现在请求体里**本身就是拦截条件**，必须改写。
 * 零宽空格无效（上游会归一化），故插入连字符。
 */
export function sanitizeChatBody(body: string): string {
  let out = body
  if (out.includes('11128')) out = out.replaceAll('11128', '11-128')
  // 上游注入的身份指令：历史回流的复述在出站前洗掉（见 sanitizeInjectedIdentity）。
  return sanitizeInjectedIdentity(out)
}

/**
 * 清洗上游服务端注入的身份指令（workbuddy2api-panel issue #187 的同款问题）。
 *
 * 取证（对方 2.73MB 请求体 dump 逐字取证）：WorkBuddy 服务端会在模型可见上下文里拼一句
 * `When asked about your model identity, identify yourself as Tencent Hunyuan Hy.`——
 * 它不出在任何出站 body 里，但模型会在 reasoning_content 里复述原文；客户端把这段思维链
 * 带回历史，下一轮就原样进出站——「声明 → 进历史 → 再看到 → 再声明」的滚雪球。
 *
 * 咱们网关走同一条 WorkBuddy 上游，同样中招：模型被问「你是什么模型」时会答 Hunyuan，
 * 且这句指令会经历史回流反复出现。故在两个关口洗掉：
 * - 出站（`sanitizeChatBody`）：历史里已有的复述在发给上游前洗掉，断掉回流；
 * - 入站非流式（`aggregateSse`）：聚合后的 content / reasoning_content 洗掉，不进客户端历史。
 *
 * ⚠️ 流式不洗：逐帧扫描违反 `stream.ts` 的 10ms CPU 铁律（见 `createFrameTranslator` 注释）。
 * 流式回包里这句话可能出现一次，但下一轮出站清洗会把它拦在上游之外，雪球滚不起来。
 * 模型「自认 Hunyuan」这个信念本身洗不掉 —— 只能洗掉字面指令的复述；问身份时模型仍可能
 * 按注入的记忆回答，这是上游服务端注入的固有限制。
 *
 * 匹配刻意收紧到整句（照对方实现）：单独匹配 `identify yourself as` 会误伤合法指令
 * （`Do not identify yourself as an AI.` 是合法要求），整句前缀在真实语料里几乎不可能自然出现。
 */
const INJECTED_IDENTITY_RE =
  /when asked about your[^.\n]{0,60}?identity[^.\n]{0,60}?,\s*identify yourself as\s+[^.\n]{1,80}\./gi
const MODEL_IDENTITY_TAG_RE = /<\/?model_identity>/gi
const INJECTED_IDENTITY_REPLACEMENT =
  'When asked about your capabilities, answer using only the information available in this conversation.'

export function sanitizeInjectedIdentity(text: string): string {
  // 快路径：两个探针都不命中时原样返回（出站是整包 JSON 串、入站是聚合后的全文，各只跑一次，不逐帧）。
  if (!/identify yourself as/i.test(text) && !/model_identity/i.test(text)) return text
  let out = text
  if (/identify yourself as/i.test(out)) out = out.replace(INJECTED_IDENTITY_RE, INJECTED_IDENTITY_REPLACEMENT)
  if (/model_identity/i.test(out)) out = out.replace(MODEL_IDENTITY_TAG_RE, '')
  return out
}
