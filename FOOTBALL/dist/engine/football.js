// 足球预测进化机：雏形
// 数据是比赛（不是 K 线），因子是球队数据（不是交易指标），成绩是预测胜平负的准度（不是交易收益）

export const FACTORS = ['进攻', '防守', '射正', '主场', '近况', '交手', '联赛均值', '平局倾向', '伤病', '阵容', '赔率'];
// 赔率因子（w10）：把赛前赔率的隐含概率反推成期望进球 (lhO,laO)，按 w10 跟 Poisson 期望进球混合，
// 再统一算胜平负概率和比分。这样比分也反映赔率。没赔率的比赛不混合；w10=0 时等于 15 基因版。

// 基因：9 个因子权重（伤病 w8、阵容 w9 已扔，2026-12-01 郝爷：没起作用的不要占地方）+ 主场系数 + 客场系数 + 平局权重 + 变异率 + 变异步长
// 比分公式基因（2026-12-01，公式自己进化，不写死）：scoreDist（分布：Poisson/Dixon-Coles/经验分布）
// + scoreRule（top2 规则：概率最高两个/不同赛果/胜平负对齐）是分类基因，scoreRho（DC 相关）是浮动基因。
// 选拔压力默认 fitMode='top2'（胜平负 + 0.5×双比分）：比分公式靠它进化、淘汰——
// 实测 EVO-A（经验分布 + 胜平负对齐）样本外胜平负 53.78%、双比分 78.33%，top1 再也没 1-1，
// Dixon-Coles 两个种子都被淘汰。经验分布表由 buildEmpiricalTable() 在页面里从历史比赛现建，
// 没有表时退回 Poisson，不影响跑。
// 变异率/步长本身也是基因（自适应变异），由进化自己调，不写死。
// w6–w7（联赛均值/平局倾向）实测是常数/摆设，但拿掉反而让双比分准度掉 1.25 个点，
// 所以留着当平滑项，不删。w8 伤病、w9 阵容已扔（2026-12-01）：伤病权重 0.00、阵容 0.07，
// 测过没用，郝爷让扔了；旧基因组里残留的 w8/w9 不再被读、不再被调。
// xG 因子拿掉过（w10，BSD 真 xG）：进化留下来了（权重 0.57–0.75），但样本外准度掉 0.73 个点，
// 训练集把权重锁住了，样本外不兑现；锁住权重就锁住了瓶颈，催生不出新策略，所以拿掉，
// 回到 15 个基因。BSD 的 xG 数据管道还在（football-refresh.py 里照常拉），只不在模型里用。
export const GENES = [
  ...FACTORS.map((f, i) => ({ key: 'w' + i, label: f + '权重', min: 0, max: 1, fmt: (v) => v.toFixed(2) })).filter((_, i) => i !== 8 && i !== 9), // w8 伤病、w9 阵容已扔，不进基因
  { key: 'homeMult', label: '主场系数', min: 1.0, max: 1.5, fmt: (v) => v.toFixed(2) },
  { key: 'awayMult', label: '客场系数', min: 0.7, max: 1.1, fmt: (v) => v.toFixed(2) },
  { key: 'drawW', label: '平局权重', min: 0.8, max: 1.5, fmt: (v) => v.toFixed(2) },
  { key: 'temp', label: '信心', min: 0.3, max: 1, def: 1, fmt: (v) => v.toFixed(2) },
  { key: 'mutP', label: '变异率', min: 0.02, max: 0.5, fmt: (v) => v.toFixed(2) },
  { key: 'mutS', label: '变异步长', min: 0.02, max: 0.4, fmt: (v) => v.toFixed(2) },
  { key: 'scoreRho', label: 'DC相关', min: -0.2, max: 0.2, fmt: (v) => v.toFixed(2) },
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
  // 比分公式分类基因：scoreDist 0=Poisson 1=Dixon-Coles 2=经验分布；scoreRule 0=概率最高两个 1=不同赛果 2=胜平负对齐
  g.scoreDist = Math.floor(r() * 3);
  g.scoreRule = Math.floor(r() * 3);
  return g;
}
export function crossover(a, b, r) {
  const g = {};
  for (const G of GENES) g[G.key] = r() < 0.5 ? a[G.key] : b[G.key];
  g.scoreDist = r() < 0.5 ? (a.scoreDist ?? 0) : (b.scoreDist ?? 0);
  g.scoreRule = r() < 0.5 ? (a.scoreRule ?? 0) : (b.scoreRule ?? 0);
  return g;
}
export function mutate(g, r, p = 0.18, scale = 0.12) {
  const out = { ...g };
  for (const G of GENES) {
    if (r() >= p) continue;
    out[G.key] = fix(G, g[G.key] + gauss(r) * scale * (G.max - G.min));
  }
  if (r() < p) out.scoreDist = Math.floor(r() * 3);
  if (r() < p) out.scoreRule = Math.floor(r() * 3);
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
  if (r() < p) out.scoreDist = Math.floor(r() * 3);
  if (r() < p) out.scoreRule = Math.floor(r() * 3);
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

// ---- 比分公式基因（郝爷：算比分的公式不能写死，要自己进化） ----
// scoreDist：比分分布 0=Poisson / 1=Dixon-Coles（rho 修正） / 2=经验分布（训练数据学的比分频率）
// scoreRule：top2 选取规则 0=概率最高两个 / 1=top1+不同赛果里概率最高的 / 2=跟胜平负预测对齐
// scoreRho：Dixon-Coles 相关系数（scoreDist=1 时用），GENES 里的浮动基因
// 胜平负概率（hw/dr/aw）还是 Poisson 算的，不动；比分公式只决定 scores。
// 所以选拔压力必须包含比分指标（fitMode top2/exact2），不然比分基因是中性的、进化不动它。
// 旧存档缺这三个基因时默认 scoreDist=0、scoreRule=0、scoreRho=0，跟线上完全一致。
export const SCORE_DISTS = ['Poisson', 'DixonColes', '经验分布'];
export const SCORE_RULES = ['概率最高两个', '不同赛果', '胜平负对齐'];
let _EMP = null; // 经验分布表：{ 'lh桶,la桶': Float64Array(81) }，setEmpirical() 注入；没有或桶太稀就退回 Poisson
export function setEmpirical(table) { _EMP = table; }
export function getEmpirical() { return _EMP; }

// 给定 (lh,la) 和基因组，算 81 个比分格子的概率（9x9，0-8 球）
function _scoreProbs(lh, la, g) {
  const dist = g.scoreDist ?? 0;
  if (dist === 2 && _EMP) {
    const key = Math.round(lh * 2) / 2 + ',' + Math.round(la * 2) / 2;
    const tab = _EMP[key];
    if (tab) return tab;
  }
  const ph = [], pa = [];
  for (let k = 0; k < N; k++) { ph.push(Math.exp(-lh) * Math.pow(lh, k) / FACT[k]); pa.push(Math.exp(-la) * Math.pow(la, k) / FACT[k]); }
  const P = new Float64Array(81);
  const rho = dist === 1 ? (g.scoreRho ?? 0) : 0;
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    let p = ph[i] * pa[j];
    if (rho !== 0) {
      if (i === 0 && j === 0) p *= (1 - lh * la * rho);
      else if (i === 1 && j === 0) p *= (1 + la * rho);
      else if (i === 0 && j === 1) p *= (1 + lh * rho);
      else if (i === 1 && j === 1) p *= (1 - rho);
    }
    P[i * 9 + j] = Math.max(0, p);
  }
  return P;
}

