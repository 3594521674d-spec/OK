/* Genome: every model parameter that affects predictions.
   Ported verbatim from engine/genome.py (24 genes).
   Plain <script> module on the global FB namespace — no ES modules,
   no build step. */
(function (global) {
  "use strict";
  var FB = global.FB = global.FB || {};

  FB.GENES = [
    // Elo (s1)
    { key: "elo_k", min: 10.0, max: 25.0, default: 15.0 },
    { key: "elo_home", min: 30.0, max: 80.0, default: 50.0 },
    { key: "elo_draw", min: 0.20, max: 0.35, default: 0.28 },
    // Goal-diff weighting of Elo K: 0 = off, 1 = full s1 amplification.
    { key: "elo_gd_weight", min: 0.0, max: 1.0, default: 0.5 },
    // Dixon-Coles (s1/s4)
    { key: "dc_rho", min: -0.18, max: 0.0, default: -0.13 },
    { key: "dc_half_life", min: 25.0, max: 400.0, default: 390.0 },
    { key: "dc_home_adv", min: 0.05, max: 0.60, default: 0.25 },
    // Blend weights (s1 grid-searched: 0.15 / 0.40 / 0.30+0.15)
    { key: "w_elo", min: 0.05, max: 0.40, default: 0.15 },
    { key: "w_dc", min: 0.20, max: 0.60, default: 0.40 },
    { key: "w_ml", min: 0.05, max: 0.50, default: 0.45 },
    // Calibration (s3: draw inflation cap 1.5, bias half-correction 0.5)
    { key: "draw_infl_cap", min: 1.0, max: 1.5, default: 1.5 },
    { key: "bias_half", min: 0.0, max: 1.0, default: 0.5 },
    // Elo -> xG fallback (s3: 65 / 1.45 / 1.15 / 0.22)
    { key: "xg_elo_adv", min: 40.0, max: 90.0, default: 65.0 },
    { key: "xg_home_base", min: 1.20, max: 1.70, default: 1.45 },
    { key: "xg_away_base", min: 0.90, max: 1.40, default: 1.15 },
    { key: "xg_exp", min: 0.15, max: 0.30, default: 0.22 },
    // draw_aware decision rule (s1)
    { key: "draw_aware", min: 0, max: 1, int: true, default: 0 },
    { key: "draw_aware_p", min: 0.15, max: 0.25, default: 0.18 },
    { key: "draw_aware_ratio", min: 0.40, max: 0.70, default: 0.50 },
    // Most-likely-scoreline fixes (s3)
    { key: "score_home_thr", min: 1.20, max: 1.70, default: 1.45 },
    { key: "score_away_thr", min: 1.00, max: 1.50, default: 1.25 },
    { key: "score_gap", min: 0.20, max: 0.50, default: 0.30 },
    { key: "score_draw_mult", min: 0.70, max: 1.00, default: 0.85 },
    // Form boost (s3: 0.12 per point of form deviation)
    { key: "form_boost", min: 0.0, max: 0.25, default: 0.12 }
  ];

  FB.GENE_MAP = {};
  FB.GENES.forEach(function (g) { FB.GENE_MAP[g.key] = g; });

  FB.defaultGenome = function () {
    var g = {};
    FB.GENES.forEach(function (gd) { g[gd.key] = gd.default; });
    return g;
  };

  FB.fillGenome = function (g) {
    var out = {};
    Object.keys(g).forEach(function (k) { out[k] = g[k]; });
    FB.GENES.forEach(function (gd) {
      if (!(gd.key in out)) out[gd.key] = gd.default;
    });
    return out;
  };

  function _fix(gdef, v) {
    v = Math.min(gdef.max, Math.max(gdef.min, v));
    return gdef.int ? Math.round(v) : v;
  }
  FB._fixGene = _fix;

  // rng: an object with random() and optionally randint(a,b) / gauss().
  // Defaults to Math.random-based helpers (gauss via Box-Muller).
  function _defaultRng() {
    return {
      random: function () { return Math.random(); },
      randint: function (a, b) {
        return a + Math.floor(Math.random() * (b - a + 1));
      },
      gauss: function () {
        var u = 0, v = 0;
        while (u === 0) u = Math.random();
        while (v === 0) v = Math.random();
        return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
      }
    };
  }
  FB.defaultRng = _defaultRng;

  FB.randomGenome = function (rng) {
    rng = rng || _defaultRng();
    var g = {};
    FB.GENES.forEach(function (gd) {
      if (gd.int) {
        g[gd.key] = rng.randint
          ? rng.randint(Math.round(gd.min), Math.round(gd.max))
          : Math.round(gd.min) + Math.floor(rng.random() * (gd.max - gd.min + 1));
      } else {
        g[gd.key] = gd.min + rng.random() * (gd.max - gd.min);
      }
    });
    return g;
  };

  FB.crossover = function (a, b, rng) {
    rng = rng || _defaultRng();
    var out = {};
    FB.GENES.forEach(function (gd) {
      out[gd.key] = rng.random() < 0.5 ? a[gd.key] : b[gd.key];
    });
    return out;
  };

  FB.mutate = function (g, rng, p, scale) {
    rng = rng || _defaultRng();
    if (p === undefined) p = 0.18;
    if (scale === undefined) scale = 0.12;
    var out = {};
    Object.keys(g).forEach(function (k) { out[k] = g[k]; });
    var changed = [];
    FB.GENES.forEach(function (gd) {
      if (rng.random() >= p) return;
      var gauss = rng.gauss ? rng.gauss()
        : (function () {
            var u = 0, v = 0;
            while (u === 0) u = Math.random();
            while (v === 0) v = Math.random();
            return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
          })();
      var step = gauss * scale * (gd.max - gd.min);
      out[gd.key] = _fix(gd, g[gd.key] + step);
      if (out[gd.key] !== g[gd.key]) changed.push(gd.key);
    });
    return { genome: out, changed: changed };
  };

  FB.blendWeights = function (g) {
    var s = g.w_elo + g.w_dc + g.w_ml;
    return [g.w_elo / s, g.w_dc / s, g.w_ml / s];
  };
})(typeof window !== "undefined" ? window : globalThis);
