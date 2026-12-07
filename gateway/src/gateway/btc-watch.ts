/**
 * BTC 盯盘（只看不下单）。
 *
 * 每 5 分钟（FC 定时触发器，见 `runScheduledJobs`）查一次 BTC 现价，
 * 记历史、按配置的条件记提醒；面板（page工作台 · BTC 盯盘页）只读展示，
 * 提醒条件也在面板上改。
 *
 * ## 行情接口（2026-11-19 本机实测）
 *
 * - 币安 `GET api.binance.com/api/v3/ticker/24hr?symbol=BTCUSDT` ——
 *   本机直接报 `Service unavailable from a restricted location`（地域限制），
 *   FC 在杭州同样大概率不通，**不用**。
 * - OKX `GET www.okx.com/api/v5/market/ticker?instId=BTC-USDT` —— 通，
 *   返回 `last`（现价）与 `open24h`（24h 开盘价），24h 涨跌幅现算：
 *   `(last - open24h) / open24h * 100`。**主用**。
 * - CoinGecko `GET api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd&include_24hr_change=true`
 *   —— 通，返回 `usd` 与 `usd_24h_change`。**备用**（OKX 不通时才调）。
 *
 * 两个都不需要 KEY。每次只调一家（主用通了就不调备用），单次超时 10 秒，
 * 失败只记 `lastError`、等下个 5 分钟再试，不重试轰炸。
 *
 * ## 存储
 *
 * 状态整份存在 kv 表 `btc:watch`（经 `AccountPool.get/setBtcWatchState`），
 * 不放内存（FC 实例随时回收）。历史只留最近 288 条（24 小时），提醒只留
 * 最近 50 条。
 *
 * ## 防重复提醒
 *
 * 每条规则记一个 `active`（当前是否正处于触发态）：价格在条件一侧时只在
 * 刚穿过去那次记一条，之后每 5 分钟不再重复记；价格回到条件另一侧后 `active`
 * 清掉，下次再穿过去才重新记。
 *
 * ## 策略信号（只看不下单，信号只供手动下单参考）
 *
 * 每 5 分钟查价时，顺带取 BTC 最近 100 根 5m K 线（OKX 公开接口，
 * `GET /api/v5/market/candles?instId=BTC-USDT&bar=5m&limit=100`，不要 KEY；
 * 返回倒序数组 `[ts, open, high, low, close, vol, ... , confirm]`，
 * `confirm='0'` 是正在走的那根，直接丢掉，只用已收完的 K 线），
 * 用收盘价算三个策略（参数写死，页面上写明白）：
 * - 均线（MA7/MA25）：MA7 上穿 MA25 = 买入，下穿 = 卖出，否则持有；
 * - RSI（14，Wilder 平滑）：< 30 = 买入（超卖），> 70 = 卖出（超买），否则持有；
 * - MACD（12,26,9）：DIF 上穿 DEA = 买入，下穿 = 卖出，否则持有。
 * 交叉只看最近两根**已收完**的 K 线，正在走的那根不算。三个策略互相独立，
 * 不合成总信号。任一策略信号翻转时在提醒记录里记一条（沿用 alerts 数组），
 * 同时进 signalHistory（最近 20 条）；信号没变就不记。K 线不足时只给持有，
 * 不编买入卖出。OKX K 线不通就记 `candleError`、信号保持上次的值；
 * CoinGecko 没有 K 线，不做备用。
 */

export const BTC_WATCH_KV_KEY = 'btc:watch'
/** 历史最多留几条（每 5 分钟一条，288 条 = 24 小时）。 */
export const BTC_HISTORY_MAX = 288
/** 提醒记录最多留几条。 */
export const BTC_ALERTS_MAX = 50
/** 单次行情请求超时（毫秒）。 */
export const BTC_FETCH_TIMEOUT_MS = 10_000
/** OKX 行情地址（主用）。 */
export const OKX_TICKER_URL = 'https://www.okx.com/api/v5/market/ticker?instId=BTC-USDT'
/** K 线周期（OKX bar 参数）；周期变了要清空旧收盘价重攒，见 checkBtcWatch。 */
export const BTC_CANDLE_BAR = '5m'
/** OKX 5m K 线地址（公开接口，不要 KEY）。 */
export const OKX_CANDLES_URL = 'https://www.okx.com/api/v5/market/candles?instId=BTC-USDT&bar=5m&limit=100'
/** CoinGecko 行情地址（备用）。 */
export const COINGECKO_PRICE_URL =
  'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd&include_24hr_change=true'
