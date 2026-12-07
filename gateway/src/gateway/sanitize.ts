/**
 * 错误响应脱敏（gw.94）。
 *
 * ## 为什么要有它
 *
 * 上游错误里经常夹带不该出网关的东西：Node 堆栈、服务器绝对路径、
 * 泄露出来的密钥明文（`sk-…`、Bearer token、`api_key=…`）。
 * 客户端只需要「错在哪、怎么办」，不需要这些。
 *
 * ## 口径
 *
 * - 所有 `jsonError` 的 message 都先过 `sanitizeErrorMessage`（见 `http.ts`），
 *   故 HTTP、流式（流内错误帧同样走 `jsonError` 组装）与执行器错误
 *   都在同一出口脱敏，不用每个调用点各写一份；
 * - 管理面（`/admin/*`）的错误同样过这个函数：主密钥持有者也不需要
 *   在响应里看到堆栈（日志里仍有原文可查）；
 * - **只做减法**：干净的业务文案原样返回；脱敏后为空时给一句兜底，
 *   不返回空 message（空 message 会让客户端以为「没错」）。
 *
 * ⚠️ 这里**不**处理「哪些错误该报 4xx、哪些该报 5xx」—— 那是各调用点的
 * 职责，本模块只管文案里不该出现的东西。
 */

/** 密钥类明文形态：`sk-` 开头的长串（本网关子密钥与各家上游 key 同型）。 */
const SK_LIKE_RE = /sk-[A-Za-z0-9]{8,}/g

/** `Authorization: Bearer <token>` / `Bearer <token>` 形态。 */
const BEARER_RE = /Bearer\s+[A-Za-z0-9\-._~+/=]{8,}/g

/** `api_key` / `apikey` / `password` / `token` / `secret` 后跟 `=` 或 `:` 的赋值形态。 */
const ASSIGNMENT_RE =
  /(api[_-]?key|password|passwd|secret|access[_-]?token|refresh[_-]?token)\s*[:=]\s*['"]?[^\s'",;}\]]+/gi

/** 堆栈帧行：`at foo (file.ts:1:2)` / `at file.ts:1:2` / `node:internal/...`。 */
const STACK_LINE_RE = /^\s*at\s+.*$/i

/** 源码位置：`xxx.ts:12:34`、`/abs/path/file.js`、Windows 盘符路径。 */
const PATH_RE =
  /(?:[A-Za-z]:\\|\/)[^\s:'"()]+?\.(?:ts|js|mjs|cjs|tsx|jsx)(?::\d+(?::\d+)?)?/g

/** 单条消息脱敏后的长度上限（上游偶尔会把整页 HTML 当错误吐回来）。 */
export const SANITIZED_ERROR_MAX_LEN = 500

/**
 * 脱敏一条错误文案（**纯函数**）。
 *
 * - 堆栈行、源码位置整行/整段去掉；
 * - 密钥、Bearer token、键值对形态的凭据打码成 `[已脱敏]`；
 * - 其余文字原样保留；超长截断（截断处标 `…`）。
 */
export function sanitizeErrorMessage(message: string): string {
  let text = message ?? ''
  // ① 先按行去掉堆栈帧（多行错误里堆栈常占几十行）。
  const lines = text.split('\n')
  const kept = lines.filter((line) => {
    const t = line.trim()
    if (t === '') return false
    if (STACK_LINE_RE.test(t)) return false
    if (t.startsWith('node:internal/') || t.startsWith('node:')) return false
    return true
  })
  text = kept.join(' ').replace(/\s+/g, ' ').trim()
  // ② 凭据打码（顺序有意义：先打 Bearer，再打赋值形态，避免 `token=Bearer …` 被切两半）。
  text = text
    .replace(BEARER_RE, 'Bearer [已脱敏]')
    .replace(ASSIGNMENT_RE, (_m, k: string) => `${k}=[已脱敏]`)
    .replace(SK_LIKE_RE, 'sk-[已脱敏]')
    .replace(PATH_RE, '[路径]')
  // ③ 截断。
  if (text.length > SANITIZED_ERROR_MAX_LEN) {
    text = `${text.slice(0, SANITIZED_ERROR_MAX_LEN).trimEnd()}…`
  }
  return text === '' ? '上游返回了未知错误' : text
}

/**
 * 把任意错误值转成可安全回给客户端的文案（**纯函数**）。
 *
 * `Error` 取 `message`，其余 `String(...)`；`undefined`/`null` 给兜底。
 * 调用方仍自己决定状态码与 `code`，这里只负责文案脱敏。
 */
export function sanitizeErrorForClient(error: unknown): string {
  if (error instanceof Error) return sanitizeErrorMessage(error.message)
  if (typeof error === 'string') return sanitizeErrorMessage(error)
  if (error === undefined || error === null) return '上游返回了未知错误'
  return sanitizeErrorMessage(String(error))
}
