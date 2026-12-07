/**
 * 运营活动（campaign）接口：读活动进度 + 领已达标的奖励。
 *
 * ## 移植来源
 *
 * Go 侧 `workbuddy2api-panel`（`internal/upstream/campaign.go` +
 * `internal/panel/campaign.go`，commit 0fadf98 / 1c007bb）。
 * 只借思路与接口形状，按本项目 Worker + 面板的路子重写 ——
 * Go 是常驻进程 + 3 并发读进度，这里是单请求串行（见 §7.2 的 CPU 纪律）。
 *
 * ## 与 growth 域的任务体系是**完全两套**
 *
 * - growth 任务：`/v2/activity/growth/tasks`，判据是行为事件，
 *   我们能用 ReportMPEvent 自己点亮（见 tasks.ts）；
 * - campaign 活动：`/portal/activity/<module>/tasks`，判据在服务端，
 *   **只认客户端真实会话**。Go 侧 2026-11-12 实测六条服务端侧伪造路径
 *   （mp 埋点、真实对话、web 会话、小程序口径会话、换 origin、真实 conversationId
 *   发埋点）**全部不计数**，`ai_chat.progress` 恒为 0。
 *
 * ⇒ 本文件只做**读进度 + 领奖**：进度由服务端算，我们负责把已达标未领的
 * 奖励领回来，省掉逐个账号进小程序点「领取」。
 *
 * ## 端点（web 域，Bearer + X-User-Id，带 activity_code 查询参数）
 *
 * ```
 * GET  /portal/activity/<module>/config?activity_code=…    活动窗口 / in_period
 * GET  /portal/activity/<module>/tasks?activity_code=…     任务表 + 本号进度
 * POST /portal/activity/<module>/tasks/<code>/viewed?…     标记已看（need_view 必做）
 * POST /portal/activity/<module>/tasks/<code>/claim?…      领奖（未达标 409 / 12304）
 * GET  /portal/activity/<module>/vouchers?activity_code=…  券库存 / 领取状态
 * ```
 *
 * ## 🔴 路径形状是踩过的坑（Go 侧 1c007bb）
 *
 * module 为空 → `/portal/activity`（星巴克这期：`campaign_starbucks_2026`
 * 直接挂在 /portal/activity 下）；module 非空 → `/portal/activity/<module>`
 * （早期咖啡节那期是 `/portal/activity/coffee`）。
 * 按「一定有模块段」拼成 `/portal/activity/campaign/tasks` 后上游照样回 200
 * 但任务表是空的 —— 看起来像「活动没有任务」，很难看出是路径错了。
 * `campaignBase` 与单测把它钉死。
 *
 * ## 头族
 *
 * 活动在小程序内打开，Go 侧用小程序口径：`X-Client-Platform: miniprogram`
 *（注意：不是 growth mp 任务的 `mp-weixin`）。
 */

import { resolveUpstream, type Env } from '../env.js'
import { callUpstream, classify, UpstreamError } from './client.js'
import type { HeaderMap } from './headers.js'

/** 星巴克活动（2026-11-12 ~ 11-16）：模块段为空，路径为 `/portal/activity/...`。 */
export const CAMPAIGN_STARBUCKS_MODULE = ''
/** 星巴克活动的 activity_code（小程序二级分包里写死的值）。 */
export const CAMPAIGN_STARBUCKS_CODE = 'campaign_starbucks_2026'

/** claim「条件不满足」（任务未达标）的业务码：是**正常业务分支**，不是故障。 */
export const CAMPAIGN_NOT_MET_CODE = 12304

/** 单个活动任务（含本号进度）。字段名对齐上游 JSON。 */
export interface CampaignTask {
  taskCode: string
  title: string
  description: string
  target: number
  rewardCredit: number
  rewardChance: number
  needView: boolean
  sort: number
  enabled: number
  stages: CampaignStage[]
  /** 以下来自 tasks[].progress 合并（服务端按账号算）。 */
  progress: number
  periodKey: string
  viewedAt: string
  status: string
}

