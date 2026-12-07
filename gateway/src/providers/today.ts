/**
 * Today AI（国内版 todayai.cn）供应商适配器。
 *
 * ## 定位
 *
 * 把 Today 当作咱们中转站的一个**上游**用它的免费算力（用户 2026-11-14 的意思），
 * 不是反过来给它填咱们的 API。
 *
 * ## 协议（2026-11-14 在本机 VM 上对真实账号实测通过）
 *
 * 官方**没有**公开 API。下面这条链是按真实客户端（Today Desktop 1.24.0）
 * 的行为 + 上游实测写出来的，参考实现见 `~/workspace/today2api-panel`
 *（`internal/today/client.go` / `chat.go` / `pricing.go` / `config.go`，
 * `docs/reverse-engineering.md` §2.2、§10）：
 *
 * ```
 * 原始会话令牌（raw session token，60 天有效）
 *   └─ GET https://auth.todayai.cn/api/auth/token
 *        Authorization: Bearer <raw-token>，Origin: https://todayai.cn
 *        → 200 {"token": "<jwt>"}          ← API JWT（1 小时）
 *           └─ Authorization: Bearer <jwt> + 客户端身份头
 *              → https://api.todayai.cn/v1/*
 * ```
 *
 * ⚠️ **不要实现 `POST {app}/api/token` 的 Cookie 换票链**：
 * 签名形态的 Cookie（`raw.sig`）拿不到，能拿到、能用的只有原始会话令牌。
 * 本文件只走上面这条 GET 换票链。
 *
 * 对话是 canonical-v1 协议（上游没有 SSE，流式由本文件把轮询增量伪流式下发）：
 *
 * 1. `POST /v1/messages`（`isMainChat: true`）→ 202，立刻回用户消息本体；
 * 2. `GET /v1/conversations/messages?conversationId=…&limit=5` 轮询，
 *    按 `originClientMessageId` 找到本轮助手消息，正文逐次变长，
 *    `isFinal` 或 `state=completed/interrupted` 即终稿。
 *
 * ⚠️ 这条链用的是账号的**主会话**，网关流量会出现在用户 Today App 的主对话里。
 * 这是 v1 的既定行为（与参考实现一致），不是缺陷。
 *
 * ## 模型
 *
 * `GET /v1/llm/models` 返回 39 个模型的目录，**只是信息** —— 账号真正能用的
 * 模型来自 `GET /v1/pricing/status` 的 `modelOptions.options`。
 * 本账号（Pro，2026-11-14 实测）有 5 个选项：
 * `deepseek-v4.1-flash` / `minimax-m31-flash` / `glm-5.3` /
 * `glm-5.3-flash` / `qwen3.8-max`；但网关只留用其中三个
 * （用户 2026-11-14 决定：4.1-flash、5.3、5.3-flash），对外暴露为
 * `today/deepseek-v4.1-flash`、`today/glm-5.3` 与 `today/glm-5.3-flash`，
 * 其余的调了直接 400。
 * 目录里另外 34 个模型**不暴露** —— 账号切不过去，静默用别的模型顶替是错的。
 *
 * ⚠️ 模型切换是**账号级**的：`PUT /v1/pricing/model-option` 改的是整个账号
 * 的全局选择，不是每条消息的参数。并发切模型会互踩，故本文件按账号串行化
 *（进程内 promise 链；跨进程仍可能互踩 —— FC 是多实例，见 `ensureModel` 的说明）。
 * 已是目标选项时**不要重 PUT**（会回 403 `auth.forbidden`）。
 * 请求的模型不在该账号选项里时**保持当前选择继续**，绝不因此让整轮请求失败。
 *
 * ## 凭据形态
 *
 * 只有一份凭据：原始会话令牌（32 位字母数字串，60 天有效）。
 * 存法沿用本项目既有口径：`ProviderCredential.accessToken` = 会话令牌，
 * `refreshToken` 为空（没有轮换型 refresh token；JWT 由本文件自动换取）。
 * 会话令牌本身死了（换票 401）就必须重新导入 —— 本文件没有 `refresh()`，
 * 网关的续期分支因此不会触发，账号会按失败记账直至人工重新导入。
 *
 * ## 与网关的接线方式
 *
 * `chat()` 返回 `Response`（而不是抛错），与 `opencode` 同款：
 * 预检（切模型 + 发消息）阶段的失败以非 2xx Response 回给网关，
 * 走 `handleProviderChat` 的 `!upstream.ok` 分支做失败记账与换号；
 * 轮询阶段的增量以 OpenAI 兼容 SSE 帧下发，由 `stream.ts` 透传/聚合。
 */

import type { Env } from '../env.js'
import {
  ProviderError,
  type ChatRequest,
  type Provider,
  type ProviderCredential,
  type ProviderModel,
} from './types.js'

/** 供应商 id（注册表键、`provider/model` 前缀）。 */
export const TODAY_PROVIDER_ID = 'today'

/** 换票端点（桌面客户端自己的刷新路径，实测通过）。 */
const AUTH_BASE = 'https://auth.todayai.cn'
/** 业务 API 端点。 */
const API_BASE = 'https://api.todayai.cn'
/** 浏览器/App 的源（换票与业务调用都带）。 */
const APP_ORIGIN = 'https://todayai.cn'
/** 桌面客户端版本号（上游按它做版本分支，缺了会掉进 legacy 分支）。 */
const CLIENT_VERSION = '1.24.0'
/** 桌面客户端平台标识。 */
const CLIENT_PLATFORM = 'windows-client'

/**
 * 网关留用的 Today 模型（用户 2026-11-14 决定：4.1-flash、5.3、5.3-flash 三个都留）。
 *
 * ⚠️ 账号上游实际有 5 个选项（pricing/status 实测：再加 minimax-m31-flash、
 * qwen3.8-max；全目录 39 个），但网关只路由下面这三个，
 * 其余的调了直接 400 —— 不静默换成别的模型。`ensureModel` 仍按账号自己
 * 的 pricing 选项校验（那是上游的切换能力），网关的留用范围只在这里卡。
 */
export const TODAY_MODEL_OPTIONS: readonly string[] = [
  'deepseek-v4.1-flash',
  'glm-5.3',
  'glm-5.3-flash',
]

/** JWT 提前续期量（秒）：过期前 60 秒就换新票。 */
const JWT_REFRESH_LEAD_SECONDS = 60
/** 单次 API 调用超时（毫秒）。 */
const API_TIMEOUT_MS = 30_000
/** 轮询间隔（毫秒，与参考实现一致）。 */
const POLL_INTERVAL_MS = 250
/** 轮询 transient 失败后的退避（毫秒）。 */
const POLL_RETRY_DELAY_MS = 1_000
/** 连续几次轮询 transient 失败后放弃。 */
const POLL_MAX_CONSECUTIVE_FAILURES = 5
/** 轮询总时长上限（毫秒）：超过则收尾（有正文就返回正文，否则报错）。 */
const POLL_DEADLINE_MS = 300_000
/** 轮询单页历史条数：保持小，避免出口代理截断大响应（实测 35KB 历史曾被截断）。 */
const POLL_HISTORY_LIMIT = 5

/** 进程级稳定设备标识（上游按它做设备分支，每进程一个即可）。 */
const PROCESS_DEVICE_ID = crypto.randomUUID()

/** JWT 缓存条目。 */
interface JwtEntry {
  jwt: string
  /** 过期时刻（epoch ms）。 */
  expiresAt: number
}

/** 模型切换串行化链（按账号 uid）。 */
type SwitchChains = Map<string, Promise<void>>

/** 换票失败时抛出的鉴权错误（网关据此识别「该重新登录了」）。 */
function authError(message: string): ProviderError {
  return new ProviderError({
    provider: TODAY_PROVIDER_ID,
    message: `Today 鉴权失败：${message}（会话令牌可能已过期，请在 todayai.cn 重新登录后重新导入）`,
    httpStatus: 401,
    retryable: false,
  })
}

/**
 * 归一化模型/选项名：`model.deepseek-v4.1-flash`、`today-deepseek-v4.1-flash`、
 * `deepseek-v4.1-flash` 都归一成 `deepseek-v4.1-flash`。
 *
 * ⚠️ 两个区域的选项体系不一样（国内 Pro 是 `model.*`，国际免费是 `mode.*`），
 * 真正的 id 必须从账号自己的 pricing/status 里取；这里只负责归一化比对。
 */
export function normalizeTodayOptionName(name: string): string {
  let n = name.trim().toLowerCase()
  n = n.replace(/^today[-/]/, '')
  for (const prefix of ['model.', 'mode.']) {
    if (n.startsWith(prefix)) {
      n = n.slice(prefix.length)
      break
    }
  }
  return n
}

/** 从 JWT payload 里读 `exp`（不验签，只取过期时间；读不到返回 undefined）。 */
function jwtExpiryMs(jwt: string): number | undefined {
  const parts = jwt.split('.')
  if (parts.length !== 3) return undefined
  const payload = parts[1] as string
  try {
    const base64 = payload.replaceAll('-', '+').replaceAll('_', '/')
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
    const json = new TextDecoder().decode(
      Uint8Array.from(atob(padded), (c) => c.charCodeAt(0)),
    )
    const claims = JSON.parse(json) as unknown
    if (claims === null || typeof claims !== 'object') return undefined
    const exp = (claims as Record<string, unknown>)['exp']
    if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= 0) return undefined
    return exp * 1000
  } catch {
    return undefined
  }
}

