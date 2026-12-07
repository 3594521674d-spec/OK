/**
 * 生视频任务通道的共享件（B 批：kling / jimeng / vidu / hailuo / sora）。
 *
 * ## 为什么有这个共享模块
 *
 * 五家生视频供应商的形态与 MJ / Suno 同款（异步提交 → 轮询 → 取结果，
 * 任务记录存账号池 KV，见 {@link VideoChannelTaskRecord}），但五家各写
 * 一份凭据解析 / Provider 样板会复制出上百行完全相同的代码。
 * 故把「凭据解析、Provider 样板、任务记录类型」收在这里，
 * 各家文件只留「提交/轮询的端点形态」—— 那才是每家真正不同的部分。
 *
 * ⚠️ **没有任何一家连过真实上游**：端点形态按 new-api 的任务插件
 * （`plugins/tasks/{kling,vidu,jimeng,hailuo,sora}/plugin.js`，见
 * `学习笔记-new-api.md` §1.3）+ 各家公开文档实现，mock 单测只锁定
 * 「按这个形态发请求、按这个形态解析响应」。第一次真实提交才是验证。
 */

import { ProviderError } from './types.js'
import type {
  ChatRequest,
  Provider,
  ProviderCredential,
  ProviderModel,
} from './types.js'
import {
  normalizeBaseUrl,
  openAiCompatibleFingerprint,
  parseStringList,
} from './openai-compatible.js'

/** 网关侧的视频任务四态（与 `/v1/videos` 的归一状态一致）。 */
export type VideoChannelTaskStatus = 'submitted' | 'processing' | 'success' | 'failed'

/**
 * 存在账号池里的生视频任务记录。
 *
 * 五家共用一个 KV key（`video-channel:tasks`，24 小时、最多 100 条，
 * 见 `pool/account-pool.ts` 的 `putVideoChannelTask`），用 `provider`
 * 字段区分是哪家 —— 与 MJ / Suno 各占一个 key 不同，五家的记录字段
 * 完全相同，没必要拆成五个 key。
 */
export interface VideoChannelTaskRecord {
  /** 本服务任务 id（`<前缀>-<24位hex>`，对外暴露的 `/v1/videos` 的 `id`）。 */
  id: string
  /** 上游任务 id（轮询时用）。 */
  upstreamId: string
  /** 提交用的账号 uid（用量记给谁）。 */
  uid: string
  /** 供应商 id（`kling` / `jimeng` / `vidu` / `hailuo` / `sora`）。 */
  provider: string
  /** 对外模型名（`kling/<模型名>` 里的模型部分）。 */
  model: string
  prompt: string
  status: VideoChannelTaskStatus
  /** 进度 0–100（上游没给时为 undefined）。 */
  progress?: number
  /** 完成时的视频地址（Sora 没有直链时为 undefined，走 `/content` 取片）。 */
  videoUrl?: string
  /** 失败原因（上游原文截断）。 */
  error?: string
  createdAt: number
  updatedAt: number
}

/** 提交生视频任务的输入（网关把各家请求体归一成这一份）。 */
export interface VideoSubmitInput {
  prompt: string
  /** 对外模型名里的模型部分（已去掉 `provider/` 前缀）。 */
  model: string
  /** 时长（秒）；各家按自己的档位钳制（见各家文件）。 */
  duration?: number
  /** 画幅（`16:9` / `9:16` / `1:1`）；各家按自己的字段名透传。 */
  ratio?: string
}

/** 轮询一次的输入（即梦轮询还要带上提交时的模型，即上游 req_key）。 */
export interface VideoFetchInput {
  upstreamId: string
  /** 对外模型名里的模型部分（已去掉 `provider/` 前缀）。 */
  model?: string
}

/** 轮询一次的结果（已归一成网关四态）。 */
export interface VideoFetchResult {
  upstreamId: string
  status: VideoChannelTaskStatus
  progress?: number
  videoUrl?: string
  error?: string
}

/** 提交生视频任务的结果（上游任务 id）。 */
export interface VideoSubmitResult {
  upstreamId: string
}

/** 取第一个非空字符串字段。 */
export function readCredentialString(source: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

/** 剥离 `{credential:{…}}` / `{credentials:{…}}` / `{data:{…}}` 包装层。 */
export function unwrapCredential(source: Record<string, unknown>): Record<string, unknown> {
  for (const key of ['credential', 'credentials', 'data']) {
    const nested = source[key]
    if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
      return nested as Record<string, unknown>
    }
  }
  return source
}

/** 从凭据里读 Base URL（缺失返回 `''`，由调用方报错）。 */
export function videoChannelBaseUrlOf(credential: ProviderCredential): string {
  const v = credential.extras['baseUrl']
  return typeof v === 'string' ? v : ''
}

/** 从凭据里读用户填的模型列表（未填返回 `[]`）。 */
export function videoChannelConfiguredModelsOf(credential: ProviderCredential): string[] {
  const raw = credential.extras['models']
  if (typeof raw !== 'string' || raw === '') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

/** 解析进度：接受数字、`"45%"` 字符串；解析不出返回 undefined。 */
export function parseVideoProgress(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(0, Math.min(100, Math.round(raw)))
  }
  if (typeof raw === 'string') {
    const n = Number(raw.replace('%', '').trim())
    if (Number.isFinite(n)) return Math.max(0, Math.min(100, Math.round(n)))
  }
  return undefined
}

