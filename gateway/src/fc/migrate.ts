/**
 * 一次性迁移脚本：把 CF 网关上**能读出**的数据（A 类，plan §7.2）写进 Table Store。
 *
 * 用法（在 FC 部署好、空表冒烟通过之后跑；跑之前 CF 保持运行）：
 *
 * ```bash
 * CF_BASE=https://free-llm-router.muse-wbpool.workers.dev \
 * ADMIN_KEY=<面板主密钥> \
 * TABLESTORE_ENDPOINT=https://<instance>.cn-hangzhou.ots.aliyuncs.com \
 * TABLESTORE_INSTANCE=<instance> TABLESTORE_AK=<ak> TABLESTORE_SK=<sk> \
 * node dist/migrate.mjs [--force]
 * ```
 *
 * 迁移内容（只写 A 类）：
 * - `/admin/accounts`（cn + global）：账号状态大部分字段（缺失的观测字段
 *   `tokenUsage` / `modelCosts` / `nextChatSlotAt` / `degradeUntil` /
 *   `consecutiveFails` / `sessionDeadFails` / `retryCount` /
 *   `creditsExpiring` / `creditsEarliestExpiry` 从 0/空开始，清零可接受，
 *   不影响选号正确性）。
 * - `/admin/usage?days=0`：按天趋势 `byDay` → `usage:state` 的 `days` 聚合
 *   （明细环 `ring` 重建不了 —— 管理端点不回明细，迁移后从当天重新累计）。
 *
 * 不迁移（B/C 类，见 MIGRATION.md）：
 * - 全部上游凭据、QQ AppSecret、子密钥明文：读不出来，必须重登录 / 重签发；
 * - QQ 记忆/群组/群名、用量明细环、视频任务、登录会话：接受丢失，自然重建。
 *
 * 安全：默认只在目标表**为空**时写（`accounts` 表已有行时拒绝，除非传 `--force`），
 * 防止重复跑把已重登的凭据关联状态覆盖掉。
 */
import { createTableStoreFromEnv } from './tablestore.js'
import { kvPut, listAccounts, migrate, writeAccount } from '../store/db.js'
import { createAccountState, type AccountState } from '../pool/state.js'
import { emptyUsageState, type UsageState } from '../store/usage.js'
import type { RowStore } from './store.js'

const CF_BASE = (process.env['CF_BASE'] ?? '').replace(/\/$/, '')
const ADMIN_KEY = process.env['ADMIN_KEY'] ?? ''

function req(path: string): Promise<unknown> {
  return fetch(`${CF_BASE}${path}`, { headers: { authorization: `Bearer ${ADMIN_KEY}` } }).then(async (r) => {
    if (!r.ok) throw new Error(`${path} → HTTP ${r.status}`)
    return (await r.json()) as unknown
  })
}

function num(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}

async function migrateAccounts(store: RowStore): Promise<number> {
  let n = 0
  for (const realm of ['cn', 'global']) {
    const data = (await req(`/admin/accounts?realm=${realm}`)) as {
      accounts?: Array<Record<string, unknown>>
    }
    for (const a of data.accounts ?? []) {
      const uid = str(a['uid'])
      if (uid === '') continue
      const base = createAccountState({
        uid,
        nickname: str(a['nickname']),
        realm,
        provider: str(a['provider'], 'buddy'),
      })
      const state: AccountState = {
        ...base,
        disabled: a['disabled'] === true,
        reason: str(a['reason']),
        credits: num(a['credits']),
        coolKind: a['coolKind'] === 'soft' || a['coolKind'] === 'hard' ? a['coolKind'] : '',
        until: num(a['until']),
        lastCheckinDay: str(a['lastCheckinDay']),
        lastRefreshAt: num(a['lastRefreshAt']),
        lastRefreshError: str(a['lastRefreshError']),
        lastRefreshErrorAt: num(a['lastRefreshErrorAt']),
        successCount: num(a['successCount']),
        errTotal: num(a['errTotal']),
        lastSuccess: num(a['lastSuccess']),
        lastErr: num(a['lastErr']),
        fails: num(a['fails']),
        breakerUntil: num(a['breakerUntil']),
        softStreak: num(a['softStreak']),
        modelCooldowns: {},
      }
      const cooldowns = a['modelCooldowns']
      if (Array.isArray(cooldowns)) {
        for (const c of cooldowns) {
          if (c === null || typeof c !== 'object' || Array.isArray(c)) continue
          const o = c as Record<string, unknown>
          const model = str(o['model'])
          if (model === '') continue
          state.modelCooldowns[model] = {
            until: num(o['until']),
            resetAt: 0,
            reason: str(o['reason']),
            hits: num(o['hits']),
            auditOnly: false,
          }
        }
      }
      await writeAccount(store, uid, realm, JSON.stringify(state), Date.now())
      n += 1
    }
  }
  return n
}

async function migrateUsageDays(store: RowStore): Promise<number> {
  const data = (await req('/admin/usage?days=0')) as {
    byDay?: Array<Record<string, unknown>>
  }
  const state: UsageState = emptyUsageState()
  let n = 0
  for (const bar of data.byDay ?? []) {
    const day = str(bar['day'])
    if (day === '') continue
    state.days[day] = {
      count: num(bar['count']),
      ok: num(bar['count']) - num(bar['failed']),
      failed: num(bar['failed']),
      input: num(bar['input']),
      output: num(bar['output']),
      msSum: 0,
      byModel: {},
      byAccount: {},
      byHour: {},
    }
    n += 1
  }
  await kvPut(store, 'usage:state', state)
  return n
}

async function main(): Promise<void> {
  if (CF_BASE === '' || ADMIN_KEY === '') {
    throw new Error('缺少 CF_BASE 或 ADMIN_KEY 环境变量（见文件头用法）')
  }
  const force = process.argv.includes('--force')
  const store = createTableStoreFromEnv(process.env)
  await migrate(store)
  const existing = await listAccounts(store, 'cn')
  if (existing.length > 0 && !force) {
    throw new Error(`目标 accounts 表已有 ${existing.length} 行，拒绝覆盖（确认要重跑请加 --force）`)
  }
  const accounts = await migrateAccounts(store)
  console.log(`[migrate] 账号状态：${accounts} 个`)
  const days = await migrateUsageDays(store)
  console.log(`[migrate] 用量按天聚合：${days} 天（明细环无法重建，从当天重新累计）`)
  console.log('[migrate] 完成。B 类（凭据/子密钥/QQ AppSecret）与 C 类（QQ 记忆等）见 MIGRATION.md，需重登录 / 接受丢失。')
}

await main()
