/**
 * 文心千帆（百度） 官方直连（`wenxin`）供应商适配器。
 *
 * ## 协议（官方文档，公开端点）
 *
 * - 对话：`POST https://qianfan.baidubce.com/v2/chat/completions`，`Authorization: Bearer <KEY>`，`stream: true`；
 * - 模型目录：`GET https://qianfan.baidubce.com/v2/models`。
 *
 * 百度千帆的 OpenAI 兼容端点（`/v2`）。
 *
 * ⚠️ **鉴权形态**：这里 `apiKey` 字段填的是千帆的 **access_token**
 * （Bearer 头直发）。access_token 有有效期（一般 30 天），过期要重新拿；
 * 用 AK/SK 自动换 access_token 的续期逻辑**还没做**——过期后请重新导入。
 * 千帆控制台里 access_token 是用应用的 API Key / Secret Key 换来的，
 * 别把 AK/SK 本身当 apiKey 填（会 401）。
 *
 * ## 模型表（静态回落）
 *
 * `ernie-4.5-turbo` / `ernie-4.5` / `ernie-x1-turbo-32k` / `ernie-3.5-8k`，名字取自文心千帆（百度）官方公开的模型名。
 * `contextWindow` / `maxOutput` 未填 = 0（未知，不编数字）。
 * ⚠️ 静态表只在上游目录拉不到时用；用户在导入时填了 `models` 就以填的为准。
 *
 * ## 凭据
 *
 * ```json
 * { "provider": "wenxin", "apiKey": "…", "nickname": "我的 文心千帆（百度）" }
 * ```
 * ⚠️ 不支持裸字符串导入（见 `api-key-chat.ts`）。
 */

import { makeApiKeyProvider, type ApiKeyProviderConfig } from './api-key-chat.js'

export const WENXIN_PROVIDER_ID = 'wenxin'
export const WENXIN_BASE_URL = 'https://qianfan.baidubce.com/v2'

export const WENXIN_CONFIG: ApiKeyProviderConfig = {
  id: WENXIN_PROVIDER_ID,
  name: '文心千帆（百度）',
  baseUrl: WENXIN_BASE_URL,
  authStyle: 'bearer',
  models: [
    { id: 'ernie-4.5-turbo', name: 'ERNIE 4.5 Turbo', supportsImage: true },
    { id: 'ernie-4.5', name: 'ERNIE 4.5', supportsImage: true },
    { id: 'ernie-x1-turbo-32k', name: 'ERNIE X1 Turbo 32K', supportsImage: true },
    { id: 'ernie-3.5-8k', name: 'ERNIE 3.5 8K' },
  ],
  loginBlockedReason: '百度千帆官方没有本服务可发起的登录流程——请去千帆大模型平台（qianfan.baidubce.com）建好应用、拿到 access_token 后粘贴导入。',
}

export const wenxinProvider = {
  ...makeApiKeyProvider(WENXIN_CONFIG),
  // ⚠️ 判别式必须在本文件**显式**出现（见 `openai.ts` 同款说明）。
  matchesShape(input: Record<string, unknown>): boolean {
    return input['provider'] === WENXIN_PROVIDER_ID
  },
}
