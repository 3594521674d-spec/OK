#!/usr/bin/env node
/**
 * 把阿里云 Table Store 里网关的 6 张表原样导出成文件存储的 JSON（种子数据）。
 *
 * 用法：
 *   TABLESTORE_ENDPOINT=... TABLESTORE_INSTANCE=... \
 *   TABLESTORE_AK=... TABLESTORE_SK=... \
 *   node scripts/export-tablestore.mjs <输出路径>
 *
 * 输出格式（与 `src/fc/file-store.ts` 的文件格式一致）：
 *   { "<表名>": { "<pkKey>": { "pk": {...}, "attrs": {...} }, ... }, ... }
 * `pkKey` 与 `store.ts` 一致：主键按列名排序后 `k=v` 用 `|` 连接。
 *
 * 密文（credentials 表的 ciphertext）原样导出、不解密；跑起来时网关自己
 * 用环境变量里的 CREDENTIAL_KEY 解。
 * 本脚本只打印每张表的行数，不打印任何行内容（不碰密钥）。
 */

import TableStore from 'tablestore'
import { writeFileSync } from 'node:fs'
import https from 'node:https'
import tls from 'node:tls'
import net from 'node:net'

/**
 * 经本机 egress 代理的 CONNECT 隧道访问 TableStore。
 * tablestore SDK 不认代理环境变量、直连会被拦，故用自定义 https.Agent：
 * `createConnection` 必须在构造后赋值（构造选项里传不生效）。
 */
function tunnelAgent() {
  const agent = new https.Agent()
  agent.createConnection = (options, callback) => {
    const targetHost = options.host
    const targetPort = options.port || 443
    const proxyUrl = new URL(process.env['https_proxy'] || process.env['HTTPS_PROXY'] || '')
    const tunnel = net.connect(Number(proxyUrl.port || 3128), proxyUrl.hostname, () => {
      const user = decodeURIComponent(proxyUrl.username || '')
      const pass = decodeURIComponent(proxyUrl.password || '')
      const auth = user
        ? `Proxy-Authorization: Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}\r\n`
        : ''
      tunnel.write(
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${auth}\r\n`,
      )
    })
    let buf = Buffer.alloc(0)
    let done = false
    const fail = (e) => {
      if (done) return
      done = true
      callback(e)
      tunnel.destroy()
    }
    tunnel.on('error', fail)
    tunnel.on('data', (chunk) => {
      if (done) return
      buf = Buffer.concat([buf, chunk])
      const idx = buf.indexOf('\r\n\r\n')
      if (idx === -1) return
      const head = buf.subarray(0, idx).toString()
      if (!/^HTTP\/1\.1 200/.test(head)) {
        fail(new Error('proxy CONNECT failed: ' + head.split('\r\n')[0]))
        return
      }
      const rest = buf.subarray(idx + 4)
      if (rest.length > 0) tunnel.unshift(rest)
      tunnel.removeAllListeners('data')
      tunnel.removeAllListeners('error')
      const secure = tls.connect({
        socket: tunnel,
        servername: options.servername || targetHost,
        rejectUnauthorized: true,
      })
      secure.once('error', fail)
      secure.once('secureConnect', () => {
        if (done) return
        done = true
        callback(null, secure)
      })
    })
  }
  return agent
}

const TABLE_DEFS = [
  { name: 'accounts', pk: [['realm', 'STRING'], ['uid', 'STRING']] },
  { name: 'credentials', pk: [['uid', 'STRING']] },
  { name: 'login_sessions', pk: [['state', 'STRING']] },
  { name: 'sessions', pk: [['key', 'STRING']] },
  { name: 'task_runs', pk: [['uid', 'STRING']] },
  { name: 'kv', pk: [['key', 'STRING']] },
]

function isLong(value) {
  return (
    value !== null
    && typeof value === 'object'
    && 'toNumber' in value
    && typeof value.toNumber === 'function'
  )
}

function decodeValue(value) {
  if (isLong(value)) return value.toNumber()
  if (typeof value === 'string') return value
  if (typeof value === 'number') return value
  if (Buffer.isBuffer(value)) return value.toString('utf8')
  return String(value)
}

function pkKey(pk) {
  return Object.keys(pk)
    .sort()
    .map((k) => `${k}=${String(pk[k])}`)
    .join('|')
}

async function scanTable(client, def) {
  const pkCols = def.pk.map(([name]) => name)
  const start = pkCols.map((c) => ({ [c]: TableStore.INF_MIN }))
  const end = pkCols.map((c) => ({ [c]: TableStore.INF_MAX }))
  const rows = {}
  let inclusiveStartPrimaryKey = start
  for (;;) {
    const data = await client.getRange({
      tableName: def.name,
      direction: TableStore.Direction.FORWARD,
      maxVersions: 1,
      inclusiveStartPrimaryKey,
      exclusiveEndPrimaryKey: end,
      limit: 500,
    })
    for (const r of data.rows ?? []) {
      const pk = {}
      for (const p of r.primaryKey ?? []) pk[p.name] = decodeValue(p.value)
      const attrs = {}
      for (const a of r.attributes ?? []) attrs[a.columnName] = decodeValue(a.columnValue)
      rows[pkKey(pk)] = { pk, attrs }
    }
    const next = data.nextStartPrimaryKey
    if (next === undefined || next === null || next.length === 0) break
    inclusiveStartPrimaryKey = next.map((p) => ({ [p.name]: p.value }))
  }
  return rows
}

async function main() {
  const outPath = process.argv[2]
  if (!outPath) throw new Error('用法：node scripts/export-tablestore.mjs <输出路径>')
  const endpoint = (process.env['TABLESTORE_ENDPOINT'] ?? '').trim()
  const instancename = (process.env['TABLESTORE_INSTANCE'] ?? '').trim()
  const accessKeyId = (process.env['TABLESTORE_AK'] ?? '').trim()
  const accessKeySecret = (process.env['TABLESTORE_SK'] ?? '').trim()
  if (!endpoint || !instancename || !accessKeyId || !accessKeySecret) {
    throw new Error('缺少 TABLESTORE_ENDPOINT / TABLESTORE_INSTANCE / TABLESTORE_AK / TABLESTORE_SK')
  }
  const client = new TableStore.Client({
    accessKeyId,
    accessKeySecret,
    endpoint,
    instancename,
    httpOptions: { agent: tunnelAgent() },
  })
  const out = {}
  for (const def of TABLE_DEFS) {
    const rows = await scanTable(client, def)
    out[def.name] = rows
    console.log(`${def.name}: ${Object.keys(rows).length} 行`)
  }
  writeFileSync(outPath, JSON.stringify(out, null, 2))
  console.log(`已写 ${outPath}`)
}

await main()
