/**
 * 链接提视频：`POST /v1/extract` 的解析实现（纯 Node fetch，零依赖）。
 *
 * ## 为什么是这套打法（2026-11-16 实测结论）
 *
 * - **抖音**：走开放平台 embed 播放器的 `Origin: https://open.douyin.com`
 *   通道调 `aweme/v1/web/aweme/detail/`，**无 Cookie、无 xbogus/msToken**；
 *   只带 `Referer` 会被 Argus 风控 403（`Blocked by ArgusSecurityPlugin`）。
 *   `video.play_addr.url_list` 本身就是**无水印原流**，不需要 playwm→play 替换。
 *   直链按请求签发、约 5 分钟过期——解析完必须立刻用，绝不存下来以后用。
 * - **快手**：跟随跳转到 `m.gifshow.com/fw/photo/<id>` 分享页，HTML 里
 *   直接 inline 了多档签名的 mp4 直链（`v6UltraV5` > `v6HighV5`），正则抓出即可。
 * - **B站**：先调 `finger/spi` 拿匿名 buvid3，再带 Cookie 调 view 取 cid，
 *   最后调 playurl 取 durl 合并 MP4（qn=80 不通退 qn=64；fnval=1 只要合并流，
 *   DASH 音画分离在 FC 里合不了）。直链要 Referer 且用 GET+Range（纯 HEAD 回 567）。
 * - **微博**：`m.weibo.cn/api/statuses/show?id={mid}`（注意不是 /statuses/show，
 *   后者 302 进游客登录墙），iPhone UA + Referer + X-Requested-With，无 Cookie；
 *   视频在 `url_objects[0].object.object.urls`，http:// 改 https:// 再下。
 * - **YouTube**：Innertube ANDROID 完整上下文 POST player，拿 formats
 *   （itag 18 有声合成，最稳）与 adaptiveFormats（音画分离，只作备选，标“无声”）。
 *   WEB 端直链全是 signatureCipher（FC 里解不了），WEB/EMBEDDED/IOS 均不可用。
 *   clientVersion / signatureTimestamp 会随 YouTube 更新失效，失效即如实报错。
 *   ⚠️ 2026-11-16 线上实测：**FC（杭州机房出口）连不上 youtube.com**（大陆出口，
 *   请求直接 fetch failed，三次重试全灭；同一份代码在 VM 的境外出口上全通），
 *   所以 YouTube 在当前网关部署上就是不可用——面板提示里不要把它列进“支持”，
 *   代码留着（换境外出口即恢复），不要删。
 * - **X**：走 FxTwitter 免费镜像 `api.fxtwitter.com/status/{id}`，
 *   取 variants 里 bitrate 最大的 video/mp4。第三方服务，有限流 / 停服风险；
 *   原生 GraphQL 的 queryId 会过期轮换，不维护。
 * - **小红书 / TikTok / Instagram：纯 Node fetch 走不通**（小红书要 x-s 签名 +
 *   浏览器 TLS 指纹伪装；TikTok 签名 URL 能拿到但 CDN 403 拒绝下载；
 *   Instagram 无登录时无任何可用端点），故**不在此实现**，调用方会收到
 *   `unsupported_platform`，面板如实显示“暂不支持”。
 * - 旧的 `iesdouyin.com/web/api/v2/aweme/detail/` 与分享页 SSR 解析已实测失效，别再走。
 *
 * ## 失败必须结构化
 *
 * 抖音死链/私密视频返回的是 HTTP 200 + `aweme_detail: null` + `filter_reason`，
 * 不是 4xx——必须按 `filter_reason` 区分“视频本身问题”与“通道故障”，
 * 不能笼统报“解析失败”，否则用户不知道是链接错了还是服务坏了。
 */

import { json, jsonError } from './http.js'
import type { GatewayResult } from './server.js'

/** 单个视频档位。 */
export interface ExtractVideo {
  /** 画质文案，如“原画 1920×1080”“超清”“高清”。 */
  label: string
  /** 可直接下载的直链（有时效，解析完立刻用）。 */
  url: string
  width?: number
  height?: number
}

/** 解析成功返回的完整信息。 */
export interface ExtractResult {
  platform: string
  platform_name: string
  title: string
  author: string
  author_avatar?: string
  cover?: string
  /** 视频时长（毫秒），拿不到时省略。 */
  duration_ms?: number
  width?: number
  height?: number
  /** 按画质从高到低排，直链有时效。 */
  videos: ExtractVideo[]
  /** 独立音频直链（抖音 music.play_url；没有时为 null）。 */
  audio_url: string | null
  /** 调用方传进来的原始链接。 */
  source_url: string
}

/** 带错误码的解析失败（handler 按它定 HTTP 状态）。 */
export class ExtractError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, status: number, message: string) {
    super(message)
    this.code = code
    this.status = status
  }
}

const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1'
const DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

