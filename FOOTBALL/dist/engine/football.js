// 足球预测进化机：雏形
// 数据是比赛（不是 K 线），因子是球队数据（不是交易指标），成绩是预测胜平负的准度（不是交易收益）

export const FACTORS = ['进攻', '防守', '射正', '主场', '近况', '交手', '联赛均值', '平局倾向', '伤病', '阵容'];

// 基因：8 个因子权重 + 主场系数 + 客场系数 + 平局权重 + 平局阈值
export const GENES = [
  ...FACTORS.map((f, i) => ({ key: 'w' + i, label: f + '权重', min: 0, max: 1, fmt: (v) => v.toFixed(2) })),
  { key: 'homeMult', label: '主场系数', min: 1.0, max: 1.5, fmt: (v) => v.toFixed(2) },
  { key: 'awayMult', label: '客场系数', min: 0.7, max: 1.1, fmt: (v) => v.toFixed(2) },
  { key: 'drawW', label: '平局权重', min: 0.8, max: 1.5, fmt: (v) => v.toFixed(2) },
];

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const N = 9;

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gauss(r) {
  let u = 0, v = 0;
  while (u === 0) u = r();
  while (v === 0) v = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
const fix = (G, v) => { v = Math.min(G.max, Math.max(G.min, v)); return G.int ? Math.round(v) : v; };

export function randomGenome(r) {
  const g = {};
  for (const G of GENES) g[G.key] = G.min + r() * (G.max - G.min);
  return g;
}
export function crossover(a, b, r) {
  const g = {};
  for (const G of GENES) g[G.key] = r() < 0.5 ? a[G.key] : b[G.key];
  return g;
}
export function mutate(g, r, p = 0.18, scale = 0.12) {
  const out = { ...g };
  for (const G of GENES) {
    if (r() >= p) continue;
    out[G.key] = fix(G, g[G.key] + gauss(r) * scale * (G.max - G.min));
  }
  return out;
}

// 球队滚动数据：按日期顺序跑比赛，只用该场比赛之前的比赛算状态，不偷看未来
export function buildTeamState(matches) {
  // 每支队：进球、失球、射正、场次、近 5 场积分、交手记录
  const teams = new Map();
  const h2h = new Map();
  const get = (t) => {
    let s = teams.get(t);
    if (!s) { s = { gf: 0, ga: 0, st: 0, n: 0, form: [], pts: 0 }; teams.set(t, s); }
    return s;
  };
  return { get, h2h, teams };
}

// 概率最高的两个比分：9x9 网格（0-8 球），Poisson 概率 P(主进球)xP(客进球)排前两名
// 跟测试脚本同一套算法；o 是比分的结果：H 主胜 / D 平 / A 客胜
export function topScores(lh, la) {
  const ph = [], pa = [];
  for (let k = 0; k < N; k++) { ph.push(Math.exp(-lh) * Math.pow(lh, k) / FACT[k]); pa.push(Math.exp(-la) * Math.pow(la, k) / FACT[k]); }
  let b1 = null, b2 = null;
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    const p = ph[i] * pa[j];
    const s = { h: i, a: j, s: i + '-' + j, p, o: i > j ? 'H' : i < j ? 'A' : 'D' };
    if (!b1 || p > b1.p) { b2 = b1; b1 = s; }
    else if (!b2 || p > b2.p) { b2 = s; }
  }
  return [b1, b2];
}

