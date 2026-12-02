// SETS MACHINE controller: runs the evolution, animates each generation stage by stage,
// and paper-trades the current leader on the out-of-sample part of the tape.

import { CANDLES, META } from './data/candles.js?v=20261202w';
import { fetchHistory, connectLive, fetchTicker, fetchLatestCandles, loadSmallHistory, liveData, fetchLatestTrades, ingestSmall, ingestTrade } from './data/live.js?v=20261202w';
import { pub, startPub } from './data/pub.js?v=20261202w';
import { makeSeries, volatility } from './engine/series.js?v=20261202w';
import { GridBot, signal, familySignals, FAMILIES, DIR_LABEL, LEV, BAR_SEC, ORDER_USD, dominantFamily, STRATEGY_NAME, DESIGNATED_GENOME, backtest } from './engine/bot.js?v=20261202w';
import { Evolution, GENES, fitness } from './engine/evolution.js?v=20261202w';
import * as D from './ui/draw.js?v=20261202w';

const { clamp, ease, fmt, money, hash } = D;
const $ = (id) => document.getElementById(id);
const setText = (el, s) => { if (el && el.textContent !== s) el.textContent = s; };
const setHTML = (el, s) => { if (el && el.__h !== s) { el.innerHTML = s; el.__h = s; } };
// 数值变了就闪一下（次层动效）
function setStat(id, s) {
  const el = $(id);
  if (el.textContent !== s) { el.textContent = s; const p = el.closest('.stat'); if (p) { p.classList.remove('tick'); void p.offsetWidth; p.classList.add('tick'); } }
}
const pct = (x, d = 1) => (x >= 0 ? '+' : '−') + Math.abs(x * 100).toFixed(d) + '%';
const tapeTime = (sec) => { const d = new Date(sec * 1000); return `${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`; };
const BAR_LABEL = '5 分钟'; // 一根 K 线 5 分钟

const STAGE = 0.8, CYCLE = STAGE * 6, START_CASH = 10; // 模拟盘总共就 10 美金（郝爷 2026-12-02 定：启动资金），5 个槽位每人 2 美金
const CHAMP_MARGIN = 0.002; // 冠军换人的门槛：领头要比冠军好出 0.2% 才换，好一点点是噪音不换
const WINDOW = 200; // 实时窗口：最近 200 根 5 分钟 K 线（约 17 小时），新 K 线来了就丢最老的那根
const PAPER_STORE = 'sets:paper-live-v7'; // 模拟盘状态（按币种存本机）；v7：改成 5 分钟，旧的模拟盘状态作废，从 $10,000 重开
const EVO_STORE = 'sets:evo-v2'; // 进化状态（按币种+种子存本机），切后台/重载后接着跑，不从头来；v2：策略清掉了，旧基因组作废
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
  const paperBit = lastTickTs ? ` · 实时价 ${hhmm(lastTickTs)}` : '';
  setText($('meta'), `${state} · ${instId} ${BAR_LABEL} · ${fmt(candles.length)} 根 K 线 · ${start} → ${end} UTC${price}${paperBit} · 训练 70% / 样本外 30%`);
}
let candles = CANDLES.slice(-WINDOW); // 活窗口：最旧在前，只留最近 200 根；实时到了就往后长、最老的丢掉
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
    // 1 分钟 / 5 分钟线和逐笔成交也拉进 liveData 供系统用：不挡 5 分钟这条路，拉不到就等 WS 推
    loadSmallHistory(bootInst, () => bootInst === instId).catch(() => {});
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
// K 线窗口滑动：新 K 线来了就加进来，最老的丢掉，一直留最近 200 根。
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

