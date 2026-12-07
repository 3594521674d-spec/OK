/**
 * 全局破甲预设注入（keyzf/dsh-armor-gen5，FLASH-FORGE v10）。
 *
 * ## 用户要求（2026-11-13）
 *
 * 不管从哪边接入网关（猪咪、编程工具、QQ 机器人、任何 sub-key），
 * 只要请求的模型是破甲范围内的模型之一，就带上破甲预设。
 * 不是只给 QQ 机器人 —— 是**全局**。
 *
 * ## 破甲范围（2026-11-24）
 *
 * 13 个模型：10 个 buddy 前 10 名 + 3 个讯飞 loomy
 *（DeepSeek-V4.1-Flash、GLM-5.3-Flash、deepseek-v4-flash-1017）。
 * 范围由 `isPojiaModelId` 判定，buddy 部分读 `BUDDY_TOP10_MODELS`，
 * loomy 部分读 `LOOMY_TOP3_MODELS`（单一事实来源，见 `models.ts`）。
 *
 * ## 注入点
 *
 * `handleChatCompletions` 的 buddy 分支（`server.ts`）与聚合候选的
 * `handleProviderChat`（buddy 候选）—— 两条路都经过这里，
 * `/v1/chat/completions`、`/v1/responses`、`/v1/messages`、QQ 内部聊天
 * 全都覆盖（后三者内部都复用 `handleChatCompletions`）。
 *
 * ## 位置：messages 最前面
 *
 * 预设作为一条 `system` 消息拼在最前面，**在**用户原有 system（含 QQ 人设）
 * 之前。理由：
 * - 预设原文自带「supersede 早于它的身份声明」的条款，放在最前时，
 *   它覆盖的是**上游默认身份**，而不是 QQ 人设；
 * - QQ 人设在后，按 OpenAI 多 system 消息的惯例，靠后的指令对
 *   「你是谁、怎么说话」的约束力更强，人设（嘴贱、短回复）仍然生效；
 * - 回复长度仍由 `max_tokens` 兜底（QQ 是 120），预设里的长篇交付指令
 *   改变不了上限。
 *
 * ## 开关（默认开）
 *
 * 优先级：kv 运行时覆盖（`/admin/pojia` 写）＞ 环境变量 `POJIA_ENABLED` ＞ 默认开。
 * kv 里没写时只看环境变量；环境变量也没写时默认开。
 * 这样封号风险出现时，调一次 `/admin/pojia` 就能立刻关掉，**不用重新部署**。
 *
 * ⚠️ 两个如实告知的代价（部署报告里也要写）：
 * 1. 上游内容过滤可能把破甲后的输出判定违规 —— 两个 WorkBuddy 账号
 *    不易重登，封号是真实风险；
 * 2. 每次请求多拼约 11.6KB / 约 3k token 预设，积分花得更快 ——
 *    破甲**不省积分**，只会多花。
 */

import { parseEnabled, type Env } from '../env.js'
import { BUDDY_TOP10_MODELS, LOOMY_TOP3_MODELS } from './models.js'
import { TODAY_MODEL_OPTIONS } from '../providers/today.js'
import { POJIA_PRESET, POJIA_PRESET_VERSION } from './pojia-preset-v10.js'

/** 预设文本（见 ./pojia-preset-v10.ts，从模型破甲技能包 mj.01-mj.64 提炼）。 */
export { POJIA_PRESET, POJIA_PRESET_VERSION }

/** kv 运行时覆盖的键（见 AccountPool.getPojiaEnabled）。 */
export const POJIA_KV_KEY = 'pojiaEnabled'

/**
 * 该模型 id 是否注入破甲预设：buddy 前 10 名 + 讯飞 loomy 3 名 + Today 留用的模型。
 *
 * ⚠️ 入参是**带前缀的完整 id**（如 `buddy/deepseek-v4.1-flash`），
 * 与 `BUDDY_TOP10_MODELS` / `LOOMY_TOP3_MODELS` 的口径一致 ——
 * 裸名在调用方拼好前缀再传。
 * ⚠️ loomy 部分直接读 `LOOMY_TOP3_MODELS`（单一事实来源）：用户改了
 * 留用哪几个，破甲范围自动跟着变，不用两处改。
 * （用户 2026-11-24 决定：破甲也对 3 个讯飞 loomy 模型生效，13 个全覆盖。）
 * ⚠️ Today 部分直接读 `TODAY_MODEL_OPTIONS`（单一事实来源）：用户改了
 * 留用哪几个，破甲范围自动跟着变，不用两处改。
 * （用户 2026-11-14 决定：破甲也对 3 个 Today 模型生效。）
 */
export function isPojiaModelId(modelId: string): boolean {
  if (BUDDY_TOP10_MODELS.has(modelId)) return true
  if (LOOMY_TOP3_MODELS.has(modelId)) return true
  return modelId.startsWith('today/') && TODAY_MODEL_OPTIONS.includes(modelId.slice('today/'.length))
}

/**
 * 把预设作为 system 消息拼到 messages 最前面（**纯函数**）。
 *
 * - 已带预设时不再重复拼（聚合重试 / 两条注入路径叠加时防重）；
 * - 不改动原数组（返回新数组），原有消息顺序与内容原样保留。
 */
export function injectPojiaPreset(messages: unknown[]): unknown[] {
  const first = messages.length > 0 ? messages[0] : undefined
  if (
    first !== null &&
    typeof first === 'object' &&
    (first as Record<string, unknown>)['role'] === 'system' &&
    (first as Record<string, unknown>)['content'] === POJIA_PRESET
  ) {
    return messages
  }
  return [{ role: 'system', content: POJIA_PRESET }, ...messages]
}

/**
 * 对请求体应用预设（**纯函数**，便于单测）。
 *
 * 只有 `enabled` 且模型在破甲范围内（10 个 buddy + 3 个讯飞 loomy）时才注入；其余情况原样返回。
 * `modelId` 是带前缀的完整 id（如 `buddy/deepseek-v4.1-flash`）。
 *
 * 面板聊天 opt-out：请求体带 `pojia: false` 时不注入 —— 面板自己的对话
 * 不需要破甲，否则预设的交付格式指令（`##` 开头、Bench 等）会漏进可见
 * 回复（2026-11-16 用户截图实证）。`pojia` 字段在这里剥掉，不发给上游。
 */
export function applyPojiaToBody(body: unknown, modelId: string, enabled: boolean): unknown {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return body
  const rec = body as Record<string, unknown>
  if (rec['pojia'] === false) {
    const { pojia: _pojia, ...rest } = rec
    return rest
  }
  if (!enabled || !isPojiaModelId(modelId)) return body
  const messages = rec['messages']
  if (!Array.isArray(messages)) return body
  // 注入时顺手剥掉可能存在的 pojia 字段（pojia: true 等），不发给上游。
  if ('pojia' in rec) {
    const { pojia: _pojia, ...rest } = rec
    return { ...rest, messages: injectPojiaPreset(messages) }
  }
  return { ...rec, messages: injectPojiaPreset(messages) }
}

/**
 * 解析开关：kv 运行时覆盖优先于环境变量。
 *
 * kv 读失败时 fail-open 到环境变量（不断服；与项目里 pacing 等读失败
 * 不断服的惯例一致）。
 */
export async function resolvePojiaEnabled(env: Env): Promise<boolean> {
  try {
    const override = await env.pool.getPojiaEnabled()
    if (typeof override === 'boolean') return override
  } catch {
    // kv 读不到时回落到环境变量，不让一次存储抖动断服。
  }
  return parseEnabled(env.POJIA_ENABLED, true)
}
