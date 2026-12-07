/**
 * 自定义 API Key：**面向外部调用方的子密钥**。
 *
 * ## 为什么需要它（与 `API_KEY` 的关系）
 *
 * `API_KEY`（Worker secret）是**管理员主密钥**：能登录面板、能增删账号、
 * 能清空日志 —— 权限是全量的。把它发给第三方应用或做分发给不同客户端，
 * 等于把管理权限一起交出去。
 *
 * 这里的自定义 Key 是**受限子密钥**：只能调 `/v1/*`（对话、模型列表），
 * 且可以逐把限制「用多少 / 从哪来 / 用哪些模型」。管理员随时可禁用或删除。
 *
 * ## 两个安全纪律
 *
 * 1. **明文永不落库** —— 只在「创建 / 重置」的响应里出现一次（用户自己保存）。
 *    库里存的是 SHA-256 哈希。这样即使 DO 存储被读出，也拿不到可用的 Key。
 * 2. **哈希要恒定时间比较** —— 但因为我们用「哈希后查表」，查表本身不泄漏
 *    （键是哈希，且哈希是单向的），故这里不需要额外做恒定时间比较；
 *    真要防的是**时序侧信道**，而查表命中/不命中的差异已经由表结构抹平。
 *
 * ⚠️ 刻意**不**复用 `CREDENTIAL_KEY` 做加密（可逆）：子密钥需要的是
 * 「验签」而不是「取回明文」—— 可逆存储只会凭空扩大泄漏面。
 */

/** 一把子密钥的配额与范围限制。 */
export interface ApiKeyLimits {
  /** 窗口内允许的最大**请求数**。`0` = 不限。 */
  maxRequests: number
  /** 窗口内允许的最大 **token 数**（输入 + 输出）。`0` = 不限。 */
  maxTokens: number
  /**
   * 配额统计窗口（小时）。
   *
   * - `24`（默认）= 每天重置；
   * - `0` = **不重置**（累计总量，适合「一次性试用额度」）。
   *
   * ⚠️ 用「滚动窗口」而不是「自然日」：自然日会让用户在 23:59 用完之后
   * 00:01 立刻又满血 —— 对限额场景没意义。滚动窗口是「从窗口起点起 24 小时」。
   */
  windowHours: number
  /**
   * 允许调用的模型（空数组 = **全部**）。
   *
   * 元素可以是完整 id（`buddy/glm-5.3-flash`），
   * 也可以是**裸模型名**（`glm-5.3-flash`）—— 后者跨供应商都算匹配。
   */
  models: string[]
  /**
   * 允许的来源 IP（空数组 = **全部**）。支持精确 IP 与 CIDR
   *（`1.2.3.4`、`10.0.0.0/8`、`2001:db8::/32`）。
   */
  allowedIps: string[]
  /** 过期时刻（epoch ms）。`0` = 永不过期。 */
  expiresAt: number
  /**
   * 直连账号白名单（D 批运营功能，key 直连账号）。
   *
   * 账号 UID 数组：非空时选号只用这张表里的账号（`pool.pick` 的
   * `accounts` 入参），优先级**高于**分组 —— 勾了账号，分组就不看了；
   * 表里一个可用都没有就报无可用账号，绝不回落到别的账号。
   * 空数组 = 不直连，走原来的分组规则。
   */
  accounts: string[]
  /**
   * 令牌分组（D 批运营功能，抄 new-api `tokens.group`）。
   *
   * 决定选路分组与计费分组：选号时只选同组账号（硬隔离，同组无可用账号
   * 就报无可用账号，见 `pool.pick` 的 `group` 入参），计费倍率按此分组查
   * （见 `gateway/ops.ts` 的 `resolveRatios`）。空串 = 默认分组（与未分组账号同组）。
   */
  group: string
  /**
   * 每分钟请求上限（D 批简单限速）。
   *
   * `0` = 不限速（默认）。超了返回 429 并记日志，状态存在 KV
   * `ratelimit:<keyId>`（见 `gateway/ops.ts` 的 `checkMinuteBucket`）。
   */
  rateLimitPerMin: number
  /**
   * 每模型预算（gw.43：`model_max_budget`）。
   *
   * 模型 → 该窗口内最多用的 token 数（输入 + 输出；与 `maxTokens` 同单位、
   * 同窗口 `windowHours`）。`0` / 缺失 = 该模型不限。
   * 键可以写完整 id（`buddy/glm-5.3-flash`）或裸模型名（`glm-5.3-flash`）；
   * 判定先查完整 id 再查裸名。
   *
   * ⚠️ 本网关没有全模型的美元价目表（`modelCosts` 只是个别模型的实测账本），
   * 故预算按 token 计，不按美元计 —— 口径与 `maxTokens` 一致，不另造一套货币换算。
   */
  modelBudgets: Record<string, number>
  /**
   * 预算回落链（gw.44-45：`budget_fallbacks`）。
   *
   * 模型 → 超预算时静默切到的备用模型列表（按顺序试；每级都先看它自己的预算，
   * 全部用完才真正报预算超限）。元素同样可写完整 id 或裸名。
   * 空数组 / 缺失 = 该模型超预算时直接报 429，不回落。
   */
  budgetFallbacks: Record<string, string[]>
  /**
   * 临时提额（gw.40）。
   *
   * `tempUntil`（epoch ms）之前有效：`tempMaxTokens` / `tempMaxRequests`
   * 大于原上限时临时顶上去（只加不减）；到期后自动回到原额度，
   * 不用再写一次。`tempUntil = 0` = 没有临时提额。
   */
  tempMaxTokens: number
  tempMaxRequests: number
  tempUntil: number
  /**
   * 窗口软上限（gw.54，单位 token，`0` = 不开）。
   *
   * 三档滚动窗口：5 小时 / 日 / 7 日。**只在请求后扣减、只记不拦**：
   * 超了也不拒绝请求（在途并发可能小幅超支是预期内的），
   * 超支情况在面板视图的 `softCaps` 里可见。
   */
  softCap5hTokens: number
  softCapDayTokens: number
  softCap7dTokens: number
}

