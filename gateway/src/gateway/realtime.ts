/**
 * OpenAI Realtime 透传骨架（**未接通，只搭了架子**）。
 *
 * ## 现状（诚实说明，2026-11-18）
 *
 * - `POST /v1/realtime/sessions`（创建会话，HTTP）：**已实现转发**
 *   （见 {@link handleRealtimeSession}）—— 它是纯 HTTP，上游
 *   `POST https://api.openai.com/v1/realtime/sessions` 回一个临时
 *   `client_secret`，客户端拿它直连上游 WebSocket。
 * - `GET /v1/realtime`（WebSocket 升级透传）：**只有骨架**
 *   （见 {@link handleRealtime}）—— 路由存在、鉴权走网关 API Key，
 *   但收到升级请求时**明确报 501**，不假装已通。
 *
 * ## 为什么 WebSocket 透传只是骨架
 *
 * 1. **FC 入口没有接 `upgrade` 事件**：`src/fc/handler.ts` 起的是
 *    普通 HTTP 服务器，`Upgrade: websocket` 的请求会落到普通 HTTP
 *    处理里 —— 本服务现在根本没有「把一条 WS 连接从客户端接到上游」
 *    的 plumbing。
 * 2. **FC 上 WebSocket 长连接可能受限**：函数计算的实例会被回收、
 *    出站连接数有限，一条 Realtime 会话动辄几分钟到几十分钟，
 *    透传它等于把 FC 实例钉住 —— 是否撑得住、超时多久，要实测后
 *    才知道，**不能先写「已支持」再让用户去撞墙**。
 * 3. Node 侧也没有可用的 WS 客户端依赖（本项目零 WebSocket 依赖，
 *    要接需引入 `ws` 或用 undici 的 WebSocket，并处理双向帧转发、
 *    背压、断线重连 —— 那是一整个新模块，不是几行代码）。
 *
 * ## 现在能怎么用 Realtime（在透传接通之前）
 *
 * 客户端调 `POST /v1/realtime/sessions`（网关鉴权 + 选 openai 号 +
 * 转发上游）拿到 `client_secret` 后，**直接连**
 * `wss://api.openai.com/v1/realtime`（上游地址见
 * {@link REALTIME_UPSTREAM_WS_URL}）—— 语音流不经过本网关，
 * 不消耗本网关的出站连接。这条路今晚就能用，只是「会话创建」
 * 走了网关，「语音透传」没走网关。
 *
 * ## 失败必须显式
 *
 * 收到 WebSocket 升级请求时回 501 + 明确原因与替代路径
 * （`POST /v1/realtime/sessions`），而不是静默挂起或回一个
 * 空的 101。没导入 openai 账号时 `sessions` 接口报 503（与
 * embeddings / rerank 同款口径）。
 */

import { type Env } from '../env.js'
import type { FcContext } from '../fc/context.js'
import type { AccountPool } from '../pool/account-pool.js'
import { json, jsonError } from './http.js'
import type { GatewayResult } from './server.js'
import { providerIds } from '../providers/index.js'
import { splitModelName, type ProviderCredential } from '../providers/types.js'

/** 上游 Realtime WebSocket 地址（客户端直连用；网关目前不透传它）。 */
export const REALTIME_UPSTREAM_WS_URL = 'wss://api.openai.com/v1/realtime'
/** 上游 Realtime HTTP 地址（会话创建用）。 */
export const REALTIME_UPSTREAM_HTTP_BASE = 'https://api.openai.com/v1'

/** 会话创建缺省供应商（`model` 前缀可指定别的 OpenAI 兼容上游）。 */
export const DEFAULT_REALTIME_PROVIDER = 'openai'
/** 会话创建缺省模型（OpenAI Realtime 的缺省模型名）。 */
export const DEFAULT_REALTIME_MODEL = 'gpt-realtime'

/** 上游请求超时（毫秒）：会话创建是单次短请求，取 30 秒。 */
export const REALTIME_TIMEOUT_MS = 30_000

/** 该请求是不是 WebSocket 升级请求（`Upgrade: websocket` 头）。 */
export function isRealtimeUpgrade(request: Request): boolean {
  const upgrade = request.headers.get('upgrade')
  return upgrade !== null && upgrade.trim().toLowerCase() === 'websocket'
}

