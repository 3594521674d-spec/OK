// SETS MACHINE controller: runs the evolution, animates each generation stage by stage,
// and paper-trades the current leader on the out-of-sample part of the tape.

import { CANDLES, META } from './data/candles.js?v=20261202bo';
import { fetchHistory, connectLive, fetchTicker, fetchLatestCandles, loadSmallHistory, liveData, fetchLatestTrades, ingestSmall, ingestTrade, fetchPubHistory, alignPubHistory } from './data/live.js?v=20261202bo';
import { pub, startPub } from './data/pub.js?v=20261202bo';
import { makeSeries, volatility } from './engine/series.js?v=20261202bo';
import { GridBot, signal, familySignals, FAMILIES, DIR_LABEL, LEV, BAR_SEC, ORDER_USD, dominantFamily, STRATEGY_NAME, backtest } from './engine/bot.js?v=20261202bo';
import { Evolution, GENES, fitness, mutate, randomGenome } from './engine/evolution.js?v=20261202bo';
import * as D from './ui/draw.js?v=20261202bo';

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

const STAGE = 0.8, CYCLE = STAGE * 6, START_CASH = 10; // 模拟盘总共就 10 美金（郝爷 2026-12-02 定：启动资金），只用来测策略、按比例算盈亏；实盘他自己定用多少，策略不跟着钱数变
const PAPER_SLOTS = 5; // 5 个仓，5 个不同的策略（前 5 名），不是同一个策略
const SLOT_CASH = START_CASH / PAPER_SLOTS; // 每个槽位 2 美金，只是测试起步；盈亏按比例算，实盘他自己定金额
const CHAMP_MARGIN = 0; // 冠军换人的门槛：0，好一点就换，一直往上提（郝爷 2026-12-02：新策略比旧的好就该换，才 0.2% 是什么门槛）
const WINDOW = 200; // 实时窗口：最近 200 根 5 分钟 K 线（约 17 小时），新 K 线来了就丢最老的那根
const PAPER_STORE = 'sets:paper-live-v9'; // 模拟盘状态（按币种存本机）；v9：v8 账户显示 $10,000 是坏状态（每槽 $2000），作废，从 $10 重开
const EVO_STORE = 'sets:evo-v2'; // 进化状态（按币种+种子存本机），切后台/重载后接着跑，不从头来；v2：策略清掉了，旧基因组作废
const GI = Object.fromEntries(GENES.map((G) => [G.key, G]));
const norm = (key, v) => (v - GI[key].min) / (GI[key].max - GI[key].min);

