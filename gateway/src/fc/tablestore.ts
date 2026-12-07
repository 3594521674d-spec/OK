/**
 * Table Store 的 `RowStore` 实现（阿里云表格存储，`tablestore` npm 包 v5.x）。
 *
 * ## 映射关系（plan §2.3）
 *
 * - 每张逻辑表就是一张 Table Store 表，主键按 `TABLE_DEFS`；
 * - 每个属性列：STRING 列存 string，INTEGER 列存 `Long`（SDK 要求整数用 Long，
 *   否则会被当成 DOUBLE，`version` 的条件比较会永远不等）；
 * - `version` 列是 CAS 的条件列（`SingleColumnCondition(version, EQUAL)`），
 *   条件失败时 SDK 抛 `OTSConditionCheckFail`，这里转成 {@link CasConflictError}。
 *
 * ## 注意事项
 *
 * - `getRow`/`getRange` 返回的 INTEGER 列值是 `Long` 对象，用 `toNumber()` 还原；
 * - `getRange` 用 `nextStartPrimaryKey` 分页，直到取完；
 * - `maxVersions: 1`：每列只保留最新版本（建表时 `tableOptions.maxVersions: 1`
 *   同样设置，双保险）；
 * - 读不到行时 `getRow` 返回的 `row` 是空对象 `{}`（SDK 的 `_parseRowItem`
 *   对空行返回 `{}`，不是 `undefined`）——`get()` 要把它认成“不存在”；
 * - `getRange` 取完时 `nextStartPrimaryKey` 是 `null`（不是 `undefined`），
 *   空表时 `rows` 是 `[]`——`scan()` 必须同时处理 `null`/`undefined`，
 *   否则空表上 `null.length` 会抛 `Cannot read properties of null`。
 */
import TableStore from 'tablestore'
import {
  CasConflictError,
  type Row,
  type RowStore,
  type RowValue,
  type TableDef,
} from './store.js'

function isLong(value: unknown): value is { toNumber(): number } {
  return (
    value !== null
    && typeof value === 'object'
    && 'toNumber' in (value as Record<string, unknown>)
    && typeof (value as { toNumber?: unknown }).toNumber === 'function'
  )
}

/** SDK 返回的列值 → RowValue（Long 转 number，其余原样）。 */
function decodeValue(value: unknown): RowValue {
  if (isLong(value)) return value.toNumber()
  if (typeof value === 'string') return value
  if (typeof value === 'number') return value
  if (Buffer.isBuffer(value)) return value.toString('utf8')
  return String(value)
}

/** RowValue → SDK 入参值（整数用 Long，字符串原样）。 */
function encodeValue(value: RowValue): unknown {
  return typeof value === 'number' && Number.isInteger(value) ? TableStore.Long.fromNumber(value) : value
}

function encodePk(pk: Record<string, RowValue>): Array<Record<string, unknown>> {
  return Object.entries(pk).map(([k, v]) => ({ [k]: encodeValue(v) }))
}

function decodeRow(data: { primaryKey?: Array<{ name: string; value: unknown }>; attributes?: Array<{ columnName: string; columnValue: unknown }> }): Row {
  const pk: Record<string, RowValue> = {}
  for (const p of data.primaryKey ?? []) pk[p.name] = decodeValue(p.value)
  const attrs: Record<string, RowValue> = {}
  for (const a of data.attributes ?? []) attrs[a.columnName] = decodeValue(a.columnValue)
  return { pk, attrs }
}

function isConditionFail(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  const message = error instanceof Error ? error.message : ''
  return code === 'OTSConditionCheckFail' || message.includes('OTSConditionCheckFail') || message.includes('ConditionCheckFail')
}

export class TableStoreRowStore implements RowStore {
  private client: InstanceType<typeof TableStore.Client>
  /** 表名 → 主键列顺序（scan 拼 GetRange 边界用）。 */
  private pkOrder = new Map<string, string[]>()

  constructor(config: { accessKeyId: string; accessKeySecret: string; endpoint: string; instancename: string }) {
    this.client = new TableStore.Client({
      accessKeyId: config.accessKeyId,
      accessKeySecret: config.accessKeySecret,
      endpoint: config.endpoint,
      instancename: config.instancename,
    })
  }

  async get(table: string, pk: Record<string, RowValue>): Promise<Row | undefined> {
    const data = await this.client.getRow({
      tableName: table,
      primaryKey: encodePk(pk),
      maxVersions: 1,
    })
    const raw = data.row
    if (raw === undefined || raw === null) return undefined
    const row = decodeRow(raw)
    // SDK 对不存在的行返回空对象 {}（不是 undefined）：主键为空即视为不存在。
    // 不处理的话调用方会拿到 {pk:{}, attrs:{}} 的“幽灵行”，把不存在当成存在。
    if (Object.keys(row.pk).length === 0 && Object.keys(row.attrs).length === 0) return undefined
    return row
  }

