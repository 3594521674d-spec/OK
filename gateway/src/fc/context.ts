/**
 * FC 版的 `ExecutionContext` 替代品。
 *
 * Workers 的 `ctx.waitUntil(p)` 是“响应结束后再托住 30 秒”；FC 没有这个
 * 概念，分两类处理（plan §3.3）：
 *
 * - {@link waitUntil}：流结束后的记账（用量、`noteSuccess`、会话绑定等）。
 *   HTTP 入口在响应体写完、关闭连接**之前** `await drain()`，客户端已收到
 *   完整内容与 `[DONE]`，多等几十毫秒无感知；记账失败只记日志，不影响响应。
 * - {@link background}：QQ webhook 的聊天 + 回消息。**FC 上必须等它落定再
 *   回 200**（见方法注释）：响应结束后后台任务跑不完，机器人收不到消息。
 *
 * 业务代码只认这个类型，不认 `ExecutionContext`（全仓库已无该类型引用）。
 */
export class FcContext {
  private pending: Array<Promise<unknown>> = []

  /** 记账类后台任务：调用方在响应关闭前 drain。 */
  waitUntil(promise: Promise<unknown>): void {
    const guarded = promise.catch((error: unknown) => {
      console.error('[fc] waitUntil 任务失败：', error instanceof Error ? error.message : String(error))
    })
    this.pending.push(guarded)
  }

  /**
   * QQ webhook 类后台任务：FC 上不能“回 200 就不管”——实测证明响应结束
   * 后后台任务跑不完（机器人收不到消息也不报错）。所以这里和 waitUntil
   * 一样进 pending，HTTP 入口在响应关闭前 drain，等聊天 + 回消息落定
   * 再回 200。QQ 超时重试会重复投递同一事件，去重在
   * `processQqMessageEvent` 里做（kv 去重行），不会回两遍。
   */
  background(promise: Promise<unknown>): void {
    const guarded = promise.catch((error: unknown) => {
      console.error('[fc] 后台任务失败：', error instanceof Error ? error.message : String(error))
    })
    this.pending.push(guarded)
  }

  /** 等全部 waitUntil 任务落定（失败已在 waitUntil 里记过日志，这里不抛）。 */
  async drain(): Promise<void> {
    const batch = this.pending
    this.pending = []
    await Promise.allSettled(batch)
  }

  /** 尚未落定的 waitUntil 任务数（观测用）。 */
  get pendingCount(): number {
    return this.pending.length
  }
}