/** 把 `signal` 与超时合成一个信号（`signal` 为空时只用超时）。 */
function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms)
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
}

/** 可中断的 sleep（signal 中断时抛 `AbortError`）。 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) return Promise.reject(new DOMException('Aborted', 'AbortError'))
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** 今天会话令牌的形状（better-auth 默认：32 位字母数字串）。 */
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/

/**
 * 纯 JS 同步哈希（cyrb53），用于「导入时没给 uid」的兜底。
 *
 * ⚠️ 只用于派生**存储键**，不做任何安全用途；结果不可逆推回令牌。
 * 用它是因为 `parseCredential` 是同步的，而 WebCrypto 是异步的。
 */
function tokenFingerprint(token: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < token.length; i += 1) {
    const ch = token.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0')
}

/** pricing/status 的模型选项（只取网关用得上的字段）。 */
export interface TodayModelOption {
  id: string
  disabled: boolean
}

/** pricing/status 的精简形状。 */
export interface TodayPricing {
  plan: string
  selectedOptionId: string
  options: TodayModelOption[]
}

/** `/v1/users/me` 的精简形状。 */
export interface TodayMe {
  id: string
  preferredName: string
}

/** 一次对话轮次的凭据（发消息后拿它去轮询）。 */
interface TodayTurn {
  conversationId: string
  clientMessageId: string
  sentAt: number
}

/** canonical-v1 消息（只保留网关用得上的字段）。 */
interface TodayMessage {
  role?: string
  state?: string
  isFinal?: boolean
  clientMessageId?: string
  originClientMessageId?: string
  createdAt?: string
  body?: { parts?: Array<Record<string, unknown>> }
}

/**
 * Today 上游客户端（一个账号）。
 *
 * ⚠️ 一个实例只服务**一个账号**（持一份会话令牌）。
 * JWT 缓存与模型切换串行化链由构造时注入 —— 生产用模块级共享实例，
 * 单测用每次新建的隔离实例。
 */
export class TodayClient {
  private readonly sessionToken: string
  private readonly fetcher: typeof fetch
  private readonly jwtCache: Map<string, JwtEntry>
  private readonly switchChains: SwitchChains

  constructor(
    sessionToken: string,
    opts?: {
      fetcher?: typeof fetch
      jwtCache?: Map<string, JwtEntry>
      switchChains?: SwitchChains
    },
  ) {
    this.sessionToken = sessionToken
    this.fetcher = opts?.fetcher ?? fetch
    this.jwtCache = opts?.jwtCache ?? new Map()
    this.switchChains = opts?.switchChains ?? new Map()
  }

  /** 换出 API JWT（提前 60 秒续期；401 时清缓存重换一次）。 */
  async token(signal?: AbortSignal): Promise<string> {
    const cached = this.jwtCache.get(this.sessionToken)
    if (cached !== undefined && Date.now() < cached.expiresAt - JWT_REFRESH_LEAD_SECONDS * 1000) {
      return cached.jwt
    }
    const jwt = await this.exchangeToken(signal)
    const exp = jwtExpiryMs(jwt) ?? Date.now() + 3_600_000
    this.jwtCache.set(this.sessionToken, { jwt, expiresAt: exp })
    return jwt
  }