/** 一把子密钥的完整记录（**不含明文**）。 */
export interface ApiKeyRecord {
  /** 稳定 id（面板内部用，也用于「重置」定位）。 */
  id: string
  /** 用户起的名字（便于辨认用途）。 */
  name: string
  /** SHA-256(明文) 的 base64url。**明文不落库。** */
  hash: string
  /**
   * 展示用前缀（`sk-abc…`）。
   *
   * ⚠️ 必须可辨认但**不可复原**：这里只留前 6 位随机字符，
   * 足够用户在自己的列表里对上号，而不足以被爆破。
   */
  prefix: string
  createdAt: number
  lastUsedAt: number
  enabled: boolean
  limits: ApiKeyLimits
  /**
   * 归属人（gw.36/gw.37：虚拟密钥的归属用户，空串 = 未登记归属人）。
   *
   * 只做归属标注与审计用，不参与选号/分组（分组隔离仍只看 `limits.group`）。
   */
  owner: string
  /**
   * 归属人角色（gw.37：密钥的权限从归属人继承）。
   *
   * - `admin`：归属管理员的密钥能管密钥用户和团队（`keyCanManageKeys`）；
   * - `user`（默认）：普通调用方，只能调 `/v1/*` 与自己的预算接口。
   * 管理接口访问按归属用户的角色算，模型访问按密钥自身算。
   */
  ownerRole: 'admin' | 'user'
  /**
   * 下一次定时轮换时刻（gw.39，epoch ms，`0` = 没排定时轮换）。
   *
   * 由 `rotateIntervalDays` 排出；到期后**不会自动换**（FC 没有常驻循环，
   * 轮换要由管理员调 `POST /admin/apikeys/rotate-due` 触发），
   * 但 `isRotationDue` 能据此在面板上亮出「该轮换了」。
   */
  rotateAt: number
  /** 轮换间隔（天，`0` = 不定时轮换）。 */
  rotateIntervalDays: number
  /** 上一次轮换时刻（epoch ms，`0` = 从未轮换过）。 */
  lastRotatedAt: number
}

/** 一个软上限滚动窗口的计数（gw.54）。 */
export interface SoftCapWindow {
  /** 窗口起点（epoch ms，`0` = 还没开过窗）。 */
  start: number
  /** 窗口内已用 token 数。 */
  tokens: number
}

/** 空软上限窗口。 */
export function emptySoftCapWindow(): SoftCapWindow {
  return { start: 0, tokens: 0 }
}

/** 一把子密钥的**用量计数**（与记录分开存，因为它是每请求都会写的热数据）。 */
export interface ApiKeyUsage {
  /** 当前窗口起点（epoch ms）。`0` 表示从未统计过。 */
  windowStart: number
  /** 窗口内请求数。 */
  requests: number
  /** 窗口内输入 token。 */
  inputTokens: number
  /** 窗口内输出 token。 */
  outputTokens: number
  /** 窗口内被**拒绝**的次数（配额/IP/模型），便于用户排查。 */
  rejected: number
  /** 最后一次使用的时刻。 */
  lastAt: number
  /** 最后一次使用的来源 IP。 */
  lastIp: string
  /** 最后一次使用的模型。 */
  lastModel: string
  /**
   * 每模型已用 token（gw.43-45 的预算账本：模型 → 本窗口内已用 token 数）。
   *
   * 键按记账时传的模型字符串存（完整 id 或裸名）；判定预算时完整 id 与裸名都查。
   * 窗口重置时随 `resetUsageWindow` 一并清零（见 `emptyApiKeyUsage`）。
   */
  modelTokens: Record<string, number>
  /** 软上限三档滚动窗口（gw.54，独立于主窗口滚动）。 */
  soft5h: SoftCapWindow
  softDay: SoftCapWindow
  soft7d: SoftCapWindow
}

/** 默认窗口（小时）：24 = 每天。 */
export const DEFAULT_WINDOW_HOURS = 24

/** 空用量。 */
export function emptyApiKeyUsage(): ApiKeyUsage {
  return {
    windowStart: 0, requests: 0, inputTokens: 0, outputTokens: 0,
    rejected: 0, lastAt: 0, lastIp: '', lastModel: '', modelTokens: {},
    soft5h: emptySoftCapWindow(), softDay: emptySoftCapWindow(), soft7d: emptySoftCapWindow(),
  }
}

