/**
 * TaskRunner：**每账号一个**，把长任务拆成步进的状态机（FC 版）。
 *
 * ## 与 DO 版的区别
 *
 * DO 版靠 `setAlarm` 步进：每次 alarm 只执行一步，存进度，再排下一步。
 * FC 没有 alarm，步进改成 **`runTask` 睡眠循环**（`src/fc/task-runner.ts`）：
 * 一次 FC 调用内 `sleep(delayMs)` 跑完全部步骤，每步落盘；
 * 实例被回收/超时后，定时触发器里的 watch dog 按 `next_step_at` + 租约
 * 把没跑完的行捡起来续跑（plan §4.2）。
 *
 * 本类只管**状态**（start/status/cancel/stepOnce/claim/release），
 * 不管“谁来驱动循环” —— 驱动方是 `src/fc/task-runner.ts` 的 `runTask`。
 *
 * ## 租约（lease）
 *
 * `task_runs` 行上有 `lease_owner` / `lease_until` 两列：
 * 认领时只有“租约过期或无租约”才能认领（条件写），防止定时触发重叠调用时
 * 两个实例同时跑同一账号（DO 上不存在这个问题，FC 上必须显式防）。
 * 每步写回时顺带把租约续到 `now + LEASE_MS`（步间 sleep 最长约 45 秒，
 * 120 秒租约足够覆盖）。
 *
 * ## 10ms CPU 纪律已消失，但“一次只做一步”保留
 *
 * 每一步只做：发一个上游请求 → 解析小 JSON → 写一次状态 → 算下一步时间。
 * 等待时间用 `delayMs` 表达，由驱动方 sleep，不在这里 await（本类不知道
 * 自己身处哪种驱动上下文）。
 */
import type { Env } from '../env.js'
import type { RowStore } from '../fc/store.js'
import { CasConflictError } from '../fc/store.js'
import { listTaskRuns, readTaskRun, writeTaskRun } from '../store/db.js'
import { executeAction, type ActionContext, type ActionResult } from './actions.js'
import { GAP, needsCredentialFetch, effectiveAccessToken, type RunContext, type RunState, type TaskStep } from './steps.js'
import type { AccountPool } from '../pool/account-pool.js'

/** 租约时长：120 秒（步间 sleep 最长约 45 秒 + 上游请求耗时，留足余量）。 */
export const TASK_LEASE_MS = 120_000

/** 单步执行的结果。 */
export interface StepOutcome {
  state: RunState
  /** 下一步的 delayMs；运行结束时为 0。 */
  delayMs: number
}

export class TaskRunner {
  private store: RowStore
  private pool: AccountPool
  private env: Env

  constructor(store: RowStore, pool: AccountPool, env: Env) {
    this.store = store
    this.pool = pool
    this.env = env
  }

  /**
   * 启动（或续跑）一次任务运行。
   *
   * 幂等：若已有未完成的运行，**不覆盖**，直接返回当前状态 ——
   * 避免 Cron 重复触发把队列重置成初始态（Go 侧靠 `q.running` 防重入）。
   *
   * 写行后不立即执行：执行由 watch dog 在 5 分钟内捡起（`next_step_at = now`），
   * 或由同一轮定时触发里的 watch dog 立即接手。
   */
  async start(uid: string, steps: TaskStep[], context: RunContext, now: number): Promise<RunState> {
    const existing = await this.load(uid)
    if (existing !== undefined && !existing.finished && existing.queue.length > 0) {
      return existing
    }

    const state: RunState = {
      uid,
      queue: steps,
      done: [],
      finished: false,
      lastError: '',
      startedAt: now,
      updatedAt: now,
    }
    const current = await readTaskRun(this.store, uid)
    await writeTaskRun(
      this.store,
      uid,
      {
        run: JSON.stringify(state),
        context: JSON.stringify(context),
        nextStepAt: now,
        leaseOwner: '',
        leaseUntil: 0,
      },
      current?.version,
    )
    return state
  }

  /** 查询当前运行状态（供面板轮询）。 */
  async status(uid: string): Promise<RunState | undefined> {
    return await this.load(uid)
  }

  /** 取消当前运行（人工干预）。正在跑的 `runTask` 下一步读到 `finished` 即退出。 */
  async cancel(uid: string): Promise<void> {
    const row = await readTaskRun(this.store, uid)
    if (row === undefined) return
    const state = JSON.parse(row.run) as RunState
    state.queue = []
    state.finished = true
    state.lastError = 'cancelled'
    await writeTaskRun(
      this.store,
      uid,
      {
        run: JSON.stringify(state),
        context: row.context,
        nextStepAt: row.nextStepAt,
        leaseOwner: '',
        leaseUntil: 0,
      },
      row.version,
    )
  }

