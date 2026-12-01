// 15 分钟一轮、固定 30 倍杠杆、多空双向的网格机器人。
// 永续合约式记账：cash 是保证金，qty 是持仓数量（正数），side 是方向（+1 做多 / -1 做空）。
// 每根 K 线必开一单（没有“不开单”）：方向永远由领头给，强弱只影响显示。
// 持仓满 15 分钟就按市价平仓，止盈/止损/强平先到先平。
// 同一个类跑回测和实时模拟盘，面板上显示的和适应度量的是一回事。
//
// 策略已清掉（2026-12-02 郝爷定：旧的 9 个策略家族和因子全删，等他从视频里合并出原创策略再加）。
// 现在 FAMILIES 是空的：没有信号方向，进化、回测、实时行情、模拟盘自动化全都在跑，只是不开单。

export const FAMILIES = [];
export const FEE = 0.0004; // per fill, taker-like
export const LEV = 5;      // 默认杠杆 5 倍（最低倍数，老基因组没 lev 基因时用这个）；新基因组用 g.lev，进化自动调
export const BAR_SEC = 900; // 一根 K 线 15 分钟
export const HOLD_SEC = 900; // 持仓 15 分钟：方向只管后边十五分钟，单子也只拿十五分钟
export const ORDER_USD = 10; // 每档保证金固定 10u，名义仓位 = 10 × 杠杆
export const DIR_LABEL = { 1: '做多', '-1': '做空' };

// 主导家族：现在只有一个物种（策略空着），全员都是 0 号，物种分组只用来保多样性
export function dominantFamily(g) {
  return 0;
}

// 每个家族的因子信号：策略清掉了，没有家族，返回空列表
export function familySignals(g, s, j) {
  return [];
}

// 没有策略就没有方向：dir 0 表示不开单。进化、回测、实时自动化照常跑，只是不交易。
// Entry signal decided on the close of bar j, executed at the open of bar j + 1.
export function signal(g, s, j) {
  return { dir: 0, ok: false, z: 0, need: '还没配策略' };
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
    // 空仓就开新仓：方向看领头，预测的是后边十分钟的方向，入场价就是实时价（这根开盘价），直接进，不算预测价，跟实盘一个逻辑
    if (!this.inPos && i > 0 && this.cash > 0) {
      const sig = signal(g, s, i - 1);
      if (sig.dir !== 0) this._open(s.open[i], i, ev, sig.dir);
    }
    if (this.inPos) {
      // adverse-first ordering inside a bar: grid fills, then liquidation, then stop, then take-profit
      this._barMoves(s, i, ev);
    }
    // 到时平仓：持仓 15 分钟。K 线是 15 分钟，根内没有更细的价，所以止盈止损没打到就按收盘价平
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
    // 止损 / 止盈（止盈跟着均价走）
    this.tp = this.side === 1 ? this.avg * (1 + g.tp) : this.avg * (1 - g.tp);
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
  openLive(price, ts, i, ev, side) {
    ev = ev || [];
    this._open(price, i, ev, side);
    this.openedTs = ts;
    return ev;
  }

  // 新 K 线开盘：上一根开的仓到时平仓（持仓满 1 小时），按开盘价平。
  closeLive(price, i, ev) {
    ev = ev || [];
    if (!this.inPos) return ev;
    this._close(price, i, 'TIME', ev, Math.max(1, i - this.openedAt));
    return ev;
  }

  // 实时价跳动：网格档位碰到就成交（按档位价），再先强平、止损、后止盈；到时（墙上时钟满 1 小时）按市价平。
  // 空仓时不处理，入场只在 K 线收完时看信号，不在这里开。
  tickLive(price, ts, i, ev) {
    ev = ev || [];
    const g = this.g;
    if (!this.inPos) return ev;
    // 到时平仓（墙上时钟）：开仓满 15 分钟就按市价平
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
    this.tp = this.side === 1 ? this.avg * (1 + g.tp) : this.avg * (1 - g.tp);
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

  _open(price, i, ev, side) {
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
    this.stop = side === 1 ? last * (1 - g.stop) : last * (1 + g.stop);
    this.openedAt = i;
    this._fill(this.levels[0], price, i, ev);
    this.tp = side === 1 ? this.avg * (1 + g.tp) : this.avg * (1 - g.tp); // 开完第一档止盈就定好（实时模式第一根 tick 之前显示也要对）
  }

  _fill(L, price, i, ev) {
    const usd = L.usd; // 保证金（不动），名义仓位 = 保证金 × 杠杆（固定 30 倍）
    if (usd <= 0) return;
    const notional = usd * (this.g.lev || LEV);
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
      pnl, ret: this.cost > 0 ? pnl / (this.cost / (this.g.lev || LEV)) : 0,
      bars: bars !== undefined ? bars : i - this.openedAt, exit: why, i,
      side: this.side, entry: this.avg, tp: this.tp, stop: this.stop, t: this.openedTs,
    });
    ev.push({ type: why, i, price, pnl, side: this.side });
    this.cash = Math.max(0, this.cash + pnl);
    this.qty = 0; this.side = 0; this.cost = 0; this.openNotional = 0;
    this.levels = []; this.tp = 0; this.stop = 0;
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
  const bot = new GridBot(genome);
  for (let i = from; i < to; i++) bot.step(s, i);
  bot.flatten(s, to - 1);
  return bot.metrics();
}