/** 默认限制（全不限、24 小时窗口、默认分组、不限速、不直连账号、无模型预算）。 */
export function defaultApiKeyLimits(): ApiKeyLimits {
  return {
    maxRequests: 0, maxTokens: 0, windowHours: DEFAULT_WINDOW_HOURS,
    models: [], allowedIps: [], expiresAt: 0, accounts: [], group: '', rateLimitPerMin: 0,
    modelBudgets: {}, budgetFallbacks: {},
    tempMaxTokens: 0, tempMaxRequests: 0, tempUntil: 0,
    softCap5hTokens: 0, softCapDayTokens: 0, softCap7dTokens: 0,
  }
}

/**
 * 生成一把新密钥的明文。
 *
 * 格式：`sk-` + 40 个 `[A-Za-z0-9]` 字符（约 238 bit 熵）。
 *
 * ⚠️ 刻意避开容易混淆的字符？**没有** —— 那样会降低每字符熵，且用户
 * 通常是复制粘贴而不是手抄。这里优先保证熵与「格式像常见的 sk- 密钥」。
 *
 * ⚠️ 必须用 `crypto.getRandomValues`（CSPRNG），不能用 `Math.random()`：
 * 后者在 Workers 上虽然是 xorshift 级实现，但**不是**密码学安全的 ——
 * 密钥可被预测等于没有密钥。
 */
export function generateApiKey(): string {
  const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  const LEN = 40
  const bytes = new Uint8Array(LEN)
  crypto.getRandomValues(bytes)
  let out = ''
  for (let i = 0; i < LEN; i += 1) {
    // ⚠️ 取模会引入极轻微偏置（256 % 62 ≠ 0），但 256/62 ≈ 4.13，
    // 偏置量级 ~10^-2 —— 对 238 bit 熵的密钥来说完全可忽略。
    // 若要做到零偏置需用拒绝采样，这里不值当（会引入循环与不定的耗时形状）。
    out += ALPHABET[(bytes[i] ?? 0) % ALPHABET.length]
  }
  return `sk-${out}`
}

/** 展示用前缀：`sk-` + 前 6 位。 */
export function keyPrefix(plaintext: string): string {
  return plaintext.slice(0, 9)
}

/** 计算密钥哈希（SHA-256 → base64url）。 */
export async function hashApiKey(plaintext: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(plaintext))
  const bytes = new Uint8Array(digest)
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

/** 生成一个用于内部定位的稳定 id。 */
export function newApiKeyId(): string {
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * 组名规则：空串 = 默认分组（不分组）；非空必须是 1 到 32 个 Unicode
 * 字母、数字、下划线、中划线。逗号、空格一律不行 —— 账号和密钥都只用
 * 单个组，不搞多值（多值会让「这个组到底能用谁的号」说不清）。
 *
 * ⚠️ 只在写入口校验（建密钥、改密钥、改账号分组），读侧不校验：
 * 老数据里万一已有不合规的组名，读出来照常工作，不因此 500。
 */
export const GROUP_NAME_RE = /^[\p{L}\p{N}_-]{1,32}$/u

export function isValidGroupName(group: string): boolean {
  return group === '' || GROUP_NAME_RE.test(group)
}

/** 直连账号白名单上限：面板一次勾选最多 100 个账号。 */
export const MAX_KEY_ACCOUNTS = 100

/**
 * 直连账号白名单是否合法（只判数量：数组形态与每项非空字符串由
 * `normalizeApiKeyLimits` 在规范化时保证，见下 —— 非数组变空数组，
 * 空串与非字符串项被丢掉；超上限的在这里判掉，不静默截断）。
 */
export function isValidKeyAccounts(accounts: string[]): boolean {
  return accounts.length <= MAX_KEY_ACCOUNTS
}

/** 把任意输入规范化成合法的 `ApiKeyLimits`（缺字段补默认、错误类型丢弃）。 */
export function normalizeApiKeyLimits(raw: unknown): ApiKeyLimits {
  const d = defaultApiKeyLimits()
  if (raw === null || typeof raw !== 'object') return d
  const o = raw as Record<string, unknown>
  const num = (v: unknown, fallback: number): number => {
    // ⚠️ 显式排除负数与 NaN —— 负上限会让**所有**请求被拒（看似「密钥坏了」）
    const n = typeof v === 'number' ? v : Number(v)
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
  }
  const strList = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()) : []
  // 直连账号：同款清洗再去重（面板勾选本就不会重复；去重是防手填重复 UID
  // 把白名单撑大）。**不**在这里截断到上限：超了要在写入口报 400，
  // 静默截断会让用户以为勾的 120 个都生效了。
  const strListUnique = (v: unknown): string[] => {
    const out: string[] = []
    const seen = new Set<string>()
    for (const x of strList(v)) {
      if (seen.has(x)) continue
      seen.add(x)
      out.push(x)
    }
    return out
  }
  // 每模型预算：只认非负有限数（`0` = 不限，写进来也无害，判定按 `> 0` 算）。
  const numMap = (v: unknown): Record<string, number> => {
    const out: Record<string, number> = {}
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return out
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      const n = typeof val === 'number' ? val : Number(val)
      if (Number.isFinite(n) && n >= 0) out[k.trim()] = Math.floor(n)
    }
    return out
  }
  // 预算回落链：每模型一串备用模型名（去重、去空串；环由解析时防）。
  const fallbackMap = (v: unknown): Record<string, string[]> => {
    const out: Record<string, string[]> = {}
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return out
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      const list = strListUnique(val)
      if (list.length > 0) out[k.trim()] = list
    }
    return out
  }
  return {
    maxRequests: num(o.maxRequests, d.maxRequests),
    maxTokens: num(o.maxTokens, d.maxTokens),
    // ⚠️ 窗口为 0 是**合法**值（= 不重置），不能用 `|| 默认` 把它吃掉
    windowHours: num(o.windowHours, d.windowHours),
    models: strList(o.models),
    allowedIps: strList(o.allowedIps),
    expiresAt: num(o.expiresAt, d.expiresAt),
    accounts: strListUnique(o.accounts),
    // ⚠️ 分组是字符串：只认非空字符串，其余回落默认分组（空串）
    group: typeof o.group === 'string' ? o.group.trim() : d.group,
    rateLimitPerMin: num(o.rateLimitPerMin, d.rateLimitPerMin),
    modelBudgets: numMap(o.modelBudgets),
    budgetFallbacks: fallbackMap(o.budgetFallbacks),
    tempMaxTokens: num(o.tempMaxTokens, d.tempMaxTokens),
    tempMaxRequests: num(o.tempMaxRequests, d.tempMaxRequests),
    tempUntil: num(o.tempUntil, d.tempUntil),
    softCap5hTokens: num(o.softCap5hTokens, d.softCap5hTokens),
    softCapDayTokens: num(o.softCapDayTokens, d.softCapDayTokens),
    softCap7dTokens: num(o.softCap7dTokens, d.softCap7dTokens),
  }
}

