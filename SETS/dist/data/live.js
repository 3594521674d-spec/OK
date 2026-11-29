// SETS 接 OKX 真实数据：公开 REST 拉历史 + 公开 WS 推实时。不用 key。
// 和策略终端同一条路：https://www.okx.com/api/v5 + wss://ws.okx.com:443/ws/v5/public。
// 注意：OKX 的 after 是往旧翻页（before 是往新翻），实测确认过。
const OKX_REST = 'https://www.okx.com/api/v5';
const OKX_WS = 'wss://ws.okx.com:443/ws/v5/public';
const INST = 'BTC-USDT';

function toRow(d) {
  return [Math.floor(+d[0] / 1000), +d[1], +d[2], +d[3], +d[4], +d[5]];
}

// 拉最近 target 根 1 小时 K 线（最新在前翻页，回来倒成最旧在前）
export async function fetchHistory(target = 2400) {
  let rows = [];
  let after = null;
  while (rows.length < target) {
    const u = `${OKX_REST}/market/candles?instId=${INST}&bar=1H&limit=300${after ? '&after=' + after : ''}`;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15000);
    let j;
    try {
      const r = await fetch(u, { signal: ctl.signal });
      j = await r.json();
    } finally { clearTimeout(timer); }
    if (!j || j.code !== '0' || !Array.isArray(j.data) || !j.data.length) break;
    rows = rows.concat(j.data);
    if (j.data.length < 300) break;
    after = j.data[j.data.length - 1][0];
  }
  return rows.slice(0, target).reverse().map(toRow);
}

// 最新 2 根 K 线（兜底轮询用）
export async function fetchLatestCandles() {
  const r = await fetch(`${OKX_REST}/market/candles?instId=${INST}&bar=1H&limit=2`);
  const j = await r.json();
  if (!j || j.code !== '0' || !Array.isArray(j.data)) return [];
  return j.data.reverse().map(toRow);
}

// 最新价（兜底轮询用）
export async function fetchTicker() {
  const r = await fetch(`${OKX_REST}/market/ticker?instId=${INST}`);
  const j = await r.json();
  if (!j || j.code !== '0' || !j.data || !j.data.length) return null;
  return +j.data[0].last;
}

// WS 实时推：1 小时 K 线 + 最新价。连不上会自动重连 10 次。
export function connectLive({ onCandle, onTicker, onState }) {
  let ws = null, tries = 0, closed = false;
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
        { channel: 'candle1H', instId: INST },
        { channel: 'tickers', instId: INST },
      ] }));
    };
    ws.onmessage = (ev) => {
      let j;
      try { j = JSON.parse(ev.data); } catch (e) { return; }
      if (!j || !j.data || !j.data.length || !j.arg) return;
      if (j.arg.channel === 'candle1H') onCandle(toRow(j.data[0]));
      else if (j.arg.channel === 'tickers') onTicker(+j.data[0].last);
    };
    ws.onclose = () => { if (!closed) schedule(); };
    ws.onerror = () => { try { ws.close(); } catch (e) {} };
  }
  connect();
  return { close() { closed = true; try { ws && ws.close(); } catch (e) {} } };
}
