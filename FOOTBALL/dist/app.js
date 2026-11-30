import { DATA } from './data/matches.js?v=202612010625';
import { FIXTURES } from './data/fixtures.js?v=202612010625';
import { canon } from './data/names.js?v=202612010625';
import { Evolution, FACTORS, predict, predictEnsemble, evaluateEnsemble, evaluateEnsembleTop2, avgGenome, explain, buildTeamState, updateState, dominantFactor, setEmpirical, buildEmpiricalTable } from './engine/football.js?v=202612010625';
import * as D from './ui/draw.js?v=202612010625';

// 终端自己拉数据的代理地址：FC football-fetch 函数的公开 URL，部署后填入。
// 没填之前不走代理拉赛程，沿用打包进来的 fixtures.js（虚拟机每 2 小时还在推，当备份）。
const PROXY_URL = '';

const $ = (id) => document.getElementById(id);
const pct = (v) => (v * 100).toFixed(1) + '%';
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const hash = (k) => { let x = Math.imul(k ^ 0x9e3779b9, 0x85ebca6b); x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); x ^= x >>> 16; return (x >>> 0) / 4294967296; };

// 数据本身就是滚动窗口：只含当前赛季 + 上个赛季（2026-27/2025-26，巴甲是 2026/2025），不拉全部
const matches = DATA.matches;
const split = Math.floor(matches.length * 0.7);
let leagueAvg = calcLeagueAvg();
function calcLeagueAvg() {
  let tot = 0;
  for (const m of matches) tot += m[4] + m[5];
  return matches.length ? (tot / matches.length) / 2 : 1.35;
}

const EVO_KEY = 'football:evo-v1';
const savedEvo = loadEvo();
const evo = new Evolution(matches, split, leagueAvg, { pop: 48, elite: 8, immigrants: 8, seedGenomes: savedEvo.genomes });
if (savedEvo.gen) { evo.gen = savedEvo.gen; evo.tested = savedEvo.tested; }

// 经验比分表：从历史比赛学每个 (lh,la) 桶里各比分实际出现过多少次，比分公式用它排比分。
// 领头基因组定桶；建好就交给引擎，没有表时比分公式退回 Poisson，不影响跑。
// 打开建一次，之后每 50 代和每 30 分钟各重建一次——表对领头敏感（随机领头建的表验证集
// 只覆盖 33.5%，训练好的领头建的表覆盖 93.6%），领头一训练好表就跟着好起来，不用等。
function rebuildEmpirical() {
  try {
    if (evo.leader) setEmpirical(buildEmpiricalTable(matches, evo.leader.genome, leagueAvg, 500, split));
  } catch (e) { /* 建表失败就继续用 Poisson */ }
}
rebuildEmpirical();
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

