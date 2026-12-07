/**
 * 公开凭据集中解析（gw.95）。
 *
 * ## 为什么要有它
 *
 * 上游公开 OAuth 凭据、Firebase Web 密钥、Innertube 这类「公开 client key」
 * 以前是各模块自己从 `env` 里读 —— 名字拼错就读不到，换凭据要改多处，
 * 更糟的是有人会顺手把值写成字面量。
 *
 * 本模块是**唯一**的读取入口：
 * - 凭据名先在 `PUBLIC_CREDENTIAL_NAMES` 登记（白名单制）；
 * - 值**只从环境变量读**，代码里绝不写字面量；
 * - 未登记的名字直接抛错（而不是静默返回 `undefined` —— 拼错名字
 *   必须立刻炸出来，而不是让调用方拿着空值去调上游）。
 *
 * ⚠️ 这里管的是**公开**凭据（本来就要发给客户端 / 不怕出现在请求里的 key）。
 * 真正的密钥（`API_KEY`、`CREDENTIAL_KEY`、各家上游 secret）**不在此列**，
 * 它们仍走各自的加密/鉴权路径，绝不进这个函数。
 */


/** 已登记的公开凭据名（白名单：没登记的名字一律拒绝解析）。 */
export const PUBLIC_CREDENTIAL_NAMES = [
  'YOUTUBE_API_KEY',
  'DASHSCOPE_API_KEY',
] as const

export type PublicCredentialName = (typeof PUBLIC_CREDENTIAL_NAMES)[number]

/**
 * 集中解析一个公开凭据（**纯读**，不写任何地方）。
 *
 * @returns 去掉首尾空白后的值；未配 / 空串时 `undefined`。
 * @throws 未登记的凭据名。
 */
export function resolvePublicCred(
  name: PublicCredentialName,
  source: { [K in PublicCredentialName]?: string },
): string | undefined {
  if (!(PUBLIC_CREDENTIAL_NAMES as readonly string[]).includes(name)) {
    throw new Error(`未登记的公开凭据「${name}」（请先在 PUBLIC_CREDENTIAL_NAMES 里登记）`)
  }
  const raw = source[name]
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  return value === '' ? undefined : value
}

/**
 * 解析一个公开凭据，缺失时抛错（调用方需要「没配就明确失败」的场景用）。
 *
 * 抛错文案只写凭据名与「去环境变量里配」，**不**回显任何值。
 */
export function requirePublicCred(
  name: PublicCredentialName,
  source: { [K in PublicCredentialName]?: string },
): string {
  const value = resolvePublicCred(name, source)
  if (value === undefined) {
    throw new Error(`公开凭据「${name}」还没配（请在部署环境变量里配好再试）`)
  }
  return value
}
