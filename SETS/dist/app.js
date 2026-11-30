// SETS MACHINE controller: runs the evolution, animates each generation stage by stage,
// and paper-trades the current leader on the out-of-sample part of the tape.

import { CANDLES, META } from './data/candles.js?v=20261130y';
import { fetchHistory, connectLive, fetchTicker, fetchLatestCandles, loadOkxKey, saveOkxKey, clearOkxKey, lastSignedAt } from './data/live.js?v=20261130y';
import { makeSeries, volatility } from './engine/series.js?v=20261130y';
import { GridBot, signal, FAMILIES, DIR_LABEL, LEV, BAR_SEC, ORDER_USD, dominantFamily } from './engine/bot.js?v=20261130y';
import { Evolution, GENES } from './engine/evolution.js?v=20261130y';
import * as D from './ui/draw.js?v=20261130y';

const { clamp, ease, fmt, money, hash } = D;
const $ = (id) => document.getElementById(id);
const setText = (el, s) => { if (el.textContent !== s) el.textContent = s; };
const setHTML = (el, s) => { if (el.__h !== s) { el.innerHTML = s; el.__h = s; } };
// 数值变了就闪一下（次层动效）
function setStat(id, s) {
  const el = $(id);
  if (el.textContent !== s) { el.textContent = s; const p = el.closest('.stat'); if (p) { p.classList.remove('tick'); void p.offsetWidth; p.classList.add('tick'); } }
}
const pct = (x, d = 1) => (x >= 0 ? '+' : '−') + Math.abs(x * 100).toFixed(d) + '%';
const tapeTime = (sec) => { const d = new Date(sec * 1000); return `${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`; };
const BAR_LABEL = '1 小时'; // 一根 K 线 1 小时

const STAGE = 0.8, CYCLE = STAGE * 6, START_CASH = 10000;
const WINDOW = 168; // 实时窗口：最近 168 根 1 小时 K 线（7 天），新 K 线来了就丢最老的那根；7 天前的数据对 1 小时仓没用，市场变了
const PAPER_STORE = 'sets:paper-live-v4'; // 模拟盘状态（按币种存本机）；v4：1 小时一轮，旧的 10 分钟状态作废，从 $10,000 重开
const EVO_STORE = 'sets:evo'; // 进化状态（按币种+种子存本机），切后台/重载后接着跑，不从头来
const GI = Object.fromEntries(GENES.map((G) => [G.key, G]));
const norm = (key, v) => (v - GI[key].min) / (GI[key].max - GI[key].min);

