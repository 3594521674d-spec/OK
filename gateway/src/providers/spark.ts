/**
 * 讯飞星火（Spark） 官方直连（`spark`）供应商适配器。
 *
 * ## 协议（官方文档，公开端点）
 *
 * - 对话：`POST https://spark-api-open.xf-yun.com/v1/chat/completions`，`Authorization: Bearer <KEY>`，`stream: true`；
 * - 模型目录：`GET https://spark-api-open.xf-yun.com/v1/models`。
 *
 * 讯飞星火的 OpenAI 兼容端点（`/v1`）。
 *
 * ⚠️ **鉴权形态**：这里 `apiKey` 字段填的是应用的 **APIPassword**
 * （Bearer 头直发），**不是** APIKey / APISecret——那两个属于旧的
 * WebSocket 接口，填了会 401。另：讯飞新出的 Spark X 系列模型走
 * MaaS 新端点（`maas-api.cn-huabei-1.xf-yun.com/v2`），不在这个
 * `/v1` 端点上；本文件只接任务指定的 `/v1` 端点。
 *
 * ⚠️ **未接真实上游验证**：只按公开文档接的 Bearer + APIPassword，
 * 第一次真实对话才算验证；若 401，先确认填的是 APIPassword 且已在
 * 控制台给应用开通对应模型版本（Lite / Pro / Max / 4.0Ultra）。
 *
 * ## 模型表（静态回落）
 *
 * `4.0Ultra` / `generalv3` / `pro-128k` / `lite`，名字取自讯飞星火（Spark）官方公开的模型名。
 * `contextWindow` / `maxOutput` 未填 = 0（未知，不编数字）。
 * ⚠️ 静态表只在上游目录拉不到时用；用户在导入时填了 `models` 就以填的为准。
 *
 * ## 凭据
 *
 * ```json
 * { "provider": "spark", "apiKey": "…", "nickname": "我的 讯飞星火（Spark）" }
 * ```
 * ⚠️ 不支持裸字符串导入（见 `api-key-chat.ts`）。
 */

import { makeApiKeyProvider, type ApiKeyProviderConfig } from './api-key-chat.js'

export const SPARK_PROVIDER_ID = 'spark'
export const SPARK_BASE_URL = 'https://spark-api-open.xf-yun.com/v1'

export const SPARK_CONFIG: ApiKeyProviderConfig = {
  id: SPARK_PROVIDER_ID,
  name: '讯飞星火（Spark）',
  baseUrl: SPARK_BASE_URL,
  authStyle: 'bearer',
  models: [
    { id: '4.0Ultra', name: '星火 4.0 Ultra' },
    { id: 'generalv3', name: '星火 V3.5' },
    { id: 'pro-128k', name: '星火 Pro 128K' },
    { id: 'lite', name: '星火 Lite（免费）' },
  ],
  loginBlockedReason: '讯飞星火官方没有本服务可发起的登录流程——请去讯飞开放平台（console.xfyun.cn）建应用、拿到 APIPassword 后粘贴导入。',
}

export const sparkProvider = {
  ...makeApiKeyProvider(SPARK_CONFIG),
  // ⚠️ 判别式必须在本文件**显式**出现（见 `openai.ts` 同款说明）。
  matchesShape(input: Record<string, unknown>): boolean {
    return input['provider'] === SPARK_PROVIDER_ID
  },
}
