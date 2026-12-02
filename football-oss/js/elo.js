/* Dynamic Elo ratings, s1's formulation — ported verbatim from
   engine/elo.py.
   - E_home = 1 / (1 + 10^(-dr/400)), dr = rh - ra + home_adv (0 neutral)
   - K = k_base * count_factor * goal_diff_mult * (tournament_weight / 40)
   - Goal-diff multiplier: 1 goal 1.0, 2 goals 1.5, 3 goals 1.75,
     4 goals 1.875, then +0.125 per extra goal.
   - New-team acceleration: fewer than 5 matches -> count_factor 1.5.
   - Draw model: P(draw) = draw_base * exp(-|dr| / 400); win probs split
     the remainder around E_home.
   NOTE (as in Python): EloTable takes a decay_per_year argument but
   update() never applies it — faithfully reproduced, no decay added. */
(function (global) {
  "use strict";
  var FB = global.FB = global.FB || {};

  FB.TOURNAMENT_WEIGHTS = [
    ["world cup", 60.0, true],   // (substring, weight, is_finals_only)
    ["euro", 50.0, false],
    ["copa am", 50.0, false],
    ["african cup", 50.0, false],
    ["asian cup", 50.0, false],
    ["confederations", 50.0, false],
    ["qualif", 40.0, false],
    ["nations league", 40.0, false]
  ];

  FB.tournamentWeight = function (name) {
    var low = (name || "").toLowerCase();
    if (low.indexOf("world cup") !== -1 && low.indexOf("qualif") === -1) {
      return 60.0;
    }
    for (var i = 0; i < FB.TOURNAMENT_WEIGHTS.length; i++) {
      var sub = FB.TOURNAMENT_WEIGHTS[i][0];
      if (low.indexOf(sub) !== -1) return FB.TOURNAMENT_WEIGHTS[i][1];
    }
    return 20.0;  // friendly / other
  };

  FB.goalDiffMult = function (gd) {
    gd = Math.abs(Math.trunc(gd));
    if (gd <= 1) return 1.0;
    if (gd === 2) return 1.5;
    if (gd === 3) return 1.75;
    return 1.875 + 0.125 * (gd - 4);
  };

  function EloTable(kBase, homeAdv, drawBase, initRating, decayPerYear, gdWeight) {
    this.kBase = (kBase === undefined) ? 15.0 : kBase;
    this.homeAdv = (homeAdv === undefined) ? 50.0 : homeAdv;
    this.drawBase = (drawBase === undefined) ? 0.28 : drawBase;
    this.init = (initRating === undefined) ? 1500.0 : initRating;
    this.decay = (decayPerYear === undefined) ? 0.03 : decayPerYear;
    // Gene (2026-12-02): 0 = plain Elo (goal-diff multiplier ignored),
    // 1 = full s1 goal-diff amplification, in-between = partial.
    this.gdWeight = (gdWeight === undefined) ? 0.5 : gdWeight;
    this.rating = {};
    this.played = {};
    this.lastDate = {};
  }

  EloTable.prototype._gdMult = function (gd) {
    return 1.0 + this.gdWeight * (FB.goalDiffMult(gd) - 1.0);
  };

  EloTable.prototype.get = function (team) {
    return Object.prototype.hasOwnProperty.call(this.rating, team)
      ? this.rating[team] : this.init;
  };

  EloTable.prototype.probs = function (home, away, neutral) {
    var dr = this.get(home) - this.get(away) + (neutral ? 0.0 : this.homeAdv);
    var eHome = 1.0 / (1.0 + Math.pow(10.0, -dr / 400.0));
    var pDraw = this.drawBase * Math.exp(-Math.abs(dr) / 400.0);
    var pHome = Math.max(0.0, eHome - pDraw / 2.0);
    var pAway = Math.max(0.0, (1.0 - eHome) - pDraw / 2.0);
    var s = pHome + pDraw + pAway;
    return [pHome / s, pDraw / s, pAway / s];
  };

  EloTable.prototype.update = function (home, away, homeGoals, awayGoals,
                                        tournament, neutral, date) {
    var rh = this.get(home), ra = this.get(away);
    var dr = rh - ra + (neutral ? 0.0 : this.homeAdv);
    var eHome = 1.0 / (1.0 + Math.pow(10.0, -dr / 400.0));
    var sHome;
    if (homeGoals > awayGoals) sHome = 1.0;
    else if (homeGoals < awayGoals) sHome = 0.0;
    else sHome = 0.5;
    var gd = homeGoals - awayGoals;
    var gdMult = this._gdMult(gd);
    var w = FB.tournamentWeight(tournament) / 40.0;
    var kHome = this.kBase
      * ((this.played[home] || 0) < 5 ? 1.5 : 1.0) * gdMult * w;
    var kAway = this.kBase
      * ((this.played[away] || 0) < 5 ? 1.5 : 1.0) * gdMult * w;
    this.rating[home] = rh + kHome * (sHome - eHome);
    this.rating[away] = ra + kAway * ((1.0 - sHome) - (1.0 - eHome));
    this.played[home] = (this.played[home] || 0) + 1;
    this.played[away] = (this.played[away] || 0) + 1;
    if (date !== undefined && date !== null) {
      this.lastDate[home] = date;
      this.lastDate[away] = date;
    }
  };

  EloTable.prototype.snapshot = function () {
    return [
      Object.assign({}, this.rating),
      Object.assign({}, this.played),
      Object.assign({}, this.lastDate)
    ];
  };

  EloTable.prototype.restore = function (snap) {
    this.rating = Object.assign({}, snap[0]);
    this.played = Object.assign({}, snap[1]);
    this.lastDate = Object.assign({}, snap[2]);
  };

  FB.EloTable = EloTable;
})(typeof window !== "undefined" ? window : globalThis);