// 最高点：样本外双比分准度的历史最高，破了就记（值、训练准度、代数、时间、领头基因组），
// 存单独的 key，跟进化状态分开，关了页面再打开还在，一直累积
const PEAK_KEY = 'football:peak-v1';
function loadPeak() {
  try {
    const raw = localStorage.getItem(PEAK_KEY);
    if (!raw) return { acc: 0, train: 0, gen: 0, time: 0, genome: null };
    const s = JSON.parse(raw);
    if (!s || typeof s.acc !== 'number' || s.acc <= 0 || s.acc > 1) return { acc: 0, train: 0, gen: 0, time: 0, genome: null };
    return { acc: s.acc, train: s.train || 0, gen: s.gen || 0, time: s.time || 0, genome: s.genome && typeof s.genome === 'object' ? s.genome : null };
  } catch (e) { return { acc: 0, train: 0, gen: 0, time: 0, genome: null }; }
}
let peak = loadPeak();
function savePeak() {
  try { localStorage.setItem(PEAK_KEY, JSON.stringify(peak)); } catch (e) { /* 存不下也不影响跑 */ }
}
function fmtPeakTime(ts) {
  if (!ts) return '';
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(ts)).replace(/\//g, '-');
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
  // 准度是前 8 名结合算出来的，不是领头一个人的；按双比分算：两个比分里有一个结果对了就算对
  const ensTrain = evaluateEnsembleTop2(evo.pop, matches, leagueAvg, 500, split, 8);
  const ensVal = evaluateEnsembleTop2(evo.pop, matches, leagueAvg, split, matches.length, 8);
  $('sAcc').innerHTML = pct(ensTrain.acc) + ' <small>' + ensTrain.n + '场</small>';
  $('sVal').innerHTML = pct(ensVal.acc) + ' <small>' + ensVal.n + '场</small>';
  $('sTested').textContent = evo.tested;
  // 最高点：样本外双比分准度超过历史最高就记下来，破了才写 localStorage
  if (ensVal.acc > peak.acc && evo.leader) {
    peak = { acc: ensVal.acc, train: ensTrain.acc, gen: evo.gen, time: Date.now(), genome: { ...evo.leader.genome } };
    savePeak();
  }
  $('sPeak').textContent = peak.acc > 0 ? pct(peak.acc) : '—';
  $('sPeakMeta').textContent = peak.acc > 0 ? '训练 ' + pct(peak.train) + ' · 第 ' + peak.gen + ' 代 · ' + fmtPeakTime(peak.time) : '—';
  const g = avgGenome(evo.pop, 8);
  const counts = new Array(FACTORS.length).fill(0);
  for (const n of nodes.values()) counts[n.fam]++;
  $('legend').innerHTML = FACTORS.map((f, i) => `<div><i style="background:${D.SPECIES[i].color}"></i>${f} <em>${counts[i]}</em></div>`).join('');
  const wMax = Math.max(0.01, ...FACTORS.map((f, i) => g['w' + i] || 0), g.homeMult, g.awayMult, g.drawW);
  const frow = (name, color, w) => `<div class="frow"><span class="fname"><i style="background:${color}"></i>${name}</span><span class="fbar"><i style="width:${Math.round((w / wMax) * 100)}%"></i></span><span class="fw">${w.toFixed(2)}</span></div>`;
  $('factorList').innerHTML = FACTORS.map((f, i) => frow(f, D.SPECIES[i].color, g['w' + i] || 0)).join('')
    + frow('主场系数', '#e6edf3', g.homeMult) + frow('客场系数', '#e6edf3', g.awayMult) + frow('平局权重', '#e6edf3', g.drawW);
  $('foot').textContent = '数据：滚动窗口，只拉当前赛季加前一个赛季，' + matches.length + ' 场，' + DATA.leagues.length + ' 个联赛 · 训练 70%加样本外 30% · 每代 48 个基因组，8 个精英留种，8 个全新移民 · 准度按双比分算：两个比分里有一个结果对了就算对' + (liveStatus ? ' · ' + liveStatus : '');
  renderFixtures(evo.pop);
}


function whyText(ex) {
  const top = ex.slice(0, 2).filter((x) => Math.abs(x.push) > 0.005);
  if (!top.length) return '各因子差不多';
  return '主因：' + top.map((x) => x.name + (x.push > 0 ? '→主' : '→客')).join('、');
}

