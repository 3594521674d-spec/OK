/**
 * Web 函数的 HTTP 服务器：Node `http` ↔ WHATWG `Request`/`Response` 桥接。
 *
 * ## 形态（plan §3.2）
 *
 * FC 自定义运行时：自己起一个 `node:http` 服务器监听 `0.0.0.0:$PORT`，
 * FC 把 HTTP 触发器的请求透传进来、把响应透传回去。
 * 业务只认 WHATWG `Request`/`Response`（`src/index.ts` 的 `handle`），
 * 故这里只做桥接，不做业务。
 *
 * ## 三个关键语义
 *
 * 1. **流式逐帧透传**：`Response.body` 是 `ReadableStream` 时用
 *    `Readable.fromWeb(body).pipe(res, { end: false })`，绝不 `await res.text()`
 *    整包读（AGENTS.md §9.7 的流式铁律在 FC 上同样适用）。
 * 2. **流结束后记账**：`FcContext.waitUntil` 收集的任务（用量、`noteSuccess`、
 *    会话绑定等）在响应体写完、关闭连接**之前** `await ctx.drain()`；
 *    客户端已收到完整内容与 `[DONE]`，多等几十毫秒无感知。
 * 3. **客户端断开 → AbortSignal**：`res` 的 `close` 事件接到
 *    `AbortController`，传给 `Request` —— 现有代码大量用
 *    `request.signal.aborted` 判 `clientGone`，不接进来
 *    「客户端取消被记成账号失败」的防护在 FC 上就失效。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { handle } from '../index.js'
import type { Env } from '../env.js'
import { FcContext } from './context.js'

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * 工作台静态文件根目录（部署包里的 dist/web/，与 server.mjs 同级）。
 * 与 ECS 的 nginx 对应关系：web/index.html = /var/www/chat/index.html，
 * web/static/* = /var/www/chat/static/*，web/skills/* = /var/www/chat/skills/*，
 * web/panel/index.html = /var/www/panel/index.html。
 *
 * ⚠️ 必须懒算，不能放模块顶层：timer.js 是 CJS bundle，esbuild 会把
 * import.meta.url 换成空对象 shim，顶层 new URL() 会在加载时就抛
 * Invalid URL，定时函数起不来。定时函数从不提供静态文件，所以这里
 * 只在 serveStatic（仅网关 ESM 入口走）里求值。
 */
function webRoot(): string {
  return resolve(fileURLToPath(new URL('./web/', import.meta.url)))
}

/** 与 ECS nginx 的网关反代 location 一致：这些路径由网关逻辑处理。 */
const API_PREFIX = /^\/(v1|admin|readyz|metrics|healthz)(\/|$)/

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
}

function mimeFor(filePath: string): string {
  return MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
}

async function serveFile(filePath: string, res: ServerResponse): Promise<boolean> {
  try {
    const body = await readFile(filePath)
    const headers: Record<string, string> = { 'content-type': mimeFor(filePath) }
    // 带 contenthash 的文件永不过期；index.html 不缓存。
    headers['cache-control'] = /\.[0-9a-f]{8}\./.test(filePath)
      ? 'public, max-age=31536000, immutable'
      : 'no-cache'
    res.writeHead(200, headers)
    res.end(body)
    return true
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Not Found')
    return true
  }
}

/**
 * 静态站（工作台 + 旧面板），与 ECS nginx 的 location 规则一一对应。
 * 返回 true = 已处理完，不再进网关 handle；false = 交给 handle。
 * 只有 / 和 /chat/* 会 SPA 回落到 index.html，其它未知路径交给 handle，
 * 避免把网关的 /panel/、/qq/ 等路径吞掉。
 */
async function serveStatic(pathname: string, res: ServerResponse): Promise<boolean> {
  const WEB_ROOT = webRoot()
  // 写作站已删（ECS 上 404），保持一致。
  if (pathname === '/writing' || pathname.startsWith('/writing/')) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Not Found')
    return true
  }
  // 旧面板（New API 版）是单页文件。
  if (pathname === '/old' || pathname.startsWith('/old/')) {
    return serveFile(join(WEB_ROOT, 'panel', 'index.html'), res)
  }

  let rel: string | null = null
  let spaFallback = false
  if (pathname === '/' || pathname === '/chat' || pathname.startsWith('/chat/')) {
    rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/chat\/?/, '') || 'index.html'
    spaFallback = true
  } else if (
    /^\/(static|skills)\//.test(pathname) ||
    /^\/(favicon[^/]*|icon-[^/]*|apple-touch-icon[^/]*|manifest\.webmanifest|LICENSE)$/.test(pathname)
  ) {
    rel = pathname.replace(/^\//, '')
  } else {
    return false
  }

  const filePath = resolve(WEB_ROOT, normalize(rel))
  if (!filePath.startsWith(WEB_ROOT + sep) && filePath !== WEB_ROOT) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Forbidden')
    return true
  }
  try {
    const st = await stat(filePath)
    if (st.isDirectory()) return serveFile(join(filePath, 'index.html'), res)
    return serveFile(filePath, res)
  } catch {
    // 无扩展名的导航路径 → SPA 回落；带扩展名的按 404。
    if (spaFallback && !extname(filePath)) {
      return serveFile(join(WEB_ROOT, 'index.html'), res)
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Not Found')
    return true
  }
}

