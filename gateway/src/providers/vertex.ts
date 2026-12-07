/**
 * Google Vertex AI 骨架（`vertex`）供应商适配器。
 *
 * ## ⚠️ 骨架，不是可用供应商
 *
 * Vertex AI 的对话要走 Google OAuth（服务账号换 access_token，
 * `Authorization: Bearer <OAuth token>`，且 token 只有 1 小时寿命，
 * 得用服务账号 JSON 自动续），不是填一个长期 API KEY 能直接打的。
 * （AI Studio 的 KEY 直连是另一家 `gemini-api`，已经可用。）
 * 本文件只做**骨架**：凭据能解析、能入库、能在面板里看到，
 * 但 `listModels` / `chat` 都会明确抛错——
 * `Vertex AI 暂不支持，需 Google OAuth 实现`。
 *
 * 这样设计是故意的：面板「测试连通性」会如实返回这个错，
 * 而不是假装连通、也不是在对话时给一个看不懂的 401。
 * 真正接上需要补：服务账号 JSON 解析 + OAuth 换 token + 自动续期，
 * 以及 `POST https://{location}-aiplatform.googleapis.com/v1/projects/{project}/locations/{location}/publishers/google/models/<model>:streamGenerateContent`
 * 与 OpenAI 形态的互转。
 *
 * ## 凭据形态（`/admin/import` 接受的 JSON，先收下来备用）
 *
 * ```json
 * { "provider": "vertex", "project": "my-gcp-project", "location": "us-central1" }
 * ```
 * - `project` 必填（GCP 项目 id）；`location` 可选（不填用 `us-central1`）。
 * - 服务账号 JSON 现在**还接不上**：若填了 `serviceAccountJson` /
 *   `credentials` 也只是先记下来，不会真的去换 token（实现 OAuth
 *   时再用）。**不要**把服务账号私钥写进文档、日志或报错里。
 * - ⚠️ 不支持裸字符串导入（见 `api-key-chat.ts`）。
 *
 * ## 模型表（仅作记录，不会真的返回）
 *
 * `gemini-2.5-pro` / `gemini-2.5-flash` / `claude-sonnet-4-5@20250929`——
 * Vertex 上模型名就是这些（Claude 在 Vertex 上是 `claude-sonnet-4-5@20250929`
 * 这种带 `@日期` 的形态）。`listModels` 现在直接抛错，这些名字只留在这里
 * 供实现时参考。
 */

import { ProviderError } from './types.js'
import type {
  ChatRequest,
  Provider,
  ProviderCredential,
  ProviderModel,
} from './types.js'

export const VERTEX_PROVIDER_ID = 'vertex'
export const VERTEX_DEFAULT_LOCATION = 'us-central1'
/** 骨架报错（listModels / chat 共用，面板测试也会原样看到它）。 */
export const VERTEX_NOT_SUPPORTED = 'Vertex AI 暂不支持，需 Google OAuth 实现'