/** 分阶段任务（邀请类：clicked → logged_in → joined）。 */
export interface CampaignStage {
  code: string
  progress: number
  trigger: string
  qualify: boolean
  seq: number
}

/** 邀请类任务的汇总（单独一层，前端按「3 人」显示）。 */
export interface CampaignInvite {
  count: number
  need: number
  open: boolean
}

/** 券的可领状态。 */
export interface CampaignVoucher {
  prizeCode: string
  title: string
  status: string
  claimable: boolean
  todayRemaining: number
  unused: number
  stockResetAt: number
}

/** 一次活动读取的完整快照。 */
export interface CampaignSnapshot {
  code: string
  title: string
  startAt: string
  endAt: string
  inPeriod: boolean
  serverTime: string
  invite: CampaignInvite
  tasks: CampaignTask[]
  vouchers: CampaignVoucher[]
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * 活动接口前缀。
 *
 * ⚠️ module 为空时**不带**模块段（星巴克这期的真实形状）。
 * 拼错不会报错，只会拿到空任务表 —— 单测钉住这个形状。
 */
export function campaignBase(module: string): string {
  if (module === '') return '/portal/activity'
  return `/portal/activity/${module}`
}

/**
 * 活动接口头族（Go 侧 `campaignJSON` 逐字口径）。
 *
 * ⚠️ `X-Client-Platform: miniprogram` —— 不是 growth mp 任务的 `mp-weixin`。
 */
export function campaignHeaders(input: { uid: string; accessToken: string }): HeaderMap {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...(input.accessToken === '' ? {} : { Authorization: `Bearer ${input.accessToken}` }),
    'X-User-Id': input.uid,
    'X-Client-Platform': 'miniprogram',
  }
}

/** 解析单个任务条目（progress 由调用方合并，不在这里填）。 */
export function parseCampaignTask(raw: unknown): CampaignTask | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const entry = raw as Record<string, unknown>
  const taskCode = str(entry.task_code)
  if (taskCode === '') return undefined
  const stages: CampaignStage[] = []
  if (Array.isArray(entry.stages)) {
    for (const s of entry.stages) {
      if (s === null || typeof s !== 'object' || Array.isArray(s)) continue
      const stage = s as Record<string, unknown>
      stages.push({
        code: str(stage.code),
        progress: num(stage.progress),
        trigger: str(stage.trigger),
        qualify: stage.qualify === true,
        seq: num(stage.seq),
      })
    }
  }
  return {
    taskCode,
    title: str(entry.title),
    description: str(entry.description),
    target: num(entry.target_count),
    rewardCredit: num(entry.reward_credit),
    rewardChance: num(entry.reward_chance),
    needView: entry.need_view === true,
    sort: num(entry.sort),
    enabled: num(entry.enabled),
    stages,
    progress: 0,
    periodKey: '',
    viewedAt: '',
    status: str(entry.status),
  }
}

/**
 * 解析任务表响应。
 *
 * ⚠️ `progress` 是按账号的**独立数组**，必须按 task_code 合并进任务表 ——
 * 不合并的话所有任务都显示 0/N，看起来像「一个都没做」。
 * 没有进度条目的任务说明还没开始，progress 保持 0（不能因此漏掉任务）。
 */
export function parseCampaignTasks(data: unknown): { invite: CampaignInvite; tasks: CampaignTask[] } {
  const invite: CampaignInvite = { count: 0, need: 0, open: false }
  const tasks: CampaignTask[] = []
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return { invite, tasks }
  const body = data as Record<string, unknown>

  if (body.invite !== null && typeof body.invite === 'object' && !Array.isArray(body.invite)) {
    const inv = body.invite as Record<string, unknown>
    invite.count = num(inv.count)
    invite.need = num(inv.need)
    invite.open = inv.open === true
  }

  // 先收 progress：task_code → {progress, periodKey, viewedAt}
  const byCode = new Map<string, { progress: number; periodKey: string; viewedAt: string }>()
  if (Array.isArray(body.progress)) {
    for (const p of body.progress) {
      if (p === null || typeof p !== 'object' || Array.isArray(p)) continue
      const entry = p as Record<string, unknown>
      const code = str(entry.task_code)
      if (code === '') continue
      byCode.set(code, {
        progress: num(entry.progress),
        periodKey: str(entry.period_key),
        viewedAt: str(entry.viewed_at),
      })
    }
  }

  if (Array.isArray(body.tasks)) {
    for (const raw of body.tasks) {
      const task = parseCampaignTask(raw)
      if (task === undefined) continue
      const p = byCode.get(task.taskCode)
      if (p !== undefined) {
        task.progress = p.progress
        task.periodKey = p.periodKey
        task.viewedAt = p.viewedAt
      }
      tasks.push(task)
    }
  }
  return { invite, tasks }
}

