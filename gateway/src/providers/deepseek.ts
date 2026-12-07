/**
 * DeepSeek 官方直连（`deepseek`）供应商适配器。
 *
 * ## 协议（官方文档，公开端点）
 *
 * - 对话：`POST https://api.deepseek.com/v1/chat/completions`，
 *   `Authorization: Bearer <KEY>`，`stream: true`；
 * - 模型目录：`GET https://api.deepseek.com/v1/models`。
 *
 * ## 模型表（静态回落）
 *
 * `deepseek-chat`（DeepSeek-V3.2 系列）与 `deepseek-reasoner`
 * （DeepSeek-R1 思考模型），名字取自 DeepSeek 官方公开的模型名。
 * `contextWindow` / `maxOutput` 未填 = 0（未知，不编数字）。
 *
 * ## 凭据
 *
 * ```json
 * { "provider": "deepseek", "apiKey": "sk-…", "nickname": "我的 DeepSeek" }
 * ```
 * ⚠️ 不支持裸字符串导入（`sk-…` 与 OpenAI 前缀相同，无法区分，
 * 见 `api-key-chat.ts`）。
 */

import { makeApiKeyProvider, type ApiKeyProviderConfig } from './api-key-chat.js'

export const DEEPSEEK_PROVIDER_ID = 'deepseek'
export const DEEPSEEK_BASE_URL = 'https://api.deepseek.com/v1'

export const DEEPSEEK_CONFIG: ApiKeyProviderConfig = {
  id: DEEPSEEK_PROVIDER_ID,
  name: 'DeepSeek',
  baseUrl: DEEPSEEK_BASE_URL,
  authStyle: 'bearer',
  models: [
    { id: 'deepseek-chat', name: 'DeepSeek Chat（V3.2）', supportsImage: false },
    { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner（R1 思考）', supportsImage: false },
  ],
  loginBlockedReason: 'DeepSeek 官方没有本服务可发起的登录流程——请去 platform.deepseek.com 建一个 API KEY 后粘贴导入。',
}

export const deepseekProvider = {
  ...makeApiKeyProvider(DEEPSEEK_CONFIG),
  // ⚠️ 判别式必须在本文件**显式**出现（见 `openai.ts` 同款说明）。
  matchesShape(input: Record<string, unknown>): boolean {
    return input['provider'] === DEEPSEEK_PROVIDER_ID
  },
}
