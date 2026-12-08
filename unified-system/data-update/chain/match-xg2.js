/* xG 对接 2 赛季版（实验用）：2526 + 2627 五大联赛 CSV 的 HxG/AxG
   按 日期+联赛+比分 对到 five-leagues-cases-2season.json，写出 cases-xg-2season.json。
   用法：node match-xg2.js */
"use strict";
const fs = require("fs");
const path = require("path");
const WORK = path.join(__dirname, "..", "work");

function parseDate(s) {
  const p = s.trim().split("/");
  return p[2] + "-" + p[1].padStart(2, "0") + "-" + p[0].padStart(2, "0");
}
function parseCSV(text) {
  const lines = text.replace(/^\uFEFF/, "").split("\n").filter((l) => l.trim());
  const head = lines[0].split(",");
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const v = lines[i].split(",");
    const o = {};
    head.forEach((h, j) => { o[h] = v[j]; });
    rows.push(o);
  }
  return rows;
}
function norm(s) { return (s || "").toLowerCase().replace(/[^a-z0-9]/g, ""); }
function sim(a, b) {
  const ta = new Set(norm(a).match(/[a-z]+/g) || []);
  const tb = new Set(norm(b).match(/[a-z]+/g) || []);
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / Math.max(1, Math.max(ta.size, tb.size));
}

const LEAGUE_FILES = { "英超": "E0", "西甲": "SP1", "德甲": "D1", "意甲": "I1", "法甲": "F1" };
const fdRows = [];
for (const season of ["2526", "2627"]) {
  for (const [league, code] of Object.entries(LEAGUE_FILES)) {
    const rows = parseCSV(fs.readFileSync(path.join(WORK, "fd" + season + "-" + code + ".csv"), "utf8"));
    for (const r of rows) {
      if (!r.Date) continue; // 2526 赛季没有 HxG 列，hxg 记 null，后面用射门代理
      fdRows.push({
        league, date: parseDate(r.Date), home: r.HomeTeam, away: r.AwayTeam,
        fthg: +r.FTHG, ftag: +r.FTAG,
        hxg: r.HxG === "" || r.HxG === undefined ? null : parseFloat(r.HxG),
        axg: r.AxG === "" || r.AxG === undefined ? null : parseFloat(r.AxG),
        hs: +r.HS || 0, hst: +r.HST || 0, as: +r.AS || 0, ast: +r.AST || 0,
        avgH: parseFloat(r.AvgH), avgD: parseFloat(r.AvgD), avgA: parseFloat(r.AvgA)
      });
    }
  }
}
console.log("football-data 行数：" + fdRows.length);

const cases = JSON.parse(fs.readFileSync(path.join(WORK, "five-leagues-cases-2season.json"), "utf8")).cases;
const out = {};
let matched = 0, multi = 0, miss = 0;
const missList = [];
for (let i = 0; i < cases.length; i++) {
  const c = cases[i];
  const cands = fdRows.filter((r) => r.league === c.league && r.date === c.date &&
    r.fthg === c.homeGoals && r.ftag === c.awayGoals);
  if (cands.length === 0) { miss++; missList.push(c.date + " " + c.league + " " + c.homeName + " " + c.homeGoals + "-" + c.awayGoals + " " + c.awayName); continue; }
  let pick = cands[0];
  if (cands.length > 1) {
    multi++;
    pick = cands.reduce((best, r) => {
      const s = sim(r.home, c.homeName) + sim(r.away, c.awayName);
      const bs = sim(best.home, c.homeName) + sim(best.away, c.awayName);
      return s > bs ? r : best;
    });
  }
  out[i] = {
    hxg: pick.hxg, axg: pick.axg,
    hs: pick.hs, hst: pick.hst, as: pick.as, ast: pick.ast,
    avgH: pick.avgH, avgD: pick.avgD, avgA: pick.avgA
  };
  matched++;
}
console.log("cases 共 " + cases.length + " 场；xG 对上 " + matched + " 场（多候选 " + multi + " 场），对不上 " + miss + " 场");
if (missList.length) console.log("对不上：\n" + missList.slice(0, 20).join("\n"));
fs.writeFileSync(path.join(WORK, "cases-xg-2season.json"), JSON.stringify(out, null, 1));
console.log("已写 cases-xg-2season.json");
