/**
 * 上游代理轮换（pj.18、pj.19）——纯 Node 内置模块实现，零新依赖。
 *
 * ## 为什么不用 undici 的 ProxyAgent
 *
 * 2026-11-24 实测：npm 的 undici 6.29.1 的 `ProxyAgent` + `setGlobalDispatcher`
 * 在 Node 20.19.5（内置 undici 6.21.2）上确实能驱动内置 fetch 轮换，
 * 但那条路要新增运行时依赖（进部署包、占 4MB zip 预算、冷启动变重），
 * 且依赖的 `undici` npm 包版本要与 FC 的 Node 20 内置 undici
 * 长期保持分发接口兼容 —— 风险收益不成正比。
 * 故这里只用 Node 内置模块（`net` / `tls` / `http` / `zlib`）自己做：
 *
 * - `https://` 目标：向代理发 `CONNECT host:443` 建隧道，
 *   再由 `https.request` 在隧道上做 TLS 握手（SNI 用目标域名）并发 HTTP/1.1；
 * - `http://` 目标：同样先 `CONNECT` 建隧道（与 undici `ProxyAgent` 的
 *   默认行为一致），隧道里发源形式的 HTTP/1.1 请求；
 *   不走「不建隧道、直接发绝对形式」那条路 —— 统一成一种形态，
 *   代理侧只需要实现 CONNECT 就够了；
 *
 * ⚠️ TLS 必须由 `https.request` 自己做，不能先 `tls.connect` 握手好
 * 再把 TLSSocket 交给 `http.request` —— 实测后者会被服务端挂断
 *（`socket hang up`，见 `tests/fingerprint-ratelimit.test.ts` 的
 * https 用例与复现记录；裸写请求到 TLSSocket 是通的，
 * 问题在 `http.request` + 已握手 TLSSocket 的组合）。
 * - 每个请求建一条新隧道（`Connection: close`），**严格每请求换出口**
 *   —— 比连接池复用更贴合 pj.19「每请求换一次出口」；
 *   代价是每次多一次 TCP+TLS 握手（上游调用频率低，可接受）。
 *
 * ## 接入点
 *
 * 冷启动时（`src/fc/handler.ts` 的 `createEnv`）若配了 `UPSTREAM_PROXIES`
 * 就把 `globalThis.fetch` 换成这里的包装版；**没配代理时一行代码都不动，
 * 行为和现在一模一样**。包装版只接管它能处理的调用形态，
 * 其余的（`FormData` / 流式 body 等）原样交给原始 fetch（直连，不走代理），
 * 见 `createProxiedFetch` 的说明。
 *
 * ## 明确不做的事
 *
 * - 不做 TLS 指纹模拟：隧道上的 TLS 握手是 Node 默认参数
 *   （ciphers/ALPN/minVersion 可调，但 ClientHello 扩展顺序、
 *   GREASE 这些 JA3 要素改不了，见汇报里的 curl_cffi 结论）；
 * - 不做 HTTP/2：隧道上只跑 HTTP/1.1（上游 API 都是 HTTP/1.1 友好）；
 * - 不做连接池：每请求新隧道，换出口是严格的，但握手开销换不回来。
 */

import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import { Readable } from 'node:stream'
import zlib from 'node:zlib'

/** 一条代理（解析后的形态；`auth` 是 `user:pass`，发 `Proxy-Authorization` 用）。 */
export interface ProxyEntry {
  /** 原始 URL（脱敏展示用 `maskProxyUrl`，不要直接打日志）。 */
  url: string
  /** 代理协议：`http:` 或 `https:`（代理自身是否 TLS）。 */
  protocol: string
  /** 代理主机名。 */
  host: string
  /** 代理端口。 */
  port: number
  /** `user:pass`（URL 里带 userinfo 时才有）。 */
  auth?: string
}

/**
 * 解析代理列表（环境变量 `UPSTREAM_PROXIES`，逗号分隔）。
 *
 * - 空串/未设置 → `[]`（= 默认关闭）；
 * - 非法条目（解析失败、协议不是 http/https、没主机名）直接跳过，
 *   不抛错（配错一个代理不该把整个网关启动拦住）；
 * - 完全相同的 URL 去重。
 */