/** 规范化一条记录（读库时用；字段缺失/损坏时回落到安全默认）。 */
export function normalizeApiKeyRecord(raw: unknown): ApiKeyRecord | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  if (typeof o.id !== 'string' || typeof o.hash !== 'string' || o.id === '' || o.hash === '') return undefined
  return {
    id: o.id,
    name: typeof o.name === 'string' && o.name !== '' ? o.name : '（未命名）',
    hash: o.hash,
    prefix: typeof o.prefix === 'string' ? o.prefix : '',
    createdAt: typeof o.createdAt === 'number' ? o.createdAt : 0,
    lastUsedAt: typeof o.lastUsedAt === 'number' ? o.lastUsedAt : 0,
    // ⚠️ 缺失 `enabled` 时按**启用**处理（新建的密钥就该能用）；
    // 显式 `false` 才是禁用。
    enabled: o.enabled !== false,
    limits: normalizeApiKeyLimits(o.limits),
    // gw.36/gw.37/gw.39：老记录缺这些字段时回落安全默认，不因此 500。
    owner: typeof o.owner === 'string' ? o.owner.trim().slice(0, 60) : '',
    ownerRole: o.ownerRole === 'admin' ? 'admin' : 'user',
    rotateAt: typeof o.rotateAt === 'number' && Number.isFinite(o.rotateAt) && o.rotateAt > 0 ? Math.floor(o.rotateAt) : 0,
    rotateIntervalDays: typeof o.rotateIntervalDays === 'number' && Number.isFinite(o.rotateIntervalDays) && o.rotateIntervalDays > 0 ? Math.floor(o.rotateIntervalDays) : 0,
    lastRotatedAt: typeof o.lastRotatedAt === 'number' && Number.isFinite(o.lastRotatedAt) && o.lastRotatedAt > 0 ? Math.floor(o.lastRotatedAt) : 0,
  }
}

// ─────────────────────────── IP / CIDR 匹配 ───────────────────────────

/**
 * 把 IPv4 解析成 32 位无符号整数。非法返回 `undefined`。
 *
 * ## ⚠️ 为什么显式拒绝前导零（`01.2.3.4`）
 *
 * 前导零在 IPv4 里**歧义**：一些实现（inet_aton、部分语言的解析器）
 * 把它当**八进制**理解，于是 `010.1.1.1` 会被当成 `8.1.1.1`。
 * 一个 IP 白名单若允许这种写法，就会出现「我以为写了 010 这个网段，
 * 实际放行的是 8 网段」—— 静默的安全偏差。故直接判非法。
 */
function parseIpv4(value: string): number | undefined {
  const parts = value.split('.')
  if (parts.length !== 4) return undefined
  let out = 0
  for (const p of parts) {
    // ⚠️ 必须拒绝 `01`、`+1`、` 1` 这类：
    //   · `01` 有八进制歧义（见上）；
    //   · `Number('')` 是 0，宽松解析会让 `1.2.3.` 变成 `1.2.3.0`。
    // 故只接受「0」本身或「1-9 开头且不超 3 位」。
    if (!/^(0|[1-9]\d{0,2})$/.test(p)) return undefined
    const n = Number(p)
    if (n > 255) return undefined
    out = (out << 8) | n
  }
  return out >>> 0
}

