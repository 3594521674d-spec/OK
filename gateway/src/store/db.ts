/**
 * 存储抽象：Table Store 行存储之上的极薄封装（FC 版）。
 *
 * 原版是 DO SQLite 的同步封装；FC 版改成异步 + {@link RowStore}。
 * **函数名与职责一律保留**，调用点只改“传 `store`、加 `await`”：
 * 账号/凭据/登录会话/会话粘性/任务进度仍按 uid 分行存整条 JSON，
 * 单值 blob 仍按 key 存在 `kv` 表里（plan §2.3）。
 *
 * ## 并发语义（与 DO 版最大的不同）
 *
 * DO 是单线程串行，读改写天然原子；FC 上多实例并发，必须显式 CAS：
 * 每行有 `version` 列，写时带 `expectedVersion`，冲突抛
 * `CasConflictError`。热行（用量、子密钥用量、豆包额度）用
 * {@link casKv} 做“读→改→条件写、冲突重试”循环；账号行用
 * `AccountPool.mutateAccount` 同款循环。
 *
 * ⚠️ 绝不要用“读出来、改完、无条件写回”—— 并发下会丢更新，
 * 且丢得悄无声息（用量少计、冷却被覆盖、豆包额度超发）。
 */
import { CasConflictError, TABLE_DEFS, rowVersion, type RowStore } from '../fc/store.js'

/** 建表（幂等）。Table Store 上真实建表；内存实现是空操作。 */
export async function migrate(store: RowStore): Promise<void> {
  await store.ensureTables?.(TABLE_DEFS)
}

// ─────────────────────────── 凭据 ───────────────────────────

/** 读凭据密文。 */
export async function readCredential(store: RowStore, uid: string): Promise<string | undefined> {
  const row = await store.get('credentials', { uid })
  const v = row?.attrs['ciphertext']
  return typeof v === 'string' ? v : undefined
}

/** 写凭据密文（**入参必须是已加密的密文**，本层不做加密）。 */
export async function writeCredential(store: RowStore, uid: string, ciphertext: string, now: number): Promise<void> {
  await store.put('credentials', { uid }, { ciphertext, updated_at: now })
}

/** 删凭据。 */
export async function deleteCredential(store: RowStore, uid: string): Promise<void> {
  await store.delete('credentials', { uid })
}

/** 列出所有持有凭据的 uid（不返回密文本身 —— 调用方按需逐条解密）。 */
export async function listCredentialUids(store: RowStore): Promise<string[]> {
  const rows = await store.scan('credentials', {})
  return rows.map((r) => String(r.pk['uid'] ?? '')).filter((u) => u !== '')
}

// ─────────────────────────── 登录会话 ───────────────────────────

/** 写登录会话（幂等 upsert）。 */
export async function writeLoginSession(store: RowStore, state: string, payload: string, expiresAt: number): Promise<void> {
  await store.put('login_sessions', { state }, { payload, expires_at: expiresAt })
}

/** 读登录会话；已过期视为不存在（并顺手删除）。 */
export async function readLoginSession(store: RowStore, state: string, now: number): Promise<string | undefined> {
  const row = await store.get('login_sessions', { state })
  if (row === undefined) return undefined
  const payload = row.attrs['payload']
  const expiresAt = row.attrs['expires_at']
  if (typeof payload !== 'string' || typeof expiresAt !== 'number') return undefined
  if (expiresAt <= now) {
    await store.delete('login_sessions', { state })
    return undefined
  }
  return payload
}

/** 删登录会话（登录完成后清理）。 */
export async function deleteLoginSession(store: RowStore, state: string): Promise<void> {
  await store.delete('login_sessions', { state })
}

/** 清理过期登录会话。 */
export async function pruneLoginSessions(store: RowStore, now: number): Promise<number> {
  const rows = await store.scan('login_sessions', {})
  let n = 0
  for (const row of rows) {
    const expiresAt = row.attrs['expires_at']
    if (typeof expiresAt === 'number' && expiresAt <= now) {
      await store.delete('login_sessions', { state: String(row.pk['state'] ?? '') })
      n += 1
    }
  }
  return n
}

// ─────────────────────────── 账号 ───────────────────────────

export interface AccountRow {
  uid: string
  realm: string
  state: string
  version: number
}

/** 读单条账号状态（JSON 文本 + version）。不存在返回 undefined。 */
export async function readAccount(store: RowStore, uid: string): Promise<AccountRow | undefined> {
  // realm 是主键第一列；单凭 uid 读不到行 —— 账号行按 (realm, uid) 存，
  // 故这里扫两个 realm 的前缀（账号数是个位数，成本可忽略）。
  // 调用方若已知 realm，应直接用 readAccountInRealm。
  for (const realm of ['cn', 'global']) {
    const row = await store.get('accounts', { realm, uid })
    if (row !== undefined) {
      const state = row.attrs['state']
      if (typeof state !== 'string') return undefined
      return { uid, realm, state, version: rowVersion(row) }
    }
  }
  return undefined
}

