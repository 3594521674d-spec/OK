/**
 * Mistral 官方直连（`mistral`）供应商适配器。
 *
 * ## 协议（官方文档，公开端点）
 *
 * - 对话：`POST https://api.mistral.ai/v1/chat/completions`，`Authorization: Bearer <KEY>`，`stream: true`；
 * - 模型目录：`GET https://api.mistral.ai/v1/models`。
 *
 * Mistral AI 的 OpenAI 兼容端点（`La Plateforme`）。
 *
 * ## 模型表（静态回落）
 *
 * `mistral-large-latest` / `mistral-medium-latest` / `mistral-small-latest` / `codestral-latest`，名字取自Mistral官方公开的模型名。
 * `contextWindow` / `maxOutput` 未填 = 0（未知，不编数字）。
 * ⚠️ 静态表只在上游目录拉不到时用；用户在导入时填了 `models` 就以填的为准。
 *
 * ## 凭据
 *
 * ```json
 * { "provider": "mistral", "apiKey": "…", "nickname": "我的 Mistral" }
 * ```
 * ⚠️ 不支持裸字符串导入（见 `api-key-chat.ts`）。
 */

import { makeApiKeyProvider, type ApiKeyProviderConfig } from './api-key-chat.js'

export const MISTRAL_PROVIDER_ID = 'mistral'
export const MISTRAL_BASE_URL = 'https://api.mistral.ai/v1'

export const MISTRAL_CONFIG: ApiKeyProviderConfig = {
  id: MISTRAL_PROVIDER_ID,
  name: 'Mistral',
  baseUrl: MISTRAL_BASE_URL,
  authStyle: 'bearer',
  models: [
    { id: 'mistral-large-latest', name: 'Mistral Large', supportsImage: true },
    { id: 'mistral-medium-latest', name: 'Mistral Medium', supportsImage: true },
    { id: 'mistral-small-latest', name: 'Mistral Small', supportsImage: true },
    { id: 'codestral-latest', name: 'Codestral' },
  ],
  loginBlockedReason: 'Mistral 官方没有本服务可发起的登录流程——请去 Mistral 控制台（console.mistral.ai）建一个 API KEY 后粘贴导入。',
}

export const mistralProvider = {
  ...makeApiKeyProvider(MISTRAL_CONFIG),
  // ⚠️ 判别式必须在本文件**显式**出现（见 `openai.ts` 同款说明）。
  matchesShape(input: Record<string, unknown>): boolean {
    return input['provider'] === MISTRAL_PROVIDER_ID
  },
}