// 概率最高的两个比分：跟线上同一套返回格式 { h, a, s, p, o }；o 是比分的结果 H/D/A
// order：胜平负赛果按概率从高到低排（predict 里算好传进来），rule=2 用它来对齐
export function topScores(lh, la, g = {}, order = null) {
  const P = _scoreProbs(lh, la, g);
  const cells = [];
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    cells.push({ h: i, a: j, s: i + '-' + j, p: P[i * 9 + j], o: i > j ? 'H' : i < j ? 'A' : 'D' });
  }
  cells.sort((a, b) => b.p - a.p);
  const rule = g.scoreRule ?? 0;
  // 两个比分永远都在预测赛果里：先按预测赛果过滤，再取概率最高的两个。
  // 这是硬性要求，不是可进化的选项：比分必须跟着预测走。
  if (order && order.length >= 1) {
    const inOutcome = cells.filter((c) => c.o === order[0]);
    const b1 = inOutcome[0] || cells[0];
    const b2 = inOutcome[1] || cells.find((c) => c.o !== b1.o) || cells[1];
    return [b1, b2];
  }
  if (rule === 1) {
    // top1 + 不同赛果里概率最高的：两个比分永远覆盖两个不同赛果
    const b1 = cells[0];
    const b2 = cells.find((c) => c.o !== b1.o) || cells[1];
    return [b1, b2];
  }
  if (rule === 2 && order && order.length >= 2) {
    // 跟胜平负预测对齐：两个比分都在预测赛果里，取该赛果里概率最高的两个
    const inOutcome = cells.filter((c) => c.o === order[0]);
    const b1 = inOutcome[0] || cells[0];
    const b2 = inOutcome[1] || cells.find((c) => c.o !== b1.o) || cells[1];
    return [b1, b2];
  }
  return [cells[0], cells[1]];
}

