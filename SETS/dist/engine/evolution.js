// Genetic search over grid-DCA configs.
// Train window: fitness. Out-of-sample window: the gate that decides who may trade.

import { backtest, FAMILIES, dominantFamily } from './bot.js?v=20261130ax';
import { mulberry32, gauss } from './rng.js?v=20261130ax';

export const GENES = [
  // 组合预测的权重：9 个家族各一个权重（0-1），信号是 9 个家族加权投票，不是只用一个家族
  ...FAMILIES.map((f, i) => ({ key: 'w' + i, label: f + '权重', min: 0, max: 1, fmt: (v) => v.toFixed(2) })),
  { key: 'lookback', label: '回看周期', min: 10, max: 100, int: true, fmt: (v) => v + ' 根' },
  { key: 'entryZ', label: '入场 Z 值', min: 0.2, max: 2.5, fmt: (v) => v.toFixed(2) + 'σ' },
  { key: 'levels', label: '网格档位', min: 2, max: 8, int: true, fmt: (v) => String(v) },
  { key: 'spacing', label: '档位间距', min: 0.003, max: 0.03, fmt: (v) => (v * 100).toFixed(2) + '%' },
  { key: 'tp', label: '止盈', min: 0.001, max: 0.02, fmt: (v) => (v * 100).toFixed(2) + '%' },
  { key: 'stop', label: '止损', min: 0.01, max: 0.12, fmt: (v) => (v * 100).toFixed(1) + '%' },
  { key: 'sweepLen', label: '扫荡回看', min: 5, max: 60, int: true, fmt: (v) => v + ' 根' },
  { key: 'sweepPct', label: '扫荡幅度', min: 0.0005, max: 0.01, fmt: (v) => (v * 100).toFixed(2) + '%' },
  { key: 'retestTol', label: '回踩容差', min: 0.0005, max: 0.01, fmt: (v) => (v * 100).toFixed(2) + '%' },
  { key: 'exhaustLen', label: '衰竭回看', min: 5, max: 60, int: true, fmt: (v) => v + ' 根' },
  { key: 'volMult', label: '量能倍数', min: 0.5, max: 2, fmt: (v) => v.toFixed(2) + 'x' },
  { key: 'lev', label: '杠杆', min: 5, max: 100, int: true, fmt: (v) => v + 'x' },
];

const fix = (G, v) => { v = Math.min(G.max, Math.max(G.min, v)); return G.int ? Math.round(v) : v; };

export function randomGenome(r) {
  const g = {};
  for (const G of GENES) g[G.key] = G.int ? Math.min(G.max, G.min + Math.floor(r() * (G.max - G.min + 1))) : G.min + r() * (G.max - G.min);
  return g;
}

export function crossover(a, b, r) {
  const g = {};
  for (const G of GENES) g[G.key] = r() < 0.5 ? a[G.key] : b[G.key];
  return g;
}

export function mutate(g, r, p = 0.18, scale = 0.12) {
  const out = { ...g }, changed = [];
  for (const G of GENES) {
    if (r() >= p) continue;
    out[G.key] = fix(G, g[G.key] + gauss(r) * scale * (G.max - G.min));
    if (out[G.key] !== g[G.key]) changed.push(G.key);
  }
  return { genome: out, changed };
}

export function fitness(m) {
  // reward return, punish drawdown, demand enough trades to mean something
  return m.ret - 0.6 * m.maxDD - (m.trades < 4 ? 0.15 : 0);
}

export function passesGate(m, gateRet = 0) {
  // 郝爷定的标准（2026-11-30）：样本外收益至少 gateRet，不要求胜率；没门槛筛不出好策略，全是低能儿
  return m.ret >= gateRet && m.maxDD < 0.5 && m.trades >= 3;
}

const genomeKey = (g) => GENES.map((G) => (G.int ? g[G.key] : g[G.key].toFixed(5))).join('|');

export class Evolution {
  constructor(series, { seed = 2026, pop = 96, elite = 8, immigrants = 8, split = 0.7, warmup = 50, skipInit = false } = {}) {
    this.s = series;
    this.splitRatio = split;
    this.seed = seed;
    this.r = mulberry32(seed);
    this.N = pop; this.E = elite; this.I = immigrants;
    this.trainFrom = warmup;
    this.split = Math.floor(series.n * split);
    this.valFrom = this.split; this.valTo = series.n;
    this.gen = 0; this.nextId = 1;
    this.tested = 0; this.born = 0; this.killed = 0;
    this.gateRet = 0; // 过关门槛（样本外收益），从 0 起步，自己往上爬：有人做到就 +0.05%
    this.history = [];
    this.leader = null;
    this.pop = [];
    if (!skipInit) {
      for (let k = 0; k < this.N; k++) this.pop.push(this._make(randomGenome(this.r), [], []));
      this._rank();
      this._record([], [], this.pop.map((x) => x.id));
    }
  }