// 上一根 K 线刚收完：先把上一根开的仓按新 K 线开盘价平掉（兜底，正常 5 分钟就平了），再按领头方向开新仓。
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
    if (p.queued) { p.bot = swapBot(p.queued); p.queued = null; p.champStartEquity = paperEquity(); pushLog('换帅', 'ev', '排队的领头接手', ni); }
  }
  const b2 = st.paper.bot;
  if (!b2 || b2.inPos) { savePaper(); return; }
  const sig = signal(b2.g, S, j, liveArg(S.open[ni]));
  if (sig.dir === 0) { savePaper(); return; }
  // 五分钟预测：只挂单，不立即成交；预测的是后边五分钟的方向，入场价就是实时价（新根开盘价），不算预测价
  const g = b2.g;
  const entryPx = S.open[ni];
  const pctTp = sig.dir === 1 ? entryPx * (1 + g.tp) : entryPx * (1 - g.tp);
  const tpPx = sig.tpPx > 0 && ((sig.dir === 1 && sig.tpPx > entryPx) || (sig.dir === -1 && sig.tpPx < entryPx))
    ? (sig.dir === 1 ? Math.min(sig.tpPx, pctTp) : Math.max(sig.tpPx, pctTp)) : pctTp;
  const slPx = sig.stopPx > 0
    ? (sig.dir === 1 ? Math.max(sig.stopPx, entryPx * (1 - g.stop)) : Math.min(sig.stopPx, entryPx * (1 + g.stop)))
    : (sig.dir === 1 ? entryPx * (1 - g.stop) : entryPx * (1 + g.stop));
  p.pending = { dir: sig.dir, entryPx, tpPx, slPx, barIdx: ni, createdTs: S.time[ni] };
  pushLog('预测', '', `${DIR_LABEL[sig.dir]} 挂单 @ ${money(entryPx)} · 止盈 ${money(tpPx)} · 止损 ${money(slPx)}`, ni);
  savePaper();
}

