// OKX 公开数据：持仓量 / 多空比 / 资金费率 / 主动买卖量 / 爆仓单 / 盘口深度。
// 全是公开接口，不用签名、不用 Key。拉失败就保留上一次的值、页面显示离线，
// 绝不抛错、绝不打断进化循环。轮询：60 秒组（持仓量/多空比/资金费率/主动买卖量）、
// 30 秒（爆仓单）、10 秒（盘口）。
const OKX_REST = 'https://www.okx.com/api/v5';

const baseOf = (inst) => (inst || '').split('-')[0];
const ulyOf = (inst) => baseOf(inst) + '-USDT';

export const pub = {
  inst: null,
  startedAt: 0, // startPub 的时间
  updatedAt: 0, // 上一次任意一个接口拉成功的时间
  oi: null, oiUsd: null, // 持仓量（张 / 美元）
  lsRatio: null, // 多空比
  funding: null, fundingTime: 0, // 资金费率
  takerBuy: null, takerSell: null, // 最近 5 分钟主动买 / 主动卖（张）
  liqLong: null, liqShort: null, // 最近爆仓：多单 / 空单（张）
  bid: null, ask: null, // 盘口买一 / 卖一
};

async function okxPublic(path) {
  const r = await fetch(OKX_REST + path);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  if (!j || j.code !== '0' || !Array.isArray(j.data)) throw new Error('OKX ' + (j && j.code));
  return j.data;
}

const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };
const ok = () => { pub.updatedAt = Date.now(); };

async function fetchOi(inst) {
  const d = await okxPublic(`/public/open-interest?instId=${inst}`);
  if (!d.length) return;
  pub.oi = num(d[0].oi); pub.oiUsd = num(d[0].oiUsd);
  ok();
}

async function fetchLs(inst) {
  const d = await okxPublic(`/rubik/stat/contracts/long-short-account-ratio?instId=${inst}&period=5m&ccy=${baseOf(inst)}`);
  if (!d.length || !Array.isArray(d[0])) return;
  pub.lsRatio = num(d[0][1]);
  ok();
}

async function fetchFunding(inst) {
  const d = await okxPublic(`/public/funding-rate?instId=${inst}`);
  if (!d.length) return;
  pub.funding = num(d[0].fundingRate); pub.fundingTime = num(d[0].fundingTime) || 0;
  ok();
}

async function fetchTaker(inst) {
  const d = await okxPublic(`/rubik/stat/taker-volume?instId=${inst}&period=5m&instType=CONTRACTS&ccy=${baseOf(inst)}`);
  if (!d.length || !Array.isArray(d[0])) return;
  pub.takerSell = num(d[0][1]); pub.takerBuy = num(d[0][2]);
  ok();
}

async function fetchLiq(inst) {
  const d = await okxPublic(`/public/liquidation-orders?instType=SWAP&uly=${ulyOf(inst)}&state=filled`);
  let lo = 0, sh = 0;
  for (const o of d) {
    const det = o && Array.isArray(o.details) ? o.details : [];
    for (const x of det) {
      const sz = num(x.sz); if (sz == null) continue;
      if (x.posSide === 'long') lo += sz;
      else if (x.posSide === 'short') sh += sz;
    }
  }
  pub.liqLong = lo; pub.liqShort = sh;
  ok();
}

async function fetchBooks(inst) {
  const d = await okxPublic(`/market/books?instId=${inst}&sz=5`);
  if (!d.length) return;
  const b = d[0];
  if (Array.isArray(b.bids) && b.bids.length) pub.bid = num(b.bids[0][0]);
  if (Array.isArray(b.asks) && b.asks.length) pub.ask = num(b.asks[0][0]);
  ok();
}

// 每个拉取都自己 try/catch：失败就保留上一次的值，绝不抛出去。
async function safe(fn, inst) { try { await fn(inst); } catch (e) { /* 保留旧值 */ } }

let timers = [];
function fetchSlow(inst) { safe(fetchOi, inst); safe(fetchLs, inst); safe(fetchFunding, inst); safe(fetchTaker, inst); }
function fetchMid(inst) { safe(fetchLiq, inst); }
function fetchFast(inst) { safe(fetchBooks, inst); }

export function startPub(inst) {
  stopPub();
  pub.inst = inst;
  pub.startedAt = Date.now();
  fetchSlow(inst); fetchMid(inst); fetchFast(inst);
  timers.push(setInterval(() => fetchSlow(pub.inst), 60000));
  timers.push(setInterval(() => fetchMid(pub.inst), 30000));
  timers.push(setInterval(() => fetchFast(pub.inst), 10000));
}

export function stopPub() {
  for (const t of timers) clearInterval(t);
  timers = [];
}