// 预测一场比赛：返回 { hw, dr, aw, xg, bs, scores }，hw/dr/aw 是胜/平/负概率
export function predict(g, st, m, leagueAvg) {
  const H = st.get(m[2]), A = st.get(m[3]);
  const hn = Math.max(1, H.n), an = Math.max(1, A.n);
  const half = leagueAvg / 2;
  // 8 个因子各自算出的主客期望进球
  const attH = (H.gf / hn) / half;                    // 进攻
  const defH = (H.ga / hn) / half;                    // 防守（主队失球少 = 防守好）
  const stH = H.n >= 5 ? (H.st / hn * 0.32) / half : 1; // 射正
  const formH = H.form.length ? H.form.reduce((a, b) => a + b, 0) / H.form.length / 1.5 : 1; // 近况
  const key = m[2] < m[3] ? m[2] + '_' + m[3] : m[3] + '_' + m[2];
  const hh = st.h2h.get(key);
  const h2hH = hh ? (hh.h > hh.a ? 1.1 : hh.h < hh.a ? 0.9 : 1) : 1; // 交手
  const injH = 1, lineH = 1; // 伤病、阵容：没数据时中性 1，有伤病/轮换数据时再接（数据源待定）
  const attA = (A.gf / an) / half;
  const defA = (A.ga / an) / half;
  const stA = A.n >= 5 ? (A.st / an * 0.32) / half : 1;
  const formA = A.form.length ? A.form.reduce((a, b) => a + b, 0) / A.form.length / 1.5 : 1;
  const h2hA = 2 - h2hH;
  const injA = 1, lineA = 1;
  // 加权：主队期望进球 = 各因子加权；客队同理
  const w = (i) => g['w' + i] || 0;
  const wSum = FACTORS.reduce((s, _, i) => s + w(i), 0) || 1;
  const lh = Math.max(0.15, (
    w(0) * attH * defA + w(1) * (2 - defH) * (2 - attA) + w(2) * stH + w(3) * g.homeMult +
    w(4) * formH + w(5) * h2hH + w(6) * 1 + w(7) * 1 + w(8) * injH + w(9) * lineH
  ) / wSum * half * g.homeMult);
  const la = Math.max(0.15, (
    w(0) * attA * defH + w(1) * (2 - defA) * (2 - attH) + w(2) * stA + w(3) * 1 +
    w(4) * formA + w(5) * h2hA + w(6) * 1 + w(7) * 1 + w(8) * injA + w(9) * lineA
  ) / wSum * half * g.awayMult);
  const ph = [], pa = [];
  for (let k = 0; k < N; k++) { ph.push(Math.exp(-lh) * Math.pow(lh, k) / FACT[k]); pa.push(Math.exp(-la) * Math.pow(la, k) / FACT[k]); }
  let hw = 0, dr = 0, aw = 0;
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    if (i > j) hw += ph[i] * pa[j];
    else if (i === j) dr += ph[i] * pa[j];
    else aw += ph[i] * pa[j];
  }
  dr *= g.drawW;
  const s = hw + dr + aw;
  let best = [0, 0], bp = -1;
  for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) { const p = ph[i] * pa[j]; if (p > bp) { bp = p; best = [i, j]; } }
  return { hw: hw / s, dr: dr / s, aw: aw / s, xg: lh.toFixed(2) + '-' + la.toFixed(2), bs: best[0] + '-' + best[1], lh, la, scores: topScores(lh, la) };
}

// 结合预测：前 k 名按准度加权，一起算胜平负概率，不只看领头一个
export function predictEnsemble(pop, st, m, leagueAvg, k = 8) {
  const top = pop.slice(0, k);
  let hw = 0, dr = 0, aw = 0, lh = 0, la = 0, wSum = 0;
  for (const ind of top) {
    const w = Math.max(0.01, ind.fit || 0);
    const p = predict(ind.genome, st, m, leagueAvg);
    hw += p.hw * w; dr += p.dr * w; aw += p.aw * w; lh += p.lh * w; la += p.la * w; wSum += w;
  }
  hw /= wSum; dr /= wSum; aw /= wSum; lh /= wSum; la /= wSum;
  return { hw, dr, aw, xg: lh.toFixed(2) + '-' + la.toFixed(2), lh, la, scores: topScores(lh, la) };
}

// 前 k 名的平均基因：结合预测的因子权重，表里显示这个
export function avgGenome(pop, k = 8) {
  const top = pop.slice(0, k);
  const g = {};
  for (const G of GENES) {
    let s = 0;
    for (const ind of top) s += ind.genome[G.key] || 0;
    g[G.key] = s / top.length;
  }
  return g;
}

