// SETS 接 OKX 真实数据：公开 REST 拉历史 + 公开 WS 推实时。
// 公开数据不用 Key 也能跑；填了自己的 OKX Key，REST 请求就带签名。
// 签名头名是 OKX 官方要的 OK-ACCESS-*（不是 OKX-ACCESS-*，OKX 不认那个）。
// 和策略终端同一条路：https://www.okx.com/api/v5 + wss://ws.okx.com:443/ws/v5/public。
// 注意：OKX 的 after 是往旧翻页（before 是往新翻），实测确认过。
// 5 分钟 K 线是 OKX 原生的档位（bar=5m），直接拉，不用合成。
// 20261202ax 起还拉 1 分钟 / 5 分钟 K 线和逐笔成交：系统要看的（拆开 K 线看
// 里面的成交量、空头被套后止损变市价买单），不上显示，等策略设进来再用。
const OKX_REST = 'https://www.okx.com/api/v5';
const OKX_WS = 'wss://ws.okx.com:443/ws/v5/public';

const KEY_STORE = 'sets:okx-key';
let lastSigned = 0; // 上一次带签名的请求成功的时间戳（0 = 还没有）

// Key 只存在本机 localStorage，从不进仓库、不打印、不发给 OKX 之外的地方。
export function loadOkxKey() {
  try {
    const raw = localStorage.getItem(KEY_STORE);
    if (!raw) return null;
    const k = JSON.parse(raw);
    if (!k || typeof k.key !== 'string' || typeof k.secret !== 'string' || typeof k.pass !== 'string') return null;
    return k.key && k.secret && k.pass ? k : null;
  } catch (e) { return null; }
}

export function saveOkxKey(k) {
  localStorage.setItem(KEY_STORE, JSON.stringify({ key: k.key || '', secret: k.secret || '', pass: k.pass || '' }));
}

export function clearOkxKey() {
  localStorage.removeItem(KEY_STORE);
}

function toRow(d) {
  return [Math.floor(+d[0] / 1000), +d[1], +d[2], +d[3], +d[4], +d[5]];
}

