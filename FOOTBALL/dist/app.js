import { DATA } from './data/matches.js?v=202611301507';
import { FIXTURES } from './data/fixtures.js?v=202611301507';
import { Evolution, FACTORS, predict, predictEnsemble, evaluateEnsemble, avgGenome, explain, buildTeamState, updateState, dominantFactor } from './engine/football.js?v=202611301507';
import * as D from './ui/draw.js?v=202611301507';

const $ = (id) => document.getElementById(id);
const pct = (v) => (v * 100).toFixed(1) + '%';
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const hash = (k) => { let x = Math.imul(k ^ 0x9e3779b9, 0x85ebca6b); x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); x ^= x >>> 16; return (x >>> 0) / 4294967296; };

// 数据本身就是滚动窗口：只含当前赛季 + 上个赛季（2026-27/2025-26，巴甲是 2026/2025），不拉全部
const matches = DATA.matches;
const split = Math.floor(matches.length * 0.7);
let tot = 0;
for (const m of matches) tot += m[4] + m[5];
const leagueAvg = (tot / matches.length) / 2;

const EVO_KEY = 'football:evo-v1';
const savedEvo = loadEvo();
const evo = new Evolution(matches, split, leagueAvg, { pop: 48, elite: 8, immigrants: 8, seedGenomes: savedEvo.genomes });
if (savedEvo.gen) { evo.gen = savedEvo.gen; evo.tested = savedEvo.tested; }
const cvMesh = D.sized($('mesh'));

// 自动保存：把前 8 名的权重存下来，下次打开接着跑，不从头来；存坏了也不让页面死
function loadEvo() {
  try {
    const raw = localStorage.getItem(EVO_KEY);
    if (!raw) return { gen: 0, tested: 0, genomes: [] };
    const s = JSON.parse(raw);
    if (!s || !Array.isArray(s.genomes)) return { gen: 0, tested: 0, genomes: [] };
    return { gen: s.gen || 0, tested: s.tested || 0, genomes: s.genomes.filter((g) => g && typeof g === 'object') };
  } catch (e) { return { gen: 0, tested: 0, genomes: [] }; }
}
function saveEvo() {
  try {
    const top = evo.pop.slice(0, evo.E).map((ind) => ind.genome);
    localStorage.setItem(EVO_KEY, JSON.stringify({ gen: evo.gen, tested: evo.tested, genomes: top }));
  } catch (e) { /* 存不下也不影响跑 */ }
}

// ---------------- 碰撞气泡：一个节点 = 一个基因组，按主导因子着色，大小 = 准度排名 ----------------
const nodes = new Map();
let edges = [];
let t = 0;

function addNode(ind) {
  const g = ind.genome, fam = dominantFactor(g), sp = D.SPECIES[fam];
  nodes.set(ind.id, {
    id: ind.id, fam, born: -1, dies: null, ph: hash(ind.id) * 6.28,
    x: clamp(sp.cx + (hash(ind.id * 3 + 1) - 0.5) * 0.3, 0.04, 0.96),
    y: clamp(sp.cy + (hash(ind.id * 7 + 2) - 0.5) * 0.34, 0.07, 0.95),
    r: 3, halo: false, alpha: 1, scale: 1, dying: false,
  });
}
function rankNodes() {
  const N = evo.pop.length;
  evo.pop.forEach((ind, rank) => {
    const n = nodes.get(ind.id); if (!n) return;
    n.r = 2.6 + 8 * Math.pow(1 - rank / N, 2.5); n.halo = rank < evo.E;
  });
}
function buildEdges() {
  const list = [...nodes.values()];
  const out = [];
  list.forEach((n, i) => {
    const same = list.filter((m) => m !== n && m.fam === n.fam)
      .map((m) => [m.id, (m.x - n.x) ** 2 + (m.y - n.y) ** 2]).sort((a, b) => a[1] - b[1]);
    same.slice(0, 2).forEach(([id]) => { if (n.id < id) out.push([n.id, id, false]); });
    if (hash(n.id * 13) < 0.35) { const m = list[Math.floor(hash(n.id * 17 + i) * list.length)]; if (m && m.fam !== n.fam) out.push([n.id, m.id, true]); }
  });
  edges = out;
}
function syncNodes(newborn, died) {
  for (const id of died) nodes.delete(id);
  for (const id of newborn) { const ind = evo.pop.find((x) => x.id === id); if (ind) addNode(ind); }
  rankNodes(); buildEdges();
}
evo.pop.forEach((ind) => addNode(ind));
rankNodes(); buildEdges();

