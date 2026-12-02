// Genetic search over grid-DCA configs.
// Train window: fitness. Out-of-sample window: the gate that decides who may trade.

import { backtest, FAMILIES, dominantFamily, DESIGNATED_GENOME } from './bot.js?v=20261202as';
import { mulberry32, gauss } from './rng.js?v=20261202as';

export const GENES = [
  // 策略已清掉（2026-12-02）：9 个家族权重基因和家族参数基因（回看、入场 Z 值、网格档位、
  // 档位间距、扫荡、回踩、衰竭、量能）全删了。只留交易执行参数：止盈、止损。
  // 杠杆不在基因里：郝爷 2026-12-02 定死 35 倍，写在 bot.js 的 LEV 里，不跟进化走。
  // 原创策略加进来时，基因再跟着策略加。
  // 2026-12-02 策略 v1（机构日内短线，按 PYTA 合集 7 条视频）：进场四条件的阈值进基因，
  // 止盈止损仍是百分比基因（结构点位算出来后用它俩封顶、兜底）；推保护触发也是基因。
  { key: 'tp', label: '止盈', min: 0.001, max: 0.02, fmt: (v) => (v * 100).toFixed(2) + '%' },
  { key: 'stop', label: '止损', min: 0.01, max: 0.12, fmt: (v) => (v * 100).toFixed(1) + '%' },
  { key: 'nDrop', label: '回看根数', min: 2, max: 6, int: true, fmt: (v) => v + '根' },
  { key: 'dropPct', label: '跌幅阈值', min: 0.002, max: 0.02, fmt: (v) => (v * 100).toFixed(2) + '%' },
  { key: 'volRatio', label: '放量倍数', min: 1.2, max: 3, fmt: (v) => v.toFixed(2) + '倍' },
  { key: 'piercePct', label: '穿过幅度', min: 0.0005, max: 0.005, fmt: (v) => (v * 100).toFixed(2) + '%' },
  { key: 'be', label: '推保护触发', min: 0.0005, max: 0.01, fmt: (v) => (v * 100).toFixed(2) + '%' },
  { key: 'momBars', label: '动量看几根', min: 1, max: 5, int: true, fmt: (v) => v + '根' }, // 动量兜底看几根：每个策略周期不一样，进场时间就错开了（郝爷 2026-12-02：5 个仓时间必须错开）
  { key: 'rev', label: '反向', min: 0, max: 1, int: true, fmt: (v) => v ? '反着做' : '顺着做' }, // 信号逻辑基因（郝爷 2026-12-02：信号逻辑也要能进化，不能只调参数）：0 顺着做（跌了做空）、1 反着做（跌了做多，等反弹）
  { key: 'lev', label: '杠杆', min: 5, max: 50, int: true, fmt: (v) => v + '倍' }, // 杠杆也进基因（郝爷 2026-12-02：所有影响都改成自动更新、自动升级）：进化自己选杠杆，不再写死 35 倍
  { key: 'ord', label: '每单占仓位', min: 0.25, max: 1, fmt: (v) => (v * 100).toFixed(0) + '%' }, // 每单下多少也进基因（郝爷 2026-12-02：他没定每单下多少，是助手写的 1.5 美金，现在改成基因、按仓位比例算，不再写死美金数）
  { key: 'takerRev', label: '主动买卖反着用', min: 0, max: 1, int: true, fmt: (v) => v ? '反着用' : '顺着用' }, // 主动买卖方向基因（2026-12-02 实测：买多下一根跌 59%，是反的，默认反着用）
  { key: 'fundThr', label: '资金费率阈值', min: 0.0001, max: 0.001, fmt: (v) => (v * 100).toFixed(3) + '%' }, // 资金费率过滤阈值基因（2026-12-02：公开数据进信号，阈值不再写死）
  { key: 'lsThr', label: '多空比阈值', min: 1.2, max: 2, fmt: (v) => v.toFixed(2) }, // 多空比过滤阈值基因（2026-12-02：公开数据进信号，阈值不再写死）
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
  // 郝爷 2026-12-02 定：不要硬门槛（到某个点就怎么怎么样、过关要百分之几之类的全部剔除）。
  // 以前是 ret >= gateRet 且回撤 < 50% 且交易 >= 3 笔：5 分钟策略回测全亏一点、多数基因只开 1-3 笔，
  // 结果幸存者 0/96、淘汰率 100%，模拟盘的领头只能 fallback 到几乎不开单的基因。门槛撤了，不再淘汰。
  return true;
}

const genomeKey = (g) => GENES.map((G) => (G.int ? g[G.key] : g[G.key].toFixed(5))).join('|');

