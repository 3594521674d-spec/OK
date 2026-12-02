/* FootballModel: Elo -> Dixon-Coles Poisson -> ML -> blend -> calibrate.
   Ported from engine/model.py — same pipeline, same order, same genes:
     1. Elo ratings stream through the training matches.
     2. Dixon-Coles attack/defence fit on the training window
        (FB.fitDixonColes, half_life/rho/home_adv from the genome).
     3. Pre-match features built leakage-safe (build BEFORE updating
        state), ML = FB.MLEnsemble (see js/ml.js for why it is logistic
        regression, not XGBoost/LightGBM).
     4. Three-bucket blend with genome weights.
     5. Calibration: goal-bias half correction + draw inflation on the
        score-matrix diagonal, capped by the genome.
     6. Most-likely scoreline from the 7x7 matrix with s3's two fixes.
   Fitness (used by evolution): number of test matches where the pick
   matches the actual outcome. Counts only.
   =====================================================================
   DC FIT CACHE (approximation — read this before changing the key):
   model.fit runs fitDixonColes on every call, and evolution evaluates
   16 genomes per generation, so an uncached run pays ~16 DC fits per
   generation (~1 s each on 7440 matches). The cache keys on the genes
   that feed the fit, rounded to a coarse precision:
     dc_half_life -> nearest 25 days, dc_rho -> nearest 0.05,
     dc_home_adv -> nearest 0.1.
   This is a valid approximation because the fitted model is, to
   optimizer tolerance, a function of half_life ALONE: half_life sets
   the time-decay weights of the matches, while dc_rho / dc_home_adv
   are only the L-BFGS *starting values* for the fitted rho / gamma —
   the optimizer fits those two parameters from the data, it does not
   take them from the genome. Two fits that differ only in starting
   point converge to (nearly) the same optimum; A-group measured the
   JS-vs-Python NLL gap at 0.003 with two different optimizers, i.e.
   the optimum is stable and the flat valley moves predictions by far
   less than the gene-to-gene differences evolution is selecting on.
   That is also why rho / home_adv are rounded MORE coarsely than
   half_life: rounding them only moves the starting point, so a coarse
   bucket costs nothing, while rounding half_life to 25 days does move
   the weights slightly (a 1000-day-old match weighs
   exp(-ln2*1000/390) vs /400 — ~2% relative), which is the one real
   approximation here; it is the price of making evolution runnable,
   and it only ever reuses a fit for a *nearby* half_life, never a
   distant one. (First version used rho 0.02 / home_adv 0.05 and a
   24-entry cap: only 22/86 hits, because crossover recombines the
   three genes into triples no parent ever had. Coarsening rho/home_adv
   collapses those triples onto cached buckets.)
   The key also carries a fingerprint of the training data (row count
   + first/last date + FNV-1a hash of date/home/away/goals), so a fit
   made on one training window is never reused for another. The cached
   DixonColes object is read-only after fitting (expectedGoals / probs
   / scoreMatrix do not mutate it), so sharing it across models is safe.
   Cap 64 entries, FIFO eviction. Stats in FB.dcCacheStats.
   =====================================================================
   League params: FB.LEAGUE_PARAMS (js/leagues.js) + the tournament ->
   league-key mapping copied from model.py. Same as Python, the pipeline
   itself does not consume league params (model.py loads the table but
   never calls league_params() in fit/predict) — the functions are
   ported for parity so the app can use them.
   Plain <script> module on the global FB namespace — no ES modules,
   no build step. */