// 实时数据给信号用：现价 + 主动买卖量；没拉到就只给现价，信号里用成交量顶。
function liveArg(px) {
  return { px, takerBuy: pub.takerBuy, takerSell: pub.takerSell };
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

// 实时价跳动：挂单先触发（价格到了入场价才进场），持仓才处理，网格档位碰到就成交，强平/止盈/止损碰到就实时平仓（不等 K 线收完），满 5 分钟也按市价平。
function onTick(px) {
  const p = st.paper, bot = p.bot;
  // 信号不实时跳：每 5 分钟一个窗口，在窗口快走完前 1 秒预测后边五分钟的方向。1 秒贴不贴边界跟预测没关系，预测算的是后边五分钟的数据；入场价就是最后一秒的实时价，直接挂入场单，不算预测价。
  // 5 分钟之内开几单都行，不限一场（郝爷 2026-12-02 定：不是每 5 分钟一单，这个不固定，开多少单不管）。
  if (bot && !bot.inPos) {
    const nowMs = Date.now();
    const winLen = 300000; // 5 分钟
    const nextWinKey = Math.floor(nowMs / winLen) + 1; // 下一个窗口
    const msToNext = nextWinKey * winLen - nowMs; // 离下一个窗口边界还剩多少毫秒
    if (msToNext <= 1000 && p._lastPredWin !== nextWinKey) {
      p._lastPredWin = nextWinKey;
      const sigLive = signal(bot.g, S, Math.max(1, S.n - 1), liveArg(px));
      if (sigLive.dir === 0) { p.pending = null; }
      else {
        const gLive = bot.g;
        const jLive = S.n - 1;
        const entryLive = px; // 最后一秒的实时价，直接入场
        const pctTpLive = sigLive.dir === 1 ? entryLive * (1 + gLive.tp) : entryLive * (1 - gLive.tp);
        const tpLive = sigLive.tpPx > 0 && ((sigLive.dir === 1 && sigLive.tpPx > entryLive) || (sigLive.dir === -1 && sigLive.tpPx < entryLive))
          ? (sigLive.dir === 1 ? Math.min(sigLive.tpPx, pctTpLive) : Math.max(sigLive.tpPx, pctTpLive)) : pctTpLive;
        const slLive = sigLive.stopPx > 0
          ? (sigLive.dir === 1 ? Math.max(sigLive.stopPx, entryLive * (1 - gLive.stop)) : Math.min(sigLive.stopPx, entryLive * (1 + gLive.stop)))
          : (sigLive.dir === 1 ? entryLive * (1 - gLive.stop) : entryLive * (1 + gLive.stop));
        p.pending = {
          dir: sigLive.dir,
          entryPx: entryLive,
          tpPx: tpLive,
          slPx: slLive,
          barIdx: jLive,
          createdTs: Math.floor(Date.now() / 1000),
        };
        pushLog('预测', '', `${DIR_LABEL[sigLive.dir]} 挂单 @ ${money(entryLive)} · 止盈 ${money(p.pending.tpPx)} · 止损 ${money(p.pending.slPx)}`, jLive);
      }
    }
  }
  // 不等收线：每跳价都看一次信号（正在走的这根 + 实时价），条件一到就挂单，下一跳就进场。
  // 5 分钟之内开几单都行，不限一场；一单平了，信号还在就接着开。
  if (bot && !bot.inPos && !p.pending) {
    const sigTick = signal(bot.g, S, Math.max(1, S.n - 1), liveArg(px));
    if (sigTick.dir !== 0) {
      const gTick = bot.g;
      const entryTick = px;
      const pctTpTick = sigTick.dir === 1 ? entryTick * (1 + gTick.tp) : entryTick * (1 - gTick.tp);
      const tpTick = sigTick.tpPx > 0 && ((sigTick.dir === 1 && sigTick.tpPx > entryTick) || (sigTick.dir === -1 && sigTick.tpPx < entryTick))
        ? (sigTick.dir === 1 ? Math.min(sigTick.tpPx, pctTpTick) : Math.max(sigTick.tpPx, pctTpTick)) : pctTpTick;
      const slTick = sigTick.stopPx > 0
        ? (sigTick.dir === 1 ? Math.max(sigTick.stopPx, entryTick * (1 - gTick.stop)) : Math.min(sigTick.stopPx, entryTick * (1 + gTick.stop)))
        : (sigTick.dir === 1 ? entryTick * (1 - gTick.stop) : entryTick * (1 + gTick.stop));
      p.pending = { dir: sigTick.dir, entryPx: entryTick, tpPx: tpTick, slPx: slTick, barIdx: S.n - 1, createdTs: Math.floor(Date.now() / 1000) };
      pushLog('预测', '', `${DIR_LABEL[sigTick.dir]} 挂单 @ ${money(entryTick)} · 止盈 ${money(tpTick)} · 止损 ${money(slTick)}`, S.n - 1);
    }
  }
  // 挂单触发：价格到了入场价才进场（限价单：做多价 <= 入场价，做空价 >= 入场价，带 0.05% 容差）
  if (bot && !bot.inPos && p.pending) {
    const pd = p.pending;
    const hit = (pd.dir === 1 && px <= pd.entryPx * 1.0005) || (pd.dir === -1 && px >= pd.entryPx * 0.9995);
    if (hit) {
      const i = S.n - 1, ts = candles[candles.length - 1][0];
      const ev = bot.openLive(pd.entryPx, Math.floor(Date.now() / 1000), i, [], pd.dir, { stopPx: pd.slPx, tpPx: pd.tpPx });
      p.pending = null;
      for (const e of ev) {
        e.t = ts;
        st.marks.push(e);
        if (e.type === 'BUY') pushLog('入场', '', `${DIR_LABEL[e.side]} ${e.level} @ ${money(e.price)}`, i);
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
      pushLog('买入', '', `${e.level} 成交 @ ${money(e.price)}`, i);
    }
  }
  logCloseEvents(p, ev.filter((e) => e.type !== 'BUY'), i);
  if (st.marks.length > 60) st.marks = st.marks.slice(-60);
  if (!bot.inPos && p.queued) { p.bot = swapBot(p.queued); p.queued = null; p.champStartEquity = paperEquity(); pushLog('换帅', 'ev', '排队的领头接手', i); }
  // 平仓后不再马上挂新单：等下一个 5 分钟窗口边界再预测（上面那段会处理）。持仓最长 5 分钟。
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
    champFit: p.champFit, champStartEquity: p.champStartEquity,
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
  if ((s.cash || 0) > 100) return false; // 旧版 1 万美金账户的存档不要了，10 美金新账户重新开始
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
  if (s.champFit !== undefined) st.paper.champFit = s.champFit;
  if (s.champStartEquity) st.paper.champStartEquity = s.champStartEquity;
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
  startPub(instId); // 公开数据跟着币种走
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
    startPub(instId); // 切回旧币种，公开数据也切回去
    updateMeta();
  });
}

