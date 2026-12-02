// 5 分钟一轮、固定 30 倍杠杆、多空双向的网格机器人。
// 永续合约式记账：cash 是保证金，qty 是持仓数量（正数），side 是方向（+1 做多 / -1 做空）。
// 每根 K 线必开一单（没有“不开单”）：方向永远由领头给，强弱只影响显示。
// 持仓满 5 分钟就按市价平仓，止盈/止损/强平先到先平。
// 同一个类跑回测和实时模拟盘，面板上显示的和适应度量的是一回事。
//
// 策略 v1：机构日内短线（2026-12-02，按 PYTA 合集 7 条视频翻的，郝爷点头写进来）。
// 核心是效率：用已经出现的真实信息（资金、主动买卖、持仓量变化），在 K 线收线之前、比别人更早入场。
// 做多四条件（做空镜像）：
//   1. 跌了一段：最近 nDrop 根收盘价跌了 dropPct 以上；
//   2. 空头在里面：下跌那几根成交量放大（放量下跌 = 空头在进场；持仓量历史还没接，先用成交量顶）；
//   3. 往上穿：现价穿回下跌低点上方 piercePct；
//   4. 资金确认：现价这根放量（回测用成交量；实时用主动买量大于主动卖量）。
// 时间过滤：北京时间 0 点到 6 点不用（晚上不用价格行为），其余时间都用。
// 出场：止损放在下跌低点（逻辑失效的价位），止盈看下跌前的高点（对手盘的位置）；
//   结构点位算出来后用百分比基因封顶、兜底（止损距离不超过 g.stop，目标位没有就用 g.tp）。
//   浮盈到 g.be 就把止损推到保本价（大不了保本）。
// live（可选，第 4 个参数）：实时才有 {px, takerBuy, takerSell}；回测没有，走成交量那条路。

export const FAMILIES = [];
export const FEE = 0.0004; // per fill, taker-like
export const LEV = 35;     // 郝爷 2026-12-02 定死的固定杠杆 35 倍，不跟基因走，不跟领头变
export const BAR_SEC = 300; // 一根 K 线 5 分钟
export const HOLD_SEC = 300; // 持仓 5 分钟：方向只管后边五分钟，单子也只拿五分钟
export const ORDER_USD = 1.5; // 每档保证金 1.5u，名义仓位 = 1.5 × 35 = 52.5u；1% 止盈 = 0.53 美金，够五毛起步；3% 止损亏 1.58，2 美金槽位扛得住（强平在 3.8%，止损先到）
export const STRATEGY_NAME = '机构日内短线 v1'; // 郝爷 2026-12-02 定的原创策略（按 PYTA 合集 7 条视频翻的）
// 领头就是他设的策略（郝爷 2026-12-02 定：不是进化选出来的最强者）。模拟盘只跑这套基因：
// 中档值，本地实测真 BTC 5 分钟线 200 根能开 1-3 笔。进化在后台调基因，不换模拟盘的领头。
export const DESIGNATED_GENOME = { tp: 0.01, stop: 0.03, nDrop: 3, dropPct: 0.005, volRatio: 1.5, piercePct: 0.002, be: 0.003, momBars: 1 };
export const DIR_LABEL = { 1: '做多', '-1': '做空' };

// 主导家族：现在只有一个物种（策略空着），全员都是 0 号，物种分组只用来保多样性
export function dominantFamily(g) {
  return 0;
}

// 每个家族的因子信号：策略清掉了，没有家族，返回空列表
export function familySignals(g, s, j) {
  return [];
}

