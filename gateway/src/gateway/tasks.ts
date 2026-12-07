/**
 * MJ 生图 / Suno 音乐 / 生视频任务的任务网关：**选号 → 提交/轮询 → 记账**。
 *
 * ## 端点
 *
 * - `POST /v1/images/tasks`（提交 MJ 生图任务）；
 * - `GET /v1/images/tasks/{id}`（轮询 MJ 任务）；
 * - `POST /v1/audio/music`（提交 Suno 音乐任务）；
 * - `GET /v1/audio/music/{id}`（轮询 Suno 任务）；
 * - `POST /v1/videos`（提交生视频任务，`model` 前缀是五家生视频供应商之一时
 *   走这里；豆包仍走 `gateway/media.ts` 的老路）；
 * - `GET /v1/videos/{id}`（轮询生视频任务，五家与豆包按任务 id 前缀分流）；
 * - `GET /v1/videos/{id}/content`（取片：有直链的 302 跳转，Sora 代理上游字节）。
 *
 * ## 与豆包视频任务的关系
 *
 * 同款形态（见 `gateway/media.ts`）：任务记录存在账号池的单 key 映射里
 *（`mj:tasks` / `suno:tasks`，24 小时 + 最多 100 条，见
 * `pool/account-pool.ts` 的 `putMjTask` / `putSunoTask`），
 * 一次调用 = 一步（只做一次上游提交/轮询，不在网关里循环等结果）。
 *
 * ## 用量
 *
 * 每次提交/轮询成功都经 `pool.recordUsage` 记一笔：
 * model 用 `midjourney/<模型名>` / `suno/<模型名>`，
 * input/output 记 0——任务类调用**没有 token 数**（用量视图只按「次」统计，
 * 与豆包生图/生视频同款口径）。失败的提交/轮询也记一笔 `ok: false`
 *（`failed+1`，便于在用量里看到失败率）。
 *
 * ## 失败必须显式
 *
 * 没导入账号、账号冷却、KEY 失效（上游 401）、任务不存在，
 * 各自有不同的文案与状态码，绝不笼统报「没有可用账号」。
 */

import { type Env } from '../env.js'
import type { FcContext } from '../fc/context.js'
import type { AccountPool } from '../pool/account-pool.js'
import { json, jsonError } from './http.js'
import type { GatewayResult } from './server.js'
import { providerIds } from '../providers/index.js'
import { splitModelName, type ProviderCredential } from '../providers/types.js'
import { ProviderError } from '../providers/types.js'
import {
  fetchImagineTask,
  MIDJOURNEY_PROVIDER_ID,
  submitImagine,
  type MidjourneyTaskRecord,
  type MidjourneyTaskStatus,
} from '../providers/midjourney.js'
import {
  fetchMusicTask,
  submitMusic,
  SUNO_PROVIDER_ID,
  type SunoTaskRecord,
  type SunoTaskStatus,
} from '../providers/suno.js'
import {
  fetchHailuoVideoTask,
  HAILUO_DEFAULT_MODEL,
  HAILUO_PROVIDER_ID,
  submitHailuoVideo,
} from '../providers/hailuo.js'
import {
  fetchJimengVideoTask,
  JIMENG_DEFAULT_MODEL,
  JIMENG_PROVIDER_ID,
  submitJimengVideo,
} from '../providers/jimeng.js'
import {
  fetchKlingVideoTask,
  KLING_DEFAULT_MODEL,
  KLING_PROVIDER_ID,
  submitKlingVideo,
} from '../providers/kling.js'
import {
  fetchSoraVideoContent,
  fetchSoraVideoTask,
  SORA_DEFAULT_MODEL,
  SORA_PROVIDER_ID,
  submitSoraVideo,
} from '../providers/sora.js'
import {
  fetchViduVideoTask,
  submitViduVideo,
  VIDU_DEFAULT_MODEL,
  VIDU_PROVIDER_ID,
} from '../providers/vidu.js'
import type {
  VideoChannelTaskRecord,
  VideoChannelTaskStatus,
  VideoFetchInput,
  VideoFetchResult,
  VideoSubmitInput,
  VideoSubmitResult,
} from '../providers/video-channel.js'

/** MJ 缺省模型（客户端不传 `model` 时用它）。 */
const DEFAULT_MJ_MODEL = 'midjourney'
/** Suno 缺省模型。 */
const DEFAULT_SUNO_MODEL = 'suno-v4.5'

