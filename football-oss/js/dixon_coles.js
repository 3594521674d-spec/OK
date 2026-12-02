/* Dixon-Coles (1997) bivariate-Poisson model — ported from
   engine/dixon_coles.py.
   - log lam(home) = attack[home] - defence[away] + home_adv
   - log mu(away)  = attack[away] - defence[home]
   - P(x, y) = tau(x, y) * Poisson(x; lam) * Poisson(y; mu)
   Fitting: weighted maximum likelihood with analytic gradient and
   exponential time-decay weights w = exp(-ln2 * days / half_life),
   sum(attack) = 0 identifiability constraint (n-1 free attack params),
   ridge 1e-4. Python uses scipy L-BFGS-B; browsers have no scipy, so
   this file ships a small projected L-BFGS optimizer (two-loop
   recursion + bound clamping + Armijo backtracking) using the exact
   same objective and analytic gradient (nll_grad). */
(function (global) {
  "use strict";
  var FB = global.FB = global.FB || {};

  var MAX_GOALS_DISPLAY = 6;
  var MAX_GOALS_WIDE = 12;

  FB.tau = function (x, y, lam, mu, rho) {
    if (x === 0 && y === 0) return 1.0 - lam * mu * rho;
    if (x === 0 && y === 1) return 1.0 + lam * rho;
    if (x === 1 && y === 0) return 1.0 + mu * rho;
    if (x === 1 && y === 1) return 1.0 - rho;
    return 1.0;
  };

  // log(k!) for k = 0..12 (max goals needed by the wide grid).
  var LOG_FACT = [0.0];
  for (var _k = 1; _k <= MAX_GOALS_WIDE; _k++) {
    LOG_FACT[_k] = LOG_FACT[_k - 1] + Math.log(_k);
  }
  function poissonPmf(k, lam) {
    return Math.exp(-lam + k * Math.log(lam) - LOG_FACT[k]);
  }

  FB.scoreMatrixFromLambda = function (lam, mu, rho, maxGoals) {
    if (maxGoals === undefined) maxGoals = MAX_GOALS_DISPLAY;
    var n = maxGoals + 1;
    var px = [], py = [], i, j;
    for (i = 0; i < n; i++) { px.push(poissonPmf(i, lam)); py.push(poissonPmf(i, mu)); }
    var mat = [];
    for (i = 0; i < n; i++) {
      mat.push([]);
      for (j = 0; j < n; j++) mat[i].push(px[i] * py[j]);
    }
    if (maxGoals >= 1) {
      mat[0][0] *= 1.0 - lam * mu * rho;
      mat[0][1] *= 1.0 + lam * rho;
      mat[1][0] *= 1.0 + mu * rho;
      mat[1][1] *= 1.0 - rho;
    }
    var total = 0.0;
    for (i = 0; i < n; i++) {
      for (j = 0; j < n; j++) {
        if (mat[i][j] < 0) mat[i][j] = 0;
        total += mat[i][j];
      }
    }
    if (total > 0) {
      for (i = 0; i < n; i++) {
        for (j = 0; j < n; j++) mat[i][j] /= total;
      }
    }
    return mat;
  };

  FB.outcomeFromLambda = function (lam, mu, rho) {
    var wide = FB.scoreMatrixFromLambda(lam, mu, rho, MAX_GOALS_WIDE);
    var pHome = 0.0, pDraw = 0.0, pAway = 0.0, i, j;
    for (i = 0; i <= MAX_GOALS_WIDE; i++) {
      for (j = 0; j <= MAX_GOALS_WIDE; j++) {
        if (i > j) pHome += wide[i][j];
        else if (i === j) pDraw += wide[i][j];
        else pAway += wide[i][j];
      }
    }
    var s = pHome + pDraw + pAway;
    return [pHome / s, pDraw / s, pAway / s];
  };

  function DixonColes(teams, homeAdv, rho, halfLifeDays) {
    this.teams = teams || {};
    this.homeAdv = (homeAdv === undefined) ? 0.25 : homeAdv;
    this.rho = (rho === undefined) ? -0.13 : rho;
    this.halfLifeDays = (halfLifeDays === undefined) ? 390.0 : halfLifeDays;
  }

  DixonColes.prototype._rating = function (team) {
    var r = this.teams[team];
    if (r === undefined || r === null) return [0.0, 0.0];
    return [Number(r.attack), Number(r.defence)];
  };

  DixonColes.prototype.expectedGoals = function (home, away, neutral) {
    var rh = this._rating(home), ra = this._rating(away);
    var gamma = neutral ? 0.0 : this.homeAdv;
    var lam = Math.exp(rh[0] - ra[1] + gamma);
    var mu = Math.exp(ra[0] - rh[1]);
    return [lam, mu];
  };

  DixonColes.prototype.probs = function (home, away, neutral) {
    var eg = this.expectedGoals(home, away, neutral);
    return FB.outcomeFromLambda(eg[0], eg[1], this.rho);
  };

  DixonColes.prototype.scoreMatrix = function (home, away, neutral) {
    var eg = this.expectedGoals(home, away, neutral);
    return FB.scoreMatrixFromLambda(eg[0], eg[1], this.rho);
  };

  FB.DixonColes = DixonColes;

  /* ---- small projected L-BFGS optimizer (no scipy in the browser) ---- */
  function dot(a, b) {
    var s = 0.0;
    for (var i = 0; i < a.length; i++) s += a[i] * b[i];
    return s;
  }

  function lbfgsMinimize(fg, x0, lo, hi, maxIter, memory, gtol, opts) {
    memory = memory || 10;
    gtol = gtol || 1e-7;
    opts = opts || {};
    // ftol: scipy L-BFGS-B stops when the relative function reduction
    // (f^k - f^{k+1}) / max(|f^k|, |f^{k+1}|, 1) <= ftol. Without it the
    // Armijo test drowns in float noise near the optimum (f ~ 1e3, the
    // per-step gain drops below 1e-12) and the search stalls.
    var ftol = (opts.ftol === undefined) ? 1e-10 : opts.ftol;
    var onIter = opts.onIter || null;
    var m = x0.length;
    var x = Float64Array.from(x0);
    var res = fg(x);
    var f = res[0], g = res[1];
    var sList = [], yList = [], rhoList = [];
    var iter = 0, converged = false;

    function projGradNorm(xx, gg) {
      var worst = 0.0;
      for (var i = 0; i < m; i++) {
        var pg = gg[i];
        if ((xx[i] <= lo[i] && gg[i] > 0) || (xx[i] >= hi[i] && gg[i] < 0)) pg = 0;
        if (Math.abs(pg) > worst) worst = Math.abs(pg);
      }
      return worst;
    }

    // Backtracking Armijo search along d from (x, f, g). Returns
    // {cand, fCand, gCand} or null when no decreasing step was found.
    function lineSearch(d, allowAnyDecrease) {
      var t = 1.0, best = null;
      for (var ls = 0; ls < 60; ls++) {
        var cand = new Float64Array(m);
        for (var j = 0; j < m; j++) {
          var v = x[j] + t * d[j];
          cand[j] = Math.min(hi[j], Math.max(lo[j], v));
        }
        var resC = fg(cand);
        var dg = 0.0;
        for (var j2 = 0; j2 < m; j2++) dg += g[j2] * (cand[j2] - x[j2]);
        if (!best || resC[0] < best.fCand) {
          best = { cand: cand, fCand: resC[0], gCand: resC[1] };
        }
        if (resC[0] <= f + 1e-4 * dg) {
          return { cand: cand, fCand: resC[0], gCand: resC[1] };
        }
        t *= 0.5;
        if (t < 1e-12) break;
      }
      // Armijo never bit, but a strictly decreasing step still counts
      // as progress (float noise kills the Armijo margin near optimum).
      if (allowAnyDecrease && best && best.fCand < f) return best;
      return null;
    }

    var tinyCount = 0;
    for (iter = 0; iter < maxIter; iter++) {
      var pgNorm = projGradNorm(x, g);
      if (onIter) onIter(iter, f, pgNorm);
      if (pgNorm < gtol) { converged = true; break; }
      // two-loop recursion -> search direction d = -H g
      var k = sList.length;
      var alpha = new Array(k);
      var q = Float64Array.from(g);
      var i, j;
      for (i = k - 1; i >= 0; i--) {
        alpha[i] = rhoList[i] * dot(sList[i], q);
        for (j = 0; j < m; j++) q[j] -= alpha[i] * yList[i][j];
      }
      var r;
      if (k > 0) {
        var yy = dot(yList[k - 1], yList[k - 1]);
        var sy = dot(sList[k - 1], yList[k - 1]);
        var scale = yy > 0 ? sy / yy : 1.0;
        r = new Float64Array(m);
        for (j = 0; j < m; j++) r[j] = q[j] * scale;
      } else {
        r = q;
      }
      for (i = 0; i < k; i++) {
        var beta = rhoList[i] * dot(yList[i], r);
        for (j = 0; j < m; j++) r[j] += sList[i][j] * (alpha[i] - beta);
      }
      var d = new Float64Array(m);
      for (j = 0; j < m; j++) d[j] = -r[j];

      var step = lineSearch(d, true);
      if (!step) {
        // Stale curvature (flat valley): drop the L-BFGS memory and
        // retry with one projected steepest-descent step. Only stop
        // when even that cannot improve the objective.
        sList = []; yList = []; rhoList = [];
        var d2 = new Float64Array(m);
        for (j = 0; j < m; j++) {
          var pg = g[j];
          if ((x[j] <= lo[j] && g[j] > 0) || (x[j] >= hi[j] && g[j] < 0)) pg = 0;
          d2[j] = -pg;
        }
        step = lineSearch(d2, true);
        if (!step) break;  // cannot improve: stop
      }
      var s = new Float64Array(m), y = new Float64Array(m);
      for (j = 0; j < m; j++) { s[j] = step.cand[j] - x[j]; y[j] = step.gCand[j] - g[j]; }
      var sy2 = dot(s, y);
      if (sy2 > 1e-10) {
        sList.push(s); yList.push(y); rhoList.push(1.0 / sy2);
        if (sList.length > memory) { sList.shift(); yList.shift(); rhoList.shift(); }
      }
      var fPrev = f;
      x = step.cand; f = step.fCand; g = step.gCand;
      // ftol (scipy-style) but only after several consecutive tiny
      // steps: a single small step mid-valley must not stop the run.
      if ((fPrev - f) / Math.max(Math.abs(fPrev), Math.abs(f), 1.0) <= ftol) {
        tinyCount++;
        if (tinyCount >= 5) { converged = true; iter++; break; }
      } else {
        tinyCount = 0;
      }
    }
    return { x: x, f: f, g: g, iterations: iter, converged: converged };
  }
  FB._lbfgsMinimize = lbfgsMinimize;

  /* ---- fit ---- */
  FB.fitDixonColes = function (matches, opts) {
    opts = opts || {};
    var halfLifeDays = (opts.halfLifeDays === undefined) ? 390.0 : opts.halfLifeDays;
    var rhoInit = (opts.rhoInit === undefined) ? -0.05 : opts.rhoInit;
    var homeAdvInit = (opts.homeAdvInit === undefined) ? 0.25 : opts.homeAdvInit;
    var maxIter = (opts.maxIter === undefined) ? 300 : opts.maxIter;

    // Normalize matches: object form {home, away, home_goals, away_goals, date}
    // or compact array form [date, home, away, hg, ag, tournament, neutral].
    var norm = matches.map(function (mm) {
      if (Array.isArray(mm)) {
        return { home: mm[1], away: mm[2], home_goals: mm[3],
                 away_goals: mm[4], date: mm[0] };
      }
      return mm;
    });

    var teamSet = {};
    norm.forEach(function (mm) { teamSet[mm.home] = true; teamSet[mm.away] = true; });
    var teamNames = Object.keys(teamSet).sort();
    var index = {};
    teamNames.forEach(function (nm, i) { index[nm] = i; });
    var n = teamNames.length;
    var N = norm.length;
    var homeIdx = new Int32Array(N), awayIdx = new Int32Array(N);
    var xs = new Float64Array(N), ys = new Float64Array(N);
    var dates = new Array(N);
    for (var i = 0; i < N; i++) {
      homeIdx[i] = index[norm[i].home];
      awayIdx[i] = index[norm[i].away];
      xs[i] = norm[i].home_goals;
      ys[i] = norm[i].away_goals;
      var d = norm[i].date;
      dates[i] = (d === undefined || d === null) ? null
        : (d instanceof Date ? d : new Date(d));
    }

    var ref = null;
    dates.forEach(function (d) { if (d && (!ref || d > ref)) ref = d; });
    var weights = new Float64Array(N);
    if (ref !== null) {
      var xi = Math.log(2.0) / halfLifeDays;
      for (i = 0; i < N; i++) {
        var days = dates[i] === null ? 0.0
          : Math.max(0.0, (ref - dates[i]) / 86400000.0);
        weights[i] = Math.exp(-xi * days);
      }
    } else {
      for (i = 0; i < N; i++) weights[i] = 1.0;
    }

    var m00 = new Uint8Array(N), m01 = new Uint8Array(N),
        m10 = new Uint8Array(N), m11 = new Uint8Array(N);
    for (i = 0; i < N; i++) {
      if (xs[i] === 0 && ys[i] === 0) m00[i] = 1;
      else if (xs[i] === 0 && ys[i] === 1) m01[i] = 1;
      else if (xs[i] === 1 && ys[i] === 0) m10[i] = 1;
      else if (xs[i] === 1 && ys[i] === 1) m11[i] = 1;
    }
    var nFree = n - 1;
    var ridge = 1e-4, eps = 1e-12;

    // theta layout: [attack free (n-1), defence (n), gamma, rho]
    function unpack(theta) {
      var attack = new Float64Array(n), defence = new Float64Array(n);
      var sum = 0.0;
      for (var i = 0; i < nFree; i++) { attack[i] = theta[i]; sum += theta[i]; }
      attack[n - 1] = -sum;
      for (var j = 0; j < n; j++) defence[j] = theta[nFree + j];
      return { attack: attack, defence: defence,
               gamma: theta[nFree + n], rho: theta[nFree + n + 1] };
    }

    function nllGrad(theta) {
      var u = unpack(theta);
      var attack = u.attack, defence = u.defence, gamma = u.gamma, rho = u.rho;
      var lam = new Float64Array(N), mu = new Float64Array(N);
      var logLam = new Float64Array(N), logMu = new Float64Array(N);
      var ll = new Float64Array(N), t = new Float64Array(N);
      var i;
      for (i = 0; i < N; i++) {
        logLam[i] = attack[homeIdx[i]] - defence[awayIdx[i]] + gamma;
        logMu[i] = attack[awayIdx[i]] - defence[homeIdx[i]];
        lam[i] = Math.exp(logLam[i]);
        mu[i] = Math.exp(logMu[i]);
        ll[i] = xs[i] * logLam[i] - lam[i] + ys[i] * logMu[i] - mu[i];
        t[i] = 1.0;
        if (m00[i]) t[i] = 1.0 - lam[i] * mu[i] * rho;
        else if (m01[i]) t[i] = 1.0 + lam[i] * rho;
        else if (m10[i]) t[i] = 1.0 + mu[i] * rho;
        else if (m11[i]) t[i] = 1.0 - rho;
        ll[i] += Math.log(Math.max(t[i], eps));
      }
      var nll = 0.0;
      for (i = 0; i < N; i++) nll -= weights[i] * ll[i];
      for (i = 0; i < nFree + n; i++) nll += ridge * theta[i] * theta[i];

      var dLam = new Float64Array(N), dMu = new Float64Array(N),
          dRho = new Float64Array(N);
      for (i = 0; i < N; i++) {
        if (t[i] <= eps) continue;
        if (m00[i]) {
          dLam[i] = -mu[i] * rho / t[i];
          dMu[i] = -lam[i] * rho / t[i];
          dRho[i] = -lam[i] * mu[i] / t[i];
        } else if (m01[i]) {
          dLam[i] = rho / t[i];
          dRho[i] = lam[i] / t[i];
        } else if (m10[i]) {
          dMu[i] = rho / t[i];
          dRho[i] = mu[i] / t[i];
        } else if (m11[i]) {
          dRho[i] = -1.0 / t[i];
        }
      }
      var gl = new Float64Array(N), gm = new Float64Array(N);
      for (i = 0; i < N; i++) {
        gl[i] = weights[i] * (xs[i] - lam[i] + lam[i] * dLam[i]);
        gm[i] = weights[i] * (ys[i] - mu[i] + mu[i] * dMu[i]);
      }
      var gAttack = new Float64Array(n), gDef = new Float64Array(n);
      for (i = 0; i < N; i++) {
        gAttack[homeIdx[i]] += gl[i];
        gAttack[awayIdx[i]] += gm[i];
        gDef[awayIdx[i]] += -gl[i];
        gDef[homeIdx[i]] += -gm[i];
      }
      var grad = new Float64Array(nFree + n + 2);
      for (i = 0; i < nFree; i++) grad[i] = -(gAttack[i] - gAttack[n - 1]);
      for (i = 0; i < n; i++) grad[nFree + i] = -gDef[i];
      var sumGl = 0.0, sumWRho = 0.0;
      for (i = 0; i < N; i++) { sumGl += gl[i]; sumWRho += weights[i] * dRho[i]; }
      grad[nFree + n] = -sumGl;
      grad[nFree + n + 1] = -sumWRho;
      for (i = 0; i < nFree + n; i++) grad[i] += 2.0 * ridge * theta[i];
      return [nll, grad];
    }

    var theta0 = new Float64Array(nFree + n + 2);
    theta0[nFree + n] = homeAdvInit;
    theta0[nFree + n + 1] = rhoInit;
    var lo = new Float64Array(nFree + n + 2), hi = new Float64Array(nFree + n + 2);
    for (var i = 0; i < nFree + n; i++) { lo[i] = -3.0; hi[i] = 3.0; }
    lo[nFree + n] = -1.0; hi[nFree + n] = 1.0;
    lo[nFree + n + 1] = -0.18; hi[nFree + n + 1] = 0.18;

    var res = lbfgsMinimize(nllGrad, theta0, lo, hi, maxIter,
      (opts.memory === undefined) ? 10 : opts.memory, 1e-7,
      { ftol: (opts.ftol === undefined) ? 1e-10 : opts.ftol,
        onIter: opts.onIter || null });
    var fin = unpack(res.x);
    var teams = {};
    teamNames.forEach(function (nm, i) {
      teams[nm] = { attack: fin.attack[i], defence: fin.defence[i] };
    });
    var model = new DixonColes(teams, fin.gamma, fin.rho, halfLifeDays);
    model.fitInfo = { nll: res.f, iterations: res.iterations,
                      converged: res.converged, nTeams: n, nMatches: N };
    return model;
  };
})(typeof window !== "undefined" ? window : globalThis);
