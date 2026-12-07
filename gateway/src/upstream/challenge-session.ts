/**
 * 挑战会话（FlareSolverr 形态的纯 HTTP 部分，pj.41–43、pj.46、pj.49）。
 *
 * ## 只做纯 HTTP 能用的部分
 *
 * - **会话复用**（pj.43）：一次解验证拿到的 Cookie 留在会话里，
 *   后续请求走同一会话，不用每次重新解挑战；
 * - **只要 Cookie 不要页面内容**（pj.46）：`cookiesOnlyView` 只返回
 *   Cookie（+ 配对的 UA），本模块根本不存页面内容；
 * - **Cookie 与 UA 必须配对**（pj.49）：`applySessionToHeaders` 强制
 *   执行 —— 调用方传了不同的 UA 或 Cookie 就直接抛错，
 *   不静默改写（静默改写会让调用方以为自己传的 UA 生效了）。
 *
 * ## 明确不做的部分（浏览器在 FC 上跑不了）
 *
 * - 浏览器解验证本身（pj.41 的「起浏览器打开目标地址」）：
 *   FC 是纯 Node、无浏览器，解验证要独立部署的求解服务，
 *   由那个服务（或人工在浏览器里解完）把 Cookie 交给这里；
 * - 会话里的浏览器实例（pj.44 的销毁对象是浏览器进程）：
 *   这里只有内存里的 Cookie，`destroy` 清掉记录即可。
 *
 * ## 存储与寿命
 *
 * 会话只存在**进程内存**（`ChallengeSessionStore`，挂在 `Env` 上）：
 * - 优点：零 TableStore 往返、不新增表、Cookie 不落盘；
 * - 代价：冷启动即丢、多实例各存各的 —— 对单人低流量网关够用，
 *   要跨实例持久化以后再把会话加密存进 KV（Cookie 是 bearer 凭证，
 *   落盘必须走 `CREDENTIAL_KEY` 加密，不能明文存）。
 *
 * ## 指标
 *
 * 创建/复用结果由 store 内部记到 `upstream/metrics.ts`
 *（`challenge_session_created_total`、`challenge_session_reuse_total`、
 * 求解耗时）；UA 配对违规由 `callUpstream` 的调用点记
 *（`applySessionToHeaders` 本身保持纯函数，抛错不记数）。
 */

/** 一条 Cookie（只存名与值；请求头里的 Cookie 没有 domain/path 这些属性）。 */
export interface ChallengeCookie {
  name: string
  value: string
}

/** 一个挑战会话：一次解验证的产物（Cookie + 配对的 UA）。 */
export interface ChallengeSession {
  /** 稳定 id（`crypto.randomUUID()`）。 */
  id: string
  /** 域名（归一化后的 hostname，如 `example.com`）。 */
  host: string
  /** 解验证时用的 User-Agent；后续请求必须用同一个（pj.49）。 */
  userAgent: string
  /** 会话 Cookie。 */
  cookies: ChallengeCookie[]
  /** 创建时刻（epoch ms）。 */
  createdAt: number
  /** 最近一次复用时刻（epoch ms）。 */
  lastUsedAt: number
  /** 过期时刻（epoch ms）。 */
  expiresAt: number
  /** 已复用次数。 */
  useCount: number
}

/** 默认 TTL：1 小时。 */
export const DEFAULT_CHALLENGE_SESSION_TTL_MS = 3_600_000
/** TTL 上限：24 小时（再长就该重新解一次，而不是无限续）。 */
export const MAX_CHALLENGE_SESSION_TTL_MS = 86_400_000
/** TTL 下限：60 秒（更短的会话没有复用价值）。 */
export const MIN_CHALLENGE_SESSION_TTL_MS = 60_000
/** 进程内会话上限（防内存无限涨；满了就拒绝新建，等旧的过期）。 */
export const MAX_CHALLENGE_SESSIONS = 200

/** 会话元数据视图（列表接口用，**不含 Cookie 值**）。 */
export type ChallengeSessionMeta = Omit<ChallengeSession, 'cookies'> & { cookieCount: number }

/** Cookie 专用视图（pj.46：只要 Cookie，不要页面内容）。 */
export interface ChallengeSessionCookiesView {
  id: string
  host: string
  userAgent: string
  cookies: ChallengeCookie[]
  createdAt: number
  lastUsedAt: number
  expiresAt: number
  useCount: number
}

import { recordChallengeReuse, recordChallengeSolve } from './metrics.js'

/** Cookie 名合法字符（`name=value` 里名不能含空白、`=`、`;`）。 */
const COOKIE_NAME_RE = /^[^\s=;]+$/