function newTaskId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`
}

/** 用户是否在面板关闭了某供应商（关闭 = 彻底关掉，与对话路径同口径）。 */
async function isProviderClosed(env: Env, providerId: string): Promise<boolean> {
  try {
    const settings = await env.pool.getProviderSettings()
    return settings.disabled.includes(providerId)
  } catch {
    return false
  }
}

/**
 * realm 自动回退（与对话/豆包路径同理）：
 * 账号一般在 `cn` 分片；若该分片一个该供应商的号都没有，试另一个分片。
 */
async function resolveTaskRealm(env: Env, realm: string, providerId: string): Promise<string> {
  const has = async (r: string): Promise<boolean> => {
    try {
      const accounts = await env.pool.listAccounts(r, Date.now())
      return accounts.some((a) => (a.provider ?? 'buddy') === providerId)
    } catch {
      return false
    }
  }
  if (await has(realm)) return realm
  const other = realm === 'cn' ? 'global' : 'cn'
  if (await has(other)) return other
  return realm
}

/** 「没有可用账号」的具体原因：`none`（一个号都没导入）或 `cooling`（有号但不可用）。 */
async function taskAvailability(
  env: Env,
  realm: string,
  providerId: string,
): Promise<'none' | 'cooling'> {
  let accounts: Array<{ provider?: string }> = []
  try {
    accounts = await env.pool.listAccounts(realm, Date.now())
  } catch {
    return 'cooling'
  }
  return accounts.some((a) => (a.provider ?? 'buddy') === providerId) ? 'cooling' : 'none'
}

/**
 * 记一笔任务用量（await，失败不拖垮主流程）。
 *
 * ⚠️ 这里 **await** 而不是像对话路径那样 `waitUntil` 托底：
 * 任务调用是低频操作（一次提交/轮询至多一笔），多一次 KV 往返无妨；
 * await 能保证调用方在响应返回后立刻在用量里看到这笔（单测与面板都不用等）。
 */
async function recordTaskUsage(
  pool: AccountPool,
  uid: string,
  model: string,
  ok: boolean,
  ms: number,
  errorKind?: string,
): Promise<void> {
  try {
    await pool.recordUsage({
      at: Date.now(),
      uid,
      model,
      // ⚠️ 任务类调用没有 token 数：input/output 记 0（与豆包生图/生视频同款）。
      input: 0,
      output: 0,
      ok,
      ms,
      ...(errorKind === undefined ? {} : { errorKind }),
    })
  } catch (error) {
    console.error('[tasks] 用量记账失败：', error instanceof Error ? error.message : String(error))
  }
}

/** 选一个任务账号并取凭据（无号返回 undefined；凭据缺失也算无号）。 */
async function pickTaskCandidate(
  pool: AccountPool,
  realm: string,
  providerId: string,
  model: string,
  /** 分组硬隔离：子密钥的 group，非空时只选同组账号（见 `pool.pick`）。 */
  group = '',
  /** 直连账号白名单：非空时只选表里的账号，优先级高于分组（见 `pool.pick`）。 */
  accounts: string[] = [],
): Promise<{ uid: string; credential: ProviderCredential } | undefined> {
  const picked = await pool.pick({ realm, provider: providerId, model, exclude: [], now: Date.now(), ...(group !== '' ? { group } : {}), ...(accounts.length > 0 ? { accounts } : {}) })
  if (picked === undefined) return undefined
  const credential = (await pool.getCredential(picked.uid)) as ProviderCredential | undefined
  if (credential === undefined) return undefined
  return { uid: picked.uid, credential }
}

/** 上游 ProviderError → 网关 HTTP 状态（401/403/5xx 一律 502，不把网关故障伪装成客户端错误）。 */
function upstreamStatusOf(error: unknown): number {
  if (error instanceof ProviderError) {
    const s = error.httpStatus
    if (s === 400) return 400
    return 502
  }
  return 502
}

// ─────────────────────────── MJ 生图 ───────────────────────────

/** MJ 任务的对外视图（`GET /v1/images/tasks/{id}` 的响应形状）。 */
export function mjTaskView(task: MidjourneyTaskRecord): Record<string, unknown> {
  const out: Record<string, unknown> = { task_id: task.id, status: task.status }
  if (task.progress !== undefined) out['progress'] = task.progress
  if (task.status === 'success' && task.imageUrl !== undefined) out['image_url'] = task.imageUrl
  if (task.status === 'failed' && task.error !== undefined) out['error'] = task.error
  return out
}

/** 解析 MJ 提交请求体。 */
function parseMjSubmitBody(rawBody: unknown): { model: string; prompt: string } {
  if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new ProviderError({ provider: MIDJOURNEY_PROVIDER_ID, message: '请求体必须是 JSON 对象', httpStatus: 400 })
  }
  const body = rawBody as Record<string, unknown>
  const rawModel = typeof body['model'] === 'string' ? body['model'] : ''
  const routed = splitModelName(rawModel, providerIds(), MIDJOURNEY_PROVIDER_ID)
  if (routed.provider !== MIDJOURNEY_PROVIDER_ID) {
    throw new ProviderError({
      provider: MIDJOURNEY_PROVIDER_ID,
      message: `供应商「${routed.provider}」不支持 MJ 生图（目前只有 midjourney 接了该端点）`,
      httpStatus: 400,
    })
  }
  const model = routed.model === '' ? DEFAULT_MJ_MODEL : routed.model
  const prompt = typeof body['prompt'] === 'string' ? body['prompt'].trim() : ''
  if (prompt === '') {
    throw new ProviderError({ provider: MIDJOURNEY_PROVIDER_ID, message: '生图任务缺少 prompt（提示词）', httpStatus: 400 })
  }
  return { model, prompt }
}

/** `POST /v1/images/tasks`（提交 MJ 生图任务）。 */
export async function handleMjSubmit(
  request: Request,
  env: Env,
  realm = 'cn',
  _ctx?: FcContext,
  /** 分组硬隔离：子密钥的 group，非空时只选同组账号（见 `pool.pick`）。 */
  group = '',
  /** 直连账号白名单：非空时只选表里的账号，优先级高于分组（见 `pool.pick`）。 */
  accounts: string[] = [],
  fetcher: typeof fetch = fetch,
): Promise<GatewayResult> {
  let rawBody: unknown
  try {
    rawBody = await request.json()
  } catch {
    return { response: jsonError(400, '请求体必须是合法 JSON', 'invalid_request_error') }
  }
  let parsed: { model: string; prompt: string }
  try {
    parsed = parseMjSubmitBody(rawBody)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { response: jsonError(400, message, 'invalid_request_error') }
  }
  if (await isProviderClosed(env, MIDJOURNEY_PROVIDER_ID)) {
    return { response: jsonError(403, '供应商「midjourney」已被用户关闭（面板里重新启用后可用）', 'provider_disabled') }
  }
  const activeRealm = await resolveTaskRealm(env, realm, MIDJOURNEY_PROVIDER_ID)
  const pool = env.pool
  const candidate = await pickTaskCandidate(pool, activeRealm, MIDJOURNEY_PROVIDER_ID, parsed.model, group, accounts)
  if (candidate === undefined) {
    const availability = await taskAvailability(env, activeRealm, MIDJOURNEY_PROVIDER_ID)
    if (availability === 'none') {
      return { response: jsonError(503, '还没有导入 Midjourney 账号：请在面板「供应商」里粘贴第三方 MJ 中转的 Base URL 与 KEY，导入后才能生图', 'no_midjourney_account') }
    }
    return { response: jsonError(503, 'Midjourney 账号暂不可用（可能在冷却中或登录已失效），请稍后再试或重新导入', 'midjourney_account_unavailable') }
  }
  const startedAt = Date.now()
  const fullModel = `${MIDJOURNEY_PROVIDER_ID}/${parsed.model}`
  try {
    const submitted = await submitImagine(candidate.credential, { prompt: parsed.prompt }, fetcher)
    const now = Date.now()
    const task: MidjourneyTaskRecord = {
      id: newTaskId('mj'),
      upstreamId: submitted.upstreamId,
      uid: candidate.uid,
      model: parsed.model,
      prompt: parsed.prompt,
      status: 'submitted',
      createdAt: now,
      updatedAt: now,
    }
    await pool.putMjTask(task)
    await recordTaskUsage(pool, candidate.uid, fullModel, true, Date.now() - startedAt)
    return { response: json({ task_id: task.id, status: 'submitted' as MidjourneyTaskStatus }) }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await recordTaskUsage(pool, candidate.uid, fullModel, false, Date.now() - startedAt, 'upstream_error')
    return { response: jsonError(upstreamStatusOf(error), message, 'upstream_error') }
  }
}

/** `GET /v1/images/tasks/{id}`（轮询 MJ 生图任务）。 */
export async function handleMjPoll(
  env: Env,
  taskId: string,
  fetcher: typeof fetch = fetch,
): Promise<GatewayResult> {
  const pool = env.pool
  const task = await pool.getMjTask(taskId)
  if (task === undefined) {
    return { response: jsonError(404, 'MJ 生图任务不存在或已过期（任务只保留 24 小时）', 'task_not_found') }
  }
  // 已终态：直接回存量结果，不再打上游（但仍记一笔轮询用量）。
  if (task.status === 'success' || task.status === 'failed') {
    await recordTaskUsage(pool, task.uid, `${MIDJOURNEY_PROVIDER_ID}/${task.model}`, task.status === 'success', 0)
    return { response: json(mjTaskView(task)) }
  }
  const credential = (await pool.getCredential(task.uid)) as ProviderCredential | undefined
  if (credential === undefined) {
    return { response: jsonError(502, 'MJ 生图任务的账号凭据已丢失（可能账号被删除），请重新创建任务', 'credential_missing') }
  }
  const startedAt = Date.now()
  try {
    const result = await fetchImagineTask(credential, task.upstreamId, fetcher)
    const patch: Partial<MidjourneyTaskRecord> = {
      status: result.status,
      ...(result.progress !== undefined ? { progress: result.progress } : {}),
      ...(result.imageUrl !== undefined ? { imageUrl: result.imageUrl } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
    }
    const updated = await pool.updateMjTask(task.id, patch)
    const current = updated ?? { ...task, ...patch }
    await recordTaskUsage(pool, task.uid, `${MIDJOURNEY_PROVIDER_ID}/${task.model}`, result.status !== 'failed', Date.now() - startedAt, result.status === 'failed' ? 'upstream_error' : undefined)
    return { response: json(mjTaskView(current)) }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // ⚠️ KEY 失效是终态：这个 KEY 再也不会成功，任务直接记失败，
    // 下次轮询回存量失败而不是每次都打一次上游（与豆包视频轮询同款）。
    if (error instanceof ProviderError && (error.httpStatus === 401 || error.httpStatus === 403)) {
      await pool.applyFailure({ uid: task.uid, kind: 'breaker', now: Date.now(), reason: message.slice(0, 200) }).catch(() => {})
      const updated = await pool.updateMjTask(task.id, { status: 'failed', error: 'Midjourney 上游鉴权失败（KEY 不对或已被停用），请检查后重新导入并重新创建任务' })
      const current = updated ?? { ...task, status: 'failed' as const }
      await recordTaskUsage(pool, task.uid, `${MIDJOURNEY_PROVIDER_ID}/${task.model}`, false, Date.now() - startedAt, 'auth_error')
      return { response: json(mjTaskView(current)) }
    }
    return { response: jsonError(upstreamStatusOf(error), message, 'upstream_error') }
  }
}

// ─────────────────────────── Suno 音乐 ───────────────────────────

/** Suno 任务的对外视图（`GET /v1/audio/music/{id}` 的响应形状）。 */
export function sunoTaskView(task: SunoTaskRecord): Record<string, unknown> {
  const out: Record<string, unknown> = { task_id: task.id, status: task.status }
  if (task.status === 'success' && task.audioUrl !== undefined) out['audio_url'] = task.audioUrl
  if (task.status === 'failed' && task.error !== undefined) out['error'] = task.error
  return out
}

/** 解析 Suno 提交请求体。 */
function parseSunoSubmitBody(rawBody: unknown): { model: string; prompt: string; topic?: string } {
  if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new ProviderError({ provider: SUNO_PROVIDER_ID, message: '请求体必须是 JSON 对象', httpStatus: 400 })
  }
  const body = rawBody as Record<string, unknown>
  const rawModel = typeof body['model'] === 'string' ? body['model'] : ''
  const routed = splitModelName(rawModel, providerIds(), SUNO_PROVIDER_ID)
  if (routed.provider !== SUNO_PROVIDER_ID) {
    throw new ProviderError({
      provider: SUNO_PROVIDER_ID,
      message: `供应商「${routed.provider}」不支持 Suno 音乐（目前只有 suno 接了该端点）`,
      httpStatus: 400,
    })
  }
  const model = routed.model === '' ? DEFAULT_SUNO_MODEL : routed.model
  const prompt = typeof body['prompt'] === 'string' ? body['prompt'].trim() : ''
  const topic = typeof body['topic'] === 'string' ? body['topic'].trim() : ''
  if (prompt === '' && topic === '') {
    throw new ProviderError({ provider: SUNO_PROVIDER_ID, message: '音乐任务缺少 prompt 或 topic（提示词/主题，二者至少填一个）', httpStatus: 400 })
  }
  return { model, prompt: prompt !== '' ? prompt : topic, ...(topic !== '' ? { topic } : {}) }
}

/** `POST /v1/audio/music`（提交 Suno 音乐任务）。 */
export async function handleSunoSubmit(
  request: Request,
  env: Env,
  realm = 'cn',
  _ctx?: FcContext,
  /** 分组硬隔离：子密钥的 group，非空时只选同组账号（见 `pool.pick`）。 */
  group = '',
  /** 直连账号白名单：非空时只选表里的账号，优先级高于分组（见 `pool.pick`）。 */
  accounts: string[] = [],
  fetcher: typeof fetch = fetch,
): Promise<GatewayResult> {
  let rawBody: unknown
  try {
    rawBody = await request.json()
  } catch {
    return { response: jsonError(400, '请求体必须是合法 JSON', 'invalid_request_error') }
  }
  let parsed: { model: string; prompt: string; topic?: string }
  try {
    parsed = parseSunoSubmitBody(rawBody)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { response: jsonError(400, message, 'invalid_request_error') }
  }
  if (await isProviderClosed(env, SUNO_PROVIDER_ID)) {
    return { response: jsonError(403, '供应商「suno」已被用户关闭（面板里重新启用后可用）', 'provider_disabled') }
  }
  const activeRealm = await resolveTaskRealm(env, realm, SUNO_PROVIDER_ID)
  const pool = env.pool
  const candidate = await pickTaskCandidate(pool, activeRealm, SUNO_PROVIDER_ID, parsed.model, group, accounts)
  if (candidate === undefined) {
    const availability = await taskAvailability(env, activeRealm, SUNO_PROVIDER_ID)
    if (availability === 'none') {
      return { response: jsonError(503, '还没有导入 Suno 账号：请在面板「供应商」里粘贴第三方 Suno 中转的 Base URL 与 KEY，导入后才能生成音乐', 'no_suno_account') }
    }
    return { response: jsonError(503, 'Suno 账号暂不可用（可能在冷却中或登录已失效），请稍后再试或重新导入', 'suno_account_unavailable') }
  }
  const startedAt = Date.now()
  const fullModel = `${SUNO_PROVIDER_ID}/${parsed.model}`
  try {
    const submitted = await submitMusic(
      candidate.credential,
      { prompt: parsed.prompt, ...(parsed.topic !== undefined ? { topic: parsed.topic } : {}), model: parsed.model },
      fetcher,
    )
    const now = Date.now()
    const task: SunoTaskRecord = {
      id: newTaskId('suno'),
      upstreamId: submitted.upstreamId,
      uid: candidate.uid,
      model: parsed.model,
      prompt: parsed.prompt,
      status: 'submitted',
      createdAt: now,
      updatedAt: now,
    }
    await pool.putSunoTask(task)
    await recordTaskUsage(pool, candidate.uid, fullModel, true, Date.now() - startedAt)
    return { response: json({ task_id: task.id, status: 'submitted' as SunoTaskStatus }) }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await recordTaskUsage(pool, candidate.uid, fullModel, false, Date.now() - startedAt, 'upstream_error')
    return { response: jsonError(upstreamStatusOf(error), message, 'upstream_error') }
  }
}

/** `GET /v1/audio/music/{id}`（轮询 Suno 音乐任务）。 */
export async function handleSunoPoll(
  env: Env,
  taskId: string,
  fetcher: typeof fetch = fetch,
): Promise<GatewayResult> {
  const pool = env.pool
  const task = await pool.getSunoTask(taskId)
  if (task === undefined) {
    return { response: jsonError(404, 'Suno 音乐任务不存在或已过期（任务只保留 24 小时）', 'task_not_found') }
  }
  if (task.status === 'success' || task.status === 'failed') {
    await recordTaskUsage(pool, task.uid, `${SUNO_PROVIDER_ID}/${task.model}`, task.status === 'success', 0)
    return { response: json(sunoTaskView(task)) }
  }
  const credential = (await pool.getCredential(task.uid)) as ProviderCredential | undefined
  if (credential === undefined) {
    return { response: jsonError(502, 'Suno 音乐任务的账号凭据已丢失（可能账号被删除），请重新创建任务', 'credential_missing') }
  }
  const startedAt = Date.now()
  try {
    const result = await fetchMusicTask(credential, task.upstreamId, fetcher)
    const patch: Partial<SunoTaskRecord> = {
      status: result.status,
      ...(result.audioUrl !== undefined ? { audioUrl: result.audioUrl } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
    }
    const updated = await pool.updateSunoTask(task.id, patch)
    const current = updated ?? { ...task, ...patch }
    await recordTaskUsage(pool, task.uid, `${SUNO_PROVIDER_ID}/${task.model}`, result.status !== 'failed', Date.now() - startedAt, result.status === 'failed' ? 'upstream_error' : undefined)
    return { response: json(sunoTaskView(current)) }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (error instanceof ProviderError && (error.httpStatus === 401 || error.httpStatus === 403)) {
      await pool.applyFailure({ uid: task.uid, kind: 'breaker', now: Date.now(), reason: message.slice(0, 200) }).catch(() => {})
      const updated = await pool.updateSunoTask(task.id, { status: 'failed', error: 'Suno 上游鉴权失败（KEY 不对或已被停用），请检查后重新导入并重新创建任务' })
      const current = updated ?? { ...task, status: 'failed' as const }
      await recordTaskUsage(pool, task.uid, `${SUNO_PROVIDER_ID}/${task.model}`, false, Date.now() - startedAt, 'auth_error')
      return { response: json(sunoTaskView(current)) }
    }
    return { response: jsonError(upstreamStatusOf(error), message, 'upstream_error') }
  }
}

// ─────────────────────────── 生视频任务通道（B 批五家） ───────────────────────────
//
// 复用 `/v1/videos`（与豆包共用路由，见 `src/index.ts` 的分流）：
// 客户端按 OpenAI Videos 形状调 `POST /v1/videos`（`model` 用
// `kling/…` / `jimeng/…` / `vidu/…` / `hailuo/…` / `sora/…`），
// 轮询 `GET /v1/videos/{id}`，取片 `GET /v1/videos/{id}/content`。
// 任务记录存在账号池的 `video-channel:tasks`（五家共用一个 key，
// 24 小时 + 最多 100 条，见 `pool/account-pool.ts`），
// 用量与 MJ / Suno 同款口径（input/output 记 0，按次统计）。

/** 生视频任务通道的供应商 id（注册顺序与 `providers/index.ts` 一致）。 */
export const VIDEO_CHANNEL_PROVIDER_IDS = [
  KLING_PROVIDER_ID,
  JIMENG_PROVIDER_ID,
  VIDU_PROVIDER_ID,
  HAILUO_PROVIDER_ID,
  SORA_PROVIDER_ID,
] as const

/** 各家网关任务 id 的前缀（`/v1/videos/{id}` 按前缀分流豆包与五家）。 */
const VIDEO_CHANNEL_TASK_PREFIXES: Readonly<Record<string, string>> = {
  [KLING_PROVIDER_ID]: 'kl',
  [JIMENG_PROVIDER_ID]: 'jm',
  [VIDU_PROVIDER_ID]: 'vd',
  [HAILUO_PROVIDER_ID]: 'hl',
  [SORA_PROVIDER_ID]: 'sora',
}

/** 该任务 id 是否属于五家生视频通道（豆包的任务 id 是 `vdo-…`）。 */
export function isVideoChannelTaskId(taskId: string): boolean {
  return Object.values(VIDEO_CHANNEL_TASK_PREFIXES).some((prefix) => taskId.startsWith(`${prefix}-`))
}

/** 五家通道的适配表（提交/轮询函数按供应商 id 分发）。 */
interface VideoChannelAdapter {
  providerId: string
  displayName: string
  defaultModel: string
  submit: (
    credential: ProviderCredential,
    input: VideoSubmitInput,
    fetcher?: typeof fetch,
  ) => Promise<VideoSubmitResult>
  fetch: (
    credential: ProviderCredential,
    input: VideoFetchInput,
    fetcher?: typeof fetch,
  ) => Promise<VideoFetchResult>
}

const VIDEO_CHANNEL_ADAPTERS: Readonly<Record<string, VideoChannelAdapter>> = {
  [KLING_PROVIDER_ID]: {
    providerId: KLING_PROVIDER_ID,
    displayName: 'Kling 可灵',
    defaultModel: KLING_DEFAULT_MODEL,
    submit: submitKlingVideo,
    fetch: fetchKlingVideoTask,
  },
  [JIMENG_PROVIDER_ID]: {
    providerId: JIMENG_PROVIDER_ID,
    displayName: '即梦 Jimeng',
    defaultModel: JIMENG_DEFAULT_MODEL,
    submit: submitJimengVideo,
    fetch: fetchJimengVideoTask,
  },
  [VIDU_PROVIDER_ID]: {
    providerId: VIDU_PROVIDER_ID,
    displayName: 'Vidu 生数',
    defaultModel: VIDU_DEFAULT_MODEL,
    submit: submitViduVideo,
    fetch: fetchViduVideoTask,
  },
  [HAILUO_PROVIDER_ID]: {
    providerId: HAILUO_PROVIDER_ID,
    displayName: '海螺 Hailuo',
    defaultModel: HAILUO_DEFAULT_MODEL,
    submit: submitHailuoVideo,
    fetch: fetchHailuoVideoTask,
  },
  [SORA_PROVIDER_ID]: {
    providerId: SORA_PROVIDER_ID,
    displayName: 'Sora',
    defaultModel: SORA_DEFAULT_MODEL,
    submit: submitSoraVideo,
    fetch: fetchSoraVideoTask,
  },
}

/** 生视频任务的对外视图（OpenAI Videos 形状，与豆包 `/v1/videos` 一致）。 */
export function videoChannelTaskView(task: VideoChannelTaskRecord): Record<string, unknown> {
  const statusMap: Record<VideoChannelTaskStatus, string> = {
    submitted: 'queued',
    processing: 'in_progress',
    success: 'completed',
    failed: 'failed',
  }
  const progressMap: Record<VideoChannelTaskStatus, number> = {
    submitted: 0,
    processing: task.progress ?? 50,
    success: 100,
    failed: 100,
  }
  const out: Record<string, unknown> = {
    id: task.id,
    object: 'video',
    model: `${task.provider}/${task.model}`,
    status: statusMap[task.status],
    progress: progressMap[task.status],
    created_at: Math.floor(task.createdAt / 1000),
  }
  if (task.status === 'success' || task.status === 'failed') {
    out['completed_at'] = Math.floor(task.updatedAt / 1000)
  }
  // ⚠️ 扩展字段（OpenAI 原生没有）：让客户端不用再调 `/content` 就能拿到地址。
  // Sora 没有直链（完成后的视频走 `/content` 取），此时不填。
  if (task.status === 'success' && task.videoUrl !== undefined) out['video_url'] = task.videoUrl
  if (task.status === 'failed') out['error'] = { code: 'generation_failed', message: task.error ?? '视频生成失败' }
  return out
}

/** 解析生视频提交请求体（OpenAI `/v1/videos` 形状）。 */
function parseVideoChannelSubmitBody(
  rawBody: unknown,
  providerId: string,
  defaultModel: string,
): { model: string; prompt: string; duration?: number; ratio?: string } {
  if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new ProviderError({ provider: providerId, message: '请求体必须是 JSON 对象', httpStatus: 400 })
  }
  const body = rawBody as Record<string, unknown>
  const rawModel = typeof body['model'] === 'string' ? body['model'] : ''
  const routed = splitModelName(rawModel, providerIds(), providerId)
  if (routed.provider !== providerId) {
    throw new ProviderError({
      provider: providerId,
      message: `供应商「${routed.provider}」不支持生视频（该请求应走 \`${providerId}/…\` 模型）`,
      httpStatus: 400,
    })
  }
  const model = routed.model === '' ? defaultModel : routed.model
  const prompt = typeof body['prompt'] === 'string' ? body['prompt'].trim() : ''
  if (prompt === '') {
    throw new ProviderError({ provider: providerId, message: '生视频缺少 prompt（提示词）', httpStatus: 400 })
  }
  let duration: number | undefined
  const durationRaw = body['seconds'] ?? body['duration']
  if (typeof durationRaw === 'number' && Number.isFinite(durationRaw) && durationRaw > 0) {
    duration = Math.floor(durationRaw)
  }
  // Sora 用 `size`（`1280x720` 这类），其余家用 `ratio`（`16:9` 这类）；
  // Sora 的 size 也进 `ratio`，由 `soraSize` 再归一。
  let ratio: string | undefined
  if (typeof body['ratio'] === 'string' && body['ratio'].trim() !== '') ratio = (body['ratio'] as string).trim()
  else if (typeof body['size'] === 'string' && body['size'].trim() !== '') ratio = (body['size'] as string).trim()
  return { model, prompt, ...(duration !== undefined ? { duration } : {}), ...(ratio !== undefined ? { ratio } : {}) }
}

