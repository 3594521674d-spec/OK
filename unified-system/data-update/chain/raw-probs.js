/* 共用 helper（实验用，不动线上）：复算蓝鱼未经过 43%/26% 定型的 raw 概率。
   逻辑逐行抄 model.js 的 LY.predict，只在最后一步不调 LY.shape，
   直接返回 softmax(lean / map_temp)。opts.noOdds=true 时去掉赔率锚那股流
   （权重在其余流之间重归一，与 predict 里关掉赔率锚的行为一致），
   供“和去水赔率几何混合”实验用，避免赔率被算两遍。 */
"use strict";
const { loadLY } = require("./load-ly");
const LY = loadLY();

function rawProbs(c, genome, opts) {
  const g = LY.clampGenome(genome || LY.defaultGenome());
  const hf = LY.normalizeForm(c.home && c.home.form);
  const af = LY.normalizeForm(c.away && c.away.form);
  const s = {
    strength: LY.scores.strength(hf, af, g),
    matchup: LY.scores.matchup(hf, af, g),
    momentum: LY.scores.momentum(hf, af, g),
    odds: LY.scores.odds(c.odds)
  };
  const w = LY.weightsFor({ home: c.home, away: c.away, odds: c.odds }, g);
  const feat = LY.routerFeature(s, w, g);
  const profile = (feat > g.route_thr) ? "B" : "A";
  const use = (profile === "B")
    ? { strength: g.b_str, matchup: g.b_match, momentum: g.b_mom, odds: g.b_odds, combine: g.b_combine }
    : { strength: g.s_str, matchup: g.s_match, momentum: g.s_mom, odds: g.s_odds, combine: g.s_combine };
  const active = [];
  [["strength", s.strength], ["matchup", s.matchup], ["momentum", s.momentum]].forEach(function (pair) {
    if (use[pair[0]]) active.push({ key: pair[0], lean: pair[1], weight: w[pair[0]] });
  });
  const noOdds = opts && opts.noOdds;
  if (s.odds && use.odds && !noOdds) active.push({ key: "odds", lean: s.odds, weight: w.odds });
  if (active.length === 0) {
    [["strength", s.strength], ["matchup", s.matchup], ["momentum", s.momentum]].forEach(function (pair) {
      active.push({ key: pair[0], lean: pair[1], weight: w[pair[0]] });
    });
    if (s.odds && !noOdds) active.push({ key: "odds", lean: s.odds, weight: w.odds });
    use.combine = 0;
  }
  let wsum = 0;
  active.forEach(function (a) { wsum += a.weight; });
  if (!(wsum > 0)) wsum = 1;
  active.forEach(function (a) { a.weight = a.weight / wsum; });
  const combined = LY.combineLean(active, use.combine);
  const lean = combined.lean;
  const t = g.map_temp;
  const eh = Math.exp(lean.h / t), ed = Math.exp(lean.d / t), ea = Math.exp(lean.a / t);
  const sum = eh + ed + ea;
  return [eh / sum, ed / sum, ea / sum];
}

// 自检：shape(rawProbs) 必须等于 LY.predict 的 probs，否则 helper 抄错了。
function selfCheck(cases, genome) {
  const g = LY.clampGenome(genome || LY.defaultGenome());
  let bad = 0;
  for (const c of cases) {
    const p = LY.predict({ home: c.home, away: c.away, context: c.context, odds: c.odds }, g).probs;
    const r = LY.shape(rawProbs(c, g));
    for (let i = 0; i < 3; i++) if (Math.abs(p[i] - r[i]) > 1e-9) { bad++; break; }
  }
  return bad;
}

module.exports = { LY, rawProbs, selfCheck };