/** 收盘价序列最多留几根（算信号最多要 35 根，留 100 根有余量）。 */
export const BTC_CLOSES_MAX = 100
/** 信号翻转记录最多留几条。 */
export const BTC_SIGNAL_HISTORY_MAX = 20

/** 策略信号。 */
export type BtcSignal = 'buy' | 'sell' | 'hold'
/** 策略 key。 */
export type BtcStrategyKey = 'ma' | 'rsi' | 'macd'

/** 一个策略的当前信号。 */
export interface BtcStrategySignal {
  signal: BtcSignal
  /** 展示用的数值：ma={ma7,ma25}，rsi={rsi}，macd={dif,dea}；K 线不足时为 null。 */
  value: { ma7?: number; ma25?: number; rsi?: number; dif?: number; dea?: number } | null
  /** 最近一次算出信号的毫秒时间戳（0 = 还没算出过）。 */
  updatedAt: number
}

/** 一条信号翻转记录。 */
export interface BtcSignalChange {
  /** 毫秒时间戳。 */
  ts: number
  /** 哪个策略。 */
  strategy: BtcStrategyKey
  /** 旧信号 → 新信号。 */
  from: BtcSignal
  to: BtcSignal
  /** 翻转时的现价（美元）。 */
  price: number
}

/** 一根已收完的 5m K 线（只取时间戳与收盘价）。 */
export interface BtcCandle {
  ts: number
  close: number
}

/** 提醒条件：全空 = 只显示价格、不提醒。 */
export interface BtcWatchConfig {
  /** 总开关（false = 一条提醒都不记，历史照常记）。 */
  enabled: boolean
  /** 高于此价提醒（美元，null = 不设）。 */
  above: number | null
  /** 低于此价提醒（美元，null = 不设）。 */
  below: number | null
  /** 24h 涨跌幅绝对值超过此数提醒（%，null = 不设）。 */
  changePct: number | null
}

/** 一个历史点（每 5 分钟一条）。 */
export interface BtcHistoryPoint {
  /** 毫秒时间戳。 */
  ts: number
  /** 现价（美元）。 */
  price: number
  /** 24h 涨跌幅（%）。 */
  change24h: number
}

/** 一条提醒记录。 */
export interface BtcAlert {
  /** 毫秒时间戳。 */
  ts: number
  /** 触发时的现价（美元）。 */
  price: number
  /** 触发的规则（价格提醒三条 + 策略翻转三条）。 */
  rule: 'above' | 'below' | 'changePct' | 'ma' | 'rsi' | 'macd'
  /** 给人看的文案。 */
  text: string
}

/** 盯盘整份状态（kv 里只存这一份）。 */
export interface BtcWatchState {
  config: BtcWatchConfig
  history: BtcHistoryPoint[]
  alerts: BtcAlert[]
  /** 各规则当前是否正处于触发态（防重复提醒用）。 */
  active: { above: boolean; below: boolean; changePct: boolean }
  /** 最近一次查到的现价（美元，null = 从未查到过）。 */
  price: number | null
  /** 最近一次查到的 24h 涨跌幅（%，null = 从未查到过）。 */
  change24h: number | null
  /** 最近一次成功查到价的毫秒时间戳（0 = 从未查到过）。 */
  updatedAt: number
  /** 最近一次查价失败的原因（空串 = 无失败记录）。 */
  lastError: string
  /** 最近一次查价失败的毫秒时间戳（0 = 无）。 */
  lastErrorAt: number
  /** 最近 100 根已收完的 5m K 线收盘价（时间升序，只供算策略信号用）。 */
  closes: number[]
  /** closes 里最新一根 K 线的毫秒时间戳（0 = 还没有）。 */
  closesAt: number
  /** closes 里收盘价对应的 K 线周期（'5m'）；周期变了就清空重攒，避免 1h 与 5m 混算。 */
  closesBar: string
  /** 三个策略的当前信号。 */
  strategies: Record<BtcStrategyKey, BtcStrategySignal>
  /** 最近 20 条信号翻转记录。 */
  signalHistory: BtcSignalChange[]
  /** 最近一次 K 线查取失败的原因（空串 = 无失败记录）。 */
  candleError: string
  /** 最近一次 K 线查取失败的毫秒时间戳（0 = 无）。 */
  candleErrorAt: number
}

/** 默认配置：全空 = 只显示价格、不提醒。 */
export function defaultBtcWatchConfig(): BtcWatchConfig {
  return { enabled: true, above: null, below: null, changePct: null }
}