export interface VideoChannelCredentialSpec {
  /** 供应商 id（注册表键、`provider/model` 前缀）。 */
  providerId: string
  /** 显示名（写进报错文案）。 */
  displayName: string
  /** baseUrl 留空时用的官方默认地址。 */
  defaultBaseUrl: string
  /** KEY 去哪拿（写进「缺少 API KEY」的报错里）。 */
  keySourceHint: string
  /**
   * apiKey 格式校验：返回错误文案（undefined 表示通过）。
   * 如 Kling/Jimeng 的 `AK|SK` 两段式（或 `sk-` 下游中转）就在这里拦。
   */
  validateApiKey?: (apiKey: string) => string | undefined
}

/**
 * 生视频任务通道的通用凭据解析（口径与 openai-compatible 同款）。
 *
 * 接受 `{provider, apiKey, baseUrl?, models?, nickname?}`；
 * `baseUrl` 可选（留空用官方默认地址）；`apiKey` 必填。
 */
export function parseVideoChannelCredential(
  input: unknown,
  spec: VideoChannelCredentialSpec,
): ProviderCredential {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ProviderError({
      provider: spec.providerId,
      message:
        `${spec.displayName}的凭据必须是一个 JSON 对象，至少含 \`apiKey\``
        + `（baseUrl 留空用官方默认 ${spec.defaultBaseUrl}）。`
        + `示例：{"provider": "${spec.providerId}", "apiKey": "…"}。`
        + spec.keySourceHint,
    })
  }
  const source = unwrapCredential(input as Record<string, unknown>)
  const baseUrlRaw = readCredentialString(source, ['baseUrl', 'base_url', 'endpoint', 'url'])
  const baseUrl = baseUrlRaw === undefined ? spec.defaultBaseUrl : normalizeBaseUrl(baseUrlRaw)
  const apiKey = readCredentialString(source, ['apiKey', 'api_key', 'key'])
  if (apiKey === undefined) {
    throw new ProviderError({
      provider: spec.providerId,
      message: `缺少 API KEY（\`apiKey\` / \`api_key\` / \`key\`）。${spec.keySourceHint}`,
    })
  }
  if (spec.validateApiKey !== undefined) {
    const problem = spec.validateApiKey(apiKey)
    if (problem !== undefined) {
      throw new ProviderError({ provider: spec.providerId, message: problem })
    }
  }
  const models = parseStringList(source['models'] ?? source['modelList'] ?? source['model_list'])
  if (models !== undefined && models.length === 0) {
    throw new ProviderError({
      provider: spec.providerId,
      message: '模型列表 `models` 填了但解析后为空：请填模型名（数组，或逗号/换行分隔）。',
    })
  }
  const nickname = readCredentialString(source, ['nickname', 'name', 'label'])
  let host = ''
  try {
    host = new URL(baseUrl).host
  } catch {
    host = ''
  }
  const uid = `${spec.providerId}-${openAiCompatibleFingerprint(`${baseUrl}\0${apiKey}`).slice(0, 16)}`
  return {
    provider: spec.providerId,
    uid,
    accessToken: apiKey,
    refreshToken: '',
    expiresAt: 0,
    nickname: nickname ?? (host !== '' ? `${spec.displayName}（${host}）` : spec.displayName),
    extras: {
      baseUrl,
      ...(models !== undefined ? { models: JSON.stringify(models) } : {}),
    },
  }
}

export interface VideoChannelProviderSpec {
  id: string
  name: string
  /** 登录被拦的原因（写清 KEY 去哪拿；面板直接展示这句）。 */
  loginBlockedReason: string
  /** 签到被拦的原因（五家都没有签到机制）。 */
  checkinBlockedReason: string
  parseCredential: (input: unknown) => ProviderCredential
  /** 用户没填模型列表时 `listModels` 回落的静态表。 */
  defaultModels: readonly string[]
  /** `chat()` 被调时的报错后缀（说明只支持生视频任务）。 */
  chatHint: string
}

/**
 * 生视频任务通道的通用 Provider 样板（`chat: false`，只走任务接口）。
 *
 * 各家文件用它拼出 `Provider`，只传自己的名字、KEY 来源文案、
 * 默认模型表与解析函数；提交/轮询函数以独立导出函数形态放在各家文件内
 * （与 `midjourney.ts` 的 `submitImagine / fetchImagineTask` 同款），
 * 由 `gateway/tasks.ts` 调用 —— 不要把视频提交塞进 `chat()` 里冒充对话。
 */
export function makeVideoChannelProvider(spec: VideoChannelProviderSpec): Provider {
  const listModels = async (credential: ProviderCredential, _signal: AbortSignal): Promise<ProviderModel[]> => {
    const configured = videoChannelConfiguredModelsOf(credential)
    const ids = configured.length > 0 ? configured : [...spec.defaultModels]
    return ids.map((id) => ({
      id,
      name: id,
      kind: 'video' as const,
      contextWindow: 0,
      maxOutput: 0,
      supportsImage: false,
      isFree: false,
    }))
  }

  const chat = async (_credential: ProviderCredential, _request: ChatRequest): Promise<Response> => {
    throw new ProviderError({
      provider: spec.id,
      message: `${spec.name}不支持对话（${spec.chatHint}）`,
      httpStatus: 501,
    })
  }

  return {
    matchesShape(input) {
      return input['provider'] === spec.id
    },
    id: spec.id,
    name: spec.name,
    capabilities: {
      login: false,
      loginBlockedReason: spec.loginBlockedReason,
      listModels: true,
      chat: false,
      balance: false,
      checkin: false,
      checkinBlockedReason: spec.checkinBlockedReason,
    },
    parseCredential: spec.parseCredential,
    listModels,
    chat,
    shouldRotate(status, _bodyText) {
      if (status === 401 || status === 403 || status === 429 || status === 402) return true
      return status >= 500
    },
  }
}
