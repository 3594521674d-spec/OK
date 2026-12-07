/**
 * 轻量进程内指标（pj.52 的最小版 Prometheus 导出）。
 *
 * ## 为什么不用 prom-client 这类库
 *
 * 网关部署包是纯 Node 代码 zip、预算 4MB（见 `scripts/build.sh`），
 * 多一个依赖就多一份体积与冷启动；这里只需要 4 组计数器，
 * 手写渲染（Prometheus 文本格式）不到 100 行，零依赖。
 *
 * ## 记什么
 *
 * - `upstream_block_total{layer,upstream}`：pj.15 分层诊断的落点 ——
 *   每次对话路径（buddy 路径与 provider 路径）把上游失败分类后记一笔，
 *   层（`layer`）见 `upstream/client.ts` 的 `BlockLayer`。
 *   ⚠️ 只在两条对话路径记（`gateway/server.ts`），
 *   续期/签到/任务等控制面路径的 `classify` 不记 —— 那些是后台动作，
 *   记进来会把「用户被拦」与「后台探活失败」混成一个数。
 * - `challenge_session_created_total{host}` /
 *   `challenge_solve_duration_seconds_{sum,count}{host}`：挑战会话
 *   （FlareSolverr 形态的纯 HTTP 部分，见 `challenge-session.ts`）
 *   的创建次数与求解耗时（`solveMs` 由调用方上报，没有就不记耗时）。
 * - `challenge_session_reuse_total{host,result}`：会话复用结果，
 *   `result` 为 `hit`（命中）/`expired`（过期）/`missing`（不存在）。
 * - `challenge_session_ua_mismatch_total{host}`：Cookie 与 User-Agent
 *   配对违规被拦下的次数（pj.49 的强制执行点）。
 *
 * ## 作用域与寿命
 *
 * 计数器是**进程内内存**：FC 实例冷启动即清零，多实例各记各的。
 * 对单人低流量网关够用；要跨实例聚合以后再接远端存储。
 * 导出端点是 `GET /metrics`（见 `src/index.ts`，只认主密钥）。
 */

/** 拦截层（与 `upstream/client.ts` 的 `BlockLayer` 同款取值，字符串一致）。 */
export type MetricBlockLayer =
  | 'tls'
  | 'ip'
  | 'account'
  | 'channel'
  | 'model'
  | 'network'
  | 'server'
  | 'unknown'

/** 会话复用结果。 */
export type ChallengeReuseResult = 'hit' | 'expired' | 'missing'

interface Counters {
  /** key：`JSON.stringify([layer, upstream])`。 */
  upstreamBlock: Map<string, number>
  /** key：host。 */
  challengeCreated: Map<string, number>
  /** key：host；求解耗时秒数之和。 */
  challengeSolveSecondsSum: Map<string, number>
  /** key：host；记过耗时的求解次数。 */
  challengeSolveSecondsCount: Map<string, number>
  /** key：`JSON.stringify([host, result])`。 */
  challengeReuse: Map<string, number>
  /** key：host。 */
  challengeUaMismatch: Map<string, number>
}

function emptyCounters(): Counters {
  return {
    upstreamBlock: new Map(),
    challengeCreated: new Map(),
    challengeSolveSecondsSum: new Map(),
    challengeSolveSecondsCount: new Map(),
    challengeReuse: new Map(),
    challengeUaMismatch: new Map(),
  }
}

/** 进程内计数器单例（模块级；`resetMetrics` 只给单测用）。 */
let counters: Counters = emptyCounters()

/** 单测用：清零全部计数器。 */
export function resetMetrics(): void {
  counters = emptyCounters()
}

function bump(map: Map<string, number>, key: string, by = 1): void {
  map.set(key, (map.get(key) ?? 0) + by)
}

/** 记一次上游拦截（对话路径分类后调；`upstream` 是上游域名或供应商 id）。 */
export function recordUpstreamBlock(layer: MetricBlockLayer, upstream: string): void {
  bump(counters.upstreamBlock, JSON.stringify([layer, upstream]))
}

