/* MLEnsemble — the ML bucket of the blend, JS replacement for
   engine/ml.py (XGBoost + LightGBM ensemble).
   =====================================================================
   WHY NOT XGBOOST / LIGHTGBM (option (a) chosen, not (b)):
   - XGBoost and LightGBM are native C++ libraries. They cannot run in
     a browser (no npm package, no WASM build shipped with this project),
     so porting them verbatim is impossible — any JS port has to replace
     them with something that runs on plain JS.
   - Of the two JS-runnable replacements, multinomial logistic
     regression was chosen over a hand-rolled gradient-boosted tree:
       * Speed: fit on 7440 x 33 must finish in < 5 s in Node and stay
         usable in a browser. Full-batch logistic regression is one
         33x3 weight matrix: ~200 flops/row/epoch, ~1 s for 200 epochs.
         A GBDT needs 100-200 trees x 3 classes, each tree scanning
         33 features x 7440 rows for splits (even binned, ~10-50x the
         work), and would blow the budget — and evolution evaluates
         16 genomes per generation, so ML fit time is multiplied by 16.
       * The 33 features are already heavily engineered (Elo probs,
         DC probs/lambdas, form, momentum, head-to-head): most of the
         signal is linear on top of them. The tree ensemble's edge is
         nonlinear interactions between those features, which is real
         but small compared with the Elo/DC buckets — the lab numbers
         bear this out (Python: ml_only 1943 vs dc_only 1939 vs
         elo_dc 1938 on the same 3212 test matches; the buckets are
         within a few fields of each other).
       * Deterministic and tiny: zero-init weights, fixed full-batch
         order, no RNG — same input always gives the same model, and
         the fitted model is 33x3 floats (fits in a snapshot trivially).
       * Robust: softmax + L2, no tree hyperparameters to mis-tune
         (depth, leaves, min-data, binning) in a hand-rolled booster.
   - Trade-off, stated plainly: a linear model cannot learn
     interactions (e.g. "high Elo diff AND low DC draw prob"), so the
     JS backtest is expected to land a few tens of fields below the
     Python XGB+LGBM version. That gap is the price of running in a
     browser; it is measured in VALIDATION_B.md, not hidden.
   =====================================================================
   Interface mirrors Python (method names camelCased to match the rest
   of js/):
     new FB.MLEnsemble(nEstimators)   nEstimators = Adam epochs (default 200,
                                      same default as FootballModel.fit)
     fit(X, y)                        X: n x 33 array, y: 0/1/2
     predictProba(X)                  n x 3 array, rows sum to 1; also
                                      accepts a single 1-D row
   Plain <script> module on the global FB namespace — no ES modules,
   no build step. */
