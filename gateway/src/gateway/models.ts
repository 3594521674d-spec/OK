/**
 * 模型目录：从上游 `/v3/config` 拉取并转成 OpenAI 兼容形状。
 *
 * ⚠️ 上游**没有** OpenAI 式的 `/v1/models`；目录在 `/v3/config`。
 */

import { resolveUpstream, type Env } from '../env.js'
import { DEFAULT_PROVIDER } from '../providers/index.js'
import { cliChatHeaders, deriveDeviceId } from '../upstream/headers.js'
import { resolveModelAliasWith } from './retry-protocol.js'

/** 模型目录单条（OpenAI 兼容形状）。 */
export interface OpenAiModel {
  id: string
  object: 'model'
  created: number
  owned_by: string
  name?: string
  /**
   * 上下文窗口（上游 `maxInputTokens`）。
   *
   * ⚠️ 之前这里**丢掉了**这个字段（只留 id/name），导致面板显示「—」、
   * 客户端也拿不到真实的上下文预算。上游 `/v3/config` 本来就下发它，
   * 白丢是自己的问题。
   */
  contextWindow?: number
  /** 单次输出上限（上游 `maxOutputTokens`）。 */
  maxOutput?: number
  /** 是否接受图片输入（上游 `supportsImages`）。 */
  supportsImage?: boolean
  /** 是否支持工具调用（上游 `supportsToolCall`）。 */
  supportsToolCall?: boolean
  /** 是否支持推理（上游 `supportsReasoning`）。 */
  supportsReasoning?: boolean
  /** 是否默认模型（上游 `isDefault`）。 */
  isDefault?: boolean
  /** 厂商（上游 `vendor`）。 */
  vendor?: string
  /**
   * **计费倍率**（上游 `credits`，如 `"x0.21"`）。
   *
   * ⚠️⚠️ 这是**上游真实下发**的字段 —— 我一开始不知道它存在，
   * 于是从**模型名**里正则抠 `· x0.05` 这种后缀，结果 46 个模型里
   * **39 个抠不到**（名字里根本没写），面板显示成一片「未标注」。
   * 数据一直都在，只是没人读它。
   */
  credits?: string
}

/**
 * 模型列表白名单：`/v1/models` 只暴露这些模型。
 *
 * 用户要求（2026-11-13）：他把网关子密钥填进别的软件（猪咪）后，
 * 模型列表里跳出全部 60 多个模型；他只想要基准测试挑好的前 10 名，
 * 剩下的不要出现在列表里。
 *
 * 用户又要求（2026-11-14）：Today 留用的 3 个模型也放进列表里，
 * 别的软件一拉就能看见。
 *
 * ⚠️ **只过滤目录**：直接调白名单外模型的聊天请求**不拦、不报错**
 * （用户明确要求），它们仍能调通。白名单绝不能出现在聊天路由里。
 *
 * 组成（13 条）：
 * - buddy 前 10 名（基准测试，见 `~/workspace/fc-model-benchmark.md`）；
 * - today 留用 3 个（`deepseek-v4.1-flash` / `glm-5.3` / `glm-5.3-flash`）。
 * aggregate：`aggregate/auto` + 9 个虚拟模型**不进目录**。
 *   `buddy/fast-model`（第 4 名）是通用别名，无法参与聚合，故虚拟模型只有 9 个，
 *   但它本身仍在 buddy 白名单里、可直接调用。
 *
 * ⚠️ **破甲看 buddy 前 10 名 + 讯飞 loomy 3 名 + Today 留用模型**（见 `isPojiaModelId`）：
 * 目录白名单是 13 个，破甲范围与之相同（用户 2026-11-14 决定破甲也对
 * 3 个 Today 模型生效；用户 2026-11-24 决定破甲也对 3 个讯飞 loomy 模型生效；
 * Today 部分直接读 `TODAY_MODEL_OPTIONS`，loomy 部分直接读 `LOOMY_TOP3_MODELS`）。
 */
/** buddy 前 10 名（基准测试挑好的；也是破甲预设的注入范围）。 */
export const BUDDY_TOP10_MODELS: ReadonlySet<string> = new Set([
  'buddy/deepseek-v4.1-flash',
  'buddy/deepseek-v4-flash',
  'buddy/mimo-v2.6-pro',
  'buddy/fast-model',
  'buddy/space-bunny',
  'buddy/glm-5.3',
  'buddy/deepseek-v4-pro',
  'buddy/kimi-k2.5',
  'buddy/deepseek-v3-2-volc',
  'buddy/step-5-preview',
])

