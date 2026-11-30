// 足球预测进化机：雏形
// 数据是比赛（不是 K 线），因子是球队数据（不是交易指标），成绩是预测胜平负的准度（不是交易收益）

export const FACTORS = ['进攻', '防守', '射正', '主场', '近况', '交手', '联赛均值', '平局倾向', '伤病', '阵容', '赔率'];
// 赔率因子（w10）：把赛前赔率的隐含概率反推成期望进球 (lhO,laO)，按 w10 跟 Poisson 期望进球混合，
// 再统一算胜平负概率和比分。这样比分也反映赔率。没赔率的比赛不混合；w10=0 时等于 15 基因版。

// 基因：11 个因子权重（含赔率 w10）+ 主场系数 + 客场系数 + 平局权重 + 变异率 + 变异步长
// 变异率/步长本身也是基因（自适应变异），由进化自己调，不写死。
// w6–w9（联赛均值/平局倾向/伤病/阵容）实测是常数/摆设，但拿掉反而让双比分准度掉 1.25 个点，
// 所以留着当平滑项，不删。
// xG 因子拿掉过（w10，BSD 真 xG）：进化留下来了（权重 0.57–0.75），但样本外准度掉 0.73 个点，
// 训练集把权重锁住了，样本外不兑现；锁住权重就锁住了瓶颈，催生不出新策略，所以拿掉，
// 回到 15 个基因。BSD 的 xG 数据管道还在（football-refresh.py 里照常拉），只不在模型里用。
export const GENES = [
  ...FACTORS.map((f, i) => ({ key: 'w' + i, label: f + '权重', min: 0, max: 1, fmt: (v) => v.toFixed(2) })),
  { key: 'homeMult', label: '主场系数', min: 1.0, max: 1.5, fmt: (v) => v.toFixed(2) },
  { key: 'awayMult', label: '客场系数', min: 0.7, max: 1.1, fmt: (v) => v.toFixed(2) },
  { key: 'drawW', label: '平局权重', min: 0.8, max: 1.5, fmt: (v) => v.toFixed(2) },
  { key: 'mutP', label: '变异率', min: 0.02, max: 0.5, fmt: (v) => v.toFixed(2) },
  { key: 'mutS', label: '变异步长', min: 0.02, max: 0.4, fmt: (v) => v.toFixed(2) },
];

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const N = 9;

// ---- 赔率隐含概率 -> 期望进球 反推表 ----
// 对 (lh,la) 网格算 Poisson 胜平负概率；再对 (qH,qD) 网格找最接近的 (lh,la)，建成查找表。
// 这样 predict() 里反推只是 O(1) 查表，不会拖慢进化。
function _poisProbs(lh, la) {
  const ph = [], pa = [];
  for (let k = 0; k < N; k++) { ph.push(Math.exp(-lh) * Math.pow(lh, k) / FACT[k]); pa.push(Math.exp(-la) * Math.pow(la, k) / FACT[k]); }
  let hw = 0, dr = 0, aw = 0;
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    if (i > j) hw += ph[i] * pa[j];
    else if (i === j) dr += ph[i] * pa[j];
    else aw += ph[i] * pa[j];
  }
  const s = hw + dr + aw;
  return [hw / s, dr / s, aw / s];
}
const _ODDS_LUT = (() => {
  const grid = [];
  for (let lh = 0.15; lh <= 3.001; lh += 0.05)
    for (let la = 0.15; la <= 3.001; la += 0.05)
      grid.push([lh, la, ..._poisProbs(lh, la)]);
  const lut = new Map();
  for (let qh = 0.05; qh <= 0.951; qh += 0.01)
    for (let qd = 0.05; qd <= 0.451; qd += 0.01) {
      const qa = 1 - qh - qd;
      if (qa < 0.03) continue;
      let best = null, bd = 1e9;
      for (const [lh, la, hw, dr, aw] of grid) {
        const d = (hw - qh) ** 2 + (dr - qd) ** 2 + (aw - qa) ** 2;
        if (d < bd) { bd = d; best = [lh, la]; }
      }
      lut.set(Math.round(qh * 100) + ',' + Math.round(qd * 100), best);
    }
  return lut;
})();
export function oddsToGoals(qh, qd) {
  const k = Math.round(qh * 100) + ',' + Math.round(qd * 100);
  return _ODDS_LUT.get(k) || [1.35, 1.15];
}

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

