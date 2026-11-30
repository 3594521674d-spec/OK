import { DATA } from './data/matches.js?v=20261130fb1';
import { Evolution, FACTORS, GENES, predict, buildTeamState, updateState } from './engine/football.js?v=20261130fb1';

const $ = (id) => document.getElementById(id);
const pct = (v) => (v * 100).toFixed(1) + '%';

// 最近 6000 场做进化（训练 70% / 样本外 30%，按日期切）
const matches = DATA.matches.slice(-6000);
const split = Math.floor(matches.length * 0.7);
// 联赛平均进球：一场平均进几个球的一半
let tot = 0;
for (const m of matches) tot += m[4] + m[5];
const leagueAvg = (tot / matches.length) / 2;

const evo = new Evolution(matches, split, leagueAvg, { pop: 48, elite: 8, immigrants: 8 });

function render() {
  const L = evo.leader;
  if (!L) return;
  $('sGen').textContent = '#' + evo.gen;
  $('sAcc').textContent = pct(L.train.acc) + ' (' + L.train.n + '场)';
  $('sVal').textContent = pct(L.val.acc) + ' (' + L.val.n + '场)';
  $('sTested').textContent = evo.tested;
  const g = L.genome;
  $('factorList').innerHTML = FACTORS.map((f, i) => {
    const w = g['w' + i] || 0;
    return `<div class="frow"><span class="fname" style="border-left:3px solid ${['#e5484d', '#f76b15', '#ffd60a', '#30a46c', '#0090ff', '#8e4ec6', '#12a594', '#d6409f'][i]}">${f}</span><span class="fw">权重 ${w.toFixed(2)}</span></div>`;
  }).join('') + `<div class="frow"><span class="fname" style="border-left:3px solid #e6edf3">主场系数</span><span class="fw">${g.homeMult.toFixed(2)}</span></div><div class="frow"><span class="fname" style="border-left:3px solid #e6edf3">客场系数</span><span class="fw">${g.awayMult.toFixed(2)}</span></div><div class="frow"><span class="fname" style="border-left:3px solid #e6edf3">平局权重</span><span class="fw">${g.drawW.toFixed(2)}</span></div>`;
  renderPreds(L.genome);
}

function renderPreds(g) {
  // 最近 20 场比赛：用领头预测，对照实际结果
  const st = buildTeamState(matches);
  const rows = [];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    // 更新状态前先预测（只预测最后 20 场）
    if (i >= matches.length - 20 && st.get(m[2]).n >= 5 && st.get(m[3]).n >= 5) {
      const p = predict(g, st, m, leagueAvg);
      const pred = p.hw >= p.dr && p.hw >= p.aw ? 'H' : p.aw >= p.dr ? 'A' : 'D';
      const actual = m[4] > m[5] ? 'H' : m[4] < m[5] ? 'A' : 'D';
      rows.push({ m, p, pred, actual, ok: pred === actual });
    }
    updateState(st, m);
  }
  $('predList').innerHTML = rows.slice().reverse().map((r) => {
    const home = DATA.teams[r.m[2]], away = DATA.teams[r.m[3]];
    const lg = DATA.leagues[r.m[1]];
    const score = r.m[4] + '-' + r.m[5];
    return `<div class="prow"><span class="pteams">${home} vs ${away}<em>${r.m[0]} · ${lg} · 实际 ${score} · 预测比分 ${r.p.bs}</em></span><span class="pprob">胜 <b>${(r.p.hw * 100).toFixed(0)}%</b> · 平 <b>${(r.p.dr * 100).toFixed(0)}%</b> · 负 <b>${(r.p.aw * 100).toFixed(0)}%</b></span><span class="pmark ${r.ok ? 'ok' : 'no'}">${r.ok ? '✓' : '✗'}</span></div>`;
  }).join('');
}

render();
// 跑一代歇 100 毫秒再跑下一代，一直跑给他看
(function loop() {
  setTimeout(() => { try { evo.step(); render(); } catch (e) { console.error(e); } loop(); }, 100);
})();