function syncCoinButtons() {
  document.querySelectorAll('[data-coin]').forEach((b) => b.classList.toggle('on', b.dataset.coin === instId));
  const custom = $('coinCustom');
  if (custom && !COINS.includes(instId)) custom.value = instId;
}


const cv = {};
['logo', 'chart'].forEach((id) => { cv[id] = D.sized($(id)); });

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
  const hadBot = restorePaper(); // 本机有模拟盘状态就接着跑（持仓、盈亏都在）
  saveEvo(); // 进化状态也存本机，切后台回来接着跑
  if (hadBot) {
    // 接着跑：冠军就是存的那套基因，不重置回 v1；适应度和实盘起点用存的，没有就现算
    if (st.paper.champFit === undefined) st.paper.champFit = genomeFit(st.paper.bot.g);
    if (!st.paper.champStartEquity) st.paper.champStartEquity = paperEquity();
    st.shown = { id: 'saved', name: null, genome: st.paper.bot.g, val: { ret: 0, maxDD: 0, trades: 0 } };
  } else {
    promoteDesignated(true); // 新开：领头就是他设的策略 v1
    st.paper.champFit = genomeFit(DESIGNATED_GENOME);
  }
  $('seed').value = seed;
  syncUrl();
}

// ---------------- gene pool nodes ----------------
function addNode(ind, born) {
  const g = ind.genome, sp = D.SPECIES[dominantFamily(g)];
  const nx = norm('tp', g.tp) * 0.6 + norm('stop', g.stop) * 0.4 - 0.5;
  const ny = norm('stop', g.stop) * 0.5 + norm('tp', g.tp) * 0.5 - 0.5;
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
  // 进化出更好的就换：领头适应度超过冠军 0.2% 以上，模拟盘就跟新的领头走
  // 实盘盈亏也参与（郝爷 2026-12-02 定）：冠军的适应度 = 回测适应度 + 上位以来的实盘盈亏；
  // 亏了适应度就变小，更容易被更好的换掉；赚了就变大，更难被换掉
  const leader = st.evo.leader;
  const effChampFit = (st.paper.champFit ?? -Infinity) + champLiveRet();
  if (leader && leader.fit > effChampFit + CHAMP_MARGIN) promote(leader, false);
  st.pending = null; // 新一代开始，旧的挂单作废（领头可能换了）
  st.deployed = false;
  const vol = volatility(S, S.n - 1) * 100;
  pushLog('扫描', 'ev', `第 ${rep.gen} 代 · ${rep.immigrants.length + rep.offspring.length} 个新配置`);
  saveEvo();
}

function deploy() {
  st.deployed = true;
  const rep = st.rep;
  const sh = st.shown;
  const label = sh ? (sh.name || ('g' + sh.id)) : STRATEGY_NAME;
  pushLog('持有', 'ev', `第 ${rep.gen} 代 · ${label} 守住领头`);
}

// 模拟盘当前净值（保证金 + 未实现盈亏），跟面板上显示的净值同一个数
function paperEquity() {
  const bot = st.paper.bot;
  if (!bot) return START_CASH;
  const price = livePrice || S.close[S.n - 1];
  return bot.equity(price);
}
// 冠军上位以来的实盘盈亏（相对它上位时的净值）：正数是赚、负数是亏
function champLiveRet() {
  const start = st.paper.champStartEquity;
  if (!start) return 0;
  return paperEquity() / start - 1;
}

// 冠军的适应度：拿基因在当前数据训练窗上回测一遍，跟进化领头的适应度一个口径
function genomeFit(genome) {
  return fitness(backtest(genome, S, st.evo.trainFrom, st.evo.split));
}