function render() {
  const L = evo.leader;
  if (!L) return;
  $('sGen').textContent = '#' + evo.gen;
  // 准度是前 8 名结合算出来的，不是领头一个人的
  const ensTrain = evaluateEnsemble(evo.pop, matches, leagueAvg, 500, split, 8);
  const ensVal = evaluateEnsemble(evo.pop, matches, leagueAvg, split, matches.length, 8);
  $('sAcc').textContent = pct(ensTrain.acc) + ' (' + ensTrain.n + '场)';
  $('sVal').textContent = pct(ensVal.acc) + ' (' + ensVal.n + '场)';
  $('sTested').textContent = evo.tested;
  const g = avgGenome(evo.pop, 8);
  const counts = new Array(FACTORS.length).fill(0);
  for (const n of nodes.values()) counts[n.fam]++;
  $('legend').innerHTML = FACTORS.map((f, i) => `<div><i style="background:${D.SPECIES[i].color}"></i>${f} <em>${counts[i]}</em></div>`).join('');
  $('factorList').innerHTML = FACTORS.map((f, i) => {
    const w = g['w' + i] || 0;
    return `<div class="frow"><span class="fname" style="border-left:3px solid ${D.SPECIES[i].color}">${f}</span><span class="fw">权重 ${w.toFixed(2)}</span></div>`;
  }).join('') + `<div class="frow"><span class="fname" style="border-left:3px solid #e6edf3">主场系数</span><span class="fw">${g.homeMult.toFixed(2)}</span></div><div class="frow"><span class="fname" style="border-left:3px solid #e6edf3">客场系数</span><span class="fw">${g.awayMult.toFixed(2)}</span></div><div class="frow"><span class="fname" style="border-left:3px solid #e6edf3">平局权重</span><span class="fw">${g.drawW.toFixed(2)}</span></div>`;
  renderPreds(evo.pop);
  renderFixtures(evo.pop);
}


function whyText(ex) {
  const top = ex.slice(0, 2).filter((x) => Math.abs(x.push) > 0.005);
  if (!top.length) return '各因子差不多';
  return '主因：' + top.map((x) => x.name + (x.push > 0 ? '→主' : '→客')).join('、');
}

function renderFixtures(pop) {
  const el = $('fixtureList');
  if (!el || !FIXTURES || !FIXTURES.fixtures) return;
  // 前 8 名加权一起算，给竞彩今天 + 明天的未开赛场次做预测（球队状态取最新）
  const g = avgGenome(pop, 8);
  const st = buildTeamState(matches);
  for (const m of matches) updateState(st, m);
  const rows = [];
  for (const f of FIXTURES.fixtures) {
    if (f.hi == null || f.ai == null) continue;
    const m = [f.date, 0, f.hi, f.ai, 0, 0, null, null];
    const p = predictEnsemble(pop, st, m, leagueAvg, 8);
    const pred = p.hw >= p.dr && p.hw >= p.aw ? '胜' : p.aw >= p.dr ? '负' : '平';
    rows.push({ f, p, pred, why: whyText(explain(g, st, m, leagueAvg)) });
  }
  el.innerHTML = rows.map((r) => {
    const home = r.f.home || DATA.teams[r.f.hi], away = r.f.away || DATA.teams[r.f.ai];
    const num = r.f.num ? r.f.num + ' · ' : '';
    const tm = r.f.time ? r.f.date.slice(5) + ' ' + r.f.time : r.f.date;
    const odds = r.f.odds ? ` · 竞彩 ${r.f.odds}` : '';
    return `<div class="prow"><span class="pteams">${home} vs ${away}<em>${num}${r.f.league} · ${tm} · 预测 ${r.pred} · 预期 ${r.p.xg}${odds}</em><em class="why">${r.why}</em></span><span class="pprob">胜 <b>${(r.p.hw * 100).toFixed(0)}%</b> · 平 <b>${(r.p.dr * 100).toFixed(0)}%</b> · 负 <b>${(r.p.aw * 100).toFixed(0)}%</b></span></div>`;
  }).join('') || '<div class="prow">暂无可预测的近期比赛</div>';
  $('fixtureCount').textContent = `竞彩今天 + 明天 ${rows.length} 场（${FIXTURES.updated} 更新）`;
}

