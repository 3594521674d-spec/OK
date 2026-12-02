/* Live slot competition, port of engine/slots.py (itself a port of
   SETS app.js refreshSlots()).
   Five slots, each running one genome on the same live results feed.
   After each batch of finished matches, every slot's recent correct-
   pick count is compared:
   - If the best beats the worst by a real gap, the worst slot is
     replaced by a mutated copy of the best.
   - If all five are identical (same genome, same score — no gap at
     all), the worst is replaced by a RANDOM genome. This is the
     clone-breaker: a margin rule deadlocked evolution forever when
     the slots were clones, so identical slots now always get fresh
     blood instead of waiting for a gap that never comes.
   The slots all see the SAME results data — what differs is the genes.
   Plain <script> module on the global FB namespace — no ES modules,
   no build step. */
(function (global) {
  "use strict";
  var FB = global.FB = global.FB || {};

  function LiveSlots(genomes, rng) {
    // genomes: list of 5 genome dicts. rng: object with random() /
    // randint() / gauss() (see FB.seededRng); defaults to the
    // Math.random-based helper from genome.js.
    this.rng = rng || FB.defaultRng();
    this.slots = [];
    var list = genomes || [];
    for (var i = 0; i < Math.min(5, list.length); i++) {
      this.slots.push({ genome: FB.fillGenome(list[i]), recent: 0, total: 0 });
    }
    while (this.slots.length < 5) {
      this.slots.push({ genome: FB.randomGenome(this.rng),
                        recent: 0, total: 0 });
    }
    this.log = [];
  }

  LiveSlots.prototype.scoreBatch = function (results) {
    // results: list of [slotIndex, pickedCorrectlyBool] per match just
    // finished. Each slot's model already made its pick; here we only
    // record whether it was right.
    for (var i = 0; i < results.length; i++) {
      var idx = results[i][0], ok = results[i][1];
      this.slots[idx].total++;
      if (ok) this.slots[idx].recent++;
    }
  };

  LiveSlots.prototype.refresh = function () {
    // Replace the worst slot. Returns a log line (Chinese).
    var scores = this.slots.map(function (s) { return s.recent; });
    var bestI = 0, worstI = 0;
    for (var i = 1; i < 5; i++) {
      if (scores[i] > scores[bestI]) bestI = i;   // first max on ties
      if (scores[i] < scores[worstI]) worstI = i; // first min on ties
    }
    var best = this.slots[bestI];
    var worst = this.slots[worstI];  // keep ref: line uses the OLD score
    var gap = best.recent - worst.recent;
    var child, what;
    if (gap > 0) {
      child = FB.mutate(best.genome, this.rng).genome;
      what = "最好的变异版";
    } else {
      // Identical slots, no gap: random genome breaks the deadlock.
      child = FB.randomGenome(this.rng);
      what = "随机基因（5 个一模一样，打破死局）";
    }
    this.slots[worstI] = { genome: child, recent: 0, total: 0 };
    var line = "槽位 " + (worstI + 1) + "（对 " + worst.recent + " 场）换成" +
               "槽位 " + (bestI + 1) + " 的" + what;
    this.log.push(line);
    return line;
  };

  LiveSlots.prototype.genomes = function () {
    return this.slots.map(function (s) {
      var g = {};
      Object.keys(s.genome).forEach(function (k) { g[k] = s.genome[k]; });
      return g;
    });
  };

  FB.LiveSlots = LiveSlots;
})(typeof window !== "undefined" ? window : globalThis);
