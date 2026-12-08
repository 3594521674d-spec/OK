/* 蓝鱼回测器 · 测基线（下一阶段进化调基因直接调 backtest）
   用法：node backtest.js [cases.json 路径] [基因组 JSON 路径，可选]
   口径（全部只报场数，不报百分比）：
   - 默认基因组：LY.predict 取三个数里最大的那个（平局取第一个最大，跟 explain.js
     的 predIdx 循环一致），跟 actual 比，对了算一场。
   - 赔率基线：去水后（1/赔率 再归一）最大的那个当预测；只有有赔率的场才算。
   - 主胜基线：每场都猜主胜。
   入口：backtest(genome, cases) 返回 { train: {n, correct}, test: {n, correct}, all: {n, correct} }，
   其中 cases 可以是数组，也可以是 build-cases.js 写出的 { meta, cases }。 */
"use strict";
const fs = require("fs");
const path = require("path");
const { loadLY } = require("./load-ly");

const DEFAULT_CASES = path.join(__dirname, "cases.json");
const IDX = { H: 0, D: 1, A: 2 };

function asArray(cases) {
  if (Array.isArray(cases)) return cases;
  if (cases && Array.isArray(cases.cases)) return cases.cases;
  throw new Error("cases 必须是数组或 { meta, cases }");
}

function argmax3(p) {
  let bi = 0;
  for (let i = 1; i < 3; i++) if (p[i] > p[bi]) bi = i;
  return bi;
}

function countSplit(results) {
  const out = { train: { n: 0, correct: 0 }, test: { n: 0, correct: 0 }, all: { n: 0, correct: 0 } };
  for (const r of results) {
    const s = r.split === "test" ? out.test : out.train;
    s.n++; out.all.n++;
    if (r.correct) { s.correct++; out.all.correct++; }
  }
  return out;
}

// 主入口：给定基因组，在 cases 上跑，返回各集对了多少场。
function backtest(genome, cases) {
  const LY = loadLY();
  const list = asArray(cases);
  const g = LY.clampGenome(genome || LY.defaultGenome());
  const results = list.map((c) => {
    const pred = LY.predict({ home: c.home, away: c.away, context: c.context, odds: c.odds }, g);
    return { split: c.split, correct: argmax3(pred.probs) === IDX[c.actual] };
  });
  return countSplit(results);
}

// 赔率基线：去水后最大的那个当预测，有赔率的场才算。
function oddsBaseline(cases) {
  const list = asArray(cases);
  const results = [];
  for (const c of list) {
    if (!c.odds) continue;
    const ih = 1 / c.odds.home, id = 1 / c.odds.draw, ia = 1 / c.odds.away;
    const s = ih + id + ia;
    const p = [ih / s, id / s, ia / s];
    results.push({ split: c.split, correct: argmax3(p) === IDX[c.actual] });
  }
  return countSplit(results);
}

// 主胜基线：每场都猜主胜。
function homeWinBaseline(cases) {
  const list = asArray(cases);
  return countSplit(list.map((c) => ({ split: c.split, correct: c.actual === "H" })));
}

function loadCases(p) {
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

if (require.main === module) {
  const casesPath = process.argv[2] || DEFAULT_CASES;
  const data = loadCases(casesPath);
  const list = asArray(data);
  let genome = null;
  if (process.argv[3]) genome = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
  const LY = loadLY();
  const base = backtest(genome || LY.defaultGenome(), list);
  const odds = oddsBaseline(list);
  const home = homeWinBaseline(list);
  console.log("cases:", list.length, "meta:", JSON.stringify(data.meta || null));
  console.log("默认基因组 train: 对了 " + base.train.correct + " 场 / 共 " + base.train.n + " 场");
  console.log("默认基因组 test:  对了 " + base.test.correct + " 场 / 共 " + base.test.n + " 场");
  console.log("默认基因组 all:   对了 " + base.all.correct + " 场 / 共 " + base.all.n + " 场");
  console.log("赔率基线 train:   对了 " + odds.train.correct + " 场 / 共 " + odds.train.n + " 场（只算有赔率的场）");
  console.log("赔率基线 test:    对了 " + odds.test.correct + " 场 / 共 " + odds.test.n + " 场（只算有赔率的场）");
  console.log("主胜基线 train:   对了 " + home.train.correct + " 场 / 共 " + home.train.n + " 场");
  console.log("主胜基线 test:    对了 " + home.test.correct + " 场 / 共 " + home.test.n + " 场");
}

module.exports = { backtest, oddsBaseline, homeWinBaseline, loadCases, argmax3 };