/**
 * 解析 Cookie 输入。
 *
 * 接受两种形态：
 * - 字符串：请求 `Cookie` 头形态，`a=b; c=d`（分号分隔）；
 * - 数组：`[{ name, value }]`。
 *
 * 返回 `undefined` 表示输入非法（调用方应报 400）：
 * 空串、空数组、条目缺 `=`、名非法、值不是字符串。
 * 同名取最后一个（与浏览器同款语义）。
 */
export function parseChallengeCookies(input: unknown): ChallengeCookie[] | undefined {
  const pairs: Array<[string, string]> = []
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (trimmed === '') return undefined
    for (const part of trimmed.split(';')) {
      const piece = part.trim()
      if (piece === '') continue
      const eq = piece.indexOf('=')
      if (eq <= 0) return undefined
      const name = piece.slice(0, eq).trim()
      const value = piece.slice(eq + 1).trim()
      if (!COOKIE_NAME_RE.test(name)) return undefined
      pairs.push([name, value])
    }
  } else if (Array.isArray(input)) {
    if (input.length === 0) return undefined
    for (const item of input) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) return undefined
      const o = item as Record<string, unknown>
      if (typeof o.name !== 'string' || !COOKIE_NAME_RE.test(o.name)) return undefined
      if (typeof o.value !== 'string') return undefined
      pairs.push([o.name, o.value])
    }
  } else {
    return undefined
  }
  if (pairs.length === 0) return undefined
  // 同名取最后一个
  const byName = new Map<string, string>()
  for (const [name, value] of pairs) byName.set(name, value)
  return [...byName.entries()].map(([name, value]) => ({ name, value }))
}

/** 把 Cookie 拼成请求 `Cookie` 头（`a=b; c=d`）。 */
export function serializeChallengeCookies(cookies: readonly ChallengeCookie[]): string {
  return cookies.map((c) => `${c.name}=${c.value}`).join('; ')
}

/**
 * 归一化会话域名。
 *
 * 接受裸域名（`example.com`）或完整 URL（`https://example.com/path` → `example.com`）；
 * 返回 `undefined` 表示非法（空、含空白、超长、URL 解析失败）。
 */
export function normalizeSessionHost(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > 253 || /\s/.test(trimmed)) return undefined
  let host = trimmed
  if (trimmed.includes('://')) {
    try {
      host = new URL(trimmed).hostname
    } catch {
      return undefined
    }
  } else {
    host = trimmed.split('/')[0] ?? ''
  }
  host = host.toLowerCase()
  if (host === '' || host.length > 253) return undefined
  return host
}

/** 会话元数据视图（不含 Cookie 值）。 */
export function sessionMetaView(session: ChallengeSession): ChallengeSessionMeta {
  const { cookies, ...rest } = session
  return { ...rest, cookieCount: cookies.length }
}

/** Cookie 专用视图（pj.46：只返回 Cookie 与配对信息，不返回页面内容）。 */
export function cookiesOnlyView(session: ChallengeSession): ChallengeSessionCookiesView {
  return {
    id: session.id,
    host: session.host,
    userAgent: session.userAgent,
    cookies: session.cookies.map((c) => ({ ...c })),
    createdAt: session.createdAt,
    lastUsedAt: session.lastUsedAt,
    expiresAt: session.expiresAt,
    useCount: session.useCount,
  }
}

function findHeader(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v
  }
  return undefined
}

/**
 * 把会话应用到请求头上（pj.49 强制配对点）。
 *
 * - `User-Agent`：调用方没传 → 用会话的；传了且与会话的不同 → **抛错**；
 * - `Cookie`：调用方没传 → 用会话的 Cookie；传了且与会话拼出的不同 → **抛错**。
 *
 * ⚠️ 抛错而不是静默改写：防护方认的是「凭证与客户端对不上」，
 * 静默改写会让调用方以为自己传的 UA/Cookie 生效了，排障方向全错。
 * 调用方应在外层把这个错记成 `challenge_session_ua_mismatch_total`
 *（见 `upstream/client.ts` 的 `callUpstream`）。
 */
export function applySessionToHeaders(
  session: ChallengeSession,
  headers: Record<string, string>,
): Record<string, string> {
  const existingUa = findHeader(headers, 'User-Agent')
  if (existingUa !== undefined && existingUa !== session.userAgent) {
    throw new Error(
      `challenge session UA 不配对（pj.49）：会话 ${session.id}（${session.host}）要求 ` +
        `User-Agent 与解验证时一致，调用方传了不同的 UA；Cookie 与 UA 对不上会被防护重新出挑战`,
    )
  }
  const serialized = serializeChallengeCookies(session.cookies)
  const existingCookie = findHeader(headers, 'Cookie')
  if (existingCookie !== undefined && existingCookie !== serialized) {
    throw new Error(
      `challenge session Cookie 冲突：调用方自带 Cookie 与会话 ${session.id}（${session.host}）` +
        `的 Cookie 不一致；一个请求只能带一套会话凭证`,
    )
  }
  const next: Record<string, string> = { ...headers }
  // 删掉原有键（大小写可能不同），再用规范大小写写回，避免一头两键。
  for (const k of Object.keys(next)) {
    if (k.toLowerCase() === 'user-agent' || k.toLowerCase() === 'cookie') delete next[k]
  }
  next['User-Agent'] = session.userAgent
  next['Cookie'] = serialized
  return next
}

