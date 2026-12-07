/**
 * Grok（xAI） 官方直连（`grok`）供应商适配器。
 *
 * ## 协议（官方文档，公开端点）
 *
 * - 对话：`POST https://api.x.ai/v1/chat/completions`，`Authorization: Bearer <KEY>`，`stream: true`；
 * - 模型目录：`GET https://api.x.ai/v1/models`。
 *
 * xAI 的 OpenAI 兼容端点。
 *
 * ## 模型表（静态回落）
 *
 * `grok-4` / `grok-4-fast-reasoning` / `grok-3` / `grok-3-mini`，名字取自Grok（xAI）官方公开的模型名。
 * `contextWindow` / `maxOutput` 未填 = 0（未知，不编数字）。
 * ⚠️ 静态表只在上游目录拉不到时用；用户在导入时填了 `models` 就以填的为准。
 *
 * ## 凭据
 *
 * ```json
 * { "provider": "grok", "apiKey": "…", "nickname": "我的 Grok（xAI）" }
 * ```
 * ⚠️ 不支持裸字符串导入（见 `api-key-chat.ts`）。
 */

import { makeApiKeyProvider, type ApiKeyProviderConfig } from './api-key-chat.js'

export const GROK_PROVIDER_ID = 'grok'
export const GROK_BASE_URL = 'https://api.x.ai/v1'

export const GROK_CONFIG: ApiKeyProviderConfig = {
  id: GROK_PROVIDER_ID,
  name: 'Grok（xAI）',
  baseUrl: GROK_BASE_URL,
  authStyle: 'bearer',
  models: [
    { id: 'grok-4', name: 'Grok 4', supportsImage: true },
    { id: 'grok-4-fast-reasoning', name: 'Grok 4 Fast Reasoning', supportsImage: true },
    { id: 'grok-3', name: 'Grok 3', supportsImage: true },
    { id: 'grok-3-mini', name: 'Grok 3 Mini', supportsImage: true },
  ],
  loginBlockedReason: 'xAI 官方没有本服务可发起的登录流程——请去 xAI 控制台（console.x.ai）建一个 API KEY 后粘贴导入。',
}

export const grokProvider = {
  ...makeApiKeyProvider(GROK_CONFIG),
  // ⚠️ 判别式必须在本文件**显式**出现（见 `openai.ts` 同款说明）。
  matchesShape(input: Record<string, unknown>): boolean {
    return input['provider'] === GROK_PROVIDER_ID
  },
}