// Entry signal decided on the close of bar j, executed at the open of bar j + 1.
// live（可选）：实时才有 {px, takerBuy, takerSell}；回测没有，走成交量那条路。
// 返回：{dir, ok, z, stopPx, tpPx}，stopPx / tpPx 是结构点位（逻辑失效价 / 对手盘位置），
//   没有结构点位时返回 0，调用方用百分比基因兜底。
export function signal(g, s, j, live) {
  if (!s || j < 1) return { dir: 0, ok: false, z: 0 };
  // 时间过滤：北京时间 0 点到 6 点不用（晚上不用价格行为），其余时间都用。
  const bjHour = (Math.floor(s.time[j] / 3600) + 8) % 24;
  if (bjHour >= 0 && bjHour < 6) return { dir: 0, ok: false, z: 0, need: '晚上不用' };
  const px = live && live.px > 0 ? live.px : s.close[j];
  if (!(px > 0)) return { dir: 0, ok: false, z: 0 };
  // 动量方向（兜底）：看最近 momBars 根的方向，涨就做多、跌就做空。momBars 是基因（1-5 根），
  // 每个策略看的周期不一样，触发时间就错开了（郝爷 2026-12-02：5 个仓时间必须错开，不然跟开一个仓没区别）。
  // 5 分钟开单频率（郝爷 2026-12-02 定：每 5 分钟开一单，测准确度）：没有 v1 形态时也开单，方向看动量；有 v1 形态时优先用形态（带结构止盈止损）。
  // 动量单没有结构点位，止盈止损走百分比基因。晚上不用，连动量也不开。
  const momBars = Math.max(1, Math.round(g.momBars || 1));
  const refIdx = Math.max(0, j - momBars + 1);
  const momDir = px >= s.open[refIdx] ? 1 : -1;
  const mom = () => ({ dir: momDir, ok: false, z: 0, mom: true });
  const N = Math.max(2, Math.round(g.nDrop || 3));
  if (j < 2 * N) return mom();
  // 基准量：下跌前 N 根的平均成交量
  let baseVol = 0;
  for (let i = j - 2 * N; i < j - N; i++) baseVol += s.volume[i];
  baseVol /= N;
  if (!(baseVol > 0)) return mom();
  // 下跌那几根的低点、高点、平均成交量
  let dropLow = Infinity, dropHigh = -Infinity, dropVol = 0;
  for (let i = j - N; i < j; i++) {
    if (s.low[i] < dropLow) dropLow = s.low[i];
    if (s.high[i] > dropHigh) dropHigh = s.high[i];
    dropVol += s.volume[i];
  }
  dropVol /= N;
  const start = s.close[j - N], end = s.close[j - 1];
  // 空头在里面：下跌那几根放量（放量下跌 = 空头在进场）
  if (dropVol < g.volRatio * baseVol) return mom();
  // 做多：跌了一段 + 往上穿 + 资金确认
  if (end < start && (start - end) / start >= g.dropPct) {
    if (px > dropLow * (1 + g.piercePct) && capitalOk(g, s, j, baseVol, live, 1)) {
      return { dir: 1, ok: true, z: (px - dropLow) / dropLow, stopPx: dropLow, tpPx: dropHigh };
    }
    return mom();
  }
  // 做空：涨了一段 + 往下穿 + 资金确认
  if (end > start && (end - start) / start >= g.dropPct) {
    if (px < dropHigh * (1 - g.piercePct) && capitalOk(g, s, j, baseVol, live, -1)) {
      return { dir: -1, ok: true, z: (dropHigh - px) / dropHigh, stopPx: dropHigh, tpPx: dropLow };
    }
    return mom();
  }
  return mom();
}

// 资金确认：实时用主动买卖量说了算（买盘大于卖盘做多，反过来做空）；
// 没有主动买卖数据（回测）就用成交量顶：现价这根放量。
function capitalOk(g, s, j, baseVol, live, dir) {
  if (live && live.takerBuy != null && live.takerSell != null) {
    return dir === 1 ? live.takerBuy > live.takerSell : live.takerSell > live.takerBuy;
  }
  return s.volume[j] >= g.volRatio * baseVol;
}

