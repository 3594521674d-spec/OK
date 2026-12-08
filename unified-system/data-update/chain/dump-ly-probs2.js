/* 导出蓝鱼每场的 raw / 定型后 / 去赔率锚 raw 概率（2 赛季版），供 Python ML 实验用。
   用法：node dump-ly-probs2.js（写出 ly-probs-2season.json，按 2season cases 下标） */
"use strict";
const fs = require("fs");
const path = require("path");
const WORK = path.join(__dirname, "..", "work");
const { loadCases } = require("./backtest");
const { LY, rawProbs } = require("./raw-probs");
const cases = loadCases(path.join(WORK, "five-leagues-cases-2season.json")).cases;
const g = LY.defaultGenome();
const out = {};
cases.forEach((c, i) => {
  out[i] = {
    raw: rawProbs(c, g),
    shaped: LY.predict({ home: c.home, away: c.away, context: c.context, odds: c.odds }, g).probs,
    rawNoOdds: rawProbs(c, g, { noOdds: true })
  };
});
fs.writeFileSync(path.join(WORK, "ly-probs-2season.json"), JSON.stringify(out));
console.log("写出 ly-probs-2season.json，共 " + cases.length + " 场");
