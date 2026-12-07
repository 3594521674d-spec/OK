/**
 * SSE 工具函数。
 *
 * 注（2026-11-18 更正）：本文件原来是「真实对话与专家市场」——
 * `realChat` / `expertUseChain` / `skillFreshChain` /
 * `expertLighthouseChain` / `marketExpertList` / `parseExperts` /
 * `inNightWindow` 等，全部是任务引擎代用户发真实对话去赚积分的链路，
 * 已按用户要求整个删除（本服务只做中转站）。对话只发生在用户自己的
 * 客户端调 `/v1/chat/completions` 时。
 *
 * 只剩 `extractServerRequestId`：从 SSE 文本里找服务端签发的 requestId，
 * 是纯工具函数，单测还在用。
 */

/**
 * 服务端签发的 requestId 形状。
 *
 * `cmb-` 前缀 + 32 位 hex，或裸 32 位 hex（Go 侧 `idRegex` 同口径）。
 * ⚠️ 用它做**校验**而不是随便取一个 `"id"` 字段 —— SSE 里还有消息 id 等别的 id。
 */
const REQUEST_ID_RE = /^(cmb-)?[0-9a-f]{32}$/

/** 从一段 SSE 文本里找第一个**形状合法**的 `"id":"..."`。 */
export function extractServerRequestId(text: string, searchFrom = 0): { id: string; nextFrom: number } | undefined {
  let from = searchFrom
  for (;;) {
    const idx = text.indexOf('"id":"', from)
    if (idx < 0) return undefined
    const rest = text.slice(idx + 6)
    const end = rest.indexOf('"')
    if (end <= 0) return undefined
    const id = rest.slice(0, end)
    if (REQUEST_ID_RE.test(id)) return { id, nextFrom: idx + 1 }
    // ⚠️ 推进搜索位置：否则同一个不匹配的 id 会让循环永远命中同一处
    // （Go 侧踩过这个坑：读满 1MB 后误报「未找到 requestId」）
    from = idx + 1
  }
}