export function parseProxyList(raw: string | undefined): ProxyEntry[] {
  if (raw === undefined || raw.trim() === '') return []
  const out: ProxyEntry[] = []
  const seen = new Set<string>()
  for (const piece of raw.split(',')) {
    const trimmed = piece.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      continue
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
    if (parsed.hostname === '') continue
    const port =
      parsed.port !== ''
        ? Number(parsed.port)
        : parsed.protocol === 'https:'
          ? 443
          : 80
    if (!Number.isInteger(port) || port <= 0 || port > 65535) continue
    const auth =
      parsed.username !== ''
        ? `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`
        : undefined
    out.push({ url: trimmed, protocol: parsed.protocol, host: parsed.hostname, port, ...(auth !== undefined ? { auth } : {}) })
  }
  return out
}

/** 脱敏展示一条代理（去掉 userinfo，只留 `协议://host:port`；非法 URL 返回占位）。 */
export function maskProxyUrl(raw: string): string {
  try {
    const parsed = new URL(raw)
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return '(invalid proxy url)'
  }
}

/** 建隧道超时（毫秒）：只管 CONNECT + TLS 握手这一段，不管整段请求。 */
export const PROXY_CONNECT_TIMEOUT_MS = 30_000

/** 一次 CONNECT 响应最多读这么多字节（响应头不可能比这大，再大就是代理在发别的东西）。 */
const CONNECT_HEAD_MAX_BYTES = 64 * 1024

function isIp(host: string): boolean {
  return net.isIP(host) !== 0
}

/**
 * 经代理连到目标（`CONNECT` 隧道 + 可选 TLS）。
 *
 * - `secure = true`：CONNECT 成功后在隧道上做 TLS 握手（SNI 用目标域名，
 *   目标是 IP 时不发 SNI），返回 `tls.TLSSocket`；
 * - `secure = false`：只建 CONNECT 隧道，返回裸 socket（给 `http://` 目标用；
 *   注意：裸 socket 只在代理本身可信时才安全，`http://` 目标本来就是明文）。
 *
 * ⚠️ `head` 处理：CONNECT 响应头读完后若 socket 里已多出字节
 *（代理把 TLS ServerHello 的开头一起推过来了），必须 `socket.unshift(head)`
 * 推回去，否则 TLS 握手会丢第一个包。
 *
 * ⚠️ `secure: true` 这条路只给底层单测直接用（验证隧道 + TLS 握手本身）；
 * `singleProxiedRequest` 发请求时传 `secure: false`、把 TLS 交给
 * `https.request`（见模块头注释）。
 */