/**
 * 讯飞 loomy 留用的 3 名（用户 2026-11-24 实测排名后定：第 1 DeepSeek-V4.1-Flash、
 * 第 2 GLM-5.3-Flash 不动，第 3 用户指定 deepseek-v4-flash-1017；
 * spark-x2.6、qwen3.8-flash、auto 不进目录，但直接调仍能通——
 * 白名单只过滤目录，不拦聊天）。
 * 也是破甲预设的注入范围（见 `isPojiaModelId`），与 buddy 前 10 名合起来是 13 个。
 * today 的 3 个已删：today 账号 2026-11-23 已删，留着是死条目。
 */
export const LOOMY_TOP3_MODELS: ReadonlySet<string> = new Set([
  'loomy/DeepSeek-V4.1-Flash',
  'loomy/GLM-5.3-Flash',
  'loomy/deepseek-v4-flash-1017',
])

export const MODEL_LIST_ALLOWLIST: ReadonlySet<string> = new Set([
  // buddy 前 10 名——目录里只留这 10 个（用户 2026-11-13 明确要求：
  // 别的软件拉列表时只能看到这 10 个，aggregate 不进目录）。
  // ⚠️ 只过滤**目录**：aggregate/auto 等内部路由照常可调（QQ 回退、
  // 聚合互换走内部 chat，不走 /v1/models），直接调白名单外模型的
  // 聊天请求也不拦。
  ...BUDDY_TOP10_MODELS,
  // 讯飞 loomy 只留 3 名（见 LOOMY_TOP3_MODELS）。
  ...LOOMY_TOP3_MODELS,
  // DeepSeek 官方直连 2 名（用户 2026-11-27 导入 DeepSeek 官方 KEY 后加：
  // 只进目录，不进破甲范围——破甲只读 BUDDY_TOP10 / LOOMY_TOP3）。
  'deepseek/deepseek-chat',
  'deepseek/deepseek-reasoner',
])

/**
 * 模型别名映射（rp.92，2026-11-24 网关全面升级）。
 *
 * 目录模型名 → 上游自己的名字：只改**出站**模型名，路由、计费与分析
 * 仍用目录 ID（`gateway/server.ts` 在构造上游请求体时查这张表，
 * `pick()` / 冷却 / 用量一律用改之前的目录 ID）。
 *
 * ⚠️ 与 `MODEL_LIST_ALLOWLIST` 是两回事：这张表**不**决定 `/v1/models`
 * 列出什么（白名单一个字没动），只决定发给上游时叫什么名字。
 *
 * ⚠️ 表目前是空的 —— 不是漏填：现有 13 个目录模型的上游名与目录裸名
 * 在去前缀后完全一致（buddy 与 loomy 都是直传裸名），没有任何一个需要
 * 改名；填一条不存在的映射才是 bug。以后上游改名时只加一行，不用重填凭据。
 */
export const MODEL_ALIASES: Readonly<Record<string, string>> = {}

/**
 * 查别名（先查完整目录 id，再查裸模型名；没配返回 `undefined` = 原样出站）。
 *
 * 具体逻辑在 `gateway/retry-protocol.ts` 的 `resolveModelAliasWith`，
 * 这里是它以 `MODEL_ALIASES` 为表的特化。
 */
export function resolveModelAlias(catalogId: string): string | undefined {
  return resolveModelAliasWith(MODEL_ALIASES, catalogId)
}

/** 从账号池取第一个可用账号（1–3 账号场景下够用）。 */
export async function pickCredential(
  env: Env,
  realm: string,
  /**
   * 只要该供应商的账号。
   *
   * ⚠️ 这个过滤是**必须**的（实测踩到）：不带它时，一个「有其它家账号、
   * 没有 workbuddy 账号」的部署会把别家的凭据拿去打 WorkBuddy 的端点，
   * 报的是上游 401 —— 看起来像「凭据坏了」，实际是选错了账号。
   */
  providerId = DEFAULT_PROVIDER,
): Promise<{ uid: string; credential: { accessToken: string } } | undefined> {
  const pool = env.pool
  const accounts = await pool.listAccounts(realm, Date.now())
  for (const account of accounts) {
    if (account.disabled) continue
    if ((account.provider ?? DEFAULT_PROVIDER) !== providerId) continue
    const credential = (await pool.getCredential(account.uid)) as { accessToken?: string } | undefined
    if (credential !== undefined && typeof credential.accessToken === 'string' && credential.accessToken !== '') {
      return { uid: account.uid, credential: { accessToken: credential.accessToken } }
    }
  }
  return undefined
}