// 解释一次预测：每个因子往主胜推了多少（正数推主胜，负数推客胜），按影响力排好
// 用来看“为什么这场预测主胜/客胜/平”，算错了也能看到是哪个因子带偏的
export function explain(g, st, m, leagueAvg) {
  const H = st.get(m[2]), A = st.get(m[3]);
  const hn = Math.max(1, H.n), an = Math.max(1, A.n);
  const half = leagueAvg / 2;
  const attH = (H.gf / hn) / half, defH = (H.ga / hn) / half;
  const stH = H.n >= 5 ? (H.st / hn * 0.32) / half : 1;
  const formH = H.form.length ? H.form.reduce((a, b) => a + b, 0) / H.form.length / 1.5 : 1;
  const key = m[2] < m[3] ? m[2] + '_' + m[3] : m[3] + '_' + m[2];
  const hh = st.h2h.get(key);
  const h2hH = hh ? (hh.h > hh.a ? 1.1 : hh.h < hh.a ? 0.9 : 1) : 1;
  const attA = (A.gf / an) / half, defA = (A.ga / an) / half;
  const stA = A.n >= 5 ? (A.st / an * 0.32) / half : 1;
  const formA = A.form.length ? A.form.reduce((a, b) => a + b, 0) / A.form.length / 1.5 : 1;
  const h2hA = 2 - h2hH;
  const w = (i) => g['w' + i] || 0;
  const wSum = FACTORS.reduce((s, _, i) => s + w(i), 0) || 1;
  const vals = [
    [w(0) * (attH * defA - attA * defH), '进攻'],
    [w(1) * ((2 - defH) * (2 - attA) - (2 - defA) * (2 - attH)), '防守'],
    [w(2) * (stH - stA), '射正'],
    [w(3) * (g.homeMult - 1), '主场'],
    [w(4) * (formH - formA), '近况'],
    [w(5) * (h2hH - h2hA), '交手'],
  ];
  const out = vals.map(([push, name]) => ({ name, push: push / wSum * half })).sort((a, b) => Math.abs(b.push) - Math.abs(a.push));
  return out;
}

// 在一组比赛上测一个基因组：从头跑建球队状态，只给 [from, to) 内的比赛计分
// 返回 { acc, n, correct }，acc 是胜平负预测准度
export function evaluate(g, matches, leagueAvg, from = 0, to = matches.length) {
  const st = buildTeamState(matches);
  let correct = 0, n = 0;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const scoring = i >= from && i < to;
    if (scoring && st.get(m[2]).n >= 5 && st.get(m[3]).n >= 5) {
      const p = predict(g, st, m, leagueAvg);
      const pred = p.hw >= p.dr && p.hw >= p.aw ? 'H' : p.aw >= p.dr ? 'A' : 'D';
      const actual = m[4] > m[5] ? 'H' : m[4] < m[5] ? 'A' : 'D';
      if (pred === actual) correct++;
      n++;
    }
    updateState(st, m);
  }
  return { acc: n ? correct / n : 0, n, correct };
}

// 在一组比赛上测结合预测的准度：前 k 名加权一起算，只给 [from, to) 内的比赛计分
export function evaluateEnsemble(pop, matches, leagueAvg, from = 0, to = matches.length, k = 8) {
  const st = buildTeamState(matches);
  let correct = 0, n = 0;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const scoring = i >= from && i < to;
    if (scoring && st.get(m[2]).n >= 5 && st.get(m[3]).n >= 5) {
      const p = predictEnsemble(pop, st, m, leagueAvg, k);
      const pred = p.hw >= p.dr && p.hw >= p.aw ? 'H' : p.aw >= p.dr ? 'A' : 'D';
      const actual = m[4] > m[5] ? 'H' : m[4] < m[5] ? 'A' : 'D';
      if (pred === actual) correct++;
      n++;
    }
    updateState(st, m);
  }
  return { acc: n ? correct / n : 0, n, correct };
}

