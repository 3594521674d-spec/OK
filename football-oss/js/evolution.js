/* Genetic evolution, port of engine/evolution.py (itself a port of
   SETS evolution.js). Same mechanics, different fitness:
   - Fitness = out-of-sample correct pick count (model.evaluate).
   - Population 48 (default), elite 8; runner uses pop 16.
   - Tournament selection k=3, uniform crossover, mutate p=0.18 scale=0.12.
   - Immigrant count auto-scales with top-8 diversity (SETS rule):
     diversity <0.05 -> 16, <0.1 -> 12, >0.3 -> 4, else 8.
   - No hard gates. Every generation the top 8 survive; the rest are
     replaced by offspring and immigrants.
   - State stores genomes only; on restore, fitness is re-measured on
     the current data.
   Randomness is a seeded mulberry32 RNG (FB.seededRng), never
   Math.random directly, so a run with the same seed reproduces exactly.
   The rng object implements the interface js/genome.js expects:
   random(), randint(a, b), gauss() (Box-Muller with a spare).
   Plain <script> module on the global FB namespace — no ES modules,
   no build step. */
(function (global) {
  "use strict";
  var FB = global.FB = global.FB || {};

  // mulberry32: small fast seeded PRNG. state is a uint32.
  function _mulberry32(seed) {
    var a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // rng object matching the genome.js contract (random / randint / gauss).
  FB.seededRng = function (seed) {
    var next = _mulberry32(seed === undefined ? 2026 : seed);
    var spare = null;
    return {
      random: function () { return next(); },
      randint: function (a, b) {
        return a + Math.floor(next() * (b - a + 1));
      },
      gauss: function () {
        if (spare !== null) {
          var v = spare;
          spare = null;
          return v;
        }
        var u = 0, w = 0;
        while (u === 0) u = next();
        while (w === 0) w = next();
        var r = Math.sqrt(-2.0 * Math.log(u));
        var th = 2.0 * Math.PI * w;
        spare = r * Math.sin(th);
        return r * Math.cos(th);
      }
    };
  };

  function _genomeKey(g) {
    return FB.GENES.map(function (gd) { return String(g[gd.key]); }).join("|");
  }

  function _diversity(pop) {
    var top8 = pop.slice(0, 8);
    if (top8.length < 2) return 1.0;
    var div = 0.0, pairs = 0;
    for (var a = 0; a < top8.length; a++) {
      for (var b = a + 1; b < top8.length; b++) {
        var d = 0.0;
        for (var i = 0; i < FB.GENES.length; i++) {
          var gd = FB.GENES[i];
          var rng = (gd.max - gd.min) || 1;
          d += Math.abs(top8[a].genome[gd.key] - top8[b].genome[gd.key]) / rng;
        }
        div += d / FB.GENES.length;
        pairs++;
      }
    }
    return pairs ? div / pairs : 1.0;
  }

  function Evolution(evaluator, pop, elite, seed) {
    // evaluator(genome) -> int fitness (correct-pick count).
    this.evaluator = evaluator;
    this.N = (pop === undefined) ? 48 : pop;
    this.E = (elite === undefined) ? 8 : elite;
    this.rng = FB.seededRng(seed === undefined ? 2026 : seed);
    this.gen = 0;
    this.tested = 0;
    this.pop = [];
    this.history = [];
    this.leader = null;
    this._initPop();
  }

  Evolution.prototype._initPop = function () {
    this.pop.push({ genome: FB.defaultGenome(), fit: null,
                    parents: [], changed: [], gen: 0 });
    for (var i = 0; i < this.N - 1; i++) {
      this.pop.push({ genome: FB.randomGenome(this.rng), fit: null,
                      parents: [], changed: [], gen: 0 });
    }
    this._evaluateNew();
    this._rank();
    this.leader = this.pop[0];
  };

  Evolution.prototype._evaluateNew = function () {
    for (var i = 0; i < this.pop.length; i++) {
      var ind = this.pop[i];
      if (ind.fit === null || ind.fit === undefined) {
        ind.fit = this.evaluator(ind.genome);
        this.tested++;
      }
    }
  };

  Evolution.prototype._rank = function () {
    this.pop.sort(function (a, b) { return b.fit - a.fit; });
  };

  Evolution.prototype._tournament = function (pool, k) {
    if (k === undefined) k = 3;
    var best = null;
    for (var i = 0; i < k; i++) {
      var c = pool[Math.floor(this.rng.random() * pool.length)];
      if (best === null || c.fit > best.fit) best = c;
    }
    return best;
  };

  Evolution.prototype.step = function () {
    this.gen++;
    var div = _diversity(this.pop);
    var nImm = div < 0.05 ? 16 : (div < 0.1 ? 12 : (div > 0.3 ? 4 : 8));
    // Small populations still need offspring: cap elites at N//4.
    var nElite = Math.max(2, Math.min(this.E, Math.floor(this.N / 4)));
    var elites = this.pop.slice(0, nElite);
    var immigrants = [];
    for (var i = 0; i < nImm; i++) {
      immigrants.push({ genome: FB.randomGenome(this.rng), fit: null,
                        parents: [], changed: [], gen: this.gen });
    }
    var nOff = this.N - elites.length - immigrants.length;
    var offspring = [];
    for (var j = 0; j < nOff; j++) {
      var a = this._tournament(this.pop);
      var b = this._tournament(this.pop);
      var child = FB.crossover(a.genome, b.genome, this.rng);
      var res = FB.mutate(child, this.rng);
      offspring.push({ genome: res.genome, fit: null,
                       parents: [], changed: res.changed, gen: this.gen });
    }
    this.pop = elites.concat(offspring, immigrants);
    this._evaluateNew();
    this._rank();
    var prev = this.leader;
    this.leader = this.pop[0];
    var rep = { gen: this.gen, best: this.pop[0].fit,
                mean: this.pop.reduce(function (s, x) { return s + x.fit; }, 0) /
                      this.pop.length,
                diversity: Math.round(div * 1000) / 1000,
                immigrants: nImm,
                leader_genome: JSON.parse(JSON.stringify(this.leader.genome)),
                leader_changed: _genomeKey(this.leader.genome) !==
                                _genomeKey(prev.genome) };
    this.history.push(rep);
    if (this.history.length > 500) {
      this.history = this.history.slice(-500);  // only keep the last 500
    }
    return rep;
  };

  Evolution.prototype.snapshot = function () {
    var self = this;
    return { gen: this.gen, tested: this.tested,
             history: this.history.slice(-500),
             pop: this.pop.map(function (x) {
               return { genome: x.genome, fit: x.fit, gen: x.gen };
             }) };
  };

  Evolution.prototype.restore = function (snap) {
    this.gen = snap.gen;
    this.tested = snap.tested || 0;
    this.history = snap.history || [];
    // Old saved genomes may lack newer genes: fill with defaults,
    // keep the saved evolution progress (gen, population).
    this.pop = snap.pop.map(function (x) {
      return { genome: FB.fillGenome(x.genome), fit: null,
               parents: [], changed: [], gen: x.gen || 0 };
    });
    // Genomes only: re-measure fitness on current data.
    this._evaluateNew();
    this._rank();
    this.leader = this.pop[0];
  };

  FB.Evolution = Evolution;
  FB._genomeKey = _genomeKey;
  FB._diversity = _diversity;
})(typeof window !== "undefined" ? window : globalThis);
