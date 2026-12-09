/* 蓝鱼回测器 · 建五大联赛两赛季 cases（测试用）
   用法：node build-five-leagues-2season.js
   只为测试“加数据”（上赛季）有没有用，不动线上规则。
   - 留五大联赛、2025-26 + 2026-27 两个赛季的联赛比赛。
   - 状态只用同赛季、date < 当场日期的比赛算。
   - 切分：test = 2026-27 赛季且 date >= 2026-11-01（跟 five-leagues-cases.json 同一组 177 场），
     其余全部进 train（2025-26 全季 + 2026-27 赛季 11 月 1 日之前）。 */
"use strict";
const fs = require("fs");
const path = require("path");
const { loadLY } = require("./load-ly");

const FIVE = ["英超", "西甲", "德甲", "意甲", "法甲"];
const DEFAULT_MATCHES = path.join(__dirname, "..", "work", "matches.js");
const OUT = path.join(__dirname, "..", "work", "five-leagues-cases-2season.json");
// 切分日期改成从环境变量读（由 update-data.py 从 ../config.py 传进来），
// 留空则退回原默认值。跨赛季只需改 config.py 的 TEST_CUT。
const CUT = (process.env.FB_TEST_CUT || "2026-11-01").trim();

function parseExported(text) {
  return JSON.parse(text.replace(/^\s*export\s+const\s+\w+\s*=\s*/, "").replace(/;\s*$/, ""));
}
function actualOf(hg, ag) { return hg > ag ? "H" : hg === ag ? "D" : "A"; }
function seasonKey(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  const y = d.getFullYear(), m = d.getMonth();
  const sy = m >= 7 ? y : y - 1;
  return sy + "-" + String((sy + 1) % 100).padStart(2, "0");
}

function main() {
  const LY = loadLY();
  const data = parseExported(fs.readFileSync(DEFAULT_MATCHES, "utf8"));
  const leagues = data.leagues || [];
  const teams = data.teams || [];

  const records = [];
  for (const m of data.matches || []) {
    const date = m[0], lid = m[1], hi = m[2], ai = m[3], hg = m[4], ag = m[5];
    if (typeof hg !== "number" || typeof ag !== "number") continue;
    const lname = leagues[lid];
    if (FIVE.indexOf(lname) < 0) continue;
    const sk = seasonKey(date);
    if (sk !== "2025-26" && sk !== "2026-27") continue;
    const odds = (typeof m[10] === "number" && typeof m[11] === "number" && typeof m[12] === "number")
      ? { home: m[10], draw: m[11], away: m[12] } : null;
    records.push({ date: date, season: sk, league: lname, leagueId: lid, homeId: hi, awayId: ai, hg: hg, ag: ag, odds: odds });
  }
  records.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  // byTeam 按 赛季+球队 分桶
  const byTeam = {};
  for (const r of records) {
    const one = { date: r.date, homeId: r.homeId, awayId: r.awayId, hg: r.hg, ag: r.ag };
    const hk = r.season + "|" + r.homeId, ak = r.season + "|" + r.awayId;
    (byTeam[hk] = byTeam[hk] || []).push(one);
    (byTeam[ak] = byTeam[ak] || []).push(one);
  }

  const cases = [];
  let zeroHome = 0, zeroAway = 0;
  for (const r of records) {
    const hi = LY.adapter.resolveTeamId(r.homeId);
    const ai = LY.adapter.resolveTeamId(r.awayId);
    const hList = (byTeam[r.season + "|" + hi] || []).filter((m) => m.date < r.date);
    const aList = (byTeam[r.season + "|" + ai] || []).filter((m) => m.date < r.date);
    const hf = LY.adapter.teamForm(hi, hList);
    const af = LY.adapter.teamForm(ai, aList);
    if (hf.games === 0) zeroHome++;
    if (af.games === 0) zeroAway++;
    const homeName = teams[hi] || teams[r.homeId] || String(hi);
    const awayName = teams[ai] || teams[r.awayId] || String(ai);
    const isTest = CUT
      ? (r.season === "2026-27" && r.date >= CUT)
      : false;  // CUT 为空时先全进 train，下面再按最新 N 场回切
    cases.push({
      date: r.date,
      season: r.season,
      league: r.league,
      leagueId: r.leagueId,
      homeId: hi,
      awayId: ai,
      homeName: homeName,
      awayName: awayName,
      homeGoals: r.hg,
      awayGoals: r.ag,
      actual: actualOf(r.hg, r.ag),
      home: { id: hi, name: homeName, form: hf },
      away: { id: ai, name: awayName, form: af },
      context: { league: r.league, kickoff: r.date + "T00:00:00" },
      odds: r.odds,
      split: isTest ? "test" : "train"
    });
  }

  // CUT 为空时用「滚动切分」：把最新 N 场改成 test，其余仍是 train。
  // N 由 FB_TEST_LAST_N 指定（默认 250）。跨赛季不想手动改日期时用这个。
  if (!CUT) {
    const N = parseInt(process.env.FB_TEST_LAST_N || "250", 10);
    const byDate = cases.map((c, i) => ({ c, i }))
      .sort((a, b) => (a.c.date < b.c.date ? -1 : a.c.date > b.c.date ? 1 : 0)
        || (a.c.leagueId - b.c.leagueId) || (a.i - b.i));
    const start = Math.max(0, byDate.length - N);
    for (const c of cases) c.split = "train";
    for (let k = start; k < byDate.length; k++) byDate[k].c.split = "test";
    console.log(`[切分] CUT 为空，滚动切分：最新 ${byDate.length - start} 场当 test`);
  }

  const perLeague = {};
  for (const c of cases) {
    perLeague[c.league] = perLeague[c.league] || { train: 0, test: 0 };
    perLeague[c.league][c.split]++;
  }
  const meta = {
    builtAt: new Date().toISOString(),
    cut: CUT,
    leagues: FIVE,
    seasons: ["2025-26", "2026-27"],
    source: DEFAULT_MATCHES,
    totalRaw: (data.matches || []).length,
    fiveLeagueTwoSeason: records.length,
    train: cases.filter((c) => c.split === "train").length,
    test: cases.filter((c) => c.split === "test").length,
    perLeague: perLeague,
    withOdds: cases.filter((c) => c.odds).length,
    withOddsTrain: cases.filter((c) => c.odds && c.split === "train").length,
    withOddsTest: cases.filter((c) => c.odds && c.split === "test").length,
    zeroGameHome: zeroHome,
    zeroGameAway: zeroAway,
    note: "测试用：加 2025-26 赛季进训练集；test 仍是 2026-27 赛季 11 月 1 日之后同一组；状态只用同赛季先前比赛算。"
  };
  fs.writeFileSync(OUT, JSON.stringify({ meta: meta, cases: cases }, null, 1));
  console.log(JSON.stringify(meta, null, 2));
}

main();