/** 从 Node 请求拼 WHATWG Request（origin 取真实 Host，面板回调地址靠它拼）。 */
function toWebRequest(req: IncomingMessage, signal: AbortSignal): Request {
  const host = req.headers.host ?? 'localhost'
  const isLocal = host.startsWith('localhost') || host.startsWith('127.') || host.startsWith('[::1]')
  const url = new URL(req.url ?? '/', `${isLocal ? 'http' : 'https'}://${host}`)
  const headers = new Headers()
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, v)
    } else {
      headers.set(key, value)
    }
  }
  const init: RequestInit = { method: req.method ?? 'GET', headers, signal }
  if (BODY_METHODS.has((req.method ?? 'GET').toUpperCase())) {
    // undici 接受 Node Readable 作 body（duplex: 'half' 必填）。
    init.body = req as unknown as BodyInit
    ;(init as { duplex?: string }).duplex = 'half'
  }
  return new Request(url, init)
}

/** 把 WHATWG Response 写回 Node res，并在关闭前 drain 记账任务。 */
async function writeWebResponse(
  response: Response,
  res: ServerResponse,
  ctx: FcContext,
): Promise<void> {
  const headers: Record<string, string | string[]> = {}
  response.headers.forEach((value, key) => {
    const prev = headers[key]
    if (prev === undefined) headers[key] = value
    else if (Array.isArray(prev)) prev.push(value)
    else headers[key] = [prev, value]
  })
  const setCookie = response.headers.getSetCookie()
  if (setCookie.length > 0) headers['set-cookie'] = setCookie
  res.writeHead(response.status, headers)

  if (response.body === null) {
    await ctx.drain()
    res.end()
    return
  }
  const stream = Readable.fromWeb(response.body as unknown as Parameters<typeof Readable.fromWeb>[0])
  await new Promise<void>((resolve) => {
    let done = false
    const finish = async (): Promise<void> => {
      if (done) return
      done = true
      await ctx.drain()
      if (!res.writableEnded) res.end()
      resolve()
    }
    stream.on('data', (chunk: Buffer) => {
      if (!res.write(chunk)) stream.pause()
    })
    res.on('drain', () => stream.resume())
    stream.on('end', () => void finish())
    stream.on('error', () => void finish())
    res.on('error', () => void finish())
  })
}

/** 建一个 HTTP 服务器（不直接监听，监听由入口 `src/fc/handler.ts` 做）。 */
export function createHttpServer(env: Env): ReturnType<typeof createServer> {
  const server = createServer((req, res) => {
    void (async (): Promise<void> => {
      const ctx = new FcContext()
      const abort = new AbortController()
      // 客户端断开 → 中止本次处理（上游 fetch 会跟着停，不再记成账号失败）。
      res.on('close', () => {
        if (!res.writableEnded) abort.abort()
      })
      try {
        const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
        // 静态站（工作台 / 旧面板）先处理，不进网关逻辑。
        if (await serveStatic(pathname, res)) return
        // nginx 同款：网关 API 一律由服务端补上主密钥，客户端带的 Authorization 直接覆盖。
        // ECS 上 nginx 就是无条件覆盖这个头，别的软件 Key 栏随便填个字串也能调通。
        if (API_PREFIX.test(pathname) && env.API_KEY) {
          req.headers['authorization'] = `Bearer ${env.API_KEY}`
        }
        // QQ 表情包：网关自己托管，直接读盘返回，不进业务 handle。
        const request = toWebRequest(req, abort.signal)
        const response = await handle(request, env, ctx)
        await writeWebResponse(response, res, ctx)
      } catch (error) {
        // handle() 内部已兜住一切；这里只防桥接层本身的异常（如 body 流错误）。
        console.error('[fc] 桥接层异常：', error instanceof Error ? error.message : String(error))
        await ctx.drain().catch(() => {})
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        if (!res.writableEnded) res.end(JSON.stringify({ error: { message: '服务内部错误', type: 'internal_error' } }))
      }
    })()
  })
  return server
}
