/**
 * Bindings、环境解析与「不写 `parseInt(x) || 默认值`」的硬纪律。
 *
 * ## 为什么这个文件单独存在
 *
 * AGENTS.md §6.8 记录了本项目最贵的同型缺陷：`parseInt(x) || 默认值`。
 * `0` 是**合法**配置值却是 falsy，用 `||` 会被静默换成默认值 —— 开关「关不掉」。
 * `deepseek-harness-codearts` 里至少三处记录过它（`openai-gateway/config.ts:12-14`、
 * `auto-checkin.ts:188-190`、`buddy-balance-rank.ts:87-89`）。
 *
 * 故本文件是**唯一的**环境读取入口，所有解析都走下面这几个函数，
 * 不允许在业务代码里直接读 `env`。
 */

import type { AccountPool } from './pool/account-pool.js'
import type { TaskRunner } from './taskrunner/task-runner.js'
import type { ChallengeSessionStore } from './upstream/challenge-session.js'

/**
 * FC 版的 bindings 与 vars。
 *
 * DO 版是 `ACCOUNT_POOL: DurableObjectNamespace` / `TASK_RUNNER: DurableObjectNamespace`；
 * FC 版是同一进程内的两个实例（`pool` / `tasks`），由 `src/fc/handler.ts` 的
 * `createEnv` 在冷启动时构造（先建 Table Store 客户端，再建池与执行器）。
 * `realm` 不再是“取哪个 DO 分片”，而是各方法的一个普通入参（行键里的列）。
 */
export interface Env {
  /** 账号池（唯一实例；realm 是方法入参）。 */
  pool: AccountPool
  /** 任务执行器（唯一实例；uid 是方法入参）。 */
  tasks: TaskRunner
  /** 挑战会话存储（进程内存；pj.43 会话复用，见 `upstream/challenge-session.ts`）。 */
  challengeSessions: ChallengeSessionStore

  /** 上游代理列表（pj.18、pj.19：逗号分隔的代理 URL，如 `http://127.0.0.1:8080,http://user:pass@host:3128`）。未设置/空串 = 不启用代理轮换，行为与现在一模一样。 */
  UPSTREAM_PROXIES?: string

  /** 管理 API 与 OpenAI 兼容端口的共享密钥（FC 环境变量里配）。 */
  API_KEY?: string
  /** 凭据加密密钥（32 字节 base64url）。**不设置则拒绝存凭据**，不静默明文落盘。 */
  CREDENTIAL_KEY?: string

  /** 上游域名（见 AGENTS.md §6.2，三个 base 不可混用）。 */
  UPSTREAM_CHAT_BASE?: string
  UPSTREAM_BILLING_BASE?: string
  UPSTREAM_WEB_BASE?: string

  /**
   * 全局破甲预设开关（`pojia.ts`）。
   *
   * 未设置 / 空串 → 默认开；`0` / `false` / `off` / `no` → 关。
   * kv 运行时覆盖（`/admin/pojia` 写）优先于它。
   */
  POJIA_ENABLED?: string

  /**
   * 百炼语音转文字 key（`POST /v1/stt`，见 `src/gateway/stt.ts`）。
   * 未设置 → 端点回 503「语音服务还没配好」；只从环境变量读，不读文件、不硬编码。
   */
  DASHSCOPE_API_KEY?: string
  /**
   * 百炼 chat completions 完整地址（覆盖 `stt.ts` 的默认地址）。
   * 未设置 / 空串 → `https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions`。
   * 官方建议迁移到业务空间专属域名 `{WorkspaceId}.cn-beijing.maas.aliyuncs.com`，
   * 需要时把完整地址配到这里。
   */
  DASHSCOPE_BASE_URL?: string

  /**
   * YouTube Innertube player key（`POST /v1/extract` 解析 YouTube 链接用，
   * 见 `src/gateway/extract.ts`）。只从环境变量读，不读文件、不硬编码。
   * 未设置 → YouTube 解析回 503「还没配 KEY」，其余平台不受影响。
   * 注意：这是 YouTube 内嵌播放器用的公开 client key，不是 OAuth 凭据；
   * 仍按密钥对待——不要写进代码、不要提交到仓库。
   */
  YOUTUBE_API_KEY?: string

  /**
   * 精确匹配缓存总开关（gw.59/gw.62，见 `gateway/exact-cache.ts`）。
   * 未设置 → 默认关（行为与现在一模一样）；`1`/`true`/`on`/`yes` → 开。
   */
  EXACT_CACHE_ENABLED?: string
  /** 精确匹配缓存 TTL（毫秒，默认 5 分钟；非法回落默认）。 */
  EXACT_CACHE_TTL_MS?: string
  /** 精确匹配缓存最多条数（默认 200；非法回落默认）。 */
  EXACT_CACHE_MAX_ENTRIES?: string

  /**
   * 主动探活总开关（gw.33，见 `gateway/probe.ts`）。
   * 未设置 → 默认关；`1`/`true`/`on`/`yes` → 开（定时器每轮跑一轮探活）。
   */
  PROBE_ENABLED?: string
}

/** CN 域默认上游（与 Go 侧 `internal/upstream/client.go:693-695` 一致）。 */
export const DEFAULT_UPSTREAM = {
  chat: 'https://copilot.tencent.com',
  billing: 'https://www.codebuddy.cn',
  web: 'https://www.workbuddy.cn',
} as const

/**
 * 显式假值集合。
 *
 * ⚠️ 判据是「**归一化后的字符串是否在集合里**」，而不是 `!value` / `Number(x) || d`。
 * 这样 `'0'`、`'false'`、`'off'`、`'no'` 都能真正关掉开关，且未设置时取默认。
 */
const FALSY = new Set(['0', 'false', 'off', 'no'])

/**
 * 解析一个「默认开」的开关。
 * 未设置 / 空串 → `fallback`；显式假值 → `false`；其余 → `true`。
 */
export function parseEnabled(raw: string | undefined, fallback = true): boolean {
  if (raw === undefined) return fallback
  const normalized = raw.trim().toLowerCase()
  if (normalized === '') return fallback
  return !FALSY.has(normalized)
}

/**
 * 解析整数。
 *
 * ⚠️ 刻意**不接受** `parseInt` 的宽松语义（`'12abc'` → 12）。要求整个字符串
 * 就是整数，否则视为非法并返回 `undefined` —— 让调用方显式决定回退策略，
 * 而不是吞掉配置错误。
 */
export function parseInteger(raw: string | undefined, min: number, max: number): number | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  // 手写整数校验：拒绝 '12abc'、'1.5'、'0x10'、' 12 '（已 trim 故后者可行）
  if (!/^[+-]?\d+$/.test(trimmed)) return undefined
  const value = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(value)) return undefined
  if (value < min || value > max) return undefined
  return value
}

/** 读取非空字符串；空串视为未设置。 */
export function parseString(raw: string | undefined, fallback: string): string {
  if (raw === undefined) return fallback
  const trimmed = raw.trim()
  return trimmed === '' ? fallback : trimmed
}

/** 上游域名集合。 */
export interface UpstreamBases {
  chat: string
  billing: string
  web: string
}

export function resolveUpstream(env: Env): UpstreamBases {
  return {
    chat: parseString(env.UPSTREAM_CHAT_BASE, DEFAULT_UPSTREAM.chat),
    billing: parseString(env.UPSTREAM_BILLING_BASE, DEFAULT_UPSTREAM.billing),
    web: parseString(env.UPSTREAM_WEB_BASE, DEFAULT_UPSTREAM.web),
  }
}
