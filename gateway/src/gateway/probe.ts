/**
 * 主动探活（gw.33/gw.34）。
 *
 * ## 两条能力
 *
 * - gw.33 后台健康检查主动探活：后台循环按配置间隔逐个探活部署，
 *   探活失败的部署立刻移出路由池，不用等真实用户请求先撞一次失败才发现。
 *   本网关的「路由池」就是账号池：探活失败的账号记一笔失败，
 *   连续失败到阈值就进冷却（`cooledUntil` 之前选号跳过它），
 *   成功一次就清零 —— 与 `pool.applyFailure` 的熔断是同一口径的两条线，
 *   探活只做「观测 + 冷却」，不直接禁用账号（禁用仍是运营手段）。
 * - gw.34 容错阈值策略：按错误类型设阈值，认证错 2 次才冷却、
 *   超时 4 次才冷却、其余 3 次才冷却，避免一次瞬时抖动就踢掉健康部署。
 *
 * ## 驱动
 *
 * `runProbeRound(env)` 跑一轮：调现成的 `checkProvidersHealth`
 * （逐账号 `listModels`，只读探针，不续期），把每个账号的结果记进来。
 * 驱动方式（二选一，都是显式开启）：
 * - 定时器：`runScheduledJobs` 里 `PROBE_ENABLED=1` 时每轮调一次；
 * - 手动：`POST /admin/health/probe` 立刻跑一轮。
 * 未配置时什么都不跑 —— 探活是新增行为，默认关。
 *
 * ## 形态
 *
 * 进程内内存状态（FC 实例级）：每个账号的连续失败计数与冷却截止。
 * 实例重启会丢状态：探活冷却本来就是「观测口径的软状态」，丢了只会让
 * 账号多被探一次，不会放行坏账号（真正的熔断在账号池里，不在这里）。
 */

import { checkProvidersHealth } from './health.js'
import type { Env } from '../env.js'
import { recordChannelError } from './channel-monitor.js'

/** 探活失败按错误类型设阈值（gw.34：认证错 2 次、超时 4 次、其余 3 次才冷却）。 */
export const PROBE_ALLOWED_FAILS = {
  auth: 2,
  timeout: 4,
  other: 3,
} as const

/** 探活失败的错误类型。 */
export type ProbeErrorKind = keyof typeof PROBE_ALLOWED_FAILS

/** 冷却时长（毫秒）：到阈值后冷却 10 分钟，到期自动回池。 */
export const PROBE_COOLDOWN_MS = 10 * 60 * 1000

/** 一个账号的探活状态。 */
export interface ProbeAccountState {
  provider: string
  uid: string
  /** 连续失败次数（成功一次清零）。 */
  consecutiveFails: number
  /** 最近一次失败的错误类型。 */
  lastErrorKind: ProbeErrorKind | ''
  /** 冷却截止（epoch ms，`0` = 没在冷却）。 */
  cooledUntil: number
  /** 最近一次探活成功时刻（`0` = 还没成功过）。 */
  lastOkAt: number
  /** 最近一次探活失败时刻（`0` = 还没失败过）。 */
  lastFailAt: number
  /** 最近一次失败文案（前 200 字）。 */
  lastDetail: string
}

const probeStates = new Map<string, ProbeAccountState>()

function probeKey(provider: string, uid: string): string {
  return `${provider}\n${uid}`
}

/**
 * 把一次探活失败归类（gw.34 的阈值按这个类型查）。
 *
 * - 401/403 / 鉴权类文案 → `auth`；
 * - 超时 / 504 / `TimeoutError` → `timeout`；
 * - 其余 → `other`。
 */
export function classifyProbeError(status: number | undefined, detail: string): ProbeErrorKind {
  const text = detail.toLowerCase()
  if (
    status === 401 || status === 403
    || /auth|unauthor|forbidden|invalid.?token|token.?expir|expired|200003|apig\.0602/.test(text)
  ) return 'auth'
  if (status === 504 || status === 408 || /timeout|timed out|deadline|504/.test(text)) return 'timeout'
  return 'other'
}