export function connectViaProxy(
  proxy: ProxyEntry,
  targetHost: string,
  targetPort: number,
  options: {
    secure: boolean
    /** TLS 选项（默认走 Node 默认验证；单测传 `rejectUnauthorized: false`）。 */
    tlsOptions?: tls.ConnectionOptions
    /** 取消信号（CONNECT 阶段）。 */
    signal?: AbortSignal
    /** 建隧道超时（毫秒）。 */
    timeoutMs?: number
  },
): Promise<net.Socket | tls.TLSSocket> {
  const timeoutMs = options.timeoutMs ?? PROXY_CONNECT_TIMEOUT_MS
  return new Promise<net.Socket | tls.TLSSocket>((resolve, reject) => {
    let settled = false
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(error)
    }
    const socket = net.connect(proxy.port, proxy.host)
    const timer = setTimeout(() => {
      fail(new Error(`proxy connect timeout (${timeoutMs}ms)：${maskProxyUrl(proxy.url)}`))
    }, timeoutMs)
    timer.unref()
    if (options.signal !== undefined) {
      if (options.signal.aborted) {
        clearTimeout(timer)
        socket.destroy()
        reject(options.signal.reason instanceof Error ? options.signal.reason : new Error('aborted'))
        return
      }
      options.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer)
          fail(options.signal?.reason instanceof Error ? options.signal.reason : new Error('aborted'))
        },
        { once: true },
      )
    }
    socket.once('error', (error) => {
      clearTimeout(timer)
      fail(error)
    })
    socket.once('connect', () => {
      const lines = [
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
        `Host: ${targetHost}:${targetPort}`,
      ]
      if (proxy.auth !== undefined) {
        lines.push(`Proxy-Authorization: Basic ${Buffer.from(proxy.auth).toString('base64')}`)
      }
      lines.push('', '')
      socket.write(lines.join('\r\n'))
    })
    let buf = Buffer.alloc(0)
    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk])
      if (buf.length > CONNECT_HEAD_MAX_BYTES) {
        socket.off('data', onData)
        clearTimeout(timer)
        fail(new Error(`proxy CONNECT 响应头过大（>${CONNECT_HEAD_MAX_BYTES} 字节）：${maskProxyUrl(proxy.url)}`))
        return
      }
      const end = buf.indexOf('\r\n\r\n')
      if (end < 0) return
      socket.off('data', onData)
      clearTimeout(timer)
      const head = buf.subarray(0, end).toString('ascii')
      const rest = buf.subarray(end + 4)
      const statusLine = head.split('\r\n')[0] ?? ''
      const status = Number(statusLine.split(' ')[1] ?? '')
      if (status !== 200) {
        fail(new Error(`proxy CONNECT 被拒（HTTP ${status || '???'}）：${maskProxyUrl(proxy.url)}`))
        return
      }
      if (rest.length > 0) socket.unshift(rest)
      if (!options.secure) {
        settled = true
        resolve(socket)
        return
      }
      const secureSocket = tls.connect({
        socket,
        // 目标是 IP 时不发 SNI（Node 对 IP 的 servername 会直接报错）。
        ...(isIp(targetHost) ? {} : { servername: targetHost }),
        ALPNProtocols: ['http/1.1'],
        ...options.tlsOptions,
      })
      secureSocket.once('error', (error) => {
        fail(error)
      })
      secureSocket.once('secureConnect', () => {
        if (settled) return
        settled = true
        resolve(secureSocket)
      })
    }
    socket.on('data', onData)
  })
}

/** fetch 不暴露的逐跳头（代理响应里有也不透给调用方，与 undici 的 fetch 同款处理）。 */
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/** `Response` 要求 reason-phrase 只含这些字符，其余的先剥掉。 */
function sanitizeStatusText(text: string): string {
  const cleaned = [...text].filter((ch) => {
    const code = ch.codePointAt(0) ?? 0
    return code === 0x09 || code === 0x20 || (code >= 0x21 && code <= 0x7e) || code >= 0x80
  })
  return cleaned.join('')
}

function toBodyBuffer(body: unknown): Buffer | undefined {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8')
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  }
  return undefined
}

