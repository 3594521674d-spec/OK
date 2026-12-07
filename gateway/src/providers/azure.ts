/**
 * Azure OpenAI 官方直连（`azure`）供应商适配器。
 *
 * ## 为什么不能复用 `api-key-chat.ts` 的共享助手
 *
 * Azure OpenAI 虽然是 OpenAI 兼容形态，但三处不同，共享助手装不下：
 *
 * 1. **鉴权头不同**：不是 `Authorization: Bearer <KEY>`，而是
 *    `api-key: <KEY>`；
 * 2. **地址里带部署名**：对话地址是
 *    `{base}/chat/completions?api-version=<版本>`，其中 `base` =
 *    `https://<资源名>.openai.azure.com/openai/deployments/<部署名>`，
 *    且 `api-version` 查询参数**必填**（不带会 400）；
 * 3. **模型 = 部署名**：Azure 没有全局模型目录，模型名就是用户自己
 *    在资源里建的**部署名**（如 `gpt-4o`），每家资源都不一样。
 *
 * 故本文件复用共享助手的**凭据解析**（`parseApiKeyCredential`，
 * KEY / Base URL / models / modelMap 口径与其它直连家一致），
 * 对话与模型目录自己写。
 *
 * ## 凭据（`/admin/import` 接受的 JSON）
 *
 * ```json
 * {
 *   "provider": "azure",
 *   "apiKey": "…",
 *   "baseUrl": "https://<资源名>.openai.azure.com/openai/deployments/<部署名>",
 *   "apiVersion": "2024-10-21",
 *   "models": ["<部署名>"],
 *   "nickname": "我的 Azure"
 * }
 * ```
 *
 * - `baseUrl` **必填且必须是完整地址**：资源地址 + `/openai/deployments/` +
 *   部署名（不填或只填到 `https://<资源名>.openai.azure.com` 会直接报错，
 *   不猜部署名）。占位默认值只是为了走通解析，解析后会校验、拒绝它。
 * - `apiVersion` 可选（不填用 `2024-10-21`；Azure 会定期出新版本，
 *   旧版本被下线时会报 400，届时改这个字段即可）。
 * - `models` 填部署名；不填时模型目录从
 *   `GET {资源根}/openai/deployments?api-version=…` 拉（能拉到就说明
 *   KEY 有效；拉不到时回落静态表）。
 * - ⚠️ 不支持裸字符串导入（见 `api-key-chat.ts`）。
 *
 * ## 模型表（静态回落）
 *
 * `gpt-4o` / `gpt-5` / `gpt-4.1` 只是示例部署名——Azure 的部署名是
 * 用户自己起的，**一定以导入时填的 `models` / 上游部署列表为准**。
 * `contextWindow` / `maxOutput` 未填 = 0（未知，不编数字）。
 *
 * ## 局限（未接真实上游验证）
 *
 * 只按 Azure 公开文档实现，未连真实 Azure 资源验证过。
 * 第一次真实对话才算验证；若 400，先核对 `apiVersion` 是否还有效
 * （Azure 下线旧版本时报 400）与部署名是否与 `model` 字段一致。
 */

import { ProviderError } from './types.js'
import type {
  ChatRequest,
  Provider,
  ProviderCredential,
  ProviderModel,
} from './types.js'
import {
  apiKeyConfiguredModelsOf,
  apiKeyExternalModelOf,
  apiKeyToProviderModels,
  apiKeyUpstreamModelOf,
  parseApiKeyCredential,
  type ApiKeyProviderConfig,
} from './api-key-chat.js'

export const AZURE_PROVIDER_ID = 'azure'
/**
 * 占位默认值（解析后会被拒绝，见 `parseAzureCredential`）。
 *
 * ⚠️ 只是为了让共享解析走通而设的合法 URL，**不是**能用的地址——
 * 用户必须填自己的资源地址 + 部署名。
 */
export const AZURE_BASE_URL_PLACEHOLDER = 'https://YOUR-RESOURCE.openai.azure.com/openai/deployments/YOUR-DEPLOYMENT'
export const AZURE_DEFAULT_API_VERSION = '2024-10-21'
export const AZURE_CHAT_TIMEOUT_MS = 120_000
export const AZURE_LIST_TIMEOUT_MS = 20_000