/** 模型 id（仅作记录，见文件头；实现 OAuth 时再用）。 */
export const VERTEX_MODELS: readonly { id: string; name: string }[] = [
  { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro（Vertex）' },
  { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash（Vertex）' },
  { id: 'claude-sonnet-4-5@20250929', name: 'Claude Sonnet 4.5（Vertex）' },
]

/** FNV-1a 64 位 ×2 指纹（与 `openai-compatible.ts` 同款，仅用于派生 uid）。 */
function vertexFingerprint(text: string): string {
  const prime = 0x100000001b3n
  const mask = 0xffffffffffffffffn
  const hash = (offset: bigint): bigint => {
    let h = offset
    for (let i = 0; i < text.length; i += 1) {
      h = (h ^ BigInt(text.charCodeAt(i))) & mask
      h = (h * prime) & mask
    }
    return h
  }
  const a = hash(0xcbf29ce484222325n).toString(16).padStart(16, '0')
  const b = hash(0x84222325cbf29ce4n).toString(16).padStart(16, '0')
  return `${a}${b}`
}

function readString(source: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

function unwrap(source: Record<string, unknown>): Record<string, unknown> {
  for (const key of ['credential', 'credentials', 'data']) {
    const nested = source[key]
    if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
      return nested as Record<string, unknown>
    }
  }
  return source
}

export function parseVertexCredential(input: unknown): ProviderCredential {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ProviderError({
      provider: VERTEX_PROVIDER_ID,
      message: 'Vertex AI 的凭据必须是一个 JSON 对象，含 GCP 项目 `project`。示例：{"provider": "vertex", "project": "my-gcp-project", "location": "us-central1"}。',
    })
  }
  const source = unwrap(input as Record<string, unknown>)
  const project = readString(source, ['project', 'projectId', 'project_id'])
  if (project === undefined) {
    throw new ProviderError({
      provider: VERTEX_PROVIDER_ID,
      message: '缺少 GCP 项目（`project`）：请填 Vertex AI 所在的 GCP 项目 id。',
    })
  }
  const location = readString(source, ['location']) ?? VERTEX_DEFAULT_LOCATION
  const nickname = readString(source, ['nickname', 'name', 'label'])
  // 服务账号 JSON 现在接不上，只先记下来（OAuth 实现时再用）。
  const serviceAccountJson = source['serviceAccountJson'] ?? source['service_account_json'] ?? source['credentials']
  const extras: Record<string, string> = { project, location }
  if (typeof serviceAccountJson === 'string' && serviceAccountJson.trim() !== '') {
    extras['serviceAccountJson'] = serviceAccountJson.trim()
  } else if (serviceAccountJson !== null && typeof serviceAccountJson === 'object') {
    extras['serviceAccountJson'] = JSON.stringify(serviceAccountJson)
  }
  return {
    provider: VERTEX_PROVIDER_ID,
    uid: `${VERTEX_PROVIDER_ID}-${vertexFingerprint(`${project}\0${location}`).slice(0, 16)}`,
    accessToken: '',
    refreshToken: '',
    expiresAt: 0,
    nickname: nickname ?? 'Vertex AI',
    extras,
  }
}

function notSupported(): never {
  throw new ProviderError({ provider: VERTEX_PROVIDER_ID, message: VERTEX_NOT_SUPPORTED })
}

export const vertexProvider: Provider = {
  matchesShape(input) {
    return input['provider'] === VERTEX_PROVIDER_ID
  },
  // ⚠️ 没有 `bareStringPattern`：与其它直连家口径一致，走显式声明导入。
  id: VERTEX_PROVIDER_ID,
  name: 'Google Vertex AI',
  capabilities: {
    login: false,
    loginBlockedReason: 'Vertex AI 是骨架供应商（未实现 Google OAuth）：粘贴导入凭据也只能入库，不能对话；要能用需先实现服务账号 OAuth 换 token + 自动续期，见 vertex.ts 文件头。',
    // ⚠️ chat / listModels 标 true 是故意的（与 bedrock 同款理由）：
    // 标 true 时请求走到本文件的方法，抛出明确的「暂不支持，需 Google
    // OAuth 实现」；标 false 时网关用通用文案拦住，郝爷看不到真正缺口。
    listModels: true,
    chat: true,
    balance: false,
    checkin: false,
    checkinBlockedReason: 'Vertex AI 没有签到机制（按量计费，用多少扣多少）；且本文件只是骨架，尚未实现调用。',
  },
  parseCredential: parseVertexCredential,
  async listModels(_credential: ProviderCredential, _signal: AbortSignal): Promise<ProviderModel[]> {
    notSupported()
  },
  async chat(_credential: ProviderCredential, _request: ChatRequest): Promise<Response> {
    notSupported()
  },
  shouldRotate(status, _bodyText) {
    if (status === 401 || status === 403 || status === 429 || status === 402) return true
    return status >= 500
  },
}