/** 该 body 形态包装版处理不了 → 交回原始 fetch 直连（见 `createProxiedFetch`）。 */
function isUnsupportedBody(body: unknown): boolean {
  if (body === undefined || body === null) return false
  if (typeof body === 'string') return false
  if (body instanceof URLSearchParams) return false
  if (body instanceof ArrayBuffer) return false
  if (ArrayBuffer.isView(body)) return false
  return true
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
/** 最多跟 20 跳（与 fetch 规范一致）。 */
export const PROXY_MAX_REDIRECTS = 20

interface ProxiedRequest {
  url: URL
  method: string
  headers: Headers
  body?: Buffer
  signal?: AbortSignal
  redirect: RequestRedirect
}

/**
 * 经指定代理发一次 HTTP/1.1 请求（不跟重定向；返回原始 `IncomingMessage` 与 socket）。
 *
 * - 隧道只建 CONNECT（`secure: false`）；`https://` 目标的 TLS 握手
 *   由 `https.request` 在隧道上自己做（见模块头注释：先握手再交
 *   `http.request` 会被挂断）；
 * - `http://` 目标走 `http.request`。
 *
 * ⚠️ socket 的生死归调用方：拿到响应后要么消费完 body 再 `socket.destroy()`，
 * 要么中途 `socket.destroy()` —— 不能只丢不管（FC 实例常驻，泄漏会越积越多）。
 */
async function singleProxiedRequest(
  proxy: ProxyEntry,
  req: ProxiedRequest,
  tlsOptions?: tls.ConnectionOptions,
): Promise<{ message: http.IncomingMessage; socket: net.Socket | tls.TLSSocket }> {
  const secure = req.url.protocol === 'https:'
  const targetPort =
    req.url.port !== '' ? Number(req.url.port) : secure ? 443 : 80
  const socket = await connectViaProxy(proxy, req.url.hostname, targetPort, {
    secure: false,
    ...(req.signal !== undefined ? { signal: req.signal } : {}),
  })
  const outHeaders: Record<string, string | string[]> = {}
  req.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'host') return
    if (key.toLowerCase() === 'content-length' && req.body === undefined) return
    outHeaders[key] = value
  })
  // 每请求新隧道：显式 `Connection: close`，不复用（严格每请求换出口）。
  outHeaders['connection'] = 'close'
  const requestOptions: https.RequestOptions = {
    host: req.url.hostname,
    port: targetPort,
    method: req.method,
    // ⚠️ 不管 http 还是 https 目标，这里都在 CONNECT 隧道里 ——
    // 请求行一律用源形式（`GET /path`），绝对形式只用于「不建隧道、
    // 直接向代理发请求」的那种转发，本模块不用那条路。
    path: `${req.url.pathname}${req.url.search}`,
    headers: outHeaders,
    agent: false,
    createConnection: () => socket,
    // https 目标：TLS 由 https.request 在隧道上做（SNI 用目标域名，IP 时不发）。
    ...(secure
      ? {
          ...(isIp(req.url.hostname) ? {} : { servername: req.url.hostname }),
          ALPNProtocols: ['http/1.1'],
          ...tlsOptions,
        }
      : {}),
  }
  const requestFn = secure ? https.request : http.request
  return await new Promise<{ message: http.IncomingMessage; socket: net.Socket | tls.TLSSocket }>(
    (resolve, reject) => {
      const clientReq = requestFn(requestOptions, (message) => {
        resolve({ message, socket })
      })
      clientReq.once('error', (error) => {
        socket.destroy()
        reject(error)
      })
      if (req.signal !== undefined) {
        if (req.signal.aborted) {
          socket.destroy()
          clientReq.destroy(
            req.signal.reason instanceof Error ? req.signal.reason : new Error('aborted'),
          )
          reject(req.signal.reason instanceof Error ? req.signal.reason : new Error('aborted'))
          return
        }
        req.signal.addEventListener(
          'abort',
          () => {
            socket.destroy()
            clientReq.destroy(
              req.signal?.reason instanceof Error ? req.signal.reason : new Error('aborted'),
            )
          },
          { once: true },
        )
      }
      if (req.body !== undefined) clientReq.end(req.body)
      else clientReq.end()
    },
  )
}

/**
 * 把 `IncomingMessage` 的 body 转成 Web `ReadableStream`（供 `Response` 用）。
 *
 * - `content-encoding` 是 gzip/deflate/br 时先经 zlib 解压，
 *   并把 `content-encoding` / `content-length` 从暴露的头里去掉
 *   （解压后长度变了，留着会误导调用方；fetch 本身也这么处理）；
 * - body 读完（`end`）或出错时销毁 socket（隧道不复用）。
 */