  /** 换票：`GET {auth}/api/auth/token`，Bearer 原始会话令牌。 */
  private async exchangeToken(signal?: AbortSignal): Promise<string> {
    let res: Response
    try {
      res = await this.fetcher(`${AUTH_BASE}/api/auth/token`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.sessionToken}`,
          Origin: APP_ORIGIN,
          Accept: 'application/json',
        },
        signal: withTimeout(signal, API_TIMEOUT_MS),
      })
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') throw error
      throw new ProviderError({
        provider: TODAY_PROVIDER_ID,
        message: `Today 换票请求失败（网络）：${error instanceof Error ? error.message : String(error)}`,
        retryable: true,
      })
    }
    const text = await res.text().catch(() => '')
    if (res.status === 401 || res.status === 403) throw authError(`换票被拒 HTTP ${res.status}`)
    if (!res.ok) {
      throw new ProviderError({
        provider: TODAY_PROVIDER_ID,
        message: `Today 换票失败：HTTP ${res.status} ${text.slice(0, 200)}`,
        httpStatus: res.status,
        retryable: res.status >= 500,
      })
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text) as unknown
    } catch {
      throw new ProviderError({
        provider: TODAY_PROVIDER_ID,
        message: 'Today 换票响应不是合法 JSON',
        httpStatus: res.status,
      })
    }
    const token =
      parsed !== null && typeof parsed === 'object'
        ? (parsed as Record<string, unknown>)['token']
        : undefined
    if (typeof token !== 'string' || token === '') {
      throw new ProviderError({
        provider: TODAY_PROVIDER_ID,
        message: 'Today 换票响应里没有 token',
        httpStatus: res.status,
      })
    }
    return token
  }

  /** 发一个带 JWT 的 API 请求；401 时清缓存、重换票、重试一次。 */
  private async api(
    method: string,
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<{ status: number; text: string }> {
    const call = async (): Promise<{ status: number; text: string }> => {
      const jwt = await this.token(signal)
      let res: Response
      try {
        res = await this.fetcher(`${API_BASE}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${jwt}`,
            Origin: APP_ORIGIN,
            Accept: 'application/json',
            'Accept-Language': 'zh-CN',
            'X-App-Version': CLIENT_VERSION,
            'X-Client-Platform': CLIENT_PLATFORM,
            'X-Device-Id': PROCESS_DEVICE_ID,
            'X-Timezone': 'Asia/Shanghai',
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: withTimeout(signal, API_TIMEOUT_MS),
        })
      } catch (error) {
        if ((error as Error)?.name === 'AbortError') throw error
        throw new ProviderError({
          provider: TODAY_PROVIDER_ID,
          message: `Today API 请求失败（网络）：${error instanceof Error ? error.message : String(error)}`,
          retryable: true,
        })
      }
      return { status: res.status, text: await res.text().catch(() => '') }
    }

    const first = await call()
    if (first.status !== 401) return first
    // ⚠️ 401 只重换票重试一次：JWT 刚过期是最常见的原因；
    // 重换后仍 401 说明会话令牌本身死了，不要无限重试。
    this.jwtCache.delete(this.sessionToken)
    return await call()
  }

  /** 把非 2xx 的 API 响应转成带归类的 ProviderError（调用方决定是否抛）。 */
  private classifyError(what: string, status: number, text: string): ProviderError {
    if (status === 401 || status === 403) return authError(`${what} 被拒 HTTP ${status}`)
    if (status === 429) {
      return new ProviderError({
        provider: TODAY_PROVIDER_ID,
        message: `Today ${what}被限流或额度用尽（HTTP 429）${text === '' ? '' : `：${text.slice(0, 200)}`}`,
        httpStatus: 429,
        retryable: true,
      })
    }
    return new ProviderError({
      provider: TODAY_PROVIDER_ID,
      message: `Today ${what}失败：HTTP ${status}${text === '' ? '' : ` ${text.slice(0, 200)}`}`,
      httpStatus: status,
      retryable: status >= 500,
    })
  }

  /** 拉当前账号信息（`GET /v1/users/me`，顶层即用户对象）。 */
  async me(signal?: AbortSignal): Promise<TodayMe> {
    const { status, text } = await this.api('GET', '/v1/users/me', undefined, signal)
    if (status !== 200) throw this.classifyError('读取账号信息', status, text)
    let parsed: unknown
    try {
      parsed = JSON.parse(text) as unknown
    } catch {
      throw new ProviderError({ provider: TODAY_PROVIDER_ID, message: 'Today 账号信息响应不是合法 JSON' })
    }
    const obj =
      parsed !== null && typeof parsed === 'object'
        ? ((parsed as Record<string, unknown>)['data'] as Record<string, unknown> | undefined) ??
          (parsed as Record<string, unknown>)
        : undefined
    const id = obj?.['id']
    if (typeof id !== 'string' || id === '') {
      throw new ProviderError({ provider: TODAY_PROVIDER_ID, message: 'Today 账号信息里没有用户 id' })
    }
    const name = obj?.['preferredName']
    return { id, preferredName: typeof name === 'string' ? name : '' }
  }

  /** 拉套餐与模型选项（`GET /v1/pricing/status`）。 */
  async pricing(signal?: AbortSignal): Promise<TodayPricing> {
    const { status, text } = await this.api('GET', '/v1/pricing/status', undefined, signal)
    if (status !== 200) throw this.classifyError('读取套餐信息', status, text)
    let parsed: unknown
    try {
      parsed = JSON.parse(text) as unknown
    } catch {
      throw new ProviderError({ provider: TODAY_PROVIDER_ID, message: 'Today 套餐响应不是合法 JSON' })
    }
    const root = parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined
    const statusObj = (root?.['data'] as Record<string, unknown> | undefined)?.['status'] as
      | Record<string, unknown>
      | undefined
    const optionsObj = (statusObj?.['modelOptions'] as Record<string, unknown> | undefined) ?? {}
    const rawOptions = optionsObj['options']
    const options: TodayModelOption[] = Array.isArray(rawOptions)
      ? rawOptions
          .filter((o): o is Record<string, unknown> => o !== null && typeof o === 'object')
          .map((o) => ({
            id: typeof o['id'] === 'string' ? (o['id'] as string) : '',
            disabled: o['disabled'] === true,
          }))
          .filter((o) => o.id !== '')
      : []
    return {
      plan: typeof statusObj?.['plan'] === 'string' ? (statusObj['plan'] as string) : '',
      selectedOptionId:
        typeof optionsObj['selectedOptionId'] === 'string' ? (optionsObj['selectedOptionId'] as string) : '',
      options,
    }
  }

  /**
   * 把账号切到指定模型（账号级切换，按账号串行化）。
   *
   * - 已是目标选项 → 不动（重 PUT 会 403）；
   * - 目标不在该账号选项里 → 保持当前选择，**不报错**（绝不因此让整轮请求失败）；
   * - pricing 读不到 → 保守处理：不动账号设置，直接用当前选择；
   * - PUT 失败 → 记一条警告后继续用当前选择（同上，不让模型切换毁掉整轮对话）。
   */
  async ensureModel(requested: string, uid: string, signal?: AbortSignal): Promise<void> {
    const want = normalizeTodayOptionName(requested)
    if (want === '') return
    const prev = this.switchChains.get(uid) ?? Promise.resolve()
    const run = prev
      .catch(() => {})
      .then(async () => {
        await this.ensureModelOnce(want, signal)
      })
    this.switchChains.set(uid, run)
    await run
  }

  private async ensureModelOnce(want: string, signal?: AbortSignal): Promise<void> {
    let pricing: TodayPricing
    try {
      pricing = await this.pricing(signal)
    } catch {
      // ⚠️ 读不到目录就保守处理：不动账号设置，直接用当前选择。
      return
    }
    if (normalizeTodayOptionName(pricing.selectedOptionId) === want) return
    const target = pricing.options.find(
      (o) => !o.disabled && normalizeTodayOptionName(o.id) === want,
    )
    if (target === undefined) return
    try {
      const { status, text } = await this.api(
        'PUT',
        '/v1/pricing/model-option',
        { optionId: target.id },
        signal,
      )
      if (status !== 200 && status !== 204) {
        console.warn(`[today] 模型切换失败（继续用当前选择）：HTTP ${status} ${text.slice(0, 160)}`)
      }
    } catch (error) {
      console.warn(
        `[today] 模型切换失败（继续用当前选择）：${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  /**
   * 发一条用户消息（canonical-v1，主会话）。
   *
   * ⚠️ `isMainChat: true` 不带 `conversationId`；上游立刻回 202，
   * 正文是**用户自己那条消息**，不是回答 —— 回答靠 `pollReply` 轮询。
   */
  async send(text: string, signal?: AbortSignal): Promise<TodayTurn> {
    const clientMessageId = crypto.randomUUID()
    const partId = crypto.randomUUID()
    const { status, text: raw } = await this.api(
      'POST',
      '/v1/messages',
      {
        body: { parts: [{ id: partId, type: 'text', text }] },
        clientMessageId,
        isMainChat: true,
      },
      signal,
    )
    if (status !== 200 && status !== 201 && status !== 202) {
      throw this.classifyError('发送消息', status, raw)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      parsed = undefined
    }
    const root = parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined
    const canonical =
      (root?.['canonicalMessage'] as Record<string, unknown> | undefined) ??
      ((root?.['data'] as Record<string, unknown> | undefined)?.['canonicalMessage'] as
        | Record<string, unknown>
        | undefined)
    const conversationId =
      typeof canonical?.['conversationId'] === 'string' && (canonical['conversationId'] as string) !== ''
        ? (canonical['conversationId'] as string)
        : 'main'
    return { conversationId, clientMessageId, sentAt: Date.now() }
  }

  /** 读一页历史消息（oldest → newest）。 */
  async history(conversationId: string, signal?: AbortSignal): Promise<TodayMessage[]> {
    const { status, text } = await this.api(
      'GET',
      `/v1/conversations/messages?conversationId=${encodeURIComponent(conversationId)}&limit=${POLL_HISTORY_LIMIT}`,
      undefined,
      signal,
    )
    if (status !== 200) throw this.classifyError('读取对话历史', status, text)
    let parsed: unknown
    try {
      parsed = JSON.parse(text) as unknown
    } catch {
      throw new ProviderError({ provider: TODAY_PROVIDER_ID, message: 'Today 对话历史响应不是合法 JSON' })
    }
    const root = parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined
    const data = root?.['data'] as Record<string, unknown> | undefined
    const items = (data?.['items'] as unknown[] | undefined) ?? (root?.['items'] as unknown[] | undefined) ?? []
    if (!Array.isArray(items)) return []
    return items.filter(
      (m): m is TodayMessage => m !== null && typeof m === 'object' && !Array.isArray(m),
    ) as TodayMessage[]
  }

  /**
   * 轮询到本轮助手消息完成。
   *
   * `onDelta` 在正文增长时被调用（增量）；返回 false 表示下游已断开，停止轮询。
   * 返回完整正文（终稿）。
   */
  async pollReply(
    turn: TodayTurn,
    onDelta: (delta: string) => boolean,
    signal?: AbortSignal,
  ): Promise<string> {
    const deadline = Date.now() + POLL_DEADLINE_MS
    let last = ''
    let consecutiveFailures = 0
    for (;;) {
      if (signal?.aborted === true) {
        if (last !== '') return last
        throw new DOMException('Aborted', 'AbortError')
      }
      if (Date.now() > deadline) {
        if (last !== '') return last
        throw new ProviderError({
          provider: TODAY_PROVIDER_ID,
          message: 'Today 回复轮询超时（300 秒内未收到终稿）',
          retryable: true,
        })
      }
      let items: TodayMessage[]
      try {
        items = await this.history(turn.conversationId, signal)
        consecutiveFailures = 0
      } catch (error) {
        if ((error as Error)?.name === 'AbortError') {
          if (last !== '') return last
          throw error
        }
        // ⚠️ transient 读失败（出口代理截断、5xx、网络抖动）→ 退避后重试，
        // 不要一次失败就毁掉整轮对话（实测 35KB 历史曾被截断）。
        consecutiveFailures += 1
        if (consecutiveFailures > POLL_MAX_CONSECUTIVE_FAILURES) throw error
        await sleep(POLL_RETRY_DELAY_MS, signal)
        continue
      }
      const msg = pickReply(items, turn)
      if (msg !== undefined) {
        const text = messageText(msg)
        if (text.length > last.length && text.startsWith(last)) {
          if (!onDelta(text.slice(last.length))) return text
        } else if (!text.startsWith(last)) {
          // ⚠️ 正文被替换（不是追加）：整段重吐，避免下游拼接出错。
          if (text !== last && !onDelta(text)) return text
        }
        last = text
        if (messageDone(msg)) return text
      }
      await sleep(POLL_INTERVAL_MS, signal)
    }
  }
}

/** 在历史页里挑出本轮助手消息（按 originClientMessageId 归属；无归属时退化为发送后出现的最后一条 assistant）。
 *
 * ⚠️ 取**最后一条**归属本轮的消息，不是第一条：实测模型有时一轮发两条，
 * 先是一条简短确认（"👍"），再是真正回答 —— 取第一条会只拿到确认，
 * 真正回答永远看不到（2026-11-14 工具调用实测踩到）。
 * 单条消息的正常轮询不受影响（只有一条时首尾同一条）。
 */
function pickReply(items: TodayMessage[], turn: TodayTurn): TodayMessage | undefined {
  let best: TodayMessage | undefined
  let fallback: TodayMessage | undefined
  for (const m of items) {
    if (m.role !== 'assistant') continue
    if (m.originClientMessageId !== undefined && m.originClientMessageId === turn.clientMessageId) {
      best = m
      continue
    }
    if (m.clientMessageId !== undefined && m.clientMessageId === turn.clientMessageId) {
      best = m
      continue
    }
    if (m.originClientMessageId === undefined || m.originClientMessageId === '') {
      const created = typeof m.createdAt === 'string' ? Date.parse(m.createdAt) : Number.NaN
      if (Number.isNaN(created) || created >= turn.sentAt - 2000) fallback = m
    }
  }
  return best ?? fallback
}

/** 把一条 canonical 消息的正文拼成纯文本（卡片/工具调用段跳过）。 */
export function messageText(m: TodayMessage): string {
  const parts = m.body?.parts ?? []
  let out = ''
  for (const p of parts) {
    const messageType = typeof p['messageType'] === 'string' ? (p['messageType'] as string) : ''
    const type = typeof p['type'] === 'string' ? (p['type'] as string) : ''
    const content = p['content']
    if (messageType === 'turn') {
      // 流式累积段：content.text[] 拼接
      if (content !== null && typeof content === 'object' && !Array.isArray(content)) {
        const arr = (content as Record<string, unknown>)['text']
        if (Array.isArray(arr)) {
          for (const s of arr) if (typeof s === 'string') out += s
        }
      }
      continue
    }
    if (messageType !== 'text' && messageType !== '') continue
    if (content !== null && typeof content === 'object' && !Array.isArray(content)) {
      const t = (content as Record<string, unknown>)['text']
      if (typeof t === 'string' && t !== '') {
        out += t
        continue
      }
    }
    if (typeof content === 'string') {
      out += content
      continue
    }
    if (type === 'text' && typeof p['text'] === 'string') out += p['text'] as string
  }
  return out
}

/** 这条消息不会再产生增量。 */
function messageDone(m: TodayMessage): boolean {
  return m.isFinal === true || m.state === 'completed' || m.state === 'interrupted'
}

// ─────────────────────────── OpenAI 请求体 → 一段文本 ───────────────────────────

/** OpenAI 消息里的 content 转纯文本（string，或 [{type:'text',text}]）。 */
function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const part of content) {
    if (part === null || typeof part !== 'object') continue
    const p = part as Record<string, unknown>
    const type = typeof p['type'] === 'string' ? (p['type'] as string) : ''
    if ((type === 'text' || type === 'input_text' || type === 'output_text' || type === '') && typeof p['text'] === 'string') {
      out += p['text'] as string
    }
  }
  return out
}

/**
 * 把 OpenAI 风格的消息压成 Today 能收的一段文本。
 *
 * Today 只有一个输入框，没有角色概念：系统指令和历史都要折叠进正文。
 * 只带当前这条（上游按主会话记忆，网关不重放历史）—— 与参考实现
 * `buildPrompt(turns, contextTurns=0)` 同款。
 *
 * 例外——工具回合：上轮的调用记录 + 本轮的工具结果是模型还没见过的
 * 新信息，必须发过去；只发「最后一条用户消息之后」的工具活动，用户
 * 消息本身不重发（上游记得）。
 */
export function buildTodayPrompt(body: Record<string, unknown>): string {
  const rawMessages = body['messages']
  if (!Array.isArray(rawMessages)) throw new ProviderError({ provider: TODAY_PROVIDER_ID, message: 'Today 对话请求里没有 messages' })
  // tool_call_id → 工具名：tool 消息本身不带名字，靠上轮 assistant 的 tool_calls 认。
  const toolNameById = new Map<string, string>()
  for (const raw of rawMessages) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const m = raw as Record<string, unknown>
    if (m['role'] !== 'assistant') continue
    for (const tc of extractToolCallsFromMessage(m)) {
      if (tc.id !== '') toolNameById.set(tc.id, tc.name)
    }
  }
  let system = ''
  // 工具结果的写法跟着模型走：DSML 模型用官方的 <tool_result> 包结果 JSON，
  // 其他模型用 [工具 xxx 返回结果：...]（见本文件「工具调用模拟」一节）。
  const toolsFormat = todayToolsFormat(body)
  const convo: Array<{ role: string; text: string; toolActivity: boolean }> = []
  for (const raw of rawMessages) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const m = raw as Record<string, unknown>
    const text = contentToText(m['content']).trim()
    const role = typeof m['role'] === 'string' ? (m['role'] as string).toLowerCase() : 'user'
    if (role === 'system' || role === 'developer') {
      if (text !== '') system += text + '\n\n'
      continue
    }
    if (role === 'tool') {
      // tool 消息的 content 就是结果；名字优先取消息自带的 name，其次按 id 查表。
      const callId = typeof m['tool_call_id'] === 'string' ? (m['tool_call_id'] as string) : ''
      const name =
        typeof m['name'] === 'string' && (m['name'] as string) !== ''
          ? (m['name'] as string)
          : (toolNameById.get(callId) ?? '工具')
      const rendered =
        toolsFormat === 'dsml'
          ? `<tool_result>${JSON.stringify({ name, content: text })}</tool_result>`
          : `[工具 ${name} 返回结果：\n${text}]`
      convo.push({ role: '工具', text: rendered, toolActivity: true })
      continue
    }
    if (role === 'assistant') {
      const calls = extractToolCallsFromMessage(m)
      if (calls.length > 0) {
        const record = `[你调用了工具：${calls.map((c) => `${c.name}(${c.arguments})`).join('、')}]`
        convo.push({ role: '助手', text: text === '' ? record : `${record}\n${text}`, toolActivity: true })
        continue
      }
      if (text === '') continue
      convo.push({ role: '助手', text, toolActivity: false })
      continue
    }
    if (text === '') continue
    convo.push({ role: '用户', text, toolActivity: false })
  }
  if (convo.length === 0) {
    const onlySystem = system.trim()
    if (onlySystem === '') throw new ProviderError({ provider: TODAY_PROVIDER_ID, message: 'Today 对话请求的消息为空' })
    return onlySystem
  }
  // 当前要发的一段：最后一条用户消息之后的工具活动（调用记录 + 工具结果）；
  // 没有工具活动时只发最后一条（老行为：上游主会话本身已有全量记忆，历史
  // 再塞进正文等于双份上下文、多花 token）。
  const lastUserIdx = convo.reduce((acc, e, i) => (e.role === '用户' ? i : acc), -1)
  const tailTool = convo.slice(lastUserIdx + 1).filter((e) => e.toolActivity)
  const current = tailTool.length > 0 ? tailTool.map((e) => e.text).join('\n') : (convo[convo.length - 1] as { text: string }).text
  let out = ''
  const toolsSection = buildToolsSection(body)
  const sys = (system + (toolsSection === '' ? '' : `${toolsSection}\n\n`)).trim()
  if (sys !== '') out += `[系统指令]\n${sys}\n\n`
  out += current
  return out
}