/** 已知 realm 时的单行读（一次 GetRow，不扫）。 */
export async function readAccountInRealm(store: RowStore, realm: string, uid: string): Promise<AccountRow | undefined> {
  const row = await store.get('accounts', { realm, uid })
  if (row === undefined) return undefined
  const state = row.attrs['state']
  if (typeof state !== 'string') return undefined
  return { uid, realm, state, version: rowVersion(row) }
}

/** 列出某 realm 的全部账号状态（只取 state 列，不取多余的）。 */
export async function listAccounts(store: RowStore, realm: string): Promise<AccountRow[]> {
  const rows = await store.scan('accounts', { realm })
  const out: AccountRow[] = []
  for (const row of rows) {
    const state = row.attrs['state']
    const uid = row.pk['uid']
    if (typeof state !== 'string' || typeof uid !== 'string') continue
    out.push({ uid, realm, state, version: rowVersion(row) })
  }
  return out
}

/**
 * 写入（upsert）单条账号状态。
 *
 * `expectedVersion` 已传时做 CAS（冲突抛 `CasConflictError`）；
 * 未传时无条件写（只用于创建账号与不争用的首写）。
 */
export async function writeAccount(
  store: RowStore,
  uid: string,
  realm: string,
  state: string,
  now: number,
  expectedVersion?: number,
): Promise<void> {
  await store.put(
    'accounts',
    { realm, uid },
    { state, updated_at: now },
    expectedVersion === undefined ? undefined : { expectedVersion },
  )
}

/** 删除单条账号。 */
export async function deleteAccount(store: RowStore, uid: string): Promise<void> {
  const row = await readAccount(store, uid)
  if (row === undefined) return
  await store.delete('accounts', { realm: row.realm, uid })
}

// ─────────────────────────── 会话粘性 ───────────────────────────

/** 读会话绑定；已过期视为不存在。 */
export async function readSession(store: RowStore, key: string, now: number): Promise<string | undefined> {
  const row = await store.get('sessions', { key })
  if (row === undefined) return undefined
  const uid = row.attrs['uid']
  const expiresAt = row.attrs['expires_at']
  if (typeof uid !== 'string' || typeof expiresAt !== 'number') return undefined
  if (expiresAt <= now) return undefined
  return uid
}

/** 写会话绑定（含 TTL）。 */
export async function writeSession(store: RowStore, key: string, uid: string, expiresAt: number): Promise<void> {
  await store.put('sessions', { key }, { uid, expires_at: expiresAt })
}

/** 删除会话绑定。 */
export async function deleteSession(store: RowStore, key: string): Promise<void> {
  await store.delete('sessions', { key })
}

/** 删除某账号的全部会话绑定（删账号时连带清）。 */
export async function deleteSessionsByUid(store: RowStore, uid: string): Promise<void> {
  const rows = await store.scan('sessions', {})
  for (const row of rows) {
    if (row.attrs['uid'] === uid) {
      await store.delete('sessions', { key: String(row.pk['key'] ?? '') })
    }
  }
}

/** 清理过期会话，返回清理条数（用于观测）。 */
export async function pruneSessions(store: RowStore, now: number): Promise<number> {
  const rows = await store.scan('sessions', {})
  let n = 0
  for (const row of rows) {
    const expiresAt = row.attrs['expires_at']
    if (typeof expiresAt === 'number' && expiresAt <= now) {
      await store.delete('sessions', { key: String(row.pk['key'] ?? '') })
      n += 1
    }
  }
  return n
}

// ─────────────────────────── 任务进度 ───────────────────────────

export interface TaskRunRow {
  /** `RunState` 整条 JSON。 */
  run: string
  /** `RunContext` JSON（可为空串）。 */
  context: string
  version: number
  nextStepAt: number
  leaseOwner: string
  leaseUntil: number
}

/** 读任务运行整行（含租约列）。 */
export async function readTaskRun(store: RowStore, uid: string): Promise<TaskRunRow | undefined> {
  const row = await store.get('task_runs', { uid })
  if (row === undefined) return undefined
  const run = row.attrs['run']
  if (typeof run !== 'string') return undefined
  const context = row.attrs['context']
  return {
    run,
    context: typeof context === 'string' ? context : '',
    version: rowVersion(row),
    nextStepAt: typeof row.attrs['next_step_at'] === 'number' ? row.attrs['next_step_at'] : 0,
    leaseOwner: typeof row.attrs['lease_owner'] === 'string' ? row.attrs['lease_owner'] : '',
    leaseUntil: typeof row.attrs['lease_until'] === 'number' ? row.attrs['lease_until'] : 0,
  }
}

/** 写任务运行整行（CAS 可选）。 */
export async function writeTaskRun(
  store: RowStore,
  uid: string,
  row: { run: string; context: string; nextStepAt: number; leaseOwner: string; leaseUntil: number },
  expectedVersion?: number,
): Promise<void> {
  await store.put(
    'task_runs',
    { uid },
    {
      run: row.run,
      context: row.context,
      next_step_at: row.nextStepAt,
      lease_owner: row.leaseOwner,
      lease_until: row.leaseUntil,
    },
    expectedVersion === undefined ? undefined : { expectedVersion },
  )
}