/** 单次上游请求超时（毫秒）。 */
const FETCH_TIMEOUT_MS = 15_000
/** 上游请求重试次数（快手分享页偶发连接失败，重试即恢复）。 */
const FETCH_RETRIES = 2

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 带超时 + 重试的 fetch（只重试网络层失败与 5xx，不重试 4xx）。 */
async function fetchRetry(url: string, init: RequestInit): Promise<Response> {
  let lastError: unknown
  for (let attempt = 0; attempt <= FETCH_RETRIES; attempt += 1) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
      if (res.status >= 500 && attempt < FETCH_RETRIES) {
        await sleep(400 * (attempt + 1))
        continue
      }
      return res
    } catch (error) {
      lastError = error
      if (attempt < FETCH_RETRIES) await sleep(400 * (attempt + 1))
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

/** 从一串文本里抠出第一条 http(s) 链接（用户常粘整段分享文案）。 */
export function extractFirstUrl(text: string): string | undefined {
  const m = /https?:\/\/[^\s"'<>]+/.exec(text)
  return m?.[0]
}

/** 平台类型（detectPlatform 的返回值）。 */
export type ExtractPlatform = 'douyin' | 'kuaishou' | 'bilibili' | 'weibo' | 'youtube' | 'twitter'

/** 按 hostname 判定平台；不支持的返回 undefined。 */
export function detectPlatform(rawUrl: string): ExtractPlatform | undefined {
  let host = ''
  try {
    host = new URL(rawUrl).hostname.toLowerCase()
  } catch {
    return undefined
  }
  if (
    host === 'douyin.com'
    || host.endsWith('.douyin.com')
    || host === 'iesdouyin.com'
    || host.endsWith('.iesdouyin.com')
  ) return 'douyin'
  if (
    host === 'kuaishou.com'
    || host.endsWith('.kuaishou.com')
    || host === 'gifshow.com'
    || host.endsWith('.gifshow.com')
    || host.endsWith('.chenzhongtech.com')
  ) return 'kuaishou'
  if (
    host === 'bilibili.com'
    || host.endsWith('.bilibili.com')
    || host === 'b23.tv'
    || host.endsWith('.b23.tv')
  ) return 'bilibili'
  if (
    host === 'weibo.com'
    || host.endsWith('.weibo.com')
    || host === 'm.weibo.cn'
    || host.endsWith('.weibo.cn')
    || host === 't.cn'
  ) return 'weibo'
  if (
    host === 'youtube.com'
    || host.endsWith('.youtube.com')
    || host === 'youtu.be'
    || host.endsWith('.youtu.be')
  ) return 'youtube'
  if (
    host === 'x.com'
    || host.endsWith('.x.com')
    || host === 'twitter.com'
    || host.endsWith('.twitter.com')
  ) return 'twitter'
  return undefined
}

/** 平台中文名（面板直接展示）。 */
export function platformName(platform: string): string {
  switch (platform) {
    case 'douyin': return '抖音'
    case 'kuaishou': return '快手'
    case 'bilibili': return 'B站'
    case 'weibo': return '微博'
    case 'youtube': return 'YouTube'
    case 'twitter': return 'X'
    default: return platform
  }
}

/** 从抖音链接（短链展开后的 Location 或长链本身）里取 aweme_id。 */
export function extractDouyinId(text: string): string | undefined {
  return (
    /\/video\/(\d+)/.exec(text)?.[1]
    ?? /modal_id=(\d+)/.exec(text)?.[1]
    ?? /aweme_id=(\d+)/.exec(text)?.[1]
  )
}

/** 抖音 filter_reason → 给用户看的原因（视频本身问题，不是通道故障）。 */
export function douyinFilterReasonMessage(reason: string): string {
  switch (reason) {
    case 'status_self_see':
      return '该视频不存在或已被设为私密，无法观看'
    case 'status_audit_not_pass':
      return '该视频审核未通过，无法观看'
    case 'author_invalid':
      return '作者账号异常，该视频无法观看'
    default:
      return '抖音未返回视频信息（可能私密 / 删除 / 区域锁）'
  }
}

function firstString(list: unknown): string | undefined {
  if (!Array.isArray(list)) return undefined
  for (const item of list) if (typeof item === 'string' && item !== '') return item
  return undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * 解析抖音 detail 接口的返回 JSON（纯函数，可单测）。
 *
 * ⚠️ `aweme_detail` 为 null 时看 `filter_detail.filter_reason`，
 * 不要当成通道故障——那是视频本身的问题。
 */
export function parseDouyinDetail(payload: unknown, sourceUrl: string): ExtractResult {
  const root = asRecord(payload)
  if (root === undefined) {
    throw new ExtractError('upstream_error', 502, '抖音返回了无法解析的响应')
  }
  const detail = asRecord(root['aweme_detail'])
  if (detail === undefined) {
    const filter = asRecord(root['filter_detail'])
    const reason = typeof filter?.['filter_reason'] === 'string' ? (filter['filter_reason'] as string) : ''
    throw new ExtractError('video_unavailable', 404, douyinFilterReasonMessage(reason))
  }
  const video = asRecord(detail['video'])
  if (video === undefined) {
    throw new ExtractError('video_unavailable', 404, '该内容不是视频（可能是图文帖）')
  }
  const playAddr = asRecord(video['play_addr'])
  const urls = Array.isArray(playAddr?.['url_list'])
    ? (playAddr['url_list'] as unknown[]).filter((u): u is string => typeof u === 'string' && u !== '')
    : []
  if (urls.length === 0) {
    throw new ExtractError('video_unavailable', 404, '抖音未返回可下载的视频地址')
  }
  // ⚠️ 优先非 douyinvod 的 zjcdn 链接（douyinvod 要 Referer: douyin.com，
  // 浏览器发不出）；其余原样保留在后面做备选。
  const sorted = [...urls].sort((a, b) => {
    const score = (u: string): number => (u.includes('douyinvod.com') ? 1 : 0)
    return score(a) - score(b)
  })
  const width = asNumber(video['width']) ?? asNumber(playAddr?.['width'])
  const height = asNumber(video['height']) ?? asNumber(playAddr?.['height'])
  const durationMs = asNumber(video['duration'])
  const cover = firstString(asRecord(video['cover'])?.['url_list'])
    ?? firstString(asRecord(video['origin_cover'])?.['url_list'])
  const author = asRecord(detail['author'])
  const music = asRecord(detail['music'])
  const desc = typeof detail['desc'] === 'string' && detail['desc'] !== '' ? detail['desc'] : '抖音视频'
  const label = width !== undefined && height !== undefined ? `原画 ${width}×${height}` : '原画'
  return {
    platform: 'douyin',
    platform_name: '抖音',
    title: desc,
    author: typeof author?.['nickname'] === 'string' ? (author['nickname'] as string) : '',
    author_avatar: firstString(asRecord(author?.['avatar_thumb'])?.['url_list']),
    cover,
    duration_ms: durationMs,
    width,
    height,
    videos: sorted.map((url) => ({ label, url, width, height })),
    // ⚠️ music.play_url 是 BGM/原声单轨；视频是 BGM + 人声混音时，
    // 这条直链可能只有 BGM——面板上文案要写“原声/BGM”，别写“完整混音”。
    audio_url: firstString(asRecord(music?.['play_url'])?.['url_list']) ?? null,
    source_url: sourceUrl,
  }
}

/**
 * 对一条候选直链做 1 字节 Range 探针：206 + video/* 才算活着。
 * extraHeaders：B站/微博的直链要带 Referer 才放行，探针也得带上。
 * ⚠️ 2026-11-16 线上实测：出口代理抖动时单次探针会超时（一条曾跑到 6.8 秒），
 * 单次 10 秒超时 + 不重试会把明明活着的抖音直链误判成死链（FC 上连挂两次），
 * 所以单次 15 秒、失败重试一次；仍不通才算死。
 */
async function probeVideoUrl(url: string, extraHeaders: Record<string, string> = {}): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: { Range: 'bytes=0-0', 'User-Agent': DESKTOP_UA, ...extraHeaders },
        signal: AbortSignal.timeout(15_000),
      })
      const type = res.headers.get('content-type') ?? ''
      if ((res.status === 206 || res.status === 200) && type.startsWith('video/')) return true
      // 4xx 是真死链，不重试；5xx / 非 video 类型再试一次。
      if (res.status >= 400 && res.status < 500) return false
    } catch {
      // 超时 / 断连：重试一次。
    }
    if (attempt === 0) await sleep(500)
  }
  return false
}