/** 把 IPv6 解析成 16 字节数组。非法返回 `undefined`。 */
function parseIpv6(value: string): Uint8Array | undefined {
  // 只支持标准写法（含 `::` 压缩）。不支持嵌入 IPv4 的 `::ffff:1.2.3.4` 之外的怪写法，
  // 那种会在这里被判非法 —— 宁可拒绝也不要误判成「匹配」。
  const zone = value.indexOf('%')
  const v = zone >= 0 ? value.slice(0, zone) : value
  const halves = v.split('::')
  if (halves.length > 2) return undefined
  const head = (halves[0] ?? '') === '' ? [] : (halves[0] ?? '').split(':')
  const tailRaw = halves.length === 2 ? (halves[1] ?? '') : undefined
  const tail = tailRaw === undefined || tailRaw === '' ? [] : tailRaw.split(':')
  const bad = (xs: string[]): boolean => xs.some((g) => !/^[0-9a-fA-F]{1,4}$/.test(g))
  if (bad(head) || bad(tail)) return undefined
  const fill = 8 - head.length - tail.length
  if (halves.length === 1 && head.length !== 8) return undefined
  if (fill < 0) return undefined
  const groups = [...head, ...Array.from({ length: fill }, () => '0'), ...tail]
  if (groups.length !== 8) return undefined
  const out = new Uint8Array(16)
  for (let i = 0; i < 8; i += 1) {
    const n = parseInt(groups[i] ?? '0', 16)
    out[i * 2] = (n >> 8) & 0xff
    out[i * 2 + 1] = n & 0xff
  }
  return out
}

/** 判断字符串是否是可解析的 IP。 */
export function isIpLiteral(value: string): boolean {
  return parseIpv4(value) !== undefined || parseIpv6(value) !== undefined
}

/**
 * 判断 `ip` 是否落在 `rule` 里。
 *
 * `rule` 可以是：
 * - 精确 IP：`1.2.3.4` / `2001:db8::1`
 * - CIDR：`10.0.0.0/8` / `2001:db8::/32`
 *
 * ⚠️ 协议族必须一致：IPv4 的 ip 不会匹配 IPv6 的规则（反之亦然）。
 * 跨族匹配是最常见的 CIDR 实现缺陷来源。
 */
export function ipMatchesRule(ip: string, rule: string): boolean {
  const slash = rule.indexOf('/')
  const base = slash >= 0 ? rule.slice(0, slash) : rule
  const bitsRaw = slash >= 0 ? Number(rule.slice(slash + 1)) : undefined

  const ip4 = parseIpv4(ip)
  const base4 = parseIpv4(base)
  if (ip4 !== undefined && base4 !== undefined) {
    const bits = bitsRaw === undefined ? 32 : bitsRaw
    if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false
    if (bits === 0) return true
    // ⚠️ JS 的 `<<` 在 32 位处会回绕（`1 << 32` === 1），故 bits===32 必须单独走全等。
    const mask = bits === 32 ? 0xffffffff : (0xffffffff << (32 - bits)) >>> 0
    return ((ip4 & mask) >>> 0) === ((base4 & mask) >>> 0)
  }

  const ip6 = parseIpv6(ip)
  const base6 = parseIpv6(base)
  if (ip6 !== undefined && base6 !== undefined) {
    const bits = bitsRaw === undefined ? 128 : bitsRaw
    if (!Number.isInteger(bits) || bits < 0 || bits > 128) return false
    let remaining = bits
    for (let i = 0; i < 16 && remaining > 0; i += 1) {
      const take = Math.min(8, remaining)
      const mask = take === 8 ? 0xff : (0xff << (8 - take)) & 0xff
      const a = ip6[i] ?? 0
      const b = base6[i] ?? 0
      if ((a & mask) !== (b & mask)) return false
      remaining -= take
    }
    return true
  }

  return false
}

/**
 * 判断来源 IP 是否被允许。
 *
 * ⚠️ **空规则列表 = 允许全部**（这是「不限」的语义，与「全禁」相反）。
 * 把空列表当成「全禁」会让新建的密钥一开始就用不了 —— 那是很糟的默认值。
 */
export function ipAllowed(ip: string, rules: string[]): boolean {
  if (rules.length === 0) return true
  if (ip === '') return false
  return rules.some((r) => ipMatchesRule(ip, r))
}

/**
 * 判断模型是否被允许。
 *
 * 规则里可以写完整 id（`buddy/glm-5.3-flash`）或裸名（`glm-5.3-flash`）；
 * 后者对**任何**供应商的同名模型都算匹配（便于「这个模型允许用」的直觉）。
 */
export function modelAllowed(model: string, rules: string[]): boolean {
  if (rules.length === 0) return true
  const bare = model.includes('/') ? model.slice(model.indexOf('/') + 1) : model
  return rules.some((r) => r === model || r === bare)
}

// ─────────────────────────── 每模型预算（gw.43-45） ───────────────────────────

/** 模型名的裸名部分（`buddy/glm-5.3-flash` → `glm-5.3-flash`）。 */
export function bareModelName(model: string): string {
  return model.includes('/') ? model.slice(model.indexOf('/') + 1) : model
}

