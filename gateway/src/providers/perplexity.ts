/**
 * Perplexity 官方直连（`perplexity`）供应商适配器。
 *
 * ## 协议（官方文档，公开端点）
 *
 * - 对话：`POST https://api.perplexity.ai/chat/completions`，`Authorization: Bearer <KEY>`，`stream: true`；
 * - 模型目录：`GET https://api.perplexity.ai/models`。
 *
 * Perplexity 的 OpenAI 兼容端点（注意：baseUrl 末尾**没有** `/v1`，对话就是 `POST https://api.perplexity.ai/chat/completions`）。
 *
 * ## 模型表（静态回落）
 *
 * `sonar` / `sonar-pro` / `sonar-reasoning` / `sonar-reasoning-pro`，名字取自Perplexity官方公开的模型名。
 * `contextWindow` / `maxOutput` 未填 = 0（未知，不编数字）。
 * ⚠️ 静态表只在上游目录拉不到时用；用户在导入时填了 `models` 就以填的为准。
 *
 * ## 凭据
 *
 * ```json
 * { "provider": "perplexity", "apiKey": "…", "nickname": "我的 Perplexity" }
 * ```
 * ⚠️ 不支持裸字符串导入（见 `api-key-chat.ts`）。
 */

import { makeApiKeyProvider, type ApiKeyProviderConfig } from './api-key-chat.js'

export const PERPLEXITY_PROVIDER_ID = 'perplexity'
export const PERPLEXITY_BASE_URL = 'https://api.perplexity.ai'

export const PERPLEXITY_CONFIG: ApiKeyProviderConfig = {
  id: PERPLEXITY_PROVIDER_ID,
  name: 'Perplexity',
  baseUrl: PERPLEXITY_BASE_URL,
  authStyle: 'bearer',
  models: [
    { id: 'sonar', name: 'Sonar' },
    { id: 'sonar-pro', name: 'Sonar Pro' },
    { id: 'sonar-reasoning', name: 'Sonar Reasoning' },
    { id: 'sonar-reasoning-pro', name: 'Sonar Reasoning Pro' },
  ],
  loginBlockedReason: 'Perplexity 官方没有本服务可发起的登录流程——请去 Perplexity 设置页（perplexity.ai/settings/api）建一个 API KEY 后粘贴导入。',
}

export const perplexityProvider = {
  ...makeApiKeyProvider(PERPLEXITY_CONFIG),
  // ⚠️ 判别式必须在本文件**显式**出现（见 `openai.ts` 同款说明）。
  matchesShape(input: Record<string, unknown>): boolean {
    return input['provider'] === PERPLEXITY_PROVIDER_ID
  },
}