/** `extras` 的键名。 */
export const EXTRA_AZURE_API_VERSION = 'apiVersion'

export const AZURE_CONFIG: ApiKeyProviderConfig = {
  id: AZURE_PROVIDER_ID,
  name: 'Azure OpenAI',
  baseUrl: AZURE_BASE_URL_PLACEHOLDER,
  authStyle: 'bearer',
  models: [
    { id: 'gpt-4o', name: 'GPT-4o（部署名示例）', supportsImage: true },
    { id: 'gpt-5', name: 'GPT-5（部署名示例）', supportsImage: true },
    { id: 'gpt-4.1', name: 'GPT-4.1（部署名示例）', supportsImage: true },
  ],
  loginBlockedReason: 'Azure OpenAI 没有本服务可发起的登录流程——请去 Azure 门户（portal.azure.com）建资源、建部署、拿到 KEY 后粘贴导入（baseUrl 必须填完整地址，见文件头）。',
}

function readString(source: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

/** 剥离 `{credential:{…}}` / `{credentials:{…}}` / `{data:{…}}` 包装层。 */
function unwrap(source: Record<string, unknown>): Record<string, unknown> {
  for (const key of ['credential', 'credentials', 'data']) {
    const nested = source[key]
    if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
      return nested as Record<string, unknown>
    }
  }
  return source
}

/** 从凭据里读 api-version（缺失用默认）。 */
export function azureApiVersionOf(credential: ProviderCredential): string {
  const v = credential.extras[EXTRA_AZURE_API_VERSION]
  return typeof v === 'string' && v !== '' ? v : AZURE_DEFAULT_API_VERSION
}

/** 从凭据里读 Base URL（去查询串；缺失返回占位符）。 */
function azureBaseUrlOf(credential: ProviderCredential): string {
  const v = credential.extras['baseUrl']
  if (typeof v !== 'string' || v === '') return AZURE_BASE_URL_PLACEHOLDER
  return v.split('?')[0]!.replace(/\/+$/, '')
}

/** 从部署地址反推资源根地址（`…/openai/deployments/<部署名>` → `…`）。 */
export function azureResourceRootOf(baseUrl: string): string | undefined {
  const marker = '/openai/deployments/'
  const idx = baseUrl.indexOf(marker)
  if (idx <= 0) return undefined
  return baseUrl.slice(0, idx)
}

export function parseAzureCredential(input: unknown): ProviderCredential {
  const credential = parseApiKeyCredential(AZURE_CONFIG, input)
  const baseUrl = azureBaseUrlOf(credential)
  if (baseUrl === AZURE_BASE_URL_PLACEHOLDER) {
    throw new ProviderError({
      provider: AZURE_PROVIDER_ID,
      message: 'Azure 的 `baseUrl` 必须填完整地址：https://<资源名>.openai.azure.com/openai/deployments/<部署名>（只填资源地址猜不出部署名）。',
    })
  }
  if (azureResourceRootOf(baseUrl) === undefined) {
    throw new ProviderError({
      provider: AZURE_PROVIDER_ID,
      message: 'Azure 的 `baseUrl` 格式不对：应为 https://<资源名>.openai.azure.com/openai/deployments/<部署名>。',
    })
  }
  // api-version：用户填了就记下来（可覆盖默认），不填用默认。
  let apiVersion = AZURE_DEFAULT_API_VERSION
  if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
    const source = unwrap(input as Record<string, unknown>)
    apiVersion = readString(source, ['apiVersion', 'api_version']) ?? AZURE_DEFAULT_API_VERSION
  }
  return {
    ...credential,
    extras: { ...credential.extras, [EXTRA_AZURE_API_VERSION]: apiVersion },
  }
}

function toProviderModels(ids: readonly string[]): ProviderModel[] {
  return apiKeyToProviderModels(ids.map((id) => ({ id })))
}