  // 换一批 K 线（实时窗口滑动/增长）：换数据和切分点，全员在新课本和新试卷上重考一遍，分数更新，领头重选；数据一更新门槛归零，重新从 0 往上爬
  setSeries(series) {
    this.s = series;
    this.split = Math.floor(series.n * this.splitRatio);
    this.valFrom = this.split; this.valTo = series.n;
    this.gateRet = 0;
    for (const x of this.pop) {
      x.train = backtest(x.genome, this.s, this.trainFrom, this.split);
      x.val = backtest(x.genome, this.s, this.valFrom, this.valTo);
      x.fit = fitness(x.train);
      x.pass = passesGate(x.val, this.gateRet);
      this.tested++;
    }
    this._rank();
    const survivors = this.pop.filter((x) => x.pass);
    this.leader = survivors[0] || this.pop[0] || null;
  }

  // 进化状态存本机：只存基因组，恢复时在当前数据上重测一遍，代数/回测数/种群接着跑，不从头来。
  snapshot() {
    return {
      gen: this.gen, nextId: this.nextId,
      tested: this.tested, born: this.born, killed: this.killed,
      gateRet: this.gateRet, gateV: 3,
      history: this.history.slice(-500),
      pop: this.pop.map((x) => ({ id: x.id, genome: x.genome, parents: x.parents, changed: x.changed, gen: x.gen })),
    };
  }
  restoreFrom(snap) {
    this.gen = snap.gen;
    this.history = snap.history || [];
    // 老存档（gateV 不是 3）门槛还是旧值，重置到 0 起步爬；新存档按存的门槛接着爬
    this.gateRet = (snap.gateV === 3) ? (snap.gateRet ?? 0) : 0;
    this.pop = snap.pop.map((sv) => {
      const genome = { ...sv.genome };
      // 老存档是 12 基因（单家族）：把 family 转成权重，选中的家族权重 1，其他 0，信号和原来一样
      if (genome.family !== undefined && genome.w0 === undefined) {
        for (let i = 0; i < FAMILIES.length; i++) genome['w' + i] = i === genome.family ? 1 : 0;
        delete genome.family;
      }
      // 窗口缩到 7 天后回看不能超 100：老基因组 clamp 回来
      if (genome.lookback !== undefined && genome.lookback > 100) genome.lookback = 100;
      // 老存档没有 lev 基因（原来写死 30 倍）：默认给 30 倍，进化再往上/下调
      if (genome.lev === undefined) genome.lev = 30;
      const ind = this._make(genome, sv.parents || [], sv.changed || []);
      ind.id = sv.id; ind.gen = sv.gen;
      return ind;
    });
    this.tested = snap.tested; this.born = snap.born; this.killed = snap.killed;
    this.nextId = snap.nextId;
    this._rank();
    // 重开后门槛可能太高没人过关：门槛往下降，直到有人过关，显示不归零
    let survivors = this.pop.filter((x) => x.pass);
    while (survivors.length === 0 && this.gateRet > 0) {
      this.gateRet = Math.max(0, this.gateRet - 0.0005);
      for (const x of this.pop) x.pass = passesGate(x.val, this.gateRet);
      survivors = this.pop.filter((x) => x.pass);
    }
    this.leader = survivors[0] || this.pop[0] || null;
    const fits = this.pop.map((x) => x.fit);
    this.last = { gen: this.gen, best: fits[0], mean: fits.reduce((a, b) => a + b, 0) / fits.length,
      immigrants: [], offspring: [], died: [], survivors: survivors.length,
      leader: this.leader, promoted: false, prevLeader: null };
  }

  _make(genome, parents, changed) {
    const train = backtest(genome, this.s, this.trainFrom, this.split);
    const val = backtest(genome, this.s, this.valFrom, this.valTo);
    this.tested++; this.born++;
    return { id: this.nextId++, genome, parents, changed, gen: this.gen, train, val, fit: fitness(train), pass: passesGate(val, this.gateRet) };
  }

  _rank() { this.pop.sort((a, b) => b.fit - a.fit); }

  _tournament(pool, k = 3) {
    let best = null;
    for (let i = 0; i < k; i++) { const c = pool[Math.floor(this.r() * pool.length)]; if (!best || c.fit > best.fit) best = c; }
    return best;
  }

