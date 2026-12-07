/**
 * 买卖信号 + 模拟盘 v1（BTC + NVDA，只看不下单、只玩虚拟钱）。
 *
 * ## 背景
 *
 * 两个标的都在欧易（OKX）同一个账号下交易：BTC-USDT（现货）和
 * XNVDA-USDT（代币化英伟达股票，现货，USDT 计价）。本模块只读 OKX
 * **公开**行情接口（不要 KEY、不连任何真实 OKX 账号、不下真实单），
 * 信号供手动下单参考，模拟盘只动 KV 里的虚拟 10000 USDT。
 *
 * ## 信号（与 `btc-watch.ts` 同款规则，三个策略互相独立、不合成总分）
 *
 * 每 5 分钟（FC 定时触发器，见 `runScheduledJobs`，与 BTC 盯盘同频）
 * 查一次两个标的的现价，顺带取最近 100 根 5m K 线（OKX 公开接口，
 * 不要 KEY；返回倒序数组 `[ts, open, high, low, close, vol, ... , confirm]`，
 * `confirm='0'` 是正在走的那根，直接丢掉，只用已收完的 K 线），
 * 用收盘价算三个策略（参数写死）：
 * - 均线（MA7/MA25）：MA7 上穿 MA25 = 买入，下穿 = 卖出，否则持有；
 * - RSI（14，Wilder 平滑）：< 30 = 买入（超卖），> 70 = 卖出（超买），否则持有；
 * - MACD（12,26,9）：DIF 上穿 DEA = 买入，下穿 = 卖出，否则持有。
 * 交叉只看最近两根**已收完**的 K 线，正在走的那根不算。任一策略信号
 * 翻转时进 signalHistory（最近 20 条）；信号没变就不记。K 线不足时
 * 只给持有，不编买入卖出。指标函数直接复用 `btc-watch.ts` 的
 * computeMaSignal / computeRsiSignal / computeMacdSignal（与品种无关，
 * 这里不重复写一份）。
 *
 * ## 行情接口（2026-11-24 本机实测，公开接口，不要 KEY）
 *
 * - BTC 现价：复用 `fetchBtcPrice`（OKX 主用，CoinGecko 备用）。
 * - NVDA 现价：OKX `GET www.okx.com/api/v5/market/ticker?instId=XNVDA-USDT`
 *   —— 实测通，`code: '0'`，`last` 约 163.81。**NVDA 没有 CoinGecko
 *   备用**（CoinGecko 没有代币化股票的现价），OKX 不通就只记 lastError、
 *   等下个 5 分钟再试。
 * - K 线：两标的都是 OKX `GET /api/v5/market/candles?instId=<ID>&bar=5m&limit=100`。
 * - 证据：NVDA-USDT-SWAP（股票永续合约）也存在，但 v1 只做现货
 *   XNVDA-USDT，不碰合约。
 *
 * 单次超时 10 秒，失败只记 `lastError`/`candleError`、等下个 5 分钟再试，
 * 不重试轰炸；`checkSignals` 从不抛错给 cron。
 *
 * ## 存储
 *
 * 信号整份存在 kv 表 `signals:watch`（经 `AccountPool.get/setSignalsState`），
 * 模拟盘整份存在 kv 表 `paper:portfolio`（经 `AccountPool.get/setPaperPortfolio`），
 * 不放内存（FC 实例随时回收）。
 *
 * ## 模拟盘 v1
 *
 * 虚拟本金 10000 USDT，不加杠杆、不收手续费。下单价一律取信号页存下的
 * 最新行情价（下单时还没拉到过价就 400 拒绝，不编价格）。买入按加权
 * 平均算成本，卖出按（卖价 - 成本）× 数量记已实现盈亏，卖光就清仓。
 * 金额保留 2 位小数，数量保留 8 位小数。
 */

import {
  BTC_CANDLE_BAR,
  BTC_CLOSES_MAX,
  BTC_FETCH_TIMEOUT_MS,
  BTC_SIGNAL_HISTORY_MAX,
  computeMacdSignal,
  computeMaSignal,
  computeRsiSignal,
  fetchBtcPrice,
  type BtcCandle,
  type BtcSignalChange,
  type BtcStrategyKey,
  type BtcStrategySignal,
} from './btc-watch.js'

