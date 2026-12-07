/**
 * AWS Bedrock 骨架（`bedrock`）供应商适配器。
 *
 * ## ⚠️ 骨架，不是可用供应商
 *
 * Bedrock 的对话要走 AWS SigV4 签名（`Authorization: AWS4-HMAC-SHA256 …`，
 * 对 body 做 HMAC 链式签名），不是 Bearer KEY 能直接打的。
 * 本文件只做**骨架**：凭据能解析、能入库、能在面板里看到，
 * 但 `listModels` / `chat` 都会明确抛错——
 * `Bedrock 暂不支持，需 AWS AK/SK SigV4 签名实现`。
 *
 * 这样设计是故意的：面板「测试连通性」会如实返回这个错，
 * 而不是假装连通、也不是在对话时给一个看不懂的 401。
 * 真正接上需要补：SigV4 签名（`POST https://bedrock-runtime.<region>.amazonaws.com/model/<modelId>/converse-stream`，
 * 头 `Authorization` / `X-Amz-Date` / `X-Amz-Content-Sha256`），
 * 以及 Bedrock 的 Converse API 与 OpenAI 形态的互转。
 *
 * ## 凭据形态（`/admin/import` 接受的 JSON，先收下来备用）
 *
 * ```json
 * { "provider": "bedrock", "accessKeyId": "AKIA…", "secretAccessKey": "…", "region": "us-east-1" }
 * ```
 * 或 Bedrock API Key 形态（AWS 后来推出的长期 KEY，二选一）：
 * ```json
 * { "provider": "bedrock", "apiKey": "…", "region": "us-east-1" }
 * ```
 * - `region` 可选（不填用 `us-east-1`）；`secretAccessKey` 只记在凭据
 *   extras 里（与 codearts 的 AK/SK 同款口径），**不要**把它写进文档、
 *   日志或报错里。
 * - ⚠️ 不支持裸字符串导入（见 `api-key-chat.ts`）。
 *
 * ## 模型表（仅作记录，不会真的返回）
 *
 * `anthropic.claude-sonnet-4-5-20250929-v1:0` / `amazon.nova-pro-v1:0` /
 * `meta.llama3-3-70b-instruct-v1:0` / `deepseek.r1-v1:0`——Bedrock 的
 * 模型 id 是带厂商前缀的长串，且要先在控制台开通模型访问权限才能用。
 * `listModels` 现在直接抛错，这些名字只留在这里供实现时参考。
 */

import { ProviderError } from './types.js'
import type {
  ChatRequest,
  Provider,
  ProviderCredential,
  ProviderModel,
} from './types.js'

export const BEDROCK_PROVIDER_ID = 'bedrock'
export const BEDROCK_DEFAULT_REGION = 'us-east-1'
/** 骨架报错（listModels / chat 共用，面板测试也会原样看到它）。 */
export const BEDROCK_NOT_SUPPORTED = 'Bedrock 暂不支持，需 AWS AK/SK SigV4 签名实现'

/** 模型 id（仅作记录，见文件头；实现 SigV4 时再用）。 */
export const BEDROCK_MODELS: readonly { id: string; name: string }[] = [
  { id: 'anthropic.claude-sonnet-4-5-20250929-v1:0', name: 'Claude Sonnet 4.5（Bedrock）' },
  { id: 'amazon.nova-pro-v1:0', name: 'Amazon Nova Pro' },
  { id: 'meta.llama3-3-70b-instruct-v1:0', name: 'Llama 3.3 70B Instruct' },
  { id: 'deepseek.r1-v1:0', name: 'DeepSeek R1' },
]

/** FNV-1a 64 位 ×2 指纹（与 `openai-compatible.ts` 同款，仅用于派生 uid）。 */
function bedrockFingerprint(text: string): string {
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

export function parseBedrockCredential(input: unknown): ProviderCredential {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ProviderError({
      provider: BEDROCK_PROVIDER_ID,
      message: 'Bedrock 的凭据必须是一个 JSON 对象，含 `accessKeyId` + `secretAccessKey`（或 Bedrock API Key `apiKey`）。示例：{"provider": "bedrock", "accessKeyId": "AKIA…", "secretAccessKey": "…", "region": "us-east-1"}。',
    })
  }
  const source = unwrap(input as Record<string, unknown>)
  const accessKeyId = readString(source, ['accessKeyId', 'access_key_id', 'apiKey', 'api_key', 'key'])
  if (accessKeyId === undefined) {
    throw new ProviderError({
      provider: BEDROCK_PROVIDER_ID,
      message: '缺少 AWS 访问密钥（`accessKeyId` / `apiKey`）：请填 Bedrock 的 AK（或 Bedrock API Key）。',
    })
  }
  const secretAccessKey = readString(source, ['secretAccessKey', 'secret_access_key', 'secretKey', 'secret_key'])
  const region = readString(source, ['region']) ?? BEDROCK_DEFAULT_REGION
  const nickname = readString(source, ['nickname', 'name', 'label'])
  return {
    provider: BEDROCK_PROVIDER_ID,
    uid: `${BEDROCK_PROVIDER_ID}-${bedrockFingerprint(`${region}\0${accessKeyId}`).slice(0, 16)}`,
    accessToken: accessKeyId,
    refreshToken: '',
    expiresAt: 0,
    nickname: nickname ?? 'Bedrock',
    extras: {
      region,
      ...(secretAccessKey !== undefined ? { secretAccessKey } : {}),
    },
  }
}

function notSupported(): never {
  throw new ProviderError({ provider: BEDROCK_PROVIDER_ID, message: BEDROCK_NOT_SUPPORTED })
}

export const bedrockProvider: Provider = {
  matchesShape(input) {
    return input['provider'] === BEDROCK_PROVIDER_ID
  },
  // ⚠️ 没有 `bareStringPattern`：与其它直连家口径一致，走显式声明导入。
  id: BEDROCK_PROVIDER_ID,
  name: 'AWS Bedrock',
  capabilities: {
    login: false,
    loginBlockedReason: 'Bedrock 是骨架供应商（未实现 SigV4 签名）：粘贴导入凭据也只能入库，不能对话；要能用需先实现 AWS AK/SK SigV4 签名，见 bedrock.ts 文件头。',
    // ⚠️ chat / listModels 标 true 是故意的：能力开关为 false 时网关会
    // 用通用文案直接拦住，郝爷看不到真正的缺口；标 true 时请求会走到
    // 本文件的方法，抛出的才是明确的「暂不支持，需 AWS AK/SK SigV4
    // 签名实现」。骨架期间这就是最诚实的报错路径。
    listModels: true,
    chat: true,
    balance: false,
    checkin: false,
    checkinBlockedReason: 'Bedrock 没有签到机制（按量计费，用多少扣多少）；且本文件只是骨架，尚未实现调用。',
  },
  parseCredential: parseBedrockCredential,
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