// 实时数据：窗口是活的，S 跟着重建；Evolution 只换 series，不动种群
let pubHist = null; // 公开数据历史（资金费率/多空比/主动买卖），和 K 线对齐后挂在 S 上，回测也能用
function rebuildSeries() {
  S = makeSeries(candles);
  if (pubHist) {
    const a = alignPubHistory(candles, pubHist);
    S.funding = a.funding; S.lsRatio = a.lsRatio; S.takerBuy = a.takerBuy; S.takerSell = a.takerSell; S.topLsPos = a.topLsPos;
  }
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
const COINS = ['SOXL-USDT-SWAP']; // 只做半导体 SOXL（郝爷 2026-12-02：其他两个币删了，只做半导体）
let instId = localStorage.getItem('sets:instId') || 'SOXL-USDT-SWAP';
if (!COINS.includes(instId)) { instId = 'SOXL-USDT-SWAP'; localStorage.setItem('sets:instId', instId); }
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
    // 公开数据历史也拉进来（资金费率/多空比/主动买卖），和 K 线对齐后挂在 S 上，回测也能用
    fetchPubHistory(bootInst, WINDOW).then((h) => { if (bootInst !== instId) return; pubHist = h; rebuildSeries(); }).catch(() => {});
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

// 上一根 K 线刚收完：仓位不按时间平，只等止盈止损自然触发（郝爷 2026-12-02）；每个槽位按各自策略的信号挂新单。
// 5 个槽位 5 个不同策略，各跑各的仓。
function onBarClose() {
  const p = st.paper;
  const ni = S.n - 1; // 新 K 线（正在走）
  const j = S.n - 2;  // 刚收完那根
  if (j < 1) return;
  for (let k = 0; k < PAPER_SLOTS; k++) {
    const bot = p.bots[k];
    if (!bot || bot.inPos) continue;
    const sig = signal(bot.g, S, j, liveArg(S.open[ni]));
    if (sig.dir === 0) continue;
    const g = bot.g;
    const entryPx = S.open[ni];
    const pctTp = sig.dir === 1 ? entryPx * (1 + g.tp) : entryPx * (1 - g.tp);
    const tpPx = sig.tpPx > 0 && ((sig.dir === 1 && sig.tpPx > entryPx) || (sig.dir === -1 && sig.tpPx < entryPx))
      ? (sig.dir === 1 ? Math.min(sig.tpPx, pctTp) : Math.max(sig.tpPx, pctTp)) : pctTp;
    const slPx = sig.stopPx > 0
      ? (sig.dir === 1 ? Math.max(sig.stopPx, entryPx * (1 - g.stop)) : Math.min(sig.stopPx, entryPx * (1 + g.stop)))
      : (sig.dir === 1 ? entryPx * (1 - g.stop) : entryPx * (1 + g.stop));
    p.pendings[k] = { dir: sig.dir, entryPx, tpPx, slPx, barIdx: ni, createdTs: S.time[ni] };
    pushLog('预测', '', `槽位 ${k + 1} · ${DIR_LABEL[sig.dir]} 挂单 @ ${money(entryPx)} · 止盈 ${money(tpPx)} · 止损 ${money(slPx)}`, ni);
  }
  savePaper();
}

// 实时数据给信号用：现价 + 主动买卖量；没拉到就只给现价，信号里用成交量顶。
function liveArg(px) {
  return { px, takerBuy: pub.takerBuy, takerSell: pub.takerSell, funding: pub.funding, lsRatio: pub.lsRatio, topLsPos: pub.topLsPos, oi: pub.oi, liqLong: pub.liqLong, liqShort: pub.liqShort, depth: pub.depth };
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

// 实时价跳动：5 个槽位各跑各的。挂单先触发（价格到了入场价才进场），持仓才处理，强平/止盈/止损碰到就实时平仓，满 5 分钟也按市价平。
function onTick(px) {
  const p = st.paper;
  for (let k = 0; k < PAPER_SLOTS; k++) tickSlot(k, px);
  savePaper();
}
function tickSlot(k, px) {
  const p = st.paper, bot = p.bots[k];
  if (!bot) return;
  // 信号不实时跳：每 5 分钟一个窗口，在窗口快走完前 1 秒预测后边五分钟的方向。
  if (!bot.inPos) {
    const nowMs = Date.now();
    const winLen = 300000; // 5 分钟
    const nextWinKey = Math.floor(nowMs / winLen) + 1; // 下一个窗口
    const msToNext = nextWinKey * winLen - nowMs; // 离下一个窗口边界还剩多少毫秒
    if (msToNext <= 1000 && p._lastPredWin[k] !== nextWinKey) {
      p._lastPredWin[k] = nextWinKey;
      const sigLive = signal(bot.g, S, Math.max(1, S.n - 1), liveArg(px));
      if (sigLive.dir === 0) { p.pendings[k] = null; }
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
        p.pendings[k] = {
          dir: sigLive.dir,
          entryPx: entryLive,
          tpPx: tpLive,
          slPx: slLive,
          barIdx: jLive,
          createdTs: Math.floor(Date.now() / 1000),
        };
        pushLog('预测', '', `槽位 ${k + 1} · ${DIR_LABEL[sigLive.dir]} 挂单 @ ${money(entryLive)} · 止盈 ${money(p.pendings[k].tpPx)} · 止损 ${money(p.pendings[k].slPx)}`, jLive);
      }
    }
  }
  // 不等收线：每跳价都看一次信号，条件一到就挂单，下一跳就进场。
  if (!bot.inPos && !p.pendings[k]) {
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
      p.pendings[k] = { dir: sigTick.dir, entryPx: entryTick, tpPx: tpTick, slPx: slTick, barIdx: S.n - 1, createdTs: Math.floor(Date.now() / 1000) };
      pushLog('预测', '', `槽位 ${k + 1} · ${DIR_LABEL[sigTick.dir]} 挂单 @ ${money(entryTick)} · 止盈 ${money(tpTick)} · 止损 ${money(slTick)}`, S.n - 1);
    }
  }
  // 挂单触发：价格到了入场价才进场（限价单：做多价 <= 入场价，做空价 >= 入场价，带 0.05% 容差）
  if (!bot.inPos && p.pendings[k]) {
    const pd = p.pendings[k];
    const hit = (pd.dir === 1 && px <= pd.entryPx * 1.0005) || (pd.dir === -1 && px >= pd.entryPx * 0.9995);
    if (hit) {
      const i = S.n - 1, ts = candles[candles.length - 1][0];
      const ev = bot.openLive(pd.entryPx, Math.floor(Date.now() / 1000), i, [], pd.dir, { stopPx: pd.slPx, tpPx: pd.tpPx });
      p.pendings[k] = null;
      for (const e of ev) {
        e.t = ts;
        st.marks.push(e);
        if (e.type === 'BUY') pushLog('入场', '', `槽位 ${k + 1} · ${DIR_LABEL[e.side]} ${e.level} @ ${money(e.price)}`, i);
      }
      if (st.marks.length > 60) st.marks = st.marks.slice(-60);
    }
  }
  if (!bot.inPos) return;
  const i = S.n - 1, ts = candles[candles.length - 1][0];
  const ev = bot.tickLive(px, ts, i, []);
  if (!ev.length) return;
  for (const e of ev) {
    e.t = ts;
    st.marks.push(e);
    if (e.type === 'BUY') {
      p.lastFillAt = Date.now(); p.lastFillLevel = e.level;
      pushLog('买入', '', `槽位 ${k + 1} · ${e.level} 成交 @ ${money(e.price)}`, i);
    }
  }
  logCloseEvents(p, ev.filter((e) => e.type !== 'BUY'), i);
  if (st.marks.length > 60) st.marks = st.marks.slice(-60);
  if (!bot.inPos && p.queued[k]) { p.bots[k] = swapBot(p.queued[k], k); p.queued[k] = null; p.slotStartEq[k] = slotEquity(k); pushLog('换帅', 'ev', `槽位 ${k + 1} · 排队的领头接手`, i); }
}