// 赛程用一份可替换的活数据：初始是打包进来的 fixtures.js，终端自己拉到新赛程就换掉它
let liveFixtures = (FIXTURES.fixtures || []).slice();
let liveFixturesUpdated = FIXTURES.updated || '';
let liveStatus = '';
let fixturesFirst = true;
function renderFixtures(pop) {
  const el = $('fixtureList');
  if (!el) return;
  // 前 8 名加权一起算，给竞彩今天 + 明天的未开赛场次做预测（球队状态取最新）
  const g = avgGenome(pop, 8);
  const st = buildTeamState(matches);
  for (const m of matches) updateState(st, m);
  const rows = [];
  for (const f of liveFixtures) {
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
    // 两个最可能的比分，给郝爷看概率：比分公式自己进化出来的（经验分布 + 跟胜平负对齐），
    // 比如 2-1 和 1-0 说明这场主胜面大、可能赢一到两球，不再是每场 1-1、1-0
    const oc = { H: 'w', D: 'd', A: 'l' }, on = { H: '主胜', D: '平局', A: '客胜' };
    const chips = r.p.scores.map((s) => `<span class="score ${oc[s.o]}"><b>${s.s}</b><span>${on[s.o]}</span></span>`).join('');
    return `<article class="mcard" style="--i:${i};${fixturesFirst ? '' : 'animation:none'}">
      <div class="mtop"><span class="num">${r.f.num || ''}</span><span class="lg">${r.f.league}</span><span class="tm">${tm}</span></div>
      <div class="teams"><span class="home">${home}</span><span class="vs">vs</span><span>${away}</span></div>
      <div class="pbar" aria-label="胜平负概率"><i class="w" style="width:${hw}%"></i><i class="d" style="width:${dr}%"></i><i class="l" style="width:${aw}%"></i></div>
      <div class="pnums">
        <span class="${r.pred === '胜' ? 'on' : ''}">主胜<b>${hw}%</b></span>
        <span class="${r.pred === '平' ? 'on' : ''}">平局<b>${dr}%</b></span>
        <span class="${r.pred === '负' ? 'on' : ''}">客胜<b>${aw}%</b></span>
      </div>
      <div class="scores" aria-label="最可能的两个比分">${chips}</div>
      <div class="meta">${odds}预期进球 ${r.p.xg} · <span class="why">${r.why}</span></div>
    </article>`;
  }).join('') || '<div class="empty">暂无可预测的近期比赛</div>';
  fixturesFirst = false;
  $('fixtureCount').textContent = `今天加明天 ${rows.length} 场 · ${liveFixturesUpdated} 更新`;
}

// 画气泡：一直动（碰撞感来自节点来回晃 + 连线）
function draw() {
  t += 0.016;
  D.drawMesh(cvMesh, { nodes, edges, lineage: [], ct: 0, t, leaderId: evo.leader ? evo.leader.id : null, inspectId: null, hoverId: null, births: [], deaths: [] });
  requestAnimationFrame(draw);
}

// ---------------- 终端自己拉数据：打开拉一次，之后每 30 分钟再拉一次 ----------------
// 拉三样：懂球帝今天加明天的竞彩赛程（走 FC 代理，浏览器直连会被拦）、
// ESPN 各联赛最近两天的完赛结果（浏览器直连，ESPN 发 Access-Control-Allow-Origin: *）、
// ESPN 14 个联赛积分榜（浏览器直连，面板不展示，只留数据）。
// 拉不到某一路时不报错、不白屏，旧数据继续显示；新完赛按比分签名去重后并进内存，球队状态跟着更新。
const SH_TZ = 'Asia/Shanghai';
const ESPN_SCOREBOARD = [
  ['eng.1', '英超', 'aug', 'Europe/London'], ['eng.2', '英冠', 'aug', 'Europe/London'],
  ['esp.1', '西甲', 'aug', 'Europe/Madrid'], ['ita.1', '意甲', 'aug', 'Europe/Rome'],
  ['ger.1', '德甲', 'aug', 'Europe/Berlin'], ['ger.2', '德乙', 'aug', 'Europe/Berlin'],
  ['fra.1', '法甲', 'aug', 'Europe/Paris'], ['ned.1', '荷甲', 'aug', 'Europe/Amsterdam'],
  ['por.1', '葡超', 'aug', 'Europe/Lisbon'], ['bra.1', '巴甲', 'cal', 'America/Sao_Paulo'],
  ['nor.1', '挪超', 'cal', 'Europe/Oslo'], ['afc.champions', '亚冠精英', 'aug', 'Asia/Shanghai'],
  ['ger.dfb_pokal', '德国杯', 'aug', 'Europe/Berlin'], ['ned.cup', '荷兰杯', 'aug', 'Europe/Amsterdam'],
  ['ita.coppa_italia', '意大利杯', 'aug', 'Europe/Rome'], ['chn.1', '中超', 'cal', 'Asia/Shanghai'],
  ['jpn.1', '日职联', 'cal', 'Asia/Tokyo'], ['tha.1', '泰超', 'cal', 'Asia/Bangkok'],
  ['mys.1', '马超', 'cal', 'Asia/Kuala_Lumpur'], ['aus.1', '澳超', 'cal', 'Australia/Sydney'],
];
const ESPN_STANDINGS = {
  '英超': ['eng.1', 'aug'], '西甲': ['esp.1', 'aug'], '意甲': ['ita.1', 'aug'],
  '德甲': ['ger.1', 'aug'], '法甲': ['fra.1', 'aug'], '荷甲': ['ned.1', 'aug'],
  '葡超': ['por.1', 'aug'], '巴甲': ['bra.1', 'cal'], '英冠': ['eng.2', 'aug'],
  '德乙': ['ger.2', 'aug'], '挪超': ['nor.1', 'cal'], '中超': ['chn.1', 'cal'],
  '日职联': ['jpn.1', 'cal'], '泰超': ['tha.1', 'cal'], '马超': ['mys.1', 'cal'],
  '澳超': ['aus.1', 'cal'],
};
let liveStandings = null;

