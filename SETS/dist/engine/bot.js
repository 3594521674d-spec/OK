// 1 小时一轮、固定 30 倍杠杆、多空双向的网格机器人。
// 永续合约式记账：cash 是保证金，qty 是持仓数量（正数），side 是方向（+1 做多 / -1 做空）。
// 每根 K 线必开一单（没有“不开单”）：方向永远由领头给，强弱只影响显示。
// 持仓满 1 根 K 线（1 小时）就按开盘价平仓，止盈/止损/强平先到先平。
// 同一个类跑回测和实时模拟盘，面板上显示的和适应度量的是一回事。

import { rolling, zscore, volatility } from './series.js?v=20261130ar';

export const FAMILIES = ['动量', '均值回归', '波动突破', '区间网格', '止损扫荡', '突破回踩', '量能衰竭', '量价分布', '量价同向'];
export const FEE = 0.0004; // per fill, taker-like
export const LEV = 30;     // 固定杠杆 30 倍
export const BAR_SEC = 3600; // 一根 K 线 1 小时
export const ORDER_USD = 10; // 每档保证金固定 10u，名义仓位 = 10 × 杠杆
export const DIR_LABEL = { 1: '做多', '-1': '做空' };

// 组合预测：9 个家族各出一票，按基因权重加权，得分过半才算强信号。
// 每个家族算自己的方向和强弱，权重是基因 w0-w8（0-1），基因互相配合出信号，不是只用一个家族。
function familySignal(f, g, s, j, z) {
  switch (f) {
    case 0: { // 动量：均线上方做多，下方做空
      const rising = s.close[j] > s.close[j - 1];
      const dir = z >= 0 ? 1 : -1;
      const ok = Math.abs(z) > g.entryZ && ((dir === 1 && rising) || (dir === -1 && !rising));
      return { dir, ok };
    }
    case 1: { // 均值回归：均线下方做多，上方做空
      const ok = Math.abs(z) > g.entryZ;
      return { dir: z <= 0 ? 1 : -1, ok };
    }
    case 2: { // 波动突破：破前高做多，破前低做空
      const r = rolling(s, g.lookback);
      const up = s.close[j] > r.hh[j] * (1 + g.entryZ * 0.001);
      const down = s.close[j] < r.ll[j] * (1 - g.entryZ * 0.001);
      const dir = up ? 1 : down ? -1 : (z >= 0 ? 1 : -1);
      return { dir, ok: up || down };
    }
    case 3: { // 区间网格：靠近下沿做多，靠近上沿做空
      const r = rolling(s, g.lookback), width = r.std[j] / r.mean[j];
      const ok = Math.abs(z) < g.entryZ * 0.5 && width < 0.02;
      return { dir: z <= 0 ? 1 : -1, ok };
    }
    case 4: { // 止损扫荡：价格捅破前高/前低又收回来，是做市商扫止损，反着做
      const r = rolling(s, g.sweepLen);
      const sweepUp = s.high[j] > r.hh[j] * (1 + g.sweepPct) && s.close[j] < r.hh[j];
      const sweepDown = s.low[j] < r.ll[j] * (1 - g.sweepPct) && s.close[j] > r.ll[j];
      const dir = sweepUp ? -1 : sweepDown ? 1 : (z >= 0 ? 1 : -1);
      return { dir, ok: sweepUp || sweepDown };
    }
    case 5: { // 突破回踩：上一根刚破前高/前低，这根回踩到突破位又弹起来就跟
      const r = rolling(s, g.lookback);
      const brokeUp = s.close[j - 1] > r.hh[j - 1];
      const brokeDown = s.close[j - 1] < r.ll[j - 1];
      const reLong = brokeUp && s.low[j] <= r.hh[j - 1] * (1 + g.retestTol) && s.close[j] > r.hh[j - 1];
      const reShort = brokeDown && s.high[j] >= r.ll[j - 1] * (1 - g.retestTol) && s.close[j] < r.ll[j - 1];
      const dir = reLong ? 1 : reShort ? -1 : (z >= 0 ? 1 : -1);
      return { dir, ok: reLong || reShort };
    }
    case 6: { // 量能衰竭：价格创新高/新低但量缩了，买卖盘衰竭，反着做
      const L = g.exhaustLen, from = Math.max(0, j - L + 1);
      let maxC = -Infinity, minC = Infinity, volSum = 0;
      for (let i = from; i <= j; i++) { if (s.close[i] > maxC) maxC = s.close[i]; if (s.close[i] < minC) minC = s.close[i]; volSum += s.volume[i]; }
      const avgVol = volSum / (j - from + 1);
      const newHigh = s.close[j] >= maxC, newLow = s.close[j] <= minC, volWeak = s.volume[j] < avgVol;
      const dir = newHigh && volWeak ? -1 : newLow && volWeak ? 1 : (z >= 0 ? 1 : -1);
      return { dir, ok: (newHigh || newLow) && volWeak };
    }
    case 7: { // 量价分布：成交量加权均价（POC 近似）下方做多，上方做空
      const L = g.lookback, from = Math.max(0, j - L + 1);
      let pv = 0, vv = 0;
      for (let i = from; i <= j; i++) { pv += s.close[i] * s.volume[i]; vv += s.volume[i]; }
      const vwap = vv > 0 ? pv / vv : s.close[j];
      const r = rolling(s, g.lookback), sd = r.std[j];
      const zv = sd > 0 ? (s.close[j] - vwap) / sd : 0;
      const ok = Math.abs(zv) > g.entryZ;
      return { dir: zv <= 0 ? 1 : -1, ok };
    }
    default: { // 量价同向：价格破前高/前低，量也放出来（数据与方向同向）才跟，没量不跟
      const r = rolling(s, g.lookback);
      const from = Math.max(0, j - g.lookback + 1);
      let volSum = 0;
      for (let i = from; i <= j; i++) volSum += s.volume[i];
      const avgVol = volSum / (j - from + 1);
      const volOk = s.volume[j] > avgVol * g.volMult;
      const up = s.close[j] > r.hh[j] * (1 + g.entryZ * 0.001);
      const down = s.close[j] < r.ll[j] * (1 - g.entryZ * 0.001);
      const dir = up && volOk ? 1 : down && volOk ? -1 : (z >= 0 ? 1 : -1);
      return { dir, ok: (up || down) && volOk };
    }
  }
}