/** 记一次挑战会话创建；`solveMs` 有值时同时记求解耗时。 */
export function recordChallengeSolve(host: string, solveMs?: number): void {
  bump(counters.challengeCreated, host)
  if (solveMs !== undefined && Number.isFinite(solveMs) && solveMs >= 0) {
    const seconds = solveMs / 1000
    bump(counters.challengeSolveSecondsSum, host, seconds)
    bump(counters.challengeSolveSecondsCount, host, 1)
  }
}

/** 记一次挑战会话复用结果。 */
export function recordChallengeReuse(host: string, result: ChallengeReuseResult): void {
  bump(counters.challengeReuse, JSON.stringify([host, result]))
}

/** 记一次 Cookie 与 User-Agent 配对违规（被拦下）。 */
export function recordChallengeUaMismatch(host: string): void {
  bump(counters.challengeUaMismatch, host)
}

/** Prometheus 标签值转义（`\`、`"`、换行）。 */
export function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

function labels(pairs: Array<[string, string]>): string {
  return pairs.map(([k, v]) => `${k}="${escapeLabelValue(v)}"`).join(',')
}

/**
 * 渲染 Prometheus 文本格式（`text/plain; version=0.0.4`）。
 *
 * 只有有数据的指标族才输出（空计数器不占行）；数字用 `String(n)`，
 * 耗时 sum 保留 3 位小数（毫秒精度够用，避免浮点长尾）。
 */
export function renderPrometheusMetrics(): string {
  const lines: string[] = []

  if (counters.upstreamBlock.size > 0) {
    lines.push('# HELP upstream_block_total 上游拦截计数（按拦截层与上游分）')
    lines.push('# TYPE upstream_block_total counter')
    for (const [key, value] of [...counters.upstreamBlock.entries()].sort()) {
      const [layer = '', upstream = ''] = (JSON.parse(key) as string[])
      lines.push(`upstream_block_total{${labels([['layer', layer], ['upstream', upstream]])}} ${value}`)
    }
  }

  if (counters.challengeCreated.size > 0) {
    lines.push('# HELP challenge_session_created_total 挑战会话创建次数（按域名分）')
    lines.push('# TYPE challenge_session_created_total counter')
    for (const [host, value] of [...counters.challengeCreated.entries()].sort()) {
      lines.push(`challenge_session_created_total{${labels([['host', host]])}} ${value}`)
    }
  }

  if (counters.challengeSolveSecondsCount.size > 0) {
    lines.push('# HELP challenge_solve_duration_seconds 挑战求解耗时（秒，按域名分）')
    lines.push('# TYPE challenge_solve_duration_seconds summary')
    for (const [host, count] of [...counters.challengeSolveSecondsCount.entries()].sort()) {
      const sum = counters.challengeSolveSecondsSum.get(host) ?? 0
      lines.push(
        `challenge_solve_duration_seconds_sum{${labels([['host', host]])}} ${sum.toFixed(3)}`,
      )
      lines.push(
        `challenge_solve_duration_seconds_count{${labels([['host', host]])}} ${count}`,
      )
    }
  }

  if (counters.challengeReuse.size > 0) {
    lines.push('# HELP challenge_session_reuse_total 挑战会话复用次数（按域名与结果分）')
    lines.push('# TYPE challenge_session_reuse_total counter')
    for (const [key, value] of [...counters.challengeReuse.entries()].sort()) {
      const [host = '', result = ''] = (JSON.parse(key) as string[])
      lines.push(
        `challenge_session_reuse_total{${labels([['host', host], ['result', result]])}} ${value}`,
      )
    }
  }

  if (counters.challengeUaMismatch.size > 0) {
    lines.push('# HELP challenge_session_ua_mismatch_total Cookie 与 UA 配对违规被拦次数（按域名分）')
    lines.push('# TYPE challenge_session_ua_mismatch_total counter')
    for (const [host, value] of [...counters.challengeUaMismatch.entries()].sort()) {
      lines.push(`challenge_session_ua_mismatch_total{${labels([['host', host]])}} ${value}`)
    }
  }

  return lines.length === 0 ? '' : `${lines.join('\n')}\n`
}