/** 从一条 OpenAI 消息里抠出 tool_calls（assistant 消息用；别的角色返回空数组）。 */
function extractToolCallsFromMessage(m: Record<string, unknown>): Array<{ id: string; name: string; arguments: string }> {
  const raw = m['tool_calls']
  if (!Array.isArray(raw)) return []
  const out: Array<{ id: string; name: string; arguments: string }> = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const t = item as Record<string, unknown>
    const fn = t['function']
    if (fn === null || typeof fn !== 'object' || Array.isArray(fn)) continue
    const f = fn as Record<string, unknown>
    const name = typeof f['name'] === 'string' ? (f['name'] as string) : ''
    if (name === '') continue
    out.push({
      id: typeof t['id'] === 'string' ? (t['id'] as string) : '',
      name,
      arguments: typeof f['arguments'] === 'string' ? (f['arguments'] as string) : '{}',
    })
  }
  return out
}

// ─────────────────────────── 工具调用模拟 ───────────────────────────

/**
 * Today 上游（todayai.cn 的聊天产品）没有工具调用接口，网关只能发文字、
 * 收文字 —— 所以客户端带的 `tools` 永远到不了模型，模型也回不出
 * `tool_calls`，只能嘴上说「调了」（用户 2026-11-14 实测：图一 Today
 * 模型 vs 图二 WorkBuddy 模型）。
 *
 * 模拟办法（文本级 function calling，客户端照常执行工具、照常回结果）：
 * 1. 把工具定义 + 调用格式写进 [系统指令]，让模型按固定格式回调用请求；
 * 2. 收到全文后把调用块解析出来，转成 OpenAI 标准的 `tool_calls`
 *    下发（流式与非流式都走同一套 SSE 帧，`aggregateSse` 会合并）；
 * 3. 下一轮客户端把工具结果以 role=tool 发回来，`buildTodayPrompt`
 *    把它折成文本发给模型，继续循环。
 *
 * ⚠️ 格式必须用模型自己原生训练过的那套，不能现编：
 * 第一版用 ```json {"tool_calls": [...]}```，两个模型都拒绝——「我没有这个
 * 工具，写个假调用也没人执行，那不是查，是编」（2026-11-14 ~20:41 实测）。
 * 第二版（GitHub 查到，官方文档核实过）按模型分格式：
 * DeepSeek-V4 用官方 DSML（`<｜DSML｜tool_calls>`，见
 * deepseek-ai/DeepSeek-V4-Flash 的 encoding/README.md）；
 * GLM-5.3 用 `<tool_call><arg_key><arg_value>`（SGLang 文档，glm47 解析器）。
 * 解析时三种格式都认（"parse many"），指令只发模型对应的那一种。
 *
 * ⚠️ 模拟不是原生：模型配不配合看它自己；每调一次工具多一轮完整轮询
 * （Today 一轮本来就要 5–7 秒）。
 * ⚠️ 工具定义与结果会进用户 Today App 的主会话（网关流量本来就走主会话）。
 */

/** 一个 OpenAI function 工具（网关只认 type=function 的）。 */
export interface TodayFunctionTool {
  name: string
  description: string
  parameters: unknown
}

export type TodayToolChoice =
  | { kind: 'auto' }
  | { kind: 'required' }
  | { kind: 'function'; name: string }
  | { kind: 'none' }

