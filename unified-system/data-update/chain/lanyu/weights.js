/* 蓝鱼模型 · 每场权重
   权重不是全场一套，每场按比赛背景单独算：
   样本越少，强度分越不信；风格反差越大，对阵分越可信；势头越强，势头分越可信；
   有赔率才有赔率锚，没赔率那份权重归零，其他三股按比例分。 */
(function (global) {
  "use strict";
  var LY = global.蓝鱼 = global.蓝鱼 || {};

  LY.weightsFor = function (match, g) {
    var hf = LY.normalizeForm(match.home && match.home.form);
    var af = LY.normalizeForm(match.away && match.away.form);
    var wStr = g.w_str0, wMatch = g.w_match0, wMom = g.w_mom0;
    // 样本量：两队强度样本取少的那边，低于底线就降权，最低不低于三成。
    var games = Math.min(hf.games, af.games);
    var sampleF = Math.max(0.3, Math.min(1, games / g.w_sample_min));
    wStr *= sampleF;
    // 风格反差：主队主场进攻对客队客场防守、客队客场进攻对主队主场防守，两组差的和。
    // 2026-12-05 删基因：w_contrast_w 正确消融为 0（已删），反差不再调权，对阵流底权重恒乘 0.5。
    var contrast = Math.abs(hf.homeAttack - af.awayDefense) + Math.abs(af.awayAttack - hf.homeDefense);
    wMatch *= 0.5;
    // 势头强度：两队势头差的绝对值。
    var momMag = Math.abs(hf.streak - af.streak);
    wMom *= (0.5 + momMag * g.w_mom_w);
    var wOdds = match.odds ? g.odds_anchor_w : 0;
    var sum = wStr + wMatch + wMom + wOdds;
    if (!(sum > 0)) sum = 1;
    return {
      strength: wStr / sum, matchup: wMatch / sum, momentum: wMom / sum, odds: wOdds / sum,
      sampleFactor: sampleF, contrast: contrast, momentumMag: momMag
    };
  };
})(typeof window !== "undefined" ? window : globalThis);