/** `POST /v1/videos`（五家生视频通道；豆包走 `gateway/media.ts` 的老路）。 */
export async function handleVideoChannelSubmit(
  request: Request,
  env: Env,
  realm = 'cn',
  providerId: string,
  _ctx?: FcContext,
  /** 分组硬隔离：子密钥的 group，非空时只选同组账号（见 `pool.pick`）。 */
  group = '',
  /** 直连账号白名单：非空时只选表里的账号，优先级高于分组（见 `pool.pick`）。 */
  accounts: string[] = [],
  fetcher: typeof fetch = fetch,
): Promise<GatewayResult> {
  const adapter = VIDEO_CHANNEL_ADAPTERS[providerId]
  if (adapter === undefined) {
    return { response: jsonError(400, `未知生视频供应商「${providerId}」`, 'invalid_request_error') }
  }
  let rawBody: unknown
  try {
    rawBody = await request.json()
  } catch {
    return { response: jsonError(400, '请求体必须是合法 JSON', 'invalid_request_error') }
  }
  let parsed: { model: string; prompt: string; duration?: number; ratio?: string }
  try {
    parsed = parseVideoChannelSubmitBody(rawBody, providerId, adapter.defaultModel)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { response: jsonError(400, message, 'invalid_request_error') }
  }
  if (await isProviderClosed(env, providerId)) {
    return { response: jsonError(403, `供应商「${providerId}」已被用户关闭（面板里重新启用后可用）`, 'provider_disabled') }
  }
  const activeRealm = await resolveTaskRealm(env, realm, providerId)
  const pool = env.pool
  const candidate = await pickTaskCandidate(pool, activeRealm, providerId, parsed.model, group, accounts)
  if (candidate === undefined) {
    const availability = await taskAvailability(env, activeRealm, providerId)
    if (availability === 'none') {
      return { response: jsonError(503, `还没有导入${adapter.displayName}账号：请在面板「供应商」里粘贴 KEY，导入后才能生视频`, `no_${providerId}_account`) }
    }
    return { response: jsonError(503, `${adapter.displayName}账号暂不可用（可能在冷却中或登录已失效），请稍后再试或重新导入`, `${providerId}_account_unavailable`) }
  }
  const startedAt = Date.now()
  const fullModel = `${providerId}/${parsed.model}`
  try {
    const submitted = await adapter.submit(
      candidate.credential,
      { prompt: parsed.prompt, model: parsed.model, ...(parsed.duration !== undefined ? { duration: parsed.duration } : {}), ...(parsed.ratio !== undefined ? { ratio: parsed.ratio } : {}) },
      fetcher,
    )
    const now = Date.now()
    const task: VideoChannelTaskRecord = {
      id: newTaskId(VIDEO_CHANNEL_TASK_PREFIXES[providerId] ?? providerId),
      upstreamId: submitted.upstreamId,
      uid: candidate.uid,
      provider: providerId,
      model: parsed.model,
      prompt: parsed.prompt,
      status: 'submitted',
      createdAt: now,
      updatedAt: now,
    }
    await pool.putVideoChannelTask(task)
    await recordTaskUsage(pool, candidate.uid, fullModel, true, Date.now() - startedAt)
    return {
      response: json({
        id: task.id,
        object: 'video',
        model: fullModel,
        status: 'queued',
        progress: 0,
        created_at: Math.floor(now / 1000),
      }),
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await recordTaskUsage(pool, candidate.uid, fullModel, false, Date.now() - startedAt, 'upstream_error')
    return { response: jsonError(upstreamStatusOf(error), message, 'upstream_error') }
  }
}

/** `GET /v1/videos/{id}`（五家生视频通道；豆包走 `gateway/media.ts` 的老路）。 */
export async function handleVideoChannelPoll(
  env: Env,
  taskId: string,
  fetcher: typeof fetch = fetch,
): Promise<GatewayResult> {
  const pool = env.pool
  const task = await pool.getVideoChannelTask(taskId)
  if (task === undefined) {
    return { response: jsonError(404, '生视频任务不存在或已过期（任务只保留 24 小时）', 'task_not_found') }
  }
  // 已终态：直接回存量结果，不再打上游（但仍记一笔轮询用量）。
  if (task.status === 'success' || task.status === 'failed') {
    await recordTaskUsage(pool, task.uid, `${task.provider}/${task.model}`, task.status === 'success', 0)
    return { response: json(videoChannelTaskView(task)) }
  }
  const adapter = VIDEO_CHANNEL_ADAPTERS[task.provider]
  if (adapter === undefined) {
    return { response: jsonError(502, `生视频任务的供应商「${task.provider}」未知，请重新创建任务`, 'unknown_provider') }
  }
  const credential = (await pool.getCredential(task.uid)) as ProviderCredential | undefined
  if (credential === undefined) {
    return { response: jsonError(502, '生视频任务的账号凭据已丢失（可能账号被删除），请重新创建任务', 'credential_missing') }
  }
  const startedAt = Date.now()
  try {
    const result = await adapter.fetch(credential, { upstreamId: task.upstreamId, model: task.model }, fetcher)
    const patch: Partial<VideoChannelTaskRecord> = {
      status: result.status,
      ...(result.progress !== undefined ? { progress: result.progress } : {}),
      ...(result.videoUrl !== undefined ? { videoUrl: result.videoUrl } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
    }
    const updated = await pool.updateVideoChannelTask(task.id, patch)
    const current = updated ?? { ...task, ...patch }
    await recordTaskUsage(pool, task.uid, `${task.provider}/${task.model}`, result.status !== 'failed', Date.now() - startedAt, result.status === 'failed' ? 'upstream_error' : undefined)
    return { response: json(videoChannelTaskView(current)) }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // ⚠️ KEY 失效是终态：这个 KEY 再也不会成功，任务直接记失败，
    // 下次轮询回存量失败而不是每次都打一次上游（与 MJ / 豆包轮询同款）。
    if (error instanceof ProviderError && (error.httpStatus === 401 || error.httpStatus === 403)) {
      await pool.applyFailure({ uid: task.uid, kind: 'breaker', now: Date.now(), reason: message.slice(0, 200) }).catch(() => {})
      const updated = await pool.updateVideoChannelTask(task.id, { status: 'failed', error: `${adapter.displayName}上游鉴权失败（KEY 不对或已被停用），请检查后重新导入并重新创建任务` })
      const current = updated ?? { ...task, status: 'failed' as const }
      await recordTaskUsage(pool, task.uid, `${task.provider}/${task.model}`, false, Date.now() - startedAt, 'auth_error')
      return { response: json(videoChannelTaskView(current)) }
    }
    return { response: jsonError(upstreamStatusOf(error), message, 'upstream_error') }
  }
}

/**
 * `GET /v1/videos/{id}/content`（五家生视频通道；豆包走老路）。
 *
 * - 有直链的（kling / jimeng / vidu / hailuo）：302 跳到成片地址；
 * - Sora 没有直链：代理上游 `/content` 的视频字节原样回传；
 * - 未完成时不跳（回 409 + 当前状态），避免客户端拿到一个错误页当成视频。
 */
export async function handleVideoChannelContent(
  env: Env,
  taskId: string,
  fetcher: typeof fetch = fetch,
): Promise<GatewayResult> {
  const pool = env.pool
  const task = await pool.getVideoChannelTask(taskId)
  if (task === undefined) {
    return { response: jsonError(404, '生视频任务不存在或已过期（任务只保留 24 小时）', 'task_not_found') }
  }
  if (task.status !== 'success') {
    return {
      response: jsonError(409, `视频尚未完成（当前状态：${task.status}），请轮询 GET /v1/videos/${task.id}`, 'video_not_ready'),
    }
  }
  if (task.videoUrl !== undefined && task.videoUrl !== '') {
    return {
      response: new Response(null, {
        status: 302,
        headers: { location: task.videoUrl, 'cache-control': 'no-store' },
      }),
    }
  }
  // Sora：轮询响应里没有直链，取片要调上游 `/content`（视频字节）。
  if (task.provider === SORA_PROVIDER_ID) {
    const credential = (await pool.getCredential(task.uid)) as ProviderCredential | undefined
    if (credential === undefined) {
      return { response: jsonError(502, '生视频任务的账号凭据已丢失（可能账号被删除），请重新创建任务', 'credential_missing') }
    }
    try {
      const upstream = await fetchSoraVideoContent(credential, task.upstreamId, fetcher)
      const contentType = upstream.headers.get('content-type') ?? 'video/mp4'
      return {
        response: new Response(upstream.body, {
          status: 200,
          headers: { 'content-type': contentType, 'cache-control': 'no-store' },
        }),
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { response: jsonError(upstreamStatusOf(error), message, 'upstream_error') }
    }
  }
  return { response: jsonError(502, '视频已完成但上游没给成片地址，请重新创建任务', 'video_url_missing') }
}