/** 读 tool_choice：没给、auto、required、指定函数名、none 五种。 */
export function parseToolChoice(body: Record<string, unknown>): TodayToolChoice {
  const c = body['tool_choice']
  if (c === 'none') return { kind: 'none' }
  if (c === 'auto' || c === undefined || c === null) return { kind: 'auto' }
  if (c === 'required') return { kind: 'required' }
  if (typeof c === 'object' && !Array.isArray(c)) {
    const fn = (c as Record<string, unknown>)['function']
    if (fn !== null && typeof fn === 'object' && !Array.isArray(fn)) {
      const name = (fn as Record<string, unknown>)['name']
      if (typeof name === 'string' && name.trim() !== '') return { kind: 'function', name: name.trim() }
    }
  }
  return { kind: 'auto' }
}

/** 从 OpenAI 请求体里抠出 function 工具（别的 type、没名字的都不要）。 */
export function extractFunctionTools(body: Record<string, unknown>): TodayFunctionTool[] {
  const raw = body['tools']
  if (!Array.isArray(raw)) return []
  const out: TodayFunctionTool[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const t = item as Record<string, unknown>
    const type = typeof t['type'] === 'string' ? (t['type'] as string) : 'function'
    if (type !== 'function') continue
    const fn = t['function']
    if (fn === null || typeof fn !== 'object' || Array.isArray(fn)) continue
    const f = fn as Record<string, unknown>
    const name = typeof f['name'] === 'string' ? (f['name'] as string).trim() : ''
    if (name === '') continue
    out.push({
      name,
      description: typeof f['description'] === 'string' ? (f['description'] as string) : '',
      parameters: f['parameters'] ?? { type: 'object', properties: {} },
    })
  }
  return out
}

/** 工具定义 + 调用格式，拼进 [系统指令]（没工具或 tool_choice=none 时返回 ''）。 */
/** 工具调用的文本格式：按模型用它原生训练过的那套（见本节文件头注释）。 */
export type TodayToolsFormat = 'dsml' | 'glm47' | 'generic'

/** 从请求体里的模型名判断工具格式（deepseek → DSML，glm → glm47，其他 → 通用 JSON）。 */
export function todayToolsFormat(body: Record<string, unknown>): TodayToolsFormat {
  const raw = body['model']
  const name = typeof raw === 'string' ? raw.replace(/^(today[/-]|model\.)/, '') : ''
  if (name.startsWith('deepseek-')) return 'dsml'
  if (name.startsWith('glm-')) return 'glm47'
  return 'generic'
}

/** 工具定义 + 调用格式，拼进 [系统指令]（没工具或 tool_choice=none 时返回 ''）。 */
export function buildToolsSection(body: Record<string, unknown>): string {
  const choice = parseToolChoice(body)
  if (choice.kind === 'none') return ''
  const tools = extractFunctionTools(body)
  if (tools.length === 0) return ''
  const parallel = body['parallel_tool_calls'] !== false
  const format = todayToolsFormat(body)
  if (format === 'dsml') return renderDsmlToolsSection(tools, choice, parallel)
  if (format === 'glm47') return renderGlm47ToolsSection(tools, choice, parallel)
  return renderGenericToolsSection(tools, choice, parallel)
}

/**
 * DeepSeek-V4 的 DSML 工具块 —— 官方 encoding/README.md 原文（只把
 * {tool_definitions_json} 换成真实工具定义；末尾加一句「网关代执行」，
 * 堵模型「没人执行」的拒绝理由）。
 */
function renderDsmlToolsSection(tools: TodayFunctionTool[], choice: TodayToolChoice, parallel: boolean): string {
  const defs = JSON.stringify(
    tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    })),
  )
  const lines: string[] = []
  lines.push('## Tools')
  lines.push('')
  lines.push('You have access to a set of tools to help answer the user\'s question. You can invoke tools by writing a "<｜DSML｜tool_calls>" block like the following:')
  lines.push('')
  lines.push('<｜DSML｜tool_calls>')
  lines.push('')
  lines.push('<｜DSML｜invoke name="$TOOL_NAME">')
  lines.push('')
  lines.push('<｜DSML｜parameter name="$PARAMETER_NAME" string="true|false">$PARAMETER_VALUE</｜DSML｜parameter>')
  lines.push('')
  lines.push('...')
  lines.push('')
  lines.push('</｜DSML｜invoke>')
  lines.push('')
  lines.push('<｜DSML｜invoke name="$TOOL_NAME2">')
  lines.push('')
  lines.push('...')
  lines.push('')
  lines.push('</｜DSML｜invoke>')
  lines.push('')
  lines.push('</｜DSML｜tool_calls>')
  lines.push('')
  lines.push('String parameters should be specified as is and set `string="true"`. For all other types (numbers, booleans, arrays, objects), pass the value in JSON format and set `string="false"`.')
  lines.push('')
  lines.push('If thinking_mode is enabled (triggered by <think>), you MUST output your complete reasoning inside <think>...</think> BEFORE any tool calls or final response.')
  lines.push('')
  lines.push('Otherwise, output directly after </think> with tool calls or final response.')
  lines.push('')
  lines.push('### Available Tool Schemas')
  lines.push('')
  lines.push(defs)
  lines.push('')
  lines.push('You MUST strictly follow the above defined tool name and parameter schemas to invoke tool calls.')
  lines.push('')
  lines.push('注意：调用发出去后由网关（中间件）执行，结果会以 <tool_result> 发回来；你不需要在自己的工具栏里有这些工具。不要因为「我没有这个工具」就拒绝调用，也不要自己编一个答案代替调用。')
  if (choice.kind === 'required') lines.push('本轮你必须调用其中一个工具，不能只用文字回答。')
  else if (choice.kind === 'function') lines.push(`本轮你必须调用工具 ${choice.name}，不能调用别的工具，也不能只用文字回答。`)
  if (!parallel) lines.push('一次只调用一个工具。')
  return lines.join('\n')
}

/**
 * GLM-5.3 的工具格式（SGLang 文档：glm47 解析器，模型原生输出
 * `<tool_call>…<arg_key>…<arg_value>…`）。
 */
function renderGlm47ToolsSection(tools: TodayFunctionTool[], choice: TodayToolChoice, parallel: boolean): string {
  const lines: string[] = []
  lines.push('[可用工具]')
  lines.push('你可以使用以下工具来完成任务。')
  for (const t of tools) {
    lines.push(`- ${t.name}：${t.description === '' ? '（无描述）' : t.description}`)
    lines.push(`  参数（JSON Schema）：${JSON.stringify(t.parameters)}`)
  }
  lines.push('调用工具时，按以下格式输出（这是你原生支持的工具调用格式）：')
  lines.push('<tool_call>工具名<arg_key>参数名</arg_key><arg_value>参数值</arg_value></tool_call>')
  lines.push('参数值写 JSON（字符串要带引号，数字、布尔直接写）；多个参数就写多组 <arg_key>/<arg_value>；一次可以输出多个 <tool_call>。')
  lines.push('注意：这些工具不在你自己的工具栏里也没关系，你不需要真的拥有它们；按格式写出调用，中间件（网关）会替你执行，结果会发回来给你。不要因为「我没有这个工具」就拒绝调用，也不要自己编一个答案代替调用。')
  if (choice.kind === 'required') lines.push('本轮你必须调用其中一个工具，不能只用文字回答。')
  else if (choice.kind === 'function') lines.push(`本轮你必须调用工具 ${choice.name}，不能调用别的工具，也不能只用文字回答。`)
  else lines.push('不需要工具时直接用文字回答。')
  if (!parallel) lines.push('一次只调用一个工具。')
  return lines.join('\n')
}

/** 通用 JSON 格式（兜底：模型名不在 deepseek/glm 两家时用；解析时三种格式都认）。 */
function renderGenericToolsSection(tools: TodayFunctionTool[], choice: TodayToolChoice, parallel: boolean): string {
  const lines: string[] = []
  lines.push('[可用工具]')
  lines.push('你可以使用以下工具来完成任务。')
  for (const t of tools) {
    lines.push(`- ${t.name}：${t.description === '' ? '（无描述）' : t.description}`)
    lines.push(`  参数（JSON Schema）：${JSON.stringify(t.parameters)}`)
  }
  // ⚠️ 关键一句（实测教训）：模型会以「我工具栏里没有这个工具」为由拒绝调用 ——
  // 必须讲明它不需要真的拥有这些工具，只要按格式写出调用请求，网关会替它执行。
  lines.push('注意：这些工具不在你自己的工具栏里 —— 没关系，你不需要真的拥有它们。')
  lines.push('你只需要按下面的格式把「调用请求」写出来，中间件（网关）会替你执行这个工具，并把结果发回来给你。')
  lines.push('不要因为「我没有这个工具」就拒绝调用，也不要自己编一个答案代替调用。')
  if (choice.kind === 'required') lines.push('本轮你必须调用其中一个工具，不能只用文字回答。')
  else if (choice.kind === 'function') lines.push(`本轮你必须调用工具 ${choice.name}，不能调用别的工具，也不能只用文字回答。`)
  else lines.push('不需要工具时直接用文字回答。')
  if (!parallel) lines.push('一次只调用一个工具。')
  lines.push(
    '需要调用工具时，只输出一个 ```json 代码块，内容固定是 {"tool_calls": [{"name": "工具名", "arguments": {参数对象}}]}，不要输出其他任何文字；想说话时把话放在代码块前面，调用写在代码块里。',
  )
  lines.push('arguments 必须是 JSON 对象（无参数时写 {}），参数名和类型必须按上面给的 Schema 来。')
  lines.push('工具执行后，结果会以 [工具 xxx 返回结果：...] 的形式发给你，你再根据结果继续回答或调用下一个工具。')
  return lines.join('\n')
}