// 实时数据：窗口是活的，S 跟着重建；Evolution 只换 series，不动种群
function rebuildSeries() {
  S = makeSeries(candles);
  if (st) st.evo.setSeries(S);
  seriesDirty = false;
}
const hhmm = (ts) => { const d = new Date(ts); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
function updateMeta() {
  const end = tapeTime(candles[candles.length - 1][0]);
  const start = tapeTime(candles[0][0]);
  const state = liveState === 'live' ? '● 实时' : historyLive ? '● 实时（轮询）' : liveState === 'failed' ? '○ 实时失败 · 历史数据' : '○ 历史数据';
  const price = livePrice ? ` · 实时价 ${money(livePrice)}` : '';
  const k = loadOkxKey();
  const keyBit = k ? (lastSignedAt() ? ` · Key 已接 ${hhmm(lastSignedAt())}` : ' · Key 已填') : '';
  const paperBit = lastTickTs ? ` · 实时模拟盘 ${hhmm(lastTickTs)}` : ' · 实时模拟盘';
  setText($('meta'), `${state} · ${instId} ${BAR_LABEL} · ${fmt(candles.length)} 根 K 线 · ${start} → ${end} UTC${price}${paperBit}${keyBit} · 训练 70% / 样本外 30%`);
}
let candles = CANDLES.slice(-WINDOW); // 活窗口：最旧在前，只留最近 1 440 根；实时到了就往后长、最老的丢掉
let S = makeSeries(candles);
let seriesDirty = false;
let liveState = 'history'; // history | connecting | live | reconnecting | failed（WS 的状态）
let historyLive = false; // 历史是不是刚从 OKX 拉的
let livePrice = null;
let lastTickTs = 0; // 最近一次实时价的时间（毫秒），面板上显示“实时模拟盘 几点”
const COINS = ['BTC-USDT-SWAP', 'SOXL-USDT-SWAP', 'PIEVERSE-USDT-SWAP'];
let instId = localStorage.getItem('sets:instId') || 'BTC-USDT-SWAP';
let liveConn = null;
const q = new URLSearchParams(location.search);

// 拉当前币种的历史，再开 WS；拉不到就抛，由调用方兜底
function bootLive() {
  const bootInst = instId;
  livePrice = null;
  liveState = 'connecting';
  updateMeta();
  return fetchHistory(instId, WINDOW).then((rows) => {
    if (bootInst !== instId) return; // 切币种了，这次结果作废
    if (!rows || rows.length < 100) throw new Error('history too short');
    candles = rows.slice(-WINDOW);
    historyLive = true;
    seriesDirty = true;
    liveState = 'connecting';
    updateMeta();
    if (liveConn) liveConn.close();
    liveConn = connectLive({
      instId,
      onCandle: (c) => { if (bootInst !== instId) return; ingestCandle(c); },
      onTicker: (px) => { if (bootInst !== instId) return; livePrice = px; lastTickTs = Date.now(); onTick(px); updateMeta(); },
      onState: (s) => { if (bootInst !== instId) return; liveState = s === 'connected' ? 'live' : s; updateMeta(); },
    });
  });
}

// ---------------- 实时模拟盘 ----------------
// K 线窗口滑动：新 K 线来了就加进来，最老的丢掉，一直留最近 1 440 根。
function trimWindow() { if (candles.length > WINDOW) candles = candles.slice(-WINDOW); }

// 新 K 线到了（WS 或 REST 轮询）：同一根就更新；新一根开了 = 上一根收完了，先收线再进窗口。
function ingestCandle(c) {
  const last = candles[candles.length - 1];
  if (last && last[0] === c[0]) { candles[candles.length - 1] = c; seriesDirty = true; return; }
  if (last && c[0] < last[0]) return; // 旧数据，忽略
  candles.push(c);
  trimWindow();
  rebuildSeries(); // 立刻重建，收线信号要看刚收完那根
  onBarClose();
}

// 上一根 K 线刚收完：先把上一根开的仓按新 K 线开盘价平掉（持仓满 1 小时），再按领头方向开新仓。
// 每根必开一单（没有“不开单”），方向看刚收完那根的信号，执行价是新 K 线的开盘价（和回测同一条因果规则）。
function onBarClose() {
  const p = st.paper, bot = p.bot;
  if (!bot) return;
  const ni = S.n - 1; // 新 K 线（正在走）
  const j = S.n - 2;  // 刚收完那根
  if (j < 1) return;
  if (bot.inPos && bot.openedAt < ni) {
    const ev = bot.closeLive(S.open[ni], ni, []);
    logCloseEvents(p, ev, ni);
    if (p.queued) { p.bot = swapBot(p.queued); p.queued = null; pushLog('换帅', 'ev', '排队的领头接手', ni); }
  }
  const b2 = st.paper.bot;
  if (!b2 || b2.inPos) { savePaper(); return; }
  const sig = signal(b2.g, S, j);
  if (sig.dir === 0) { savePaper(); return; }
  // 一小时预测：只挂单，不立即成交；价格到了入场价才进场（限价单逻辑），进场只是信号触发，不是真实成交
  const entryPx = S.open[ni];
  const g = b2.g;
  const tpPx = sig.dir === 1 ? entryPx * (1 + g.tp) : entryPx * (1 - g.tp);
  const slPx = sig.dir === 1 ? entryPx * (1 - g.stop) : entryPx * (1 + g.stop);
  p.pending = { dir: sig.dir, entryPx, tpPx, slPx, barIdx: ni, createdTs: S.time[ni] };
  pushLog('预测', '', `${DIR_LABEL[sig.dir]} 挂单 @ ${money(entryPx)} · 止盈 ${money(tpPx)} · 止损 ${money(slPx)} · ${g.lev || LEV} 倍 · 每档 ${ORDER_USD}u`, ni);
  savePaper();
}

// 平仓事件记日志 + 累计已实现盈亏（到时 / 止盈 / 止损 / 强平都走这里）
function logCloseEvents(p, ev, i) {
  for (const e of ev) {
    if (e.type === 'BUY') continue;
    e.t = S.time[Math.min(i, S.n - 1)];
    st.marks.push(e);
    p.realized += e.pnl;
    const label = { TP: '止盈', STOP: '止损', TIME: '到时', LIQ: '强平', EOD: '收盘' }[e.type] || e.type;
    pushLog(label, e.type === 'TP' || e.type === 'TIME' ? '' : 'bad', `${DIR_LABEL[e.side] || ''}平仓 @ ${money(e.price)} · ${e.pnl >= 0 ? '+' : '−'}$${Math.abs(e.pnl).toFixed(2)}`, i);
  }
  if (st.marks.length > 60) st.marks = st.marks.slice(-60);
}

// 实时价跳动：挂单先触发（价格到了入场价才进场），持仓才处理，网格档位碰到就成交，强平/止盈/止损碰到就实时平仓（不等 K 线收完），满 1 小时也按市价平。
function onTick(px) {
  const p = st.paper, bot = p.bot;
  // 挂单触发：价格到了入场价才进场（限价单：做多价 <= 入场价，做空价 >= 入场价，带 0.05% 容差）
  if (bot && !bot.inPos && p.pending) {
    const pd = p.pending;
    const hit = (pd.dir === 1 && px <= pd.entryPx * 1.0005) || (pd.dir === -1 && px >= pd.entryPx * 0.9995);
    if (hit) {
      const i = S.n - 1, ts = candles[candles.length - 1][0];
      const ev = bot.openLive(pd.entryPx, Math.floor(Date.now() / 1000), i, [], pd.dir);
      p.pending = null;
      for (const e of ev) {
        e.t = ts;
        st.marks.push(e);
        if (e.type === 'BUY') pushLog('入场', '', `${DIR_LABEL[e.side]} ${e.level} 入场 @ ${money(e.price)} · 名义 $${fmt(e.usd)} · ${bot.g.lev || LEV} 倍`, i);
      }
      if (st.marks.length > 60) st.marks = st.marks.slice(-60);
      savePaper();
    }
  }
  if (!bot || !bot.inPos) return;
  const i = S.n - 1, ts = candles[candles.length - 1][0];
  const ev = bot.tickLive(px, ts, i, []);
  if (!ev.length) return;
  for (const e of ev) {
    e.t = ts;
    st.marks.push(e);
    if (e.type === 'BUY') {
      p.lastFillAt = Date.now(); p.lastFillLevel = e.level;
      pushLog('买入', '', `${DIR_LABEL[e.side]} ${e.level} 成交 @ ${money(e.price)} · 名义 $${fmt(e.usd)}`, i);
    }
  }
  logCloseEvents(p, ev.filter((e) => e.type !== 'BUY'), i);
  if (st.marks.length > 60) st.marks = st.marks.slice(-60);
  if (!bot.inPos && p.queued) { p.bot = swapBot(p.queued); p.queued = null; pushLog('换帅', 'ev', '排队的领头接手', i); }
  // 挂单和开仓分开：止盈/止损/到时平仓后，马上挂一个新预测，不等下一根收线，挂单一直是活的
  const b2 = st.paper.bot;
  if (b2 && !b2.inPos && !p.pending) {
    const sig = signal(b2.g, S, Math.max(1, S.n - 2));
    if (sig.dir !== 0) {
      const g2 = b2.g;
      const tpPx2 = sig.dir === 1 ? px * (1 + g2.tp) : px * (1 - g2.tp);
      const slPx2 = sig.dir === 1 ? px * (1 - g2.stop) : px * (1 + g2.stop);
      p.pending = { dir: sig.dir, entryPx: px, tpPx: tpPx2, slPx: slPx2, barIdx: i, createdTs: Math.floor(Date.now() / 1000) };
      pushLog('预测', '', `${DIR_LABEL[sig.dir]} 挂单 @ ${money(px)} · 止盈 ${money(tpPx2)} · 止损 ${money(slPx2)} · ${g2.lev || LEV} 倍 · 每档 ${ORDER_USD}u`, i);
    }
  }
  savePaper();
}

// 模拟盘状态按币种存本机，关了页面再打开接着跑。
function loadPaperMap() {
  try { return JSON.parse(localStorage.getItem(PAPER_STORE) || '{}') || {}; } catch (e) { return {}; }
}
const sameGenome = (a, b) => a && b && GENES.every((G) => a[G.key] === b[G.key]);
function savePaper() {
  const p = st && st.paper, bot = p && p.bot;
  if (!bot) return;
  const m = loadPaperMap();
  m[instId] = {
    genome: bot.g, leaderId: st.shown ? st.shown.id : null,
    cash: bot.cash, qty: bot.qty, side: bot.side, cost: bot.cost,
    levels: bot.levels.map((L) => ({ name: L.name, price: L.price, usd: L.usd, filled: L.filled, t: L.t, fillPrice: L.fillPrice || 0 })),
    tp: bot.tp, stop: bot.stop, openedAt: bot.openedAt, openedTs: bot.openedTs || 0,
    realized: p.realized || 0, trades: (bot.trades || []).slice(-50),
    updatedAt: Date.now(),
  };
  try { localStorage.setItem(PAPER_STORE, JSON.stringify(m)); } catch (e) {}
}
function readEvoSnap(seed) {
  try {
    const all = JSON.parse(localStorage.getItem(EVO_STORE) || '{}') || {};
    const e = all[instId + ':' + seed];
    return e && e.instId === instId && e.seed === seed ? e.snap : null;
  } catch (err) { return null; }
}
function saveEvo() {
  if (!st || !st.evo) return;
  try {
    const all = JSON.parse(localStorage.getItem(EVO_STORE) || '{}') || {};
    all[instId + ':' + st.seed] = { instId, seed: st.seed, snap: st.evo.snapshot() };
    localStorage.setItem(EVO_STORE, JSON.stringify(all));
  } catch (err) {}
}
function restorePaper() {
  const m = loadPaperMap(), s = m[instId];
  if (!s || !s.genome) return false;
  const bot = new GridBot(s.genome, s.cash);
  bot.start = START_CASH;
  bot.cash = s.cash; bot.qty = s.qty; bot.side = s.side || 0; bot.cost = s.cost;
  bot.openNotional = bot.cost; // 恢复后手续费按名义本金估（已成交的档位）
  bot.levels = (s.levels || []).map((L) => ({ ...L }));
  bot.tp = s.tp || 0; bot.stop = s.stop || 0; bot.openedAt = s.openedAt; bot.openedTs = s.openedTs || 0;
  bot.trades = (s.trades || []).slice(-50);
  const ref = livePrice || (candles.length ? candles[candles.length - 1][4] : 0);
  bot.peak = Math.max(bot.cash + bot.qty * ref, s.cash);
  st.paper.bot = bot;
  st.paper.realized = s.realized || 0;
  return true;
}

// 切币种：拉新币种历史 → Evolution 同 seed 重开 → 模拟盘重置 → WS 重订阅；拉不到就回退旧币种
function switchCoin(next) {
  next = (next || '').trim().toUpperCase();
  if (!next || next === instId) return;
  savePaper(); // 先把当前币种的模拟盘存好，再切
  const prev = instId, prevCandles = candles;
  instId = next;
  localStorage.setItem('sets:instId', instId);
  syncCoinButtons();
  $('sym').textContent = instId;
  updateMeta();
  bootLive().then(() => {
    rebuildSeries();
    restart(st.seed);
    updateMeta();
  }).catch(() => {
    instId = prev;
    localStorage.setItem('sets:instId', instId);
    candles = prevCandles;
    seriesDirty = true;
    liveState = 'failed';
    syncCoinButtons();
    $('sym').textContent = instId;
    updateMeta();
  });
}

function syncCoinButtons() {
  document.querySelectorAll('[data-coin]').forEach((b) => b.classList.toggle('on', b.dataset.coin === instId));
  const custom = $('coinCustom');
  if (custom && !COINS.includes(instId)) custom.value = instId;
}

function syncKeyState() {
  const k = loadOkxKey();
  setText($('keyState'), k ? 'Key：已填' : 'Key：未填');
  setText($('keyFormState'), k ? '已填' : '未填');
}

const cv = {};
['logo', 'spark', 'ring', 'fit', 'mesh', 'kelly', 'chart'].forEach((id) => { cv[id] = D.sized($(id)); });

let st; // whole simulation state; rebuilt on restart

function restart(seed, warm = 0) {
  const snap = readEvoSnap(seed);
  const evo = new Evolution(S, { seed, skipInit: !!snap });
  if (snap) evo.restoreFrom(snap);
  else for (let k = 0; k < warm; k++) evo.step();
  st = {
    seed, evo, ct: CYCLE * 0.999, t: 0, rep: evo.last,
    nodes: new Map(), edges: [], lineage: [],
    shown: null, pending: null, geneFlash: null,
    paper: { bot: null, realized: 0, queued: null, lastFillAt: 0, lastFillLevel: '', pending: null },
    log: [], marks: [], inspect: null, hover: null, P: new Map(), geneSel: null,
  };
  evo.pop.forEach((ind) => addNode(ind, -1));
  rankNodes(); buildEdges();
  restorePaper(); // 本机有模拟盘状态就接着跑（持仓、盈亏都在）
  saveEvo(); // 进化状态也存本机，切后台回来接着跑
  if (evo.leader) promote(evo.leader, true);
  $('seed').value = seed;
  syncUrl();
}

// ---------------- gene pool nodes ----------------
function addNode(ind, born) {
  const g = ind.genome, sp = D.SPECIES[dominantFamily(g)];
  const nx = norm('lookback', g.lookback) * 0.6 + norm('entryZ', g.entryZ) * 0.4 - 0.5;
  const ny = norm('spacing', g.spacing) * 0.5 + norm('tp', g.tp) * 0.5 - 0.5;
  st.nodes.set(ind.id, {
    id: ind.id, ind, fam: dominantFamily(g), born, dies: null, ph: hash(ind.id) * 6.28,
    // genes set the neighbourhood, a stable per-id scatter keeps near-clones readable
    x: clamp(sp.cx + nx * 0.16 + (hash(ind.id * 3 + 1) - 0.5) * 0.22, 0.04, 0.96),
    y: clamp(sp.cy + ny * 0.18 + (hash(ind.id * 7 + 2) - 0.5) * 0.26, 0.07, 0.95),
    r: 3, halo: false, alpha: 1, scale: 1, dying: false,
  });
}

function rankNodes() {
  const N = st.evo.pop.length;
  st.evo.pop.forEach((ind, rank) => {
    const n = st.nodes.get(ind.id); if (!n) return;
    n.r = 2.6 + 8 * Math.pow(1 - rank / N, 2.5); n.halo = rank < st.evo.E;
  });
}

function buildEdges() {
  const list = [...st.nodes.values()], edges = [];
  list.forEach((n, i) => {
    const same = list.filter((m) => m !== n && m.fam === n.fam)
      .map((m) => [m.id, (m.x - n.x) ** 2 + (m.y - n.y) ** 2]).sort((a, b) => a[1] - b[1]);
    same.slice(0, 2).forEach(([id]) => { if (n.id < id || !same.length) edges.push([n.id, id, false]); });
    if (hash(n.id * 13) < 0.35) { const m = list[Math.floor(hash(n.id * 17 + i) * list.length)]; if (m && m.fam !== n.fam) edges.push([n.id, m.id, true]); }
  });
  st.edges = edges;
}

// ---------------- generations ----------------
function startGeneration() {
  for (const [id, n] of st.nodes) { if (n.dies !== null) st.nodes.delete(id); else n.born = -1; }
  const rep = st.evo.step();
  st.rep = rep; st.lineage = [];
  rep.immigrants.forEach((id) => addNode(st.evo.byId(id), STAGE * (1 + hash(id) * 0.85)));
  rep.offspring.forEach((id) => {
    const born = STAGE * (2 + hash(id) * 0.85), ind = st.evo.byId(id);
    addNode(ind, born);
    ind.parents.forEach((p, k) => { if (st.nodes.has(p)) st.lineage.push({ from: p, to: id, t0: born - 0.55 + k * 0.08 }); });
  });
  rep.died.forEach((id) => { const n = st.nodes.get(id); if (n) n.dies = STAGE * (4 + hash(id * 5) * 0.85); });
  if (st.inspect && rep.died.includes(st.inspect)) st.inspect = null;
  rankNodes(); buildEdges();
  st.pending = rep.promoted ? rep.leader : null;
  st.deployed = false;
  const vol = volatility(S, S.n - 1) * 100;
  pushLog('扫描', 'ev', `第 ${rep.gen} 代 · 行情波动 σ ${vol.toFixed(2)}%/10分钟 · ${rep.immigrants.length + rep.offspring.length} 个新配置`);
  saveEvo();
}

function deploy() {
  st.deployed = true;
  const rep = st.rep;
  if (st.pending) { promote(st.pending, false); st.pending = null; }
  else if (rep.leader) pushLog('持有', 'ev', `第 ${rep.gen} 代 · g${rep.leader.id} 守住领头 · ${rep.survivors}/${st.evo.N} 过关`);
  else pushLog('持有', 'bad', `第 ${rep.gen} 代 · 没人过关 · 继续空仓`);
}

function promote(leader, silent) {
  const prev = st.shown;
  st.shown = leader;
  if (prev) st.geneFlash = { keys: GENES.filter((G) => G.int ? prev.genome[G.key] !== leader.genome[G.key] : Math.abs(prev.genome[G.key] - leader.genome[G.key]) > 1e-9).map((G) => G.key), t: st.t };
  const p = st.paper;
  if (!p.bot) p.bot = new GridBot(leader.genome, START_CASH);
  else if (!p.bot.inPos) p.bot = swapBot(leader.genome);
  else { p.queued = leader.genome; if (!silent) pushLog('排队', 'ev', `g${leader.id} 等持仓平掉再接手`); }
  if (!silent) pushLog('进化', 'ev', `第 ${st.rep.gen} 代 · g${leader.id} 上位 · 样本外 ${pct(leader.val.ret)} · 回撤 ${(leader.val.maxDD * 100).toFixed(1)}%`);
  savePaper();
}

function swapBot(genome) {
  const b = new GridBot(genome, st.paper.bot.cash);
  b.start = START_CASH; b.peak = Math.max(b.peak, st.paper.bot.peak);
  b.trades = st.paper.bot.trades.slice(-50); // 已平仓记录带过去，别丢
  return b;
}

// ---------------- paper trading ----------------
// 实时模拟盘：不再回放历史。开单只在 K 线收完时（onBarClose），止盈/止损用实时价随时检查（onTick）。
// 状态存本机 localStorage（sets:paper-live），速度按钮只加速进化，不管模拟盘。

function pushLog(k, cls, txt, i = S.n - 1) {
  st.log.push({ k, cls, txt, time: S.time[Math.min(i, S.n - 1)], t: st.t });
  if (st.log.length > 30) st.log.shift();
}

// ---------------- frame ----------------
let running = !q.has('paused'), speed = [1, 2, 4, 8].includes(+q.get('speed')) ? +q.get('speed') : 1, last = performance.now();

function update(dt) {
  st.t += dt;
  st.ct += dt;
  if (st.ct >= STAGE * 5 && !st.deployed) deploy();
  if (st.ct >= CYCLE) { if (!st.deployed) deploy(); st.ct -= CYCLE; if (st.ct >= CYCLE) st.ct = 0; startGeneration(); }
}

function nodeStates() {
  const ct = st.ct, births = [], deaths = [];
  for (const n of st.nodes.values()) {
    n.alpha = 1; n.scale = 1; n.dying = false;
    if (n.born >= 0) {
      const k = (ct - n.born) / 0.5;
      if (k < 0) { n.alpha = 0; continue; }
      n.scale = ease(k);
      if (ct - n.born < 1.2) births.push([n.id, (ct - n.born) / 1.2, hash(n.id * 11) < 0.22 ? '+g' + n.id : '']);
    }
    if (n.dies !== null && ct >= n.dies) {
      const k = (ct - n.dies) / 0.7;
      n.dying = true; n.alpha = clamp(1 - k, 0, 1); n.scale = 1 - 0.4 * clamp(k, 0, 1);
      if (k < 1.4) deaths.push([n.id, clamp((ct - n.dies) / 1.2, 0, 1), hash(n.id * 19) < 0.14 ? '✕ g' + n.id : '']);
    }
  }
  return { births, deaths };
}

function stageText(stage) {
  const r = st.rep, evo = st.evo, off = r.offspring[0] ? evo.byId(r.offspring[0]) : null;
  const vol = volatility(S, S.n - 1) * 100;
  return [
    `行情波动 σ ${vol.toFixed(2)}%/10分钟 · 训练 ${evo.split - evo.trainFrom} 根 · 样本外 ${evo.valTo - evo.valFrom} 根`,
    `往池子里注入 ${r.immigrants.length} 个随机新成员`,
    off && off.parents.length ? `杂交 g${off.parents[0]} × g${off.parents[1]} → ${r.offspring.length} 个后代 · 变异概率 0.18` : `生出 ${r.offspring.length} 个后代`,
    `${r.immigrants.length + r.offspring.length} 次回测，用真的 ${instId} ${BAR_LABEL} K 线`,
    `过关 ${r.survivors}/${evo.N} · 杀掉 ${r.died.length} · 保留 ${evo.N - r.died.length} 个精英`,
    r.leader ? (st.pending || r.promoted ? `g${r.leader.id} 热切换进模拟网格` : `领头 g${r.leader.id} 守住位置`) : '还没有幸存者 · 网格继续空仓',
  ][stage];
}

const PHASES = [[1, '扫描', '读行情'], [1, '扫描', '注入新想法'], [2, '繁殖', '杂交 + 变异'], [3, '测试', '给后代回测'], [3, '淘汰', '过不了关的杀掉'], [4, '部署', '领头进模拟网格']];

// 基因说明 + 进化循环线稿图（6 个环阶段对应 5 块板）
const GENE_DESC = { lookback: '往回看多少根 K 线算信号', entryZ: '偏离均值多少才入场', levels: '网格分几档挂单', spacing: '每档之间隔多少', tp: '赚多少就收', stop: '亏多少就认', sweepLen: '往回看多少根找前高前低', sweepPct: '捅破前高前低多少算扫荡', retestTol: '回踩到突破位附近多少算回踩', exhaustLen: '往回看多少根量缩了算衰竭', volMult: '量要放出来几倍才算数据同向', lev: '杠杆多少倍，名义仓位 = 每档保证金 × 杠杆',
  ...Object.fromEntries(FAMILIES.map((f, i) => ['w' + i, f + '这个家族在组合投票里占多大份量，1 是说了算，0 是不参与'])) };
const LOOP_STAGES = [['观察', '读行情'], ['变异', '杂交 + 变异'], ['测试', '给后代回测'], ['淘汰', '过不了关的杀掉'], ['部署', '领头进模拟网格']];
const STAGE2PLATE = [0, 0, 1, 2, 3, 4];
let loopPlate = -1, loopHover = -1;
function updateLoopFig(stage) {
  const pi = STAGE2PLATE[stage], fig = $('loopFig');
  if (!fig) return;
  if (pi !== loopPlate) { loopPlate = pi; fig.querySelectorAll('.lp').forEach((g) => g.classList.toggle('on', +g.dataset.i === pi)); }
  const show = loopHover >= 0 ? loopHover : pi;
  setText($('loopStage'), LOOP_STAGES[show][0]);
  setText($('loopText'), LOOP_STAGES[show][1]);
}

function render() {
  const evo = st.evo, rep = st.rep, ct = st.ct, stage = Math.min(5, Math.floor(ct / STAGE)), sp = (ct - stage * STAGE) / STAGE;
  const t = st.t;
  // header
  setStat('sGen', '#' + rep.gen);
  setStat('sTested', fmt(evo.tested));
  setStat('sKill', (evo.born ? (evo.killed / evo.born) * 100 : 0).toFixed(1) + '%');
  setStat('sSurv', `${rep.survivors}/${evo.N}`);
  setText($('clock'), new Date().toLocaleTimeString('en-GB'));
  document.querySelector('.pill i').style.opacity = (0.35 + 0.65 * (0.5 + 0.5 * Math.cos(t * Math.PI * 2))).toFixed(2);
  setText($('lat'), liveState === 'live' ? `实时模拟盘 · ${lastTickTs ? hhmm(lastTickTs) : '--:--'}` : liveState === 'failed' ? '实时模拟盘 · 离线' : '实时模拟盘 · 连接中');
  D.drawLogo(cv.logo, t);
  D.drawSpark(cv.spark, evo.history.map((h) => h.survivors), evo.N);
  // ring + fitness
  D.drawRing(cv.ring, { stage, sp, pos: ct / CYCLE, gen: rep.gen, cycle: CYCLE / speed, flash: ct < 0.5 });
  const gf = Math.max(0, evo.history.length - 2 + clamp(ct / CYCLE, 0, 1));
  D.drawFitness(cv.fit, evo.history, gf);
  const H = evo.history, cur = H[H.length - 1], old = H[Math.max(0, H.length - 11)];
  setText($('fitNow'), '最强 ' + cur.best.toFixed(4));
  setText($('fPop'), String(evo.N));
  setText($('fOff'), String(rep.offspring.length + rep.immigrants.length));
  setText($('fElite'), String(evo.N - rep.offspring.length - rep.immigrants.length));
  setText($('fDelta'), (cur.best - old.best >= 0 ? '+' : '−') + Math.abs(cur.best - old.best).toFixed(4));
  setText($('stName'), D.STAGES[stage]);
  updateLoopFig(stage);
  setText($('stText'), stageText(stage));
  // mesh
  const ph = PHASES[stage];
  setText($('phaseA'), `第 ${ph[0]} / 4 阶段 · ${ph[1]}`);
  setText($('phaseB'), ph[2]);
  const { births, deaths } = nodeStates();
  const counts = new Array(FAMILIES.length).fill(0);
  for (const n of st.nodes.values()) if (!n.dying && n.alpha > 0) counts[n.fam]++;
  setHTML($('legend'), FAMILIES.map((f, i) => `<div><i style="background:${D.SPECIES[i].color}"></i>${f} <em>${counts[i]}</em></div>`).join(''));
  setText($('meshCount'), `第 ${rep.gen} 代 · 出生 ${fmt(evo.born)} · 杀掉 ${fmt(evo.killed)}`);
  st.P = D.drawMesh(cv.mesh, { nodes: st.nodes, edges: st.edges, lineage: st.lineage, ct, t, leaderId: st.shown && st.shown.id, inspectId: st.inspect, hoverId: st.hover, births, deaths });
  renderGenome(); renderSelection(stage, sp); renderKelly(t); renderTrade();
}

function renderGenome() {
  const n = st.inspect && st.nodes.get(st.inspect);
  const ind = n ? n.ind : st.shown;
  setText($('genomeTitle'), n ? '基因 · 正在查看' : '基因 · 当前领头');
  setText($('genomeSub'), n ? '点空白处或按 ESC 回到领头' : '正在模拟跑的那个配置的 DNA');
  if (!ind) { setHTML($('genes'), '<div class="sig">还没有配置通过样本外那一关。</div>'); setText($('genomeId'), ''); setHTML($('genomeFoot'), ''); return; }
  setText($('genomeId'), `g${ind.id} · 出生于第 ${ind.gen} 代`);
  const flash = !n && st.geneFlash && st.t - st.geneFlash.t < 2.2 ? st.geneFlash.keys : [];
  setHTML($('genes'), '<div class="stack">' + GENES.map((G, i) => {
    const v = ind.genome[G.key], f = norm(G.key, v);
    return `<div class="plate${flash.includes(G.key) ? ' mut' : ''}${st.geneSel === G.key ? ' sel' : ''}" data-k="${G.key}" style="--i:${i}"><span class="pn">${G.label}</span><span class="pbar"><i style="width:${Math.round(f * 100)}%"></i></span><span class="pv">${G.fmt(v)}</span></div>`;
  }).join('') + '</div>');
  setHTML($('genomeFoot'), `<span>训练 <b>${pct(ind.train.ret)}</b> 回撤 ${(ind.train.maxDD * 100).toFixed(1)}% · ${ind.train.trades} 笔</span><span>样本外 <b>${pct(ind.val.ret)}</b> 回撤 ${(ind.val.maxDD * 100).toFixed(1)}% · ${ind.val.trades} 笔</span>`);
}

function renderSelection(stage, sp) {
  const r = st.rep, N = st.evo.N, fresh = r.immigrants.length + r.offspring.length;
  const rows = [
    ['已生成', fresh, stage < 1 ? 0 : stage === 1 ? ease(sp) * (r.immigrants.length / fresh) : stage === 2 ? r.immigrants.length / fresh + ease(sp) * (r.offspring.length / fresh) : 1, stage === 1 || stage === 2],
    ['已回测', fresh, stage < 3 ? 0 : stage === 3 ? ease(sp) : 1, stage === 3],
    ['过关', r.survivors, stage < 4 ? 0 : stage === 4 ? ease(sp / 0.6) : 1, stage === 4 && sp < 0.6],
    ['保留精英', N - fresh, stage < 4 ? 0 : stage === 4 ? ease((sp - 0.5) / 0.5) : 1, stage === 4 && sp >= 0.5],
    ['已部署', r.leader ? 1 : 0, stage < 5 ? 0 : ease(sp / 0.5), stage === 5],
  ];
  setHTML($('funnel'), rows.map(([name, v, f, act]) => {
    const wv = (Math.log(v + 1) / Math.log(N + 1)) * 100;
    return `<div class="fr${act ? ' act' : ''}"><span class="n">${name}</span><span class="v${f > 0 ? '' : ' dim'}">${fmt(f > 0 ? v * f : v)}</span>` +
      `<span class="bar"><i class="p" style="width:${wv.toFixed(1)}%"></i><i class="c" style="width:${(wv * f).toFixed(1)}%"></i></span></div>`;
  }).join(''));
  setText($('selGen'), '第 ' + r.gen + ' 代');
}

// Small samples lie, so both inputs are shrunk: W towards 50% (Beta(2,2) prior) and, when a config
// has never lost, R falls back to what its own geometry implies (take-profit vs. a typical stopped loss).
function kellyInputs(ind) {
  const a = ind.train, b = ind.val, n = a.trades + b.trades, g = ind.genome;
  const wins = Math.round(a.winRate * a.trades) + Math.round(b.winRate * b.trades);
  const structural = g.tp / ((g.spacing * (g.levels - 1)) / 2 + g.stop);
  const seen = a.payoff > 0 && a.payoff < 9 ? a.payoff : b.payoff > 0 && b.payoff < 9 ? b.payoff : structural;
  return { W: (wins + 2) / (n + 4), R: clamp(Math.min(seen, Math.max(structural, seen * 0.5)), 0.2, 4), n };
}

function renderKelly(t) {
  const ind = st.shown;
  if (!ind) { setText($('kPct'), '—'); ['kW', 'kR', 'kH', 'kE'].forEach((id) => setText($(id), '—')); setText($('kN'), '没有领头'); D.drawKelly(cv.kelly, { W: 0.5, R: 1, t }); return; }
  const { W, R, n } = kellyInputs(ind), f = Math.max(0, W - (1 - W) / R);
  setText($('kPct'), Math.round(f * 100) + '%');
  setText($('kW'), Math.round(W * 100) + '%'); setText($('kR'), R.toFixed(2));
  setText($('kH'), Math.round(f * 50) + '%'); setText($('kE'), (W * R - (1 - W) >= 0 ? '+' : '−') + Math.abs(W * R - (1 - W)).toFixed(2));
  setText($('kN'), `${n} 笔交易 · 已收缩`);
  D.drawKelly(cv.kelly, { W, R, t });
}

function renderTrade() {
  const p = st.paper, bot = p.bot, g = bot ? bot.g : null;
  const i = S.n - 1; // 最新一根（正在走的 K 线）
  const frac = clamp((Date.now() / 1000 - S.time[i]) / BAR_SEC, 0, 1); // 本根 K 线（1 小时）真实进度
  let preview = null;
  let sigNow = null;
  if (bot && !bot.inPos) {
    const px = livePrice || S.close[i];
    sigNow = signal(g, S, Math.max(1, S.n - 2));
    const dir = sigNow.dir || 1;
    preview = Array.from({ length: g.levels }, (_, k) => ({ name: 'L' + (k + 1), price: dir === 1 ? px * (1 - g.spacing * k) : px * (1 + g.spacing * k), usd: ORDER_USD, filled: false }));
  }
  const chartPrice = D.drawChart(cv.chart, { s: S, from: st.evo.valFrom, i, frac, bot, preview, marks: st.marks, empty: bot ? '' : '等第一个幸存者出现', live: livePrice || undefined });
  const price = livePrice || chartPrice;
  const o = S.open[i], c = price;
  setHTML($('ohlc'), `<em>${tapeTime(S.time[i])} UTC</em>  <em>开</em>${money(o)}  <em>收</em>${money(c)}  <em>涨跌</em>${pct(c / o - 1, 2)}  <em>量</em>${fmt(S.volume[i] * frac)} ${instId.split('-')[0]}`);
  setText($('chSym'), instId);
  if (!bot) { setText($('chCfg'), '还没有领头'); setText($('chState'), '空仓'); }
  else {
    const topW = FAMILIES.map((f, i) => ({ f, w: g['w' + i] || 0 })).sort((a, b) => b.w - a.w).slice(0, 3).map((x) => `${x.f}${x.w.toFixed(2)}`).join(' · ');
    setText($('chCfg'), `领头 g${st.shown ? st.shown.id : '?'} · 组合 ${topW} · ${g.levels} 档 · 间距 ${(g.spacing * 100).toFixed(2)}% · 止盈 ${(g.tp * 100).toFixed(2)}% · ${g.lev || LEV} 倍`);
    setText($('chState'), bot.inPos ? `持仓中 · ${DIR_LABEL[bot.side]} · 已成交 ${bot.levels.filter((L) => L.filled).length}/${bot.levels.length}` : '空仓 · 等下一根 K 线');
  }
  const eq = bot ? bot.equity(price) : START_CASH;
  setText($('cAvg'), bot && bot.inPos ? money(bot.avg) : '—');
  setText($('cTp'), bot && bot.inPos ? money(bot.tp) : '—');
  setText($('cPos'), bot && bot.inPos ? money(bot.cost) : '$0');
  const unr = bot && bot.inPos ? bot.qty * price - bot.cost : 0;
  const u = $('cUnr'); setText(u, (unr >= 0 ? '+$' : '−$') + Math.abs(unr).toFixed(2)); u.style.color = unr > 0 ? D.C.royal : D.C.ink;
  const rl = $('cReal'); setText(rl, (p.realized >= 0 ? '+$' : '−$') + Math.abs(p.realized).toFixed(2)); rl.style.color = p.realized >= 0 ? D.C.royal : D.C.ink;
  setText($('cEq'), money(eq));
  // order grid
  const rows = [];
  if (bot && bot.inPos) {
    const tpArrow = bot.side === 1 ? '↑' : '↓';
    rows.push(`<div class="grow2 tp"><span class="l">TP</span><span>${money(bot.tp)}</span><span>100%</span><span class="s">${pct(bot.tp / price - 1, 2)} ${tpArrow}</span></div>`);
    const next = bot.levels.find((L) => !L.filled);
    bot.levels.forEach((L) => {
      const flash = L.filled && L.name === p.lastFillLevel && Date.now() - p.lastFillAt < 5000;
      const cls = flash ? ' flash f' : L.filled ? ' f' : L === next ? ' near' : '';
      const s = L.filled ? '已成交' : L === next ? ((price / L.price - 1) * 100).toFixed(2) + '% 还差' : '待命';
      rows.push(`<div class="grow2${cls}"><span class="l">${L.name}</span><span>${money(L.price)}</span><span>$${fmt(L.usd)}</span><span class="s">${s}</span></div>`);
    });
    rows.push(`<div class="grow2 ghost"><span class="l">SL</span><span>${money(bot.stop)}</span><span>ALL</span><span class="s">${pct(bot.stop / price - 1, 2)}</span></div>`);
  } else if (preview) {
    preview.forEach((L) => rows.push(`<div class="grow2 ghost"><span class="l">${L.name}</span><span>${money(L.price)}</span><span>$${fmt(L.usd)}</span><span class="s">预览</span></div>`));
  }
  setHTML($('grows'), rows.join(''));
  const badge = $('gridBadge');
  setText(badge, bot && bot.inPos ? '已挂好' : '待触发'); badge.classList.toggle('off', !(bot && bot.inPos));
  if (bot && !bot.inPos) {
    const sg = sigNow || signal(g, S, Math.max(1, S.n - 2)); // 信号看刚收完那根，本根收完就开
    setHTML($('sig'), `信号 <b>${sg.dir ? DIR_LABEL[sg.dir] : '—'}${sg.ok ? ' · 强信号' : ' · 弱信号'}</b> · z ${sg.z.toFixed(2)} · 需要 ${sg.need} · 本根收完挂单`);
  } else if (bot) {
    const mins = bot.openedTs ? Math.max(0, Math.round((Date.now() / 1000 - bot.openedTs) / 60)) : 0;
    setHTML($('sig'), `交易中 <b>${DIR_LABEL[bot.side]} · 已跑 ${mins} 分钟</b> · 止盈 ${money(bot.tp)} · 止损 ${money(bot.stop)} · ${bot.g.lev || LEV} 倍`);
  }
  else setHTML($('sig'), '');
  setHTML($('log'), st.log.slice(-6).map((e) => `<div class="${st.t - e.t < 0.8 ? 'new' : ''}"><b class="${e.cls}">${e.k}</b>${tapeTime(e.time)} <span>${e.txt}</span></div>`).join(''));
  // 一小时预测面板：上面上一笔，下面当前预测
  const exitLabel = { TP: '止盈', STOP: '止损', TIME: '到时', LIQ: '强平', EOD: '收盘' };
  const last = bot && bot.trades.length ? bot.trades[bot.trades.length - 1] : null;
  if (last) {
    setText($('ltDir'), DIR_LABEL[last.side] || '—');
    setText($('ltEntry'), money(last.entry));
    setText($('ltTp'), money(last.tp));
    setText($('ltStop'), money(last.stop));
    const ltP = $('ltPnl'); setText(ltP, (last.pnl >= 0 ? '+$' : '−$') + Math.abs(last.pnl).toFixed(2)); ltP.style.color = last.pnl >= 0 ? D.C.royal : D.C.ink;
    setText($('ltExit'), exitLabel[last.exit] || last.exit);
  } else {
    ['ltDir', 'ltEntry', 'ltTp', 'ltStop', 'ltPnl', 'ltExit'].forEach((id) => setText($(id), '—'));
  }
  if (bot && bot.inPos) {
    setText($('ctDir'), DIR_LABEL[bot.side] + ' · 已入场');
    setText($('ctEntry'), money(bot.avg));
    setText($('ctTp'), money(bot.tp));
    setText($('ctStop'), money(bot.stop));
    const unr2 = bot.unreal(price);
    const ctU = $('ctUnr'); setText(ctU, (unr2 >= 0 ? '+$' : '−$') + Math.abs(unr2).toFixed(2)); ctU.style.color = unr2 >= 0 ? D.C.royal : D.C.ink;
    const mins2 = bot.openedTs ? Math.max(0, Math.round((Date.now() / 1000 - bot.openedTs) / 60)) : 0;
    setText($('ctElapsed'), `${mins2} 分钟 / 60 分钟`);
    const filled = bot.levels.filter((L) => L.filled);
    setText($('ctFilled'), filled.length ? `${filled.map((L) => L.name).join(' ')} · 共 ${filled.length * ORDER_USD}u` : '—');
  } else if (p.pending) {
    const pd = p.pending;
    setText($('ctDir'), DIR_LABEL[pd.dir] + ' · 待入场');
    setText($('ctEntry'), money(pd.entryPx));
    setText($('ctTp'), money(pd.tpPx));
    setText($('ctStop'), money(pd.slPx));
    setText($('ctUnr'), '—');
    setText($('ctElapsed'), '等价格到挂单');
    setText($('ctFilled'), '—');
  } else {
    setText($('ctDir'), '空仓');
    ['ctEntry', 'ctTp', 'ctStop', 'ctUnr', 'ctElapsed', 'ctFilled'].forEach((id) => setText($(id), '—'));
  }
  setText($('tradeCycle'), `每 1 小时一轮 · ${bot ? (bot.g.lev || LEV) : LEV} 倍 · 每档 ${ORDER_USD}u · ${bot && bot.inPos ? '进行中' : '等下一根 K 线'}`);
}

function frame(now) {
  const dt = Math.min(0.1, (now - last) / 1000); last = now;
  if (seriesDirty) rebuildSeries();
  if (running) update(dt * speed);
  render();
  requestAnimationFrame(frame);
}

// ---------------- controls ----------------
function syncUrl() {
  const u = new URL(location.href);
  u.searchParams.set('seed', st.seed);
  if (speed !== 1) u.searchParams.set('speed', speed); else u.searchParams.delete('speed');
  u.searchParams.delete('warm');
  history.replaceState(null, '', u);
}
function setRunning(v) { running = v; const b = $('bPlay'); b.textContent = v ? '❚❚ 暂停' : '▶ 运行'; b.setAttribute('aria-label', v ? '暂停' : '运行'); }
function setSpeed(v) { speed = v; document.querySelectorAll('[data-speed]').forEach((b) => b.classList.toggle('on', +b.dataset.speed === v)); if (st) syncUrl(); }
function step() {
  if (!st.deployed) deploy();
  startGeneration();
  st.ct = CYCLE * 0.999;
  deploy();
}

$('bPlay').onclick = () => setRunning(!running);
$('bStep').onclick = step;
document.querySelectorAll('[data-speed]').forEach((b) => { b.onclick = () => setSpeed(+b.dataset.speed); });
$('bSeed').onclick = () => restart(clamp(Math.round(+$('seed').value) || 1, 1, 999999));
$('bRand').onclick = () => restart(1 + Math.floor(Math.random() * 999999));
// 基因拆解：滑杆拉开层距，点一块看说明
const xp = $('xplode');
if (xp) xp.addEventListener('input', () => { $('genes').style.setProperty('--gap', Math.round(xp.value * 0.26) + 'px'); });
$('genes').addEventListener('click', (e) => {
  const p = e.target.closest('.plate'); if (!p) return;
  st.geneSel = st.geneSel === p.dataset.k ? null : p.dataset.k;
  setText($('xread'), st.geneSel ? `${GENES.find((G) => G.key === st.geneSel).label}：${GENE_DESC[st.geneSel]}` : '点一块看它的意思');
});
// 进化循环线稿图：手指移过哪块，那块就抬起来
const fig = $('loopFig');
if (fig) {
  fig.addEventListener('pointermove', (e) => {
    const r = fig.getBoundingClientRect();
    const pi = Math.max(0, Math.min(4, Math.floor(((e.clientX - r.left) / r.width) * 5)));
    if (pi !== loopHover) { loopHover = pi; fig.querySelectorAll('.lp').forEach((g) => g.classList.toggle('near', +g.dataset.i === pi)); }
  });
  fig.addEventListener('pointerleave', () => { loopHover = -1; fig.querySelectorAll('.lp').forEach((g) => g.classList.remove('near')); });
}
$('seed').onkeydown = (e) => { if (e.key === 'Enter') $('bSeed').click(); };
document.querySelectorAll('[data-coin]').forEach((b) => { b.onclick = () => switchCoin(b.dataset.coin); });
$('bCoinGo').onclick = () => switchCoin($('coinCustom').value);
$('coinCustom').onkeydown = (e) => { if (e.key === 'Enter') switchCoin($('coinCustom').value); };
$('bKey').onclick = () => {
  const f = $('keyForm');
  f.hidden = !f.hidden;
  if (!f.hidden) { $('kApi').value = ''; $('kSec').value = ''; $('kPass').value = ''; setText($('keyMsg'), ''); }
};
$('bKeySave').onclick = () => {
  const k = { key: $('kApi').value.trim(), secret: $('kSec').value.trim(), pass: $('kPass').value.trim() };
  if (!k.key || !k.secret || !k.pass) { setText($('keyMsg'), '三项都要填'); return; }
  saveOkxKey(k);
  $('kApi').value = ''; $('kSec').value = ''; $('kPass').value = '';
  setText($('keyMsg'), '已保存到本机');
  syncKeyState();
  // 保存完立刻发一次带签名的请求，成了顶上那行就显示“Key 已接 几点”，不成也明说
  fetchTicker(instId).then((px) => { if (px) livePrice = px; updateMeta(); }).catch(() => { setText($('keyMsg'), '已保存，但签名请求失败（网络问题）'); updateMeta(); });
};
$('bKeyClear').onclick = () => {
  clearOkxKey();
  $('kApi').value = ''; $('kSec').value = ''; $('kPass').value = '';
  setText($('keyMsg'), '已清除');
  syncKeyState();
  updateMeta();
};
addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT') return;
  if (e.key === ' ') { e.preventDefault(); setRunning(!running); }
  else if (e.key === 'ArrowRight') step();
  else if (e.key === 'Escape') st.inspect = null;
  else if ('1234'.includes(e.key)) setSpeed([1, 2, 4, 8][+e.key - 1]);
});

