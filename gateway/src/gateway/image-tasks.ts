/**
 * 异步图片任务（gw.129/gw.130）。
 *
 * ## 两条能力
 *
 * - gw.129 异步图片任务：耗时长的图片生成和编辑走异步接口，
 *   先提交拿任务号再轮询结果，不用一直占着连接等。
 *   本网关的同步生图（`POST /v1/images/generations`）不动；
 *   异步版是 `POST /v1/images/async-tasks` 提交（立刻回 202 + 任务号，
 *   生成在 `ctx.waitUntil` 里跑完），`GET /v1/images/async-tasks/:id` 轮询。
 *   （路径特意不用 `/v1/images/tasks`：那条是 MJ 任务通道。）
 *   任务本身的鉴权与分组/直连账号与同步接口同口径（`guardV1` +
 *   子密钥的 `group` / `accounts` 原样传进去）。
 * - gw.130 图片格式以实际返回为准：图片接口要求什么格式，上游可能
 *   返回别的格式，存文件前先比对返回的实际格式再定扩展名和类型；
 *   成功但格式不符的响应照常计费，别自动重试再花一份钱。
 *   本网关生图只返回 URL（不下载图片转 base64），故「实际格式」分两档：
 *   有字节时用 `detectImageFormat` 的魔数判定（最准），只有 URL 时
 *   从 URL 后缀推断并标 `formatVerified: false`；格式不符只标记
 *   `formatMismatch: true`，**不重试、不报错**（已花的照常记账）。
 *
 * ## 形态
 *
 * 进程内内存任务表（FC 实例级）：最多 200 个任务，超了丢最旧的已终态任务；
 * 进行中的任务不丢（丢了轮询就永远 pending）。实例重启会丢任务表：
 * 异步任务本来就是「提交后轮询」的短时状态，丢了调用方会看到 404，
 * 应重新提交 —— 与视频任务通道（`gateway/tasks.ts`）的同款取舍。
 */

/** 图片任务状态。 */
export type ImageTaskStatus = 'pending' | 'running' | 'succeeded' | 'failed'

/** 一张图的落盘信息（gw.130：扩展名与类型以实际返回为准）。 */
export interface ImageOutputFile {
  url: string
  /** 扩展名（`png` / `jpg` / `webp` / `gif` / `bmp` / `unknown`）。 */
  ext: string
  /** MIME 类型（`unknown` = 推断不出来）。 */
  mime: string
  /** 是否用魔数验过实际字节（只有 URL 时为 `false`）。 */
  formatVerified: boolean
  /** 实际格式与请求格式不符（只标记，不重试、不报错，照常计费）。 */
  formatMismatch: boolean
}

/** 一个图片任务。 */
export interface ImageTask {
  id: string
  provider: string
  model: string
  prompt: string
  size: string
  n: number
  /** 调用方要求的格式（`png` / `jpeg` / `webp`，空串 = 没要求）。 */
  requestedFormat: string
  status: ImageTaskStatus
  outputs: ImageOutputFile[]
  /** 失败原因（成功时为空串）。 */
  error: string
  createdAt: number
  updatedAt: number
}

/** 任务表上限。 */
export const IMAGE_TASK_LIMIT = 200

const tasks = new Map<string, ImageTask>()

