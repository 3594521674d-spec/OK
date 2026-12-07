/**
 * FC 的两个入口（同一份代码，两个 handler，plan §3.2）：
 *
 * - **Web 函数 `gateway`**（HTTP 触发器）：`startHttpServer()` 起 Node 服务器，
 *   请求经 `src/fc/http-server.ts` 桥接后调 `handle()`。
 * - **定时函数 `scheduler`**（定时触发器，每 5 分钟）：`timerHandler(event)`，
 *   先跑 `runScheduledJobs`（续期 + QQ 主动说话 + 任务扇出），
 *   再跑 watch dog（`runDueTasks`：把到期的任务运行在本次调用内 sleep 循环跑完）。
 *
 * `getEnv()` 是进程级单例：冷启动时建一次 Table Store 客户端 + 建表（幂等），
 * 同一实例的后续调用复用（不要每次调用都建表、都新建客户端）。
 */
import { migrate } from '../store/db.js'
import { AccountPool } from '../pool/account-pool.js'
import { TaskRunner } from '../taskrunner/task-runner.js'
import { createTableStoreFromEnv } from './tablestore.js'
import { FileRowStore } from './file-store.js'
import { InMemoryRowStore, type RowStore } from './store.js'
import { ChallengeSessionStore } from '../upstream/challenge-session.js'
import { installProxyRotation, parseProxyList } from '../upstream/proxy.js'
import { runScheduledJobs } from '../index.js'
import type { Env } from '../env.js'
import { FcContext } from './context.js'
import { createHttpServer } from './http-server.js'
import { runDueTasks } from './task-runner.js'

/** 从一个 RowStore 构造 Env（pool → tasks 的构造顺序不能反）。 */
export function createEnv(store: RowStore): Env {
  const pool = new AccountPool(store, process.env['CREDENTIAL_KEY'])
  // ⚠️ 两步构造：TaskRunner 要拿 env（executeAction 用），而 env 又要含 tasks。
  // 先放一个占位，再回填 —— TaskRunner 在构造时不读 env.tasks，故安全。
  const env: Env = {
    pool,
    tasks: undefined as unknown as TaskRunner,
    challengeSessions: new ChallengeSessionStore(),
    API_KEY: process.env['API_KEY'],
    CREDENTIAL_KEY: process.env['CREDENTIAL_KEY'],
    UPSTREAM_CHAT_BASE: process.env['UPSTREAM_CHAT_BASE'],
    UPSTREAM_BILLING_BASE: process.env['UPSTREAM_BILLING_BASE'],
    UPSTREAM_WEB_BASE: process.env['UPSTREAM_WEB_BASE'],
    UPSTREAM_PROXIES: process.env['UPSTREAM_PROXIES'],
    DASHSCOPE_API_KEY: process.env['DASHSCOPE_API_KEY'],
    DASHSCOPE_BASE_URL: process.env['DASHSCOPE_BASE_URL'],
    YOUTUBE_API_KEY: process.env['YOUTUBE_API_KEY'],
    EXACT_CACHE_ENABLED: process.env['EXACT_CACHE_ENABLED'],
    EXACT_CACHE_TTL_MS: process.env['EXACT_CACHE_TTL_MS'],
    EXACT_CACHE_MAX_ENTRIES: process.env['EXACT_CACHE_MAX_ENTRIES'],
    PROBE_ENABLED: process.env['PROBE_ENABLED'],
  }
  env.tasks = new TaskRunner(store, pool, env)
  // 上游代理轮换（pj.18、pj.19）：配了 `UPSTREAM_PROXIES` 才装，
  // 没配 = 默认关闭，`globalThis.fetch` 原样不动、行为与现在一模一样。
  // ⚠️ 只在冷启动调一次（`createEnv` 是进程级单例构造点，见 `getEnv`）；
  // `createMemoryEnv`（单测/本地冒烟）同样经过这里，没配变量时是 no-op。
  const proxies = parseProxyList(process.env['UPSTREAM_PROXIES'])
  if (proxies.length > 0) {
    const installed = installProxyRotation(proxies)
    if (installed.installed) {
      console.log(`[proxy] 上游代理轮换已启用：${installed.count} 个出口（${installed.hosts.join(', ')}）`)
    } else {
      console.error(
        `[proxy] 上游代理轮换启用失败：${installed.error ?? '未知原因'}，继续直连`,
      )
    }
  }
  return env
}