function pick(e) {
  const r = cv.mesh.el.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
  let best = null, bd = Infinity;
  for (const [id, [px, py]] of st.P) {
    const n = st.nodes.get(id); if (!n || n.alpha < 0.3) continue;
    const d = Math.hypot(px - x, py - y);
    if (d < n.r * n.scale + 7 && d < bd) { bd = d; best = id; }
  }
  return best;
}
cv.mesh.el.addEventListener('pointermove', (e) => { st.hover = pick(e); cv.mesh.el.classList.toggle('hand', !!st.hover); });
cv.mesh.el.addEventListener('pointerleave', () => { st.hover = null; });
cv.mesh.el.addEventListener('click', (e) => { st.inspect = pick(e); });

$('sym').textContent = instId;
setSpeed(speed);
setRunning(running);
restart(clamp(parseInt(q.get('seed'), 10) || 2026, 1, 999999), clamp(parseInt(q.get('warm'), 10) || 0, 0, 500));
syncCoinButtons();
syncKeyState();
updateMeta();
requestAnimationFrame(frame);
// 实时数据：先拉历史，再开 WS；拉不到就用自带的历史 K 线，页面不坏
bootLive().catch(() => { liveState = 'failed'; updateMeta(); });
// WS 不通时（比如有的网络拦 WS），用 REST 轮询兜底：5 秒拉一次价，60 秒拉一次最新 K 线
setInterval(() => {
  if (liveState === 'live' || document.hidden) return;
  const pollInst = instId;
  fetchTicker(instId).then((px) => { if (px && pollInst === instId) { livePrice = px; lastTickTs = Date.now(); onTick(px); updateMeta(); } }).catch(() => {});
}, 5000);
setInterval(() => {
  if (liveState === 'live' || document.hidden) return;
  const pollInst = instId;
  fetchLatestCandles(instId).then((rows) => {
    if (!rows || !rows.length || pollInst !== instId) return;
    for (const c of rows) ingestCandle(c);
  }).catch(() => {});
}, 60000);
// 兜底：WS 活着但 K 线不来（或 WS 刚断）也不让开仓停摆。墙上时钟每 30 秒看一次：当前 1 小时窗口已经超过最后一根 K 线，说明上一根收完了，拉最新 K 线来收线开仓。WS 正常时这段基本不触发（WS 会先推过来）。
setInterval(() => {
  if (document.hidden) return;
  const last = candles[candles.length - 1];
  if (!last) return;
  const nowSec = Math.floor(Date.now() / 1000);
  const curT = Math.floor(nowSec / 3600) * 3600;
  if (curT <= last[0]) return;
  const pollInst = instId;
  fetchLatestCandles(instId).then((rows) => {
    if (!rows || !rows.length || pollInst !== instId) return;
    for (const c of rows) ingestCandle(c);
  }).catch(() => {});
}, 30000);