// 有 Key 就签，没 Key 就返回空头（公开调用）。GET 的 body 是空串。
async function signHeaders(method, path) {
  const k = loadOkxKey();
  if (!k) return {};
  const ts = new Date().toISOString(); // 带毫秒的 UTC ISO
  const enc = new TextEncoder();
  const keyData = await crypto.subtle.importKey('raw', enc.encode(k.secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', keyData, enc.encode(ts + method + path));
  const b64 = btoa(String.fromCharCode(...new Uint8Array(sig)));
  return {
    'OK-ACCESS-KEY': k.key,
    'OK-ACCESS-SIGN': b64,
    'OK-ACCESS-TIMESTAMP': ts,
    'OK-ACCESS-PASSPHRASE': k.pass,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// GET 一次，失败按 1 秒、2 秒退避，最多 3 轮；3 轮都失败就抛出去，由调用方兜底。
async function okxGet(path) {
  const delays = [1000, 2000];
  let lastErr = null;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      const headers = await signHeaders('GET', path);
      const r = await fetch(OKX_REST + path, { headers });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if (!j || j.code !== '0') throw new Error('OKX ' + (j && j.code ? j.code : 'no-code'));
      if (Object.keys(headers).length) lastSigned = Date.now();
      return j.data;
    } catch (e) {
      lastErr = e;
      if (attempt < delays.length) await sleep(delays[attempt]);
    }
  }
  throw lastErr;
}

// 上一次带签名的请求成功的时间（0 = 还没有）。给面板显示“Key 已接几点”用。
export function lastSignedAt() { return lastSigned; }

// 拉最近 target 根 K 线（最新在前翻页，回来倒成最旧在前）；bar 默认 5 分钟，
// 1 分钟 / 5 分钟也走同一个口，只换 bar 参数。
export async function fetchHistory(instId, target = 168, bar = '5m') {
  let rows = [];
  let after = null;
  while (rows.length < target) {
    const path = `/market/candles?instId=${instId}&bar=${bar}&limit=300${after ? '&after=' + after : ''}`;
    const data = await okxGet(path);
    if (!Array.isArray(data) || !data.length) break;
    rows = rows.concat(data);
    if (data.length < 300) break;
    after = data[data.length - 1][0];
  }
  return rows.slice(0, target).reverse().map(toRow);
}

// 公开数据历史（郝爷 2026-12-02：数据入口都有，历史就在 OKX 接口里，回测也要用，不能只拉最新值）：
// 资金费率历史、多空比历史、主动买卖历史，都按 5 分钟对齐 K 线时间戳，缺的填 null。
// 资金费率 8 小时才变一次，取该时间点前最近的一条；多空比和主动买卖是 5 分钟一档，直接对齐。
export async function fetchPubHistory(instId, target = 200) {
  const base = (instId || '').split('-')[0];
  const out = { funding: [], lsRatio: [], takerBuy: [], takerSell: [], topLsPos: [] };
  try {
    const [fund, ls, tk, top] = await Promise.all([
      okxGet(`/public/funding-rate-history?instId=${instId}&limit=100`),
      okxGet(`/rubik/stat/contracts/long-short-account-ratio?instId=${instId}&period=5m&ccy=${base}&limit=${target}`),
      okxGet(`/rubik/stat/taker-volume?instId=${instId}&period=5m&instType=CONTRACTS&ccy=${base}&limit=${target}`),
      okxGet(`/rubik/stat/contracts/long-short-position-ratio-contract-top-trader?instId=${instId}&period=5m&limit=${target}`),
    ]);
    if (Array.isArray(fund)) out.funding = fund.map(d => ({ ts: +d.fundingTime, v: parseFloat(d.fundingRate) })).filter(x => Number.isFinite(x.v));
    if (Array.isArray(ls)) out.lsRatio = ls.map(d => ({ ts: +d[0], v: parseFloat(d[1]) })).filter(x => Number.isFinite(x.v));
    if (Array.isArray(tk)) out.takerBuy = tk.map(d => ({ ts: +d[0], sell: parseFloat(d[1]), buy: parseFloat(d[2]) })).filter(x => Number.isFinite(x.buy));
    if (Array.isArray(top)) out.topLsPos = top.map(d => ({ ts: +d[0], v: parseFloat(d[1]) })).filter(x => Number.isFinite(x.v));
  } catch (e) { /* 拉失败就空着，信号里按没有处理 */ }
  return out;
}

// 按 K 线时间戳对齐公开数据历史，返回和 candles 等长的数组（缺的填 null）。
export function alignPubHistory(candles, pubHist) {
  const n = candles.length;
  const funding = new Array(n).fill(null), lsRatio = new Array(n).fill(null);
  const takerBuy = new Array(n).fill(null), takerSell = new Array(n).fill(null);
  const topLsPos = new Array(n).fill(null);
  // 资金费率：取该 K 线时间点前最近的一条
  let fi = 0;
  const f = (pubHist.funding || []).slice().sort((a, b) => a.ts - b.ts);
  for (let i = 0; i < n; i++) {
    const ts = candles[i][0] * 1000;
    while (fi < f.length && f[fi].ts <= ts) fi++;
    if (fi > 0) funding[i] = f[fi - 1].v;
  }
  // 多空比 / 主动买卖 / 大户：5 分钟一档，按时间戳精确对齐（允许 1 分钟误差）
  const byTs = (arr) => { const m = new Map(); for (const x of arr || []) m.set(Math.round(x.ts / 60000), x); return m; };
  const lsMap = byTs(pubHist.lsRatio);
  const tkMap = byTs(pubHist.takerBuy);
  const topMap = byTs(pubHist.topLsPos);
  for (let i = 0; i < n; i++) {
    const k = Math.round(candles[i][0] / 60);
    const l = lsMap.get(k);
    if (l) lsRatio[i] = l.v;
    const t = tkMap.get(k);
    if (t) { takerBuy[i] = t.buy; takerSell[i] = t.sell; }
    const tp = topMap.get(k);
    if (tp) topLsPos[i] = tp.v;
  }
  return { funding, lsRatio, takerBuy, takerSell, topLsPos };
}

// 最新 2 根 K 线（兜底轮询用）；bar 默认 5 分钟。
export async function fetchLatestCandles(instId, bar = '5m') {
  const data = await okxGet(`/market/candles?instId=${instId}&bar=${bar}&limit=2`);
  return (Array.isArray(data) ? data : []).reverse().map(toRow);
}

// 最新逐笔成交（兜底轮询用）：最新在前，每条 {px, sz, side, ts, id}。
export async function fetchLatestTrades(instId) {
  const data = await okxGet(`/market/trades?instId=${instId}&limit=100`);
  if (!Array.isArray(data)) return [];
  return data.map((t) => ({ px: +t.px, sz: +t.sz, side: t.side, ts: +t.ts, id: String(t.tradeId ?? '') })).reverse();
}

// 拆开 K 线要用的细数据，全存在这里供系统读，不上显示。
export const liveData = {
  candles1m: [], // 1 分钟 K 线，最旧在前，只留最近 200 根
  candles5m: [], // 5 分钟 K 线，最旧在前，只留最近 200 根
  trades: [], // 最近 15 分钟内的逐笔成交，{px, sz, side, ts, id}
};
const SMALL_WINDOW = 200;
const TRADE_WINDOW_MS = 15 * 60 * 1000;
const TRADE_MAX = 20000;
const seenTradeIds = new Set();

function ingestSmallInto(arr, c) {
  const last = arr[arr.length - 1];
  if (last && last[0] === c[0]) { arr[arr.length - 1] = c; return; }
  if (last && c[0] < last[0]) return; // 旧数据，忽略
  arr.push(c);
  if (arr.length > SMALL_WINDOW) arr.splice(0, arr.length - SMALL_WINDOW);
}

// 一根 1 分钟 / 5 分钟 K 线进来（WS 推或轮询拉）：同一根就更新，新一根就追加。
export function ingestSmall(bar, c) {
  if (bar === '1m') ingestSmallInto(liveData.candles1m, c);
  else if (bar === '5m') ingestSmallInto(liveData.candles5m, c);
}

// 一笔成交进来：按 tradeId 去重（WS 和轮询会重复拉到同一笔），只留最近 15 分钟。
export function ingestTrade(t) {
  if (!t || !Number.isFinite(t.px) || !Number.isFinite(t.sz)) return;
  if (t.id && seenTradeIds.has(t.id)) return;
  if (t.id) {
    seenTradeIds.add(t.id);
    if (seenTradeIds.size > TRADE_MAX) seenTradeIds.clear(); // 清掉重记，最多进几笔重复，无害
  }
  liveData.trades.push(t);
  if (liveData.trades.length > TRADE_MAX) liveData.trades.splice(0, liveData.trades.length - TRADE_MAX);
}

function pruneTrades() {
  const cutoff = Date.now() - TRADE_WINDOW_MS;
  let i = 0;
  while (i < liveData.trades.length && liveData.trades[i].ts < cutoff) i++;
  if (i) liveData.trades.splice(0, i);
}

// 拉 1 分钟历史 200 根进 liveData（5 分钟现在是主线，不用再单拉一份）；失败就空着，不抛错、不挡 5 分钟那条路。
// isCurrent 是切币种的守卫：拉回来时币种已经切了就不写，防止旧币的数据盖住新币的。
export async function loadSmallHistory(instId, isCurrent) {
  try {
    const r1 = await fetchHistory(instId, SMALL_WINDOW, '1m');
    if (isCurrent && !isCurrent()) return;
    liveData.candles1m = r1;
  } catch (e) { /* 留空，等 WS 推过来 */ }
}

// 最近 1 分钟主动买 / 卖总量（张）：从逐笔成交里现算，系统要用时再调。
export function takerVol1m() {
  const cutoff = Date.now() - 60000;
  let buy = 0, sell = 0;
  for (const t of liveData.trades) {
    if (t.ts < cutoff) continue;
    if (t.side === 'buy') buy += t.sz;
    else if (t.side === 'sell') sell += t.sz;
  }
  return { buy, sell };
}

// 最新价（兜底轮询用）
export async function fetchTicker(instId) {
  const data = await okxGet(`/market/ticker?instId=${instId}`);
  if (!Array.isArray(data) || !data.length) return null;
  return +data[0].last;
}

// WS 实时推：5 分钟 K 线 + 最新价，直接交出去，不用合成。连不上会自动重连 10 次。公共频道不用认证。
// 20261202ax 起还推 1 分钟 / 5 分钟 K 线和逐笔成交，进 liveData 供系统读，不上显示。
export function connectLive({ instId, onCandle, onTicker, onState, onCandle1m, onTrade }) {
  let ws = null, tries = 0, closed = false, pruneTimer = null;
  function schedule() {
    tries++;
    if (tries > 10) { onState('failed'); return; }
    onState('reconnecting');
    setTimeout(connect, Math.min(30000, 2000 * tries));
  }
  function connect() {
    onState(tries === 0 ? 'connecting' : 'reconnecting');
    try { ws = new WebSocket(OKX_WS); } catch (e) { schedule(); return; }
    ws.onopen = () => {
      tries = 0;
      onState('connected');
      ws.send(JSON.stringify({ op: 'subscribe', args: [
        { channel: 'candle5m', instId },
        { channel: 'candle1m', instId },
        { channel: 'tickers', instId },
        { channel: 'trades', instId },
      ] }));
      if (!pruneTimer) pruneTimer = setInterval(pruneTrades, 10000);
    };
    ws.onmessage = (ev) => {
      let j;
      try { j = JSON.parse(ev.data); } catch (e) { return; }
      if (!j || !j.data || !j.data.length || !j.arg) return;
      if (j.arg.instId && j.arg.instId !== instId) return; // 切币种后旧连接的迟到消息
      if (j.arg.channel === 'candle5m') onCandle(toRow(j.data[0]));
      else if (j.arg.channel === 'candle1m') { const c = toRow(j.data[0]); ingestSmall('1m', c); if (onCandle1m) onCandle1m(c); }
      else if (j.arg.channel === 'tickers') onTicker(+j.data[0].last);
      else if (j.arg.channel === 'trades') {
        for (const t of j.data) {
          const tr = { px: +t.px, sz: +t.sz, side: t.side, ts: +t.ts, id: String(t.tradeId ?? '') };
          ingestTrade(tr);
          if (onTrade) onTrade(tr);
        }
      }
    };
    ws.onclose = () => { if (!closed) schedule(); };
    ws.onerror = () => { try { ws.close(); } catch (e) {} };
  }
  connect();
  return { close() { closed = true; if (pruneTimer) { clearInterval(pruneTimer); pruneTimer = null; } try { ws && ws.close(); } catch (e) {} } };
}