let cachedEnv: Env | undefined
let cachedEnvPromise: Promise<Env> | undefined

/** 进程级单例 Env（冷启动建表一次，之后复用）。 */
export function getEnv(): Promise<Env> {
  if (cachedEnv !== undefined) return Promise.resolve(cachedEnv)
  if (cachedEnvPromise === undefined) {
    cachedEnvPromise = (async (): Promise<Env> => {
      const store = createTableStoreFromEnv(process.env)
      await migrate(store)
      cachedEnv = createEnv(store)
      return cachedEnv
    })().catch((error: unknown) => {
      cachedEnvPromise = undefined
      throw error
    })
  }
  return cachedEnvPromise
}

/** 仅本地冒烟 / 单测用：内存存储的 Env（不连 Table Store）。 */
export function createMemoryEnv(): Env {
  return createEnv(new InMemoryRowStore())
}

/** 启动 Web 函数的 HTTP 服务器（自定义运行时入口，见 `src/fc/server-entry.ts`）。
 *
 * `FC_STORE=memory`：本地冒烟 / 开发用内存存储（不连 Table Store，
 * 也不需要 TABLESTORE_* 环境变量）。部署时绝不设这个变量。
 * `FC_STORE=file`：文件存储（GitHub Actions 用，不连阿里云），数据在
 * `FC_STORE_FILE` 指的 JSON 文件里（默认 `./data/store.json`），
 * 密文原样存放、跑起来时网关自己用 `CREDENTIAL_KEY` 解。 */
export async function startHttpServer(): Promise<void> {
  const storeKind = process.env['FC_STORE'] ?? ''
  let env: Env
  if (storeKind === 'memory') {
    env = createMemoryEnv()
  } else if (storeKind === 'file') {
    const file = process.env['FC_STORE_FILE'] ?? './data/store.json'
    const store = new FileRowStore(file)
    await migrate(store)
    env = createEnv(store)
  } else {
    env = await getEnv()
  }
  const port = Number.parseInt(process.env['PORT'] ?? '9000', 10)
  const server = createHttpServer(env)
  await new Promise<void>((resolve) => {
    server.listen(port, '0.0.0.0', () => {
      console.log(`[fc] gateway listening on 0.0.0.0:${port}`)
      resolve()
    })
  })
}

/** 定时触发器入口（FC nodejs20 事件函数，见 `src/fc/timer-entry.ts`）。 */
export async function timerHandler(event: unknown): Promise<{ statusCode: number; body: string }> {
  const env = await getEnv()
  const ctx = new FcContext()
  const now = Date.now()
  const parsed = typeof event === 'string' ? (JSON.parse(event) as Record<string, unknown>) : (event as Record<string, unknown> | null)
  const triggerName = typeof parsed?.['triggerName'] === 'string' ? parsed['triggerName'] : 'timer'
  const label = `timer/${triggerName}`
  try {
    await runScheduledJobs(env, now, label, ctx)
  } catch (error) {
    console.error('[cron] runScheduledJobs 失败：', error instanceof Error ? error.message : String(error))
  }
  try {
    await runDueTasks(env, now)
  } catch (error) {
    console.error('[watchdog] runDueTasks 失败：', error instanceof Error ? error.message : String(error))
  }
  await ctx.drain()
  return { statusCode: 200, body: JSON.stringify({ ok: true, at: now }) }
}
