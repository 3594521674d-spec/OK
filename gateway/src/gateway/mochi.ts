/**
 * 墨池工作台数据（/admin/mochi/*）的纯工具：kv key、校验、摘要、排序、读 body。
 *
 * 存储方案（kv 表，单用户，无并发冲突顾虑，写操作直接 kvPut 覆盖）：
 * - `mochi:settings`：前端 14 个设置字段拼成的一个 JSON 对象（整行）。
 * - `mochi:writing`：当前写作草稿（整行）。
 * - `mochi:manuscript:<id>`：稿件每篇一行。
 * - `mochi:chat:session:<id>`：对话会话每条一行（完整 session 整条存，
 *   列表时从行里取摘要，不另建摘要行）。
 *
 * 本文件不碰存储（读写在 `AccountPool` 的 mochi 方法里），只做形状处理，
 * 故单测可以直接断言，不用起 Table Store。
 */

import { jsonError } from './http.js'

/** settings 整行。 */
export const MOCHI_SETTINGS_KEY = 'mochi:settings'
/** 当前写作草稿整行。 */
export const MOCHI_WRITING_KEY = 'mochi:writing'
/** 稿件行 key 前缀（`mochi:manuscript:<id>`）。 */
export const MOCHI_MANUSCRIPT_PREFIX = 'mochi:manuscript:'
/** 对话会话行 key 前缀（`mochi:chat:session:<id>`）。 */
export const MOCHI_CHAT_SESSION_PREFIX = 'mochi:chat:session:'

/** 稿件 / 会话 id：非空字符串，最长 256 字符（用作 kv key 的一段，禁空白与控制字符）。 */
export function mochiId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  if (value === '' || value.length > 256) return undefined
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value) || value.trim() === '') return undefined
  return value
}

/** 是否为普通 JSON 对象（非 null、非数组）。 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 取 updatedAt（缺失 / 非数按 0 计，列表排序时沉底）。 */
export function mochiUpdatedAt(value: Record<string, unknown>): number {
  const at = value['updatedAt']
  return typeof at === 'number' && Number.isFinite(at) ? at : 0
}

/** 按 updatedAt 从新到旧排；updatedAt 相同时按 id 升序（结果稳定）。 */
export function sortMochiByUpdatedAtDesc<T extends Record<string, unknown>>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    const diff = mochiUpdatedAt(b) - mochiUpdatedAt(a)
    if (diff !== 0) return diff
    const ia = typeof a['id'] === 'string' ? a['id'] : ''
    const ib = typeof b['id'] === 'string' ? b['id'] : ''
    return ia.localeCompare(ib)
  })
}

/**
 * 会话摘要：原样带上会话的全部顶层字段，**去掉 `messages`**（列表不需要
 * 消息体，含附件元数据的大数组不进列表响应）。
 * id/title/createdAt/updatedAt 缺失时补默认值，保证契约字段恒在。
 */
export function toMochiChatSessionSummary(session: Record<string, unknown>): Record<string, unknown> {
  const { messages: _messages, ...rest } = session
  void _messages
  return {
    ...rest,
    id: typeof session['id'] === 'string' ? session['id'] : '',
    title: typeof session['title'] === 'string' ? session['title'] : '',
    createdAt: typeof session['createdAt'] === 'number' ? session['createdAt'] : 0,
    updatedAt: mochiUpdatedAt(session),
  }
}

/**
 * 读 POST 的 JSON body（按契约：解析失败 / 空体 / 非对象都回 400，
 * 形状 `{error:{message,type:'invalid_request',code:'invalid_request'}}`，
 * 不 500、不暴露堆栈）。
 */
export async function parseMochiJsonBody(
  request: Request,
): Promise<{ body: Record<string, unknown>; error?: undefined } | { body?: undefined; error: Response }> {
  const text = await request.text().catch(() => '')
  if (text.trim() === '') return { error: jsonError(400, '请求体不能为空', 'invalid_request') }
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    return { error: jsonError(400, '请求体必须是合法 JSON', 'invalid_request') }
  }
  if (!isPlainObject(parsed)) return { error: jsonError(400, '请求体必须是 JSON 对象', 'invalid_request') }
  return { body: parsed }
}
