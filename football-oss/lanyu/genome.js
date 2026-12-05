/* 蓝鱼模型 · 基因
   模型里所有能调的参数都在这张表里，都是基因；以后数据进来，进化只调这些数，不改公式。
   硬规矩不在基因里：赢的一方不超过 43%，另外两个不低于 26%，那是写死的，在 model.js 里。
   纯 <script> 模块，挂在全局 蓝鱼 命名空间下，没有构建步骤。 */
(function (global) {
  "use strict";
  var LY = global.蓝鱼 = global.蓝鱼 || {};
  global.LANYU = LY;

  LY.GENES = [
    // 强度分（2026-12-05 进化后默认值：训练集 1110 场 / 测试集 287 场；原默认 1009/280）
    { key: "str_attack_w", min: 0.2, max: 1.0, default: 0.2 },
    { key: "str_def_w", min: 0.2, max: 1.0, default: 0.23627525198917815 },
    { key: "str_home_bonus", min: 0.0, max: 0.3, default: 0.28486916748874863 },
    { key: "str_draw_pull", min: 0.0, max: 1.0, default: 0.28333957425716794 },
    // 对阵分
    { key: "match_w", min: 0.2, max: 1.5, default: 0.2 },
    { key: "match_draw_pull", min: 0.0, max: 1.0, default: 0.29469350438592123 },
    // 势头分
    { key: "mom_w", min: 0.0, max: 1.5, default: 0.4844851167842465 },
    { key: "mom_cap", min: 0.2, max: 1.0, default: 0.6748738203462202 },
    { key: "mom_draw_pull", min: 0.0, max: 1.0, default: 0.38938896858443683 },
    // 赔率锚
    { key: "odds_anchor_w", min: 0.0, max: 0.6, default: 0.6 },
    // 每场权重的底数（每场再按比赛背景单独调）
    { key: "w_str0", min: 0.1, max: 1.0, default: 0.1 },
    { key: "w_match0", min: 0.1, max: 1.0, default: 0.1 },
    { key: "w_mom0", min: 0.0, max: 1.0, default: 0.04953059983106986 },
    { key: "w_sample_min", min: 3, max: 10, int: true, default: 9 },
    { key: "w_contrast_w", min: 0.0, max: 1.0, default: 0 },
    { key: "w_mom_w", min: 0.0, max: 1.0, default: 0.3691468501535017 },
    // 映射温度
    { key: "map_temp", min: 0.05, max: 0.5, default: 0.42203919892192787 }
  ];

  // 硬规矩（郝爷定的，不进基因）：赢的一方不超过 43%，另外两个不低于 26%。
  LY.WIN_MAX = 0.43;
  LY.OTHER_MIN = 0.26;

  function fix(gd, v) {
    if (typeof v !== "number" || isNaN(v)) v = gd.default;
    if (v < gd.min) v = gd.min;
    if (v > gd.max) v = gd.max;
    if (gd.int) v = Math.round(v);
    return v;
  }

  LY.defaultGenome = function () {
    var g = {};
    LY.GENES.forEach(function (gd) { g[gd.key] = gd.default; });
    return g;
  };

  LY.clampGenome = function (g) {
    var out = {};
    LY.GENES.forEach(function (gd) { out[gd.key] = fix(gd, g ? g[gd.key] : undefined); });
    return out;
  };

  function rand(rng) { return rng ? rng() : Math.random(); }

  LY.randomGenome = function (rng) {
    var g = {};
    LY.GENES.forEach(function (gd) {
      g[gd.key] = fix(gd, gd.min + rand(rng) * (gd.max - gd.min));
    });
    return g;
  };

  // 高斯扰动（Box-Muller），只动一部分基因，动了哪些记下来。
  LY.mutateGenome = function (g, rate, rng) {
    var out = LY.clampGenome(g);
    var changed = [];
    var r = (rate === undefined) ? 0.3 : rate;
    LY.GENES.forEach(function (gd) {
      if (rand(rng) > r) return;
      var u1 = Math.max(1e-9, rand(rng)), u2 = rand(rng);
      var gauss = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      var step = gauss * 0.15 * (gd.max - gd.min);
      var nv = fix(gd, out[gd.key] + step);
      if (nv !== out[gd.key]) { out[gd.key] = nv; changed.push(gd.key); }
    });
    return { genome: out, changed: changed };
  };

  LY.crossoverGenomes = function (a, b, rng) {
    var out = {};
    LY.GENES.forEach(function (gd) {
      out[gd.key] = rand(rng) < 0.5 ? a[gd.key] : b[gd.key];
    });
    return LY.clampGenome(out);
  };
})(typeof window !== "undefined" ? window : globalThis);