// 主导家族：权重最大的那个，界面颜色和物种分组用它
export function dominantFamily(g) {
  let best = 0, bestW = -1;
  for (let f = 0; f < FAMILIES.length; f++) {
    const w = g['w' + f] || 0;
    if (w > bestW) { bestW = w; best = f; }
  }
  return best;
}

// 方向永远有（dir +1 / -1）；ok 只是不是强信号，显示用。
// Entry signal decided on the close of bar j, executed at the open of bar j + 1.
export function signal(g, s, j) {
  if (j < g.lookback) return { dir: 0, ok: false, z: 0, need: '数据不够' };
  const z = zscore(s, g.lookback, j);
  let sum = 0, wSum = 0;
  const contrib = [];
  for (let f = 0; f < FAMILIES.length; f++) {
    const w = g['w' + f] || 0;
    const one = familySignal(f, g, s, j, z);
    // 强信号算满票，弱信号算四分之一票
    const vote = one.dir * (one.ok ? 1 : 0.25);
    sum += w * vote;
    wSum += w;
    contrib.push({ f, w, dir: one.dir, ok: one.ok, c: Math.abs(w * vote) });
  }
  const score = wSum > 0 ? sum / wSum : 0;
  const dir = score > 0 ? 1 : score < 0 ? -1 : (z >= 0 ? 1 : -1);
  const ok = Math.abs(score) >= 0.5;
  contrib.sort((a, b) => b.c - a.c);
  const top = contrib.slice(0, 3).map((c) => `${FAMILIES[c.f]}${c.dir > 0 ? '↑' : '↓'}${c.w.toFixed(2)}`).join(' · ');
  return { dir, ok, z: score, need: `${top} · 得分 ${score.toFixed(2)}` };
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
    // 到时平仓：上一根开的仓，这根开盘就平（持仓满 1 小时）
    if (this.inPos && this.openedAt < i) {
      this._close(s.open[i], i, 'TIME', ev, i - this.openedAt);
    }
    // 空仓就开新仓：方向看领头，入场价是预测出来的（开盘价 + 方向 × 波动率 × 0.5），
    // 价格走到才进（做多看这根最高价到没到，做空看最低价），走不到这根就不开，跟实盘一个逻辑
    if (!this.inPos && i > 0 && this.cash > 0) {
      const sig = signal(g, s, i - 1);
      if (sig.dir !== 0) {
        const volBt = volatility(s, i - 1);
        const moveBt = Math.max(volBt * 0.5, 0.0002);
        const entryBt = s.open[i] * (1 + sig.dir * moveBt);
        const reached = sig.dir === 1 ? s.high[i] >= entryBt : s.low[i] <= entryBt;
        if (reached) this._open(entryBt, i, ev, sig.dir);
      }
    }
    if (this.inPos) {
      // adverse-first ordering inside a bar: grid fills, then liquidation, then stop, then take-profit
      this._barMoves(s, i, ev);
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
    // 到时平仓（墙上时钟）：开仓满 1 小时就按市价平
    if (this.openedTs && Date.now() / 1000 - this.openedTs >= BAR_SEC) {
      const bars = Math.max(1, Math.round((Date.now() / 1000 - this.openedTs) / BAR_SEC));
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