/**
 * 查某模型配了的预算上限（token / 窗口）。
 *
 * 先查完整 id 再查裸名，再扫一遍「裸名相同」的键（预算写完整 id、
 * 查询用裸名时也要命中）；都没配（或配了 `0`）返回 `0` = 不限。
 */
export function modelBudgetLimit(limits: ApiKeyLimits, model: string): number {
  const bare = bareModelName(model)
  const direct = limits.modelBudgets[model] ?? limits.modelBudgets[bare]
  if (typeof direct === 'number' && direct > 0) return direct
  for (const [k, v] of Object.entries(limits.modelBudgets)) {
    if (bareModelName(k) === bare && typeof v === 'number' && v > 0) return v
  }
  return 0
}

/**
 * 查某模型本窗口已用的 token（完整 id 与裸名两条账都加起来）。
 *
 * 记账时按调用方传的模型字符串存（`settleUsage` 传完整 id、`countUse` 传原始串），
 * 故比对时把已存键也归一成裸名再算 —— 同一模型的两次记账不会因为写法不同被漏算。
 */
export function modelTokensUsed(usage: ApiKeyUsage, model: string): number {
  const bare = bareModelName(model)
  const tokens = usage.modelTokens ?? {}
  let used = 0
  for (const [k, v] of Object.entries(tokens)) {
    if (k === model || k === bare || bareModelName(k) === bare) used += v
  }
  return used
}

/**
 * 某模型本窗口还剩多少预算（token）。
 *
 * 返回 `undefined` = 该模型没配预算（不限）；窗口已过期时按「新窗口」算
 * （剩余 = 全额 —— 与 `authenticate` 里「窗口过期先重置再判」同一口径）。
 */
export function modelBudgetRemaining(
  limits: ApiKeyLimits,
  usage: ApiKeyUsage,
  model: string,
  now: number,
): number | undefined {
  const limit = modelBudgetLimit(limits, model)
  if (limit <= 0) return undefined
  if (isWindowExpired(usage, limits, now)) return limit
  return Math.max(0, limit - modelTokensUsed(usage, model))
}

/**
 * 预算回落解析（gw.44-45，纯函数）。
 *
 * - 没配预算，或预算还有剩 → 原模型，`exhausted: false`；
 * - 预算用完 → 按 `budgetFallbacks` 链静默切备用模型：每级先看它自己的预算
 *   （有剩、或没配预算都算可用），用完的继续往下走它的回落链；
 *   备用模型必须在密钥的模型白名单里（`limits.models` 非空时），否则跳过；
 * - 全部用完 → `{ model, exhausted: true }`，调用方报 429 预算超限。
 *
 * ⚠️ 花费记到**实际走的模型**头上：调用方把返回的模型名当本次请求的模型继续走，
 * 下游 `settleUsage` 按它记账（见 `server.ts` 的调用点）。
 * ⚠️ 链里出现环（A→B→A）时 `visited` 拦住，不死循环。
 */
export function resolveBudgetFallback(
  limits: ApiKeyLimits,
  usage: ApiKeyUsage,
  model: string,
  now: number,
): { model: string; exhausted: boolean } {
  const remaining = modelBudgetRemaining(limits, usage, model, now)
  if (remaining === undefined || remaining > 0) return { model, exhausted: false }

  // 取某模型的回落链：完整 id、裸名、「裸名相同」的键都算（与预算上限同一口径）。
  const fallbacksFor = (m: string): string[] => {
    const bare = bareModelName(m)
    const out: string[] = [...(limits.budgetFallbacks[m] ?? []), ...(limits.budgetFallbacks[bare] ?? [])]
    for (const [k, v] of Object.entries(limits.budgetFallbacks)) {
      if (k !== m && bareModelName(k) === bare) out.push(...v)
    }
    return out
  }

  const visited = new Set<string>([model, bareModelName(model)])
  const queue: string[] = fallbacksFor(model)
  while (queue.length > 0) {
    const candidate = queue.shift()!
    const bare = bareModelName(candidate)
    if (visited.has(candidate) || visited.has(bare)) continue
    visited.add(candidate)
    visited.add(bare)
    // 白名单外的备用模型不能偷渡：跳过，继续找下一个。
    if (!modelAllowed(candidate, limits.models)) continue
    const candRemaining = modelBudgetRemaining(limits, usage, candidate, now)
    if (candRemaining === undefined || candRemaining > 0) return { model: candidate, exhausted: false }
    // 该级也用完了：把它的回落链接进队列（链式降级，gw.45）。
    queue.push(...fallbacksFor(candidate))
  }
  return { model, exhausted: true }
}

/** 配额判定结果。 */
export type QuotaVerdict =
  | { ok: true }
  | { ok: false; reason: 'expired' | 'disabled' | 'ip' | 'model' | 'requests' | 'tokens'; message: string }

/** 用量是否已超窗口 → 需要重置。 */
export function isWindowExpired(usage: ApiKeyUsage, limits: ApiKeyLimits, now: number): boolean {
  // ⚠️ `windowHours === 0` = **永不重置**（累计额度）。这是合法配置，
  // 不能用 `if (!windowHours) return ...` 之类的 falsy 判断吃掉它。
  if (limits.windowHours <= 0) return usage.windowStart === 0
  if (usage.windowStart === 0) return false
  return now - usage.windowStart >= limits.windowHours * 60 * 60 * 1000
}

