/**
 * OpenAI 官方直连（`openai`）供应商适配器。
 *
 * ## 协议（官方文档，公开端点）
 *
 * - 对话：`POST https://api.openai.com/v1/chat/completions`，`Authorization: Bearer <KEY>`，`stream: true`；
 * - 模型目录：`GET https://api.openai.com/v1/models`；
 * - TTS：`POST https://api.openai.com/v1/audio/speech`（网关 `/v1/audio/speech` 走本家账号，见 `gateway/audio.ts`）。
 *
 * ## 模型表（静态回落）
 *
 * 静态表只在上游目录拉不到时用，名字取自 OpenAI 官方公开的模型名
 * （2026-11-18 时点的旗舰线；`gpt-5` / `gpt-5-mini` / `gpt-5-nano` /
 * `gpt-4.1` / `gpt-4.1-mini` / `o4-mini`）。`contextWindow` / `maxOutput`
 * 未填 = 0（未知，不编数字）。
 *
 * ## 凭据
 *
 * ```json
 * { "provider": "openai", "apiKey": "sk-…", "models": ["gpt-5"], "nickname": "我的 OpenAI" }
 * ```
 * ⚠️ 不支持裸字符串导入（`sk-…` 与 DeepSeek 前缀相同，无法区分，
 * 见 `api-key-chat.ts`）。
 */

import { makeApiKeyProvider, type ApiKeyProviderConfig } from './api-key-chat.js'

export const OPENAI_PROVIDER_ID = 'openai'
export const OPENAI_BASE_URL = 'https://api.openai.com/v1'

export const OPENAI_CONFIG: ApiKeyProviderConfig = {
  id: OPENAI_PROVIDER_ID,
  name: 'OpenAI',
  baseUrl: OPENAI_BASE_URL,
  authStyle: 'bearer',
  models: [
    { id: 'gpt-5', name: 'GPT-5', supportsImage: true },
    { id: 'gpt-5-mini', name: 'GPT-5 mini', supportsImage: true },
    { id: 'gpt-5-nano', name: 'GPT-5 nano', supportsImage: true },
    { id: 'gpt-4.1', name: 'GPT-4.1', supportsImage: true },
    { id: 'gpt-4.1-mini', name: 'GPT-4.1 mini', supportsImage: true },
    { id: 'o4-mini', name: 'o4-mini' },
  ],
  loginBlockedReason: 'OpenAI 官方没有本服务可发起的登录流程——请去 platform.openai.com 建一个 API KEY 后粘贴导入。',
}

export const openaiProvider = {
  ...makeApiKeyProvider(OPENAI_CONFIG),
  // ⚠️ 判别式必须在本文件**显式**出现：`tests/providers.test.ts` 会按文件
  // 文本扫 `matchesShape`（工厂内部的定义扫不到，会被当成缺判别式）。
  // 只认 `provider` 字段等于本家 id（`sk-…` 与 DeepSeek 前缀相同，
  // 靠 KEY 形状无法区分，绝不能按 KEY 抢凭据）。
  matchesShape(input: Record<string, unknown>): boolean {
    return input['provider'] === OPENAI_PROVIDER_ID
  },
}