function toWebBody(
  message: http.IncomingMessage,
  socket: net.Socket | tls.TLSSocket,
): { stream: ReadableStream<Uint8Array>; headers: Headers } {
  const rawEncoding = message.headers['content-encoding']
  const encoding =
    typeof rawEncoding === 'string' ? rawEncoding.trim().toLowerCase() : ''
  let bodyStream: Readable = message
  if (encoding === 'gzip') bodyStream = message.pipe(zlib.createGunzip())
  else if (encoding === 'deflate') bodyStream = message.pipe(zlib.createInflate())
  else if (encoding === 'br') bodyStream = message.pipe(zlib.createBrotliDecompress())
  const headers = new Headers()
  for (const [key, value] of Object.entries(message.headers)) {
    const lower = key.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(lower)) continue
    if (
      encoding !== '' &&
      encoding !== 'identity' &&
      (lower === 'content-encoding' || lower === 'content-length')
    ) {
      continue
    }
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item)
    } else {
      headers.append(key, value)
    }
  }
  const stream = Readable.toWeb(bodyStream) as ReadableStream<Uint8Array>
  const cleanup = (): void => {
    socket.destroy()
  }
  bodyStream.once('end', cleanup)
  bodyStream.once('error', cleanup)
  bodyStream.once('close', cleanup)
  return { stream, headers }
}

/**
 * 造一个「走代理轮换」的 fetch。
 *
 * - 每次调用按顺序取下一个代理（严格每请求轮换；重定向的每一跳也重新取）；
 * - 支持 `string | URL | Request` 输入、字符串/`URLSearchParams`/`ArrayBuffer`/
 *   TypedArray body、`redirect: follow/manual/error`、AbortSignal；
 * - **不支持就回落**：`FormData` / `Blob` / 流式 body 这类包装版编不出来的
 *   body，一律交回原始 fetch 直连（请求仍会成功，只是不走代理；
 *   网关现有调用点没有这类 body，见汇报）。
 * - `GET`/`HEAD` 带 body 时与 fetch 一样抛 `TypeError`。
 *
 * ⚠️ `tlsOptions` 只给单测传（自签名证书）；生产不传，走 Node 默认验证。
 */