  async put(
    table: string,
    pk: Record<string, RowValue>,
    attrs: Record<string, RowValue>,
    opts?: { expectedVersion?: number; expectNotExist?: boolean },
  ): Promise<void> {
    let condition: InstanceType<typeof TableStore.Condition>
    let nextVersion: number
    if (opts?.expectNotExist === true) {
      condition = new TableStore.Condition(TableStore.RowExistenceExpectation.EXPECT_NOT_EXIST, null)
      nextVersion = 1
    } else if (opts?.expectedVersion !== undefined) {
      condition = new TableStore.Condition(
        TableStore.RowExistenceExpectation.EXPECT_EXIST,
        new TableStore.SingleColumnCondition(
          'version',
          TableStore.Long.fromNumber(opts.expectedVersion),
          TableStore.ComparatorType.EQUAL,
        ),
      )
      nextVersion = opts.expectedVersion + 1
    } else {
      condition = new TableStore.Condition(TableStore.RowExistenceExpectation.IGNORE, null)
      // 无条件写：先读一次拿当前 version（行不存在按 0 计）。这条路只用于
      // 冷数据与首写，不在热路径上。
      const current = await this.get(table, pk)
      nextVersion = (typeof current?.attrs['version'] === 'number' ? current.attrs['version'] : 0) + 1
    }

    const attributeColumns = Object.entries({ ...attrs, version: nextVersion }).map(([k, v]) => ({
      [k]: encodeValue(v),
    }))
    try {
      await this.client.putRow({
        tableName: table,
        condition,
        primaryKey: encodePk(pk),
        attributeColumns,
      })
    } catch (error) {
      if (isConditionFail(error)) throw new CasConflictError(table, pk)
      throw error
    }
  }

  async delete(table: string, pk: Record<string, RowValue>): Promise<void> {
    await this.client.deleteRow({
      tableName: table,
      condition: new TableStore.Condition(TableStore.RowExistenceExpectation.IGNORE, null),
      primaryKey: encodePk(pk),
    })
  }

  async scan(table: string, pkPrefix: Record<string, RowValue>): Promise<Row[]> {
    const pkCols = this.pkOrder.get(table) ?? Object.keys(pkPrefix)
    const start: Array<Record<string, unknown>> = []
    const end: Array<Record<string, unknown>> = []
    for (const col of pkCols) {
      if (col in pkPrefix) {
        const v = encodeValue(pkPrefix[col] as RowValue)
        start.push({ [col]: v })
        end.push({ [col]: v })
      } else {
        start.push({ [col]: TableStore.INF_MIN })
        end.push({ [col]: TableStore.INF_MAX })
      }
    }
    const out: Row[] = []
    let inclusiveStartPrimaryKey: Array<Record<string, unknown>> = start
    for (;;) {
      const data = await this.client.getRange({
        tableName: table,
        direction: TableStore.Direction.FORWARD,
        maxVersions: 1,
        inclusiveStartPrimaryKey,
        exclusiveEndPrimaryKey: end,
        limit: 500,
      })
      // 空表时 SDK 返回 rows: []，但 nextStartPrimaryKey 是 null（不是 undefined）。
      // 只判 undefined 会在 null.length 上抛 Cannot read properties of null。
      for (const r of data.rows ?? []) out.push(decodeRow(r))
      const next = data.nextStartPrimaryKey
      if (next === undefined || next === null || next.length === 0) break
      inclusiveStartPrimaryKey = next.map((p) => ({ [p.name]: p.value }))
    }
    return out
  }

  /** 幂等建表：已存在（OTSObjectAlreadyExist）时跳过，其余错误照常抛。 */
  async ensureTables(defs: TableDef[]): Promise<void> {
    for (const def of defs) {
      this.pkOrder.set(def.name, def.pk.map(([name]) => name))
      try {
        await this.client.createTable({
          tableMeta: {
            tableName: def.name,
            primaryKey: def.pk.map(([name, type]) => ({ name, type })),
          },
          reservedThroughput: { capacityUnit: { read: 0, write: 0 } },
          tableOptions: { timeToLive: -1, maxVersions: 1 },
        })
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code
        const message = error instanceof Error ? error.message : ''
        if (code === 'OTSObjectAlreadyExist' || message.includes('OTSObjectAlreadyExist') || message.includes('already exist')) {
          continue
        }
        throw error
      }
    }
  }

  /** 供 scan 在建表前就知道主键顺序（ensureTables 之后自动登记）。 */
  registerPkOrder(defs: TableDef[]): void {
    for (const def of defs) this.pkOrder.set(def.name, def.pk.map(([name]) => name))
  }
}

/**
 * 从环境变量建 Table Store 客户端（FC 函数的环境变量里配）。
 *
 * 缺失任一变量时抛错 —— 不静默用内存实现顶上去（那样会“看着跑起来、
 * 实际状态全丢”，比直接报错更糟）。
 */
export function createTableStoreFromEnv(env: NodeJS.ProcessEnv): TableStoreRowStore {
  const endpoint = (env['TABLESTORE_ENDPOINT'] ?? '').trim()
  const instancename = (env['TABLESTORE_INSTANCE'] ?? '').trim()
  const accessKeyId = (env['TABLESTORE_AK'] ?? '').trim()
  const accessKeySecret = (env['TABLESTORE_SK'] ?? '').trim()
  const missing = [
    ['TABLESTORE_ENDPOINT', endpoint],
    ['TABLESTORE_INSTANCE', instancename],
    ['TABLESTORE_AK', accessKeyId],
    ['TABLESTORE_SK', accessKeySecret],
  ]
    .filter(([, v]) => v === '')
    .map(([k]) => k)
  if (missing.length > 0) {
    throw new Error(`Table Store 未配置：缺少环境变量 ${missing.join('、')}（见 .env.example）`)
  }
  return new TableStoreRowStore({ accessKeyId, accessKeySecret, endpoint, instancename })
}
