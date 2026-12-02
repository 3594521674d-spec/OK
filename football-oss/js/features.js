/* Pre-match features, leakage-safe by construction — ported verbatim
   from engine/features.py.
   The builder streams matches in date order: for every match it FIRST
   builds the feature vector from the state accumulated so far, and only
   THEN updates the state with the match result.
   Dates are JS Date objects (or ISO strings, converted on entry). */
(function (global) {
  "use strict";
  var FB = global.FB = global.FB || {};

  FB.FEATURE_NAMES = (
    ["elo_diff", "elo_ratio", "elo_ph", "elo_pd", "elo_pa", "elo_eh"]
    .concat(["dc_ph", "dc_pd", "dc_pa", "dc_lam", "dc_mu", "dc_tot", "dc_gd"])
    .concat(["hf_w5", "hf_d5", "hf_l5", "hf_gd5", "hf_gf5", "hf_ga5",
             "af_w5", "af_d5", "af_l5", "af_gd5", "af_gf5", "af_ga5"])
    .concat(["h2h_h", "h2h_d", "h2h_a"])
    .concat(["mom_h", "mom_a"])
    .concat(["is_friendly", "is_neutral", "days_since_h"])
  );

  function _formStats(hist) {
    // hist: array of [gf, ga] most recent first, max 5.
    if (!hist || hist.length === 0) return [0.0, 0.0, 0.0, 0.0, 0.0, 0.0];
    var n = hist.length, w = 0, d = 0, l = 0, gd = 0, gf = 0, ga = 0;
    for (var i = 0; i < n; i++) {
      var a = hist[i][0], b = hist[i][1];
      if (a > b) w++;
      else if (a === b) d++;
      else l++;
      gd += a - b; gf += a; ga += b;
    }
    return [w / n, d / n, l / n, gd / n, gf / n, ga / n];
  }

  function _momentum(hist) {
    // Exponentially weighted recent points (3 win / 1 draw / 0 loss).
    if (!hist || hist.length === 0) return 0.0;
    var total = 0.0, wsum = 0.0;
    for (var i = 0; i < hist.length; i++) {
      var a = hist[i][0], b = hist[i][1];
      var pts = a > b ? 3.0 : (a === b ? 1.0 : 0.0);
      var w = Math.pow(0.7, i);
      total += w * pts;
      wsum += w;
    }
    return wsum ? total / wsum : 0.0;
  }

  function FeatureState(window) {
    this.window = (window === undefined) ? 5 : window;
    this.hist = {};       // team -> [[gf, ga]] most recent first
    this.h2h = {};        // "a\0b" sorted pair -> [outcome from a's view]
    this.lastDate = {};   // team -> Date
  }

  FeatureState.prototype._hist = function (team) {
    if (!Object.prototype.hasOwnProperty.call(this.hist, team)) {
      this.hist[team] = [];
    }
    return this.hist[team];
  };

  FeatureState.prototype._pushHist = function (team, pair) {
    var h = this._hist(team);
    h.unshift(pair);
    if (h.length > this.window) h.length = this.window;
  };

  FeatureState.prototype.update = function (home, away, hg, ag, date) {
    this._pushHist(home, [hg, ag]);
    this._pushHist(away, [ag, hg]);
    var key = [home, away].sort().join("\u0000");
    if (!Object.prototype.hasOwnProperty.call(this.h2h, key)) {
      this.h2h[key] = [];
    }
    var dq = this.h2h[key];
    var sorted0 = [home, away].sort()[0];
    if (home === sorted0) {
      dq.unshift(hg > ag ? 0 : (hg === ag ? 1 : 2));
    } else {
      dq.unshift(hg > ag ? 2 : (hg === ag ? 1 : 0));
    }
    if (dq.length > 10) dq.length = 10;
    this.lastDate[home] = date;
    this.lastDate[away] = date;
  };

  FeatureState.prototype.features = function (home, away, date, tournament,
                                              neutral, eloTable, dcModel, genome) {
    // genome is accepted for signature parity with Python; not used here.
    if (!(date instanceof Date)) date = new Date(date);
    var eloP = eloTable.probs(home, away, neutral);
    var eloPh = eloP[0], eloPd = eloP[1], eloPa = eloP[2];
    var eh = 1.0 / (1.0 + Math.pow(10.0, -(
      eloTable.get(home) - eloTable.get(away)
      + (neutral ? 0.0 : eloTable.homeAdv)) / 400.0));
    var eloDiff = eloTable.get(home) - eloTable.get(away);
    var eloRatio = eloTable.get(home) / Math.max(1.0, eloTable.get(away));
    var dcP = dcModel.probs(home, away, neutral);
    var eg = dcModel.expectedGoals(home, away, neutral);
    var lam = eg[0], mu = eg[1];
    var hf = _formStats(this._hist(home));
    var af = _formStats(this._hist(away));
    var pair = [home, away].sort();
    var pairKey = pair.join("\u0000");
    var dq = this.h2h[pairKey] || [];
    var h2h;
    if (dq.length) {
      var n = dq.length, c0 = 0, c1 = 0, c2 = 0;
      for (var i = 0; i < n; i++) {
        if (dq[i] === 0) c0++;
        else if (dq[i] === 1) c1++;
        else c2++;
      }
      if (home === pair[0]) {
        h2h = [c0 / n, c1 / n, c2 / n];
      } else {
        h2h = [c2 / n, c1 / n, c0 / n];
      }
    } else {
      h2h = [0.0, 0.0, 0.0];
    }
    var momH = _momentum(this._hist(home));
    var momA = _momentum(this._hist(away));
    var low = (tournament || "").toLowerCase();
    var isFriendly = low.indexOf("friendly") !== -1 ? 1.0 : 0.0;
    var last = this.lastDate[home];
    var daysSince;
    if (last === undefined || last === null) {
      daysSince = 30.0;
    } else {
      var lastD = last instanceof Date ? last : new Date(last);
      daysSince = Math.max(0.0, (date - lastD) / 86400000.0);
    }
    daysSince = Math.min(daysSince, 365.0) / 365.0;
    return [
      eloDiff / 400.0, eloRatio, eloPh, eloPd, eloPa, eh,
      dcP[0], dcP[1], dcP[2], lam / 3.0, mu / 3.0,
      (lam + mu) / 6.0, (lam - mu) / 3.0,
      hf[0], hf[1], hf[2], hf[3], hf[4], hf[5],
      af[0], af[1], af[2], af[3], af[4], af[5],
      h2h[0], h2h[1], h2h[2],
      momH / 3.0, momA / 3.0,
      isFriendly, neutral ? 1.0 : 0.0, daysSince
    ];
  };

  FB.FeatureState = FeatureState;
  FB._formStats = _formStats;
  FB._momentum = _momentum;
})(typeof window !== "undefined" ? window : globalThis);
