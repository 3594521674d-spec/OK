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
    var lean = { h: 0, d: 0, a: 0 };
    [["strength", s.strength], ["matchup", s.matchup], ["momentum", s.momentum]].forEach(function (pair) {
      var wk = w[pair[0]];
      lean.h += wk * pair[1].h;
      lean.d += wk * pair[1].d;
      lean.a += wk * pair[1].a;
    });
    if (s.odds) {
      lean.h += w.odds * s.odds.h;
      lean.d += w.odds * s.odds.d;
      lean.a += w.odds * s.odds.a;
    }
    var t = g.map_temp;
    var eh = Math.exp(lean.h / t), ed = Math.exp(lean.d / t), ea = Math.exp(lean.a / t);
    var sum = eh + ed + ea;
    var probs = LY.shape([eh / sum, ed / sum, ea / sum]);
    var trace = LY.trace(match, s, w, lean, probs);
    return { probs: probs, home: probs[0], draw: probs[1], away: probs[2], trace: trace };
  };

  // 一场比赛绑一个基因组，方便面板直接用。
  LY.createPredictor = function (genome) {
    var g = LY.clampGenome(genome || LY.defaultGenome());
    return function (match) { return LY.predict(match, g); };
  };
})(typeof window !== "undefined" ? window : globalThis);