/**
 * 每档画质只留一条探针通过的直链（同一视频多 CDN 备份只会噪音式重复出现，
 * 面板上每档一个下载按钮就够了）。
 * 全部不通返回空数组，由 liveOrAll 决定是否回退到未探针的原地址。
 * ⚠️ 各档并行探针：出口抖动时串行探 3 条最慢要 45 秒，并行只要最慢那条的时间。
 */
async function pickLiveVideos(videos: ExtractVideo[], extraHeaders: Record<string, string> = {}): Promise<ExtractVideo[]> {
  const seen = new Set<string>()
  const unique: ExtractVideo[] = []
  for (const video of videos) {
    if (seen.has(video.label)) continue
    seen.add(video.label)
    unique.push(video)
  }
  const results = await Promise.all(unique.map((video) => probeVideoUrl(video.url, extraHeaders)))
  return unique.filter((_, i) => results[i])
}

/**
 * 探针只做“优选”，不做“生死判官”：有活链就返回活链；全灭时返回解析出的原地址。
 * ⚠️ 2026-11-16 线上实测：FC（杭州机房出口）探 zjcdn / video.twimg.com 系统性不通，
 * 但这些地址是平台接口当场签发的，本身就是活的——用户手机（移动网络）能正常下载；
 * 若探针全灭就抛错，抖音（最核心的平台）会永远报 502。YouTube 的解析接口本身在
 * FC 出口上就连不上（见 extractYoutube），那是另一回事，不归探针管。
 */
async function liveOrAll(videos: ExtractVideo[], extraHeaders: Record<string, string> = {}): Promise<ExtractVideo[]> {
  const live = await pickLiveVideos(videos, extraHeaders)
  if (live.length > 0) return live
  const seen = new Set<string>()
  return videos.filter((video) => {
    if (seen.has(video.label)) return false
    seen.add(video.label)
    return true
  })
}