// 预测一场比赛：返回 { hw, dr, aw, xg, bs, scores }，hw/dr/aw 是胜/平/负概率
// 郝爷的过关基准线（2026-12-01 定）：模型输出的三个数，赢的不超过 43%，另外两个不低于 26%
// 多出来的点按另外两个原来的比例分。直接写在模型里，模型算出来的数就按这条线出。
export const BASELINE_CAP = 0.43;
export const BASELINE_FLOOR = 0.26;
export function clampBaseline(hw, dr, aw) {
  const arr = [hw, dr, aw];
  const mx = Math.max(...arr);
  const idx = arr.indexOf(mx);
  let a = arr.map((v, j) => j === idx ? Math.min(v, BASELINE_CAP) : Math.max(v, BASELINE_FLOOR));
  let s = a.reduce((x, y) => x + y, 0);
  let rem = 1 - s;
  const others = arr.map((v, j) => j === idx ? 0 : v);
  const tot = others.reduce((x, y) => x + y, 0);
  if (rem >= 0) {
    a = a.map((v, j) => j === idx ? v : v + rem * (others[j] / tot));
  } else {
    const ex = a.map((v, j) => j === idx ? 0 : v - BASELINE_FLOOR);
    const totEx = ex.reduce((x, y) => x + y, 0);
    a = a.map((v, j) => j === idx ? v : v + rem * (ex[j] / totEx));
  }
  return a;
}

