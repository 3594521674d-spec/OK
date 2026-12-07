/**
 * HTTP 响应助手（OpenAI 兼容形状）。
 *
 * 单独一个文件是为了避免**循环 import**：`server.ts` 需要 `jsonError`，
 * 而 `models.ts` 也需要它 —— 若放在 `server.ts` 里就会形成环。
 */

import { sanitizeErrorMessage } from './sanitize.js'

/** JSON 响应。 */
export function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * JSON 错误响应（OpenAI 兼容形状：`{error:{message,type,code}}`）。
 *
 * ⚠️ gw.94：message 先过 `sanitizeErrorMessage` 脱敏 —— 堆栈、服务器
 * 绝对路径、密钥明文绝不直接回给客户端（日志里仍有原文可查）。
 * 干净的业务文案原样返回，行为不变。
 */
export function jsonError(status: number, message: string, code: string): Response {
  return new Response(JSON.stringify({ error: { message: sanitizeErrorMessage(message), type: code, code } }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * 宽容读请求头（gw.131 反代下划线请求头）。
 *
 * 背景：Nginx 反代默认会丢掉带下划线的请求头（`underscores_in_headers off`），
 * 于是 `x_session_id` 这类粘性会话头到不了网关，会话路由就断了。
 * 正确修法是在 Nginx 的 http 块开 `underscores_in_headers on;`，
 * 但网关侧也不能只认一种写法：有的反代会把 `-` 写成 `_`，
 * 有的客户端会直接发下划线版。
 *
 * 故：先读标准连字符版，读不到再读下划线版。两者都没有返回 `null`。
 * 只用于网关自己要读的头（鉴权、IP），不改写请求头本身。
 */
export function getHeaderLoose(headers: Headers, name: string): string | null {
  const direct = headers.get(name)
  if (direct !== null && direct !== '') return direct
  if (name.includes('-')) {
    const underscored = headers.get(name.replaceAll('-', '_'))
    if (underscored !== null && underscored !== '') return underscored
  }
  return direct
}

/**
 * 带 `Retry-After` 的 JSON 错误响应（rp.41）。
 *
 * 用于「所有账号都失败、且最后一次是限流」的收尾：告诉客户端多久后再试。
 * 秒数优先用上游给的 `Retry-After` / 重置墙钟，没有时用
 * `computeRetryDelayMs` 的指数退避（1 秒起、单次最多 30 秒）。
 */
export function jsonErrorWithRetryAfter(
  status: number,
  message: string,
  code: string,
  retryAfterSeconds: number,
): Response {
  return new Response(JSON.stringify({ error: { message, type: code, code } }), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'retry-after': String(Math.max(0, Math.ceil(retryAfterSeconds))),
    },
  })
}

/**
 * 解析标准 `Retry-After` 头 → 毫秒。
 *
 * ## 为什么放在共享层而不是某个 provider 里
 *
 * 它是 **HTTP 标准头**，与任何供应商无关。原先它只存在于 `opencode.ts`，
 * 而**别处也需要**（网关的模型级冷却要据此对齐上游墙钟）。
 * 放在 provider 里会逼着网关去 import 一个供应商模块 —— 层次颠倒。
 *
 * ## ⚠️ 只放行**纯数字**秒数
 *
 * `Date.parse('900')` 会得到 1970 年的时刻，算出巨大负数，
 * 再被 `Math.max(0, …)` 夹成 0 ⇒ 刚被限流的账号**马上又被选中**，
 * 形成无限空转。故先判纯数字，再退回 `Date` 解析（HTTP-date 形式）。
 */
export function parseRetryAfterMs(headers: Headers | undefined): number | undefined {
  const raw = headers?.get('retry-after')
  if (raw === undefined || raw === null || raw === '') return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000)
  const at = Date.parse(raw)
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined
}