export interface ParsedTodayToolCalls {
  content: string
  toolCalls: Array<{ name: string; arguments: string }>
}

/** 从 start 处的 '{' 开始找配对的 '}'（跳过字符串与转义），返回 end 下标（不含），-1 表示没配对。 */
function matchJsonBraces(text: string, start: number): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i] as string
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return i + 1
    }
  }
  return -1
}

/** 在一段文本里找 {"tool_calls": [...]} 的 JSON（先找 ```json 围栏，再扫全文的括号配对）。 */
function findToolCallsJson(text: string): { parsed: unknown; start: number; end: number } | undefined {
  const fence = /```(?:json)?\s*\n?([\s\S]*?)```/g
  let m: RegExpExecArray | null
  while ((m = fence.exec(text)) !== null) {
    const inner = (m[1] ?? '').trim()
    try {
      const parsed: unknown = JSON.parse(inner)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && 'tool_calls' in parsed) {
        return { parsed, start: m.index, end: m.index + m[0].length }
      }
    } catch {
      // 不是 JSON，继续找
    }
  }
  try {
    const parsed: unknown = JSON.parse(text.trim())
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && 'tool_calls' in parsed) {
      return { parsed, start: 0, end: text.length }
    }
  } catch {
    // 继续扫括号
  }
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '{') continue
    const end = matchJsonBraces(text, i)
    if (end === -1) continue
    const slice = text.slice(i, end)
    if (!slice.includes('"tool_calls"')) continue
    try {
      const parsed: unknown = JSON.parse(slice)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && 'tool_calls' in parsed) {
        return { parsed, start: i, end }
      }
    } catch {
      // 继续找
    }
  }
  return undefined
}

/**
 * 从模型全文里解析工具调用：按 DSML → GLM47 → 通用 JSON 的顺序试，
 * 命中哪种就按哪种抠，剩下的当正文（"parse many"）。
 *
 * ⚠️ 只有名字在工具列表里的调用才认（模型现编的工具名不认）；解析失败、
 * 名字不对、arguments 不是合法 JSON 对象时，整段当普通文字回，不报错。
 */
export function parseToolCallsFromText(text: string, knownNames: ReadonlySet<string>): ParsedTodayToolCalls {
  return (
    parseDsmlToolCalls(text, knownNames) ??
    parseGlm47ToolCalls(text, knownNames) ??
    parseJsonToolCalls(text, knownNames) ?? { content: text, toolCalls: [] }
  )
}

/**
 * DeepSeek-V4 的 DSML 调用块：
 * `<｜DSML｜tool_calls><｜DSML｜invoke name="f"><｜DSML｜parameter name="p" string="true|false">v</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜tool_calls>`
 * （`｜` 是全角竖线 U+FF5C，官方格式原文如此；string=true 时值是原样字符串，
 * string=false 时值是 JSON——数字/布尔/数组/对象）。
 */
export function parseDsmlToolCalls(text: string, knownNames: ReadonlySet<string>): ParsedTodayToolCalls | undefined {
  const blockRe = /<｜DSML｜tool_calls>([\s\S]*?)<\/｜DSML｜tool_calls>/g
  const m = blockRe.exec(text)
  if (m === null) return undefined
  const inner = m[1] ?? ''
  const invokeRe = /<｜DSML｜invoke name="([^"]+)">([\s\S]*?)<\/｜DSML｜invoke>/g
  const paramRe = /<｜DSML｜parameter name="([^"]+)" string="(true|false)">([\s\S]*?)<\/｜DSML｜parameter>/g
  const toolCalls: Array<{ name: string; arguments: string }> = []
  let inv: RegExpExecArray | null
  while ((inv = invokeRe.exec(inner)) !== null) {
    const name = (inv[1] ?? '').trim()
    if (name === '' || !knownNames.has(name)) continue
    const args: Record<string, unknown> = {}
    const paramsText = inv[2] ?? ''
    let pm: RegExpExecArray | null
    while ((pm = paramRe.exec(paramsText)) !== null) {
      const key = (pm[1] ?? '').trim()
      if (key === '') continue
      const raw = pm[3] ?? ''
      if (pm[2] === 'true') args[key] = raw
      else {
        try {
          args[key] = JSON.parse(raw)
        } catch {
          args[key] = raw
        }
      }
    }
    toolCalls.push({ name, arguments: JSON.stringify(args) })
  }
  if (toolCalls.length === 0) return undefined
  const content = (text.slice(0, m.index) + text.slice(m.index + m[0].length)).trim()
  return { content, toolCalls }
}

/**
 * GLM-5.3 的 glm47 调用块：
 * `<tool_call>函数名<arg_key>参数名</arg_key><arg_value>参数值</arg_value></tool_call>`
 * （参数值是 JSON，解析失败时当原样字符串；一次可有多个块）。
 */
export function parseGlm47ToolCalls(text: string, knownNames: ReadonlySet<string>): ParsedTodayToolCalls | undefined {
  const callRe = /<tool_call>([\s\S]*?)<\/tool_call>/g
  const pairRe = /<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/g
  const toolCalls: Array<{ name: string; arguments: string }> = []
  const removed: Array<{ start: number; end: number }> = []
  let m: RegExpExecArray | null
  while ((m = callRe.exec(text)) !== null) {
    const inner = m[1] ?? ''
    const nameEnd = inner.indexOf('<arg_key>')
    const name = (nameEnd === -1 ? inner : inner.slice(0, nameEnd)).trim()
    if (name === '' || !knownNames.has(name)) continue
    const args: Record<string, unknown> = {}
    let p: RegExpExecArray | null
    while ((p = pairRe.exec(inner)) !== null) {
      const key = (p[1] ?? '').trim()
      if (key === '') continue
      const raw = (p[2] ?? '').trim()
      try {
        args[key] = JSON.parse(raw)
      } catch {
        args[key] = raw
      }
    }
    toolCalls.push({ name, arguments: JSON.stringify(args) })
    removed.push({ start: m.index, end: m.index + m[0].length })
  }
  if (toolCalls.length === 0) return undefined
  let content = text
  for (let i = removed.length - 1; i >= 0; i -= 1) {
    const r = removed[i] as { start: number; end: number }
    content = content.slice(0, r.start) + content.slice(r.end)
  }
  return { content: content.trim(), toolCalls }
}

/** 通用 JSON 格式：```json {"tool_calls": [...]}```（围栏、裸 JSON、括号配对都找）。 */
function parseJsonToolCalls(text: string, knownNames: ReadonlySet<string>): ParsedTodayToolCalls | undefined {
  const found = findToolCallsJson(text)
  if (found === undefined) return undefined
  const root = found.parsed as Record<string, unknown>
  const raw = root['tool_calls']
  if (!Array.isArray(raw)) return undefined
  const toolCalls: Array<{ name: string; arguments: string }> = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const entry = item as Record<string, unknown>
    const name = typeof entry['name'] === 'string' ? (entry['name'] as string).trim() : ''
    if (name === '' || !knownNames.has(name)) continue
    const args = entry['arguments']
    let argsText: string | undefined
    if (args === undefined || args === null) argsText = '{}'
    else if (typeof args === 'string') {
      try {
        JSON.parse(args)
        argsText = args
      } catch {
        continue
      }
    } else if (typeof args === 'object') argsText = JSON.stringify(args)
    else continue
    toolCalls.push({ name, arguments: argsText ?? '{}' })
  }
  if (toolCalls.length === 0) return undefined
  const content = (text.slice(0, found.start) + text.slice(found.end)).trim()
  return { content, toolCalls }
}

// ─────────────────────────── SSE 合成 ───────────────────────────

/** 一个 OpenAI 兼容的 chunk 帧（`usage: null` 放最后，让网关跳过逐帧 usage 解析）。 */
function sseChunk(id: string, created: number, model: string, delta: Record<string, unknown>, finishReason: string | null): string {
  const frame = {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    usage: null,
  }
  return `data: ${JSON.stringify(frame)}\n\n`
}

/** 错误帧（OpenAI 兼容形状，网关会识别并透传给客户端）。 */
function sseErrorChunk(message: string): string {
  return `data: ${JSON.stringify({ error: { message, type: 'upstream_error' } })}\n\n`
}

// ─────────────────────────── Provider ───────────────────────────

/** 生产用的共享 JWT 缓存与模型切换链（进程级单例）。 */
const sharedJwtCache = new Map<string, JwtEntry>()
const sharedSwitchChains: SwitchChains = new Map()

/**
 * 构造一个 Today Provider（`opts.fetcher` 仅供单测注入 mock；生产用全局 fetch）。
 *
 * ⚠️ 工厂而不是直接导常量：单测每次调用都拿到隔离的 JWT 缓存与切换链，
 * 不会互相污染；生产注册表用底下那个单例。
 */
