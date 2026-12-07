/**
 * `tablestore`（阿里云表格存储 Node.js SDK，v5.x）的最小类型声明。
 *
 * SDK 本身不带 TypeScript 类型（package.json 无 types 字段），且是回调风格；
 * 不传 callback 时 `makeRequest` 返回 Promise（lib/client.js:127）。
 * 这里只声明本项目实际用到的子集，宁缺勿滥 —— 用到的 API 以 SDK 的
 * samples（putRow/getRow/getRange/conditionUpdateRow/createTable）为准。
 */
declare module 'tablestore' {
  export class Long {
    static fromNumber(value: number): Long
    toNumber(): number
    toString(): string
  }

  export const INF_MIN: unique symbol
  export const INF_MAX: unique symbol

  export const RowExistenceExpectation: {
    IGNORE: number
    EXPECT_EXIST: number
    EXPECT_NOT_EXIST: number
  }
  export const ComparatorType: {
    EQUAL: number
    NOT_EQUAL: number
    GREATER_THAN: number
    GREATER_EQUAL: number
    LESS_THAN: number
    LESS_EQUAL: number
  }
  export const LogicalOperator: { AND: number; OR: number; NOT: number }
  export const Direction: { FORWARD: number; BACKWARD: number }
  export const ReturnType: { None: number; Primarykey: number }

  export class SingleColumnCondition {
    constructor(columnName: string, columnValue: unknown, comparator: number)
  }
  export class CompositeCondition {
    constructor(operator: number)
    addSubCondition(condition: SingleColumnCondition | CompositeCondition): void
  }
  export class Condition {
    constructor(expectation: number, columnCondition: SingleColumnCondition | CompositeCondition | null)
  }

  export interface TableStoreClientConfig {
    accessKeyId: string
    accessKeySecret: string
    endpoint: string
    instancename: string
    maxRetries?: number
  }

  export interface TableStoreRequestError extends Error {
    code?: string
  }

  export interface RowData {
    primaryKey?: Array<{ name: string; value: unknown }>
    attributes?: Array<{ columnName: string; columnValue: unknown; timestamp?: number }>
  }

  export class Client {
    constructor(config: TableStoreClientConfig)
    getRow(params: Record<string, unknown>): Promise<{ row?: RowData }>
    putRow(params: Record<string, unknown>): Promise<unknown>
    deleteRow(params: Record<string, unknown>): Promise<unknown>
    getRange(params: Record<string, unknown>): Promise<{
      rows: RowData[]
      // 取完时 SDK 返回 null（不是 undefined），空表也一样 —— 见 decoder.js decodeGetRange。
      nextStartPrimaryKey?: Array<{ name: string; value: unknown }> | null
    }>
    createTable(params: Record<string, unknown>): Promise<unknown>
    listTable(params?: Record<string, unknown>): Promise<{ tableNames?: string[] }>
  }

  const TableStore: {
    Client: typeof Client
    Long: typeof Long
    INF_MIN: typeof INF_MIN
    INF_MAX: typeof INF_MAX
    RowExistenceExpectation: typeof RowExistenceExpectation
    ComparatorType: typeof ComparatorType
    LogicalOperator: typeof LogicalOperator
    Direction: typeof Direction
    ReturnType: typeof ReturnType
    SingleColumnCondition: typeof SingleColumnCondition
    CompositeCondition: typeof CompositeCondition
    Condition: typeof Condition
  }
  export default TableStore
}