/**
 * `GET /v1/realtime`（WebSocket 升级透传）—— **骨架：明确报 501**。
 *
 * ⚠️ 不要在这里「假装接通」：没有 plumbing 就回 501 + 原因 + 替代路径。
 * 鉴权已在路由层的 `guardV1` 里做过（子密钥 Bearer / x-api-key，
 * 管理员主密钥也可调），到这里的请求一定是已鉴权的。
 */
export async function handleRealtime(
  request: Request,
  _env: Env,
  _realm = 'cn',
  _ctx?: FcContext,
): Promise<GatewayResult> {
  const upgrade = isRealtimeUpgrade(request)
  return {
    response: json(
      {
        error: {
          message: 'Realtime WebSocket 透传尚未实现：本网关目前不代理 WebSocket 长连接'
            + '（FC 上长连接可能受限，且入口尚未接 upgrade 事件）。'
            + '请先调 POST /v1/realtime/sessions 创建会话，拿 client_secret 直连上游。',
          type: 'not_implemented',
          code: 'realtime_not_implemented',
        },
        // ⚠️ 扩展字段（OpenAI 原生没有）：让客户端不用猜「去哪连、怎么绕过」。
        upstream_websocket_url: REALTIME_UPSTREAM_WS_URL,
        is_websocket_upgrade: upgrade,
        limitation:
          'FC 函数实例会被回收、出站连接数有限，一条 Realtime 会话动辄几分钟到几十分钟，'
          + '透传它等于把实例钉住 —— 是否撑得住要实测后才知道。',
        workaround: 'POST /v1/realtime/sessions（本网关已转发）→ 用返回的 client_secret 直连 wss://api.openai.com/v1/realtime',
      },
      501,
    ),
  }
}

/** 用户是否在面板关闭了某供应商（关闭 = 彻底关掉，与对话路径同口径）。 */
async function isProviderClosed(env: Env, providerId: string): Promise<boolean> {
  try {
    const settings = await env.pool.getProviderSettings()
    return settings.disabled.includes(providerId)
  } catch {
    return false
  }
}

/** realm 自动回退（与向量网关同理）。 */
async function resolveRealtimeRealm(env: Env, realm: string, providerId: string): Promise<string> {
  const has = async (r: string): Promise<boolean> => {
    try {
      const accounts = await env.pool.listAccounts(r, Date.now())
      return accounts.some((a) => (a.provider ?? 'buddy') === providerId)
    } catch {
      return false
    }
  }
  if (await has(realm)) return realm
  const other = realm === 'cn' ? 'global' : 'cn'
  if (await has(other)) return other
  return realm
}

/** 选一个该供应商的账号并取凭据（无号返回 undefined；凭据缺失也算无号）。 */
async function pickRealtimeCandidate(
  pool: AccountPool,
  realm: string,
  providerId: string,
  model: string,
  /** 分组硬隔离：子密钥的 group，非空时只选同组账号（见 `pool.pick`）。 */
  group = '',
  /** 直连账号白名单：非空时只选表里的账号，优先级高于分组（见 `pool.pick`）。 */
  accounts: string[] = [],
): Promise<{ uid: string; credential: ProviderCredential } | undefined> {
  const picked = await pool.pick({ realm, provider: providerId, model, exclude: [], now: Date.now(), ...(group !== '' ? { group } : {}), ...(accounts.length > 0 ? { accounts } : {}) })
  if (picked === undefined) return undefined
  const credential = (await pool.getCredential(picked.uid)) as ProviderCredential | undefined
  if (credential === undefined) return undefined
  return { uid: picked.uid, credential }
}

/** 记一笔会话创建用量（按次记，input/output 为 0，没有 token 数）。 */
async function recordRealtimeUsage(
  pool: AccountPool,
  uid: string,
  model: string,
  ok: boolean,
  ms: number,
  errorKind?: string,
): Promise<void> {
  try {
    await pool.recordUsage({
      at: Date.now(),
      uid,
      model,
      input: 0,
      output: 0,
      ok,
      ms,
      ...(errorKind === undefined ? {} : { errorKind }),
    })
  } catch (error) {
    console.error('[realtime] 用量记账失败：', error instanceof Error ? error.message : String(error))
  }
}

/**
 * `POST /v1/realtime/sessions`（创建 Realtime 会话，HTTP 转发）。
 *
 * 上游：`POST {base}/realtime/sessions`，`Authorization: Bearer <KEY>`，
 * body 原样透传（`{model, voice, instructions, …}`，OpenAI Realtime
 * 会话创建形态），响应原样回传（含 `client_secret`，客户端拿它直连
 * `wss://api.openai.com/v1/realtime`）。
 *
 * ⚠️ `client_secret` 是**临时密钥**：网关只转发、不落盘、不记日志
 * （用量里只记「调了一次」，不记 secret 本身）。
 */