export function emptyBtcWatchState(): BtcWatchState {
  return {
    config: defaultBtcWatchConfig(),
    history: [],
    alerts: [],
    active: { above: false, below: false, changePct: false },
    price: null,
    change24h: null,
    updatedAt: 0,
    lastError: '',
    lastErrorAt: 0,
    closes: [],
    closesAt: 0,
    closesBar: '',
    strategies: {
      ma: { signal: 'hold', value: null, updatedAt: 0 },
      rsi: { signal: 'hold', value: null, updatedAt: 0 },
      macd: { signal: 'hold', value: null, updatedAt: 0 },
    },
    signalHistory: [],
    candleError: '',
    candleErrorAt: 0,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function finitePositive(value: unknown): number | undefined {
  const n = finiteNumber(value)
  return n !== undefined && n > 0 ? n : undefined
}

/**
 * 校验面板提交的提醒条件。
 *
 * 接受的形状：`{enabled?, above?, below?, changePct?}`，三条规则缺省/null
 * 都表示「不设」。`above`/`below` 必须是正数、且 `above > below`；
 * `changePct` 必须是 0–100 的数。不合法返回 `ok: false` + 原因。
 */
export function parseBtcConfig(
  input: unknown,
): { ok: true; config: BtcWatchConfig } | { ok: false; error: string } {
  if (!isRecord(input)) return { ok: false, error: '配置必须是 JSON 对象' }
  const enabledRaw = input['enabled']
  const enabled = enabledRaw === undefined ? true : enabledRaw
  if (typeof enabled !== 'boolean') return { ok: false, error: 'enabled 必须是 true/false' }

  const readRule = (key: string): number | null | 'invalid' => {
    const v = input[key]
    if (v === undefined || v === null) return null
    const n = finiteNumber(v)
    return n === undefined ? 'invalid' : n
  }
  const above = readRule('above')
  const below = readRule('below')
  const changePct = readRule('changePct')
  if (above === 'invalid') return { ok: false, error: '高于价提醒必须是正数（美元），不设就留空' }
  if (below === 'invalid') return { ok: false, error: '低于价提醒必须是正数（美元），不设就留空' }
  if (changePct === 'invalid') return { ok: false, error: '涨跌幅提醒必须是数字（%），不设就留空' }
  if (above !== null && above <= 0) return { ok: false, error: '高于价提醒必须是正数（美元）' }
  if (below !== null && below <= 0) return { ok: false, error: '低于价提醒必须是正数（美元）' }
  if (above !== null && below !== null && above <= below) {
    return { ok: false, error: '高于价必须大于低于价' }
  }
  if (changePct !== null && (changePct < 0 || changePct > 100)) {
    return { ok: false, error: '涨跌幅提醒必须在 0–100 之间（%）' }
  }
  return { ok: true, config: { enabled, above, below, changePct } }
}

/** 读出来的状态归一化：形状不对按空状态处理，不抛错；超长的历史/提醒截掉。 */
export function normalizeBtcWatchState(raw: unknown): BtcWatchState {
  const empty = emptyBtcWatchState()
  if (!isRecord(raw)) return empty
  const configRaw = raw['config']
  const config = isRecord(configRaw)
    ? {
        enabled: typeof configRaw['enabled'] === 'boolean' ? configRaw['enabled'] : true,
        above: finitePositive(configRaw['above']) ?? null,
        below: finitePositive(configRaw['below']) ?? null,
        changePct:
          typeof configRaw['changePct'] === 'number' &&
          Number.isFinite(configRaw['changePct']) &&
          configRaw['changePct'] >= 0 &&
          configRaw['changePct'] <= 100
            ? configRaw['changePct']
            : null,
      }
    : empty.config
  // above <= below 的脏配置不进状态（当成没设）。
  if (config.above !== null && config.below !== null && config.above <= config.below) {
    config.above = null
    config.below = null
  }
  const readPoints = (key: string, max: number): BtcHistoryPoint[] => {
    const arr = raw[key]
    if (!Array.isArray(arr)) return []
    const out: BtcHistoryPoint[] = []
    for (const item of arr) {
      if (!isRecord(item)) continue
      const ts = finiteNumber(item['ts'])
      const price = finiteNumber(item['price'])
      const change24h = finiteNumber(item['change24h'])
      if (ts === undefined || price === undefined || change24h === undefined) continue
      out.push({ ts, price, change24h })
    }
    return out.slice(-max)
  }
  const readAlerts = (key: string, max: number): BtcAlert[] => {
    const arr = raw[key]
    if (!Array.isArray(arr)) return []
    const out: BtcAlert[] = []
    for (const item of arr) {
      if (!isRecord(item)) continue
      const ts = finiteNumber(item['ts'])
      const price = finiteNumber(item['price'])
      const rule = item['rule']
      const text = item['text']
      if (ts === undefined || price === undefined) continue
      if (rule !== 'above' && rule !== 'below' && rule !== 'changePct' && rule !== 'ma' && rule !== 'rsi' && rule !== 'macd') continue
      if (typeof text !== 'string' || text === '') continue
      out.push({ ts, price, rule, text })
    }
    return out.slice(-max)
  }
  const readCloses = (max: number): number[] => {
    const arr = raw['closes']
    if (!Array.isArray(arr)) return []
    const out: number[] = []
    for (const item of arr) {
      const n = finiteNumber(item)
      if (n === undefined || n <= 0) continue
      out.push(n)
    }
    return out.slice(-max)
  }
  const readStrategies = (): Record<BtcStrategyKey, BtcStrategySignal> => {
    const out = empty.strategies
    const rawStrategies = raw['strategies']
    if (!isRecord(rawStrategies)) return out
    for (const key of ['ma', 'rsi', 'macd'] as const) {
      const item = rawStrategies[key]
      if (!isRecord(item)) continue
      const signal = item['signal']
      if (signal !== 'buy' && signal !== 'sell' && signal !== 'hold') continue
      let value: BtcStrategySignal['value'] = null
      const valueRaw = item['value']
      if (isRecord(valueRaw)) {
        const picked: { ma7?: number; ma25?: number; rsi?: number; dif?: number; dea?: number } = {}
        for (const k of ['ma7', 'ma25', 'rsi', 'dif', 'dea'] as const) {
          const n = finiteNumber(valueRaw[k])
          if (n !== undefined) picked[k] = n
        }
        if (Object.keys(picked).length > 0) value = picked
      }
      out[key] = { signal, value, updatedAt: finiteNumber(item['updatedAt']) ?? 0 }
    }
    return out
  }
  const readSignalHistory = (max: number): BtcSignalChange[] => {
    const arr = raw['signalHistory']
    if (!Array.isArray(arr)) return []
    const out: BtcSignalChange[] = []
    for (const item of arr) {
      if (!isRecord(item)) continue
      const ts = finiteNumber(item['ts'])
      const price = finiteNumber(item['price'])
      const strategy = item['strategy']
      const from = item['from']
      const to = item['to']
      if (ts === undefined || price === undefined) continue
      if (strategy !== 'ma' && strategy !== 'rsi' && strategy !== 'macd') continue
      if (from !== 'buy' && from !== 'sell' && from !== 'hold') continue
      if (to !== 'buy' && to !== 'sell' && to !== 'hold') continue
      out.push({ ts, strategy, from, to, price })
    }
    return out.slice(-max)
  }
  const activeRaw = raw['active']
  return {
    config,
    history: readPoints('history', BTC_HISTORY_MAX),
    alerts: readAlerts('alerts', BTC_ALERTS_MAX),
    active: {
      above: isRecord(activeRaw) && activeRaw['above'] === true,
      below: isRecord(activeRaw) && activeRaw['below'] === true,
      changePct: isRecord(activeRaw) && activeRaw['changePct'] === true,
    },
    price: finiteNumber(raw['price']) ?? null,
    change24h: finiteNumber(raw['change24h']) ?? null,
    updatedAt: finiteNumber(raw['updatedAt']) ?? 0,
    lastError: typeof raw['lastError'] === 'string' ? raw['lastError'] : '',
    lastErrorAt: finiteNumber(raw['lastErrorAt']) ?? 0,
    closes: readCloses(BTC_CLOSES_MAX),
    closesAt: finiteNumber(raw['closesAt']) ?? 0,
    closesBar: typeof raw['closesBar'] === 'string' ? raw['closesBar'] : '',
    strategies: readStrategies(),
    signalHistory: readSignalHistory(BTC_SIGNAL_HISTORY_MAX),
    candleError: typeof raw['candleError'] === 'string' ? raw['candleError'] : '',
    candleErrorAt: finiteNumber(raw['candleErrorAt']) ?? 0,
  }
}

/** 美元价格式化（$62,505.20）。 */
export function formatUsd(price: number): string {
  return `$${price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

/** 24h 涨跌幅格式化（带符号，-3.15% / +2.00%）。 */
export function formatChangePct(change24h: number): string {
  const sign = change24h > 0 ? '+' : ''
  return `${sign}${change24h.toFixed(2)}%`
}

/**
 * 查一次 BTC 现价（OKX 主用，CoinGecko 备用）。
 *
 * 返回 `{price, change24h, source}`；两家都失败就抛错（调用方记 lastError，
 * 不重试）。`fetchImpl` 默认全局 fetch，单测可注入 mock。
 */
export async function fetchBtcPrice(
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ price: number; change24h: number; source: 'okx' | 'coingecko' }> {
  // ── 主用 OKX ──
  try {
    const res = await fetchImpl(OKX_TICKER_URL, { signal: AbortSignal.timeout(BTC_FETCH_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`OKX 返回 HTTP ${res.status}`)
    const body = (await res.json()) as unknown
    if (!isRecord(body) || body['code'] !== '0' || !Array.isArray(body['data']) || body['data'].length === 0) {
      throw new Error('OKX 返回格式不对')
    }
    const row = body['data'][0] as unknown
    if (!isRecord(row)) throw new Error('OKX 返回格式不对')
    const last = Number.parseFloat(String(row['last'] ?? ''))
    const open24h = Number.parseFloat(String(row['open24h'] ?? ''))
    if (!Number.isFinite(last) || last <= 0 || !Number.isFinite(open24h) || open24h <= 0) {
      throw new Error('OKX 返回的价格不是数字')
    }
    return { price: last, change24h: ((last - open24h) / open24h) * 100, source: 'okx' }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    // 主用失败记一句日志，马上走备用；备用也失败才抛给调用方。
    console.error(`[btc] OKX 查价失败（${reason}），走 CoinGecko 备用`)
    const res = await fetchImpl(COINGECKO_PRICE_URL, { signal: AbortSignal.timeout(BTC_FETCH_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`OKX 失败（${reason}）；CoinGecko 返回 HTTP ${res.status}`)
    const body = (await res.json()) as unknown
    if (!isRecord(body) || !isRecord(body['bitcoin'])) {
      throw new Error(`OKX 失败（${reason}）；CoinGecko 返回格式不对`)
    }
    const btc = body['bitcoin'] as Record<string, unknown>
    const price = finiteNumber(btc['usd'])
    const change24h = finiteNumber(btc['usd_24h_change'])
    if (price === undefined || price <= 0 || change24h === undefined) {
      throw new Error(`OKX 失败（${reason}）；CoinGecko 返回的价格不是数字`)
    }
    return { price, change24h, source: 'coingecko' }
  }
}

/**
 * 取 BTC 最近 100 根 5m K 线（OKX 公开接口，不要 KEY）。
 *
 * 返回**时间升序**的已收完 K 线（正在走的那根 `confirm='0'` 直接丢掉；
 * 万一 `confirm` 字段缺失，也丢掉最新一根当作未收完）。失败抛错
 * （调用方记 `candleError`，信号保持上次的值，不编数）。
 * `fetchImpl` 默认全局 fetch，单测可注入 mock。
 */
export async function fetchBtcCandles(fetchImpl: typeof fetch = globalThis.fetch): Promise<BtcCandle[]> {
  const res = await fetchImpl(OKX_CANDLES_URL, { signal: AbortSignal.timeout(BTC_FETCH_TIMEOUT_MS) })
  if (!res.ok) throw new Error(`OKX K 线返回 HTTP ${res.status}`)
  const body = (await res.json()) as unknown
  if (!isRecord(body) || body['code'] !== '0' || !Array.isArray(body['data'])) {
    throw new Error('OKX K 线返回格式不对')
  }
  const out: BtcCandle[] = []
  for (const row of body['data'] as unknown[]) {
    if (!Array.isArray(row) || row.length < 5) continue
    const ts = Number(row[0])
    const close = Number.parseFloat(String(row[4] ?? ''))
    if (!Number.isFinite(ts) || ts <= 0 || !Number.isFinite(close) || close <= 0) continue
    // confirm（第 9 列）：'1' 已收完，'0' 正在走；缺失时按未收完处理。
    if (String(row[8] ?? '0') !== '1') continue
    out.push({ ts, close })
  }
  out.sort((a, b) => a.ts - b.ts)
  return out
}

// ─────────────────────────── 策略指标（纯函数，可单测） ───────────────────────────

/** 最后 period 个值的简单均值；不足 period 个返回 null。 */
export function sma(values: number[], period: number): number | null {
  if (values.length < period) return null
  let sum = 0
  for (let i = values.length - period; i < values.length; i += 1) sum += values[i] as number
  return sum / period
}

/**
 * 均线信号（MA7/MA25，收盘价，5m K 线）。
 *
 * 只看最近两根已收完 K 线的交叉：MA7 上穿 MA25 = 买入，下穿 = 卖出，
 * 否则持有。MA25（上一根）要 26 根收盘价，不足只给持有、数值 null。
 */
export function computeMaSignal(closes: number[]): { signal: BtcSignal; ma7: number | null; ma25: number | null } {
  if (closes.length < 26) return { signal: 'hold', ma7: null, ma25: null }
  const prev = closes.slice(0, -1)
  const ma7Now = sma(closes, 7)
  const ma25Now = sma(closes, 25)
  const ma7Prev = sma(prev, 7)
  const ma25Prev = sma(prev, 25)
  if (ma7Now === null || ma25Now === null || ma7Prev === null || ma25Prev === null) {
    return { signal: 'hold', ma7: null, ma25: null }
  }
  let signal: BtcSignal = 'hold'
  if (ma7Prev <= ma25Prev && ma7Now > ma25Now) signal = 'buy'
  else if (ma7Prev >= ma25Prev && ma7Now < ma25Now) signal = 'sell'
  return { signal, ma7: ma7Now, ma25: ma25Now }
}

/**
 * RSI 信号（14，Wilder 平滑，收盘价，5m K 线）。
 *
 * < 30 = 买入（超卖），> 70 = 卖出（超买），否则持有。14 个涨跌幅起算，
 * 不足 15 根收盘价只给持有、数值 null。全涨时 RSI = 100，全平（无涨跌）
 * 时 RSI 按 50 算。
 */
export function computeRsiSignal(closes: number[], period = 14): { signal: BtcSignal; rsi: number | null } {
  if (closes.length < period + 1) return { signal: 'hold', rsi: null }
  let gain = 0
  let loss = 0
  for (let i = 1; i <= period; i += 1) {
    const diff = (closes[i] as number) - (closes[i - 1] as number)
    if (diff > 0) gain += diff
    else loss -= diff
  }
  let avgGain = gain / period
  let avgLoss = loss / period
  for (let i = period + 1; i < closes.length; i += 1) {
    const diff = (closes[i] as number) - (closes[i - 1] as number)
    const g = diff > 0 ? diff : 0
    const l = diff < 0 ? -diff : 0
    avgGain = (avgGain * (period - 1) + g) / period
    avgLoss = (avgLoss * (period - 1) + l) / period
  }
  let rsi: number
  if (avgLoss === 0) {
    rsi = avgGain === 0 ? 50 : 100
  } else {
    const rs = avgGain / avgLoss
    rsi = 100 - 100 / (1 + rs)
  }
  let signal: BtcSignal = 'hold'
  if (rsi < 30) signal = 'buy'
  else if (rsi > 70) signal = 'sell'
  return { signal, rsi }
}

/**
 * EMA 序列（Wilder 式种子：先用前 period 个值的 SMA 做第一点，再用
 * k=2/(period+1) 递推）。返回的第 i 个值对应输入的第 (period-1+i) 个值。
 */
function emaSeries(values: number[], period: number): number[] {
  if (values.length < period) return []
  let sum = 0
  for (let i = 0; i < period; i += 1) sum += values[i] as number
  let prev = sum / period
  const out = [prev]
  const k = 2 / (period + 1)
  for (let i = period; i < values.length; i += 1) {
    prev = (values[i] as number) * k + prev * (1 - k)
    out.push(prev)
  }
  return out
}

/**
 * MACD 信号（12,26,9，收盘价，5m K 线）。
 *
 * DIF = EMA12 - EMA26，DEA = DIF 的 9 日 EMA。DIF 上穿 DEA = 买入，
 * 下穿 = 卖出，否则持有，只看最近两根已收完 K 线。DIF 从第 26 根
 * 收盘价起有定义，DEA 再要 9 个 DIF 值，故至少 35 根收盘价；
 * 不足只给持有、数值 null。
 */
export function computeMacdSignal(closes: number[]): { signal: BtcSignal; dif: number | null; dea: number | null } {
  if (closes.length < 35) return { signal: 'hold', dif: null, dea: null }
  const ema12 = emaSeries(closes, 12)
  const ema26 = emaSeries(closes, 26)
  // ema12[i] 对应 closes[11+i]，ema26[j] 对应 closes[25+j]；DIF 从 closes 下标 25 起。
  const dif: number[] = []
  for (let j = 0; j < ema26.length; j += 1) {
    dif.push((ema12[j + 14] as number) - (ema26[j] as number))
  }
  const deaSeries = emaSeries(dif, 9)
  const n = dif.length
  const difNow = dif[n - 1] as number
  const difPrev = dif[n - 2] as number
  const deaNow = deaSeries[deaSeries.length - 1] as number
  const deaPrev = deaSeries[deaSeries.length - 2] as number
  let signal: BtcSignal = 'hold'
  if (difPrev <= deaPrev && difNow > deaNow) signal = 'buy'
  else if (difPrev >= deaPrev && difNow < deaNow) signal = 'sell'
  return { signal, dif: difNow, dea: deaNow }
}

/** 策略信号翻转的大白话文案（进提醒记录用）。 */
export function strategyFlipText(
  key: BtcStrategyKey,
  to: BtcSignal,
  value: BtcStrategySignal['value'],
): string {
  if (key === 'ma') {
    const ma7 = value?.ma7
    const ma25 = value?.ma25
    const tail = ma7 !== undefined && ma25 !== undefined ? `（MA7 ${formatUsd(ma7)}，MA25 ${formatUsd(ma25)}）` : ''
    if (to === 'buy') return `均线金叉：MA7 上穿 MA25，做多信号${tail}`
    if (to === 'sell') return `均线死叉：MA7 下穿 MA25，做空信号${tail}`
    return `均线信号转为持有${tail}`
  }
  if (key === 'rsi') {
    const rsi = value?.rsi
    const tail = rsi !== undefined ? `（RSI ${rsi.toFixed(1)}）` : ''
    if (to === 'buy') return `RSI 超卖${tail}，做多信号`
    if (to === 'sell') return `RSI 超买${tail}，做空信号`
    return `RSI 回到中性区间${tail}，持有`
  }
  const dif = value?.dif
  const dea = value?.dea
  const tail = dif !== undefined && dea !== undefined ? `（DIF ${dif.toFixed(2)}，DEA ${dea.toFixed(2)}）` : ''
  if (to === 'buy') return `MACD 金叉：DIF 上穿 DEA，做多信号${tail}`
  if (to === 'sell') return `MACD 死叉：DIF 下穿 DEA，做空信号${tail}`
  return `MACD 信号转为持有${tail}`
}

/** 盯盘状态的读写口径（`AccountPool` 实现，结构类型即可，不依赖具体类）。 */
export interface BtcWatchStore {
  getBtcWatchState(): Promise<BtcWatchState>
  setBtcWatchState(state: BtcWatchState): Promise<void>
}

/**
 * 每 5 分钟跑一次的盯盘任务。
 *
 * - 查价失败：只记 `lastError`/`lastErrorAt`，历史与提醒不动，等下个 5 分钟再试。
 * - 查价成功：追加一条历史（只留最近 288 条），按配置记提醒（同规则触发态
 *   内不重复记），更新现价/更新时间。
 * - 从不抛错给 cron：内部已 catch，`runScheduledJobs` 那层也有兜底。
 */
export async function checkBtcWatch(
  store: BtcWatchStore,
  now: number,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<void> {
  const state = await store.getBtcWatchState()
  let quote: { price: number; change24h: number; source: 'okx' | 'coingecko' }
  try {
    quote = await fetchBtcPrice(fetchImpl)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    state.lastError = message
    state.lastErrorAt = now
    await store.setBtcWatchState(state)
    console.error(`[btc] 查价失败：${message}`)
    return
  }
  state.price = quote.price
  state.change24h = quote.change24h
  state.updatedAt = now
  state.lastError = ''
  state.history = [...state.history, { ts: now, price: quote.price, change24h: quote.change24h }].slice(-BTC_HISTORY_MAX)

  if (state.config.enabled) {
    const { above, below, changePct } = state.config
    const triggered: Array<{ rule: 'above' | 'below' | 'changePct'; text: string }> = []
    if (above !== null && quote.price > above) {
      triggered.push({ rule: 'above', text: `BTC 现价 ${formatUsd(quote.price)}，高于提醒价 ${formatUsd(above)}` })
    }
    if (below !== null && quote.price < below) {
      triggered.push({ rule: 'below', text: `BTC 现价 ${formatUsd(quote.price)}，低于提醒价 ${formatUsd(below)}` })
    }
    if (changePct !== null && Math.abs(quote.change24h) > changePct) {
      triggered.push({
        rule: 'changePct',
        text: `BTC 24h 涨跌幅 ${formatChangePct(quote.change24h)}，超过 ±${changePct}%`,
      })
    }
    const rules: Array<'above' | 'below' | 'changePct'> = ['above', 'below', 'changePct']
    for (const rule of rules) {
      const hit = triggered.find((t) => t.rule === rule)
      if (hit !== undefined) {
        // 刚穿过去才记一条；已在触发态内不再重复记。
        if (!state.active[rule]) {
          state.alerts = [...state.alerts, { ts: now, price: quote.price, rule, text: hit.text }].slice(-BTC_ALERTS_MAX)
        }
        state.active[rule] = true
      } else {
        // 回到条件另一侧：触发态清掉，下次再穿过去重新记。
        state.active[rule] = false
      }
    }
  } else {
    // 总开关关了：触发态全清，免得打开开关瞬间把旧态当成新触发。
    state.active = { above: false, below: false, changePct: false }
  }

  // ── 策略信号：顺带取 5m K 线算均线/RSI/MACD ──
  // K 线失败不影响现价与价格提醒：只记 candleError，信号保持上次的值。
  let candles: BtcCandle[] = []
  try {
    candles = await fetchBtcCandles(fetchImpl)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    state.candleError = message
    state.candleErrorAt = now
    console.error(`[btc] K 线失败：${message}，信号保持上次的值`)
  }
  if (candles.length > 0) {
    state.candleError = ''
    // K 线周期变了（比如 1h → 5m）：旧收盘价是另一个周期的，混算会失真，
    // 清空重攒；首跑一次拉回 100 根 5m K 线，当场就能算信号。
    // 周期刚换的这一次不记翻转（旧信号是上个周期算的，和新信号没法比）。
    let periodChanged = false
    if (state.closesBar !== BTC_CANDLE_BAR) {
      state.closes = []
      state.closesAt = 0
      state.closesBar = BTC_CANDLE_BAR
      periodChanged = true
    }
    const fresh = candles.filter((c) => c.ts > state.closesAt)
    if (fresh.length > 0) {
      state.closes = [...state.closes, ...fresh.map((c) => c.close)].slice(-BTC_CLOSES_MAX)
      state.closesAt = fresh[fresh.length - 1]?.ts ?? state.closesAt
    }
    const ma = computeMaSignal(state.closes)
    const rsi = computeRsiSignal(state.closes)
    const macd = computeMacdSignal(state.closes)
    const next: Record<BtcStrategyKey, BtcStrategySignal> = {
      ma: { signal: ma.signal, value: ma.ma7 === null ? null : { ma7: ma.ma7, ma25: ma.ma25 as number }, updatedAt: now },
      rsi: { signal: rsi.signal, value: rsi.rsi === null ? null : { rsi: rsi.rsi }, updatedAt: now },
      macd: { signal: macd.signal, value: macd.dif === null ? null : { dif: macd.dif, dea: macd.dea as number }, updatedAt: now },
    }
    // 任一策略信号翻转：记一条提醒（沿用 alerts 数组）+ 一条翻转记录。
    // 只记两个真实信号之间的翻转（上次还没算出过信号时不记，免得首跑刷屏）；
    // 提醒总开关关了也不记（信号值本身照常更新）；K 线周期刚换也不记。
    if (state.config.enabled && !periodChanged) {
      for (const key of ['ma', 'rsi', 'macd'] as const) {
        const prev = state.strategies[key]
        const curr = next[key]
        if (prev.value === null || prev.signal === curr.signal) continue
        const text = strategyFlipText(key, curr.signal, curr.value)
        state.alerts = [...state.alerts, { ts: now, price: quote.price, rule: key, text }].slice(-BTC_ALERTS_MAX)
        state.signalHistory = [
          ...state.signalHistory,
          { ts: now, strategy: key, from: prev.signal, to: curr.signal, price: quote.price },
        ].slice(-BTC_SIGNAL_HISTORY_MAX)
      }
    }
    state.strategies = next
  }

  await store.setBtcWatchState(state)
  console.log(
    `[btc] ${quote.source} 现价 ${formatUsd(quote.price)}（24h ${formatChangePct(quote.change24h)}）` +
      ` 信号 MA=${state.strategies.ma.signal} RSI=${state.strategies.rsi.signal} MACD=${state.strategies.macd.signal}`,
  )
}

/** `GET /admin/btc/watch` 的返回形状。 */
export function buildBtcWatchView(state: BtcWatchState): {
  price: number | null
  change24h: number | null
  updatedAt: number
  lastError: string
  history: BtcHistoryPoint[]
  alerts: BtcAlert[]
  config: BtcWatchConfig
  strategies: Record<BtcStrategyKey, BtcStrategySignal>
  signalHistory: BtcSignalChange[]
  candleError: string
} {
  return {
    price: state.price,
    change24h: state.change24h,
    updatedAt: state.updatedAt,
    lastError: state.lastError,
    history: state.history,
    alerts: state.alerts,
    config: state.config,
    strategies: state.strategies,
    signalHistory: state.signalHistory,
    candleError: state.candleError,
  }
}
