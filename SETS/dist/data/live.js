// SETS 接 OKX 真实数据：公开 REST 拉历史 + 公开 WS 推实时。
// 公开数据不用 Key 也能跑；填了自己的 OKX Key，REST 请求就带签名。
// 签名头名是 OKX 官方要的 OK-ACCESS-*（不是 OKX-ACCESS-*，OKX 不认那个）。
// 和策略终端同一条路：https://www.okx.com/api/v5 + wss://ws.okx.com:443/ws/v5/public。
// 注意：OKX 的 after 是往旧翻页（before 是往新翻），实测确认过。
// 10 分钟 K 线是 OKX 没有的档位（bar=10m 报 Parameter bar error），
// 所以用 5 分钟 K 线两根合成一根 10 分钟（窗口按 UTC 10 分钟对齐）。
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

// 5 分钟 K 线（最旧在前）合成 10 分钟 K 线（最旧在前）。
// 窗口按 UTC 10 分钟对齐：[T, T+600)，T 是 600 的倍数。
export function agg10m(rows) {
  const out = [];
  let cur = null;
  for (const r of rows) {
    const T = Math.floor(r[0] / 600) * 600;
    if (!cur || cur[0] !== T) {
      if (cur) out.push(cur);
      cur = [T, r[1], r[2], r[3], r[4], r[5]];
    } else {
      cur[2] = Math.max(cur[2], r[2]);
      cur[3] = Math.min(cur[3], r[3]);
      cur[4] = r[4];
      cur[5] += r[5];
    }
  }
  if (cur) out.push(cur);
  return out;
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

// 拉最近 target 根 10 分钟 K 线：先拉 target*2 根 5 分钟 K 线再合成（最新在前翻页，回来倒成最旧在前）
export async function fetchHistory(instId, target = 1440) {
  const need5m = target * 2;
  let rows = [];
  let after = null;
  while (rows.length < need5m) {
    const path = `/market/candles?instId=${instId}&bar=5m&limit=300${after ? '&after=' + after : ''}`;
    const data = await okxGet(path);
    if (!Array.isArray(data) || !data.length) break;
    rows = rows.concat(data);
    if (data.length < 300) break;
    after = data[data.length - 1][0];
  }
  const five = rows.slice(0, need5m).reverse().map(toRow);
  return agg10m(five).slice(-target);
}

// 最新 2 根 10 分钟 K 线（兜底轮询用）：拉 4 根 5 分钟合成
export async function fetchLatestCandles(instId) {
  const data = await okxGet(`/market/candles?instId=${instId}&bar=5m&limit=4`);
  const five = (Array.isArray(data) ? data : []).reverse().map(toRow);
  return agg10m(five);
}

// 最新价（兜底轮询用）
export async function fetchTicker(instId) {
  const data = await okxGet(`/market/ticker?instId=${instId}`);
  if (!Array.isArray(data) || !data.length) return null;
  return +data[0].last;
}

// WS 实时推：5 分钟 K 线 + 最新价，5 分钟在本地合成 10 分钟再交出去。连不上会自动重连 10 次。公共频道不用认证。
export function connectLive({ instId, onCandle, onTicker, onState }) {
  let ws = null, tries = 0, closed = false;
  // 正在合成的 10 分钟 K 线 + 上一根 5 分钟 K 线（量是累计的，更新时要先减后加，防重复算）
  let cur10 = null, last5 = null;
  function feed5m(d) {
    const r = toRow(d);
    const T = Math.floor(r[0] / 600) * 600;
    if (!cur10 || cur10[0] !== T) {
      cur10 = [T, r[1], r[2], r[3], r[4], r[5]];
      last5 = r;
    } else if (last5 && last5[0] === r[0]) {
      cur10[2] = Math.max(cur10[2], r[2]);
      cur10[3] = Math.min(cur10[3], r[3]);
      cur10[4] = r[4];
      cur10[5] = cur10[5] - last5[5] + r[5];
      last5 = r;
    } else {
      cur10[2] = Math.max(cur10[2], r[2]);
      cur10[3] = Math.min(cur10[3], r[3]);
      cur10[4] = r[4];
      cur10[5] += r[5];
      last5 = r;
    }
    return [...cur10];
  }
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
        { channel: 'tickers', instId },
      ] }));
    };
    ws.onmessage = (ev) => {
      let j;
      try { j = JSON.parse(ev.data); } catch (e) { return; }
      if (!j || !j.data || !j.data.length || !j.arg) return;
      if (j.arg.instId && j.arg.instId !== instId) return; // 切币种后旧连接的迟到消息
      if (j.arg.channel === 'candle5m') onCandle(feed5m(j.data[0]));
      else if (j.arg.channel === 'tickers') onTicker(+j.data[0].last);
    };
    ws.onclose = () => { if (!closed) schedule(); };
    ws.onerror = () => { try { ws.close(); } catch (e) {} };
  }
  connect();
  return { close() { closed = true; try { ws && ws.close(); } catch (e) {} } };
}