function shanghaiParts(d) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: SH_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
  const o = {};
  for (const x of p) o[x.type] = x.value;
  return { y: +o.year, m: +o.month, d: +o.day };
}
function isoDate(y, m, d) {
  return y + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
}
function recentDays(n) {
  const out = [];
  const now = new Date();
  for (let i = 0; i < n; i++) {
    const t = new Date(now.getTime() - i * 86400000);
    const p = shanghaiParts(t);
    out.push(isoDate(p.y, p.m, p.d));
  }
  return out;
}
function espnSeason(typ, dt) {
  if (typ === 'cal') return String(dt.getFullYear());
  const y = dt.getFullYear(), m = dt.getMonth() + 1;
  return m >= 8 ? y + '-' + String(y + 1).slice(2) : (y - 1) + '-' + String(y).slice(2);
}
function localDateTime(iso, tz) {
  const d = new Date(iso);
  const dp = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const tp = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  return { date: dp, time: tp };
}
async function fetchJson(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms || 15000);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
async function fetchText(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms || 15000);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) return null;
    return await r.text();
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
// 并发上限 6，分批跑，免得一次 40 个请求把 ESPN 堵住
async function pool(tasks, limit) {
  const out = [];
  for (let i = 0; i < tasks.length; i += limit) {
    const chunk = tasks.slice(i, i + limit).map((fn) => fn().catch(() => null));
    out.push(...(await Promise.all(chunk)));
  }
  return out;
}
function teamIndex(name) {
  const c = canon(name);
  let i = DATA.teams.indexOf(c);
  if (i < 0) {
    // 赛程/新结果里出现的新队：照样加进 teams 表，没历史就是中性状态，照样能预测
    DATA.teams.push(c);
    i = DATA.teams.length - 1;
  }
  return i;
}
function leagueIndex(cnName) {
  return DATA.leagues.indexOf(cnName);
}
// 已有比赛的去重键：队名键 + 比分签名（跟虚拟机 merge_pkl 同一套规则）
const seenKey = new Set();
const seenSig = new Set();
function buildSeen() {
  seenKey.clear();
  seenSig.clear();
  for (const m of matches) {
    seenKey.add(m[0] + '|' + m[1] + '|' + m[2] + '|' + m[3]);
    seenSig.add(m[0] + '|' + m[1] + '|' + m[4] + '|' + m[5] + '|' + (m[6] == null ? '' : m[6]) + '|' + (m[7] == null ? '' : m[7]));
  }
}
function mergeResults(rows) {
  if (!rows.length) return 0;
  if (!seenKey.size) buildSeen();
  let added = 0;
  for (const r of rows) {
    const li = leagueIndex(r.league);
    if (li < 0) continue;
    const hi = teamIndex(r.home), ai = teamIndex(r.away);
    const key = r.date + '|' + li + '|' + hi + '|' + ai;
    const sig = r.date + '|' + li + '|' + r.hg + '|' + r.ag + '|' + (r.hst == null ? '' : r.hst) + '|' + (r.ast == null ? '' : r.ast);
    if (seenKey.has(key) || seenSig.has(sig)) continue;
    seenKey.add(key);
    seenSig.add(sig);
    matches.push([r.date, li, hi, ai, r.hg, r.ag, r.hst == null ? null : r.hst, r.ast == null ? null : r.ast]);
    added++;
  }
  if (added) {
    matches.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1] || a[2] - b[2]));
    leagueAvg = calcLeagueAvg();
    try { evo.leagueAvg = leagueAvg; } catch (e) { /* ignore */ }
  }
  return added;
}
function espnSog(comp) {
  for (const s of comp.statistics || []) {
    if (s.name === 'shotsOnTarget') {
      const v = parseFloat(s.displayValue);
      return isNaN(v) ? null : v;
    }
  }
  return null;
}
function parseEspnEvent(ev, leagueCn, typ, tz) {
  const comp = (ev.competitions || [{}])[0];
  if ((comp.status || {}).type == null || comp.status.type.name !== 'STATUS_FULL_TIME') return null;
  let home = null, away = null, hg = null, ag = null, hst = null, ast = null;
  for (const c of comp.competitors || []) {
    const sc = parseInt(c.score, 10);
    if (isNaN(sc)) return null;
    const nm = (c.team || {}).displayName || '';
    if (c.homeAway === 'home') { home = nm; hg = sc; hst = espnSog(c); }
    else if (c.homeAway === 'away') { away = nm; ag = sc; ast = espnSog(c); }
  }
  if (!home || !away) return null;
  const lt = localDateTime(ev.date, tz);
  return { season: espnSeason(typ, new Date(ev.date)), league: leagueCn, date: lt.date, time: lt.time, home, away, hg, ag, hst, ast };
}
async function fetchEspnResults() {
  const days = recentDays(2);
  const tasks = [];
  for (const [code, leagueCn, typ, tz] of ESPN_SCOREBOARD) {
    for (const d of days) {
      const yyyymmdd = d.replace(/-/g, '');
      tasks.push(async () => {
        const data = await fetchJson('https://site.api.espn.com/apis/site/v2/sports/soccer/' + code + '/scoreboard?dates=' + yyyymmdd);
        if (!data || !Array.isArray(data.events)) return [];
        const rows = [];
        for (const ev of data.events) {
          const r = parseEspnEvent(ev, leagueCn, typ, tz);
          if (r) rows.push(r);
        }
        return rows;
      });
    }
  }
  const chunks = await pool(tasks, 6);
  const all = [];
  for (const c of chunks) if (c) all.push(...c);
  return mergeResults(all);
}
async function fetchStandings() {
  const now = new Date();
  const p = shanghaiParts(now);
  const tables = {};
  const tasks = Object.entries(ESPN_STANDINGS).map(([leagueCn, [code, typ]]) => async () => {
    const year = typ === 'cal' ? p.y : (p.m >= 8 ? p.y : p.y - 1);
    const d = await fetchJson('https://site.api.espn.com/apis/v2/sports/soccer/' + code + '/standings?season=' + year);
    if (!d) return null;
    const rows = [];
    for (const ch of d.children || []) {
      const st = ch.standings || {};
      for (const e of st.entries || []) {
        const stats = {};
        for (const s of e.stats || []) stats[s.name] = s.displayValue;
        rows.push({
          team: canon((e.team || {}).displayName || ''), rank: stats.rank, points: stats.points,
          played: stats.gamesPlayed, wins: stats.wins, draws: stats.ties, losses: stats.losses,
          gf: stats.pointsFor, ga: stats.pointsAgainst, group: ch.name,
        });
      }
    }
    return rows.length ? [leagueCn, rows] : null;
  });
  const res = await pool(tasks, 6);
  for (const r of res) if (r) tables[r[0]] = r[1];
  if (Object.keys(tables).length) {
    liveStandings = { updated: isoDate(p.y, p.m, p.d), tables };
  }
  return Object.keys(tables).length;
}
const DQ_RE = /<span class="tag"[^>]*>([^<]+)<\/span><span class="vs"[^>]*><i[^>]*>([^<]+)<\/i>([^<]+)<b[^>]*>vs<\/b>([^<]+)<\/span>(?:<span class="od"[^>]*>([^<]*)<\/span>|<!---->)/g;
async function fetchLiveFixtures() {
  if (!PROXY_URL) return 0;
  const p = shanghaiParts(new Date());
  const today = new Date(p.y, p.m - 1, p.d);
  const rows = [];
  const nowMs = Date.now();
  for (let off = 0; off <= 1; off++) {
    const d = new Date(today.getTime() + off * 86400000);
    const ds = isoDate(d.getFullYear(), d.getMonth() + 1, d.getDate());
    const html = await fetchText(PROXY_URL + '/?url=' + encodeURIComponent('https://m.dongqiudi.com/jingcai/riqi/' + ds));
    if (!html) continue;
    DQ_RE.lastIndex = 0;
    let m;
    while ((m = DQ_RE.exec(html)) !== null) {
      const num = (m[1] || '').trim();
      const mm = /^周[一二三四五六日](\d+)$/.exec(num);
      if (!mm || +mm[1] >= 100) continue;
      const parts = (m[2] || '').trim().split(/\s+/);
      if (parts.length < 3) continue;
      const league = parts[0], md = parts[1], hm = parts[2];
      const mdp = md.split('-'), hmp = hm.split(':');
      if (mdp.length !== 2 || hmp.length !== 2) continue;
      let year = d.getFullYear();
      if (+mdp[0] === 1 && d.getMonth() === 11) year += 1;
      const ko = new Date(year + '-' + mdp[0].padStart(2, '0') + '-' + mdp[1].padStart(2, '0') + 'T' + hmp[0].padStart(2, '0') + ':' + hmp[1].padStart(2, '0') + ':00+08:00').getTime();
      if (isNaN(ko) || ko <= nowMs) continue;
      const home = (m[3] || '').trim(), away = (m[4] || '').trim();
      if (!home || !away) continue;
      rows.push({
        date: isoDate(year, +mdp[0], +mdp[1]), time: hmp[0].padStart(2, '0') + ':' + hmp[1].padStart(2, '0'),
        num, league, home, away, odds: (m[5] || '').trim() || null,
        hi: teamIndex(home), ai: teamIndex(away),
      });
    }
  }
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.time < b.time ? -1 : a.time > b.time ? 1 : (a.num < b.num ? -1 : 1)));
  if (!rows.length) return 0;
  liveFixtures = rows;
  liveFixturesUpdated = isoDate(p.y, p.m, p.d);
  return rows.length;
}
async function runLiveFetch() {
  try {
    const [added, nFix, nTable] = await Promise.all([
      fetchEspnResults().catch(() => 0),
      fetchLiveFixtures().catch(() => 0),
      fetchStandings().catch(() => 0),
    ]);
    const p = shanghaiParts(new Date());
    const tm = isoDate(p.y, p.m, p.d);
    liveStatus = '终端自拉 ' + tm + '：新完赛 ' + added + ' 场' + (nFix ? '、赛程 ' + nFix + ' 场' : '') + (nTable ? '、积分榜 ' + nTable + ' 个联赛' : '');
    rebuildEmpirical();
    if (window.console) console.log('[live-fetch]', liveStatus);
  } catch (e) {
    if (window.console) console.log('[live-fetch] failed, keep old data', e);
  }
}
setTimeout(runLiveFetch, 800);
setInterval(runLiveFetch, 30 * 60 * 1000);

render();
draw();
// 跑一代歇 100 毫秒再跑下一代，一直跑给他看；每代存一次前 8 名
(function loop() {
  setTimeout(() => {
    try {
      const rep = evo.step();
      syncNodes(rep.newborn, rep.died);
      saveEvo();
      if (evo.gen % 50 === 0) rebuildEmpirical();
      render();
    } catch (e) { console.error(e); }
    loop();
  }, 100);
})();