  /**
   * 执行一步（原 DO 版 `alarm()` 的本体，不含排下一步）。
   *
   * 调用方（`runTask` 循环）负责：认领租约 → `stepOnce` → `sleep(delayMs)` →
   * 下一步；运行结束或 `finished` 时退出循环并释放租约。
   */
  async stepOnce(uid: string, now: number): Promise<StepOutcome | undefined> {
    const row = await readTaskRun(this.store, uid)
    if (row === undefined) return undefined
    const state = JSON.parse(row.run) as RunState
    if (state.finished || state.queue.length === 0) return undefined

    const step = state.queue[0]
    if (step === undefined) return undefined

    const context = row.context === '' ? undefined : (JSON.parse(row.context) as RunContext)
    if (context === undefined) {
      // 上下文缺失是**状态损坏**，不能静默跳过 —— 那会让任务永远卡在队列头部。
      state.finished = true
      state.lastError = '运行上下文缺失（状态损坏）'
      await this.saveRow(uid, state, row, 0, '', 0)
      return { state, delayMs: 0 }
    }

    let result: ActionResult
    try {
      // ⚠️ Cron 扇出时**不读凭据**（`src/index.ts` 的 scheduled() 传
      // `accessToken: ''`），因为扇出只做入队、不执行。
      // 代价是执行时拿到的令牌是空串 —— 而空串会让**所有**上游请求 401。
      //
      // 故在这里惰性补取：只有令牌为空时才问账号池要凭据（只在必要时发生）。
      // FC 上直接调同一进程内的 `pool.getCredential`，不再经 DO RPC。
      let accessToken = effectiveAccessToken(context.accessToken, '')
      if (needsCredentialFetch(context.accessToken)) {
        const credential = (await this.pool.getCredential(context.uid)) as { accessToken?: unknown } | undefined
        accessToken = effectiveAccessToken(
          context.accessToken,
          typeof credential?.accessToken === 'string' ? credential.accessToken : '',
        )
      }

      const actionContext: ActionContext = {
        uid: context.uid,
        nickname: context.nickname,
        realm: context.realm,
        accessToken,
        now,
      }
      result = await executeAction(step, actionContext, this.env)
    } catch (error) {
      // ⚠️ 不吞异常：把原文写进 lastError，便于面板看到真实原因（AGENTS.md §7.2）。
      result = { ok: false, detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }
    }

    // 该步完成：出队并记录
    state.queue.shift()
    state.done.push({ code: step.code, action: step.action, ok: result.ok, detail: result.detail })
    state.updatedAt = now
    if (!result.ok) state.lastError = result.detail
    if (state.queue.length === 0) state.finished = true

    // 下一步时刻 + 顺带续租约（步间 sleep 最长约 45 秒，120 秒租约足够覆盖）。
    const delayMs = state.finished ? 0 : Math.max(0, step.delayMs)
    await this.saveRow(
      uid,
      state,
      row,
      state.finished ? 0 : now + delayMs,
      row.leaseOwner,
      state.finished ? 0 : now + TASK_LEASE_MS,
    )
    return { state, delayMs }
  }

  /**
   * 认领一个运行（watch dog 用）。
   *
   * 只有“租约过期或无租约”才能认领；认领失败（别人正在跑）返回 false。
   * 已完成/空队列的行不认领。
   */
  async claim(uid: string, ownerId: string, now: number): Promise<boolean> {
    const row = await readTaskRun(this.store, uid)
    if (row === undefined) return false
    const state = JSON.parse(row.run) as RunState
    if (state.finished || state.queue.length === 0) return false
    if (row.leaseUntil > now && row.leaseOwner !== '' && row.leaseOwner !== ownerId) return false
    try {
      await writeTaskRun(
        this.store,
        uid,
        {
          run: row.run,
          context: row.context,
          nextStepAt: row.nextStepAt,
          leaseOwner: ownerId,
          leaseUntil: now + TASK_LEASE_MS,
        },
        row.version,
      )
      return true
    } catch (error) {
      if (error instanceof CasConflictError) return false
      throw error
    }
  }

  /** 释放租约（只释放自己的；别人的不动）。 */
  async release(uid: string, ownerId: string): Promise<void> {
    const row = await readTaskRun(this.store, uid)
    if (row === undefined) return
    if (row.leaseOwner !== ownerId) return
    try {
      await writeTaskRun(
        this.store,
        uid,
        {
          run: row.run,
          context: row.context,
          nextStepAt: row.nextStepAt,
          leaseOwner: '',
          leaseUntil: 0,
        },
        row.version,
      )
    } catch (error) {
      // 释放失败不致命：租约 120 秒后自然过期，watch dog 会接手。
      if (error instanceof CasConflictError) return
      throw error
    }
  }

  /**
   * 列出“到时间且无人认领”的运行（watch dog 扫表用）。
   *
   * 账号数是个位数，扫全表就是几行，不需要二级索引（plan §4.2）。
   */
  async listDue(now: number): Promise<string[]> {
    const rows = await listTaskRuns(this.store)
    const out: string[] = []
    for (const { uid, row } of rows) {
      if (row.leaseUntil > now) continue
      if (row.nextStepAt > now) continue
      let state: RunState
      try {
        state = JSON.parse(row.run) as RunState
      } catch {
        continue
      }
      if (state.finished || state.queue.length === 0) continue
      out.push(uid)
    }
    return out
  }

  /** 读当前运行状态（从存储，权威）。 */
  private async load(uid: string): Promise<RunState | undefined> {
    const row = await readTaskRun(this.store, uid)
    if (row === undefined) return undefined
    return JSON.parse(row.run) as RunState
  }

  /** 写回一行（CAS：冲突时抛，由调用方决定重试或放弃）。 */
  private async saveRow(
    uid: string,
    state: RunState,
    row: { context: string; version: number },
    nextStepAt: number,
    leaseOwner: string,
    leaseUntil: number,
  ): Promise<void> {
    await writeTaskRun(
      this.store,
      uid,
      {
        run: JSON.stringify(state),
        context: row.context,
        nextStepAt,
        leaseOwner,
        leaseUntil,
      },
      row.version,
    )
  }
}

// 保持既有 import 路径可用（类型定义已移到 steps.ts，见那里的说明）。
export { GAP } from './steps.js'
export type { RunContext, RunState, TaskStep } from './steps.js'