function renderPreds(pop) {
  const g = avgGenome(pop, 8);
  const st = buildTeamState(matches);
  const rows = [];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    if (i >= matches.length - 20 && st.get(m[2]).n >= 5 && st.get(m[3]).n >= 5) {
      const p = predictEnsemble(pop, st, m, leagueAvg, 8);
      const pred = p.hw >= p.dr && p.hw >= p.aw ? 'H' : p.aw >= p.dr ? 'A' : 'D';
      const actual = m[4] > m[5] ? 'H' : m[4] < m[5] ? 'A' : 'D';
      const ex = explain(g, st, m, leagueAvg);
      const why = whyText(ex);
      // 猜错了：看是哪个因子往错的方向推得最狠
      let miss = '';
      if (pred !== actual) {
        // 猜错了：找往错方向推得最狠的因子；平局是没分出方向，各因子都没压住
        const bad = ex.filter((x) => (actual === 'H' && x.push < -0.005) || (actual === 'A' && x.push > 0.005) || (actual === 'D' && Math.abs(x.push) > 0.02)).sort((a, b) => Math.abs(b.push) - Math.abs(a.push))[0];
        miss = bad ? `错因：${bad.name}带偏了` : '错因：各因子都没看准';
      }
      rows.push({ m, p, pred, actual, ok: pred === actual, why, miss });
    }
    updateState(st, m);
  }
  $('predList').innerHTML = rows.slice().reverse().map((r) => {
    const home = DATA.teams[r.m[2]], away = DATA.teams[r.m[3]];
    const lg = DATA.leagues[r.m[1]];
    const score = r.m[4] + '-' + r.m[5];
    return `<div class="prow"><span class="pteams">${home} vs ${away}<em>${r.m[0]} · ${lg} · 实际 ${score} · 预期 ${r.p.xg}</em><em class="why">${r.ok ? r.why : r.miss}</em></span><span class="pprob">胜 <b>${(r.p.hw * 100).toFixed(0)}%</b> · 平 <b>${(r.p.dr * 100).toFixed(0)}%</b> · 负 <b>${(r.p.aw * 100).toFixed(0)}%</b></span><span class="pmark ${r.ok ? 'ok' : 'no'}">${r.ok ? '✓' : '✗'}</span></div>`;
  }).join('');
}

// 画气泡：一直动（碰撞感来自节点来回晃 + 连线）
function draw() {
  t += 0.016;
  D.drawMesh(cvMesh, { nodes, edges, lineage: [], ct: 0, t, leaderId: evo.leader ? evo.leader.id : null, inspectId: null, hoverId: null, births: [], deaths: [] });
  requestAnimationFrame(draw);
}

render();
draw();
// 跑一代歇 100 毫秒再跑下一代，一直跑给他看；每代存一次前 8 名
(function loop() {
  setTimeout(() => {
    try {
      const rep = evo.step();
      syncNodes(rep.newborn, rep.died);
      saveEvo();
      render();
    } catch (e) { console.error(e); }
    loop();
  }, 100);
})();
