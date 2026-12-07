/**
 * 刷新恢复记账（gw.121）。
 *
 * ## 为什么要有它（CLIProxyAPI `codex-refresh-recovery.md` 的教训）
 *
 * 刷新令牌的结果有三种，不是两种：
 * 1. 明确成功 —— 新凭据落盘，请求重放；
 * 2. 明确失败 —— 上游说 refresh token 废了，不再试；
 * 3. **结果不明** —— 刷新请求超时、进程被杀、响应没读完：
 *    新令牌可能已经发下来了，也可能没有。
 *
 * 第 3 种最危险：若当成失败「再刷一次」，旧 refresh token 可能已被
 * 上游轮换作废（一次性的 refresh token 刷两次，第二次必然失败，
 * 还可能把第一次拿到的新凭据丢掉）；若当成成功「上报成功」，
 * 实际上可能根本没换到新令牌。
 *
 * 故：**刷新前先记一条领取记录（claim），结果不明时不上报成功、也不重放**。
 * 恢复的唯一依据是这条领取记录 + 收据（receipt），删记录、重启、
 * 重导旧令牌都不算恢复 —— 恢复必须能拿出收据对上号。
 *
 * ## 形态
 *
 * 进程内内存账本（FC 实例级）：claim 一次刷新、resolve 一次结果。
 * 同一 `(provider, uid)` 已有未关闭的 claim 时，新的刷新**直接被拦**
 * （`replayBlocked`），调用方把「有未确认的领取记录」当成刷新失败回给用户，
 * 而不是再打一次上游。实例重启会丢账本 —— 但那正是「删记录不算恢复」：
 * 重启后没有收据，刷新从「未知」重新开始，不会有人误以为它恢复了。
 *
 * ⚠️ 本模块**不**决定「要不要刷新」：那是各调用点的判据（401/403 等）。
 * 它只管「一次刷新从领到结的全过程可追溯、结果不明不重放」。
 */

/** 一次刷新领取的结果。 */
export type RefreshOutcome = 'success' | 'failed' | 'unknown'

/** 一条刷新领取记录。 */
export interface RefreshClaim {
  /** 收据号（`rf_` + 16 位 hex，恢复时凭它对账）。 */
  id: string
  provider: string
  uid: string
  claimedAt: number
  /** `open` = 还没结论（这就是「结果不明」的状态本身）。 */
  status: 'open' | RefreshOutcome
  /** 结论细节（失败原因 / 不明原因），成功时为空串。 */
  detail: string
  /** 结论时刻（`0` = 还没结论）。 */
  resolvedAt: number
}

/** 账本里最多留多少条已关闭的记录（防内存无限涨）。 */
export const REFRESH_CLAIM_HISTORY_LIMIT = 200

/** 已关闭记录保留多久（毫秒）：超过就剪掉，剪掉 ≠ 恢复。 */
export const REFRESH_CLAIM_HISTORY_TTL_MS = 60 * 60 * 1000

const claims = new Map<string, RefreshClaim>()
const openByKey = new Map<string, string>()

function claimKey(provider: string, uid: string): string {
  return `${provider}\n${uid}`
}