// 模拟盘状态按币种存本机，关了页面再打开接着跑。
function loadPaperMap() {
  try { return JSON.parse(localStorage.getItem(PAPER_STORE) || '{}') || {}; } catch (e) { return {}; }
}
const sameGenome = (a, b) => a && b && GENES.every((G) => a[G.key] === b[G.key]);
function savePaper() {
  const p = st && st.paper;
  if (!p || !p.bots || !p.bots.some((b) => b)) return;
  const m = loadPaperMap();
  const price = livePrice || (candles.length ? candles[candles.length - 1][4] : 0);
  m[instId] = {
    bots: p.bots.map((bot) => bot ? {
      genome: bot.g, leaderId: null,
      cash: bot.cash, qty: bot.qty, side: bot.side, cost: bot.cost,
      levels: bot.levels.map((L) => ({ name: L.name, price: L.price, usd: L.usd, filled: L.filled, t: L.t, fillPrice: L.fillPrice || 0 })),
      tp: bot.tp, stop: bot.stop, openedAt: bot.openedAt, openedTs: bot.openedTs || 0,
      trades: (bot.trades || []).slice(-50),
    } : null),
    realized: p.realized || 0,
    slotFit: p.slotFit, slotStartEq: p.slotStartEq,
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
  if (!s || !s.bots || !s.bots.some((b) => b && b.genome)) return false;
  // 旧版 1 万美金账户的存档不要了，10 美金新账户重新开始
  const totalCash = s.bots.reduce((a, b) => a + (b ? (b.cash || 0) : 0), 0);
  if (totalCash > 100) return false;
  const ref = livePrice || (candles.length ? candles[candles.length - 1][4] : 0);
  st.paper.bots = s.bots.map((sb) => {
    if (!sb || !sb.genome) return null;
    const bot = new GridBot(sb.genome, sb.cash);
    bot.start = SLOT_CASH;
    bot.cash = sb.cash; bot.qty = sb.qty; bot.side = sb.side || 0; bot.cost = sb.cost;
    bot.openNotional = bot.cost;
    bot.levels = (sb.levels || []).map((L) => ({ ...L }));
    bot.tp = sb.tp || 0; bot.stop = sb.stop || 0; bot.openedAt = sb.openedAt; bot.openedTs = sb.openedTs || 0;
    bot.trades = (sb.trades || []).slice(-50);
    bot.peak = Math.max(bot.cash + bot.qty * ref, sb.cash);
    return bot;
  });
  st.paper.realized = s.realized || 0;
  if (Array.isArray(s.slotFit)) st.paper.slotFit = s.slotFit;
  if (Array.isArray(s.slotStartEq)) st.paper.slotStartEq = s.slotStartEq;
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
    paper: { bots: Array(PAPER_SLOTS).fill(null), pendings: Array(PAPER_SLOTS).fill(null), queued: Array(PAPER_SLOTS).fill(null), slotFit: Array(PAPER_SLOTS).fill(undefined), slotStartEq: Array(PAPER_SLOTS).fill(0), realized: 0, lastFillAt: 0, lastFillLevel: '', _lastPredWin: Array(PAPER_SLOTS).fill(0) },
    log: [], marks: [], inspect: null, hover: null, P: new Map(), geneSel: null,
  };
  // 气泡不再显示进化种群，改成 5 个实时槽位（由 syncSlotNodes 建）
  rankNodes(); buildEdges();
  const hadBot = restorePaper(); // 本机有模拟盘状态就接着跑（持仓、盈亏都在）
  saveEvo(); // 进化状态也存本机，切后台回来接着跑
  if (hadBot) {
    // 接着跑：5 个槽位各跑各的基因；适应度和实盘起点用存的，没有就现算
    for (let k = 0; k < PAPER_SLOTS; k++) {
      const bot = st.paper.bots[k];
      if (!bot) continue;
      if (st.paper.slotFit[k] === undefined) st.paper.slotFit[k] = 0;
      if (!st.paper.slotStartEq[k]) st.paper.slotStartEq[k] = slotEquity(k);
    }
    const b0 = st.paper.bots[0];
    st.shown = b0 ? { id: 'saved', name: null, genome: b0.g, val: { ret: 0, maxDD: 0, trades: 0 } } : null;
  } else {
    seedSlots(true); // 新开：1 号槽位就是他设的策略 v1，其余 4 个是进化前 4 名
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
  // 气泡只显示 5 个实时槽位（郝爷 2026-12-02：不要回测，进化停了，气泡改成实时槽位）。
  // 按实时盈亏排：最赚钱的气泡最大，带光圈。
  const rets = [];
  for (let k = 0; k < PAPER_SLOTS; k++) {
    const bot = st.paper.bots[k];
    if (!bot) continue;
    rets.push({ k, ret: slotLiveRet(k) });
  }
  rets.sort((a, b) => b.ret - a.ret);
  rets.forEach((s, rank) => {
    const n = st.nodes.get(1000 + s.k); if (!n) return;
    n.r = 2.6 + 8 * Math.pow(1 - rank / rets.length, 2.5); n.halo = rank === 0;
  });
}

// 5 个槽位各一个气泡：id 1000+k，基因就是槽位正在跑的基因
function syncSlotNodes() {
  for (let k = 0; k < PAPER_SLOTS; k++) {
    const bot = st.paper.bots[k];
    if (!bot) continue;
    const id = 1000 + k;
    const n = st.nodes.get(id);
    if (!n || JSON.stringify(n.ind.genome) !== JSON.stringify(bot.g)) {
      // 新槽位或基因换了：重建气泡
      if (n) st.nodes.delete(id);
      addNode({ id, genome: bot.g }, -1);
    }
  }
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
  // 不再跑回测进化（郝爷 2026-12-02：不要回测，直接实时模拟盘升级）。气泡改成 5 个实时槽位。
  st.rep = { gen: (st.rep ? st.rep.gen + 1 : 1), immigrants: [], offspring: [], died: [] };
  st.lineage = [];
  syncSlotNodes();
  rankNodes(); buildEdges();
  // 5 个槽位只按实时模拟盘盈亏换人
  refreshSlots();
  syncSlotNodes();
  rankNodes(); buildEdges();
  // 全死光了自动恢复：5 个槽位都没钱了，从 $10 重开
  if (paperEquity() <= 0) {
    seedSlots(true);
    pushLog('进化', 'ev', '5 个槽位全亏完了，自动从 $10 重开');
  }
  st.pending = null;
  st.deployed = false;
  const vol = volatility(S, S.n - 1) * 100;
  pushLog('扫描', 'ev', `第 ${st.rep.gen} 代 · 实时模拟盘升级`);
  saveEvo();
}

function deploy() {
  st.deployed = true;
  const rep = st.rep;
  const sh = st.shown;
  const label = sh ? (sh.name || ('g' + sh.id)) : STRATEGY_NAME;
  pushLog('持有', 'ev', `第 ${rep.gen} 代 · ${label} 守住领头`);
}

// 模拟盘当前总净值（5 个槽位保证金 + 未实现盈亏之和），跟面板上显示的净值同一个数
function paperEquity() {
  const p = st.paper;
  if (!p || !p.bots || !p.bots.some((b) => b)) return START_CASH;
  const price = livePrice || S.close[S.n - 1];
  return p.bots.reduce((a, b) => a + (b ? b.equity(price) : 0), 0);
}
// 某个槽位当前净值
function slotEquity(k) {
  const bot = st.paper.bots[k];
  if (!bot) return SLOT_CASH;
  const price = livePrice || S.close[S.n - 1];
  return bot.equity(price);
}
// 某个槽位上位以来的实盘盈亏（相对它上位时的净值）：正数是赚、负数是亏
function slotLiveRet(k) {
  const start = st.paper.slotStartEq[k];
  if (!start) return 0;
  return slotEquity(k) / start - 1;
}

// 某个槽位的适应度：拿基因在当前数据训练窗上回测一遍，跟进化领头的适应度一个口径。
// 每个槽位测不同的时间段（郝爷 2026-12-02：时间在变，数据那么多，用同一根线测没用）。
// 窗口长度一样（适应度可比），起点按槽位错开 15 根：1 号 0-140，2 号 15-155，3 号 30-170，4 号 45-185，5 号 60-200。
function genomeFit(genome, slotIdx) {
  const off = (slotIdx || 0) * 15;
  const from = Math.min(st.evo.trainFrom + off, Math.max(0, S.n - 140));
  const to = Math.min(st.evo.split + off, S.n);
  return fitness(backtest(genome, S, from, to));
}

// 前 5 名基因（按适应度排），但必须彼此不一样（郝爷 2026-12-02：进化出来的策略肯定都像一个，
// 只按适应度取前 5 名，5 个全是克隆）。所以选的时候强制多样性：跟已选的差得够大才要，差得不够就跳过，
// 实在选不满 5 个再按适应度补齐。1 号槽位固定是他设的策略 v1。
function genomeDiff(a, b) {
  let sum = 0;
  for (const G of GENES) {
    const range = G.max - G.min;
    sum += Math.abs((a[G.key] ?? 0) - (b[G.key] ?? 0)) / range;
  }
  return sum / GENES.length;
}
function topGenomes() {
  const pop = [...st.evo.pop].sort((a, b) => b.fit - a.fit);
  const selected = [];
  for (const ind of pop) {
    if (selected.length >= PAPER_SLOTS) break;
    if (selected.every((s) => genomeDiff(ind.genome, s.genome) > 0.02)) selected.push(ind);
  }
  for (const ind of pop) {
    if (selected.length >= PAPER_SLOTS) break;
    if (!selected.includes(ind)) selected.push(ind);
  }
  return selected.slice(0, PAPER_SLOTS);
}
// 新开 5 个槽位：5 个基因从最低到最高均匀拉开（郝爷 2026-12-02：平仓有了但不升级，
// 因为 5 个仓基因一模一样、盈亏分不开，最好的和最差的差不到 0.2% 就不换槽位、不变异；
// 必须 5 个不一样，盈亏得分开，进化才能选出最好的往上走）。
// 不再从回测前 5 名里取（郝爷 2026-12-02：不要回测，直接实时模拟盘升级）。
function seedSlots(silent) {
  const p = st.paper;
  const list = [];
  for (let k = 0; k < PAPER_SLOTS; k++) {
    const g = {};
    for (const G of GENES) {
      const v = G.min + (G.max - G.min) * (k / (PAPER_SLOTS - 1));
      g[G.key] = G.int ? Math.round(v) : v;
    }
    list.push({ id: 'spr' + k, name: STRATEGY_NAME + '拉开' + (k + 1), genome: g, fit: 0 });
  }
  for (let k = 0; k < PAPER_SLOTS; k++) {
    const g = list[k];
    if (!g) break;
    p.bots[k] = new GridBot(g.genome, SLOT_CASH);
    p.slotFit[k] = 0;
    p.slotStartEq[k] = SLOT_CASH;
  }
  st.shown = { id: 'spr0', name: STRATEGY_NAME + '拉开1', genome: { ...list[0].genome }, val: { ret: 0, maxDD: 0, trades: 0 } };
  if (!silent) pushLog('进化', 'ev', '5 个槽位开跑：基因从最低拉到最高，盈亏分开才能选');
  savePaper();
}
// 每代完了刷新 5 个槽位：只看实时模拟盘的盈亏（郝爷 2026-12-02：不要回测，直接实时模拟盘升级）。
// 找到实时最赚钱的槽位，把最亏的槽位换成它的变异版；亏的才换，赚的不动。
function refreshSlots() {
  const p = st.paper;
  // 各槽位实时盈亏
  const rets = [];
  for (let k = 0; k < PAPER_SLOTS; k++) {
    if (!p.bots[k]) continue;
    rets.push({ k, ret: slotLiveRet(k) });
  }
  if (rets.length < 2) return;
  rets.sort((a, b) => b.ret - a.ret);
  const best = rets[0], worst = rets[rets.length - 1];
  // 老规则（最差的亏钱、最好的赚钱才换）是死局：一模一样的槽位没差距，永远不换、永远不进化（郝爷 2026-12-02：为什么不触发）。
  // 新规则：有差距就换成最好的变异版；没差距、一模一样就换成随机基因，打破死局，反正都要进化。
  const gap = best.ret - worst.ret;
  const child = gap > CHAMP_MARGIN
    ? mutate(st.paper.bots[best.k].g, Math.random).genome
    : randomGenome(Math.random);
  const bot = p.bots[worst.k];
  if (!bot) return;
  if (!bot.inPos) {
    p.bots[worst.k] = swapBot(child, worst.k);
    p.slotStartEq[worst.k] = slotEquity(worst.k);
    pushLog('进化', 'ev', `槽位 ${worst.k + 1} · 亏 ${(worst.ret * 100).toFixed(1)}% 换成 ${best.k + 1} 号变异版`);
  } else {
    p.queued[worst.k] = child;
    pushLog('排队', 'ev', `槽位 ${worst.k + 1} · 等持仓平掉再换成 ${best.k + 1} 号变异版`);
  }
  savePaper();
}


function swapBot(genome, k) {
  const old = st.paper.bots[k];
  const b = new GridBot(genome, old ? old.cash : SLOT_CASH);
  b.start = SLOT_CASH;
  if (old) { b.peak = Math.max(b.peak, old.peak); b.trades = old.trades.slice(-50); } // 已平仓记录带过去，别丢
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
  setText($('clock'), new Date().toLocaleTimeString('en-GB'));
  document.querySelector('.pill i').style.opacity = (0.35 + 0.65 * (0.5 + 0.5 * Math.cos(t * Math.PI * 2))).toFixed(2);
  setText($('lat'), liveState === 'live' ? `实时模拟盘 · ${lastTickTs ? hhmm(lastTickTs) : '--:--'}` : liveState === 'failed' ? '实时模拟盘 · 离线' : '实时模拟盘 · 连接中');
  D.drawLogo(cv.logo, t);
  // 淘汰率、幸存者、基因池的显示已删（郝爷 2026-12-02：不看了，让它自己跑），进化仍在后台跑，只是不显示。
  // 策略面板：策略 v1（机构日内短线，郝爷 2026-12-02 定）已配，显示它的进场条件和出场线；数字是基因，进化在后台调。
  const ph = PHASES[stage];
  setText($('phaseA'), `第 ${ph[0]} / 4 阶段 · ${ph[1]}`);
  setText($('phaseB'), ph[2]);
  const lg = st.shown ? st.shown.genome : (st.paper.bots[0] ? st.paper.bots[0].g : null);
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
  setPub('pBook', pub.bid == null || pub.ask == null ? '—' : `买一 \$${pub.bid.toLocaleString('en-US', {minimumFractionDigits: 1, maximumFractionDigits: 1})} · 卖一 \$${pub.ask.toLocaleString('en-US', {minimumFractionDigits: 1, maximumFractionDigits: 1})}`);
}



function renderTrade() {
  const p = st.paper, bots = p.bots || [], bot = bots[0] || null, g = bot ? bot.g : null;
  const openBots = bots.filter((b) => b && b.inPos);
  const first = openBots[0] || null;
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
    setText($('chCfg'), `${leaderLabel} · 5 个槽位 · ${LEV} 倍`);
    setText($('chState'), openBots.length ? `持仓 ${openBots.length}/5 · ${openBots.map((b) => DIR_LABEL[b.side]).join(' ')}` : '空仓 · 等下一根 K 线');
  }
  const eq = paperEquity();
  setText($('cAvg'), first ? money(first.avg) : '—');
  setText($('cTp'), first ? money(first.tp) : '—');
  const totalCost = openBots.reduce((a, b) => a + b.cost, 0);
  setText($('cPos'), openBots.length ? money(totalCost) : '$0');
  // 未实现盈亏：5 个槽位加起来，用 bot.unreal（带方向，做空也算对；以前直接 qty*price-cost，做空符号反了）
  const unr = bots.reduce((a, b) => a + (b ? b.unreal(price) : 0), 0);
  const u = $('cUnr'); setText(u, (unr >= 0 ? '+$' : '−$') + Math.abs(unr).toFixed(2)); if (u) u.style.color = unr > 0 ? D.C.royal : D.C.ink;
  const rl = $('cReal'); setText(rl, (p.realized >= 0 ? '+$' : '−$') + Math.abs(p.realized).toFixed(2)); if (rl) rl.style.color = p.realized >= 0 ? D.C.royal : D.C.ink;
  setText($('cEq'), money(eq));
  // order grid：每个持仓各一行（止盈/止损），再加第一个持仓的档位
  const rows = [];
  openBots.forEach((b) => {
    const k = bots.indexOf(b);
    const tpArrow = b.side === 1 ? '↑' : '↓';
    rows.push(`<div class="grow2 tp"><span class="l">仓${k + 1}</span><span>${money(b.tp)}</span><span>止盈 ${DIR_LABEL[b.side]}</span><span class="s">${pct(b.tp / price - 1, 2)} ${tpArrow}</span></div>`);
    rows.push(`<div class="grow2 ghost"><span class="l">仓${k + 1}</span><span>${money(b.stop)}</span><span>止损</span><span class="s">${pct(b.stop / price - 1, 2)}</span></div>`);
  });
  if (!openBots.length && preview) {
    preview.forEach((L) => rows.push(`<div class="grow2 ghost"><span class="l">${L.name}</span><span>${money(L.price)}</span><span>$${fmt(L.usd)}</span><span class="s">预览</span></div>`));
  }
  setHTML($('grows'), rows.join(''));
  const badge = $('gridBadge');
  setText(badge, openBots.length ? `持仓 ${openBots.length}/5` : '待触发'); if (badge) badge.classList.toggle('off', !openBots.length);
  if (!openBots.length && bot) {
    const sg = sigNow || signal(g, S, Math.max(1, S.n - 2), liveArg(price)); // 信号看刚收完那根，本根收完就开
    setHTML($('sig'), `信号 <b>${sg.dir ? DIR_LABEL[sg.dir] : '—'}${sg.ok ? ' · 强信号' : ' · 弱信号'}</b> · z ${sg.z.toFixed(2)} · 需要 ${sg.need} · 本根收完挂单`);
  } else if (first) {
    const mins = first.openedTs ? Math.max(0, Math.round((Date.now() / 1000 - first.openedTs) / 60)) : 0;
    setHTML($('sig'), `交易中 <b>${openBots.map((b) => DIR_LABEL[b.side]).join(' ')} · 已跑 ${mins} 分钟</b>`);
  }
  else setHTML($('sig'), '');
  setHTML($('log'), st.log.slice(-6).map((e) => `<div class="${st.t - e.t < 0.8 ? 'new' : ''}"><b class="${e.cls}">${e.k}</b>${tapeTime(e.time)} <span>${e.txt}</span></div>`).join(''));
}