export class GridBot {
  constructor(genome, equity = 10000) {
    this.g = genome;
    this.cash = equity;      // 保证金
    this.start = equity;
    this.qty = 0;            // 持仓数量（正数）
    this.side = 0;           // +1 做多 / -1 做空 / 0 空仓
    this.cost = 0;           // 已投入名义本金（正数）
    this.openNotional = 0;   // 已成交名义总额（算手续费）
    this.levels = [];        // {name, price, usd, filled, t}
    this.tp = 0; this.stop = 0;
    this.trades = [];        // 已平仓 {pnl, ret, bars, exit, i, side, entry, tp, stop, t}
    this.openedAt = -1;
    this.openedTs = 0; // 开仓那根 K 线的时间戳（秒），实时模式用它算持仓分钟数
    this.peak = equity; this.maxDD = 0;
    this.bars = 0; this.exposed = 0;
  }

  get inPos() { return this.qty > 0 && this.side !== 0; }
  get avg() { return this.qty > 0 ? this.cost / this.qty : 0; }
  // 未实现盈亏（带方向）
  unreal(price) { return this.inPos ? this.side * this.qty * (price - this.avg) : 0; }
  equity(price) { return this.cash + this.unreal(price); }
  // 强平价：净值归零的价
  liqPrice() {
    if (!this.inPos) return 0;
    return this.avg - this.side * this.cash / this.qty;
  }

  // Process bar i. Returns a list of events for logs / charts.
  step(s, i) {
    const ev = [];
    const g = this.g;
    // 兜底：上一根没平掉的仓（正常不会发生），这根开盘就平
    if (this.inPos && this.openedAt < i) {
      this._close(s.open[i], i, 'TIME', ev, i - this.openedAt);
    }
    // 空仓就开新仓：方向看领头，预测的是后边五分钟的方向，入场价就是实时价（这根开盘价），直接进，不算预测价，跟实盘一个逻辑
    if (!this.inPos && i > 0 && this.cash > 0) {
      const sig = signal(g, s, i - 1);
      if (sig.dir !== 0) this._open(s.open[i], i, ev, sig.dir, { stopPx: sig.stopPx, tpPx: sig.tpPx });
    }
    if (this.inPos) {
      // adverse-first ordering inside a bar: grid fills, then liquidation, then stop, then take-profit
      this._barMoves(s, i, ev);
    }
    // 到时平仓：持仓 5 分钟。K 线是 5 分钟，根内没有更细的价，所以止盈止损没打到就按收盘价平
    if (this.inPos && this.openedAt === i) {
      this._close(s.close[i], i, 'TIME', ev, 0);
    }
    const eq = this.equity(s.close[i]);
    this.peak = Math.max(this.peak, eq);
    this.maxDD = Math.max(this.maxDD, 1 - eq / this.peak);
    this.bars++; if (this.inPos) this.exposed++;
    return ev;
  }

  // 一根 K 线内的价格动作：网格成交、强平、止损、止盈（先坏后好）
  _barMoves(s, i, ev) {
    const g = this.g;
    const lo = s.low[i], hi = s.high[i];
    for (const L of this.levels) {
      if (L.filled) continue;
      if (this.side === 1 && lo <= L.price) this._fill(L, L.price, i, ev);
      else if (this.side === -1 && hi >= L.price) this._fill(L, L.price, i, ev);
    }
    if (!this.inPos) return;
    // 强平（净值归零，先于止损）
    const liq = this.liqPrice();
    if (this.side === 1 && lo <= liq) { this._close(liq, i, 'LIQ', ev); return; }
    if (this.side === -1 && hi >= liq) { this._close(liq, i, 'LIQ', ev); return; }
    // 推保护：这根里浮盈到 g.be 就把止损推到保本价（大不了保本），只推一次
    if (!this.protected) {
      const retNow = this.side === 1 ? (hi - this.avg) / this.avg : (this.avg - lo) / this.avg;
      if (retNow >= g.be) { this.stop = this.avg; this.protected = true; }
    }
    // 止损 / 止盈（止盈跟着均价走；结构止盈不跟着百分比基因走）
    if (!this.tpStructural) this.tp = this.side === 1 ? this.avg * (1 + g.tp) : this.avg * (1 - g.tp);
    if (this.side === 1) {
      if (lo <= this.stop) this._close(this.stop, i, 'STOP', ev);
      else if (hi >= this.tp) this._close(this.tp, i, 'TP', ev);
    } else {
      if (hi >= this.stop) this._close(this.stop, i, 'STOP', ev);
      else if (lo <= this.tp) this._close(this.tp, i, 'TP', ev);
    }
  }