export function predict(g, st, m, leagueAvg, raw = false) {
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
  const attA = (A.gf / an) / half;
  const defA = (A.ga / an) / half;
  const stA = A.n >= 5 ? (A.st / an * 0.32) / half : 1;
  const formA = A.form.length ? A.form.reduce((a, b) => a + b, 0) / A.form.length / 1.5 : 1;
  const h2hA = 2 - h2hH;
  // 加权：主队期望进球 = 各因子加权；客队同理
  const w = (i) => g['w' + i] || 0;
  const wSum = FACTORS.reduce((s, _, i) => (i === 8 || i === 9) ? s : s + w(i), 0) || 1; // w8 伤病、w9 阵容已扔，不计入
  let lh = 0; // 下方混合后赋值（赔率反推期望进球）
  let la = Math.max(0.15, (
    w(0) * attA * defH + w(1) * (2 - defA) * (2 - attH) + w(2) * stA + w(3) * 1 +
    w(4) * formA + w(5) * h2hA + w(6) * 1 + w(7) * 1
  ) / wSum * half * g.awayMult);
  // 赔率进期望进球：m[10]/m[11]/m[12] 是赛前赔率。隐含概率反推成期望进球，按 w10 混合。
  // 没赔率的比赛不混合；w10=0 时跟线上完全一致。
  lh = Math.max(0.15, (
    w(0) * attH * defA + w(1) * (2 - defH) * (2 - attA) + w(2) * stH + w(3) * g.homeMult +
    w(4) * formH + w(5) * h2hH + w(6) * 1 + w(7) * 1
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
  // 信心基因 temp（2026-12-01，郝爷：有的比赛信心给高了）：把算出来的三个数往均分（各 1/3）收一收，
  // temp=1 不收（跟以前一样），temp 越小收得越多、信心越低。进化自己调这个值，旧存档缺 temp 默认 1。
  const t = g.temp ?? 1;
  let hwN = (hw / s) * t + (1 - t) * (1 / 3);
  let drN = (dr / s) * t + (1 - t) * (1 / 3);
  let awN = (aw / s) * t + (1 - t) * (1 / 3);
  const sN = hwN + drN + awN;
  hwN /= sN; drN /= sN; awN /= sN;
  let best = [0, 0], bp = -1;
  for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) { const p = ph[i] * pa[j]; if (p > bp) { bp = p; best = [i, j]; } }
  const order = [['H', hw], ['D', dr], ['A', aw]].sort((a, b) => b[1] - a[1]).map((x) => x[0]);
  // raw=true 时不过基准线，返回模型真正算出来的数（过关测试用这个，不然基准线把每个数都顶到 26% 以上、场场都过关，测不出对错）
  if (raw) return { hw: hwN, dr: drN, aw: awN, xg: lh.toFixed(2) + '-' + la.toFixed(2), bs: best[0] + '-' + best[1], lh, la, scores: topScores(lh, la, g, order) };
  const [chw, cdr, caw] = clampBaseline(hwN, drN, awN);
  return { hw: chw, dr: cdr, aw: caw, xg: lh.toFixed(2) + '-' + la.toFixed(2), bs: best[0] + '-' + best[1], lh, la, scores: topScores(lh, la, g, order) };
}

// 结合预测：前 k 名按准度加权，一起算胜平负概率，不只看领头一个
// raw=true 时不过基准线，返回模型真正算出来的数（过关测试用这个）
export function predictEnsemble(pop, st, m, leagueAvg, k = 8, raw = false) {
  const top = pop.slice(0, k);
  let hw = 0, dr = 0, aw = 0, lh = 0, la = 0, wSum = 0;
  for (const ind of top) {
    const w = Math.max(0.01, ind.fit || 0);
    const p = predict(ind.genome, st, m, leagueAvg, raw);
    hw += p.hw * w; dr += p.dr * w; aw += p.aw * w; lh += p.lh * w; la += p.la * w; wSum += w;
  }
  hw /= wSum; dr /= wSum; aw /= wSum; lh /= wSum; la /= wSum;
  const order = [['H', hw], ['D', dr], ['A', aw]].sort((a, b) => b[1] - a[1]).map((x) => x[0]);
  if (raw) return { hw, dr, aw, xg: lh.toFixed(2) + '-' + la.toFixed(2), lh, la, scores: topScores(lh, la, top[0].genome, order) };
  const [chw, cdr, caw] = clampBaseline(hw, dr, aw);
  return { hw: chw, dr: cdr, aw: caw, xg: lh.toFixed(2) + '-' + la.toFixed(2), lh, la, scores: topScores(lh, la, top[0].genome, order) };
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
  const wSum = FACTORS.reduce((s, _, i) => (i === 8 || i === 9) ? s : s + w(i), 0) || 1; // w8 伤病、w9 阵容已扔，不计入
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

// 郝爷的准度百分比（2026-12-01）：前 k 名结合预测，每场实际结果那个数的平均值。
// 就是新标准里选拔用的那个数（实际结果给的概率越高越好），显示成百分比给他看。
export function evaluateEnsembleMeanP(pop, matches, leagueAvg, from = 0, to = matches.length, k = 8) {
  const st = buildTeamState(matches);
  let sumP = 0, n = 0;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const scoring = i >= from && i < to;
    if (scoring && st.get(m[2]).n >= 5 && st.get(m[3]).n >= 5) {
      const p = predictEnsemble(pop, st, m, leagueAvg, k);
      const actual = m[4] > m[5] ? 'H' : m[4] < m[5] ? 'A' : 'D';
      sumP += actual === 'H' ? p.hw : actual === 'D' ? p.dr : p.aw;
      n++;
    }
    updateState(st, m);
  }
  return { meanP: n ? sumP / n : 0, n };
}

// 郝爷的过关标准（2026-12-01）：前 k 名结合预测，每场实际结果那个数不低于 25%（四舍五入到整数）就算过关。
// 只报场数，不报比例。BASELINE_PASS = 25。
// 注意：过关测的是模型真正算出来的数（raw，不过基准线）。基准线把每个数顶到 26% 以上，
// 用卡过线的数测会场场都过关、测不出对错；拜仁那种信心给足了还错的场，用原数测才会被算成没过关。
export const BASELINE_PASS = 25;
export function evaluateEnsemblePass(pop, matches, leagueAvg, from = 0, to = matches.length, k = 8) {
  const st = buildTeamState(matches);
  let pass = 0, n = 0;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const scoring = i >= from && i < to;
    if (scoring && st.get(m[2]).n >= 5 && st.get(m[3]).n >= 5) {
      const p = predictEnsemble(pop, st, m, leagueAvg, k, true);
      const actual = m[4] > m[5] ? 'H' : m[4] < m[5] ? 'A' : 'D';
      const pt = actual === 'H' ? p.hw : actual === 'D' ? p.dr : p.aw;
      if (Math.round(pt * 100) >= BASELINE_PASS) pass++;
      n++;
    }
    updateState(st, m);
  }
  return { pass, n, fail: n - pass };
}
// acc 胜平负准度；acc2 双比分（两个比分里有一个赛果对）；exact1 top1 比分恰好等于实际比分；
// exact2 两个比分里有一个恰好等于实际比分。郝爷要的是“两个赛果跟实际赛果一样”，exact2 就是这个数。
export function evaluateFull(g, matches, leagueAvg, from = 0, to = matches.length) {
  const st = buildTeamState(matches);
  let correct = 0, correct2 = 0, exact1 = 0, exact2 = 0, n = 0, sumD = 0, sumP = 0;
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
      sumP += E;
      if (S) correct++;
      if (p.scores[0].o === actual || p.scores[1].o === actual) correct2++;
      const actualS = m[4] + '-' + m[5];
      if (p.scores[0].s === actualS) exact1++;
      if (p.scores[0].s === actualS || p.scores[1].s === actualS) exact2++;
      n++;
    }
    updateState(st, m);
  }
  const meanD = n ? sumD / n : 0;
  return { acc: n ? correct / n : 0, acc2: n ? correct2 / n : 0, exact1: n ? exact1 / n : 0, exact2: n ? exact2 / n : 0, meanP: n ? sumP / n : 0, n, correct, correct2, exact1n: exact1, exact2n: exact2, score: ELO_BASE + 100 * meanD };
}

