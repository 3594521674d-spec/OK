/**
 * 腾讯混元（Hunyuan） 官方直连（`hunyuan`）供应商适配器。
 *
 * ## 协议（官方文档，公开端点）
 *
 * - 对话：`POST https://api.hunyuan.cloud.tencent.com/v1/chat/completions`，`Authorization: Bearer <KEY>`，`stream: true`；
 * - 模型目录：`GET https://api.hunyuan.cloud.tencent.com/v1/models`。
 *
 * 腾讯混元的 OpenAI 兼容端点。
 *
 * ## 模型表（静态回落）
 *
 * `hunyuan-turbos-latest` / `hunyuan-large` / `hunyuan-t1-latest`，名字取自腾讯混元（Hunyuan）官方公开的模型名。
 * `contextWindow` / `maxOutput` 未填 = 0（未知，不编数字）。
 * ⚠️ 静态表只在上游目录拉不到时用；用户在导入时填了 `models` 就以填的为准。
 *
 * ## 凭据
 *
 * ```json
 * { "provider": "hunyuan", "apiKey": "…", "nickname": "我的 腾讯混元（Hunyuan）" }
 * ```
 * ⚠️ 不支持裸字符串导入（见 `api-key-chat.ts`）。
 */

import { makeApiKeyProvider, type ApiKeyProviderConfig } from './api-key-chat.js'

export const HUNYUAN_PROVIDER_ID = 'hunyuan'
export const HUNYUAN_BASE_URL = 'https://api.hunyuan.cloud.tencent.com/v1'

export const HUNYUAN_CONFIG: ApiKeyProviderConfig = {
  id: HUNYUAN_PROVIDER_ID,
  name: '腾讯混元（Hunyuan）',
  baseUrl: HUNYUAN_BASE_URL,
  authStyle: 'bearer',
  models: [
    { id: 'hunyuan-turbos-latest', name: '混元 TurboS', supportsImage: true },
    { id: 'hunyuan-large', name: '混元 Large', supportsImage: true },
    { id: 'hunyuan-t1-latest', name: '混元 T1（思考）', supportsImage: true },
  ],
  loginBlockedReason: '腾讯混元官方没有本服务可发起的登录流程——请去腾讯云控制台（console.cloud.tencent.com/hunyuan）开通混元、建一个 API KEY 后粘贴导入。',
}

export const hunyuanProvider = {
  ...makeApiKeyProvider(HUNYUAN_CONFIG),
  // ⚠️ 判别式必须在本文件**显式**出现（见 `openai.ts` 同款说明）。
  matchesShape(input: Record<string, unknown>): boolean {
    return input['provider'] === HUNYUAN_PROVIDER_ID
  },
}
