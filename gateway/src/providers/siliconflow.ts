/**
 * 硅基流动（SiliconFlow） 官方直连（`siliconflow`）供应商适配器。
 *
 * ## 协议（官方文档，公开端点）
 *
 * - 对话：`POST https://api.siliconflow.cn/v1/chat/completions`，`Authorization: Bearer <KEY>`，`stream: true`；
 * - 模型目录：`GET https://api.siliconflow.cn/v1/models`。
 *
 * 硅基流动的 OpenAI 兼容端点。模型名是 `厂商/模型` 形式（如 `Qwen/Qwen3-235B-A22B-Instruct-2507`），上游模型目录里也是这个形态。
 *
 * ## 模型表（静态回落）
 *
 * `Qwen/Qwen3-235B-A22B-Instruct-2507` / `deepseek-ai/DeepSeek-V3.2` / `moonshotai/Kimi-K2-Instruct-0905` / `zai-org/GLM-4.6` / `deepseek-ai/DeepSeek-R1`，名字取自硅基流动（SiliconFlow）官方公开的模型名。
 * `contextWindow` / `maxOutput` 未填 = 0（未知，不编数字）。
 * ⚠️ 静态表只在上游目录拉不到时用；用户在导入时填了 `models` 就以填的为准。
 *
 * ## 凭据
 *
 * ```json
 * { "provider": "siliconflow", "apiKey": "…", "nickname": "我的 硅基流动（SiliconFlow）" }
 * ```
 * ⚠️ 不支持裸字符串导入（见 `api-key-chat.ts`）。
 */

import { makeApiKeyProvider, type ApiKeyProviderConfig } from './api-key-chat.js'

export const SILICONFLOW_PROVIDER_ID = 'siliconflow'
export const SILICONFLOW_BASE_URL = 'https://api.siliconflow.cn/v1'

export const SILICONFLOW_CONFIG: ApiKeyProviderConfig = {
  id: SILICONFLOW_PROVIDER_ID,
  name: '硅基流动（SiliconFlow）',
  baseUrl: SILICONFLOW_BASE_URL,
  authStyle: 'bearer',
  models: [
    { id: 'Qwen/Qwen3-235B-A22B-Instruct-2507', name: 'Qwen3 235B-A22B Instruct', supportsImage: true },
    { id: 'deepseek-ai/DeepSeek-V3.2', name: 'DeepSeek V3.2', supportsImage: true },
    { id: 'moonshotai/Kimi-K2-Instruct-0905', name: 'Kimi K2 Instruct', supportsImage: true },
    { id: 'zai-org/GLM-4.6', name: 'GLM-4.6', supportsImage: true },
    { id: 'deepseek-ai/DeepSeek-R1', name: 'DeepSeek R1' },
  ],
  loginBlockedReason: '硅基流动官方没有本服务可发起的登录流程——请去硅基流动云平台（cloud.siliconflow.cn）建一个 API KEY 后粘贴导入。',
}

export const siliconflowProvider = {
  ...makeApiKeyProvider(SILICONFLOW_CONFIG),
  // ⚠️ 判别式必须在本文件**显式**出现（见 `openai.ts` 同款说明）。
  matchesShape(input: Record<string, unknown>): boolean {
    return input['provider'] === SILICONFLOW_PROVIDER_ID
  },
}
