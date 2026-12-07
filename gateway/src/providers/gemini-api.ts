/**
 * Gemini 官方直连（`gemini-api`，Google AI Studio）供应商适配器。
 *
 * ## 协议（Google AI Studio 的 OpenAI 兼容端点，官方文档）
 *
 * Google AI Studio 提供 OpenAI 兼容入口：
 * - 对话：`POST https://generativelanguage.googleapis.com/v1beta/openai/chat/completions`，
 *   鉴权头是 `x-goog-api-key: <KEY>`（**不是** Bearer）；
 * - 模型目录：`GET https://generativelanguage.googleapis.com/v1beta/openai/models`。
 *
 * ⚠️ 与本项目已有的 `gemini` 供应商**不是一家**：那家是 Cloud Code
 * Assist / Antigravity 免费线（OAuth 凭据、私有信封协议）；这家是
 * Google AI Studio 的 API KEY 直连（按量计费）。两者模型名、计费、
 * 凭据形态都不同，故用不同 id（`gemini` vs `gemini-api`），不合并。
 *
 * ## 模型表（静态回落）
 *
 * `gemini-2.5-pro` / `gemini-2.5-flash` / `gemini-2.5-flash-lite`，
 * 名字取自 Google 官方公开的模型名。`contextWindow` / `maxOutput`
 * 未填 = 0（未知，不编数字）。
 *
 * ## 凭据
 *
 * ```json
 * { "provider": "gemini-api", "apiKey": "AIza…", "nickname": "我的 Gemini" }
 * ```
 * ⚠️ 不支持裸字符串导入（见 `api-key-chat.ts`）。
 */

import { makeApiKeyProvider, type ApiKeyProviderConfig } from './api-key-chat.js'

export const GEMINI_API_PROVIDER_ID = 'gemini-api'
export const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai'

export const GEMINI_API_CONFIG: ApiKeyProviderConfig = {
  id: GEMINI_API_PROVIDER_ID,
  name: 'Gemini（AI Studio）',
  baseUrl: GEMINI_API_BASE_URL,
  authStyle: 'x-goog-api-key',
  models: [
    { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', supportsImage: true },
    { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', supportsImage: true },
    { id: 'gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash-Lite', supportsImage: true },
  ],
  loginBlockedReason: 'Gemini AI Studio 没有本服务可发起的登录流程——请去 Google AI Studio 建一个 API KEY 后粘贴导入。',
}

export const geminiApiProvider = {
  ...makeApiKeyProvider(GEMINI_API_CONFIG),
  // ⚠️ 判别式必须在本文件**显式**出现（见 `openai.ts` 同款说明）。
  matchesShape(input: Record<string, unknown>): boolean {
    return input['provider'] === GEMINI_API_PROVIDER_ID
  },
}
