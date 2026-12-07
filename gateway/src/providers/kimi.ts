/**
 * Kimi（Moonshot） 官方直连（`kimi`）供应商适配器。
 *
 * ## 协议（官方文档，公开端点）
 *
 * - 对话：`POST https://api.moonshot.cn/v1/chat/completions`，`Authorization: Bearer <KEY>`，`stream: true`；
 * - 模型目录：`GET https://api.moonshot.cn/v1/models`。
 *
 * Moonshot AI 开放平台的 OpenAI 兼容端点。
 *
 * ## 模型表（静态回落）
 *
 * `kimi-k2-0905` / `kimi-k2-thinking` / `moonshot-v1-8k` / `moonshot-v1-32k` / `moonshot-v1-128k`，名字取自Kimi（Moonshot）官方公开的模型名。
 * `contextWindow` / `maxOutput` 未填 = 0（未知，不编数字）。
 * ⚠️ 静态表只在上游目录拉不到时用；用户在导入时填了 `models` 就以填的为准。
 *
 * ## 凭据
 *
 * ```json
 * { "provider": "kimi", "apiKey": "…", "nickname": "我的 Kimi（Moonshot）" }
 * ```
 * ⚠️ 不支持裸字符串导入（见 `api-key-chat.ts`）。
 */

import { makeApiKeyProvider, type ApiKeyProviderConfig } from './api-key-chat.js'

export const KIMI_PROVIDER_ID = 'kimi'
export const KIMI_BASE_URL = 'https://api.moonshot.cn/v1'

export const KIMI_CONFIG: ApiKeyProviderConfig = {
  id: KIMI_PROVIDER_ID,
  name: 'Kimi（Moonshot）',
  baseUrl: KIMI_BASE_URL,
  authStyle: 'bearer',
  models: [
    { id: 'kimi-k2-0905', name: 'Kimi K2', supportsImage: true },
    { id: 'kimi-k2-thinking', name: 'Kimi K2 Thinking', supportsImage: true },
    { id: 'moonshot-v1-8k', name: 'Moonshot V1 8K' },
    { id: 'moonshot-v1-32k', name: 'Moonshot V1 32K' },
    { id: 'moonshot-v1-128k', name: 'Moonshot V1 128K' },
  ],
  loginBlockedReason: 'Moonshot 官方没有本服务可发起的登录流程——请去 Moonshot 开放平台（platform.moonshot.cn）建一个 API KEY 后粘贴导入。',
}

export const kimiProvider = {
  ...makeApiKeyProvider(KIMI_CONFIG),
  // ⚠️ 判别式必须在本文件**显式**出现（见 `openai.ts` 同款说明）。
  matchesShape(input: Record<string, unknown>): boolean {
    return input['provider'] === KIMI_PROVIDER_ID
  },
}
