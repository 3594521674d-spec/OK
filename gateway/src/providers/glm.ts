/**
 * 智谱 GLM 官方直连（`glm`）供应商适配器。
 *
 * ## 协议（官方文档，公开端点）
 *
 * - 对话：`POST https://open.bigmodel.cn/api/paas/v4/chat/completions`，`Authorization: Bearer <KEY>`，`stream: true`；
 * - 模型目录：`GET https://open.bigmodel.cn/api/paas/v4/models`。
 *
 * 智谱 BigModel 开放平台的 OpenAI 兼容端点（`/api/paas/v4`）。
 *
 * ## 模型表（静态回落）
 *
 * `glm-4.6` / `glm-4.5` / `glm-4.5-air` / `glm-4.5-flash`，名字取自智谱 GLM官方公开的模型名。
 * `contextWindow` / `maxOutput` 未填 = 0（未知，不编数字）。
 * ⚠️ 静态表只在上游目录拉不到时用；用户在导入时填了 `models` 就以填的为准。
 *
 * ## 凭据
 *
 * ```json
 * { "provider": "glm", "apiKey": "…", "nickname": "我的 智谱 GLM" }
 * ```
 * ⚠️ 不支持裸字符串导入（见 `api-key-chat.ts`）。
 */

import { makeApiKeyProvider, type ApiKeyProviderConfig } from './api-key-chat.js'

export const GLM_PROVIDER_ID = 'glm'
export const GLM_BASE_URL = 'https://open.bigmodel.cn/api/paas/v4'

export const GLM_CONFIG: ApiKeyProviderConfig = {
  id: GLM_PROVIDER_ID,
  name: '智谱 GLM',
  baseUrl: GLM_BASE_URL,
  authStyle: 'bearer',
  models: [
    { id: 'glm-4.6', name: 'GLM-4.6', supportsImage: true },
    { id: 'glm-4.5', name: 'GLM-4.5', supportsImage: true },
    { id: 'glm-4.5-air', name: 'GLM-4.5-Air', supportsImage: true },
    { id: 'glm-4.5-flash', name: 'GLM-4.5-Flash', supportsImage: true },
  ],
  loginBlockedReason: '智谱官方没有本服务可发起的登录流程——请去智谱开放平台（open.bigmodel.cn）建一个 API KEY 后粘贴导入。',
}

export const glmProvider = {
  ...makeApiKeyProvider(GLM_CONFIG),
  // ⚠️ 判别式必须在本文件**显式**出现（见 `openai.ts` 同款说明）。
  matchesShape(input: Record<string, unknown>): boolean {
    return input['provider'] === GLM_PROVIDER_ID
  },
}