// 从历史比赛建经验比分表：按领头基因组算出的 (lh,la) 分桶（0.5 一档），桶里记各比分实际出现过多少次。
// 只用 [from,to) 内的比赛（线上是全部历史比赛，预测的是未来赛程，不偷看）；桶里不到 30 场就不要，
// 用的时候退回 Poisson。add-1 平滑。页面打开时建一次、每 30 分钟重建一次，领头变了、数据新了表也跟着新。
export function buildEmpiricalTable(matches, refGenome, leagueAvg, from = 0, to = matches.length) {
  const g0 = { ...refGenome, scoreDist: 0, scoreRule: 0, scoreRho: 0 };
  const st = buildTeamState(matches);
  const buckets = new Map();
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    if (i >= from && i < to && st.get(m[2]).n >= 5 && st.get(m[3]).n >= 5) {
      const p = predict(g0, st, m, leagueAvg);
      const key = Math.round(p.lh * 2) / 2 + ',' + Math.round(p.la * 2) / 2;
      let b = buckets.get(key);
      if (!b) { b = { n: 0, c: new Float64Array(81) }; buckets.set(key, b); }
      b.n++;
      b.c[Math.min(8, m[4]) * 9 + Math.min(8, m[5])]++;
    }
    updateState(st, m);
  }
  const table = {};
  for (const [k, b] of buckets) {
    if (b.n < 30) continue;
    const P = new Float64Array(81);
    const denom = b.n + 81;
    for (let c = 0; c < 81; c++) P[c] = (b.c[c] + 1) / denom;
    table[k] = P;
  }
  return table;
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
    constructor(matches, split, leagueAvg, { seed = 2026, pop = 96, elite = 8, immigrants = 8, seedGenomes = [], fitMode = 'meanp' } = {}) {
    this.fitMode = fitMode;
    this.matches = matches; this.split = split; this.leagueAvg = leagueAvg;
    this.r = mulberry32(seed);
    this.N = pop; this.E = elite; this.I = immigrants;
    this.gen = 0; this.tested = 0; this.nextId = 1;
    this.leader = null;
    this.history = [];
    this.pop = [];
    for (const g of seedGenomes.slice(0, this.N)) {
      // 旧存档的基因组可能缺新基因（mutP/mutS/temp）：缺的按基因的 def 补（temp 缺了默认 1，不收信心），没 def 的随机补，超范围的夹回框里
      const ng = { ...g };
      for (const G of GENES) {
        if (ng[G.key] == null || typeof ng[G.key] !== 'number' || isNaN(ng[G.key])) ng[G.key] = G.def ?? (G.min + this.r() * (G.max - G.min));
        else ng[G.key] = fix(G, ng[G.key]);
      }
      // 比分公式基因缺的也随机补：不补就全是 Poisson(0)，旧领头永远占着第一名，新公式接管不了
      if (ng.scoreDist == null || ![0, 1, 2].includes(ng.scoreDist)) ng.scoreDist = Math.floor(this.r() * 3);
      if (ng.scoreRule == null || ![0, 1, 2].includes(ng.scoreRule)) ng.scoreRule = Math.floor(this.r() * 3);
      if (ng.scoreRho == null || typeof ng.scoreRho !== 'number' || isNaN(ng.scoreRho)) ng.scoreRho = -0.2 + this.r() * 0.4;
      this.pop.push(this._make(ng));
    }
    for (let k = this.pop.length; k < this.N; k++) this.pop.push(this._make(randomGenome(this.r)));
    this._rank();
    this.shareLog = [this._shares()];
  }
  _make(genome, parents = []) {
    // 选拔压力：fitMode=wdl 只看胜平负（比分基因中性，进化不动它——对照机制）；
    // top2/exact2 把比分指标加进适应度（胜平负还是主指标，比分是副指标，权重 0.5），
    // 比分公式才能被选拔、进化、淘汰。
    // meanp（郝爷定的过关线，2026-12-01）：主指标是实际结果那个概率的平均值，
    // 也就是每场实际结果给的概率越高越好，副指标还是双比分 0.5。
    const train = this.fitMode === 'wdl'
      ? evaluate(genome, this.matches, this.leagueAvg, 500, this.split)
      : evaluateFull(genome, this.matches, this.leagueAvg, 500, this.split);
    const val = evaluate(genome, this.matches, this.leagueAvg, this.split, this.matches.length);
    this.tested++;
    let fit = train.acc;
    if (this.fitMode === 'top2') fit = train.acc + 0.5 * (train.acc2 || 0);
    else if (this.fitMode === 'exact2') fit = train.acc + 0.5 * (train.exact2 || 0);
    else if (this.fitMode === 'meanp') fit = (train.meanP || 0) + 0.5 * (train.acc2 || 0);
    return { id: this.nextId++, genome, parents, train, val, fit, score: train.score };
  }
  _shares() {
    const countsD = [0, 0, 0], countsR = [0, 0, 0];
    for (const ind of this.pop) {
      countsD[ind.genome.scoreDist ?? 0]++;
      countsR[ind.genome.scoreRule ?? 0]++;
    }
    return { gen: this.gen, dist: countsD, rule: countsR };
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
    this.shareLog.push(this._shares());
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