// small read-only hook for debugging and automated checks
addEventListener('beforeunload', () => { savePaper(); saveEvo(); });
addEventListener('pagehide', () => { savePaper(); saveEvo(); });
window.SETS = {
  get state() { return st; }, step, setSpeed, setRunning, restart,
  advance(dt) { update(dt); render(); },
  paper: () => st.paper, live: () => ({ price: livePrice, state: liveState, inst: instId, lastTick: lastTickTs }),
  ingestCandle,
  // 测试用：在当前实时价按领头配置开一单（tp/stop 可收紧，side 可指定方向，方便验证实时平仓）；不是真实下单
  forceOpen(tp, stop, side) {
    const p = st.paper, bot = p.bot;
    const px = livePrice || (S.n ? S.close[S.n - 1] : 0);
    if (!bot || bot.inPos || !px) return false;
    const g = { ...bot.g }; if (tp) g.tp = tp; if (stop) g.stop = stop;
    const b = new GridBot(g, bot.cash); b.start = START_CASH; b.trades = bot.trades.slice(-50);
    p.bot = b;
    const i = S.n - 1, ts = candles[candles.length - 1][0];
    const dir = side || (signal(g, S, Math.max(1, S.n - 2)).dir || 1);
    const ev = b.openLive(px, ts, i, [], dir);
    ev.forEach((e) => { e.t = ts; st.marks.push(e); pushLog('买入', '', `${DIR_LABEL[e.side]} ${e.level} 成交 @ ${money(e.price)} · 名义 $${fmt(e.usd)} · ${g.lev || LEV} 倍`, i); });
    savePaper();
    return true;
  },
};
