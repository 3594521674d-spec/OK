/**
 * 行为事件上报（`POST /v2/report`）。
 *
 * ## 同一个端点，四套指纹，走**不同域名**
 *
 * 这是最容易被搞混的地方（AGENTS.md §6.1）：
 *
 * | 指纹 | 域名 | 头族 |
 * |---|---|---|
 * | CLI | `www.codebuddy.cn`（billing 域） | `billingHeaders` |
 * | 桌面 | `copilot.tencent.com`（chat 域） | `desktopHeaders` |
 * | Web | `www.workbuddy.cn`（web 域） | `webHeaders` |
 * | mp | `www.codebuddy.cn`（billing 域） | `mpHeaders` |
 *
 * ⇒ **同一条事件，发错域名 = 点不亮**。故这里把四个入口显式分开，
 * 而不是做一个带 `realm` 参数的通用函数（那样调用方很容易传错）。
 *
 * ## 上报成功 ≠ 计分
 *
 * 上游返回 200 不代表任务进度真的涨了（计分是**异步**的，实测 5–8s 才落定）。
 * 故上报后必须**回读进度**确认 —— 见 `taskrunner/verify.ts`（第 5 步）。
 */

import { resolveUpstream, type Env } from '../env.js'
import { callUpstream, classify, parseEnvelope, UpstreamError } from './client.js'
import { billingHeaders, desktopHeaders, mpHeaders, webHeaders } from './headers.js'
import type { Event } from './events.js'

/** 上报结果。 */
export interface ReportResult {
  ok: boolean
  httpStatus: number
  detail: string
}

/** 一次 /v2/report 响应的解析结果（纯函数，见 parseReportOutcome）。 */
export interface ReportOutcome {
  ok: boolean
  detail: string
}

/**
 * 解析一次 `/v2/report` 的响应（纯函数，便于单测锁死）。
 *
 * ## 为什么需要它：同一个业务码 `10001`，在不同端点语义不同
 *
 * - 签到/领奖端点：`10001` = 幂等命中（已做过），视为成功（见 `upstream/checkin.ts`）。
 * - `/v2/report`：上游 2026-11-11 起**收紧了格式校验**——事件字段类型不对
 *   （如布尔写成字符串 `"1"`）时，整条事件被丢弃，但 HTTP 仍是 2xx，
 *   信封是 `{"code":10001,"msg":"partial success: kept=4 events, dropped=1 events by format validation","data":{"dropped":1,"invalidIndices":[2],"kept":4}}`
 *   （来源：`misakano7545/workbuddy2api-panel` 2026-11-11 的修复，
 *   其 `buddyapp_enter_click` 的 `isFirstPage` 传字符串 `"1"` 被丢，
 *   导致 Buddy_App / Buddy_App_QQ 永远停在 0/1）。
 *
 * 若按通用分类走，它会被标成 `already_done`，看起来像「已做过、成功了」，
 * 实际是有事件丢了、任务点不亮 —— 正是 AGENTS.md §7.2 禁止的「静默失败」形态。
 *
 * 故这里显式识别「部分成功」形态：`data.dropped > 0`（或 msg 含 partial success）
 * 时一律判失败，并把保留/丢弃数与被丢下标写进 detail，排查直接定位到第几条事件。
 * 其余形态沿用通用分类（`10001` 不带 dropped 信息时仍走 `already_done`，
 * 保持既有行为，不凭空改判据）。
 */
export function parseReportOutcome(httpStatus: number, raw: string, eventCount: number): ReportOutcome {
  const envelope = parseEnvelope(raw)
  if (envelope !== undefined && envelope.code === 10001) {
    const data = (envelope.data ?? {}) as Record<string, unknown>
    const dropped = typeof data.dropped === 'number' ? data.dropped : 0
    const kept = typeof data.kept === 'number' ? data.kept : undefined
    const indices = Array.isArray(data.invalidIndices) ? data.invalidIndices : []
    if (dropped > 0 || /partial success/i.test(envelope.msg)) {
      const keptText = kept !== undefined ? `保留 ${kept} 条` : `保留 ${eventCount - dropped} 条`
      const idxText = indices.length > 0 ? `（下标 ${indices.join('、')}）` : ''
      return {
        ok: false,
        detail: `部分成功：上游${keptText}、丢弃 ${dropped} 条${idxText}，格式校验未通过——检查被丢弃事件的字段类型（布尔不要传字符串）；原消息：${envelope.msg}`,
      }
    }
  }
  if (envelope !== undefined && envelope.code === 0) {
    return { ok: true, detail: `已上报 ${eventCount} 条事件` }
  }
  if (httpStatus >= 200 && httpStatus < 300 && envelope === undefined) {
    return { ok: true, detail: `已上报 ${eventCount} 条事件` }
  }
  const c = classify(httpStatus, raw)
  return { ok: false, detail: `${c.kind}: ${c.msg || raw.slice(0, 160)}` }
}