/** 解析活动配置响应 `{config: {...}}`。 */
export function parseCampaignConfig(data: unknown): {
  title: string
  startAt: string
  endAt: string
  inPeriod: boolean
  serverTime: string
} {
  const out = { title: '', startAt: '', endAt: '', inPeriod: false, serverTime: '' }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return out
  const cfg = (data as Record<string, unknown>).config
  if (cfg === null || typeof cfg !== 'object' || Array.isArray(cfg)) return out
  const c = cfg as Record<string, unknown>
  return {
    title: str(c.title),
    startAt: str(c.start_at),
    endAt: str(c.end_at),
    inPeriod: c.in_period === true,
    serverTime: str(c.server_time),
  }
}

/** 解析券状态响应 `{items: [...]}`。 */
export function parseCampaignVouchers(data: unknown): CampaignVoucher[] {
  const out: CampaignVoucher[] = []
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return out
  const items = (data as Record<string, unknown>).items
  if (!Array.isArray(items)) return out
  for (const raw of items) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const v = raw as Record<string, unknown>
    out.push({
      prizeCode: str(v.prize_code),
      title: str(v.title),
      status: str(v.status),
      claimable: v.claimable === true,
      todayRemaining: num(v.today_remaining),
      unused: num(v.unused),
      stockResetAt: num(v.stock_reset_at),
    })
  }
  return out
}

/** 任务是否已达标（含 viewed 前置由调用方处理）。target 缺失（上游没下发）不算达标。 */
export function campaignTaskReady(task: CampaignTask): boolean {
  if (task.target <= 0) return false
  return task.progress >= task.target
}

/** 上游调用上下文（与 tasks.ts 同口径）。 */
export interface CampaignContext {
  uid: string
  accessToken: string
  realm: string
}

/** 活动接口的业务错误（保留 code，供调用方区分「未达标」与真错误）。 */
export class CampaignError extends Error {
  readonly httpStatus: number
  readonly code: number
  constructor(input: { httpStatus: number; code: number; message: string }) {
    super(input.message)
    this.name = 'CampaignError'
    this.httpStatus = input.httpStatus
    this.code = input.code
  }
}

/** claim「条件不满足」（任务未达标）：是**正常业务分支**，不是故障。 */
export class CampaignNotMetError extends CampaignError {
  constructor(taskCode: string, message: string) {
    super({ httpStatus: 409, code: CAMPAIGN_NOT_MET_CODE, message: `任务 ${taskCode} 未达标：${message}` })
    this.name = 'CampaignNotMetError'
  }
}

/** 把一次非 ok 响应翻成错误；12304 单独识别为「未达标」。 */
function toCampaignError(taskCode: string | undefined, res: { httpStatus: number; raw: string; envelope?: { code?: number; msg?: string } }): Error {
  const code = res.envelope?.code
  if (code === CAMPAIGN_NOT_MET_CODE) {
    return new CampaignNotMetError(taskCode ?? '', res.envelope?.msg ?? '条件不满足')
  }
  const c = classify(res.httpStatus, res.raw)
  return new UpstreamError({
    kind: c.kind,
    httpStatus: res.httpStatus,
    code: c.code,
    message: `活动接口失败（${c.kind}）：${c.msg || res.raw.slice(0, 120)}`,
    detail: res.raw.slice(0, 400),
  })
}

