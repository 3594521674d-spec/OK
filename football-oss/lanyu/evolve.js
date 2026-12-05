/* 蓝鱼模型 · 进化口
   基因自己进化的机制：留精英、比武选亲、交叉、变异。
   适应度函数由数据层以后交进来（evolve(pop, fitnessFn)），这里不评、不读数据；
   没交适应度函数，进化不跑。 */
(function (global) {
  "use strict";
  var LY = global.蓝鱼 = global.蓝鱼 || {};

  // 可复现的随机数（mulberry32），手机上跑也一样。
  LY.rng = function (seed) {
    var a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  LY.evolve = function (population, fitnessFn, opts) {
    opts = opts || {};
    var rng = opts.rng || Math.random;
    var elite = (opts.elite === undefined) ? 2 : opts.elite;
    var tour = opts.tournamentSize || 3;
    var rate = (opts.mutationRate === undefined) ? 0.3 : opts.mutationRate;
    if (typeof fitnessFn !== "function") throw new Error("蓝鱼进化需要数据层交适应度函数进来");
    var scored = population.map(function (g) { return { genome: LY.clampGenome(g), fitness: fitnessFn(g) }; });
    scored.sort(function (a, b) { return b.fitness - a.fitness; });
    var next = [];
    for (var i = 0; i < Math.min(elite, scored.length); i++) next.push(scored[i].genome);
    function tournament() {
      var best = null;
      for (var k = 0; k < tour; k++) {
        var c = scored[Math.floor(rng() * scored.length)];
        if (!best || c.fitness > best.fitness) best = c;
      }
      return best.genome;
    }
    while (next.length < population.length) {
      var child = LY.crossoverGenomes(tournament(), tournament(), rng);
      child = LY.mutateGenome(child, rate, rng).genome;
      next.push(child);
    }
    return { population: next, best: scored[0].genome, bestFitness: scored[0].fitness };
  };
})(typeof window !== "undefined" ? window : globalThis);