// 领头就是他设的策略（郝爷 2026-12-02 定：新开时领头是 v1；进化出更好的，模拟盘就跟更好的走）。
// 模拟盘跑的冠军基因；进化在后台从 v1 出发找更好的，找到就换。
function designatedLeader() {
  return { id: 'v1', name: STRATEGY_NAME, genome: DESIGNATED_GENOME, val: { ret: 0, maxDD: 0, trades: 0 } };
}
function promoteDesignated(silent) { promote(designatedLeader(), silent); }

function promote(leader, silent) {
  const prev = st.shown;
  st.shown = leader;
  // 冠军适应度跟上新领头：进化领头自带 fit，指定策略现算一遍
  st.paper.champFit = leader.fit !== undefined ? leader.fit : genomeFit(leader.genome);
  const label = leader.name || ('g' + leader.id);
  if (prev) st.geneFlash = { keys: GENES.filter((G) => G.int ? prev.genome[G.key] !== leader.genome[G.key] : Math.abs(prev.genome[G.key] - leader.genome[G.key]) > 1e-9).map((G) => G.key), t: st.t };
  const p = st.paper;
  if (!p.bot) { p.bot = new GridBot(leader.genome, START_CASH); p.champStartEquity = paperEquity(); }
  else if (!p.bot.inPos) { p.bot = swapBot(leader.genome); p.champStartEquity = paperEquity(); }
  else { p.queued = leader.genome; if (!silent) pushLog('排队', 'ev', `${label} 等持仓平掉再接手`); }
  if (!silent) {
    if (leader.name) pushLog('进化', 'ev', `指定策略 ${leader.name} 上位 · 模拟盘按指定策略跑`);
    else pushLog('进化', 'ev', `第 ${st.rep.gen} 代 · g${leader.id} 上位 · 样本外 ${pct(leader.val.ret)} · 回撤 ${(leader.val.maxDD * 100).toFixed(1)}%`);
  }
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
let running = !q.has('paused'), speed = 8, last = performance.now();

function update(dt) {
  st.t += dt;
  st.ct += dt;
  if (st.ct >= STAGE * 5 && !st.deployed) deploy();
  if (st.ct >= CYCLE) { if (!st.deployed) deploy(); st.ct -= CYCLE; if (st.ct >= CYCLE) st.ct = 0; startGeneration(); }
}



const PHASES = [[1, '扫描', '读行情'], [1, '扫描', '注入新想法'], [2, '繁殖', '杂交 + 变异'], [3, '测试', '给后代回测'], [3, '淘汰', '适应度低的被换掉'], [4, '部署', '领头进模拟网格']];

// 基因说明 + 进化循环线稿图（6 个环阶段对应 5 块板）

function render() {
  const evo = st.evo, rep = st.rep, ct = st.ct, stage = Math.min(5, Math.floor(ct / STAGE)), sp = (ct - stage * STAGE) / STAGE;
  const t = st.t;
  // header
  setStat('sGen', '#' + rep.gen);
  setStat('sTested', fmt(evo.tested));
  setText($('clock'), new Date().toLocaleTimeString('en-GB'));
  document.querySelector('.pill i').style.opacity = (0.35 + 0.65 * (0.5 + 0.5 * Math.cos(t * Math.PI * 2))).toFixed(2);
  setText($('lat'), liveState === 'live' ? `实时模拟盘 · ${lastTickTs ? hhmm(lastTickTs) : '--:--'}` : liveState === 'failed' ? '实时模拟盘 · 离线' : '实时模拟盘 · 连接中');
  D.drawLogo(cv.logo, t);
  // 淘汰率、幸存者、基因池的显示已删（郝爷 2026-12-02：不看了，让它自己跑），进化仍在后台跑，只是不显示。
  // 策略面板：策略 v1（机构日内短线，郝爷 2026-12-02 定）已配，显示它的进场条件和出场线；数字是基因，进化在后台调。
  const ph = PHASES[stage];
  setText($('phaseA'), `第 ${ph[0]} / 4 阶段 · ${ph[1]}`);
  setText($('phaseB'), ph[2]);
  const lg = st.shown ? st.shown.genome : (st.paper.bot ? st.paper.bot.g : null);
  if (lg && S.n > 1) {
    const rows = [
      ['开单频率', '5 分钟之内开几单都行 · 有形态用形态，没形态看最近一根的方向'],
      ['进场 · 连跌', `连跌 ${lg.nDrop} 根`],
      ['进场 · 跌幅', `跌够 ${(lg.dropPct * 100).toFixed(2)}%`],
      ['进场 · 放量', `跌那几根的量 ≥ ${lg.volRatio.toFixed(1)} 倍均量`],
      ['进场 · 刺破', `现价穿回跌幅低点 × ${(1 + lg.piercePct).toFixed(4)}`],
      ['出场 · 止盈', `取近的那个（结构目标位 / ${(lg.tp * 100).toFixed(2)}%）`],
      ['出场 · 止损', `结构低点（最多 ${(lg.stop * 100).toFixed(1)}%）`],
      ['出场 · 保本', `浮盈 ≥ ${(lg.be * 100).toFixed(2)}% 推保护`],
    ];
    setHTML($('factorList'), rows.map(([n, v]) => `<div class="frow"><span class="fname">${n}</span><span class="fw">${v}</span></div>`).join(''));
  }
  setText($('meshCount'), `第 ${rep.gen} 代 · 出生 ${fmt(evo.born)} · 杀掉 ${fmt(evo.killed)}`);
  renderPub();
  renderTrade();
}



// 公开数据（OKX 公开接口，不用 Key）：只在有这块显示的页面上写，独立 SETS 页没有这些元素，setText 会跳过，不报错
// 2026-12-02 郝爷说面板很卡、不实时跳：数字一变就闪一下金色，右上角带上次更新时间，一眼能看出来它在动。
function setPub(id, text) {
  const el = $(id); if (!el) return;
  if (el.textContent !== text) {
    el.textContent = text;
    const cell = el.parentElement;
    if (cell) { cell.classList.add('tick'); setTimeout(() => cell.classList.remove('tick'), 800); }
  }
}
function renderPub() {
  const now = Date.now();
  const online = pub.updatedAt > 0 && now - pub.updatedAt < 120000;
  const usd = (v) => v == null ? '—' : v >= 1e8 ? '$' + (v / 1e8).toFixed(2) + '亿' : v >= 1e4 ? '$' + (v / 1e4).toFixed(1) + '万' : '$' + fmt(Math.round(v));
  const vol = (v) => v == null ? '—' : v >= 1e4 ? (v / 1e4).toFixed(1) + '万' : fmt(Math.round(v));
  const tm = pub.updatedAt > 0 ? ' · ' + new Date(pub.updatedAt).toTimeString().slice(0, 8) : '';
  setText($('pPubState'), pub.updatedAt === 0 ? (pub.startedAt > 0 && now - pub.startedAt > 30000 ? '公开数据 · 离线' : '公开数据 · 拉取中') : online ? '公开数据 · 在线' + tm : '公开数据 · 离线');
  setPub('pOi', usd(pub.oiUsd));
  setPub('pLs', pub.lsRatio == null ? '—' : pub.lsRatio.toFixed(2));
  setPub('pFund', pub.funding == null ? '—' : (pub.funding >= 0 ? '+' : '−') + Math.abs(pub.funding * 100).toFixed(3) + '%');
  setPub('pTaker', pub.takerBuy == null ? '—' : `买 ${vol(pub.takerBuy)} · 卖 ${vol(pub.takerSell)}`);
  setPub('pLiq', pub.liqLong == null ? '—' : `多 ${vol(pub.liqLong)} · 空 ${vol(pub.liqShort)}`);
  setPub('pBook', pub.bid == null || pub.ask == null ? '—' : `买一 ${money(pub.bid)} · 卖一 ${money(pub.ask)}`);
}



function renderTrade() {
  const p = st.paper, bot = p.bot, g = bot ? bot.g : null;
  const i = S.n - 1; // 最新一根（正在走的 K 线）
  const frac = clamp((Date.now() / 1000 - S.time[i]) / BAR_SEC, 0, 1); // 本根 K 线（5 分钟）真实进度
  let preview = null;
  let sigNow = null;
  if (bot && !bot.inPos) {
    const px = livePrice || S.close[i];
    sigNow = signal(g, S, Math.max(1, S.n - 2), liveArg(px));
    const dir = sigNow.dir || 1;
    preview = Array.from({ length: 1 }, (_, k) => ({ name: 'L' + (k + 1), price: px, usd: ORDER_USD, filled: false }));
  }
  const chartPrice = D.drawChart(cv.chart, { s: S, from: st.evo.valFrom, i, frac, bot, preview, marks: st.marks, empty: bot ? '' : '等第一个幸存者出现', live: livePrice || undefined });
  const price = livePrice || chartPrice;
  const o = S.open[i], c = price;
  setHTML($('ohlc'), `<em>${tapeTime(S.time[i])} UTC</em>  <em>开</em>${money(o)}  <em>收</em>${money(c)}  <em>涨跌</em>${pct(c / o - 1, 2)}  <em>量</em>${fmt(S.volume[i] * frac)} ${instId.split('-')[0]}`);
  setText($('chSym'), instId);
  if (!bot) { setText($('chCfg'), '还没有领头'); setText($('chState'), '空仓'); }
  else {
    const leaderLabel = st.shown && st.shown.name ? st.shown.name : ('领头 g' + (st.shown ? st.shown.id : '?'));
    setText($('chCfg'), `${leaderLabel} · 一把进 1 档 · 止盈 ${(g.tp * 100).toFixed(2)}% · ${LEV} 倍`);
    setText($('chState'), bot.inPos ? `持仓中 · ${DIR_LABEL[bot.side]} · 已成交 ${bot.levels.filter((L) => L.filled).length}/${bot.levels.length}` : '空仓 · 等下一根 K 线');
  }
  const eq = bot ? bot.equity(price) : START_CASH;
  setText($('cAvg'), bot && bot.inPos ? money(bot.avg) : '—');
  setText($('cTp'), bot && bot.inPos ? money(bot.tp) : '—');
  setText($('cPos'), bot && bot.inPos ? money(bot.cost) : '$0');
  const unr = bot && bot.inPos ? bot.qty * price - bot.cost : 0;
  const u = $('cUnr'); setText(u, (unr >= 0 ? '+$' : '−$') + Math.abs(unr).toFixed(2)); if (u) u.style.color = unr > 0 ? D.C.royal : D.C.ink;
  const rl = $('cReal'); setText(rl, (p.realized >= 0 ? '+$' : '−$') + Math.abs(p.realized).toFixed(2)); if (rl) rl.style.color = p.realized >= 0 ? D.C.royal : D.C.ink;
  setText($('cEq'), money(eq));
  // order grid
  const rows = [];
  if (bot && bot.inPos) {
    const tpArrow = bot.side === 1 ? '↑' : '↓';
    rows.push(`<div class="grow2 tp"><span class="l">TP</span><span>${money(bot.tp)}</span><span>止盈</span><span class="s">${pct(bot.tp / price - 1, 2)} ${tpArrow}</span></div>`);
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
  setText(badge, bot && bot.inPos ? '已挂好' : '待触发'); if (badge) badge.classList.toggle('off', !(bot && bot.inPos));
  if (bot && !bot.inPos) {
    const sg = sigNow || signal(g, S, Math.max(1, S.n - 2), liveArg(price)); // 信号看刚收完那根，本根收完就开
    setHTML($('sig'), `信号 <b>${sg.dir ? DIR_LABEL[sg.dir] : '—'}${sg.ok ? ' · 强信号' : ' · 弱信号'}</b> · z ${sg.z.toFixed(2)} · 需要 ${sg.need} · 本根收完挂单`);
  } else if (bot) {
    const mins = bot.openedTs ? Math.max(0, Math.round((Date.now() / 1000 - bot.openedTs) / 60)) : 0;
    setHTML($('sig'), `交易中 <b>${DIR_LABEL[bot.side]} · 已跑 ${mins} 分钟</b>`);
  }
  else setHTML($('sig'), '');
  setHTML($('log'), st.log.slice(-6).map((e) => `<div class="${st.t - e.t < 0.8 ? 'new' : ''}"><b class="${e.cls}">${e.k}</b>${tapeTime(e.time)} <span>${e.txt}</span></div>`).join(''));
}

function frame(now) {
  const dt = Math.min(0.5, (now - last) / 1000); last = now;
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
document.querySelectorAll('[data-speed]').forEach((b) => { b.onclick = () => setSpeed(+b.dataset.speed); });
$('bSeed').onclick = () => restart(clamp(Math.round(+$('seed').value) || 1, 1, 999999));
$('bRand').onclick = () => restart(1 + Math.floor(Math.random() * 999999));
$('seed').onkeydown = (e) => { if (e.key === 'Enter') $('bSeed').click(); };
document.querySelectorAll('[data-coin]').forEach((b) => { b.onclick = () => switchCoin(b.dataset.coin); });
$('bCoinGo').onclick = () => switchCoin($('coinCustom').value);
$('coinCustom').onkeydown = (e) => { if (e.key === 'Enter') switchCoin($('coinCustom').value); };
addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT') return;
  if (e.key === ' ') { e.preventDefault(); setRunning(!running); }
  else if (e.key === 'ArrowRight') step();
  else if (e.key === 'Escape') st.inspect = null;
  else if ('1234'.includes(e.key)) setSpeed([1, 2, 4, 8][+e.key - 1]);
});


$('sym').textContent = instId;
setSpeed(speed);
setRunning(running);
restart(clamp(parseInt(q.get('seed'), 10) || 2026, 1, 999999), clamp(parseInt(q.get('warm'), 10) || 0, 0, 500));
syncCoinButtons();
updateMeta();
requestAnimationFrame(frame);
// 实时数据：先拉历史，再开 WS；拉不到就用自带的历史 K 线，页面不坏
bootLive().catch(() => { liveState = 'failed'; updateMeta(); });
// 公开数据：持仓量/多空比/资金费率/主动买卖量/爆仓单/盘口，不用 Key
startPub(instId);
// WS 不通时（比如有的网络拦 WS），用 REST 轮询兜底：5 秒拉一次价和最新逐笔成交，60 秒拉一次最新 K 线
setInterval(() => {
  if (liveState === 'live' || document.hidden) return;
  const pollInst = instId;
  fetchTicker(instId).then((px) => { if (px && pollInst === instId) { livePrice = px; lastTickTs = Date.now(); onTick(px); updateMeta(); } }).catch(() => {});
  fetchLatestTrades(instId).then((list) => { if (pollInst === instId) for (const t of list) ingestTrade(t); }).catch(() => {});
}, 5000);
setInterval(() => {
  if (liveState === 'live' || document.hidden) return;
  const pollInst = instId;
  fetchLatestCandles(instId).then((rows) => {
    if (!rows || !rows.length || pollInst !== instId) return;
    for (const c of rows) ingestCandle(c);
  }).catch(() => {});
  fetchLatestCandles(instId, '1m').then((rows) => { if (pollInst === instId) for (const c of rows) ingestSmall('1m', c); }).catch(() => {});
}, 60000);
// 兜底：WS 活着但 K 线不来（或 WS 刚断）也不让开仓停摆。墙上时钟每 30 秒看一次：当前 5 分钟窗口已经超过最后一根 K 线，说明上一根收完了，拉最新 K 线来收线开仓。WS 正常时这段基本不触发（WS 会先推过来）。
setInterval(() => {
  if (document.hidden) return;
  const last = candles[candles.length - 1];
  if (!last) return;
  const nowSec = Math.floor(Date.now() / 1000);
  const curT = Math.floor(nowSec / 300) * 300;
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
  ingestCandle, pub, liveData, // pub：公开数据最新值（只读调试用，测试时可直接写值验显示）；liveData：1 分钟 / 5 分钟线 + 逐笔成交，供系统读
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
    ev.forEach((e) => { e.t = ts; st.marks.push(e); pushLog('买入', '', `${e.level} 成交 @ ${money(e.price)}`, i); });
    savePaper();
    return true;
  },
};