// 他设的策略 v1（钉死的值，夹到基因范围里）：进化从这套出发，不是凭空随机（郝爷 2026-12-02 定：根据我的策略去更新）
export function seedGenome() {
  const g = {};
  for (const G of GENES) g[G.key] = fix(G, DESIGNATED_GENOME[G.key]);
  return g;
}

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
    this.gateRet = 0; // 门槛撤了（郝爷 2026-12-02 定：不要硬门槛），这字段只留着兼容旧存档，不再起作用
    this.history = [];
    this.leader = null;
    this.pop = [];
    if (!skipInit) {
      // 第一个就是他设的策略 v1：进化从他的策略出发，不是凭空随机；其余 95 个随机探索
      this.pop.push(this._make(seedGenome(), [], []));
      for (let k = 1; k < this.N; k++) this.pop.push(this._make(randomGenome(this.r), [], []));
      this._rank();
      this._record([], [], []); // 第 0 代：刚出生，谁也没被换掉，幸存者就是全员 96 个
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
      // 策略清掉了：旧存档里的基因（家族权重、回看、入场 Z 值等）全作废，只留现在 GENES 里有的；
      // 缺的基因按最小值补上。旧种群按新基因在当前数据上重测一遍。
      const genome = {};
      for (const G of GENES) {
        const v = sv.genome ? sv.genome[G.key] : undefined;
        genome[G.key] = v === undefined ? G.min : Math.min(G.max, Math.max(G.min, v));
      }
      const ind = this._make(genome, sv.parents || [], sv.changed || []);
      ind.id = sv.id; ind.gen = sv.gen;
      return ind;
    });
    this.tested = snap.tested; this.born = snap.born; this.killed = snap.killed;
    this.nextId = snap.nextId;
    this._rank();
    // 老存档可能没 v1：进化要从他的策略出发，没有就把最差那个换成 v1
    const v1Key = genomeKey(seedGenome());
    if (!this.pop.some((x) => genomeKey(x.genome) === v1Key)) {
      this.pop[this.pop.length - 1] = this._make(seedGenome(), [], []);
      this._rank();
    }
    // 门槛撤了（郝爷 2026-12-02 定）：不再淘汰，全员都过门槛；幸存者是真正留下来的精英（前 8 名）
    let survivors = this.pop.filter((x) => x.pass);
    const survCount = Math.min(this.E, this.pop.length);
    while (survivors.length === 0 && this.gateRet > 0) {
      this.gateRet = Math.max(0, this.gateRet - 0.0005);
      for (const x of this.pop) x.pass = passesGate(x.val, this.gateRet);
      survivors = this.pop.filter((x) => x.pass);
    }
    this.leader = survivors[0] || this.pop[0] || null;
    const fits = this.pop.map((x) => x.fit);
    this.last = { gen: this.gen, best: fits[0], mean: fits.reduce((a, b) => a + b, 0) / fits.length,
      immigrants: [], offspring: [], died: [], survivors: survCount,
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
  // 物种 = 主导家族（权重最大的那个）。策略清掉了、没有家族时只有一个物种，全员都算它，后代名额全给它。
  _quotas(total) {
    const NF = FAMILIES.length;
    if (NF === 0) return [total];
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
    // 新移民数量自动调（郝爷 2026-12-02：系统设置也要自动更新，不能写死）：前 8 名越像克隆（多样性越低），新移民越多、注新鲜血液；多样性高了就少注
    const top8 = this.pop.slice(0, 8);
    let div = 0, pairs = 0;
    const gdiff = (a, b) => { let d = 0; for (const g of GENES) { const range = (g.max - g.min) || 1; d += Math.abs((a[g.key] ?? 0) - (b[g.key] ?? 0)) / range; } return d / GENES.length; };
    for (let a = 0; a < top8.length; a++) for (let b = a + 1; b < top8.length; b++) { div += gdiff(top8[a].genome, top8[b].genome); pairs++; }
    div = pairs ? div / pairs : 1;
    this.I = div < 0.05 ? 16 : div < 0.1 ? 12 : div > 0.3 ? 4 : 8;
    // elites: the overall top plus the best of every species
    const keep = new Set(this.pop.slice(0, Math.max(0, this.E - FAMILIES.length)).map((x) => x.id));
    for (let f = 0; f < FAMILIES.length; f++) { const m = this.pop.find((x) => dominantFamily(x.genome) === f && !keep.has(x.id)); if (m) keep.add(m.id); }
    const elites = this.pop.filter((x) => keep.has(x.id));
    const immigrants = [], offspring = [];
    for (let k = 0; k < this.I; k++) immigrants.push(this._make(randomGenome(this.r), [], []));
    const quota = this._quotas(this.N - elites.length - immigrants.length);
    // 没有家族时只有一个物种（f=0，全员都是它），后代名额全给它；有家族时按家族分
    for (let f = 0; f < Math.max(1, FAMILIES.length); f++) {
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
    // 幸存者 = 这一代真正留下来的（精英，进下一代），不是门槛过的。
    // 门槛撤了（郝爷 2026-12-02 定：不要硬门槛），不再按收益/回撤/笔数淘汰；
    // 每代最强的 8 个留下来，其余 88 个被新后代换掉。领头还是适应度最高的；
    // 模拟盘的冠军从 v1 出发，领头比冠军好就换过去（见 app.js startGeneration）。
    for (const x of this.pop) x.pass = true;
    // 新种群 = 留下的精英 + 新后代 + 新移民；幸存者就是留下的精英（不在新生名单里的那几个）
    const newborn = new Set([...immigrants, ...offspring]);
    const survivors = this.pop.filter((x) => !newborn.has(x.id));
    // 领头是最强的幸存者；没人幸存就用适应度最高的——纸上也得有领头带队交易，不能空着
    // 模拟盘的冠军从 v1 出发，领头比冠军好就换过去（见 app.js startGeneration）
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
