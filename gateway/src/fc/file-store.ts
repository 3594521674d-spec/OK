/**
 * 文件行存储：`RowStore` 的 JSON 文件实现（GitHub Actions / 本地用，不连阿里云）。
 *
 * ## 为什么要这个实现
 *
 * 网关在 FC 上用 Table Store（`tablestore.ts`），在 Actions 里没有 Table Store。
 * 这个实现把整库存在一个 JSON 文件里（`data/store.json`，随仓库走），
 * 接口与 `InMemoryRowStore` / `TableStoreRowStore` 完全一致
 * （同样的 `version` CAS 语义、同样的主键排序），上层代码不用改。
 *
 * ## 文件格式
 *
 * ```json
 * {
 *   "accounts": { "<pkKey>": { "pk": {...}, "attrs": {...} }, ... },
 *   "credentials": { ... },
 *   ...
 * }
 * ```
 * `pkKey` 与 `store.ts` 的 `pkKey()` 一致：主键按列名排序后 `k=v` 用 `|` 连接。
 * 每次 `put` / `delete` 后整文件原子写回（写临时文件再 rename），
 * 表都很小（账号个位数、kv 数十行），全量写回成本可忽略。
 *
 * ## 启用方式
 *
 * `FC_STORE=file` + `FC_STORE_FILE=<路径>`（默认 `./data/store.json`）。
 * 文件不存在时从空库起步（`ensureTables` 会建空文件）。
 * 从 Table Store 导出的种子数据见 `scripts/export-tablestore.mjs`
 * （用法见 `gateway/README.md`），导出的就是这个格式，直接放过去就能用。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { CasConflictError, type Row, type RowStore, type RowValue, type TableDef } from './store.js'

type Tables = Map<string, Map<string, Row>>

function pkKey(pk: Record<string, RowValue>): string {
  return Object.keys(pk)
    .sort()
    .map((k) => `${k}=${String(pk[k])}`)
    .join('|')
}

function loadFromDisk(file: string): Tables {
  const tables: Tables = new Map()
  if (!existsSync(file)) return tables
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, Record<string, Row>>
  for (const [table, rows] of Object.entries(raw)) {
    const m = new Map<string, Row>()
    for (const [key, row] of Object.entries(rows)) m.set(key, row)
    tables.set(table, m)
  }
  return tables
}

export class FileRowStore implements RowStore {
  private tables: Tables
  private file: string

  constructor(file: string) {
    this.file = file
    this.tables = loadFromDisk(file)
  }

  private table(name: string): Map<string, Row> {
    let t = this.tables.get(name)
    if (t === undefined) {
      t = new Map()
      this.tables.set(name, t)
    }
    return t
  }

  /** 整库原子写回（临时文件 + rename，写一半崩了也不会损坏原文件）。 */
  private persist(): void {
    const out: Record<string, Record<string, Row>> = {}
    for (const [name, rows] of this.tables) {
      out[name] = Object.fromEntries(rows)
    }
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(out, null, 2))
    renameSync(tmp, this.file)
  }

  async get(table: string, pk: Record<string, RowValue>): Promise<Row | undefined> {
    const row = this.table(table).get(pkKey(pk))
    return row === undefined ? undefined : { pk: { ...row.pk }, attrs: { ...row.attrs } }
  }

  async put(
    table: string,
    pk: Record<string, RowValue>,
    attrs: Record<string, RowValue>,
    opts?: { expectedVersion?: number; expectNotExist?: boolean },
  ): Promise<void> {
    const t = this.table(table)
    const key = pkKey(pk)
    const existing = t.get(key)
    if (opts?.expectNotExist === true) {
      if (existing !== undefined) throw new CasConflictError(table, pk)
      t.set(key, { pk: { ...pk }, attrs: { ...attrs, version: 1 } })
      this.persist()
      return
    }
    if (opts?.expectedVersion !== undefined) {
      const current = existing === undefined ? 0 : Number(existing.attrs['version'] ?? 0)
      if (current !== opts.expectedVersion) throw new CasConflictError(table, pk)
      t.set(key, { pk: { ...pk }, attrs: { ...attrs, version: opts.expectedVersion + 1 } })
      this.persist()
      return
    }
    const next = existing === undefined ? 1 : Number(existing.attrs['version'] ?? 0) + 1
    t.set(key, { pk: { ...pk }, attrs: { ...attrs, version: next } })
    this.persist()
  }

  async delete(table: string, pk: Record<string, RowValue>): Promise<void> {
    this.table(table).delete(pkKey(pk))
    this.persist()
  }

  async scan(table: string, pkPrefix: Record<string, RowValue>): Promise<Row[]> {
    const out: Row[] = []
    for (const row of this.table(table).values()) {
      let match = true
      for (const [k, v] of Object.entries(pkPrefix)) {
        if (row.pk[k] !== v) {
          match = false
          break
        }
      }
      if (match) out.push({ pk: { ...row.pk }, attrs: { ...row.attrs } })
    }
    out.sort((a, b) => pkKey(a.pk).localeCompare(pkKey(b.pk)))
    return out
  }

  async ensureTables(_defs: TableDef[]): Promise<void> {
    // 文件不存在时建一个空库文件（目录不存在也一并建）；已存在则不动。
    if (!existsSync(this.file)) this.persist()
  }
}
