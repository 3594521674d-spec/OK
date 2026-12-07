/**
 * 行存储抽象：Table Store 的最小接口 + 内存实现（单测 / 本地冒烟用）。
 *
 * ## 为什么只要这四个方法
 *
 * 网关的状态读写全部是「按键取整行、改完写回整行、按主键前缀列出」三种形态
 * （见 fc-port-plan.md §2.2：整行 JSON + version 列做乐观锁）。
 * 不需要 SQL、不需要跨行事务、不需要二级索引 —— 账号规模是个位数。
 *
 * ## version 列的约定
 *
 * 每行都有一个 INTEGER 属性列 `version`（从 1 开始，每次成功写 +1）。
 * `put` 带 `expectedVersion` 时做条件更新（行不存在或 version 不符 → 抛
 * {@link CasConflictError}）；不带时无条件覆盖（只用于冷数据与首写）。
 * InMemory 与 Table Store 两个实现必须实现**完全相同的条件语义**，
 * 否则 CAS 重试逻辑的单测是空断言（plan §9 第 10 条）。
 */

export type RowValue = string | number

export interface Row {
  pk: Record<string, RowValue>
  attrs: Record<string, RowValue>
}

export class CasConflictError extends Error {
  constructor(table: string, pk: Record<string, RowValue>) {
    super(`CAS 冲突：${table} ${JSON.stringify(pk)} 已被别的写者先改`)
    this.name = 'CasConflictError'
  }
}

/** 建表定义（Table Store 用；内存实现忽略）。 */
export interface TableDef {
  name: string
  /** 主键列，按顺序：[列名, 'STRING' | 'INTEGER']。 */
  pk: Array<[string, 'STRING' | 'INTEGER']>
}

export const TABLE_DEFS: TableDef[] = [
  { name: 'accounts', pk: [['realm', 'STRING'], ['uid', 'STRING']] },
  { name: 'credentials', pk: [['uid', 'STRING']] },
  { name: 'login_sessions', pk: [['state', 'STRING']] },
  { name: 'sessions', pk: [['key', 'STRING']] },
  { name: 'task_runs', pk: [['uid', 'STRING']] },
  { name: 'kv', pk: [['key', 'STRING']] },
]

export interface RowStore {
  /** 取一行；不存在返回 undefined。 */
  get(table: string, pk: Record<string, RowValue>): Promise<Row | undefined>
  /**
   * 写一行（整行覆盖写，含 version 列）。
   *
   * - `expectedVersion` 未传：无条件写（新行 version 置 1；旧行 version +1）。
   * - `expectedVersion` 已传：仅当行存在且当前 version 等于它时才写，
   *   成功后 version +1；否则抛 {@link CasConflictError}。
   * - `expectNotExist` 为 true：仅当行不存在时才写（新行 version 置 1）。
   */
  put(
    table: string,
    pk: Record<string, RowValue>,
    attrs: Record<string, RowValue>,
    opts?: { expectedVersion?: number; expectNotExist?: boolean },
  ): Promise<void>
  /** 删一行；不存在也算成功。 */
  delete(table: string, pk: Record<string, RowValue>): Promise<void>
  /**
   * 按主键前缀列出所有行（GetRange）。
   * `pkPrefix` 为空对象时扫全表 —— 表都很小（账号个位数、kv 数十行），
   * 不需要二级索引（plan §4.2）。
   */
  scan(table: string, pkPrefix: Record<string, RowValue>): Promise<Row[]>
  /** 幂等建表（Table Store 用；内存实现是空操作）。 */
  ensureTables?(defs: TableDef[]): Promise<void>
}

function pkKey(pk: Record<string, RowValue>): string {
  return Object.keys(pk)
    .sort()
    .map((k) => `${k}=${String(pk[k])}`)
    .join('|')
}

/** 内存实现：与 Table Store 完全相同的条件语义，供单测与本地冒烟。 */
export class InMemoryRowStore implements RowStore {
  private tables = new Map<string, Map<string, Row>>()

  private table(name: string): Map<string, Row> {
    let t = this.tables.get(name)
    if (t === undefined) {
      t = new Map()
      this.tables.set(name, t)
    }
    return t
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
      return
    }
    if (opts?.expectedVersion !== undefined) {
      const current = existing === undefined ? 0 : Number(existing.attrs['version'] ?? 0)
      if (current !== opts.expectedVersion) throw new CasConflictError(table, pk)
      t.set(key, { pk: { ...pk }, attrs: { ...attrs, version: opts.expectedVersion + 1 } })
      return
    }
    const next = existing === undefined ? 1 : Number(existing.attrs['version'] ?? 0) + 1
    t.set(key, { pk: { ...pk }, attrs: { ...attrs, version: next } })
  }

  async delete(table: string, pk: Record<string, RowValue>): Promise<void> {
    this.table(table).delete(pkKey(pk))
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
    // 主键顺序排列，保持结果稳定（与 Table Store GetRange 的顺序一致）。
    out.sort((a, b) => pkKey(a.pk).localeCompare(pkKey(b.pk)))
    return out
  }

  async ensureTables(): Promise<void> {
    // 内存表无需建表。
  }
}

/** 读一行里的 version（缺失按 0 计，即“行不存在或旧数据”）。 */
export function rowVersion(row: Row | undefined): number {
  if (row === undefined) return 0
  const v = row.attrs['version']
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}