export async function handleRealtimeSession(
  request: Request,
  env: Env,
  realm = 'cn',
  _ctx?: FcContext,
  /** 分组硬隔离：子密钥的 group，非空时只选同组账号（见 `pool.pick`）。 */
  group = '',
  /** 直连账号白名单：非空时只选表里的账号，优先级高于分组（见 `pool.pick`）。 */
  accounts: string[] = [],
  fetcher: typeof fetch = fetch,
): Promise<GatewayResult> {
  let rawBody: unknown = {}
  try {
    rawBody = await request.json()
  } catch {
    // 空 body 也合法（全用缺省值）；解析失败就当空对象。
    rawBody = {}
  }
  const body = rawBody !== null && typeof rawBody === 'object' && !Array.isArray(rawBody)
    ? (rawBody as Record<string, unknown>)
    : {}
  const rawModel = typeof body['model'] === 'string' ? body['model'] : ''
  const model = rawModel === '' ? DEFAULT_REALTIME_MODEL : rawModel
  const routed = splitModelName(model, providerIds(), DEFAULT_REALTIME_PROVIDER)
  const providerId = routed.provider
  if (await isProviderClosed(env, providerId)) {
    return { response: jsonError(403, `供应商「${providerId}」已被用户关闭（面板里重新启用后可用）`, 'provider_disabled') }
  }
  const activeRealm = await resolveRealtimeRealm(env, realm, providerId)
  const pool = env.pool
  const candidate = await pickRealtimeCandidate(pool, activeRealm, providerId, routed.model, group, accounts)
  if (candidate === undefined) {
    return { response: jsonError(503, `还没有导入「${providerId}」账号：请在面板「供应商」里导入该供应商的 KEY，导入后才能创建 Realtime 会话`, 'no_realtime_account') }
  }
  const baseUrlRaw = candidate.credential.extras['baseUrl']
  const baseUrl = typeof baseUrlRaw === 'string' && baseUrlRaw !== ''
    ? baseUrlRaw
    : REALTIME_UPSTREAM_HTTP_BASE
  const base = baseUrl.replace(/\/+$/, '')
  const url = base.endsWith('/v1') ? `${base}/realtime/sessions` : `${base}/v1/realtime/sessions`
  const startedAt = Date.now()
  const fullModel = `${providerId}/${routed.model}`
  let response: Response
  try {
    response = await fetcher(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${candidate.credential.accessToken}`,
      },
      body: JSON.stringify({ ...body, model: routed.model }),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(REALTIME_TIMEOUT_MS)]),
    })
  } catch (error) {
    await recordRealtimeUsage(pool, candidate.uid, fullModel, false, Date.now() - startedAt, 'upstream_error')
    const message = error instanceof Error ? error.message : String(error)
    return { response: jsonError(502, `上游 Realtime 会话创建失败（网络）：${message.slice(0, 200)}`, 'upstream_error') }
  }
  if (!response.ok) {
    await recordRealtimeUsage(pool, candidate.uid, fullModel, false, Date.now() - startedAt, 'upstream_error')
    if (response.status === 401 || response.status === 403) {
      return { response: jsonError(502, `上游「${providerId}」鉴权失败（HTTP ${response.status}）：KEY 不对、已被停用，或账号未开通 Realtime 权限`, 'upstream_error') }
    }
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      return { response: jsonError(501, `上游「${providerId}」没有 Realtime 会话接口（HTTP ${response.status}）：该上游可能不支持 Realtime`, 'realtime_not_supported') }
    }
    return { response: jsonError(502, `上游 Realtime 会话创建失败（HTTP ${response.status}）`, 'upstream_error') }
  }
  let payload: unknown
  try {
    payload = (await response.json()) as unknown
  } catch {
    await recordRealtimeUsage(pool, candidate.uid, fullModel, false, Date.now() - startedAt, 'upstream_error')
    return { response: jsonError(502, '上游 Realtime 会话接口返回的不是合法 JSON', 'upstream_error') }
  }
  await recordRealtimeUsage(pool, candidate.uid, fullModel, true, Date.now() - startedAt)
  return { response: json(payload) }
}