(function (global) {
  "use strict";
  var FB = global.FB = global.FB || {};

  function MLEnsemble(nEstimators) {
    this.nEstimators = (nEstimators === undefined) ? 200 : nEstimators;
    this.nFeatures = 0;
    this.mean = null;   // Float64Array(D)
    this.std = null;    // Float64Array(D)
    this.W = null;      // Float64Array(D * 3), row-major [feature][class]
    this.b = null;      // Float64Array(3)
  }

  // Standardize X (array of arrays) into a flat Float64Array, and store
  // the mean/std for predict-time use.
  MLEnsemble.prototype._standardizeFit = function (X) {
    var n = X.length, D = X[0].length;
    var mean = new Float64Array(D), std = new Float64Array(D);
    var i, j;
    for (i = 0; i < n; i++) {
      var row = X[i];
      for (j = 0; j < D; j++) mean[j] += row[j];
    }
    for (j = 0; j < D; j++) mean[j] /= n;
    for (i = 0; i < n; i++) {
      var r2 = X[i];
      for (j = 0; j < D; j++) {
        var d = r2[j] - mean[j];
        std[j] += d * d;
      }
    }
    for (j = 0; j < D; j++) {
      std[j] = Math.sqrt(std[j] / n);
      if (!(std[j] > 1e-6)) std[j] = 1.0;  // constant feature: don't scale
    }
    var flat = new Float64Array(n * D);
    for (i = 0; i < n; i++) {
      var r3 = X[i];
      for (j = 0; j < D; j++) flat[i * D + j] = (r3[j] - mean[j]) / std[j];
    }
    this.nFeatures = D;
    this.mean = mean;
    this.std = std;
    return flat;
  };

  MLEnsemble.prototype.fit = function (X, y) {
    var n = X.length;
    if (n === 0) throw new Error("MLEnsemble.fit: empty training set");
    var D = X[0].length;
    var Xs = this._standardizeFit(X);
    var W = new Float64Array(D * 3);   // zero init: deterministic
    var b = new Float64Array(3);
    var mW = new Float64Array(D * 3), vW = new Float64Array(D * 3);
    var mb = new Float64Array(3), vb = new Float64Array(3);
    var dW = new Float64Array(D * 3), db = new Float64Array(3);
    var lr = 0.05, beta1 = 0.9, beta2 = 0.999, eps = 1e-8;
    var l2 = 0.01;  // mild L2 on W (mean-gradient scale); bias unpenalized
    var epochs = this.nEstimators;
    var i, j, k, t;
    for (t = 1; t <= epochs; t++) {
      for (j = 0; j < D * 3; j++) dW[j] = 0.0;
      db[0] = db[1] = db[2] = 0.0;
      for (i = 0; i < n; i++) {
        var base = i * D, yi = y[i];
        var z0 = b[0], z1 = b[1], z2 = b[2];
        for (j = 0; j < D; j++) {
          var x = Xs[base + j];
          z0 += x * W[j * 3];
          z1 += x * W[j * 3 + 1];
          z2 += x * W[j * 3 + 2];
        }
        var mx = Math.max(z0, z1, z2);
        var e0 = Math.exp(z0 - mx), e1 = Math.exp(z1 - mx), e2 = Math.exp(z2 - mx);
        var s = e0 + e1 + e2;
        var p0 = e0 / s, p1 = e1 / s, p2 = e2 / s;
        var r0 = p0 - (yi === 0 ? 1 : 0);
        var r1 = p1 - (yi === 1 ? 1 : 0);
        var r2 = p2 - (yi === 2 ? 1 : 0);
        db[0] += r0; db[1] += r1; db[2] += r2;
        for (j = 0; j < D; j++) {
          var xv = Xs[base + j];
          dW[j * 3] += xv * r0;
          dW[j * 3 + 1] += xv * r1;
          dW[j * 3 + 2] += xv * r2;
        }
      }
      var invN = 1.0 / n;
      var bc1 = 1.0 - Math.pow(beta1, t), bc2 = 1.0 - Math.pow(beta2, t);
      for (j = 0; j < D * 3; j++) {
        var g = dW[j] * invN + l2 * W[j];
        mW[j] = beta1 * mW[j] + (1 - beta1) * g;
        vW[j] = beta2 * vW[j] + (1 - beta2) * g * g;
        W[j] -= lr * (mW[j] / bc1) / (Math.sqrt(vW[j] / bc2) + eps);
      }
      for (k = 0; k < 3; k++) {
        var gb = db[k] * invN;
        mb[k] = beta1 * mb[k] + (1 - beta1) * gb;
        vb[k] = beta2 * vb[k] + (1 - beta2) * gb * gb;
        b[k] -= lr * (mb[k] / bc1) / (Math.sqrt(vb[k] / bc2) + eps);
      }
    }
    this.W = W;
    this.b = b;
    return this;
  };

  MLEnsemble.prototype.predictProba = function (X) {
    if (!this.W) throw new Error("MLEnsemble.predictProba: not fitted");
    var single = X.length > 0 && typeof X[0] === "number";
    var rows = single ? [X] : X;
    var D = this.nFeatures;
    var out = new Array(rows.length);
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var z0 = this.b[0], z1 = this.b[1], z2 = this.b[2];
      for (var j = 0; j < D; j++) {
        var x = (row[j] - this.mean[j]) / this.std[j];
        z0 += x * this.W[j * 3];
        z1 += x * this.W[j * 3 + 1];
        z2 += x * this.W[j * 3 + 2];
      }
      var mx = Math.max(z0, z1, z2);
      var e0 = Math.exp(z0 - mx), e1 = Math.exp(z1 - mx), e2 = Math.exp(z2 - mx);
      var s = e0 + e1 + e2;
      out[i] = [e0 / s, e1 / s, e2 / s];
    }
    return out;
  };

  FB.MLEnsemble = MLEnsemble;
})(typeof window !== "undefined" ? window : globalThis);