  // Each family (species) gets a share of the offspring by rank, never less than ~5%,
  // so one lucky species cannot wipe out the others.
  // 物种 = 主导家族（权重最大的那个），组合预测里每个基因组都用全部 9 个家族，物种只用来保多样性
  _quotas(total) {
    const NF = FAMILIES.length;
    const bestOf = Array.from({ length: NF }, (_, f) => { const m = this.pop.find((x) => dominantFamily(x.genome) === f); return { f, fit: m ? m.fit : -9 }; });
    bestOf.sort((a, b) => b.fit - a.fit);
    const w = [0.22, 0.16, 0.14, 0.12, 0.10, 0.09, 0.07, 0.06, 0.04], q = new Array(NF).fill(0);
    let left = total;
    bestOf.forEach((b, i) => { const n = i === NF - 1 ? left : Math.round(total * w[i]); q[b.f] = n; left -= n; });
    return q;
  }

  // One generation. Returns a report the UI animates stage by stage.
  step() {
    this.gen++;
    // elites: the overall top plus the best of every species
    const keep = new Set(this.pop.slice(0, Math.max(0, this.E - FAMILIES.length)).map((x) => x.id));
    for (let f = 0; f < FAMILIES.length; f++) { const m = this.pop.find((x) => dominantFamily(x.genome) === f && !keep.has(x.id)); if (m) keep.add(m.id); }
    const elites = this.pop.filter((x) => keep.has(x.id));
    const immigrants = [], offspring = [];
    for (let k = 0; k < this.I; k++) immigrants.push(this._make(randomGenome(this.r), [], []));
    const quota = this._quotas(this.N - elites.length - immigrants.length);
    for (let f = 0; f < FAMILIES.length; f++) {
      const own = this.pop.filter((x) => dominantFamily(x.genome) === f), pool = own.length ? own : this.pop;
      for (let k = 0; k < quota[f]; k++) {
        const a = this._tournament(pool), b = this._tournament(this.r() < 0.8 ? pool : this.pop);
        const child = crossover(a.genome, b.genome, this.r);
        // 确保孩子的主导家族还是 f：把 f 的权重和当前最大权重互换，不抬高权重
        const wKeys = FAMILIES.map((_, i) => 'w' + i);
        let maxF = 0, maxW = -1;
        for (let i = 0; i < FAMILIES.length; i++) { if (child[wKeys[i]] > maxW) { maxW = child[wKeys[i]]; maxF = i; } }
        if (maxF !== f) { const tmp = child[wKeys[f]]; child[wKeys[f]] = maxW; child[wKeys[maxF]] = tmp; }
        const m = mutate(child, this.r);
        offspring.push(this._make(m.genome, [a.id, b.id], m.changed));
      }
    }
    const died = this.pop.filter((x) => !keep.has(x.id)).map((x) => x.id);
    this.killed += died.length;
    this.pop = [...elites, ...offspring, ...immigrants];
    this._rank();
    return this._record(immigrants.map((x) => x.id), offspring.map((x) => x.id), died);
  }

  _record(immigrants, offspring, died) {
    const prev = this.leader;
    // 门槛自己往上爬：有人达到更高一级就 +0.05%
    const bestRet = this.pop.reduce((m, x) => Math.max(m, x.val ? x.val.ret : -9), -9);
    if (bestRet >= this.gateRet + 0.0005) this.gateRet = Math.round((this.gateRet + 0.0005) * 10000) / 10000;
    // 按当前门槛重算过关（门槛爬升后旧的 pass 标记就过期了），没人过关就把门槛降回来一格，保证总有幸存者
    const calcSurvivors = () => {
      for (const x of this.pop) x.pass = passesGate(x.val, this.gateRet);
      return this.pop.filter((x) => x.pass);
    };
    let survivors = calcSurvivors();
    if (survivors.length === 0 && this.gateRet > 0) {
      this.gateRet = Math.round((this.gateRet - 0.0005) * 10000) / 10000;
      survivors = calcSurvivors();
    }
    // 过关的最强优先；没人过关就用适应度最高的——纸上也得有领头带队交易，不能空着
    let leader = survivors[0] || this.pop[0] || null;
    if (leader && prev && genomeKey(leader.genome) === genomeKey(prev.genome)) leader = prev; // a clone is not a promotion
    if (leader) this.leader = leader;
    const fits = this.pop.map((x) => x.fit);
    const rep = {
      gen: this.gen,
      best: fits[0], mean: fits.reduce((a, b) => a + b, 0) / fits.length,
      immigrants, offspring, died,
      survivors: survivors.length,
      gateRet: this.gateRet,
      leader: this.leader, promoted: !!leader && (!prev || prev.id !== leader.id),
      prevLeader: prev,
    };
    this.history.push({ gen: rep.gen, best: rep.best, mean: rep.mean, survivors: rep.survivors });
    this.last = rep;
    return rep;
  }

  byId(id) { return this.pop.find((x) => x.id === id); }
}