export const SIGNALS_KV_KEY = 'signals:watch'
export const PAPER_KV_KEY = 'paper:portfolio'
/** OKX 5m K 线周期（与 BTC 盯盘一致；周期变了要清空旧收盘价重攒）。 */
export const SIGNALS_CANDLE_BAR = BTC_CANDLE_BAR
/** 收盘价序列最多留几根。 */
export const SIGNALS_CLOSES_MAX = BTC_CLOSES_MAX
/** 信号翻转记录最多留几条。 */
export const SIGNALS_HISTORY_MAX = BTC_SIGNAL_HISTORY_MAX
/** 模拟盘虚拟起始本金（USDT）。 */
export const PAPER_STARTING_BALANCE = 10_000

/** 信号标的。 */
export type SignalSymbol = 'BTC' | 'NVDA'
/** 标的 → OKX 现货 instId（XNVDA-USDT 是代币化英伟达股票现货）。 */
export const SIGNAL_INST_IDS: Record<SignalSymbol, string> = {
  BTC: 'BTC-USDT',
  NVDA: 'XNVDA-USDT',
}
export const SIGNAL_SYMBOLS: SignalSymbol[] = ['BTC', 'NVDA']

/** OKX 行情地址（公开接口，不要 KEY）。 */
export function okxTickerUrl(instId: string): string {
  return `https://www.okx.com/api/v5/market/ticker?instId=${instId}`
}
/** OKX 5m K 线地址（公开接口，不要 KEY）。 */
export function okxCandlesUrl(instId: string): string {
  return `https://www.okx.com/api/v5/market/candles?instId=${instId}&bar=5m&limit=100`
}

/** 一个标的的信号状态。 */
export interface SignalSymbolState {
  /** 最近一次查到的现价（美元，null = 从未查到过）。 */
  price: number | null
  /** 最近一次查到的 24h 涨跌幅（%，null = 从未查到过）。 */
  change24h: number | null
  /** 最近一次成功查到价的毫秒时间戳（0 = 从未查到过）。 */
  updatedAt: number
  /** 最近 100 根已收完的 5m K 线收盘价（时间升序，只供算策略信号用）。 */
  closes: number[]
  /** closes 里最新一根 K 线的毫秒时间戳（0 = 还没有）。 */
  closesAt: number
  /** closes 里收盘价对应的 K 线周期（'5m'）；周期变了就清空重攒。 */
  closesBar: string
  /** 三个策略的当前信号。 */
  strategies: Record<BtcStrategyKey, BtcStrategySignal>
  /** 最近 20 条信号翻转记录。 */
  signalHistory: BtcSignalChange[]
  /** 最近一次 K 线查取失败的原因（空串 = 无失败记录）。 */
  candleError: string
  /** 最近一次 K 线查取失败的毫秒时间戳（0 = 无）。 */
  candleErrorAt: number
  /** 最近一次查价失败的原因（空串 = 无失败记录）。 */
  lastError: string
  /** 最近一次查价失败的毫秒时间戳（0 = 无）。 */
  lastErrorAt: number
}

/** 信号整份状态（kv 里只存这一份）。 */
export interface SignalsState {
  symbols: Record<SignalSymbol, SignalSymbolState>
  /** 最近一次任一标的成功查到价的毫秒时间戳（0 = 从未查到过）。 */
  updatedAt: number
}

export function emptySignalSymbolState(): SignalSymbolState {
  return {
    price: null,
    change24h: null,
    updatedAt: 0,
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
    lastError: '',
    lastErrorAt: 0,
  }
}