/** 列出全部任务运行行（watch dog 扫表用；账号数是个位数）。 */
export async function listTaskRuns(store: RowStore): Promise<Array<{ uid: string; row: TaskRunRow }>> {
  const rows = await store.scan('task_runs', {})
  const out: Array<{ uid: string; row: TaskRunRow }> = []
  for (const r of rows) {
    const uid = r.pk['uid']
    if (typeof uid !== 'string') continue
    const run = r.attrs['run']
    if (typeof run !== 'string') continue
    out.push({
      uid,
      row: {
        run,
        context: typeof r.attrs['context'] === 'string' ? r.attrs['context'] : '',
        version: rowVersion(r),
        nextStepAt: typeof r.attrs['next_step_at'] === 'number' ? r.attrs['next_step_at'] : 0,
        leaseOwner: typeof r.attrs['lease_owner'] === 'string' ? r.attrs['lease_owner'] : '',
        leaseUntil: typeof r.attrs['lease_until'] === 'number' ? r.attrs['lease_until'] : 0,
      },
    })
  }
  return out
}

/** 读任务进度（`run` 列；TaskRunner.load 用）。 */
export async function readProgress(store: RowStore, uid: string): Promise<string | undefined> {
  const row = await readTaskRun(store, uid)
  return row?.run
}

/** 写任务进度（`run` 列；TaskRunner.save 用）。 */
export async function writeProgress(store: RowStore, uid: string, payload: string, now: number): Promise<void> {
  const existing = await readTaskRun(store, uid)
  await writeTaskRun(
    store,
    uid,
    {
      run: payload,
      context: existing?.context ?? '',
      nextStepAt: existing?.nextStepAt ?? now,
      leaseOwner: existing?.leaseOwner ?? '',
      leaseUntil: existing?.leaseUntil ?? 0,
    },
    existing?.version,
  )
}

// ─────────────────────────── 单值 kv ───────────────────────────

export interface KvRow {
  value: unknown
  version: number
}

/** 读一个 kv 行（value 是 JSON 字符串，读出即解析）。 */
export async function kvGet(store: RowStore, key: string): Promise<KvRow | undefined> {
  const row = await store.get('kv', { key })
  if (row === undefined) return undefined
  const raw = row.attrs['value']
  if (typeof raw !== 'string') return undefined
  try {
    return { value: JSON.parse(raw) as unknown, version: rowVersion(row) }
  } catch {
    return undefined
  }
}

/** 读一个 kv 行的值（带类型断言；不存在或形状不对返回 undefined）。 */
export async function kvGetValue<T>(store: RowStore, key: string): Promise<T | undefined> {
  const row = await kvGet(store, key)
  return row?.value as T | undefined
}

/** 写一个 kv 行（value 会 JSON 序列化；expectedVersion 已传时做 CAS；expectNotExist 仅首写用）。 */
export async function kvPut(
  store: RowStore,
  key: string,
  value: unknown,
  expectedVersion?: number,
  expectNotExist?: boolean,
): Promise<void> {
  await store.put(
    'kv',
    { key },
    { value: JSON.stringify(value), updated_at: Date.now() },
    expectedVersion === undefined && expectNotExist !== true
      ? undefined
      : { expectedVersion, expectNotExist },
  )
}

/** 删一个 kv 行。 */
export async function kvDelete(store: RowStore, key: string): Promise<void> {
  await store.delete('kv', { key })
}

/**
 * kv 行的 CAS 更新循环：读 → 算 → 条件写，冲突重读重算，最多 3 次。
 *
 * `fn` 返回新值则写回；返回 `undefined` 表示“不用写”（直接返回当前值）。
 * 3 次仍冲突时抛错 —— 不静默覆盖、不无限重试。
 * 热行（用量、子密钥用量、豆包额度、视频任务、日志环、WAF 门）必须走这里。
 */
export async function casKv<T>(
  store: RowStore,
  key: string,
  fn: (current: T | undefined) => T | undefined,
  maxRetries = 3,
): Promise<T | undefined> {
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const current = await kvGet(store, key)
    const next = fn((current?.value ?? undefined) as T | undefined)
    if (next === undefined) return (current?.value ?? undefined) as T | undefined
    try {
      if (current === undefined) {
        // 首写：行不存在时才写，否则两个并发首写会互相覆盖、丢一次更新。
        await kvPut(store, key, next, undefined, true)
      } else {
        await kvPut(store, key, next, current.version)
      }
      return next
    } catch (error) {
      if (error instanceof CasConflictError && attempt < maxRetries) continue
      throw error
    }
  }
  throw new Error(`kv ${key} 写冲突重试 ${maxRetries} 次仍失败`)
}