/**
 * 拉取模型目录。
 *
 * 目录响应几十 KB，这里允许整体解析 —— 它是**一次性**调用，
 * 不在流式回答的热路径上（那条路径绝不能缓冲）。
 */
export async function listModels(
  ctx: { uid: string; accessToken: string },
  env: Env,
): Promise<OpenAiModel[]> {
  const bases = resolveUpstream(env)
  const machineId = await deriveDeviceId(ctx.uid, 'machine')
  const sessionId = await deriveDeviceId(ctx.uid, 'session')

  const res = await fetch(`${bases.chat}/v3/config`, {
    method: 'GET',
    headers: cliChatHeaders({
      uid: ctx.uid,
      machineId,
      sessionId,
      accessToken: ctx.accessToken,
      conversationRequestId: crypto.randomUUID().replaceAll('-', ''),
    }),
    signal: AbortSignal.timeout(20_000),
  })

  if (!res.ok) throw new Error(`模型目录拉取失败：http=${res.status}`)
  const payload = (await res.json()) as unknown
  return extractModels(payload)
}

/**
 * 从 `/v3/config` 响应里提取模型（**纯函数**，便于单测）。
 *
 * ## ⚠️ 路径是本文件最容易搞错的地方（已实测踩过一次）
 *
 * CN 域 `/v3/config` 的真实形状是 **`data.models[]`**（单层），
 * 实测返回 **54 个模型**。最初按 `data.data.models`（双层）去取，
 * 线上表现为 `GET /v1/models` **HTTP 200 但 models 为空数组** ——
 * 没有报错、没有提示，只是「看起来这个账号没有模型」，极难排查。
 *
 * 双层形态确实存在于**另一**端点家族（global 域企业端点），
 * 故这里同时兼容两种：先试 `data.models`，没有再看 `data.data.models`。
 */
export function extractModels(payload: unknown): OpenAiModel[] {
  if (payload === null || typeof payload !== 'object') return []
  const root = payload as Record<string, unknown>
  const data = root.data
  if (data === null || typeof data !== 'object') return []
  const outer = data as Record<string, unknown>

  // ① CN 域当前形态：data.models[]（已实测）
  const direct = outer.models
  if (Array.isArray(direct)) return mapModels(direct)

  // ② 兼容双层形态：data.data.models[]
  const inner = outer.data
  if (inner !== null && typeof inner === 'object') {
    const nested = (inner as Record<string, unknown>).models
    if (Array.isArray(nested)) return mapModels(nested)
  }

  return []
}

/** 把上游模型条目映射成 OpenAI 形状（跳过无 id 的脏数据）。 */
function mapModels(models: unknown[]): OpenAiModel[] {
  const out: OpenAiModel[] = []
  for (const raw of models) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const m = raw as Record<string, unknown>
    const id = typeof m.id === 'string' ? m.id : ''
    if (id === '') continue

    const str = (k: string): string | undefined => {
      const v = m[k]
      return typeof v === 'string' && v !== '' ? v : undefined
    }
    const num = (k: string): number | undefined => {
      const v = m[k]
      return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined
    }
    const bool = (k: string): boolean | undefined => (typeof m[k] === 'boolean' ? (m[k] as boolean) : undefined)

    out.push({
      id,
      object: 'model',
      created: 0,
      owned_by: DEFAULT_PROVIDER,
      ...(str('name') === undefined ? {} : { name: str('name') as string }),
      // ⚠️ 这些字段上游**本来就下发**（实测 `/v3/config` 的 data.models[]），
      // 之前只取 id/name 是白丢信息 —— 面板因此显示不出上下文与图片能力。
      ...(num('maxInputTokens') === undefined ? {} : { contextWindow: num('maxInputTokens') as number }),
      ...(num('maxOutputTokens') === undefined ? {} : { maxOutput: num('maxOutputTokens') as number }),
      ...(bool('supportsImages') === undefined ? {} : { supportsImage: bool('supportsImages') as boolean }),
      ...(bool('supportsToolCall') === undefined ? {} : { supportsToolCall: bool('supportsToolCall') as boolean }),
      ...(bool('supportsReasoning') === undefined ? {} : { supportsReasoning: bool('supportsReasoning') as boolean }),
      ...(bool('isDefault') === undefined ? {} : { isDefault: bool('isDefault') as boolean }),
      ...(str('vendor') === undefined ? {} : { vendor: str('vendor') as string }),
      // ⚠️ 上游把它叫 `credits`，值是 `"x0.21"` 这种**带 x 的字符串**
      //（不是数字）—— 故这里保持字符串，由解析函数统一处理。
      ...(str('credits') === undefined ? {} : { credits: str('credits') as string }),
    })
  }
  return out
}