export function buildTodayProvider(opts?: { fetcher?: typeof fetch }): Provider {
  const fetcher = opts?.fetcher ?? fetch
  const jwtCache = opts?.fetcher !== undefined ? new Map<string, JwtEntry>() : sharedJwtCache
  const switchChains: SwitchChains = opts?.fetcher !== undefined ? new Map() : sharedSwitchChains

  async function chat(credential: ProviderCredential, request: ChatRequest): Promise<Response> {
    const model = normalizeTodayOptionName(request.model)
    if (model === '') {
      return jsonErrorResponse(400, 'Today 模型名为空（请用 today/<模型名> 调用）')
    }
    // 用户留 4.1-flash、5.3、5.3-flash 三个：下掉的模型直接 400，不静默换成别的模型。
    if (!TODAY_MODEL_OPTIONS.includes(model)) {
      return jsonErrorResponse(
        400,
        `Today 只留了 deepseek-v4.1-flash、glm-5.3 和 glm-5.3-flash，${model} 已下掉（请改调 today/deepseek-v4.1-flash、today/glm-5.3 或 today/glm-5.3-flash）`,
      )
    }
    const requestBody =
      request.body !== null && typeof request.body === 'object' && !Array.isArray(request.body)
        ? (request.body as Record<string, unknown>)
        : {}
    let prompt: string
    try {
      prompt = buildTodayPrompt(requestBody)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return jsonErrorResponse(400, message)
    }
    if (prompt === '') {
      return jsonErrorResponse(400, 'Today 对话请求的消息为空')
    }
    // 工具调用模拟（见本文件「工具调用模拟」一节）：客户端带了 function 工具
    // 且 tool_choice 不是 none 时，模型全文按工具调用格式解析后下发；
    // 没工具时行为与原来完全一致。
    const toolChoice = parseToolChoice(requestBody)
    const functionTools = toolChoice.kind === 'none' ? [] : extractFunctionTools(requestBody)
    const toolsMode = functionTools.length > 0

    const client = new TodayClient(credential.accessToken, { fetcher, jwtCache, switchChains })
    // ⚠️ 预检（切模型 + 发消息）在返回 Response **之前**做：
    // 这段失败以非 2xx Response 回给网关，走 `!upstream.ok` 分支做
    // 失败记账与换号；若把它塞进流里，失败只会变成流内错误帧，换不了号。
    try {
      await client.ensureModel(model, credential.uid, request.signal)
    } catch (error) {
      // ensureModel 内部已兜底，走到这里说明是意外异常 —— 按服务端错误回
      return errorResponse(error)
    }
    let turn: TodayTurn
    try {
      turn = await client.send(prompt, request.signal)
    } catch (error) {
      return errorResponse(error)
    }

    // 轮询在流里跑：首字通常 3–10 秒到，增量随到随吐。
    const fullModel = `${TODAY_PROVIDER_ID}/${model}`
    const completionId = `chatcmpl-${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`
    const created = Math.floor(Date.now() / 1000)
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          controller.enqueue(encoder.encode(sseChunk(completionId, created, fullModel, { role: 'assistant', content: '' }, null)))
          if (toolsMode) {
            // ⚠️ 工具模式不能边轮询边吐增量：模型回的工具调用 JSON 是正文的一部分，
            // 实时吐出去会把 JSON 漏给客户端（客户端会当成普通文字显示）。
            // 先攒满整段，解析掉 JSON 后再按 content + tool_calls 下发；
            // 客户端（或网关的 aggregateSse）按标准 OpenAI 形状收。
            const fullText = await client.pollReply(turn, () => true, request.signal)
            const parsed = parseToolCallsFromText(fullText, new Set(functionTools.map((t) => t.name)))
            if (parsed.content !== '') {
              controller.enqueue(
                encoder.encode(sseChunk(completionId, created, fullModel, { content: parsed.content }, null)),
              )
            }
            parsed.toolCalls.forEach((tc, index) => {
              controller.enqueue(
                encoder.encode(
                  sseChunk(completionId, created, fullModel, {
                    tool_calls: [
                      {
                        index,
                        id: `call_${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`,
                        type: 'function',
                        function: { name: tc.name, arguments: tc.arguments },
                      },
                    ],
                  }, null),
                ),
              )
            })
            controller.enqueue(
              encoder.encode(
                sseChunk(completionId, created, fullModel, {}, parsed.toolCalls.length > 0 ? 'tool_calls' : 'stop'),
              ),
            )
          } else {
            await client.pollReply(
              turn,
              (delta) => {
                controller.enqueue(
                  encoder.encode(sseChunk(completionId, created, fullModel, { content: delta }, null)),
                )
                return true
              },
              request.signal,
            )
            controller.enqueue(encoder.encode(sseChunk(completionId, created, fullModel, {}, 'stop')))
          }
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          controller.enqueue(encoder.encode(sseErrorChunk(`Today 回复失败：${message}`)))
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        } finally {
          controller.close()
        }
      },
    })
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' },
    })
  }

  const provider: Provider = {
    id: TODAY_PROVIDER_ID,
    name: 'Today AI（国内版）',
    capabilities: {
      // 手机号短信登录（better-auth phone-number：面板直接发码、验码，服务端接令牌）。
      login: true,
      // 目录进 `/v1/models`（用户 2026-11-14 决定：把 3 个留用模型也放进列表，
      // 别的软件一拉就能看见；listModels 是纯静态返回，不打上游）。
      listModels: true,
      chat: true,
      balance: false,
      checkin: false,
      checkinBlockedReason: 'Today 没有独立的每日签到接口（只有 rapport 动作上报，暂未接入）。',
    },
    /**
     * 对象判别式：含 `sessionToken`（或 `session_token`）即是 Today 的凭据。
     *
     * ⚠️ 别家不用这个字段名，故不会误认；但 `provider` 字段若已声明且不是
     * today，仍拒绝 —— 防止显式声明被自动识别覆盖。
     */
    matchesShape(input: Record<string, unknown>) {
      const declared = input['provider']
      if (typeof declared === 'string' && declared !== '' && declared !== TODAY_PROVIDER_ID) return false
      const token = input['sessionToken'] ?? input['session_token']
      return typeof token === 'string' && token.trim() !== ''
    },
    parseCredential(input: unknown): ProviderCredential {
      if (typeof input === 'string') {
        const token = input.trim()
        if (!SESSION_TOKEN_PATTERN.test(token)) {
          throw new ProviderError({
            provider: TODAY_PROVIDER_ID,
            message: 'Today 会话令牌形状不对（应为 32 位字母数字串）',
          })
        }
        return {
          provider: TODAY_PROVIDER_ID,
          uid: `today-${tokenFingerprint(token).slice(0, 12)}`,
          accessToken: token,
          refreshToken: '',
          expiresAt: 0,
          nickname: '',
          extras: { realm: 'cn' },
        }
      }
      if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        throw new ProviderError({ provider: TODAY_PROVIDER_ID, message: 'Today 凭据必须是对象或会话令牌字符串' })
      }
      const record = input as Record<string, unknown>
      const tokenRaw = record['sessionToken'] ?? record['session_token'] ?? record['accessToken']
      if (typeof tokenRaw !== 'string' || tokenRaw.trim() === '') {
        throw new ProviderError({
          provider: TODAY_PROVIDER_ID,
          message: 'Today 凭据缺少会话令牌（字段 sessionToken）',
        })
      }
      const token = tokenRaw.trim()
      const uidRaw = record['uid']
      const uid =
        typeof uidRaw === 'string' && uidRaw.trim() !== ''
          ? uidRaw.trim()
          : `today-${tokenFingerprint(token).slice(0, 12)}`
      const nickname = typeof record['nickname'] === 'string' ? (record['nickname'] as string) : ''
      const expiresAt = typeof record['expiresAt'] === 'number' ? (record['expiresAt'] as number) : 0
      const realm = typeof record['realm'] === 'string' ? (record['realm'] as string) : 'cn'
      return {
        provider: TODAY_PROVIDER_ID,
        uid,
        accessToken: token,
        refreshToken: '',
        expiresAt,
        nickname,
        extras: { realm, ...(typeof record['domain'] === 'string' ? { domain: record['domain'] as string } : {}) },
      }
    },
    async listModels(): Promise<ProviderModel[]> {
      return TODAY_MODEL_OPTIONS.map((id) => ({
        id,
        name: id,
        contextWindow: 0,
        maxOutput: 0,
        supportsImage: false,
        // ⚠️ 套餐是按月计量（实测 66% 已用），不是无限免费 —— 不标 free。
        isFree: false,
      }))
    },
    chat,
    /**
     * 429/402 换号；401/403 也换号（另一个账号的令牌可能还活着）。
     * 5xx 不换号（同一上游，换号无用）。
     *
     * ⚠️ 只在网关 `!upstream.ok` 分支里被咨询 —— 本文件 `chat()` 预检失败
     * 时返回非 2xx Response，正好走那条分支。
     */
    shouldRotate(status: number): boolean {
      return status === 429 || status === 402 || status === 401 || status === 403
    },
    // ⚠️ 没有 refresh()：会话令牌没有轮换型 refresh token，
    // JWT 由本文件在每次调用时自动换取；令牌本身死了就必须重新导入。
  }

  return provider
}

/** 生产注册用的单例。 */
export const todayProvider: Provider = buildTodayProvider()