/** 进程内挑战会话存储（挂在 `Env` 上，见 `src/fc/handler.ts` 的 `createEnv`）。 */
export class ChallengeSessionStore {
  private sessions = new Map<string, ChallengeSession>()

  /** 删掉已过期的会话（每次写前与列表前调）。 */
  private prune(now: number): void {
    for (const [id, session] of this.sessions) {
      if (now >= session.expiresAt) this.sessions.delete(id)
    }
  }

  /**
   * 建一个会话（求解服务解完验证、或人工在浏览器解完后，把 Cookie 交进来）。
   *
   * `solveMs` 是求解耗时（毫秒，调用方上报；没有就不记耗时）。
   * 入参非法（域名/UA/Cookie 不合格）或会话已满时抛错（调用方转 400/429）。
   */
  create(input: {
    host: unknown
    userAgent: unknown
    cookies: unknown
    ttlMs?: unknown
    solveMs?: unknown
    now?: number
  }): ChallengeSession {
    const now = input.now ?? Date.now()
    const host = normalizeSessionHost(input.host)
    if (host === undefined) {
      throw new Error('challenge session host 非法：要裸域名或完整 URL')
    }
    if (typeof input.userAgent !== 'string' || input.userAgent.trim() === '') {
      throw new Error('challenge session userAgent 必填：Cookie 必须与解验证时的 UA 配对')
    }
    const userAgent = input.userAgent.trim()
    if (userAgent.length > 512) {
      throw new Error('challenge session userAgent 过长（>512 字符）')
    }
    const cookies = parseChallengeCookies(input.cookies)
    if (cookies === undefined) {
      throw new Error('challenge session cookies 非法：要 `a=b; c=d` 字符串或 [{name, value}] 数组')
    }
    let ttlMs = DEFAULT_CHALLENGE_SESSION_TTL_MS
    if (typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs)) {
      ttlMs = Math.min(Math.max(Math.floor(input.ttlMs), MIN_CHALLENGE_SESSION_TTL_MS), MAX_CHALLENGE_SESSION_TTL_MS)
    }
    this.prune(now)
    if (this.sessions.size >= MAX_CHALLENGE_SESSIONS) {
      throw new Error(
        `challenge session 已满（${MAX_CHALLENGE_SESSIONS} 个）：先销毁不用的会话，等旧会话过期后再建`,
      )
    }
    const session: ChallengeSession = {
      id: crypto.randomUUID(),
      host,
      userAgent,
      cookies,
      createdAt: now,
      lastUsedAt: now,
      expiresAt: now + ttlMs,
      useCount: 0,
    }
    this.sessions.set(session.id, session)
    const solveMs =
      typeof input.solveMs === 'number' && Number.isFinite(input.solveMs) && input.solveMs >= 0
        ? input.solveMs
        : undefined
    recordChallengeSolve(host, solveMs)
    return session
  }

  /**
   * 复用一个会话（pj.43：命中就续用，不用重新解验证）。
   *
   * 命中时更新 `lastUsedAt` 与 `useCount` 并记 `hit`；
   * 过期时删掉并记 `expired`；不存在记 `missing`。
   */
  use(id: string, now: number = Date.now()): ChallengeSession | undefined {
    const session = this.sessions.get(id)
    if (session === undefined) {
      recordChallengeReuse('unknown', 'missing')
      return undefined
    }
    if (now >= session.expiresAt) {
      this.sessions.delete(id)
      recordChallengeReuse(session.host, 'expired')
      return undefined
    }
    session.lastUsedAt = now
    session.useCount += 1
    recordChallengeReuse(session.host, 'hit')
    return session
  }

  /** 只读一个会话（不更新复用时间、不记指标；管理端查看用）。 */
  get(id: string, now: number = Date.now()): ChallengeSession | undefined {
    const session = this.sessions.get(id)
    if (session === undefined || now >= session.expiresAt) return undefined
    return session
  }

  /** 销毁一个会话（用完即销；返回是否真的删掉了一个）。 */
  destroy(id: string): boolean {
    return this.sessions.delete(id)
  }

  /** 列出未过期的会话元数据（不含 Cookie 值）。 */
  list(now: number = Date.now()): ChallengeSessionMeta[] {
    this.prune(now)
    return [...this.sessions.values()].map(sessionMetaView)
  }

  /** 当前未过期会话数（面板/指标用）。 */
  size(now: number = Date.now()): number {
    this.prune(now)
    return this.sessions.size
  }
}