/** 内部：发一次上报。 */
async function postReport(
  url: string,
  headers: Record<string, string>,
  events: Event[],
): Promise<ReportResult> {
  const res = await callUpstream({
    method: 'POST',
    url,
    headers,
    body: JSON.stringify(events),
  })

  // ⚠️ `callUpstream` 已把「2xx 但业务码非 0」判为 not ok；`/v2/report` 的
  // 部分成功（code 10001 + dropped>0）也落在这里，由 parseReportOutcome
  // 显式识别并写明被丢下标，而不是笼统标成 already_done。
  if (res.ok) return { ok: true, httpStatus: res.httpStatus, detail: `已上报 ${events.length} 条事件` }
  const outcome = parseReportOutcome(res.httpStatus, res.raw, events.length)
  return { ok: outcome.ok, httpStatus: res.httpStatus, detail: outcome.detail }
}

/**
 * CLI 指纹上报（billing 域）。
 *
 * 用于 `chat_5`（对话活跃）与 `first_buddy` 的前置解锁。
 * 每条事件前应有 ≥1s 间隔（Go 侧 `reportGap = 1050ms`），由调用方在步骤间控节奏。
 */
export async function reportCli(
  ctx: { uid: string; accessToken: string },
  env: Env,
  events: Event[],
): Promise<ReportResult> {
  if (events.length === 0) return { ok: true, httpStatus: 0, detail: '无事件' }
  const bases = resolveUpstream(env)
  return await postReport(
    `${bases.billing}/v2/report`,
    billingHeaders({ uid: ctx.uid, accessToken: ctx.accessToken }),
    events,
  )
}

/**
 * 桌面指纹上报（chat 域）。
 *
 * ⚠️ 桌面事件的公共指纹由 `events.desktopFingerprint()` 注入到**每条**事件 ——
 * 服务端按 `machineId`/`extName` 判定是否来自桌面端。
 */
export async function reportDesktop(
  ctx: { uid: string; accessToken: string },
  env: Env,
  events: Event[],
): Promise<ReportResult> {
  if (events.length === 0) return { ok: true, httpStatus: 0, detail: '无事件' }
  const bases = resolveUpstream(env)
  return await postReport(
    `${bases.chat}/v2/report`,
    desktopHeaders({ uid: ctx.uid, accessToken: ctx.accessToken }),
    events,
  )
}

/** Web 指纹上报（web 域）。用于 `Library_read` 等 web 端任务。 */
export async function reportWeb(
  ctx: { uid: string; accessToken: string },
  env: Env,
  events: Event[],
): Promise<ReportResult> {
  if (events.length === 0) return { ok: true, httpStatus: 0, detail: '无事件' }
  const bases = resolveUpstream(env)
  return await postReport(
    `${bases.web}/v2/report`,
    webHeaders({ uid: ctx.uid, accessToken: ctx.accessToken }),
    events,
  )
}

/** mp 指纹上报（billing 域，带 mp 头）。用于 `Sequential_Tasks_*` 与 `school_season`。 */
export async function reportMp(
  ctx: { uid: string; accessToken: string },
  env: Env,
  events: Event[],
): Promise<ReportResult> {
  if (events.length === 0) return { ok: true, httpStatus: 0, detail: '无事件' }
  const bases = resolveUpstream(env)
  return await postReport(
    `${bases.billing}/v2/report`,
    { ...mpHeaders({ uid: ctx.uid, accessToken: ctx.accessToken }), 'X-Client-Platform': 'mp-weixin' },
    events,
  )
}

/**
 * 把公共指纹注入到每条事件（业务字段优先）。
 *
 * ⚠️ 顺序很重要：业务字段**覆盖**指纹字段。这样调用方可以显式对齐设备标识
 * （如 mp 任务覆盖 `machineId`），而不用改指纹函数。
 */
export function withFingerprint(events: Event[], fingerprint: Event): Event[] {
  return events.map((ev) => ({ ...fingerprint, ...ev }))
}

/**
 * 反探测脱敏：把请求体里的裸数字 `11128` 改写。
 *
 * ## 为什么必须做
 *
 * 上游的**反探测**机制：请求体里只要出现裸 `11128` 就整单拦截，
 * 与该数字的上下文无关（`code=11128` / 裸 `11128` / `错误码 11128` 全部命中），
 * 而相邻的 `11148` / `11101` / `11115` 均放行
 * （Go 侧 `sanitize.go:70-76` 实测记录）。
 *
 * 因果很微妙：**11128 正是这类拦截自身的错误码**，上游据此识别
 * 「在讨论/回显其内部错误码」的请求。所以这串数字**出现在请求里本身就是拦截条件**，
 * 不改写必然失败。
 *
 * 改法：插入连字符（`11-128`）保留可读性与指代。
 * ⚠️ 零宽空格**无效** —— 实测上游会先归一化再匹配。
 */
export function sanitizeFingerprints(text: string): string {
  if (!text.includes('11128')) return text
  return text.replaceAll('11128', '11-128')
}

/** 对事件数组做脱敏（JSON 序列化后整体替换，覆盖所有字段）。 */
export function sanitizeEvents(events: Event[]): Event[] {
  const serialized = JSON.stringify(events)
  if (!serialized.includes('11128')) return events
  return JSON.parse(sanitizeFingerprints(serialized)) as Event[]
}