export function createProxiedFetch(
  proxies: readonly ProxyEntry[],
  originalFetch: typeof fetch,
  tlsOptions?: tls.ConnectionOptions,
): typeof fetch {
  if (proxies.length === 0) return originalFetch
  let index = 0
  const nextProxy = (): ProxyEntry => {
    const proxy = proxies[index % proxies.length] as ProxyEntry
    index += 1
    return proxy
  }

  const proxiedFetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    // Request 输入：拆出来再走同一条路（init 优先）。
    let url: URL
    let method: string
    let headers: Headers
    let body: unknown
    let signal: AbortSignal | undefined
    let redirect: RequestRedirect
    if (typeof input === 'string' || input instanceof URL) {
      try {
        url = new URL(input)
      } catch {
        return await originalFetch(input, init)
      }
      method = (init?.method ?? 'GET').toUpperCase()
      headers = new Headers(init?.headers)
      body = init?.body
      signal = init?.signal ?? undefined
      redirect = init?.redirect ?? 'follow'
    } else if (input instanceof Request) {
      url = new URL(input.url)
      method = (init?.method ?? input.method).toUpperCase()
      headers = new Headers(init?.headers ?? input.headers)
      body = init?.body ?? (input.body !== null ? await input.text().catch(() => undefined) : undefined)
      signal = init?.signal ?? input.signal ?? undefined
      redirect = init?.redirect ?? input.redirect
    } else {
      return await originalFetch(input as unknown as string, init)
    }

    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return await originalFetch(input as unknown as string, init)
    }
    if ((method === 'GET' || method === 'HEAD') && body !== undefined && body !== null) {
      throw new TypeError('fetch failed: Request with GET/HEAD method cannot have body')
    }
    if (isUnsupportedBody(body)) {
      // 包装版编不出来的 body：回落直连（不静默失败，请求仍会成功）。
      return await originalFetch(input as unknown as string, init)
    }
    const bodyBuffer = toBodyBuffer(body)
    if (signal !== undefined && signal.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('aborted')
    }

    let currentUrl = url
    let currentMethod = method
    let currentHeaders = headers
    let currentBody = bodyBuffer
    let redirected = false
    for (let hop = 0; hop <= PROXY_MAX_REDIRECTS; hop += 1) {
      const proxy = nextProxy()
      let result: { message: http.IncomingMessage; socket: net.Socket | tls.TLSSocket }
      try {
        result = await singleProxiedRequest(
          proxy,
          {
            url: currentUrl,
            method: currentMethod,
            headers: currentHeaders,
            ...(currentBody !== undefined ? { body: currentBody } : {}),
            ...(signal !== undefined ? { signal } : {}),
            redirect,
          },
          tlsOptions,
        )
      } catch (error) {
        throw Object.assign(new TypeError('fetch failed'), {
          cause: error instanceof Error ? error : new Error(String(error)),
        })
      }
      const { message, socket } = result
      const status = message.statusCode ?? 0
      const location = message.headers['location']
      if (
        redirect === 'follow' &&
        REDIRECT_STATUSES.has(status) &&
        typeof location === 'string' &&
        location !== ''
      ) {
        message.destroy()
        socket.destroy()
        if (hop >= PROXY_MAX_REDIRECTS) {
          throw new TypeError('fetch failed: too many redirects')
        }
        const nextUrl = new URL(location, currentUrl)
        if (
          status === 303 ||
          ((status === 301 || status === 302) && currentMethod === 'POST')
        ) {
          currentMethod = 'GET'
          currentBody = undefined
          const nextHeaders = new Headers()
          currentHeaders.forEach((value, key) => {
            const lower = key.toLowerCase()
            if (lower === 'content-length' || lower === 'content-type' || lower === 'content-encoding') return
            nextHeaders.append(key, value)
          })
          currentHeaders = nextHeaders
        }
        currentUrl = nextUrl
        redirected = true
        continue
      }
      if (redirect === 'error' && REDIRECT_STATUSES.has(status)) {
        message.destroy()
        socket.destroy()
        throw new TypeError('fetch failed: redirect is not allowed')
      }
      const { stream, headers: responseHeaders } = toWebBody(message, socket)
      const response = new Response(stream, {
        status,
        statusText: sanitizeStatusText(message.statusMessage ?? ''),
        headers: responseHeaders,
      })
      // `Response` 构造器不接受 url/redirected；实例属性可改写，补成 fetch 的样子。
      Object.defineProperty(response, 'url', { value: currentUrl.toString(), configurable: true })
      Object.defineProperty(response, 'redirected', { value: redirected, configurable: true })
      return response
    }
    // 循环只会因重定向超限抛错才退出，这里是防御性兜底。
    throw new TypeError('fetch failed: too many redirects')
  }) as typeof fetch
  return proxiedFetch
}

/** 代理轮换安装结果。 */
export interface ProxyInstallResult {
  installed: boolean
  /** 出口数（0 = 未启用）。 */
  count: number
  /** 脱敏后的出口地址（`协议://host:port`，不含账号密码）。 */
  hosts: string[]
  /** 安装失败时才有。 */
  error?: string
}

let installedProxies: ProxyEntry[] | undefined

/** 当前代理轮换状态（没装过返回未启用）。 */
export function getProxyStatus(): ProxyInstallResult {
  if (installedProxies === undefined) return { installed: false, count: 0, hosts: [] }
  return {
    installed: true,
    count: installedProxies.length,
    hosts: installedProxies.map((p) => maskProxyUrl(p.url)),
  }
}

/**
 * 安装上游代理轮换（冷启动时调一次）。
 *
 * - 空列表 → 什么都不做（返回未启用；`globalThis.fetch` 原样不动）；
 * - 已装过 → 直接返回当前状态（重复调不重复包 fetch）；
 * - 安装失败（理论上只有 fetch 替换本身抛错）→ 返回失败，
 *   网关继续直连，不拦启动。
 */
export function installProxyRotation(proxies: readonly ProxyEntry[]): ProxyInstallResult {
  if (installedProxies !== undefined) return getProxyStatus()
  if (proxies.length === 0) return { installed: false, count: 0, hosts: [] }
  try {
    globalThis.fetch = createProxiedFetch(proxies, globalThis.fetch)
    installedProxies = [...proxies]
    return getProxyStatus()
  } catch (error) {
    return {
      installed: false,
      count: 0,
      hosts: [],
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