(function (global) {
  "use strict";
  var FB = global.FB = global.FB || {};

  // Tournament name -> league-params key (s4's table; everything else
  // default). Copied from engine/model.py TOURNAMENT_LEAGUE.
  FB.TOURNAMENT_LEAGUE = [
    ["world cup", "fifa.world"],
    ["euro", "uefa.euro"],
    ["copa am", "conmebol.america"],
    ["champions league", "uefa.champions"],
    ["europa league", "uefa.europa"],
    ["europa conf", "uefa.europa.conf"]
  ];

  FB.leagueFor = function (tournament) {
    var low = (tournament || "").toLowerCase();
    if (low.indexOf("world cup") !== -1 && low.indexOf("qualif") === -1) {
      return "fifa.world";
    }
    for (var i = 0; i < FB.TOURNAMENT_LEAGUE.length; i++) {
      if (low.indexOf(FB.TOURNAMENT_LEAGUE[i][0]) !== -1) {
        return FB.TOURNAMENT_LEAGUE[i][1];
      }
    }
    return null;
  };

  FB.leagueParams = function (tournament) {
    var key = FB.leagueFor(tournament);
    if (key && FB.LEAGUE_PARAMS && FB.LEAGUE_PARAMS.leagues[key]) {
      return FB.LEAGUE_PARAMS.leagues[key];
    }
    return FB.LEAGUE_PARAMS ? FB.LEAGUE_PARAMS.default : null;
  };

  // -- DC fit cache ----------------------------------------------------
  var DC_CACHE_MAX = 64;
  var dcCache = new Map();  // key -> DixonColes model
  FB.dcCacheStats = { hits: 0, misses: 0 };
  FB.clearDcCache = function () {
    dcCache.clear();
    FB.dcCacheStats.hits = 0;
    FB.dcCacheStats.misses = 0;
  };
  FB.dcCacheSize = function () { return dcCache.size; };

  function _dataFingerprint(matches) {
    var h = 2166136261 >>> 0;
    function mixStr(s) {
      for (var i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
      }
    }
    for (var i = 0; i < matches.length; i++) {
      var m = matches[i];
      mixStr(m.date + "|" + m.home + "|" + m.away + "|" +
             m.home_goals + "|" + m.away_goals);
    }
    return matches.length + ":" + (matches.length ? matches[0].date : "") +
      ":" + (matches.length ? matches[matches.length - 1].date : "") +
      ":" + h.toString(36);
  }

  function _dcCacheKey(matches, g) {
    var hl = Math.round(g.dc_half_life / 25) * 25;
    var rho = (Math.round(g.dc_rho / 0.05) * 0.05).toFixed(2);
    var ha = (Math.round(g.dc_home_adv / 0.1) * 0.1).toFixed(1);
    return _dataFingerprint(matches) + "|hl" + hl + "|rho" + rho + "|ha" + ha;
  }

  function _fitDixonColesCached(matches, g) {
    var key = _dcCacheKey(matches, g);
    if (dcCache.has(key)) {
      FB.dcCacheStats.hits++;
      return dcCache.get(key);
    }
    FB.dcCacheStats.misses++;
    var model = FB.fitDixonColes(matches, {
      halfLifeDays: g.dc_half_life,
      rhoInit: g.dc_rho,
      homeAdvInit: g.dc_home_adv
    });
    if (dcCache.size >= DC_CACHE_MAX) {
      dcCache.delete(dcCache.keys().next().value);  // FIFO evict oldest
    }
    dcCache.set(key, model);
    return model;
  }

  // -- shared helpers ----------------------------------------------------
  // Accepts object rows {date,home,away,home_goals,away_goals,tournament,
  // neutral} AND compact array rows [date,home,away,hg,ag,tournament,
  // neutral]; returns sorted object rows. (app.js converts arrays to
  // objects before calling, but fit/evaluate accept both directly.)
  function _normalize(matches) {
    var out = [];
    for (var i = 0; i < matches.length; i++) {
      var r = matches[i];
      if (Array.isArray(r)) {
        if (r.length < 6 || !r[0]) continue;
        out.push({ date: r[0], home: r[1], away: r[2], home_goals: r[3],
                   away_goals: r[4], tournament: r[5] || "Friendly",
                   neutral: !!r[6] });
      } else if (r && r.date && r.home && r.away) {
        out.push({ date: r.date, home: r.home, away: r.away,
                   home_goals: r.home_goals, away_goals: r.away_goals,
                   tournament: r.tournament || "Friendly",
                   neutral: !!r.neutral });
      }
    }
    out.sort(function (a, b) {
      return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0);
    });
    return out;
  }
  FB.normalizeMatches = _normalize;

  function _outcome(hg, ag) {
    return hg > ag ? 0 : (hg < ag ? 2 : 1);
  }

  function _pick(probs, g) {
    // argmax, or s1's draw_aware rule when the gene is on.
    if (g.draw_aware) {
      if (probs[1] >= g.draw_aware_p &&
          probs[1] >= g.draw_aware_ratio * Math.max(probs[0], probs[2])) {
        return 1;
      }
      var order = [0, 1, 2].sort(function (a, b) { return probs[b] - probs[a]; });
      if (probs[order[0]] - probs[order[1]] < 0.12 &&
          probs[1] >= g.draw_aware_p) {
        return 1;
      }
    }
    var best = 0;
    for (var i = 1; i < 3; i++) if (probs[i] > probs[best]) best = i;
    return best;
  }

  function _confidence(pick, probs) {
    if (pick === 1) return "low";
    var op = probs[pick];
    if (op > 0.65) return "high";
    if (op > 0.50) return "medium";
    if (op > 0.35) return "low";
    return "very_low";
  }

  var PICK_LABELS = ["home_win", "draw", "away_win"];

  function FootballModel(genome) {
    // Old saved genomes may lack newer genes: fill with defaults.
    this.g = FB.fillGenome(genome || FB.defaultGenome());
    this.elo = null;
    this.dc = null;
    this.ml = null;
    this.fstate = null;
    this.train_draw_rate = 0.24;
    this.pred_draw_rate = 0.24;
    this.home_bias = 0.0;
    this.away_bias = 0.0;
  }

  // -- fitting ------------------------------------------------------
  FootballModel.prototype.fit = function (trainMatches, nEstimators) {
    if (nEstimators === undefined) nEstimators = 200;
    var g = this.g;
    this.elo = new FB.EloTable(g.elo_k, g.elo_home, g.elo_draw,
                               1500, 0.03, g.elo_gd_weight);
    var matches = _normalize(trainMatches);
    this.dc = _fitDixonColesCached(matches, g);

    // Stream train matches: build features BEFORE updating state (no leak).
    this.fstate = new FB.FeatureState(5);
    var elo = new FB.EloTable(g.elo_k, g.elo_home, g.elo_draw,
                              1500, 0.03, g.elo_gd_weight);
    var X = [], y = [];
    var lamSumH = 0.0, lamSumA = 0.0, ghSum = 0.0, gaSum = 0.0, draws = 0;
    for (var i = 0; i < matches.length; i++) {
      var m = matches[i];
      var feats = this.fstate.features(m.home, m.away, m.date, m.tournament,
                                       m.neutral, elo, this.dc, g);
      var lm = this._lambdas(m.home, m.away, m.neutral, elo);
      lamSumH += lm[0];
      lamSumA += lm[1];
      ghSum += m.home_goals;
      gaSum += m.away_goals;
      if (m.home_goals === m.away_goals) draws++;
      X.push(feats);
      y.push(_outcome(m.home_goals, m.away_goals));
      elo.update(m.home, m.away, m.home_goals, m.away_goals,
                 m.tournament, m.neutral, m.date);
      this.fstate.update(m.home, m.away, m.home_goals, m.away_goals, m.date);
    }
    this.elo = elo;
    var n = Math.max(1, matches.length);
    this.train_draw_rate = draws / n;
    this.home_bias = ghSum / n - lamSumH / n;
    this.away_bias = gaSum / n - lamSumA / n;
    this.ml = new FB.MLEnsemble(nEstimators);
    this.ml.fit(X, y);
    // Mean predicted draw rate on train (for draw inflation).
    var predSum = 0.0, cnt = Math.min(2000, matches.length);
    for (var k = 0; k < cnt; k++) {
      predSum += this.dc.probs(matches[k].home, matches[k].away,
                               matches[k].neutral)[1];
    }
    this.pred_draw_rate = cnt ? predSum / cnt : 0.24;
    return this;
  };

  // -- internal helpers ----------------------------------------------
  FootballModel.prototype._eloXg = function (home, away, neutral) {
    // s3's Elo -> xG fallback, used when DC has no rating for a team.
    var g = this.g;
    var dr = (this.elo.get(home) - this.elo.get(away) +
              (neutral ? 0.0 : g.xg_elo_adv)) / 400.0;
    var lam = g.xg_home_base * Math.pow(10.0, dr * g.xg_exp);
    var mu = g.xg_away_base * Math.pow(10.0, -dr * g.xg_exp);
    return [Math.min(Math.max(lam, 0.4), 3.5),
            Math.min(Math.max(mu, 0.3), 3.5)];
  };

  FootballModel.prototype._lambdas = function (home, away, neutral, elo) {
    // Expected goals, with form boost and bias correction applied.
    var g = this.g;
    elo = elo || this.elo;
    var lam, mu;
    if (Object.prototype.hasOwnProperty.call(this.dc.teams, home) &&
        Object.prototype.hasOwnProperty.call(this.dc.teams, away)) {
      var eg = this.dc.expectedGoals(home, away, neutral);
      lam = eg[0]; mu = eg[1];
    } else {
      var xg = this._eloXg(home, away, neutral);
      lam = xg[0]; mu = xg[1];
    }
    // Form boost (s3): last-5 points/game minus league average 1.4.
    if (this.fstate !== null) {
      var teams = [[home, 1], [away, -1]];
      for (var t = 0; t < 2; t++) {
        var team = teams[t][0], sign = teams[t][1];
        var hist = this.fstate.hist[team];
        if (hist && hist.length >= 3) {
          var pts = 0.0;
          for (var i = 0; i < hist.length; i++) {
            var gf = hist[i][0], ga = hist[i][1];
            pts += gf > ga ? 3.0 : (gf === ga ? 1.0 : 0.0);
          }
          pts /= hist.length;
          var dev = pts - 1.4;
          if (sign > 0) lam += g.form_boost * dev;
          else mu += g.form_boost * dev;
        }
      }
    }
    lam += g.bias_half * this.home_bias;
    mu += g.bias_half * this.away_bias;
    return [Math.max(0.1, lam), Math.max(0.1, mu)];
  };

  FootballModel.prototype._matrixProbs = function (home, away, neutral) {
    // 1X2 probs from the DC score matrix, with draw inflation (s3).
    var lm = this._lambdas(home, away, neutral);
    var lam = lm[0], mu = lm[1];
    var mat = FB.scoreMatrixFromLambda(lam, mu, this.g.dc_rho);
    if (this.pred_draw_rate > 0 &&
        this.train_draw_rate > this.pred_draw_rate) {
      var infl = Math.min(this.train_draw_rate / this.pred_draw_rate,
                          this.g.draw_infl_cap);
      var n = mat.length, total = 0.0;
      for (var i = 0; i < n; i++) {
        mat[i][i] *= infl;
        for (var j = 0; j < n; j++) total += mat[i][j];
      }
      for (i = 0; i < n; i++) {
        for (j = 0; j < n; j++) mat[i][j] /= total;
      }
    }
    var pHome = 0.0, pDraw = 0.0, pAway = 0.0;
    for (i = 0; i < mat.length; i++) {
      for (j = 0; j < mat.length; j++) {
        if (i > j) pHome += mat[i][j];
        else if (i === j) pDraw += mat[i][j];
        else pAway += mat[i][j];
      }
    }
    var s = pHome + pDraw + pAway;
    return [[pHome / s, pDraw / s, pAway / s], mat, [lam, mu]];
  };

  // -- prediction ------------------------------------------------------
  FootballModel.prototype._blendProbs = function (home, away, tournament,
                                                  neutral, date) {
    var g = this.g;
    var eloP = this.elo.probs(home, away, neutral);
    var mp = this._matrixProbs(home, away, neutral);
    var dcP = mp[0], mat = mp[1], lm = mp[2];
    var feats = this.fstate.features(home, away, date, tournament, neutral,
                                     this.elo, this.dc, g);
    var mlP = this.ml.predictProba(feats)[0];
    var w = FB.blendWeights(g);
    var probs = [w[0] * eloP[0] + w[1] * dcP[0] + w[2] * mlP[0],
                 w[0] * eloP[1] + w[1] * dcP[1] + w[2] * mlP[1],
                 w[0] * eloP[2] + w[1] * dcP[2] + w[2] * mlP[2]];
    return [probs, eloP, dcP, mlP, mat, lm];
  };

  FootballModel.prototype.predict = function (home, away, tournament,
                                              neutral, date) {
    var g = this.g;
    tournament = tournament || "";
    neutral = !!neutral;
    if (date === undefined || date === null) date = new Date();
    var bp = this._blendProbs(home, away, tournament, neutral, date);
    var probs = bp[0], eloP = bp[1], dcP = bp[2], mlP = bp[3],
        mat = bp[4], lm = bp[5];
    var lam = lm[0], mu = lm[1];
    if (neutral) {
      // s1: neutral matches — predict both directions and average.
      var bpB = this._blendProbs(away, home, tournament, neutral, date);
      var probsB = bpB[0];
      probs = [(probs[0] + probsB[2]) / 2.0,
               (probs[1] + probsB[1]) / 2.0,
               (probs[2] + probsB[0]) / 2.0];
      var s = probs[0] + probs[1] + probs[2];
      probs = [probs[0] / s, probs[1] / s, probs[2] / s];
    }
    var pick = _pick(probs, g);
    // Most likely scoreline from the matrix + s3's two fixes.
    var best = -1, bestV = -Infinity;
    for (var i = 0; i < mat.length; i++) {
      for (var j = 0; j < mat.length; j++) {
        if (mat[i][j] > bestV) { bestV = mat[i][j]; best = i * mat.length + j; }
      }
    }
    var sh = Math.floor(best / mat.length), sa = best % mat.length;
    if (lam >= g.score_home_thr && Math.round(lam) > sh) sh = Math.round(lam);
    if (mu >= g.score_away_thr && Math.round(mu) > sa) sa = Math.round(mu);
    if (Math.abs(lam - mu) < g.score_gap && sh !== sa) {
      var diag = 0.0;
      for (var d = 0; d < mat.length; d++) diag += mat[d][d];
      if (diag > mat[sh][sa] * g.score_draw_mult) {
        var dd = Math.max(1, Math.round((lam + mu) / 2.0));
        sh = dd; sa = dd;
      }
    }
    function r3(v) { return Math.round(v * 1000) / 1000; }
    return {
      home: home, away: away, tournament: tournament,
      p_home: r3(probs[0]), p_draw: r3(probs[1]), p_away: r3(probs[2]),
      pick: pick, pick_label: PICK_LABELS[pick],
      score: [sh, sa],
      lambda_home: Math.round(lam * 100) / 100,
      lambda_away: Math.round(mu * 100) / 100,
      confidence: _confidence(pick, probs),
      elo_p: [r3(eloP[0]), r3(eloP[1]), r3(eloP[2])],
      dc_p: [r3(dcP[0]), r3(dcP[1]), r3(dcP[2])],
      ml_p: [r3(mlP[0]), r3(mlP[1]), r3(mlP[2])]
    };
  };

  FootballModel.prototype.observe = function (home, away, hg, ag,
                                              tournament, neutral, date) {
    // Feed a finished match back into the live state (Elo + form).
    this.elo.update(home, away, hg, ag, tournament, neutral, date);
    this.fstate.update(home, away, hg, ag, date);
  };

  // -- walk-forward out-of-sample evaluation ---------------------------
  FootballModel.prototype.evaluate = function (testMatches) {
    // Stream the test set in date order. ML predictions are batched
    // (collect feature rows first, one predictProba call). Returns
    // counts only.
    var rows = _normalize(testMatches);
    var collected = [];
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var neutral = !!r.neutral;
      var eloP = this.elo.probs(r.home, r.away, neutral);
      var mp = this._matrixProbs(r.home, r.away, neutral);
      var feats = this.fstate.features(r.home, r.away, r.date, r.tournament,
                                       neutral, this.elo, this.dc, this.g);
      var row = { elo_p: eloP, dc_p: mp[0], feats: feats,
                  actual: _outcome(r.home_goals, r.away_goals),
                  neutral: neutral };
      if (neutral) {
        // s1 two-direction average: build the swapped match's features
        // from the SAME pre-match state.
        row.elo_p_b = this.elo.probs(r.away, r.home, neutral);
        row.dc_p_b = this._matrixProbs(r.away, r.home, neutral)[0];
        row.feats_b = this.fstate.features(r.away, r.home, r.date,
                                           r.tournament, neutral,
                                           this.elo, this.dc, this.g);
      }
      collected.push(row);
      this.observe(r.home, r.away, r.home_goals, r.away_goals,
                   r.tournament, neutral, r.date);
    }
    var featRows = [];
    for (i = 0; i < collected.length; i++) {
      featRows.push(collected[i].feats);
      if (collected[i].neutral) featRows.push(collected[i].feats_b);
    }
    var mlAll = featRows.length ? this.ml.predictProba(featRows) : [];
    var w = FB.blendWeights(this.g);
    var correct = 0;
    var perPick = [0, 0, 0], perCorrect = [0, 0, 0];
    var rpsSum = 0.0, mi = 0;
    for (i = 0; i < collected.length; i++) {
      var cr = collected[i];
      var mlP = mlAll[mi]; mi++;
      var probs = [w[0] * cr.elo_p[0] + w[1] * cr.dc_p[0] + w[2] * mlP[0],
                   w[0] * cr.elo_p[1] + w[1] * cr.dc_p[1] + w[2] * mlP[1],
                   w[0] * cr.elo_p[2] + w[1] * cr.dc_p[2] + w[2] * mlP[2]];
      if (cr.neutral) {
        var mlPb = mlAll[mi]; mi++;
        var probsB = [w[0] * cr.elo_p_b[0] + w[1] * cr.dc_p_b[0] + w[2] * mlPb[0],
                      w[0] * cr.elo_p_b[1] + w[1] * cr.dc_p_b[1] + w[2] * mlPb[1],
                      w[0] * cr.elo_p_b[2] + w[1] * cr.dc_p_b[2] + w[2] * mlPb[2]];
        probs = [(probs[0] + probsB[2]) / 2.0,
                 (probs[1] + probsB[1]) / 2.0,
                 (probs[2] + probsB[0]) / 2.0];
        var s = probs[0] + probs[1] + probs[2];
        probs = [probs[0] / s, probs[1] / s, probs[2] / s];
      }
      var pick = _pick(probs, this.g);
      var actual = cr.actual;
      perPick[pick]++;
      if (pick === actual) { correct++; perCorrect[pick]++; }
      var cumP0 = probs[0], cumP1 = probs[0] + probs[1];
      var cumA0 = actual <= 0 ? 1.0 : 0.0;
      var cumA1 = actual <= 1 ? 1.0 : 0.0;
      rpsSum += ((cumP0 - cumA0) * (cumP0 - cumA0) +
                 (cumP1 - cumA1) * (cumP1 - cumA1)) / 2.0;
    }
    var n = collected.length;
    return {
      tested: n, correct: correct,
      picked_home: perPick[0], picked_draw: perPick[1],
      picked_away: perPick[2],
      correct_home: perCorrect[0], correct_draw: perCorrect[1],
      correct_away: perCorrect[2],
      rps_mean: Math.round((rpsSum / Math.max(1, n)) * 10000) / 10000
    };
  };

  FB.FootballModel = FootballModel;
  FB._pickProbs = _pick;
  FB._confidence = _confidence;
})(typeof window !== "undefined" ? window : globalThis);
