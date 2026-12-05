/* 蓝鱼模型 · 主算式
   输入一场比赛，输出三个数（主胜/平局/客胜）。
   路子：三股流各给一个倾向 → 每场权重合成 → 温度映射 → 硬规矩定型。
   硬规矩：赢的不超过 43%，另外两个不低于 26%；多出来的点按原来比例分，不平均分。 */
(function (global) {
  "use strict";
  var LY = global.蓝鱼 = global.蓝鱼 || {};

  // 定型：先托底（低于 26% 的补到 26%，从超过 26% 的部分按比例扣），
  // 再封顶（超过 43% 的砍到 43%，多出来的按原来比例分给另外两个），
  // 最后归一，几轮下来一定收进框里。
  LY.shape = function (p) {
    var out = [p[0], p[1], p[2]];
    var i, iter;
    for (iter = 0; iter < 10; iter++) {
      var s = out[0] + out[1] + out[2];
      out[0] /= s; out[1] /= s; out[2] /= s;
      // 托底
      var need = 0;
      for (i = 0; i < 3; i++) if (out[i] < LY.OTHER_MIN) need += LY.OTHER_MIN - out[i];
      if (need > 0) {
        var excess = 0;
        for (i = 0; i < 3; i++) if (out[i] > LY.OTHER_MIN) excess += out[i] - LY.OTHER_MIN;
        if (excess > 0) {
          for (i = 0; i < 3; i++) {
            if (out[i] < LY.OTHER_MIN) out[i] = LY.OTHER_MIN;
            else out[i] -= need * (out[i] - LY.OTHER_MIN) / excess;
          }
        }
      }
      // 封顶
      var mi = 0;
      for (i = 1; i < 3; i++) if (out[i] > out[mi]) mi = i;
      if (out[mi] > LY.WIN_MAX) {
        var over = out[mi] - LY.WIN_MAX;
        out[mi] = LY.WIN_MAX;
        var o1 = (mi + 1) % 3, o2 = (mi + 2) % 3;
        var os = out[o1] + out[o2];
        out[o1] += over * out[o1] / os;
        out[o2] += over * out[o2] / os;
      }
      s = out[0] + out[1] + out[2];
      out[0] /= s; out[1] /= s; out[2] /= s;
      var mx = Math.max(out[0], out[1], out[2]), mn = Math.min(out[0], out[1], out[2]);
      if (mx <= LY.WIN_MAX + 1e-12 && mn >= LY.OTHER_MIN - 1e-12) break;
    }
    // 收尾：四舍五入到 4 位，差额补到最大的那个上（最大的总有余地，不会顶破 43%）。
    var r = out.map(function (v) { return Math.round(v * 10000) / 10000; });
    var diff = Math.round((1 - (r[0] + r[1] + r[2])) * 10000) / 10000;
    if (diff !== 0) {
      var bi = 0;
      for (i = 1; i < 3; i++) if (r[i] > r[bi]) bi = i;
      r[bi] = Math.round((r[bi] + diff) * 10000) / 10000;
      if (r[bi] > LY.WIN_MAX) {
        // 万一顶破，把多的挪到第二大的上。
        var extra = r[bi] - LY.WIN_MAX;
        r[bi] = LY.WIN_MAX;
        var si = (bi + 1) % 3;
        if (r[si] < r[(bi + 2) % 3]) si = (bi + 2) % 3;
        r[si] = Math.round((r[si] + extra) * 10000) / 10000;
      }
    }
    return r;
  };

  // 分档特征，归一到 0..1：0 赔率果断度，1 风格反差，2 样本量。
  LY.routerFeature = function (scores, weights, g) {
    var f = g.route_feat;
    if (f === 1) return Math.min(1, Math.max(0, weights.contrast / 2));
    if (f === 2) return Math.min(1, Math.max(0, (weights.sampleFactor - 0.3) / 0.7));
    // 默认 0：赔率果断度（去水后最大那个减 1/3，再除以 2/3）
    if (!scores.odds || !scores.odds.implied) return 0;
    var m = Math.max(scores.odds.implied[0], scores.odds.implied[1], scores.odds.implied[2]);
    return Math.min(1, Math.max(0, (m - 1 / 3) / (2 / 3)));
  };

  // 合成：0 加权和，1 最强一股说了算，2 中位数。
  LY.combineLean = function (active, rule) {
    if (rule === 1) {
      var best = null, bestScore = -Infinity;
      active.forEach(function (a) {
        var spread = Math.max(a.lean.h, a.lean.d, a.lean.a) - Math.min(a.lean.h, a.lean.d, a.lean.a);
        var sc = a.weight * spread;
        if (sc > bestScore) { bestScore = sc; best = a; }
      });
      return { lean: { h: best.lean.h, d: best.lean.d, a: best.lean.a }, chosenKey: best.key };
    }
    if (rule === 2) {
      var n = active.length;
      function med(vals) {
        var v = vals.slice().sort(function (x, y) { return x - y; });
        if (n === 1) return v[0];
        if (n % 2 === 1) return v[(n - 1) / 2];
        return (v[n / 2 - 1] + v[n / 2]) / 2;
      }
      return {
        lean: {
          h: med(active.map(function (a) { return a.lean.h; })),
          d: med(active.map(function (a) { return a.lean.d; })),
          a: med(active.map(function (a) { return a.lean.a; }))
        }, chosenKey: null
      };
    }
    // 默认 0：加权和
    var lean = { h: 0, d: 0, a: 0 };
    active.forEach(function (a) {
      lean.h += a.weight * a.lean.h;
      lean.d += a.weight * a.lean.d;
      lean.a += a.weight * a.lean.a;
    });
    return { lean: lean, chosenKey: null };
  };

  LY.predict = function (match, genome) {
    var g = LY.clampGenome(genome || LY.defaultGenome());
    var hf = LY.normalizeForm(match.home && match.home.form);
    var af = LY.normalizeForm(match.away && match.away.form);
    var s = {
      strength: LY.scores.strength(hf, af, g),
      matchup: LY.scores.matchup(hf, af, g),
      momentum: LY.scores.momentum(hf, af, g),
      odds: LY.scores.odds(match.odds)
    };
    var w = LY.weightsFor(match, g);
    // 分档：按比赛背景选 A 档还是 B 档（策略基因定的）。
    var feat = LY.routerFeature(s, w, g);
    var profile = (feat > g.route_thr) ? "B" : "A";
    var use = (profile === "B")
      ? { strength: g.b_str, matchup: g.b_match, momentum: g.b_mom, odds: g.b_odds, combine: g.b_combine }
      : { strength: g.s_str, matchup: g.s_match, momentum: g.s_mom, odds: g.s_odds, combine: g.s_combine };
    // 激活的流：关掉的流不参与，权重在激活的流之间重归一。
    var active = [];
    [["strength", s.strength], ["matchup", s.matchup], ["momentum", s.momentum]].forEach(function (pair) {
      if (use[pair[0]]) active.push({ key: pair[0], lean: pair[1], weight: w[pair[0]] });
    });
    if (s.odds && use.odds) active.push({ key: "odds", lean: s.odds, weight: w.odds });
    if (active.length === 0) {
      // 全关的退路：回到全开（现在的打法），不让基因组算出空结果。
      [["strength", s.strength], ["matchup", s.matchup], ["momentum", s.momentum]].forEach(function (pair) {
        active.push({ key: pair[0], lean: pair[1], weight: w[pair[0]] });
      });
      if (s.odds) active.push({ key: "odds", lean: s.odds, weight: w.odds });
      use.combine = 0;
    }
    var wsum = 0;
    active.forEach(function (a) { wsum += a.weight; });
    if (!(wsum > 0)) wsum = 1;
    active.forEach(function (a) { a.weight = a.weight / wsum; });
    var combined = LY.combineLean(active, use.combine);
    var lean = combined.lean;
    var t = g.map_temp;
    var eh = Math.exp(lean.h / t), ed = Math.exp(lean.d / t), ea = Math.exp(lean.a / t);
    var sum = eh + ed + ea;
    var probs = LY.shape([eh / sum, ed / sum, ea / sum]);
    var trace = LY.trace(match, s, w, lean, probs, {
      profile: profile, combine: use.combine, routerFeature: feat,
      activeKeys: active.map(function (a) { return a.key; }),
      chosenKey: combined.chosenKey,
      effWeights: active.reduce(function (o, a) { o[a.key] = a.weight; return o; }, {})
    });
    return { probs: probs, home: probs[0], draw: probs[1], away: probs[2], trace: trace };
  };

  // 一场比赛绑一个基因组，方便面板直接用。
  LY.createPredictor = function (genome) {
    var g = LY.clampGenome(genome || LY.defaultGenome());
    return function (match) { return LY.predict(match, g); };
  };
})(typeof window !== "undefined" ? window : globalThis);