  // ---- 实时模拟盘（live-only，回测不用）----
  // 开单：信号看刚收完那根 K 线，执行价是新 K 线的开盘价（和回测同一条因果规则）。
  // ts 是新 K 线的时间戳（秒），i 是它在当前窗口里的下标。
  openLive(price, ts, i, ev, side, levels) {
    ev = ev || [];
    this._open(price, i, ev, side, levels);
    this.openedTs = ts;
    return ev;
  }

  // 新 K 线开盘：上一根开的仓到时平仓（持仓满 5 分钟），按开盘价平。
  closeLive(price, i, ev) {
    ev = ev || [];
    if (!this.inPos) return ev;
    this._close(price, i, 'TIME', ev, Math.max(1, i - this.openedAt));
    return ev;
  }

  // 实时价跳动：网格档位碰到就成交（按档位价），再先强平、止损、后止盈；到时（墙上时钟满 5 分钟）按市价平。
  // 空仓时不处理，入场只在 K 线收完时看信号，不在这里开。
  tickLive(price, ts, i, ev) {
    ev = ev || [];
    const g = this.g;
    if (!this.inPos) return ev;
    // 到时平仓（墙上时钟）：开仓满 5 分钟就按市价平
    if (this.openedTs && Date.now() / 1000 - this.openedTs >= HOLD_SEC) {
      const bars = Math.max(1, Math.round((Date.now() / 1000 - this.openedTs) / HOLD_SEC));
      this._close(price, i, 'TIME', ev, bars);
      return ev;
    }
    for (const L of this.levels) {
      if (L.filled) continue;
      if (this.side === 1 && price <= L.price) this._fill(L, L.price, i, ev);
      else if (this.side === -1 && price >= L.price) this._fill(L, L.price, i, ev);
    }
    if (!this.inPos) return ev;
    const liq = this.liqPrice();
    if (this.side === 1 && price <= liq) { this._close(liq, i, 'LIQ', ev); return ev; }
    if (this.side === -1 && price >= liq) { this._close(liq, i, 'LIQ', ev); return ev; }
    // 推保护：浮盈到 g.be 就把止损推到保本价（大不了保本），只推一次
    if (!this.protected) {
      const retNow = this.side === 1 ? (price - this.avg) / this.avg : (this.avg - price) / this.avg;
      if (retNow >= g.be) { this.stop = this.avg; this.protected = true; }
    }
    if (!this.tpStructural) this.tp = this.side === 1 ? this.avg * (1 + g.tp) : this.avg * (1 - g.tp);
    if (this.side === 1) {
      if (price <= this.stop) this._close(this.stop, i, 'STOP', ev);
      else if (price >= this.tp) this._close(this.tp, i, 'TP', ev);
    } else {
      if (price >= this.stop) this._close(this.stop, i, 'STOP', ev);
      else if (price <= this.tp) this._close(this.tp, i, 'TP', ev);
    }
    const eq = this.equity(price);
    this.peak = Math.max(this.peak, eq);
    this.maxDD = Math.max(this.maxDD, 1 - eq / this.peak);
    return ev;
  }