/** 把用量归零并开一个新窗口。 */
export function resetUsageWindow(usage: ApiKeyUsage, now: number): ApiKeyUsage {
  return {
    ...emptyApiKeyUsage(),
    windowStart: now,
    // 保留「最后一次使用」的观察值：它是诊断信息，不该因为换窗口就丢失
    lastAt: usage.lastAt,
    lastIp: usage.lastIp,
    lastModel: usage.lastModel,
    // gw.54：软上限三档窗口**按自己的时钟滚动**，不随主窗口重置而清零。
    soft5h: usage.soft5h,
    softDay: usage.softDay,
    soft7d: usage.soft7d,
  }
}

/**
 * 生效中的限制（gw.40 临时提额）。
 *
 * 临时提额在 `tempUntil` 之前把上限**顶上去**（只加不减）；
 * 到期或没配时原样返回基础限制。**纯函数**：不改库、不写回，
 * 到期自动失效就是靠「每次现算」实现的。
 *
 * ⚠️ 未配临时提额时返回的**就是原对象**（不复制）：调用方只读，不改。
 */
export function effectiveLimits(record: ApiKeyRecord, now: number): ApiKeyLimits {
  const { limits } = record
  if (limits.tempUntil <= 0 || now >= limits.tempUntil) return limits
  if (limits.tempMaxTokens <= 0 && limits.tempMaxRequests <= 0) return limits
  return {
    ...limits,
    maxTokens: Math.max(limits.maxTokens, limits.tempMaxTokens),
    maxRequests: Math.max(limits.maxRequests, limits.tempMaxRequests),
  }
}

/**
 * 这把密钥的归属人能不能管密钥（gw.37 继承）。
 *
 * 管理接口访问按归属用户的角色算：归属管理员（`ownerRole === 'admin'`）
 * 的密钥能管密钥用户和团队；普通归属人的密钥不能。
 * 模型访问仍按密钥自身的 `limits.models` 算，不在这里。
 */
export function keyCanManageKeys(record: ApiKeyRecord): boolean {
  return record.ownerRole === 'admin'
}

/** 这把密钥是否到了定时轮换时间（gw.39）。`rotateAt = 0` = 没排轮换，永不到期。 */
export function isRotationDue(record: ApiKeyRecord, now: number): boolean {
  return record.rotateAt > 0 && now >= record.rotateAt
}

/**
 * 按轮换间隔算下一次轮换时刻（gw.39）。
 *
 * 锚点是上次轮换（没有就按创建时间）；`rotateIntervalDays = 0` = 不排。
 * 返回 `0` 表示不排定时轮换。
 */
export function nextRotationAt(record: ApiKeyRecord): number {
  if (record.rotateIntervalDays <= 0) return 0
  const anchor = record.lastRotatedAt > 0 ? record.lastRotatedAt : record.createdAt
  if (anchor <= 0) return 0
  return anchor + record.rotateIntervalDays * 24 * 60 * 60 * 1000
}

// ─────────────────────────── 软上限三档窗口（gw.54） ───────────────────────────

/** 软上限三档窗口长（毫秒）：5 小时 / 日 / 7 日。 */
export const SOFT_CAP_WINDOWS_MS = {
  h5: 5 * 60 * 60 * 1000,
  day: 24 * 60 * 60 * 1000,
  d7: 7 * 24 * 60 * 60 * 1000,
} as const

/** 一档软上限的展示状态。 */
export interface SoftCapStatus {
  /** 上限（token，`0` = 这档没开）。 */
  limit: number
  /** 本窗口已用 token。 */
  used: number
  /** 是否已超（只用于展示/告警，**不拦请求**）。 */
  exceeded: boolean
}

/** 三档软上限的展示状态（`limit` 全 0 = 软上限没开）。 */
export interface SoftCapsStatus {
  h5: SoftCapStatus
  day: SoftCapStatus
  d7: SoftCapStatus
}

/** 滚动一档软上限窗口：窗口过期就重开（旧计数丢弃），再累加本次 token。 */
function rollSoftCapWindow(window: SoftCapWindow, tokens: number, windowMs: number, now: number): SoftCapWindow {
  if (tokens <= 0) return window
  if (window.start === 0 || now - window.start >= windowMs) {
    return { start: now, tokens }
  }
  return { start: window.start, tokens: window.tokens + tokens }
}

/**
 * 把本次请求的 token 记进三档软上限窗口（gw.54「请求后才扣减」）。
 *
 * ⚠️ 只在**请求结束补 token**时调（`adjustApiKeyTokens` 里），
 * 放行时 token 还是 0，记了也没意义。返回新用量（不改入参）。
 */
export function recordSoftCapTokens(usage: ApiKeyUsage, tokens: number, now: number): ApiKeyUsage {
  if (tokens <= 0) return usage
  return {
    ...usage,
    soft5h: rollSoftCapWindow(usage.soft5h, tokens, SOFT_CAP_WINDOWS_MS.h5, now),
    softDay: rollSoftCapWindow(usage.softDay, tokens, SOFT_CAP_WINDOWS_MS.day, now),
    soft7d: rollSoftCapWindow(usage.soft7d, tokens, SOFT_CAP_WINDOWS_MS.d7, now),
  }
}