/** 把 ProviderError/未知异常转成网关 `!upstream.ok` 分支能处理的 Response。 */
function errorResponse(error: unknown): Response {
  if (error instanceof ProviderError) {
    return jsonErrorResponse(error.httpStatus === 0 ? 502 : error.httpStatus, error.message)
  }
  if ((error as Error)?.name === 'AbortError') {
    return jsonErrorResponse(499, 'Today 请求被客户端取消')
  }
  return jsonErrorResponse(502, error instanceof Error ? error.message : String(error))
}

/** OpenAI 兼容的 JSON 错误响应（网关按状态码做失败记账与换号）。 */
function jsonErrorResponse(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message, type: 'upstream_error' } }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

// ─────────────────────────── 管理端：注册账号 ───────────────────────────

/**
 * 注册一个 Today 账号（供 `POST /admin/today/accounts` 调用）。
 *
 * 流程：校验令牌 → `me()` 拿真实用户 id（同时验证令牌有效）→
 * `pricing()` 拿该账号的模型选项（失败不阻塞注册）→ 存账号 + 加密凭据。
 *
 * ⚠️ 只返回非敏感字段，**绝不回令牌**。
 */
export async function registerTodayAccount(
  env: Env,
  input: {
    sessionToken?: string
    nickname?: string
    expiresAt?: number
    realm?: string
  },
  fetcher: typeof fetch = fetch,
): Promise<{
  uid: string
  provider: string
  nickname: string
  realm: string
  plan: string
  models: string[]
}> {
  const token = typeof input.sessionToken === 'string' ? input.sessionToken.trim() : ''
  if (token === '') {
    throw new ProviderError({ provider: TODAY_PROVIDER_ID, message: 'sessionToken 必填（Today 原始会话令牌）' })
  }
  const client = new TodayClient(token, { fetcher })
  const me = await client.me(AbortSignal.timeout(API_TIMEOUT_MS))
  const nickname = input.nickname ?? me.preferredName ?? ''
  const realm = input.realm ?? 'cn'
  let plan = ''
  let models: string[] = []
  try {
    const pricing = await client.pricing(AbortSignal.timeout(API_TIMEOUT_MS))
    plan = pricing.plan
    models = pricing.options
      .filter((o) => !o.disabled)
      .map((o) => normalizeTodayOptionName(o.id))
      // 只回网关留用的模型（用户留 4.1-flash、5.3、5.3-flash 三个），其余的不往外报。
      .filter((m) => TODAY_MODEL_OPTIONS.includes(m))
  } catch {
    // ⚠️ 套餐读不到不阻塞注册：账号本身已验证通过，模型选项下次调用时再探。
  }
  const storageUid = `${TODAY_PROVIDER_ID}:${me.id}`
  const credential: ProviderCredential = {
    provider: TODAY_PROVIDER_ID,
    uid: me.id,
    accessToken: token,
    refreshToken: '',
    expiresAt: typeof input.expiresAt === 'number' ? input.expiresAt : 0,
    nickname,
    extras: { realm },
  }
  const now = Date.now()
  await env.pool.createAccount(
    { uid: storageUid, nickname, realm, provider: TODAY_PROVIDER_ID },
    now,
  )
  await env.pool.revive(storageUid, now)
  await env.pool.putCredential(storageUid, credential, now)
  return { uid: storageUid, provider: TODAY_PROVIDER_ID, nickname, realm, plan, models }
}

// ─────────────────────────── 手机号短信登录 ───────────────────────────

/**
 * Today 手机号短信登录（better-auth phone-number 插件，2026-11-27 实测）。
 *
 *   发码：POST {auth}/api/auth/phone-number/send-otp
 *         {phoneNumber: '+86138…'} → 200 {"message":"code sent"}
 *   验码：POST {auth}/api/auth/phone-number/verify
 *         {phoneNumber, code} → 成功即登录，原始会话令牌在响应体
 *         （session.token / data.session.token / token）或 Set-Cookie
 *         （better-auth.session_token）里；错码回 400 INVALID_OTP。
 *
 * ⚠️ 令牌 60 天有效，没有 refresh：死了就重新走一遍短信登录。
 * ⚠️ 验证码默认 5 分钟有效（better-auth phone-number 的 expiresIn=300s），
 * 登录会话的过期时刻与它对齐。
 */
const TODAY_SMS_CODE_TTL_MS = 5 * 60 * 1000

/** 手机号归一化成 E.164（+86…）：接受 138… / +86138… / 86138… 三种写法。 */
export function normalizeTodayPhone(raw: string): string {
  const digits = raw.trim().replace(/[\s-]/g, '')
  if (digits.startsWith('+86')) return digits
  if (digits.startsWith('86') && digits.length === 13) return `+${digits}`
  return `+86${digits}`
}

/** 手机号掩码（只作账号昵称，不存完整号码）：138****8000。 */
export function maskTodayPhone(e164: string): string {
  const national = e164.replace(/^\+86/, '')
  if (/^1\d{10}$/.test(national)) return `${national.slice(0, 3)}****${national.slice(7)}`
  return e164
}

async function postTodayAuth(
  path: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Response> {
  let res: Response
  try {
    res = await fetch(`${AUTH_BASE}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Origin: APP_ORIGIN,
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    })
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw error
    throw new ProviderError({
      provider: TODAY_PROVIDER_ID,
      message: `Today 短信登录请求失败（网络）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }
  return res
}

/** 发短信验证码（不返回任何敏感信息）。 */
export async function sendTodaySmsCode(phoneE164: string, signal: AbortSignal): Promise<void> {
  const res = await postTodayAuth('/api/auth/phone-number/send-otp', { phoneNumber: phoneE164 }, signal)
  const text = await res.text().catch(() => '')
  if (!res.ok) {
    throw new ProviderError({
      provider: TODAY_PROVIDER_ID,
      message: `Today 验证码发送失败：HTTP ${res.status} ${text.slice(0, 200)}`,
      httpStatus: res.status,
      retryable: res.status >= 500,
    })
  }
}

/** 从 better-auth 登录响应体里抠会话令牌（多个可能的位置按序试）。 */
function pickTokenFromBody(body: unknown): string {
  const record = (body ?? {}) as Record<string, unknown>
  const tryToken = (v: unknown): string => (typeof v === 'string' && v.trim() !== '' ? v.trim() : '')
  const session = record['session']
  if (session !== null && typeof session === 'object') {
    const t = tryToken((session as Record<string, unknown>)['token'])
    if (t !== '') return t
  }
  const data = record['data']
  if (data !== null && typeof data === 'object') {
    const d = data as Record<string, unknown>
    const ds = d['session']
    if (ds !== null && typeof ds === 'object') {
      const t = tryToken((ds as Record<string, unknown>)['token'])
      if (t !== '') return t
    }
    const t = tryToken(d['token'])
    if (t !== '') return t
  }
  return tryToken(record['token'])
}

/** 从 Set-Cookie 里抠会话令牌（better-auth.session_token，可能 URL 编码过）。 */
function pickTokenFromCookie(res: Response): string {
  const headers = res.headers as unknown as { getSetCookie?: () => string[] }
  const combined =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie.call(res.headers).join('; ')
      : (res.headers.get('set-cookie') ?? '')
  const m = /better-auth\.session_token=([^;,\s]+)/.exec(combined)
  if (m?.[1] === undefined || m[1] === '') return ''
  try {
    return decodeURIComponent(m[1])
  } catch {
    return m[1]
  }
}

/**
 * 验码登录：成功返回凭据（accessToken = 原始会话令牌）。
 *
 * ⚠️ 错码是**正常业务失败**（上游 400 INVALID_OTP），不要包成 5xx；
 * 调用方按 `ProviderError` 的 message 直接展示即可。
 */
export async function loginTodayBySmsCode(
  phoneE164: string,
  code: string,
  signal: AbortSignal,
): Promise<{ credential: ProviderCredential }> {
  const res = await postTodayAuth(
    '/api/auth/phone-number/verify',
    { phoneNumber: phoneE164, code },
    signal,
  )
  const text = await res.text().catch(() => '')
  if (!res.ok) {
    let msg = text.slice(0, 200)
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>
      if (typeof parsed['message'] === 'string' && parsed['message'] !== '') msg = parsed['message']
    } catch {
      // 非 JSON 就用原文
    }
    throw new ProviderError({
      provider: TODAY_PROVIDER_ID,
      message: `Today 验证码校验失败：${msg}`,
      httpStatus: res.status,
    })
  }
  let parsed: unknown = null
  try {
    parsed = JSON.parse(text)
  } catch {
    // 令牌可能只在 Cookie 里
  }
  const token = pickTokenFromBody(parsed) || pickTokenFromCookie(res)
  if (token === '') {
    throw new ProviderError({
      provider: TODAY_PROVIDER_ID,
      message: 'Today 登录成功但没拿到会话令牌（响应里既无 token 也无 Cookie），请重试',
    })
  }
  const credential: ProviderCredential = {
    provider: TODAY_PROVIDER_ID,
    uid: `today-${tokenFingerprint(token).slice(0, 12)}`,
    accessToken: token,
    refreshToken: '',
    expiresAt: 0,
    nickname: maskTodayPhone(phoneE164),
    extras: { realm: 'cn' },
  }
  return { credential }
}