  _open(price, i, ev, side, levels) {
    const g = this.g, eq = this.cash;
    if (eq <= 0) return;
    // 一把进：只建 1 档（L1），预测价到了就全仓进，不等回踩加仓。网格已撤，levels/spacing 基因不再用。
    this.side = side;
    this.levels = [];
    for (let k = 0; k < 1; k++) {
      const p = price;
      this.levels.push({ name: 'L' + (k + 1), price: p, usd: ORDER_USD, filled: false, t: -1 });
    }
    const last = this.levels[this.levels.length - 1].price;
    // 结构止损：信号给的点位优先，距离超过百分比基因就封顶；没有点位就用百分比基因。
    if (levels && levels.stopPx > 0) {
      this.stop = side === 1
        ? Math.max(levels.stopPx, last * (1 - g.stop))
        : Math.min(levels.stopPx, last * (1 + g.stop));
    } else {
      this.stop = side === 1 ? last * (1 - g.stop) : last * (1 + g.stop);
    }
    this.openedAt = i;
    this.protected = false; // 推保护还没推
    this.tpStructural = false;
    this._fill(this.levels[0], price, i, ev);
    // 结构止盈：信号给的对手盘位置优先（必须在盈利那一边），没有就用百分比基因。
    // 舔一下就走（郝爷 2026-12-02 定：5 分钟只是上限，不到 5 分钟走了也行）：止盈取近的那个
    // （结构目标位和百分比目标，哪个近取哪个），这样止盈到了就走，不用等满 5 分钟。
    const pctTp = side === 1 ? this.avg * (1 + g.tp) : this.avg * (1 - g.tp);
    if (levels && levels.tpPx > 0 && ((side === 1 && levels.tpPx > this.avg) || (side === -1 && levels.tpPx < this.avg))) {
      this.tp = side === 1 ? Math.min(levels.tpPx, pctTp) : Math.max(levels.tpPx, pctTp);
      this.tpStructural = true;
    } else {
      this.tp = pctTp; // 开完第一档止盈就定好（实时模式第一根 tick 之前显示也要对）
    }
  }

  _fill(L, price, i, ev) {
    const usd = L.usd; // 保证金（不动），名义仓位 = 保证金 × 杠杆（固定 35 倍，郝爷定的）
    if (usd <= 0) return;
    const notional = usd * LEV;
    this.qty += notional / price;
    this.cost += notional;
    this.openNotional += notional;
    L.filled = true; L.t = i; L.fillPrice = price;
    ev.push({ type: 'BUY', i, level: L.name, price, usd, side: this.side });
  }

  _close(price, i, why, ev, bars) {
    const gross = this.side * this.qty * (price - this.avg);
    const fee = FEE * (this.openNotional + this.qty * price);
    const pnl = gross - fee;
    this.trades.push({
      pnl, ret: this.cost > 0 ? pnl / (this.cost / LEV) : 0,
      bars: bars !== undefined ? bars : i - this.openedAt, exit: why, i,
      side: this.side, entry: this.avg, tp: this.tp, stop: this.stop, t: this.openedTs,
    });
    ev.push({ type: why, i, price, pnl, side: this.side });
    this.cash = Math.max(0, this.cash + pnl);
    this.qty = 0; this.side = 0; this.cost = 0; this.openNotional = 0;
    this.levels = []; this.tp = 0; this.stop = 0; this.protected = false; this.tpStructural = false;
  }

  // Mark-to-market close at the end of a test window so open losses count.
  flatten(s, i) { if (this.inPos) this._close(s.close[i], i, 'EOD', []); }

  metrics() {
    const t = this.trades, wins = t.filter((x) => x.pnl > 0), losses = t.filter((x) => x.pnl <= 0);
    const avgWin = wins.length ? wins.reduce((a, x) => a + x.ret, 0) / wins.length : 0;
    const avgLoss = losses.length ? -losses.reduce((a, x) => a + x.ret, 0) / losses.length : 0;
    return {
      ret: this.cash / this.start - 1,
      maxDD: this.maxDD,
      trades: t.length,
      winRate: t.length ? wins.length / t.length : 0,
      payoff: avgLoss > 0 ? avgWin / avgLoss : wins.length ? 9.99 : 0,
      exposure: this.bars ? this.exposed / this.bars : 0,
    };
  }
}

export function backtest(genome, s, from, to) {
  const bot = new GridBot(genome, 1500); // 回测本金 1500：保证金占比跟原来一样（1.5/1500 = 10/10000），适应度口径不变
  for (let i = from; i < to; i++) bot.step(s, i);
  bot.flatten(s, to - 1);
  return bot.metrics();
}
