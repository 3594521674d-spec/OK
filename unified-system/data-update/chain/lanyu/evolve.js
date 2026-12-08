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

  // 策略签名：离散策略基因的组合。签名相同 = 同一个策略（数值不同不算不同策略）。
  // 用来防克隆：精英位里同一策略只留最好的一个，不让一套策略占满。
  LY.strategySig = function (g) {
    var gg = LY.clampGenome(g);
    return [gg.s_str, gg.s_match, gg.s_mom, gg.s_odds, gg.s_combine,
            gg.b_str, gg.b_match, gg.b_mom, gg.b_odds, gg.b_combine,
            gg.route_feat].join(",");
  };

  // 策略移植：留着调好的数值，只换策略基因（离散基因重抽，分档阈值也重抽）。
  // “数值不动、策略换掉”，是“策略不行就换”的最小动作。
  LY.strategyTransplant = function (g, rng) {
    var out = LY.clampGenome(g);
    var r = rng || Math.random;
    LY.GENES.forEach(function (gd) {
      if (!gd.disc) return;
      out[gd.key] = gd.min + Math.floor(r() * (gd.max - gd.min + 1));
    });
    out.route_thr = r();
    return LY.clampGenome(out);
  };

  // 自动删基因（郝爷 2026-12-05 定：影响对错的基因不用等他提醒，系统自己删）。
  // “关”值：连续基因设 0（mom_cap 设 1.0=不封顶，w_sample_min 设 3=最小）；
  // map_temp 是结构参数（温度），策略基因是开关（打法），都不进自动删。
  LY.GENE_OFF = {
    str_attack_w: 0, str_def_w: 0, str_home_bonus: 0,
    match_w: 0, mom_w: 0, mom_cap: 1.0,
    odds_anchor_w: 0,
    w_str0: 0, w_match0: 0, w_mom0: 0, w_sample_min: 3,
    w_mom_w: 0
  };

  // 自动剪枝：拿适应度函数逐个试，把基因设为“关”；
  // 关掉后适应度涨了 = 这个基因在带偏预测、让预测变错，直接删（设为关值）。
  // 只删“关掉就涨”的（严格大于），不删“关掉不变”的（中性的留给定期检查脚本用全量回测定）。
  // 返回 { genome: 剪完的基因组（有害基因已设为关值）, deleted: [删掉的基因 key], baseFitness }。
  // 注意：这里只做“软删”（基因组里的值设为关），真正从基因表里拿掉（改 genome.js）
  // 由 lanyu-backtest/prune-genes.js 做（它能改文件、能跑全量回测验证）。
  LY.autoPrune = function (genome, fitnessFn, opts) {
    opts = opts || {};
    if (typeof fitnessFn !== "function") throw new Error("自动剪枝需要适应度函数");
    var base = LY.clampGenome(genome);
    var baseFit = fitnessFn(base);
    var pruned = LY.clampGenome(base);
    var deleted = [];
    Object.keys(LY.GENE_OFF).forEach(function (key) {
      var gd = null;
      LY.GENES.forEach(function (x) { if (x.key === key) gd = x; });
      if (!gd) return; // 基因表里已经没有了（删过了）
      var off = LY.GENE_OFF[key];
      var origMin = gd.min;
      if (off < origMin) gd.min = off; // 临时放开下限，让 clamp 能放进关值
      var variant = LY.clampGenome(base);
      variant[key] = off;
      variant = LY.clampGenome(variant);
      gd.min = origMin; // 恢复
      var fit = fitnessFn(variant);
      if (fit > baseFit) {
        deleted.push(key);
        pruned[key] = off;
        pruned = LY.clampGenome(pruned);
      }
    });
    return { genome: pruned, deleted: deleted, baseFitness: baseFit };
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
    // 精英：开策略多样性时，同一策略签名只留最好的一个（不让克隆策略占满精英位）；
    // 不开时跟原来一样，留前 elite 个。
    var seenSig = {};
    var ei = 0;
    var eliteCount = Math.min(elite, scored.length);
    while (next.length < eliteCount && ei < scored.length) {
      var cand = scored[ei++];
      if (opts.strategyDiversity) {
        var sig = LY.strategySig(cand.genome);
        if (seenSig[sig]) continue;
        seenSig[sig] = true;
      }
      next.push(cand.genome);
    }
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
    // 移民：策略移植（数值留着、策略换掉），替换队尾的孩子，不动精英位。
    var nImm = opts.immigrants || 0;
    if (nImm > 0) {
      var src = opts.immigrantSource ? LY.clampGenome(opts.immigrantSource) : scored[0].genome;
      var room = next.length - Math.min(elite, scored.length);
      var rep = Math.min(nImm, Math.max(0, room));
      for (var k = 0; k < rep; k++) {
        next[next.length - 1 - k] = LY.strategyTransplant(src, rng);
      }
    }
    return { population: next, best: scored[0].genome, bestFitness: scored[0].fitness };
  };

  // 自动换策略的完整循环：跑若干代，盯着最好适应度；
  // 连续 stallGens 代不涨 = “策略不行”，自动换策略：
  //   先跑自动剪枝（LY.autoPrune）：关掉就涨的基因直接删（设为关值），不用等提醒；
  //   再注入一批策略移植移民（数值留着、策略换掉），精英位全程强制策略多样性。
  // 返回最好基因组、最好适应度，和每代记录（哪代换了策略、换了几个、剪了哪几个基因）。
  LY.evolveAuto = function (population, fitnessFn, generations, opts) {
    opts = opts || {};
    var rng = opts.rng || Math.random;
    var stallGens = (opts.stallGens === undefined) ? 8 : opts.stallGens;
    var immigrantCount = (opts.immigrantCount === undefined)
      ? Math.max(1, Math.floor(population.length / 4)) : opts.immigrantCount;
    var pop = population.map(function (g) { return LY.clampGenome(g); });
    var best = null, bestFitness = -Infinity, stall = 0;
    var history = [];
    var prunedKeys = [];
    for (var gen = 0; gen < generations; gen++) {
      var nImm = (stall >= stallGens) ? immigrantCount : 0;
      var prunedThisGen = [];
      if (nImm > 0 && best) {
        // 停滞时先剪枝：有害基因直接删，再换策略。
        var pr = LY.autoPrune(best, fitnessFn, opts);
        if (pr.deleted.length > 0) {
          prunedThisGen = pr.deleted;
          prunedKeys = prunedKeys.concat(pr.deleted);
          best = pr.genome;
          bestFitness = pr.baseFitness;
          // 剪完的基因组进种群（替换一个队尾孩子），让剪枝结果留下来。
          pop[pop.length - 1] = LY.clampGenome(best);
        }
      }
      var res = LY.evolve(pop, fitnessFn, {
        rng: rng, elite: opts.elite, tournamentSize: opts.tournamentSize,
        mutationRate: opts.mutationRate, strategyDiversity: true,
        immigrants: nImm, immigrantSource: best
      });
      pop = res.population;
      var swapped = 0;
      if (res.bestFitness > bestFitness) {
        bestFitness = res.bestFitness; best = res.best; stall = 0;
      } else {
        stall++;
      }
      if (nImm > 0) { swapped = nImm; stall = 0; }
      history.push({ gen: gen, bestFitness: res.bestFitness, stall: stall, swapped: swapped, pruned: prunedThisGen });
    }
    return { population: pop, best: best, bestFitness: bestFitness, history: history, pruned: prunedKeys };
  };
})(typeof window !== "undefined" ? window : globalThis);