/** 拼对话地址（api-version 查询参数必填）。 */
export function azureChatUrl(baseUrl: string, apiVersion: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/chat/completions?api-version=${encodeURIComponent(apiVersion)}`
}

/** 拼部署列表地址（资源根 + api-version 查询参数）。 */
export function azureDeploymentsUrl(resourceRoot: string, apiVersion: string): string {
  return `${resourceRoot.replace(/\/+$/, '')}/openai/deployments?api-version=${encodeURIComponent(apiVersion)}`
}

async function listModels(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderModel[]> {
  const configured = apiKeyConfiguredModelsOf(credential)
  if (configured.length > 0) {
    return toProviderModels(configured.map((id) => apiKeyExternalModelOf(credential, id)))
  }
  const baseUrl = azureBaseUrlOf(credential)
  const resourceRoot = azureResourceRootOf(baseUrl)
  if (resourceRoot === undefined) {
    return apiKeyToProviderModels(AZURE_CONFIG.models)
  }
  const apiVersion = azureApiVersionOf(credential)
  let response: Response
  try {
    response = await fetch(azureDeploymentsUrl(resourceRoot, apiVersion), {
      method: 'GET',
      headers: { Accept: 'application/json', 'api-key': credential.accessToken },
      signal: AbortSignal.any([signal, AbortSignal.timeout(AZURE_LIST_TIMEOUT_MS)]),
    })
  } catch {
    return apiKeyToProviderModels(AZURE_CONFIG.models)
  }
  if (response.status === 401 || response.status === 403) {
    throw new ProviderError({
      provider: AZURE_PROVIDER_ID,
      message: `Azure 拒绝鉴权（HTTP ${response.status}）：KEY 不对、过期，或没有该资源的访问权限`,
      httpStatus: 401,
    })
  }
  if (!response.ok) return apiKeyToProviderModels(AZURE_CONFIG.models)
  try {
    const parsed = (await response.json()) as unknown
    const data = parsed !== null && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)['data']
      : undefined
    if (!Array.isArray(data)) return apiKeyToProviderModels(AZURE_CONFIG.models)
    const ids: string[] = []
    for (const item of data) {
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        const id = (item as Record<string, unknown>)['id']
        if (typeof id === 'string' && id !== '' && !ids.includes(id)) ids.push(id)
      }
    }
    return ids.length > 0
      ? toProviderModels(ids.map((id) => apiKeyExternalModelOf(credential, id)))
      : apiKeyToProviderModels(AZURE_CONFIG.models)
  } catch {
    return apiKeyToProviderModels(AZURE_CONFIG.models)
  }
}

async function chat(credential: ProviderCredential, request: ChatRequest): Promise<Response> {
  const baseUrl = azureBaseUrlOf(credential)
  const apiVersion = azureApiVersionOf(credential)
  const payload: Record<string, unknown> = {
    ...request.body,
    // 模型名按映射反查成上游名（部署名）；未映射时原样透传。
    model: apiKeyUpstreamModelOf(credential, request.model),
    stream: true,
  }
  let response: Response
  try {
    response = await fetch(azureChatUrl(baseUrl, apiVersion), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        // ⚠️ Azure 用 `api-key` 头，不用 Bearer（见文件头）。
        'api-key': credential.accessToken,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(AZURE_CHAT_TIMEOUT_MS)]),
    })
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw error
    throw new ProviderError({
      provider: AZURE_PROVIDER_ID,
      message: `Azure OpenAI 请求失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  return response
}

export const azureProvider: Provider = {
  matchesShape(input) {
    return input['provider'] === AZURE_PROVIDER_ID
  },
  // ⚠️ 没有 `bareStringPattern`：与其它直连家口径一致，走显式声明导入。
  id: AZURE_PROVIDER_ID,
  name: 'Azure OpenAI',
  capabilities: {
    login: false,
    loginBlockedReason: AZURE_CONFIG.loginBlockedReason,
    listModels: true,
    chat: true,
    balance: false,
    checkin: false,
    checkinBlockedReason: 'Azure OpenAI 没有签到机制（按量计费，用多少扣多少）。',
  },
  parseCredential: parseAzureCredential,
  listModels,
  chat,
  shouldRotate(status, _bodyText) {
    if (status === 401 || status === 403 || status === 429 || status === 402) return true
    return status >= 500
  },
}