/** 读一档软上限的当前状态（窗口过期算 0，避免「上一窗口超了、新窗口还亮红灯」）。 */
function softCapStatusOf(window: SoftCapWindow, limit: number, windowMs: number, now: number): SoftCapStatus {
  if (limit <= 0) return { limit, used: 0, exceeded: false }
  const used = window.start === 0 || now - window.start >= windowMs ? 0 : window.tokens
  return { limit, used, exceeded: used >= limit }
}

/**
 * 三档软上限的当前状态（gw.54）。
 *
 * ⚠️ **只读不拦**：调用方只拿它展示/告警，绝不能拿 `exceeded` 去拒请求 ——
 * 软上限的语义就是「超了也放行」，硬拦要走 `checkQuota` 的主窗口。
 */
export function checkSoftCaps(record: ApiKeyRecord, usage: ApiKeyUsage, now: number): SoftCapsStatus {
  return {
    h5: softCapStatusOf(usage.soft5h, record.limits.softCap5hTokens, SOFT_CAP_WINDOWS_MS.h5, now),
    day: softCapStatusOf(usage.softDay, record.limits.softCapDayTokens, SOFT_CAP_WINDOWS_MS.day, now),
    d7: softCapStatusOf(usage.soft7d, record.limits.softCap7dTokens, SOFT_CAP_WINDOWS_MS.d7, now),
  }
}

/**
 * 用量配额判定（**纯函数**，便于单测）。
 *
 * @param usage - 应当是**已经按窗口重置过**的计数。
 */
export function checkQuota(
  record: ApiKeyRecord,
  usage: ApiKeyUsage,
  ip: string,
  model: string,
  now: number,
): QuotaVerdict {
  // gw.40：判定按**生效中的限制**（临时提额期内按顶上去的上限算）。
  const limits = effectiveLimits(record, now)
  if (!record.enabled) return { ok: false, reason: 'disabled', message: '这把 API Key 已被停用' }
  if (limits.expiresAt > 0 && now >= limits.expiresAt) {
    return { ok: false, reason: 'expired', message: '这把 API Key 已过期' }
  }
  if (!ipAllowed(ip, limits.allowedIps)) {
    return { ok: false, reason: 'ip', message: `来源 IP ${ip || '(未知)'} 不在允许列表内` }
  }
  // ⚠️ 模型判定只在**调用方传了模型**时做：`/v1/models` 没有 model 参数，
  // 传空串时不该被模型白名单拒掉（那会让用户「连列表都拉不到」）。
  if (model !== '' && !modelAllowed(model, limits.models)) {
    return { ok: false, reason: 'model', message: `模型 ${model} 不在允许列表内` }
  }
  if (limits.maxRequests > 0 && usage.requests >= limits.maxRequests) {
    return { ok: false, reason: 'requests', message: `已达请求数上限（${limits.maxRequests}）` }
  }
  if (limits.maxTokens > 0 && usage.inputTokens + usage.outputTokens >= limits.maxTokens) {
    return { ok: false, reason: 'tokens', message: `已达 token 上限（${limits.maxTokens}）` }
  }
  return { ok: true }
}

/** 面板展示用的视图对象（**绝不含 hash**）。 */
export interface ApiKeyView {
  id: string
  name: string
  prefix: string
  createdAt: number
  lastUsedAt: number
  enabled: boolean
  limits: ApiKeyLimits
  usage: ApiKeyUsage
  /** 窗口起点的可读时间（面板直接显示，避免前端各算一份）。 */
  windowStartAt: number
  /** 归属人（gw.36/gw.37）。 */
  owner: string
  /** 归属人角色（`admin` 能管密钥，见 `keyCanManageKeys`）。 */
  ownerRole: 'admin' | 'user'
  /** 下一次定时轮换时刻（gw.39，`0` = 没排）。 */
  rotateAt: number
  /** 轮换间隔（天，`0` = 不定时轮换）。 */
  rotateIntervalDays: number
  /** 上一次轮换时刻（`0` = 从未轮换）。 */
  lastRotatedAt: number
  /** 是否到了定时轮换时间（gw.39）。 */
  rotationDue: boolean
  /** 三档软上限状态（gw.54，只展示不拦请求）。 */
  softCaps: SoftCapsStatus
}

/** 把记录 + 用量合成面板视图（**剥掉 hash**）。 */
export function toApiKeyView(record: ApiKeyRecord, usage: ApiKeyUsage, now: number = Date.now()): ApiKeyView {
  return {
    id: record.id,
    name: record.name,
    prefix: record.prefix,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt,
    enabled: record.enabled,
    limits: record.limits,
    usage,
    windowStartAt: usage.windowStart,
    owner: record.owner,
    ownerRole: record.ownerRole,
    rotateAt: record.rotateAt,
    rotateIntervalDays: record.rotateIntervalDays,
    lastRotatedAt: record.lastRotatedAt,
    rotationDue: isRotationDue(record, now),
    softCaps: checkSoftCaps(record, usage, now),
  }
}
