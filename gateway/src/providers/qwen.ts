/**
 * 通义千问（Qwen） 官方直连（`qwen`）供应商适配器。
 *
 * ## 协议（官方文档，公开端点）
 *
 * - 对话：`POST https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions`，`Authorization: Bearer <KEY>`，`stream: true`；
 * - 模型目录：`GET https://dashscope.aliyuncs.com/compatible-mode/v1/models`。
 *
 * DashScope 的 OpenAI 兼容模式（`/compatible-mode/v1`）。
 *
 * ## 模型表（静态回落）
 *
 * `qwen3-max` / `qwen3-plus` / `qwen-max` / `qwen-plus` / `qwen-turbo`，名字取自通义千问（Qwen）官方公开的模型名。
 * `contextWindow` / `maxOutput` 未填 = 0（未知，不编数字）。
 * ⚠️ 静态表只在上游目录拉不到时用；用户在导入时填了 `models` 就以填的为准。
 *
 * ## 凭据
 *
 * ```json
 * { "provider": "qwen", "apiKey": "…", "nickname": "我的 通义千问（Qwen）" }
 * ```
 * ⚠️ 不支持裸字符串导入（见 `api-key-chat.ts`）。
 */

import { makeApiKeyProvider, type ApiKeyProviderConfig } from './api-key-chat.js'

export const QWEN_PROVIDER_ID = 'qwen'
export const QWEN_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1'

export const QWEN_CONFIG: ApiKeyProviderConfig = {
  id: QWEN_PROVIDER_ID,
  name: '通义千问（Qwen）',
  baseUrl: QWEN_BASE_URL,
  authStyle: 'bearer',
  models: [
    { id: 'qwen3-max', name: 'Qwen3 Max', supportsImage: true },
    { id: 'qwen3-plus', name: 'Qwen3 Plus', supportsImage: true },
    { id: 'qwen-max', name: 'Qwen Max', supportsImage: true },
    { id: 'qwen-plus', name: 'Qwen Plus', supportsImage: true },
    { id: 'qwen-turbo', name: 'Qwen Turbo', supportsImage: true },
  ],
  loginBlockedReason: '通义千问官方没有本服务可发起的登录流程——请去阿里云百炼（bailian.console.aliyun.com）建一个 API KEY 后粘贴导入。',
}

export const qwenProvider = {
  ...makeApiKeyProvider(QWEN_CONFIG),
  // ⚠️ 判别式必须在本文件**显式**出现（见 `openai.ts` 同款说明）。
  matchesShape(input: Record<string, unknown>): boolean {
    return input['provider'] === QWEN_PROVIDER_ID
  },
}