async function extractDouyin(rawUrl: string): Promise<ExtractResult> {
  let awemeId = extractDouyinId(rawUrl)
  if (awemeId === undefined) {
    // 短链：手动跟随，只读 Location，不下载 body。
    const expanded = await fetchRetry(rawUrl, {
      redirect: 'manual',
      headers: { 'User-Agent': MOBILE_UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
    })
    const location = expanded.headers.get('location') ?? ''
    awemeId = extractDouyinId(location) ?? extractDouyinId(rawUrl)
    if (awemeId === undefined) {
      throw new ExtractError('bad_url', 400, '链接里找不到抖音视频 id（请粘贴完整的视频分享链接）')
    }
  }
  // ⚠️ 关键：Origin 必须是 embed 播放器域名 open.douyin.com；
  // 只带 Referer 会被 Argus 风控 403。不要 Cookie、不要 xbogus/msToken。
  let res: Response
  try {
    res = await fetchRetry(
      `https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=${awemeId}&aid=6383`,
      {
        headers: {
          'User-Agent': DESKTOP_UA,
          Accept: 'application/json, text/plain, */*',
          'Accept-Language': 'zh-CN,zh;q=0.9',
          Origin: 'https://open.douyin.com',
          Referer: 'https://open.douyin.com/',
        },
      },
    )
  } catch (error) {
    throw new ExtractError(
      'upstream_error',
      502,
      `抖音接口请求失败：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (res.status === 403) {
    throw new ExtractError('upstream_error', 502, '抖音风控拦截了本次请求（请稍后再试）')
  }
  if (!res.ok) {
    throw new ExtractError('upstream_error', 502, `抖音接口返回 HTTP ${res.status}`)
  }
  let payload: unknown
  try {
    payload = await res.json()
  } catch {
    throw new ExtractError('upstream_error', 502, '抖音返回了无法解析的响应')
  }
  const result = parseDouyinDetail(payload, rawUrl)
  // 探针确认直链真的能下；每档画质只留一条活着的，全不通才报错。
  result.videos = await liveOrAll(result.videos)
  return result
}

/**
 * 从快手分享页 HTML 里抓 mp4 直链（纯函数，可单测）。
 * 文件名含 v6UltraV5 > v6HighV5，按画质从高到低排。
 */
export function parseKuaishouHtml(html: string, sourceUrl: string): ExtractResult {
  const found = html.match(/https?:\/\/[^\s"'<>]+?\.mp4(?:\?[^\s"'<>]*)?/g) ?? []
  const seen = new Set<string>()
  const urls: string[] = []
  for (const url of found) {
    // 按 ? 前去重（同一文件不同签名参数只留一条）。
    const key = url.split('?')[0]
    if (key === undefined || seen.has(key)) continue
    seen.add(key)
    urls.push(url)
  }
  if (urls.length === 0) {
    throw new ExtractError('video_unavailable', 404, '快手页面里没找到可下载的视频地址')
  }
  const qualityScore = (url: string): number => {
    if (url.includes('v6UltraV5')) return 0
    if (url.includes('v6HighV5')) return 1
    return 2
  }
  const qualityLabel = (url: string): string => {
    if (url.includes('v6UltraV5')) return '超清'
    if (url.includes('v6HighV5')) return '高清'
    return '原画'
  }
  const sorted = [...urls].sort((a, b) => qualityScore(a) - qualityScore(b))
  const title = metaContent(html, 'og:title')
    ?? /<title>([^<]+)<\/title>/.exec(html)?.[1]?.trim()
    ?? '快手视频'
  const cover = metaContent(html, 'og:image')
  return {
    platform: 'kuaishou',
    platform_name: '快手',
    title,
    author: '',
    cover,
    videos: sorted.map((url) => ({ label: qualityLabel(url), url })),
    audio_url: null,
    source_url: sourceUrl,
  }
}

/**
 * 从 HTML 的 meta 标签里取值（property/name 与 content 的顺序不限，
 * 有的页面先写 content、后写 property，固定顺序的正则会漏）。
 */
export function metaContent(html: string, property: string): string | undefined {
  const tags = html.match(/<meta[^>]+>/g) ?? []
  for (const tag of tags) {
    const prop = /property=["']([^"']+)["']/.exec(tag)?.[1]
      ?? /name=["']([^"']+)["']/.exec(tag)?.[1]
    if (prop !== property) continue
    const content = /content=["']([^"']+)["']/.exec(tag)?.[1]
    if (content !== undefined && content !== '') return content
  }
  return undefined
}

async function extractKuaishou(rawUrl: string): Promise<ExtractResult> {
  let html: string
  try {
    // 跟随跳转落到 m.gifshow.com/fw/photo/<id> 的分享页。
    const res = await fetchRetry(rawUrl, {
      redirect: 'follow',
      headers: { 'User-Agent': MOBILE_UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
    })
    if (!res.ok) {
      throw new ExtractError('upstream_error', 502, `快手页面返回 HTTP ${res.status}`)
    }
    html = await res.text()
  } catch (error) {
    if (error instanceof ExtractError) throw error
    throw new ExtractError(
      'upstream_error',
      502,
      `快手页面请求失败：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const result = parseKuaishouHtml(html, rawUrl)
  result.videos = await liveOrAll(result.videos)
  return result
}

// ─────────────────────────── B站 ───────────────────────────
//
// 流程（2026-11-16 实测）：先调 finger/spi 拿匿名 buvid3（不登录），
// 再带 Cookie: buvid3 调 view 取 cid，最后调 playurl 取 durl 合并 MP4。
// 直接调 view 会被 412 风控拒绝——buvid 这一步不能省。
// 下载直链必须带 Referer: https://www.bilibili.com/，且用 GET+Range
//（纯 HEAD 会回 567）。qn=80（1080p）不通时退回 qn=64（720p）。

const BILIBILI_REFERER = 'https://www.bilibili.com/'

/** 从 B站链接里取 BV 号（b23.tv 短链先跟 302 展开）。 */
export function extractBilibiliId(text: string): string | undefined {
  return /BV[a-zA-Z0-9]{10}/.exec(text)?.[0]
}

function httpsUrl(url: string | undefined): string | undefined {
  if (url === undefined || url === '') return undefined
  return url.startsWith('http://') ? 'https://' + url.slice('http://'.length) : url
}

function stripHtml(text: string): string {
  return text.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').trim()
}

/**
 * 解析 B站 view + playurl 两份返回（纯函数，可单测）。
 * view：标题 / 封面 / 作者 / 时长 / cid；playurl：durl[0].url 合并 MP4。
 */
export function parseBilibili(viewPayload: unknown, playurlPayload: unknown, sourceUrl: string): ExtractResult {
  const root = asRecord(viewPayload)
  if (root === undefined) {
    throw new ExtractError('upstream_error', 502, 'B站返回了无法解析的响应')
  }
  // ⚠️ code 先判：code 非 0 的响应里根本没有 data，先取 data 会误报成“响应无法解析”。
  const code = asNumber(root['code'])
  if (code !== undefined && code !== 0) {
    throw new ExtractError('video_unavailable', 404, 'B站未返回视频信息（可能已删除 / 仅会员 / 区域锁）')
  }
  const view = asRecord(root['data'])
  if (view === undefined) {
    throw new ExtractError('upstream_error', 502, 'B站返回了无法解析的响应')
  }
  const pages = Array.isArray(view['pages']) ? (view['pages'] as unknown[]) : []
  const firstPage = asRecord(pages[0])
  const cid = asNumber(firstPage?.['cid'])
  if (cid === undefined) {
    throw new ExtractError('video_unavailable', 404, 'B站未返回视频分集信息')
  }
  const play = asRecord(asRecord(playurlPayload)?.['data'])
  const durl = Array.isArray(play?.['durl']) ? (play['durl'] as unknown[]) : []
  const first = asRecord(durl[0])
  const url = typeof first?.['url'] === 'string' ? (first['url'] as string) : ''
  if (url === '') {
    throw new ExtractError('video_unavailable', 404, 'B站未返回可下载的视频地址')
  }
  const quality = asNumber(play?.['quality'])
  const qnLabel = quality === 80 ? '1080P' : quality === 64 ? '720P' : quality === 32 ? '480P' : quality === 16 ? '360P' : '原画'
  const owner = asRecord(view['owner'])
  const durationSec = asNumber(view['duration'])
  return {
    platform: 'bilibili',
    platform_name: 'B站',
    title: typeof view['title'] === 'string' && view['title'] !== '' ? (view['title'] as string) : 'B站视频',
    author: typeof owner?.['name'] === 'string' ? (owner['name'] as string) : '',
    author_avatar: httpsUrl(typeof owner?.['face'] === 'string' ? (owner['face'] as string) : undefined),
    cover: httpsUrl(typeof view['pic'] === 'string' ? (view['pic'] as string) : undefined),
    duration_ms: durationSec !== undefined ? durationSec * 1000 : undefined,
    videos: [{ label: qnLabel, url }],
    audio_url: null,
    source_url: sourceUrl,
  }
}

async function bilibiliJson(url: string, buvid3: string): Promise<unknown> {
  const res = await fetchRetry(url, {
    headers: {
      'User-Agent': DESKTOP_UA,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Cookie: `buvid3=${buvid3}`,
      Referer: BILIBILI_REFERER,
    },
  })
  if (!res.ok) {
    throw new ExtractError('upstream_error', 502, `B站接口返回 HTTP ${res.status}`)
  }
  try {
    return await res.json()
  } catch {
    throw new ExtractError('upstream_error', 502, 'B站返回了无法解析的响应')
  }
}

async function extractBilibili(rawUrl: string): Promise<ExtractResult> {
  let bvid = extractBilibiliId(rawUrl)
  if (bvid === undefined) {
    // b23.tv 短链：手动跟随，只读 Location。
    const expanded = await fetchRetry(rawUrl, {
      redirect: 'manual',
      headers: { 'User-Agent': MOBILE_UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
    })
    bvid = extractBilibiliId(expanded.headers.get('location') ?? '')
    if (bvid === undefined) {
      throw new ExtractError('bad_url', 400, '链接里找不到 B站视频 BV 号（请粘贴完整的视频分享链接）')
    }
  }
  let buvid3 = ''
  try {
    const spiRes = await fetchRetry('https://api.bilibili.com/x/frontend/finger/spi', {
      headers: { 'User-Agent': DESKTOP_UA, Accept: 'application/json' },
    })
    const spi = asRecord(await spiRes.json())
    const data = asRecord(spi?.['data'])
    buvid3 = typeof data?.['b_3'] === 'string' ? (data['b_3'] as string) : ''
  } catch {
    // buvid 拿不到就继续裸调一次，失败时再报风控（不直接放弃）。
  }
  if (buvid3 === '') {
    throw new ExtractError('upstream_error', 502, 'B站风控拦截了本次请求（请稍后再试）')
  }
  const viewPayload = await bilibiliJson(
    `https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`,
    buvid3,
  )
  const viewData = asRecord(asRecord(viewPayload)?.['data'])
  const pages = Array.isArray(viewData?.['pages']) ? (viewData['pages'] as unknown[]) : []
  const cid = asNumber(asRecord(pages[0])?.['cid'])
  if (cid === undefined) {
    throw new ExtractError('video_unavailable', 404, 'B站未返回视频信息（可能已删除 / 仅会员 / 区域锁）')
  }
  // 先要 1080P（qn=80），不通退 720P（qn=64）；fnval=1 只要合并 MP4，不要 DASH
  //（DASH 音画分离，FC 里没有 ffmpeg 合流）。
  let playurlPayload: unknown
  for (const qn of [80, 64]) {
    playurlPayload = await bilibiliJson(
      `https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&qn=${qn}&fnval=1`,
      buvid3,
    )
    const code = asNumber(asRecord(playurlPayload)?.['code'])
    const durl = asRecord(asRecord(playurlPayload)?.['data'])?.['durl']
    if (code === 0 && Array.isArray(durl) && durl.length > 0) break
    if (qn === 64) {
      throw new ExtractError('video_unavailable', 404, 'B站未返回可下载的视频地址')
    }
  }
  const result = parseBilibili(viewPayload, playurlPayload, rawUrl)
  result.videos = await liveOrAll(result.videos, { Referer: BILIBILI_REFERER })
  return result
}

// ─────────────────────────── 微博 ───────────────────────────
//
// 流程（2026-11-16 实测）：m.weibo.cn/api/statuses/show?id={mid}，
// iPhone UA + Referer + X-Requested-With，**无 Cookie、无游客流程**。
// 注意别调 /statuses/show（会 302 进游客登录墙），必须是 /api/statuses/show。
// 视频在 url_objects[0].object.object.urls：mp4_720p_mp4 / mp4_hd_mp4 /
// share_video_url（1080p）/ original_url（最高清）；原字段是 http://，
// 实测改 https:// 可用；下载带 Referer: https://m.weibo.cn/。

const WEIBO_REFERER = 'https://m.weibo.cn/'

/** 从微博链接里取数字 mid（t.cn 短链先跟 302 展开）。 */
export function extractWeiboId(text: string): string | undefined {
  return /(\d{10,})/.exec(text)?.[1]
}

/**
 * 解析微博 api/statuses/show 返回（纯函数，可单测）。
 * title 取 text 去标签后的纯文本；封面取 page_info.page_pic，
 * 没有时退回视频对象的 video_cover。
 * ⚠️ 该接口把帖子对象直接放在顶层（没有 data 包裹），别按 {data:{...}} 解析。
 */
export function parseWeiboShow(payload: unknown, sourceUrl: string): ExtractResult {
  const root = asRecord(payload)
  if (root === undefined) {
    throw new ExtractError('upstream_error', 502, '微博返回了无法解析的响应')
  }
  if (root['ok'] === 0) {
    const msg = typeof root['msg'] === 'string' ? (root['msg'] as string) : ''
    throw new ExtractError('upstream_error', 502, msg !== '' ? `微博接口拒绝了请求：${msg}` : '微博接口拒绝了请求')
  }
  // 兼容两种形态：顶层即帖子，或 {data: 帖子}。
  const data = asRecord(root['data']) ?? root
  const urlObjects = Array.isArray(data['url_objects']) ? (data['url_objects'] as unknown[]) : []
  const videoObject = asRecord(asRecord(asRecord(urlObjects[0])?.['object'])?.['object'])
  const urls = asRecord(videoObject?.['urls'])
  const candidates: { label: string; url: string }[] = []
  const push = (label: string, value: unknown): void => {
    if (typeof value === 'string' && value !== '') {
      const fixed = value.startsWith('http://') ? 'https://' + value.slice('http://'.length) : value
      candidates.push({ label, url: fixed })
    }
  }
  push('原画', urls?.['original_url'])
  push('1080P', urls?.['share_video_url'])
  push('高清', urls?.['mp4_hd_mp4'])
  push('720P', urls?.['mp4_720p_mp4'])
  if (candidates.length === 0) {
    // 有的帖子只有默认流 stream.url。
    const stream = asRecord(videoObject?.['stream'])
    push('原画', stream?.['url'])
  }
  if (candidates.length === 0) {
    throw new ExtractError('video_unavailable', 404, '这条微博里没找到可下载的视频地址')
  }
  const user = asRecord(data['user'])
  const pageInfo = asRecord(data['page_info'])
  const text = typeof data['text'] === 'string' ? stripHtml(data['text'] as string) : ''
  // ⚠️ video_cover 只是图片 id（如 0077UHgX...），不是 URL，不能当封面；
  // 封面退回 screenshots 的第一张（那是完整 URL）。
  const screenshots = asRecord(videoObject?.['screenshots'])
  let screenshotCover: string | undefined
  if (screenshots !== undefined) {
    for (const value of Object.values(screenshots)) {
      if (typeof value === 'string' && value.startsWith('http')) { screenshotCover = value; break }
    }
  }
  return {
    platform: 'weibo',
    platform_name: '微博',
    title: text !== '' ? text : '微博视频',
    author: typeof user?.['screen_name'] === 'string' ? (user['screen_name'] as string) : '',
    author_avatar: typeof user?.['profile_image_url'] === 'string' ? (user['profile_image_url'] as string) : undefined,
    cover: typeof pageInfo?.['page_pic'] === 'string' ? (pageInfo['page_pic'] as string) : screenshotCover,
    videos: candidates,
    audio_url: null,
    source_url: sourceUrl,
  }
}

async function extractWeibo(rawUrl: string): Promise<ExtractResult> {
  let mid = extractWeiboId(rawUrl)
  if (mid === undefined) {
    const expanded = await fetchRetry(rawUrl, {
      redirect: 'manual',
      headers: { 'User-Agent': MOBILE_UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
    })
    mid = extractWeiboId(expanded.headers.get('location') ?? '')
    if (mid === undefined) {
      throw new ExtractError('bad_url', 400, '链接里找不到微博 id（请粘贴完整的视频分享链接）')
    }
  }
  let res: Response
  try {
    res = await fetchRetry(`https://m.weibo.cn/api/statuses/show?id=${mid}`, {
      headers: {
        'User-Agent': MOBILE_UA,
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        Referer: `${WEIBO_REFERER}detail/${mid}`,
        'X-Requested-With': 'XMLHttpRequest',
      },
    })
  } catch (error) {
    throw new ExtractError(
      'upstream_error',
      502,
      `微博接口请求失败：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!res.ok) {
    throw new ExtractError('upstream_error', 502, `微博接口返回 HTTP ${res.status}`)
  }
  let payload: unknown
  try {
    payload = await res.json()
  } catch {
    throw new ExtractError('upstream_error', 502, '微博返回了无法解析的响应')
  }
  const result = parseWeiboShow(payload, rawUrl)
  result.videos = await liveOrAll(result.videos, { Referer: WEIBO_REFERER })
  return result
}

// ─────────────────────────── YouTube ───────────────────────────
//
// 流程（2026-11-16 实测）：Innertube ANDROID 完整上下文 POST
// youtubei/v1/player，拿 streamingData.formats（itag 18 = 360p 有声合成 MP4，
// 最稳）与 adaptiveFormats（高清但音画分离，只作备选，标“无声”）。
// WEB 端直链全是 signatureCipher（要跑 player JS 解签名，FC 里不现实），
// WEB/EMBEDDED/IOS 客户端实测不可用——必须用 ANDROID。
// 风险：clientVersion / signatureTimestamp 会随 YouTube 更新失效，
// 失效时如实报失败，不伪造结果。下载直链会 302，跟随即可。

// Innertube key 从环境变量 `YOUTUBE_API_KEY` 读（见 `src/env.ts`），
// 由调用方（`handleExtract` ← 路由）传进来；**不要**在这里硬编码。
// 未配 KEY 时 `extractYoutube` 直接报 503，不发请求、不伪造结果。

const YOUTUBE_ANDROID_UA = 'com.google.android.youtube/20.03.32 (Linux; U; Android 14) gzip'

/** 从 YouTube 链接里取 videoId（watch / shorts / youtu.be / embed / live）。 */
export function extractYoutubeId(rawUrl: string): string | undefined {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return undefined
  }
  const v = url.searchParams.get('v')
  if (v !== null && v !== '') return v
  const m = /^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{6,})/.exec(url.pathname)?.[1]
  if (m !== undefined) return m
  if (url.hostname === 'youtu.be' || url.hostname.endsWith('.youtu.be')) {
    const short = /^\/([A-Za-z0-9_-]{6,})/.exec(url.pathname)?.[1]
    if (short !== undefined) return short
  }
  return undefined
}

/**
 * 解析 YouTube Innertube player 返回（纯函数，可单测）。
 * playabilityStatus 非 OK 时按原因报错；优先 formats（有声合成），
 * 没有时才用 adaptiveFormats 的纯视频轨（标“无声”）。
 */
export function parseYoutubePlayer(payload: unknown, sourceUrl: string): ExtractResult {
  const root = asRecord(payload)
  if (root === undefined) {
    throw new ExtractError('upstream_error', 502, 'YouTube 返回了无法解析的响应')
  }
  const playability = asRecord(root['playabilityStatus'])
  const status = typeof playability?.['status'] === 'string' ? (playability['status'] as string) : ''
  if (status !== 'OK') {
    const reason = typeof playability?.['reason'] === 'string' ? (playability['reason'] as string) : ''
    throw new ExtractError(
      'video_unavailable',
      404,
      reason !== '' ? `YouTube 无法播放该视频：${reason}` : 'YouTube 无法播放该视频（可能年龄限制 / 会员 / 已删除）',
    )
  }
  const details = asRecord(root['videoDetails'])
  const streaming = asRecord(root['streamingData'])
  const formats = Array.isArray(streaming?.['formats']) ? (streaming['formats'] as unknown[]) : []
  const adaptive = Array.isArray(streaming?.['adaptiveFormats']) ? (streaming['adaptiveFormats'] as unknown[]) : []
  const videos: ExtractVideo[] = []
  for (const raw of formats) {
    const f = asRecord(raw)
    const url = typeof f?.['url'] === 'string' ? (f['url'] as string) : ''
    if (url === '') continue
    const label = typeof f?.['qualityLabel'] === 'string' ? (f['qualityLabel'] as string) : '原画'
    videos.push({
      label,
      url,
      width: asNumber(f?.['width']),
      height: asNumber(f?.['height']),
    })
  }
  if (videos.length === 0) {
    // 只有音画分离轨时：取纯视频轨，明确标“无声”。
    for (const raw of adaptive) {
      const f = asRecord(raw)
      const url = typeof f?.['url'] === 'string' ? (f['url'] as string) : ''
      const mime = typeof f?.['mimeType'] === 'string' ? (f['mimeType'] as string) : ''
      if (url === '' || !mime.startsWith('video/')) continue
      const label = typeof f?.['qualityLabel'] === 'string' ? `${f['qualityLabel'] as string}（无声）` : '高清（无声）'
      videos.push({ label, url, width: asNumber(f?.['width']), height: asNumber(f?.['height']) })
    }
  }
  if (videos.length === 0) {
    throw new ExtractError('video_unavailable', 404, 'YouTube 未返回可下载的视频地址')
  }
  const thumbnails = Array.isArray(asRecord(details?.['thumbnail'])?.['thumbnails'])
    ? (asRecord(details?.['thumbnail'])?.['thumbnails'] as unknown[])
    : []
  const thumb = asRecord(thumbnails[thumbnails.length - 1])
  const lengthSec = asNumber(details?.['lengthSeconds'])
    ?? (typeof details?.['lengthSeconds'] === 'string' ? Number(details['lengthSeconds']) : undefined)
  return {
    platform: 'youtube',
    platform_name: 'YouTube',
    title: typeof details?.['title'] === 'string' && details['title'] !== '' ? (details['title'] as string) : 'YouTube 视频',
    author: typeof details?.['author'] === 'string' ? (details['author'] as string) : '',
    author_avatar: undefined,
    cover: typeof thumb?.['url'] === 'string' ? (thumb['url'] as string) : undefined,
    duration_ms: lengthSec !== undefined && Number.isFinite(lengthSec) ? lengthSec * 1000 : undefined,
    videos,
    audio_url: null,
    source_url: sourceUrl,
  }
}

async function extractYoutube(rawUrl: string, apiKey?: string): Promise<ExtractResult> {
  const videoId = extractYoutubeId(rawUrl)
  if (videoId === undefined) {
    throw new ExtractError('bad_url', 400, '链接里找不到 YouTube 视频 id（请粘贴完整的视频分享链接）')
  }
  // 未配 KEY 直接报 503：不发请求、不伪造结果，其余平台不受影响。
  const key = apiKey?.trim() ?? ''
  if (key === '') {
    throw new ExtractError(
      'not_configured',
      503,
      'YouTube 解析还没配 KEY（环境变量 YOUTUBE_API_KEY），请在部署环境里配好再试',
    )
  }
  let res: Response
  try {
    res = await fetchRetry(`https://www.youtube.com/youtubei/v1/player?key=${key}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': YOUTUBE_ANDROID_UA,
        'X-Goog-Api-Format-Version': '2',
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'ANDROID',
            clientVersion: '20.03.32',
            deviceMake: 'Google',
            deviceModel: 'Pixel 7',
            osName: 'Android',
            osVersion: '14',
            androidSdkVersion: 34,
            hl: 'en',
            gl: 'US',
          },
        },
        videoId,
        playbackContext: {
          contentPlaybackContext: { vis: 0, splay: false, lact: 0, signatureTimestamp: 19740 },
        },
        racyCheckOk: true,
        contentCheckOk: true,
      }),
    })
  } catch (error) {
    throw new ExtractError(
      'upstream_error',
      502,
      `YouTube 接口请求失败：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!res.ok) {
    throw new ExtractError('upstream_error', 502, `YouTube 接口返回 HTTP ${res.status}`)
  }
  let payload: unknown
  try {
    payload = await res.json()
  } catch {
    throw new ExtractError('upstream_error', 502, 'YouTube 返回了无法解析的响应')
  }
  const result = parseYoutubePlayer(payload, rawUrl)
  result.videos = await liveOrAll(result.videos)
  return result
}

// ─────────────────────────── X / Twitter ───────────────────────────
//
// 流程（2026-11-16 实测）：走 FxTwitter 免费镜像 api.fxtwitter.com/status/{id}，
// 取 tweet.media.videos[0].variants 里 content_type 为 video/mp4 且
// bitrate 最大的一条。原生 GraphQL 路线 queryId 会过期轮换，不维护。
// ⚠️ 这是第三方免费镜像服务（非官方），存在限流 / 停服风险；
// 失效时如实报失败，不伪造结果。

/** 从 X 链接里取数字 tweet id。 */
export function extractTweetId(text: string): string | undefined {
  return /\/status\/(\d+)/.exec(text)?.[1]
}

/** 解析 FxTwitter 返回（纯函数，可单测）。 */
export function parseXTweet(payload: unknown, sourceUrl: string): ExtractResult {
  const root = asRecord(payload)
  if (root === undefined || asNumber(root['code']) !== 200) {
    throw new ExtractError('upstream_error', 502, 'X 解析服务未返回有效结果（请稍后再试）')
  }
  const tweet = asRecord(root['tweet'])
  if (tweet === undefined) {
    throw new ExtractError('video_unavailable', 404, '这条推文不存在或已被删除')
  }
  const media = asRecord(tweet['media'])
  const videos = Array.isArray(media?.['videos']) ? (media['videos'] as unknown[]) : []
  const first = asRecord(videos[0])
  const variants = Array.isArray(first?.['variants']) ? (first['variants'] as unknown[]) : []
  let bestUrl = ''
  let bestBitrate = -1
  for (const raw of variants) {
    const v = asRecord(raw)
    if (v?.['content_type'] !== 'video/mp4') continue
    const url = typeof v?.['url'] === 'string' ? (v['url'] as string) : ''
    if (url === '') continue
    const bitrate = asNumber(v?.['bitrate']) ?? 0
    if (bitrate >= bestBitrate) {
      bestBitrate = bitrate
      bestUrl = url
    }
  }
  if (bestUrl === '') {
    // variants 里没有 mp4 时，用 videos[0].url（即最高档 MP4 直链）。
    bestUrl = typeof first?.['url'] === 'string' ? (first['url'] as string) : ''
  }
  if (bestUrl === '') {
    throw new ExtractError('video_unavailable', 404, '这条推文里没找到可下载的视频')
  }
  const author = asRecord(tweet['author'])
  const width = asNumber(first?.['width'])
  const height = asNumber(first?.['height'])
  return {
    platform: 'twitter',
    platform_name: 'X',
    title: typeof tweet['text'] === 'string' && tweet['text'] !== '' ? (tweet['text'] as string) : 'X 视频',
    author: typeof author?.['name'] === 'string' ? (author['name'] as string) : '',
    author_avatar: typeof author?.['avatar_url'] === 'string' ? (author['avatar_url'] as string) : undefined,
    cover: typeof first?.['thumbnail_url'] === 'string' ? (first['thumbnail_url'] as string) : undefined,
    width,
    height,
    videos: [{ label: width !== undefined && height !== undefined ? `${width}×${height}` : '原画', url: bestUrl, width, height }],
    audio_url: null,
    source_url: sourceUrl,
  }
}

async function extractX(rawUrl: string): Promise<ExtractResult> {
  const tweetId = extractTweetId(rawUrl)
  if (tweetId === undefined) {
    throw new ExtractError('bad_url', 400, '链接里找不到推文 id（请粘贴完整的推文分享链接）')
  }
  let res: Response
  try {
    res = await fetchRetry(`https://api.fxtwitter.com/status/${tweetId}`, {
      headers: { 'User-Agent': DESKTOP_UA, Accept: 'application/json' },
    })
  } catch (error) {
    throw new ExtractError(
      'upstream_error',
      502,
      `X 解析服务请求失败：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!res.ok) {
    throw new ExtractError('upstream_error', 502, `X 解析服务返回 HTTP ${res.status}`)
  }
  let payload: unknown
  try {
    payload = await res.json()
  } catch {
    throw new ExtractError('upstream_error', 502, 'X 解析服务返回了无法解析的响应')
  }
  const result = parseXTweet(payload, rawUrl)
  result.videos = await liveOrAll(result.videos)
  return result
}

/** 按链接分发到各平台解析器（新平台在这里加分支 + detectPlatform）。 */
export async function extractFromUrl(rawUrl: string, youtubeApiKey?: string): Promise<ExtractResult> {
  const platform = detectPlatform(rawUrl)
  if (platform === 'douyin') return extractDouyin(rawUrl)
  if (platform === 'kuaishou') return extractKuaishou(rawUrl)
  if (platform === 'bilibili') return extractBilibili(rawUrl)
  if (platform === 'weibo') return extractWeibo(rawUrl)
  if (platform === 'youtube') return extractYoutube(rawUrl, youtubeApiKey)
  if (platform === 'twitter') return extractX(rawUrl)
  throw new ExtractError(
    'unsupported_platform',
    400,
    '暂不支持这个平台的链接（目前支持抖音、快手、B站、微博、YouTube、X；小红书 / TikTok / Instagram 暂不支持）',
  )
}

/** `POST /v1/extract`：入参 `{url}`，出参见 `ExtractResult`。 */
export async function handleExtract(request: Request, youtubeApiKey?: string): Promise<GatewayResult> {
  let rawBody: unknown
  try {
    rawBody = await request.json()
  } catch {
    return { response: jsonError(400, '请求体必须是合法 JSON', 'invalid_request_error') }
  }
  const body = asRecord(rawBody)
  const input = typeof body?.['url'] === 'string' ? (body['url'] as string).trim() : ''
  if (input === '') {
    return { response: jsonError(400, '请传入要解析的视频链接（url）', 'invalid_request_error') }
  }
  // 允许粘整段分享文案：先抠出里面的第一条链接。
  const url = extractFirstUrl(input) ?? input
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { response: jsonError(400, '链接格式不对（请粘贴完整的视频分享链接）', 'invalid_request_error') }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { response: jsonError(400, '只支持 http/https 链接', 'invalid_request_error') }
  }
  try {
    const result = await extractFromUrl(url, youtubeApiKey)
    return { response: json(result) }
  } catch (error) {
    if (error instanceof ExtractError) {
      return { response: jsonError(error.status, error.message, error.code) }
    }
    return {
      response: jsonError(
        502,
        `解析失败：${error instanceof Error ? error.message : String(error)}`,
        'upstream_error',
      ),
    }
  }
}