export function emptySignalsState(): SignalsState {
  return { symbols: { BTC: emptySignalSymbolState(), NVDA: emptySignalSymbolState() }, updatedAt: 0 }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function normalizeSymbolState(raw: unknown): SignalSymbolState {
  const empty = emptySignalSymbolState()
  if (!isRecord(raw)) return empty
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
  return {
    price: finiteNumber(raw['price']) ?? null,
    change24h: finiteNumber(raw['change24h']) ?? null,
    updatedAt: finiteNumber(raw['updatedAt']) ?? 0,
    closes: readCloses(SIGNALS_CLOSES_MAX),
    closesAt: finiteNumber(raw['closesAt']) ?? 0,
    closesBar: typeof raw['closesBar'] === 'string' ? raw['closesBar'] : '',
    strategies: readStrategies(),
    signalHistory: readSignalHistory(SIGNALS_HISTORY_MAX),
    candleError: typeof raw['candleError'] === 'string' ? raw['candleError'] : '',
    candleErrorAt: finiteNumber(raw['candleErrorAt']) ?? 0,
    lastError: typeof raw['lastError'] === 'string' ? raw['lastError'] : '',
    lastErrorAt: finiteNumber(raw['lastErrorAt']) ?? 0,
  }
}

/** 读出来的信号状态归一化：形状不对按空状态处理，不抛错；超长的收盘价/翻转记录截掉。 */
export function normalizeSignalsState(raw: unknown): SignalsState {
  const empty = emptySignalsState()
  if (!isRecord(raw)) return empty
  const rawSymbols = raw['symbols']
  if (!isRecord(rawSymbols)) return empty
  return {
    symbols: {
      BTC: normalizeSymbolState(rawSymbols['BTC']),
      NVDA: normalizeSymbolState(rawSymbols['NVDA']),
    },
    updatedAt: finiteNumber(raw['updatedAt']) ?? 0,
  }
}

/**
 * 查一次单个标的的现价（OKX 公开接口，不要 KEY）。
 *
 * BTC 复用 `fetchBtcPrice`（OKX 主用，CoinGecko 备用）；NVDA 只走 OKX，
 * 没有备用（CoinGecko 没有代币化股票现价），失败就抛错（调用方记
 * lastError，不重试）。`fetchImpl` 默认全局 fetch，单测可注入 mock。
 */
export async function fetchSignalTicker(
  symbol: SignalSymbol,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ price: number; change24h: number; source: 'okx' | 'coingecko' }> {
  if (symbol === 'BTC') return fetchBtcPrice(fetchImpl)
  const res = await fetchImpl(okxTickerUrl(SIGNAL_INST_IDS.NVDA), {
    signal: AbortSignal.timeout(BTC_FETCH_TIMEOUT_MS),
  })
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
}

/**
 * 取一个标的最近 100 根 5m K 线（OKX 公开接口，不要 KEY）。
 *
 * 返回**时间升序**的已收完 K 线（正在走的那根 `confirm='0'` 直接丢掉；
 * 万一 `confirm` 字段缺失，也丢掉最新一根当作未收完）。失败抛错
 * （调用方记 `candleError`，信号保持上次的值，不编数）。
 * `fetchImpl` 默认全局 fetch，单测可注入 mock。
 */
export async function fetchSignalCandles(
  symbol: SignalSymbol,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<BtcCandle[]> {
  const res = await fetchImpl(okxCandlesUrl(SIGNAL_INST_IDS[symbol]), {
    signal: AbortSignal.timeout(BTC_FETCH_TIMEOUT_MS),
  })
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

/** 信号状态的读写口径（`AccountPool` 实现，结构类型即可，不依赖具体类）。 */
export interface SignalsStore {
  getSignalsState(): Promise<SignalsState>
  setSignalsState(state: SignalsState): Promise<void>
}

/**
 * 每 5 分钟跑一次的信号任务（与 BTC 盯盘同频，见 `runScheduledJobs`）。
 *
 * 两个标的各自独立：一个标的查价失败只记它自己的 `lastError`，不影响
 * 另一个标的；查价失败时该标的的 K 线也不拉（与 checkBtcWatch 同款
 * 纪律：没拿到现价就等下个 5 分钟）。K 线失败只记 `candleError`，
 * 信号保持上次的值。从不抛错给 cron。
 */
export async function checkSignals(
  store: SignalsStore,
  now: number,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<void> {
  let state: SignalsState
  try {
    state = await store.getSignalsState()
  } catch (error) {
    console.error(`[signals] 读信号状态失败：${error instanceof Error ? error.message : String(error)}`)
    return
  }
  for (const symbol of SIGNAL_SYMBOLS) {
    const sub = state.symbols[symbol]
    let quote: { price: number; change24h: number; source: 'okx' | 'coingecko' }
    try {
      quote = await fetchSignalTicker(symbol, fetchImpl)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      sub.lastError = message
      sub.lastErrorAt = now
      console.error(`[signals] ${symbol} 查价失败：${message}`)
      continue
    }
    sub.price = quote.price
    sub.change24h = quote.change24h
    sub.updatedAt = now
    sub.lastError = ''
    state.updatedAt = now

    let candles: BtcCandle[] = []
    try {
      candles = await fetchSignalCandles(symbol, fetchImpl)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      sub.candleError = message
      sub.candleErrorAt = now
      console.error(`[signals] ${symbol} K 线失败：${message}，信号保持上次的值`)
      continue
    }
    if (candles.length === 0) continue
    sub.candleError = ''
    // K 线周期变了：旧收盘价是另一个周期的，混算会失真，清空重攒；
    // 周期刚换的这一次不记翻转（旧信号是上个周期算的，和新信号没法比）。
    let periodChanged = false
    if (sub.closesBar !== SIGNALS_CANDLE_BAR) {
      sub.closes = []
      sub.closesAt = 0
      sub.closesBar = SIGNALS_CANDLE_BAR
      periodChanged = true
    }
    const fresh = candles.filter((c) => c.ts > sub.closesAt)
    if (fresh.length > 0) {
      sub.closes = [...sub.closes, ...fresh.map((c) => c.close)].slice(-SIGNALS_CLOSES_MAX)
      sub.closesAt = fresh[fresh.length - 1]?.ts ?? sub.closesAt
    }
    const ma = computeMaSignal(sub.closes)
    const rsi = computeRsiSignal(sub.closes)
    const macd = computeMacdSignal(sub.closes)
    const next: Record<BtcStrategyKey, BtcStrategySignal> = {
      ma: { signal: ma.signal, value: ma.ma7 === null ? null : { ma7: ma.ma7, ma25: ma.ma25 as number }, updatedAt: now },
      rsi: { signal: rsi.signal, value: rsi.rsi === null ? null : { rsi: rsi.rsi }, updatedAt: now },
      macd: { signal: macd.signal, value: macd.dif === null ? null : { dif: macd.dif, dea: macd.dea as number }, updatedAt: now },
    }
    // 任一策略信号翻转：记一条翻转记录。只记两个真实信号之间的翻转
    // （上次还没算出过信号时不记，免得首跑刷屏）；周期刚换也不记。
    if (!periodChanged) {
      for (const key of ['ma', 'rsi', 'macd'] as const) {
        const prev = sub.strategies[key]
        const curr = next[key]
        if (prev.value === null || prev.signal === curr.signal) continue
        sub.signalHistory = [
          ...sub.signalHistory,
          { ts: now, strategy: key, from: prev.signal, to: curr.signal, price: quote.price },
        ].slice(-SIGNALS_HISTORY_MAX)
      }
    }
    sub.strategies = next
    console.log(
      `[signals] ${symbol} ${quote.source} 现价 $${quote.price}（24h ${quote.change24h.toFixed(2)}%）` +
        ` 信号 MA=${next.ma.signal} RSI=${next.rsi.signal} MACD=${next.macd.signal}`,
    )
  }
  try {
    await store.setSignalsState(state)
  } catch (error) {
    console.error(`[signals] 写信号状态失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

/** `GET /admin/signals` 的返回形状。 */
export function buildSignalsView(state: SignalsState): {
  updatedAt: number
  symbols: Record<
    SignalSymbol,
    {
      price: number | null
      change24h: number | null
      strategies: Record<BtcStrategyKey, BtcStrategySignal>
      candleError: string
      updatedAt: number
    }
  >
} {
  const pick = (sub: SignalSymbolState) => ({
    price: sub.price,
    change24h: sub.change24h,
    strategies: sub.strategies,
    candleError: sub.candleError,
    updatedAt: sub.updatedAt,
  })
  return { updatedAt: state.updatedAt, symbols: { BTC: pick(state.symbols.BTC), NVDA: pick(state.symbols.NVDA) } }
}

// ─────────────────────────── 模拟盘 v1 ───────────────────────────

/** 一笔模拟持仓（虚拟钱，只在 KV 里记账，不下真实单）。 */
export interface PaperPosition {
  /** 持有数量。 */
  qty: number
  /** 加权平均成本（美元/单位）。 */
  avgCost: number
}

/** 模拟盘整份组合（kv 里只存这一份）。 */
export interface PaperPortfolio {
  /** 虚拟起始本金（USDT，固定 10000）。 */
  startingBalance: number
  /** 虚拟可用余额（USDT）。 */
  balance: number
  /** 持仓（只含当前持有的标的）。 */
  positions: Partial<Record<SignalSymbol, PaperPosition>>
  /** 已实现盈亏（USDT，卖出时结算）。 */
  realizedPnl: number
  /** 最近一次变动的毫秒时间戳（0 = 从未动过）。 */
  updatedAt: number
}

/** 金额保留 2 位小数。 */
export function roundMoney(value: number): number {
  return Math.round(value * 100) / 100
}

/** 数量保留 8 位小数。 */
export function roundQty(value: number): number {
  return Math.round(value * 100_000_000) / 100_000_000
}

/** 全新模拟盘：虚拟本金 10000 USDT，空仓。 */
export function resetPaperPortfolio(): PaperPortfolio {
  return { startingBalance: PAPER_STARTING_BALANCE, balance: PAPER_STARTING_BALANCE, positions: {}, realizedPnl: 0, updatedAt: 0 }
}

/** 读出来的模拟盘归一化：形状不对按全新组合处理，不抛错。 */
export function normalizePaperPortfolio(raw: unknown): PaperPortfolio {
  const empty = resetPaperPortfolio()
  if (!isRecord(raw)) return empty
  const startingBalance = finiteNumber(raw['startingBalance'])
  const balance = finiteNumber(raw['balance'])
  const realizedPnl = finiteNumber(raw['realizedPnl'])
  const positions: Partial<Record<SignalSymbol, PaperPosition>> = {}
  const rawPositions = raw['positions']
  if (isRecord(rawPositions)) {
    for (const symbol of SIGNAL_SYMBOLS) {
      const item = rawPositions[symbol]
      if (!isRecord(item)) continue
      const qty = finiteNumber(item['qty'])
      const avgCost = finiteNumber(item['avgCost'])
      if (qty === undefined || qty <= 0 || avgCost === undefined || avgCost <= 0) continue
      positions[symbol] = { qty: roundQty(qty), avgCost: roundMoney(avgCost) }
    }
  }
  return {
    startingBalance: startingBalance !== undefined && startingBalance > 0 ? startingBalance : PAPER_STARTING_BALANCE,
    balance: balance !== undefined && balance >= 0 ? roundMoney(balance) : PAPER_STARTING_BALANCE,
    positions,
    realizedPnl: realizedPnl !== undefined ? roundMoney(realizedPnl) : 0,
    updatedAt: finiteNumber(raw['updatedAt']) ?? 0,
  }
}

/** 模拟盘状态的读写口径（`AccountPool` 实现，结构类型即可，不依赖具体类）。 */
export interface PaperStore {
  getPaperPortfolio(): Promise<PaperPortfolio>
  setPaperPortfolio(portfolio: PaperPortfolio): Promise<void>
}

/**
 * 校验面板提交的模拟下单。
 *
 * 接受的形状：`{symbol: 'BTC'|'NVDA', side: 'buy'|'sell', qty: number}`。
 * 不合法返回 `ok: false` + 中文原因。
 */
export function parsePaperOrder(
  input: unknown,
): { ok: true; symbol: SignalSymbol; side: 'buy' | 'sell'; qty: number } | { ok: false; error: string } {
  if (!isRecord(input)) return { ok: false, error: '下单必须是 JSON 对象' }
  const symbol = input['symbol']
  if (symbol !== 'BTC' && symbol !== 'NVDA') return { ok: false, error: '标的只能是 BTC 或 NVDA' }
  const side = input['side']
  if (side !== 'buy' && side !== 'sell') return { ok: false, error: '方向只能是 buy（买入）或 sell（卖出）' }
  const qty = finiteNumber(input['qty'])
  if (qty === undefined || qty <= 0) return { ok: false, error: '数量必须是大于 0 的数字' }
  return { ok: true, symbol, side, qty }
}

/**
 * 执行一笔模拟下单（纯函数，不读写 KV、不调接口）。
 *
 * - 买入：花费 `qty × price`，必须 ≤ 可用余额；成本按加权平均更新。
 * - 卖出：卖出数量必须 ≤ 持有数量；已实现盈亏 +=（卖价 - 成本）× 卖出数量；
 *   卖光就清仓。
 * - 金额保留 2 位小数，数量保留 8 位小数。不合法返回 `ok: false` + 中文原因，
 *   原组合不动。`now` 只用来写 updatedAt（默认当前时间）。
 */
export function executePaperOrder(
  portfolio: PaperPortfolio,
  symbol: SignalSymbol,
  side: 'buy' | 'sell',
  qty: number,
  price: number,
  now: number = Date.now(),
): { ok: true; portfolio: PaperPortfolio } | { ok: false; error: string } {
  if (!Number.isFinite(qty) || qty <= 0) return { ok: false, error: '数量必须是大于 0 的数字' }
  if (!Number.isFinite(price) || price <= 0) return { ok: false, error: '价格必须是大于 0 的数字' }
  const qtyRounded = roundQty(qty)
  if (qtyRounded <= 0) return { ok: false, error: '数量太小，保留 8 位小数后为 0' }
  const next: PaperPortfolio = {
    startingBalance: portfolio.startingBalance,
    balance: portfolio.balance,
    positions: { ...portfolio.positions },
    realizedPnl: portfolio.realizedPnl,
    updatedAt: now,
  }
  if (side === 'buy') {
    const cost = roundMoney(qtyRounded * price)
    if (cost > next.balance) return { ok: false, error: `余额不足：买入需要 ${cost} USDT，当前余额 ${next.balance} USDT` }
    const held = next.positions[symbol]
    if (held === undefined) {
      next.positions[symbol] = { qty: qtyRounded, avgCost: roundMoney(price) }
    } else {
      const totalQty = roundQty(held.qty + qtyRounded)
      const avgCost = roundMoney((held.qty * held.avgCost + qtyRounded * price) / totalQty)
      next.positions[symbol] = { qty: totalQty, avgCost }
    }
    next.balance = roundMoney(next.balance - cost)
    return { ok: true, portfolio: next }
  }
  const held = next.positions[symbol]
  if (held === undefined || held.qty < qtyRounded) {
    return { ok: false, error: `持仓不足：${symbol} 当前持有 ${held?.qty ?? 0}，卖不出 ${qtyRounded}` }
  }
  const proceeds = roundMoney((price - held.avgCost) * qtyRounded)
  next.realizedPnl = roundMoney(next.realizedPnl + proceeds)
  next.balance = roundMoney(next.balance + roundMoney(qtyRounded * price))
  const remaining = roundQty(held.qty - qtyRounded)
  if (remaining <= 0) {
    delete next.positions[symbol]
  } else {
    next.positions[symbol] = { qty: remaining, avgCost: held.avgCost }
  }
  return { ok: true, portfolio: next }
}

/** 模拟盘视图里一笔持仓的现价估值。 */
export interface PaperPositionView {
  qty: number
  avgCost: number
  /** 最新行情价（null = 还没拉到过价）。 */
  currentPrice: number | null
  /** 市值（null = 还没拉到过价）。 */
  marketValue: number | null
  /** 浮动盈亏（null = 还没拉到过价）。 */
  unrealizedPnl: number | null
}

/** `GET /admin/paper` 与下单/重置接口的返回形状。 */
export interface PaperView {
  balance: number
  startingBalance: number
  positions: Partial<Record<SignalSymbol, PaperPositionView>>
  realizedPnl: number
  /** 余额 + 各持仓市值；任一持仓还没拉到过价时为 null（没法完整估值）。 */
  totalValue: number | null
  /** 总盈亏 = 总资产 - 起始本金；总资产算不出时为 null。 */
  totalPnl: number | null
  updatedAt: number
}

/**
 * 由组合 + 各标的最新行情价算模拟盘视图。
 *
 * 持仓按最新行情价估值；某标的还没拉到过价时，它的市值/浮动盈亏为 null，
 * 总资产与总盈亏也为 null（不编价格估值）。
 */
export function buildPaperView(
  portfolio: PaperPortfolio,
  prices: Record<SignalSymbol, number | null>,
): PaperView {
  const positions: Partial<Record<SignalSymbol, PaperPositionView>> = {}
  let totalValue: number | null = portfolio.balance
  for (const symbol of SIGNAL_SYMBOLS) {
    const held = portfolio.positions[symbol]
    if (held === undefined) continue
    const currentPrice = prices[symbol] ?? null
    if (currentPrice === null) {
      positions[symbol] = { qty: held.qty, avgCost: held.avgCost, currentPrice: null, marketValue: null, unrealizedPnl: null }
      totalValue = null
      continue
    }
    const marketValue = roundMoney(held.qty * currentPrice)
    const unrealizedPnl = roundMoney((currentPrice - held.avgCost) * held.qty)
    positions[symbol] = { qty: held.qty, avgCost: held.avgCost, currentPrice, marketValue, unrealizedPnl }
    if (totalValue !== null) totalValue = roundMoney(totalValue + marketValue)
  }
  return {
    balance: portfolio.balance,
    startingBalance: portfolio.startingBalance,
    positions,
    realizedPnl: portfolio.realizedPnl,
    totalValue,
    totalPnl: totalValue === null ? null : roundMoney(totalValue - portfolio.startingBalance),
    updatedAt: portfolio.updatedAt,
  }
}
