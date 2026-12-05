/* 蓝鱼模型 · 讲错
   每场预测都留一张“单子”：三股流各自往哪边推了多少、权重是多少、赔率锚说了什么。
   以后知道实际赛果了，diagnose 就拿单子对一遍，指出哪股流推错了、哪股流推对了。
   这里只有记单子和对单子的机制，不读任何真实赛果。 */
(function (global) {
  "use strict";
  var LY = global.蓝鱼 = global.蓝鱼 || {};
  var NAMES = { strength: "强度分", matchup: "对阵分", momentum: "势头分", odds: "赔率锚" };
  var OUT = ["H", "D", "A"];
  var OUT_CN = { H: "主胜", D: "平局", A: "客胜" };

  function pushOf(lean) {
    var best = "H", bv = lean.h;
    if (lean.d > bv) { best = "D"; bv = lean.d; }
    if (lean.a > bv) { best = "A"; bv = lean.a; }
    return { toward: best, amount: bv };
  }

  LY.trace = function (match, scores, weights, lean, probs) {
    var parts = [];
    [["strength", scores.strength], ["matchup", scores.matchup], ["momentum", scores.momentum]].forEach(function (pair) {
      var p = pushOf(pair[1]);
      parts.push({
        name: NAMES[pair[0]], key: pair[0],
        weight: weights[pair[0]],
        lean: { h: pair[1].h, d: pair[1].d, a: pair[1].a },
        toward: p.toward, amount: p.amount,
        weightedAmount: p.amount * weights[pair[0]]
      });
    });
    if (scores.odds) {
      var p = pushOf(scores.odds);
      parts.push({
        name: NAMES.odds, key: "odds", weight: weights.odds,
        lean: { h: scores.odds.h, d: scores.odds.d, a: scores.odds.a },
        toward: p.toward, amount: p.amount,
        weightedAmount: p.amount * weights.odds
      });
    }
    var predIdx = 0;
    for (var i = 1; i < 3; i++) if (probs[i] > probs[predIdx]) predIdx = i;
    return {
      match: { home: match.home && match.home.name, away: match.away && match.away.name },
      probs: probs.slice(),
      predicted: OUT[predIdx],
      combinedLean: { h: lean.h, d: lean.d, a: lean.a },
      weights: { strength: weights.strength, matchup: weights.matchup, momentum: weights.momentum, odds: weights.odds },
      parts: parts
    };
  };

  LY.diagnose = function (prediction, actual) {
    var trace = prediction.trace;
    var parts = trace.parts.slice().sort(function (a, b) { return b.weightedAmount - a.weightedAmount; });
    var top = parts[0];
    var wrong = parts.filter(function (p) { return p.toward !== actual; });
    var right = parts.filter(function (p) { return p.toward === actual; });
    var correct = trace.predicted === actual;
    var note = correct
      ? "猜对了，" + top.name + "往" + OUT_CN[top.toward] + "推得最狠。"
      : "猜错了，" + top.name + "往" + OUT_CN[top.toward] + "推得最狠，但实际是" + OUT_CN[actual] + "。" +
        (wrong.length ? "推错的还有" + wrong.map(function (p) { return p.name; }).join("、") + "。" : "") +
        (right.length ? "推对的是" + right.map(function (p) { return p.name; }).join("、") + "。" : "没有一股流推对。");
    return {
      correct: correct, predicted: trace.predicted, actual: actual,
      topPush: { name: top.name, toward: top.toward, amount: top.weightedAmount },
      wrongPushes: wrong.map(function (p) { return { name: p.name, toward: p.toward, amount: p.weightedAmount }; }),
      rightPushes: right.map(function (p) { return { name: p.name, toward: p.toward, amount: p.weightedAmount }; }),
      note: note
    };
  };
})(typeof window !== "undefined" ? window : globalThis);
