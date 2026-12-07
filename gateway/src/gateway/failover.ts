/**
 * 对话自动故障转移：静态同义模型表。
 *
 * ## 定位
 *
 * 主渠道返回 401/402/429/5xx 时，按这张**静态表**切备用供应商重试一次。
 * 表是静态的（不是从上游动态发现的）：同义关系由人定——
 * 「`deepseek-chat` 在 deepseek 直连与 openai-compatible 上游是同一个模型」
 * 这种事实只有填配置的人知道，代码猜不出来。
 *
 * ## 规则
 *
 * - 只有**表里有的模型**才参与故障转移：表外的模型（如 buddy 的模型）
 *   没有已知的同义渠道，硬切 openai-compatible 只会拿一个对方没有的
 *   模型名再失败一次，还把原始错误掩盖掉——不如直接返回原始错误。
 * - 每行以**官方直连优先**、通用 `openai-compatible` 兜底在最后：
 *   直连是「自己的 KEY」，中转是「别人的 KEY」，优先顺序即信任顺序。
 * - 候选里**排除主渠道本身**（同一 provider+model 不重试自己）。
 * - 只重试**一次轮次**：按表顺序试备用，第一个成功即返回；
 *   全失败时返回**最后一次**错误（调用方看到的是离成功最近的那次失败，
 *   而不是被掩盖的主渠道错误——主渠道的失败已记用量，见 server.ts）。
 *
 * ## 安全边界（见 server.ts 的调用点）
 *
 * - 只在**上游响应体还没被消费时**重试：即 `!upstream.ok` 分支
 *   （错误体已读完、还没开始向客户端流式透传）；流式透传开始后绝不重试。
 * - 重试复用**原始请求体对象**（同一份 `rawBody` 引用，不重新序列化）。
 * - 失败切换要记用量（主渠道记一笔 `ok: false`，见 server.ts）。
 */

export interface FailoverCandidate {
  provider: string
  model: string
}

/**
 * 静态同义模型表（键 = 对外模型名，不含 `provider/` 前缀）。
 *
 * 每行第一个是「该模型最正统的直连渠道」，最后是通用兜底。
 * ⚠️ 这里的模型名是**对外名**：发往备用渠道时，网关会按该渠道自己的
 * 模型映射再换一次名（openai-compatible 的 `modelMap`、直连四家的
 * `modelMap`），故表里不用写映射后的名字。
 */
export const FAILOVER_TARGETS: Readonly<Record<string, readonly FailoverCandidate[]>> = {
  'deepseek-chat': [
    { provider: 'deepseek', model: 'deepseek-chat' },
    { provider: 'openai-compatible', model: 'deepseek-chat' },
  ],
  'deepseek-reasoner': [
    { provider: 'deepseek', model: 'deepseek-reasoner' },
    { provider: 'openai-compatible', model: 'deepseek-reasoner' },
  ],
  'gpt-5': [
    { provider: 'openai', model: 'gpt-5' },
    { provider: 'openai-compatible', model: 'gpt-5' },
  ],
  'gpt-5-mini': [
    { provider: 'openai', model: 'gpt-5-mini' },
    { provider: 'openai-compatible', model: 'gpt-5-mini' },
  ],
  'gpt-5-nano': [
    { provider: 'openai', model: 'gpt-5-nano' },
    { provider: 'openai-compatible', model: 'gpt-5-nano' },
  ],
  'gpt-4.1': [
    { provider: 'openai', model: 'gpt-4.1' },
    { provider: 'openai-compatible', model: 'gpt-4.1' },
  ],
  'gpt-4.1-mini': [
    { provider: 'openai', model: 'gpt-4.1-mini' },
    { provider: 'openai-compatible', model: 'gpt-4.1-mini' },
  ],
  'o4-mini': [
    { provider: 'openai', model: 'o4-mini' },
    { provider: 'openai-compatible', model: 'o4-mini' },
  ],
  'claude-sonnet-4-5': [
    { provider: 'claude', model: 'claude-sonnet-4-5' },
    { provider: 'openai-compatible', model: 'claude-sonnet-4-5' },
  ],
  'claude-opus-4-5': [
    { provider: 'claude', model: 'claude-opus-4-5' },
    { provider: 'openai-compatible', model: 'claude-opus-4-5' },
  ],
  'claude-haiku-4-5': [
    { provider: 'claude', model: 'claude-haiku-4-5' },
    { provider: 'openai-compatible', model: 'claude-haiku-4-5' },
  ],
  'gemini-2.5-pro': [
    { provider: 'gemini-api', model: 'gemini-2.5-pro' },
    { provider: 'openai-compatible', model: 'gemini-2.5-pro' },
  ],
  'gemini-2.5-flash': [
    { provider: 'gemini-api', model: 'gemini-2.5-flash' },
    { provider: 'openai-compatible', model: 'gemini-2.5-flash' },
  ],
  'gemini-2.5-flash-lite': [
    { provider: 'gemini-api', model: 'gemini-2.5-flash-lite' },
    { provider: 'openai-compatible', model: 'gemini-2.5-flash-lite' },
  ],
}

/** 该上游状态是否值得切备用供应商重试（401/402/429/5xx）。 */
export function isFailoverRetryableStatus(status: number): boolean {
  return status === 401 || status === 402 || status === 429 || status >= 500
}

/**
 * 给定主渠道（provider/model），返回按顺序的备用候选。
 *
 * - 表外模型 → `[]`（不转移，见文件头）；
 * - 主渠道本身从候选中排除；
 * - 去重（同一 provider+model 只留第一次出现的位置）。
 */
export function resolveFailoverCandidates(
  providerId: string,
  model: string,
): FailoverCandidate[] {
  const row = FAILOVER_TARGETS[model]
  if (row === undefined) return []
  const out: FailoverCandidate[] = []
  const seen = new Set<string>()
  for (const candidate of row) {
    if (candidate.provider === providerId && candidate.model === model) continue
    const key = `${candidate.provider}/${candidate.model}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ ...candidate })
  }
  return out
}