// 双比分准度：前 k 名结合预测，每场取概率最高的两个比分，其中一个比分的结果
// （胜/平/负）和实际结果一样就算对。郝爷定的算法，不用比分对比分。
export function evaluateEnsembleTop2(pop, matches, leagueAvg, from = 0, to = matches.length, k = 8) {
  const st = buildTeamState(matches);
  let correct = 0, n = 0;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const scoring = i >= from && i < to;
    if (scoring && st.get(m[2]).n >= 5 && st.get(m[3]).n >= 5) {
      const p = predictEnsemble(pop, st, m, leagueAvg, k);
      const actual = m[4] > m[5] ? 'H' : m[4] < m[5] ? 'A' : 'D';
      if (p.scores[0].o === actual || p.scores[1].o === actual) correct++;
      n++;
    }
    updateState(st, m);
  }
  return { acc: n ? correct / n : 0, n, correct };
}

export function updateState(st, m) {
  const H = st.get(m[2]), A = st.get(m[3]);
  H.gf += m[4]; H.ga += m[5]; H.st += (m[6] || 0); H.n++;
  A.gf += m[5]; A.ga += m[4]; A.st += (m[7] || 0); A.n++;
  const hp = m[4] > m[5] ? 3 : m[4] === m[5] ? 1 : 0;
  const ap = 3 - hp;
  H.form.push(hp); if (H.form.length > 5) H.form.shift();
  A.form.push(ap); if (A.form.length > 5) A.form.shift();
  const key = m[2] < m[3] ? m[2] + '_' + m[3] : m[3] + '_' + m[2];
  const hh = st.h2h.get(key) || { h: 0, a: 0 };
  if (m[2] < m[3]) { hh.h += m[4]; hh.a += m[5]; } else { hh.h += m[5]; hh.a += m[4]; }
  st.h2h.set(key, hh);
}

// 进化：96 个基因组，每代按训练集准度排名，好的留种、交叉变异，8 个全新随机移民
// seedGenomes：上次存下来的精英权重，接着跑，不从头来
export class Evolution {
  constructor(matches, split, leagueAvg, { seed = 2026, pop = 96, elite = 8, immigrants = 8, seedGenomes = [] } = {}) {
    this.matches = matches; this.split = split; this.leagueAvg = leagueAvg;
    this.r = mulberry32(seed);
    this.N = pop; this.E = elite; this.I = immigrants;
    this.gen = 0; this.tested = 0; this.nextId = 1;
    this.leader = null;
    this.history = [];
    this.pop = [];
    for (const g of seedGenomes.slice(0, this.N)) this.pop.push(this._make(g));
    for (let k = this.pop.length; k < this.N; k++) this.pop.push(this._make(randomGenome(this.r)));
    this._rank();
  }
  _make(genome, parents = []) {
    const train = evaluate(genome, this.matches, this.leagueAvg, 500, this.split);
    const val = evaluate(genome, this.matches, this.leagueAvg, this.split, this.matches.length);
    this.tested++;
    return { id: this.nextId++, genome, parents, train, val, fit: train.acc };
  }
  _rank() {
    this.pop.sort((a, b) => b.fit - a.fit);
    this.leader = this.pop[0] || null;
  }
  step() {
    const elite = this.pop.slice(0, this.E);
    const oldIds = new Set(this.pop.map((x) => x.id));
    const next = [...elite];
    const newborn = [];
    while (next.length < this.N - this.I) {
      const a = elite[Math.floor(this.r() * elite.length)];
      const b = elite[Math.floor(this.r() * elite.length)];
      const kid = this._make(mutate(crossover(a.genome, b.genome, this.r), this.r), [a.id, b.id]);
      newborn.push(kid.id);
      next.push(kid);
    }
    for (let k = 0; k < this.I; k++) { const im = this._make(randomGenome(this.r)); newborn.push(im.id); next.push(im); }
    this.pop = next;
    this.gen++;
    this._rank();
    const newIds = new Set(this.pop.map((x) => x.id));
    const died = [...oldIds].filter((id) => !newIds.has(id));
    this.history.push({ gen: this.gen, best: this.leader.fit, val: this.leader.val.acc });
    if (this.history.length > 500) this.history.shift();
    return { leader: this.leader, newborn, died };
  }
}

// 主导因子：权重最大的那个，气泡颜色和分组用它
export function dominantFactor(g) {
  let best = 0, bestW = -1;
  for (let f = 0; f < FACTORS.length; f++) {
    const w = g['w' + f] || 0;
    if (w > bestW) { bestW = w; best = f; }
  }
  return best;
}
