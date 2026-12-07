/**
 * 78AI（`78ai`）供应商适配器。
 *
 * ## 78AI 是什么
 *
 * image2pro.top 的「无限制 AI」中转站：网页端自由对话 + AI 生图/生视频，
 * 积分制按次计费。API 侧是 Cloudflare Worker（`image2pro-worker`，
 * `GET https://api.image2pro.top/` 返回
 * `{"ok":true,"service":"image2pro-worker","status":"ready"}`），
 * 暴露 OpenAI 兼容的 `/v1` 接口，`Authorization: Bearer <sk-…>` 鉴权。
 *
 * ## 协议（2026-11-19 实测通过，非文档推断）
 *
 * - 对话：`POST https://api.image2pro.top/v1/chat/completions`，
 *   `stream: true` 回标准 SSE（`chat.completion.chunk`），
 *   `stream: false` 回标准 `chat.completion`；
 * - 模型目录：`GET https://api.image2pro.top/v1/models`，200，
 *   但**只返回生图模型**（25 个，全是 `metadata.type === 'image'`），
 *   对话模型一个都不在里面；
 * - 生图：`POST https://api.image2pro.top/v1/images/generations` 同样通
 *   （`gpt-image-2.0` 实测返回了图片 URL），但**本次不接**：
 *   网关的 `/v1/images/generations` 按 `IMAGE_GENERATION_PROVIDER_IDS`
 *   分流（目前只有 replicate / flux），要接 78AI 生图得改
 *   `src/gateway/media.ts` 的分流与 handler，另起一事。
 *
 * ## 对话模型（2026-11-19 对 `/v1/chat/completions` 逐个实测）
 *
 * - `Deepseek-V4.1-Flash`：通（站方称免费调用）；
 * - `GPT-6.1-sol`：通；
 * - `Claude-Opus-5.5`：名字能解析，但账号积分不够，回
 *   `insufficient_quota`（模型存在，扣费前被拦下）；
 * - `Claude-Haiku-4.5`：**名字不认**，回 `model_resolution_unconfirmed`
 *   （「模型名称未匹配，请从 /v1/models 获取并使用最新模型名」，
 *   本次未扣费）—— 不要把它写进任何模型表。
 *
 * ⚠️ 静态表只收上面三个实测过的名字；论坛/站内页提到的 kimi、
 * gemini 4 carbon/hydrogen/argon 等名字没有在 `/v1` 上验证过，
 * 不要凭印象加进来。
 *
 * ## 模型目录的特殊处理（见 `listModels`）
 *
 * 上游 `/v1/models` 只给生图模型，照搬会把生图模型当成对话模型列出来，
 * 用户一点就 404/400。故本供应商的 `listModels` 不采用探测结果：
 * 凭据里填了模型列表就用填的；没填就回落静态对话表；
 * 探测只用来确认 KEY 是否有效（401 时抛错）。
 *
 * ## 凭据
 *
 * ```json
 * { "provider": "78ai", "apiKey": "sk-…", "models": ["Deepseek-V4.1-Flash", "GPT-6.1-sol"], "nickname": "78AI" }
 * ```
 * ⚠️ 不支持裸字符串导入（`sk-…` 与 OpenAI/DeepSeek 前缀相同，
 * 见 `api-key-chat.ts`）。`baseUrl` 不填用默认
 * `https://api.image2pro.top/v1`。
 */

import {
  apiKeyConfiguredModelsOf,
  apiKeyExternalModelOf,
  apiKeyToProviderModels,
  makeApiKeyProvider,
  probeApiKeyModels,
  type ApiKeyProviderConfig,
} from './api-key-chat.js'
import { ProviderError } from './types.js'
import type { ProviderCredential, ProviderModel } from './types.js'

export const AI78_PROVIDER_ID = '78ai'
export const AI78_BASE_URL = 'https://api.image2pro.top/v1'

export const AI78_CONFIG: ApiKeyProviderConfig = {
  id: AI78_PROVIDER_ID,
  name: '78AI',
  baseUrl: AI78_BASE_URL,
  authStyle: 'bearer',
  models: [
    // ⚠️ 只收实测过的名字（见文件头「对话模型」一节）。
    { id: 'Deepseek-V4.1-Flash', name: 'Deepseek V4.1 Flash（免费）', isFree: true },
    { id: 'GPT-6.1-sol', name: 'GPT 6.1 sol' },
    // ⚠️ 名字能解析，但调用要扣积分、当前账号余额不够（实测回 insufficient_quota）。
    { id: 'Claude-Opus-5.5', name: 'Claude Opus 5.5' },
  ],
  loginBlockedReason: '78AI 没有本服务可发起的登录流程——请去 image2pro.top 注册账号后在控制台建一个 API KEY 再粘贴导入。',
}

const baseProvider = makeApiKeyProvider(AI78_CONFIG)

/**
 * 模型目录（覆盖共享助手的默认实现）。
 *
 * - 凭据里填了模型列表 → 用填的（与共享助手同款）；
 * - 没填 → 探测只验 KEY（401 抛错），目录回落静态对话表；
 *   ⚠️ 绝不直接返回探测结果：上游 `/v1/models` 只返回生图模型。
 */
async function listModels(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderModel[]> {
  const configured = apiKeyConfiguredModelsOf(credential)
  if (configured.length > 0) {
    return apiKeyToProviderModels(configured.map((id) => ({ id: apiKeyExternalModelOf(credential, id) })))
  }
  const probe = await probeApiKeyModels(AI78_CONFIG, credential, signal)
  if (probe.authFailed) {
    throw new ProviderError({ provider: AI78_PROVIDER_ID, message: probe.detail, httpStatus: 401 })
  }
  return apiKeyToProviderModels(AI78_CONFIG.models.map((e) => ({ ...e, id: apiKeyExternalModelOf(credential, e.id) })))
}

export const ai78Provider = {
  ...baseProvider,
  listModels,
  // ⚠️ 判别式必须在本文件**显式**出现（见 `openai.ts` 同款说明）。
  matchesShape(input: Record<string, unknown>): boolean {
    return input['provider'] === AI78_PROVIDER_ID
  },
}