function campaignQuery(code: string): string {
  return `activity_code=${encodeURIComponent(code)}`
}

/**
 * 读活动任务表 + 本号进度（含券状态）。
 *
 * ⚠️ config 与 vouchers 失败**不影响**任务进度（Go 侧同口径：那两步只在
 * 成功时合并）；tasks 失败则整步失败 —— 没有任务表就无从判断达标。
 */
export async function fetchCampaignSnapshot(
  ctx: CampaignContext,
  env: Env,
  module: string,
  code: string,
): Promise<CampaignSnapshot> {
  const bases = resolveUpstream(env)
  const headers = campaignHeaders({ uid: ctx.uid, accessToken: ctx.accessToken })
  const base = campaignBase(module)
  const q = campaignQuery(code)

  const snap: CampaignSnapshot = {
    code,
    title: '',
    startAt: '',
    endAt: '',
    inPeriod: false,
    serverTime: '',
    invite: { count: 0, need: 0, open: false },
    tasks: [],
    vouchers: [],
  }

  // 活动窗口（失败不影响任务进度）
  try {
    const cfg = await callUpstream({
      method: 'GET',
      url: `${bases.web}${base}/config?${q}`,
      headers,
    })
    if (cfg.ok) {
      const parsed = parseCampaignConfig(cfg.envelope?.data)
      snap.title = parsed.title
      snap.startAt = parsed.startAt
      snap.endAt = parsed.endAt
      snap.inPeriod = parsed.inPeriod
      snap.serverTime = parsed.serverTime
    }
  } catch {
    // 配置读不到时任务表照常读（inPeriod 缺省 false，由调用方按任务表判断）
  }

  // 任务表 + 本号进度（必需）
  const tasksRes = await callUpstream({
    method: 'GET',
    url: `${bases.web}${base}/tasks?${q}`,
    headers,
  })
  if (!tasksRes.ok) throw toCampaignError(undefined, tasksRes)
  const parsed = parseCampaignTasks(tasksRes.envelope?.data)
  snap.invite = parsed.invite
  snap.tasks = parsed.tasks

  // 券状态（失败不影响任务进度）
  try {
    const vs = await callUpstream({
      method: 'GET',
      url: `${bases.web}${base}/vouchers?${q}`,
      headers,
    })
    if (vs.ok) snap.vouchers = parseCampaignVouchers(vs.envelope?.data)
  } catch {
    // 券读不到时任务照常领
  }

  return snap
}

/**
 * 标记任务已看。need_view 的任务必须先调，否则 claim 会拒绝。
 * Go 侧对每个 ready 任务都先 viewed 再 claim（不区分 need_view），这里同口径。
 */
export async function viewCampaignTask(
  ctx: CampaignContext,
  env: Env,
  module: string,
  code: string,
  taskCode: string,
): Promise<void> {
  const bases = resolveUpstream(env)
  const headers = campaignHeaders({ uid: ctx.uid, accessToken: ctx.accessToken })
  const res = await callUpstream({
    method: 'POST',
    url: `${bases.web}${campaignBase(module)}/tasks/${encodeURIComponent(taskCode)}/viewed?${campaignQuery(code)}`,
    headers,
  })
  if (!res.ok) throw toCampaignError(taskCode, res)
}

/**
 * 领任务奖励。未达标抛 `CampaignNotMetError`（调用方应记为跳过，不是故障）。
 */
export async function claimCampaignTask(
  ctx: CampaignContext,
  env: Env,
  module: string,
  code: string,
  taskCode: string,
): Promise<void> {
  const bases = resolveUpstream(env)
  const headers = campaignHeaders({ uid: ctx.uid, accessToken: ctx.accessToken })
  const res = await callUpstream({
    method: 'POST',
    url: `${bases.web}${campaignBase(module)}/tasks/${encodeURIComponent(taskCode)}/claim?${campaignQuery(code)}`,
    headers,
  })
  if (!res.ok) throw toCampaignError(taskCode, res)
}
