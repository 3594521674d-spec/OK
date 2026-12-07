/**
 * 定时函数入口（FC 内置 nodejs20 事件函数）：
 * handler 名 `timer.handler` —— 文件 `dist/timer.js`（CJS bundle，
 * 见 `scripts/build.sh`），导出 `handler(event, context)`。
 *
 * 定时触发器每 5 分钟调一次；`timerHandler` 先跑 `runScheduledJobs`
 * （续期 + QQ 主动说话 + 任务扇出），再跑 watch dog（到期的任务运行
 * 在本次调用内 sleep 循环跑完）。
 */
import { timerHandler } from './handler.js'

export async function handler(event: unknown, _context: unknown): Promise<{ statusCode: number; body: string }> {
  return await timerHandler(event)
}