function newTaskId(): string {
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  return `img_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
}

/** 提交一个图片任务（只建记录、不执行；执行由路由层托给 `waitUntil`）。 */
export function submitImageTask(input: {
  provider: string
  model: string
  prompt: string
  size: string
  n: number
  requestedFormat?: string
  now?: number
}): ImageTask {
  const now = input.now ?? Date.now()
  // 超了先丢最旧的**已终态**任务（进行中的不丢，丢了轮询就永远 pending）。
  if (tasks.size >= IMAGE_TASK_LIMIT) {
    for (const [id, t] of tasks) {
      if (t.status === 'succeeded' || t.status === 'failed') {
        tasks.delete(id)
        break
      }
    }
  }
  const task: ImageTask = {
    id: newTaskId(),
    provider: input.provider,
    model: input.model,
    prompt: input.prompt,
    size: input.size,
    n: input.n,
    requestedFormat: input.requestedFormat ?? '',
    status: 'pending',
    outputs: [],
    error: '',
    createdAt: now,
    updatedAt: now,
  }
  tasks.set(task.id, task)
  return task
}

/** 查一个任务（没有返回 `undefined`）。 */
export function getImageTask(id: string): ImageTask | undefined {
  return tasks.get(id)
}

/** 任务置为执行中（执行开始时调一次）。 */
export function markImageTaskRunning(id: string, now: number = Date.now()): ImageTask | undefined {
  const task = tasks.get(id)
  if (task === undefined) return undefined
  task.status = 'running'
  task.updatedAt = now
  return task
}

/**
 * 任务成功：记下出图（gw.130：格式以实际返回为准）。
 *
 * @param urls - 生成返回的 URL 列表；
 * @param bytesByUrl - 可选：某 URL 的实际字节（有字节时用魔数判定，
 * 没字节时从 URL 后缀推断并标 `formatVerified: false`）。
 */
export function completeImageTask(
  id: string,
  urls: string[],
  bytesByUrl?: Map<string, Uint8Array>,
  now: number = Date.now(),
): ImageTask | undefined {
  const task = tasks.get(id)
  if (task === undefined) return undefined
  task.status = 'succeeded'
  task.outputs = urls.map((url) => imageOutputFor(url, bytesByUrl?.get(url), task.requestedFormat))
  task.updatedAt = now
  return task
}

/** 任务失败（失败原因记下来供轮询看，不重试 —— 重试是调用方再提交一次）。 */
export function failImageTask(id: string, error: string, now: number = Date.now()): ImageTask | undefined {
  const task = tasks.get(id)
  if (task === undefined) return undefined
  task.status = 'failed'
  task.error = error.slice(0, 500)
  task.updatedAt = now
  return task
}

/** 单测 / 排查用：清空任务表（生产代码不调）。 */
export function clearImageTasksForTest(): void {
  tasks.clear()
}

// ─────────────────────────── 格式判定（gw.130） ───────────────────────────

/** 魔数判定的结果。 */
export interface DetectedImageFormat {
  ext: string
  mime: string
}

/**
 * 按魔数判定图片实际格式（**纯函数**）。
 *
 * 只认最常见的五种：PNG / JPEG / WEBP / GIF / BMP。
 * 字节不够或对不上返回 `undefined`（不是图片，或格式未知）。
 */
export function detectImageFormat(bytes: Uint8Array): DetectedImageFormat | undefined {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return { ext: 'png', mime: 'image/png' }
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' }
  }
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return { ext: 'webp', mime: 'image/webp' }
  }
  if (bytes.length >= 6
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return { ext: 'gif', mime: 'image/gif' }
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return { ext: 'bmp', mime: 'image/bmp' }
  }
  return undefined
}

/** 从 URL 后缀推断格式（没字节时的退路；推断不出返回 `unknown`）。 */
export function inferImageFormatFromUrl(url: string): DetectedImageFormat | undefined {
  const path = url.split('?')[0] ?? ''
  const dot = path.lastIndexOf('.')
  if (dot < 0) return undefined
  const ext = path.slice(dot + 1).toLowerCase()
  switch (ext) {
    case 'png': return { ext: 'png', mime: 'image/png' }
    case 'jpg':
    case 'jpeg': return { ext: 'jpg', mime: 'image/jpeg' }
    case 'webp': return { ext: 'webp', mime: 'image/webp' }
    case 'gif': return { ext: 'gif', mime: 'image/gif' }
    case 'bmp': return { ext: 'bmp', mime: 'image/bmp' }
    default: return undefined
  }
}

function normalizeRequestedFormat(format: string): string {
  const f = format.trim().toLowerCase()
  if (f === 'jpeg') return 'jpg'
  return f
}

/**
 * 一张图的落盘信息（gw.130，**纯函数**）。
 *
 * - 有字节：魔数说了算（`formatVerified: true`）；
 * - 没字节：URL 后缀推断（`formatVerified: false`），推断不出标 `unknown`；
 * - 实际格式与调用方要求的格式不符：`formatMismatch: true`，
 *   **只标记、不重试、不报错** —— 成功但格式不符的响应照常计费。
 */
export function imageOutputFor(
  url: string,
  bytes: Uint8Array | undefined,
  requestedFormat = '',
): ImageOutputFile {
  const detected = bytes !== undefined ? detectImageFormat(bytes) : undefined
  const inferred = detected ?? inferImageFormatFromUrl(url)
  const wanted = normalizeRequestedFormat(requestedFormat)
  const ext = inferred?.ext ?? 'unknown'
  const mime = inferred?.mime ?? 'unknown'
  return {
    url,
    ext,
    mime,
    formatVerified: detected !== undefined,
    formatMismatch: wanted !== '' && ext !== 'unknown' && wanted !== ext,
  }
}