function newClaimId(): string {
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  return `rf_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
}

function pruneHistory(now: number): void {
  if (claims.size <= REFRESH_CLAIM_HISTORY_LIMIT) return
  const closed: RefreshClaim[] = []
  for (const c of claims.values()) {
    if (c.status !== 'open') closed.push(c)
  }
  closed.sort((a, b) => a.resolvedAt - b.resolvedAt)
  for (const c of closed) {
    if (claims.size <= REFRESH_CLAIM_HISTORY_LIMIT) break
    if (now - c.resolvedAt < REFRESH_CLAIM_HISTORY_TTL_MS) break
    claims.delete(c.id)
  }
}

/**
 * 领一次刷新（刷新前调）。
 *
 * @returns `{ blocked: false, claim }` 正常领取；已有未关闭的领取时
 * `{ blocked: true, claim: <那条未关闭的记录> }` —— 调用方**不得重放**，
 * 应把「有未确认的领取记录」当刷新失败处理。
 */
export function claimRefresh(
  provider: string,
  uid: string,
  now: number = Date.now(),
): { blocked: false; claim: RefreshClaim } | { blocked: true; claim: RefreshClaim } {
  pruneHistory(now)
  const key = claimKey(provider, uid)
  const openId = openByKey.get(key)
  if (openId !== undefined) {
    const open = claims.get(openId)
    if (open !== undefined && open.status === 'open') return { blocked: true, claim: open }
    openByKey.delete(key)
  }
  const claim: RefreshClaim = {
    id: newClaimId(),
    provider,
    uid,
    claimedAt: now,
    status: 'open',
    detail: '',
    resolvedAt: 0,
  }
  claims.set(claim.id, claim)
  openByKey.set(key, claim.id)
  return { blocked: false, claim }
}

/**
 * 给一条领取记结论（刷新后调）。
 *
 * - `success`：新凭据已落盘，请求可重放；
 * - `failed`：上游明确说不行，不再试；
 * - `unknown`：超时/中断/响应没读完 —— **不上报成功、也不重放**，
 *   只留收据，等下一次凭这条收据恢复。
 *
 * 对不存在 / 已关闭的收据调本函数是空操作（不抛错）：调用方在
 * `catch` 里补记结论时，不该因为「收据没了」再炸一次。
 */
export function resolveRefreshClaim(
  claimId: string,
  outcome: RefreshOutcome,
  detail = '',
  now: number = Date.now(),
): RefreshClaim | undefined {
  const claim = claims.get(claimId)
  if (claim === undefined || claim.status !== 'open') return undefined
  claim.status = outcome
  claim.detail = detail.slice(0, 200)
  claim.resolvedAt = now
  openByKey.delete(claimKey(claim.provider, claim.uid))
  return claim
}

/** 查某账号当前未关闭的领取（没有返回 `undefined`）。 */
export function getOpenRefreshClaim(provider: string, uid: string): RefreshClaim | undefined {
  const id = openByKey.get(claimKey(provider, uid))
  if (id === undefined) return undefined
  const claim = claims.get(id)
  return claim !== undefined && claim.status === 'open' ? claim : undefined
}

/**
 * 凭收据恢复一次刷新的结论（gw.121「靠领取记录和收据恢复」）。
 *
 * 有结论的收据返回它的状态；没结论（`open`）返回 `unknown`；
 * 收据不存在返回 `undefined` —— **不存在 ≠ 恢复了**，
 * 删记录、重启、重导旧令牌都拿不到收据，也就不算恢复。
 */
export function recoverRefreshOutcome(
  claimId: string,
): { status: RefreshOutcome; claim: RefreshClaim } | undefined {
  const claim = claims.get(claimId)
  if (claim === undefined) return undefined
  return { status: claim.status === 'open' ? 'unknown' : claim.status, claim }
}

/**
 * 判断一次刷新抛错是不是「结果不明」（超时 / 中断 / 响应没读完）。
 *
 * 只有这种错才记 `unknown`；其余错（上游明确 4xx、凭据缺材料）记 `failed`。
 * 判据宁可偏窄：把不明的错判成失败，顶多是「少一次重试机会」；
 * 把失败判成不明，会把一个已死的 refresh token 反复挂起。
 */
export function isRefreshOutcomeUnknown(error: unknown): boolean {
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return true
    return /timeout|timed out|aborted|abort|network error|fetch failed|terminated|interrupted/i.test(error.message)
  }
  return /timeout|aborted/i.test(String(error))
}

/** 单测 / 排查用：清空账本（生产代码不调）。 */
export function clearRefreshClaimsForTest(): void {
  claims.clear()
  openByKey.clear()
}
