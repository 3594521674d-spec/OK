/**
 * 任务执行器（FC 版，plan §4.2）：一次调用内 sleep 循环跑完 + watch dog 兜底。
 *
 * ## 形态
 *
 * - `runTask(uid)`：认领租约 → 循环 `stepOnce` → `sleep(delayMs)` → 下一步；
 *   运行结束、租约被别人抢走（CAS 冲突）、或剩余时间不够时退出并释放租约。
 * - `runDueTasks(env, now)`：watch dog，扫 `task_runs` 里“到时间且无人认领”
 *   的行，并发跑完。由定时触发器每 5 分钟调一次（`src/fc/handler.ts` 的
 *   `timerHandler` 里，`runScheduledJobs` 之后）。
 *
 * ## 时间预算
 *
 * 定时函数超时 900 秒；`runDueTasks` 给全部运行留 60 秒余量
 * （`deadlineMs = now + 840_000`）。中途退出时租约已释放、
 * `next_step_at` 已是未来时刻，下一轮 watch dog 到点再接手 ——
 * 可恢复性与原来 alarm 相当（原来是 alarm 唤起，这里是 watch dog 唤起）。
 *
 * ## 为什么不用纯轮询（1 分钟一格）
 *
 * `delayMs` 1050ms 会被放大到 0–60 秒，23 步 growth 会从约 8 分钟拉长到
 * 最坏 23 分钟。sleep 循环保留了延迟精度；watch dog 本身就是纯轮询的
 * 降级形态（若 sleep 循环出问题，watch dog 仍能独立跑完，只是慢）。
 */
import { CasConflictError } from './store.js'
import { TASK_LEASE_MS } from '../taskrunner/task-runner.js'
import type { Env } from '../env.js'

/** 每个 FC 实例的唯一 id（租约的 owner）。 */
const INSTANCE_ID = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 在一次调用内把一个运行跑完（或跑到时间预算用完）。 */
export async function runTask(env: Env, uid: string, deadlineMs: number): Promise<void> {
  const tasks = env.tasks
  const claimed = await tasks.claim(uid, INSTANCE_ID, Date.now())
  if (!claimed) return // 别人正在跑，直接返回（不抢、不报错）
  try {
    for (;;) {
      if (Date.now() > deadlineMs) return
      let outcome
      try {
        outcome = await tasks.stepOnce(uid, Date.now())
      } catch (error) {
        // CAS 冲突 = 租约被别人抢走了（实例重叠触发），退出让对方跑。
        if (error instanceof CasConflictError) return
        throw error
      }
      if (outcome === undefined || outcome.state.finished) return
      const delayMs = outcome.delayMs
      if (delayMs <= 0) continue
      // 睡眠时留出“下一步执行 + 写回”的时间；不够就提前退出，
      // 下一轮 watch dog 到点接手（next_step_at 已写好，不会丢步）。
      if (Date.now() + delayMs > deadlineMs) return
      await sleep(delayMs)
    }
  } finally {
    await tasks.release(uid, INSTANCE_ID)
  }
}

/** watch dog：扫到期的运行，并发跑完（每个 runTask 自己认领租约）。 */
export async function runDueTasks(env: Env, now: number): Promise<void> {
  const due = await env.tasks.listDue(now)
  if (due.length === 0) return
  console.log(`[watchdog] 到期任务 ${due.length} 个：${due.join(', ')}`)
  // 定时函数超时 900 秒，留 60 秒余量（TASK_LEASE_MS=120 秒，租约续期在步内做）。
  const deadlineMs = now + 840_000
  await Promise.allSettled(due.map((uid) => runTask(env, uid, deadlineMs)))
}

export { TASK_LEASE_MS }
