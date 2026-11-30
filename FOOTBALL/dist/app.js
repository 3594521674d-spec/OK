import { DATA } from './data/matches.js?v=202611300748';
import { FIXTURES } from './data/fixtures.js?v=202611300748';
import { Evolution, FACTORS, predict, predictEnsemble, evaluateEnsemble, avgGenome, explain, buildTeamState, updateState, dominantFactor } from './engine/football.js?v=202611300748';
import * as D from './ui/draw.js?v=202611300748';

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
  $('sAcc').innerHTML = pct(ensTrain.acc) + ' <small>' + ensTrain.n + '场</small>';
  $('sVal').innerHTML = pct(ensVal.acc) + ' <small>' + ensVal.n + '场</small>';
  $('sTested').textContent = evo.tested;
  const g = avgGenome(evo.pop, 8);
  const counts = new Array(FACTORS.length).fill(0);
  for (const n of nodes.values()) counts[n.fam]++;
  $('legend').innerHTML = FACTORS.map((f, i) => `<div><i style="background:${D.SPECIES[i].color}"></i>${f} <em>${counts[i]}</em></div>`).join('');
  const wMax = Math.max(0.01, ...FACTORS.map((f, i) => g['w' + i] || 0), g.homeMult, g.awayMult, g.drawW);
  const frow = (name, color, w) => `<div class="frow"><span class="fname"><i style="background:${color}"></i>${name}</span><span class="fbar"><i style="width:${Math.round((w / wMax) * 100)}%"></i></span><span class="fw">${w.toFixed(2)}</span></div>`;
  $('factorList').innerHTML = FACTORS.map((f, i) => frow(f, D.SPECIES[i].color, g['w' + i] || 0)).join('')
    + frow('主场系数', '#e6edf3', g.homeMult) + frow('客场系数', '#e6edf3', g.awayMult) + frow('平局权重', '#e6edf3', g.drawW);
  $('foot').textContent = '数据：滚动窗口，只拉当前赛季加前一个赛季，' + matches.length + ' 场，' + DATA.leagues.length + ' 个联赛 · 训练 70%加样本外 30% · 每代 48 个基因组，8 个精英留种，8 个全新移民';
  renderFixtures(evo.pop);
}


function whyText(ex) {
  const top = ex.slice(0, 2).filter((x) => Math.abs(x.push) > 0.005);
  if (!top.length) return '各因子差不多';
  return '主因：' + top.map((x) => x.name + (x.push > 0 ? '→主' : '→客')).join('、');
}

let fixturesFirst = true;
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
  el.innerHTML = rows.map((r, i) => {
    const home = r.f.home || DATA.teams[r.f.hi], away = r.f.away || DATA.teams[r.f.ai];
    const tm = r.f.time ? r.f.date.slice(5) + ' ' + r.f.time : r.f.date;
    const hw = Math.round(r.p.hw * 100), dr = Math.round(r.p.dr * 100), aw = Math.round(r.p.aw * 100);
    const odds = r.f.odds ? `<span class="odds">竞彩 ${r.f.odds}</span> · ` : '';
    return `<article class="mcard" style="--i:${i};${fixturesFirst ? '' : 'animation:none'}">
      <div class="mtop"><span class="num">${r.f.num || ''}</span><span class="lg">${r.f.league}</span><span class="tm">${tm}</span></div>
      <div class="teams"><span class="home">${home}</span><span class="vs">vs</span><span>${away}</span></div>
      <div class="pbar" aria-label="胜平负概率"><i class="w" style="width:${hw}%"></i><i class="d" style="width:${dr}%"></i><i class="l" style="width:${aw}%"></i></div>
      <div class="pnums">
        <span class="${r.pred === '胜' ? 'on' : ''}">主胜<b>${hw}%</b></span>
        <span class="${r.pred === '平' ? 'on' : ''}">平局<b>${dr}%</b></span>
        <span class="${r.pred === '负' ? 'on' : ''}">客胜<b>${aw}%</b></span>
      </div>
      <div class="meta">${odds}预期进球 ${r.p.xg} · <span class="why">${r.why}</span></div>
    </article>`;
  }).join('') || '<div class="empty">暂无可预测的近期比赛</div>';
  fixturesFirst = false;
  $('fixtureCount').textContent = `今天加明天 ${rows.length} 场 · ${FIXTURES.updated} 更新`;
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
