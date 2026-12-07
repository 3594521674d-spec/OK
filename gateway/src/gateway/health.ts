/**
 * 供应商健康检查：`GET /admin/providers/health` 的业务逻辑。
 *
 * ## 口径
 *
 * 对**每个有账号的供应商**，逐账号调一次 `listModels`（20 秒超时），
 * 返回 `{ providers: [{ id, accounts: [{ uid, ok, detail }] }] }`。
 *
 * - 失败只记 `detail`，**不让整个接口挂掉**：一家凭据过期、一家上游
 *   超时，都只影响它自己的那一行（逐账号 try，与 `/admin/providers/models`
 *   的「逐个账号尝试」同款纪律）。
 * - 没有账号的供应商**不列出**（没账号就没什么可查的，列出来只会让人
 *   以为它坏了）；停用的账号跳过（用户明确说不用了，不该计入健康）。
 * - `detail` 成功时是「模型目录正常，共 N 个模型」，失败时是上游/凭据
 *   的原始错误文案（不编造、不静默）。
 * - ⚠️ `listModels` 可能触发续期重试（`withRefreshRetry` 不在这里做：
 *   健康检查是只读探针，不该顺带改凭据；过期的凭据就该在健康里亮红灯，
 *   而不是被悄悄续掉后亮绿灯）。
 */

import { type Env } from '../env.js'
import { bindBuddy } from '../providers/buddy.js'
import { DEFAULT_PROVIDER, PROVIDERS } from '../providers/index.js'
import type { ProviderCredential } from '../providers/types.js'

/** 健康检查里一次 `listModels` 的超时（毫秒，与 `/admin/providers/models` 的 20 秒口径一致）。 */
export const PROVIDER_HEALTH_TIMEOUT_MS = 20_000

/** 一个账号的健康结果。 */
export interface ProviderHealthAccount {
  uid: string
  ok: boolean
  /** 可读说明（成功时是目录规模，失败时是原始错误文案）。 */
  detail: string
}

/**
 * 就绪检查（rp.67：`GET /readyz` 的业务逻辑，与 `/healthz` 分层）。
 *
 * - `/healthz` 只报即时存活（进程在就能回 200，不碰存储）；
 * - `/readyz` 报**同步后就绪**：账号表可读才算就绪 —— 读不到（TableStore
 *   不可达）时返回未就绪，调用方按 503 + `Retry-After: 1` 处理。
 *
 * ⚠️ 本网关没有后台同步任务，「同步后」在这里就是「存储可达且账号表
 * 可读」：冷启动建表、凭据迁移都发生在读路径上，读通了就说明能接请求。
 */
export async function checkReadiness(
  env: Env,
): Promise<{ ready: boolean; accounts: number; reason?: string }> {
  try {
    const accounts = await env.pool.listAccounts('cn', Date.now())
    return { ready: true, accounts: accounts.length }
  } catch (error) {
    return {
      ready: false,
      accounts: 0,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}

/** 一个供应商的健康结果。 */
export interface ProviderHealthRow {
  id: string
  accounts: ProviderHealthAccount[]
}

/**
 * 查全部有账号供应商的健康（逐账号调 `listModels`，单账号失败不扩散）。
 *
 * @param env - 只用 `env.pool`（列账号、取凭据）与 `bindBuddy`（国内版绑定）。
 */
export async function checkProvidersHealth(
  env: Env,
  timeoutMs: number = PROVIDER_HEALTH_TIMEOUT_MS,
): Promise<{ providers: ProviderHealthRow[] }> {
  const providers: ProviderHealthRow[] = []
  for (const provider of PROVIDERS) {
    if (!provider.capabilities.listModels) continue
    const accounts: ProviderHealthAccount[] = []
    for (const realm of ['cn', 'global'] as const) {
      let rows: Array<{ uid: string; provider?: string; disabled?: boolean }> = []
      try {
        rows = await env.pool.listAccounts(realm, Date.now())
      } catch {
        continue
      }
      for (const account of rows) {
        if ((account.provider ?? DEFAULT_PROVIDER) !== provider.id) continue
        if (account.disabled === true) continue
        let credential: ProviderCredential | undefined
        try {
          credential = (await env.pool.getCredential(account.uid)) as ProviderCredential | undefined
        } catch (error) {
          accounts.push({
            uid: account.uid,
            ok: false,
            detail: `凭据读不出来：${error instanceof Error ? error.message : String(error)}`,
          })
          continue
        }
        if (credential === undefined) {
          accounts.push({ uid: account.uid, ok: false, detail: '账号缺少凭据' })
          continue
        }
        // ⚠️ 只有国内版（buddy）需要绑定 env（与 `/admin/providers/models` 同款）。
        const bound = provider.id === DEFAULT_PROVIDER ? bindBuddy(env) : provider
        try {
          const models = await bound.listModels(credential, AbortSignal.timeout(timeoutMs))
          accounts.push({ uid: account.uid, ok: true, detail: `模型目录正常，共 ${models.length} 个模型` })
        } catch (error) {
          accounts.push({
            uid: account.uid,
            ok: false,
            detail: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }
    if (accounts.length > 0) providers.push({ id: provider.id, accounts })
  }
  return { providers }
}