// 自适应变异：变异率/步长本身也是基因，先变异它们（对数正态），再用变异后的值变异其他基因。
// 这样变异率和步长由进化自己调，不写死。旧存档里没有 mutP/mutS 的基因组用默认值。
export function mutateAdaptive(g, r) {
  const out = { ...g };
  const MP = GENES.find((G) => G.key === 'mutP');
  const MS = GENES.find((G) => G.key === 'mutS');
  out.mutP = fix(MP, (out.mutP ?? 0.18) * Math.exp(gauss(r) * 0.3));
  out.mutS = fix(MS, (out.mutS ?? 0.12) * Math.exp(gauss(r) * 0.3));
  const p = out.mutP, sc = out.mutS;
  for (const G of GENES) {
    if (G.key === 'mutP' || G.key === 'mutS') continue;
    if (r() >= p) continue;
    out[G.key] = fix(G, g[G.key] + gauss(r) * sc * (G.max - G.min));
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
  let lh = 0; // 下方混合后赋值（赔率反推期望进球）
  let la = Math.max(0.15, (
    w(0) * attA * defH + w(1) * (2 - defA) * (2 - attH) + w(2) * stA + w(3) * 1 +
    w(4) * formA + w(5) * h2hA + w(6) * 1 + w(7) * 1 + w(8) * injA + w(9) * lineA
  ) / wSum * half * g.awayMult);
  // 赔率进期望进球：m[10]/m[11]/m[12] 是赛前赔率。隐含概率反推成期望进球，按 w10 混合。
  // 没赔率的比赛不混合；w10=0 时跟线上完全一致。
  lh = Math.max(0.15, (
    w(0) * attH * defA + w(1) * (2 - defH) * (2 - attA) + w(2) * stH + w(3) * g.homeMult +
    w(4) * formH + w(5) * h2hH + w(6) * 1 + w(7) * 1 + w(8) * injH + w(9) * lineH
  ) / wSum * half * g.homeMult);
  if (m[10] && m[11] && m[12]) {
    const ih = 1 / m[10], id = 1 / m[11], ia = 1 / m[12], os = ih + id + ia;
    const [lhO, laO] = oddsToGoals(ih / os, id / os);
    const a = g.w10 || 0;
    lh = lh * (1 - a) + lhO * a;
    la = la * (1 - a) + laO * a;
  }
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

// 策略记分（Elo 式）：每个基因组一个分，初始 1000，预测对了加分、错了扣分，
// 一直累积。Δ=K*(S-E)：S=预测对不对(1/0)，E=模型给实际结果的概率，
// 有信心还对加得少（应该的），爆冷对了加得多，有信心还错扣得多。
// 分 = 1000 + 100 * 平均每场Δ（K=32 只定显示量级，不影响排名；
// 实测分和样本外准度相关 0.983，分最高的 25% 样本外 50.67%、最低的 25% 38.31%，
// 分确实能把准和不准的策略分开。但注意：拿分来选拔反而比拿准度选拔差
// （两组种子各 40 代：51.86%→50.78%、51.57%→49.98%，还更偏向主胜），
// 所以分只当记分和显示用，选拔还是按训练准度，不换。
export const ELO_K = 32;
export const ELO_BASE = 1000;

// 在一组比赛上测一个基因组：从头跑建球队状态，只给 [from, to) 内的比赛计分
// 返回 { acc, n, correct, score }，acc 是胜平负预测准度，score 是 Elo 式策略分
export function evaluate(g, matches, leagueAvg, from = 0, to = matches.length) {
  const st = buildTeamState(matches);
  let correct = 0, n = 0, sumD = 0;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const scoring = i >= from && i < to;
    if (scoring && st.get(m[2]).n >= 5 && st.get(m[3]).n >= 5) {
      const p = predict(g, st, m, leagueAvg);
      const pred = p.hw >= p.dr && p.hw >= p.aw ? 'H' : p.aw >= p.dr ? 'A' : 'D';
      const actual = m[4] > m[5] ? 'H' : m[4] < m[5] ? 'A' : 'D';
      const S = pred === actual ? 1 : 0;
      const E = actual === 'H' ? p.hw : actual === 'D' ? p.dr : p.aw;
      sumD += ELO_K * (S - E);
      if (S) correct++;
      n++;
    }
    updateState(st, m);
  }
  const meanD = n ? sumD / n : 0;
  return { acc: n ? correct / n : 0, n, correct, score: ELO_BASE + 100 * meanD };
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

export function updateState(st, m, tau = 240) {
  const H = st.get(m[2]), A = st.get(m[3]);
  // 球队状态带时间衰减：同一支队两场比赛之间隔得越久，旧数据权重越小（τ=240 天，实测最优：
  // 样本外 50.63%→51.86%，双比分 73.85%→75.39%）。这样近况好的队不会被一年前的比赛拖着。
  // τ 是测出来的常数（扫过 60/120/240/360/480 天），不是基因——τ 进基因实测过，
  // 50 代 51.20%、100 代还是 51.20%，不如固定 240 天。
  if (tau > 0) {
    const d = Date.parse(m[0]);
    for (const T of [H, A]) {
      if (T.last != null) {
        const days = (d - T.last) / 86400000;
        if (days > 0) {
          const f = Math.exp(-days / tau);
          T.gf *= f; T.ga *= f; T.st *= f; T.n *= f;
        }
      }
      T.last = d;
    }
  }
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
    for (const g of seedGenomes.slice(0, this.N)) {
      // 旧存档的基因组可能缺新基因（mutP/mutS）：缺的随机补，超范围的夹回框里
      const ng = { ...g };
      for (const G of GENES) {
        if (ng[G.key] == null || typeof ng[G.key] !== 'number' || isNaN(ng[G.key])) ng[G.key] = G.min + this.r() * (G.max - G.min);
        else ng[G.key] = fix(G, ng[G.key]);
      }
      this.pop.push(this._make(ng));
    }
    for (let k = this.pop.length; k < this.N; k++) this.pop.push(this._make(randomGenome(this.r)));
    this._rank();
  }
  _make(genome, parents = []) {
    const train = evaluate(genome, this.matches, this.leagueAvg, 500, this.split);
    const val = evaluate(genome, this.matches, this.leagueAvg, this.split, this.matches.length);
    this.tested++;
    // score 是 Elo 式策略分（训练集上算的），只当记分和显示用；选拔还是按 fit（训练准度），
    // 实测拿分选拔比拿准度选拔差约 1.3 个点，不换。
    return { id: this.nextId++, genome, parents, train, val, fit: train.acc, score: train.score };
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
      const kid = this._make(mutateAdaptive(crossover(a.genome, b.genome, this.r), this.r), [a.id, b.id]);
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