/**
 * 记一次探活结果（**纯状态机**，不碰网络与存储）。
 *
 * - 成功：连续失败清零、冷却取消、记 `lastOkAt`；
 * - 失败：连续失败 +1；到该错误类型的阈值就进冷却（10 分钟），
 *   冷却期内 `isProbeCooled` 为真，选号侧可跳过它。
 *
 * @returns 更新后的状态。
 */
export function recordProbeOutcome(
  provider: string,
  uid: string,
  ok: boolean,
  detail = '',
  now: number = Date.now(),
): ProbeAccountState {
  const key = probeKey(provider, uid)
  const prev = probeStates.get(key) ?? {
    provider, uid, consecutiveFails: 0, lastErrorKind: '', cooledUntil: 0,
    lastOkAt: 0, lastFailAt: 0, lastDetail: '',
  }
  if (ok) {
    const next: ProbeAccountState = {
      ...prev, consecutiveFails: 0, lastErrorKind: '', cooledUntil: 0,
      lastOkAt: now, lastDetail: '',
    }
    probeStates.set(key, next)
    return next
  }
  const kind = classifyProbeError(undefined, detail)
  const consecutiveFails = prev.consecutiveFails + 1
  const threshold = PROBE_ALLOWED_FAILS[kind]
  const next: ProbeAccountState = {
    ...prev,
    consecutiveFails,
    lastErrorKind: kind,
    cooledUntil: consecutiveFails >= threshold ? now + PROBE_COOLDOWN_MS : prev.cooledUntil,
    lastFailAt: now,
    lastDetail: detail.slice(0, 200),
  }
  probeStates.set(key, next)
  return next
}

/** 该账号当前是否在探活冷却里（冷却过期算不在）。 */
export function isProbeCooled(provider: string, uid: string, now: number = Date.now()): boolean {
  const state = probeStates.get(probeKey(provider, uid))
  if (state === undefined) return false
  return state.cooledUntil > 0 && now < state.cooledUntil
}

/** 全部账号的探活状态快照（按 provider/uid 排序，供管理面展示）。 */
export function probeSummary(): ProbeAccountState[] {
  return [...probeStates.values()].sort((a, b) =>
    a.provider === b.provider ? (a.uid < b.uid ? -1 : 1) : (a.provider < b.provider ? -1 : 1),
  )
}

/** 单测 / 排查用：清空探活状态（生产代码不调）。 */
export function clearProbeStateForTest(): void {
  probeStates.clear()
}

/**
 * 跑一轮主动探活（gw.33）。
 *
 * 调现成的 `checkProvidersHealth`（只读探针，不续期、不改凭据），
 * 每个账号的结果记进探活状态，失败的再记一条渠道错误（供
 * `channel-monitor` 的去重与回填用）。
 *
 * ⚠️ 探活失败**不抛**：一家上游挂了不能让整轮探活挂掉，
 * `checkProvidersHealth` 本来就是逐账号 try 的口径。
 *
 * @returns 本轮的健康结果（与 `GET /admin/providers/health` 同形）+
 * 探活状态快照。
 */
export async function runProbeRound(env: Env): Promise<{
  providers: Array<{ id: string; accounts: Array<{ uid: string; ok: boolean; detail: string }> }>
  probe: ProbeAccountState[]
}> {
  const now = Date.now()
  const health = await checkProvidersHealth(env)
  for (const row of health.providers) {
    for (const account of row.accounts) {
      recordProbeOutcome(row.id, account.uid, account.ok, account.detail, now)
      if (!account.ok) {
        recordChannelError({
          at: now,
          provider: row.id,
          uid: account.uid,
          kind: classifyProbeError(undefined, account.detail) === 'auth' ? 'auth_error' : 'upstream_error',
          message: account.detail,
        })
      }
    }
  }
  return { providers: health.providers, probe: probeSummary() }
}
