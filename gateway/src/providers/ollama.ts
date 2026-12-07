/**
 * Ollama 本地直连（`ollama`）供应商适配器。
 *
 * ## 协议（Ollama 的 OpenAI 兼容端点）
 *
 * - 对话：`POST {base}/chat/completions`，`stream: true`；
 * - 模型目录：`GET {base}/models`（Ollama 原生是 `/api/tags`，但
 *   OpenAI 兼容层同样提供 `/v1/models`）。
 *
 * ## 与其它直连家不同的三点
 *
 * 1. **不鉴权**：Ollama 默认不校验 KEY。导入时 `apiKey` 可空——
 *    解析层没填时自动补一个占位值 `ollama`（只用来走通共享助手
 *    的必填校验，不会发给任何计费系统；Ollama 本身会忽略它）。
 * 2. **默认地址是本机**：`http://localhost:11434/v1`。网关必须能连到
 *    这台 Ollama 才行——跑在阿里云 FC 上的网关**一般连不上**郝爷
 *    手机/电脑上的 Ollama（`localhost` 指的是 FC 实例自己）。
 *    要用它，网关得部署在 Ollama 同一台机器/同一个内网里，
 *    或把 `baseUrl` 改成 Ollama 的局域网/公网地址。
 * 3. **模型是本地拉好的**：静态表只是常见模型的示例（`llama3.1` /
 *    `qwen3` / `deepseek-r1` / `mistral` / `gemma3`），实际以
 *    `ollama list` 拉好的为准——导入时填 `models` 就以填的为准。
 *
 * ## 模型表（静态回落）
 *
 * 见上。`contextWindow` / `maxOutput` 未填 = 0（未知，不编数字）。
 *
 * ## 凭据
 *
 * ```json
 * { "provider": "ollama", "baseUrl": "http://localhost:11434/v1", "models": ["qwen3"] }
 * ```
 * ⚠️ 不支持裸字符串导入（见 `api-key-chat.ts`）。
 */

import { makeApiKeyProvider, type ApiKeyProviderConfig } from './api-key-chat.js'

export const OLLAMA_PROVIDER_ID = 'ollama'
export const OLLAMA_BASE_URL = 'http://localhost:11434/v1'
/** 没填 KEY 时补的占位值（Ollama 不鉴权，见文件头）。 */
export const OLLAMA_DUMMY_API_KEY = 'ollama'

export const OLLAMA_CONFIG: ApiKeyProviderConfig = {
  id: OLLAMA_PROVIDER_ID,
  name: 'Ollama（本地）',
  baseUrl: OLLAMA_BASE_URL,
  authStyle: 'bearer',
  models: [
    { id: 'llama3.1', name: 'Llama 3.1' },
    { id: 'qwen3', name: 'Qwen3' },
    { id: 'deepseek-r1', name: 'DeepSeek R1' },
    { id: 'mistral', name: 'Mistral' },
    { id: 'gemma3', name: 'Gemma 3' },
  ],
  loginBlockedReason: 'Ollama 是本地服务，没有登录流程——本机装好 Ollama、拉好模型后直接导入即可（apiKey 可空；但网关必须能连到这台 Ollama，FC 上一般连不上，见文件头）。',
  checkinBlockedReason: 'Ollama 是本地服务，没有签到机制（本地模型免费跑，不按量计费）。',
}

const baseProvider = makeApiKeyProvider(OLLAMA_CONFIG)

export const ollamaProvider = {
  ...baseProvider,
  // ⚠️ 判别式必须在本文件**显式**出现（见 `openai.ts` 同款说明）。
  matchesShape(input: Record<string, unknown>): boolean {
    return input['provider'] === OLLAMA_PROVIDER_ID
  },
  // ⚠️ 唯一与共享助手不同的地方：Ollama 不鉴权，`apiKey` 可空。
  // 没填时补占位值再调共享解析（uid 指纹、Base URL、模型表都走同一套）。
  parseCredential(input: unknown) {
    if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
      const source = input as Record<string, unknown>
      const hasKey = ['apiKey', 'api_key', 'key'].some(
        (k) => typeof source[k] === 'string' && (source[k] as string).trim() !== '',
      )
      if (!hasKey) {
        return baseProvider.parseCredential({ ...source, apiKey: OLLAMA_DUMMY_API_KEY })
      }
    }
    return baseProvider.parseCredential(input)
  },
}