function frame(now) {
  try {
    const dt = Math.min(0.5, (now - last) / 1000); last = now;
    if (seriesDirty) rebuildSeries();
    if (running) update(dt * speed);
    render();
  } catch (e) {
    // 页面报错直接显示出来，别静默冻住（2026-12-02 调试用）
    const el = $('log');
    if (el) el.innerHTML = `<div style="color:#f66">JS错误: ${String(e && e.message || e).slice(0, 200)}<br>${String(e && e.stack || '').slice(0, 300)}</div>` + el.innerHTML;
    console.error(e);
  }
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
    const p = st.paper, bot = p.bots[0];
    const px = livePrice || (S.n ? S.close[S.n - 1] : 0);
    if (!bot || bot.inPos || !px) return false;
    const g = { ...bot.g }; if (tp) g.tp = tp; if (stop) g.stop = stop;
    const b = new GridBot(g, bot.cash); b.start = SLOT_CASH; b.trades = bot.trades.slice(-50);
    p.bots[0] = b;
    const i = S.n - 1, ts = candles[candles.length - 1][0];
    const dir = side || (signal(g, S, Math.max(1, S.n - 2)).dir || 1);
    const ev = b.openLive(px, ts, i, [], dir);
    ev.forEach((e) => { e.t = ts; st.marks.push(e); pushLog('买入', '', `${e.level} 成交 @ ${money(e.price)}`, i); });
    savePaper();
    return true;
  },
};
