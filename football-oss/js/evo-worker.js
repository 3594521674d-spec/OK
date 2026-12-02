/* js/evo-worker.js — 进化 / 实验室 / 默认预测放到 Worker 里跑，主线程不再卡。
 *
 * 实测（2026-12-02）：进化每代在主线程占 9-16 秒（iPhone 上 20-60 秒），
 * 间隔只有 50ms，主线程被占 99% 以上，这就是页面卡的根因。Worker 里跑，
 * 主线程只负责收结果、更新状态，滚动和点按不再被进化挡住。
 * 引擎模块是纯计算（无 DOM、无 localStorage），importScripts 加载，Worker 安全。
 * 主线程 postMessage:
 *   {type:'init', train, test, seed, snapshot, slotGenomes}
 *   {type:'lab'} / {type:'defaultPreds'}（init 后随时可发）
 * Worker 回 postMessage:
 *   {type:'gen', gen, best, mean, leader_genome, leader_changed, slotLine,
 *    snapshot（每 5 代才带）, slotGenomes（每 5 代才带）}
 *   {type:'lab', rows} / {type:'backtest', backtest} / {type:'error', where, message}
 */
importScripts('genome.js', 'elo.js', 'features.js', 'dixon_coles.js',
  'names.js', 'leagues.js', 'ml.js', 'model.js', 'evolution.js', 'slots.js');

var POP = 16, ELITE = 8, SEED = 2026;
var train = [], test = [];
var evo = null, slots = null;

function makeEvaluator() {
  var cache = {};
  return function (genome) {
    var key = JSON.stringify(genome);
    if (cache[key] != null) return cache[key];
    var model = new FB.FootballModel(genome);
    model.fit(train);
    var res = model.evaluate(test);
    cache[key] = res.correct;
    return cache[key];
  };
}
var evaluator = makeEvaluator();

function outcome(hg, ag) { return hg > ag ? 0 : (hg < ag ? 2 : 1); }

function labStrategies() {
  var g0 = FB.defaultGenome();
  function v(name, patch) {
    var g = {};
    for (var k in g0) g[k] = g0[k];
    for (var p in patch) g[p] = patch[p];
    return { name: name, genome: g };
  }
  return [
    v('blend_default', {}),
    v('elo_only', { w_elo: 1.0, w_dc: 0.0, w_ml: 0.0 }),
    v('dc_only', { w_elo: 0.0, w_dc: 1.0, w_ml: 0.0 }),
    v('ml_only', { w_elo: 0.0, w_dc: 0.0, w_ml: 1.0 }),
    v('elo_dc', { w_elo: 0.3, w_dc: 0.7, w_ml: 0.0 }),
    v('draw_aware', { draw_aware: 1 })
  ];
}

function runLab() {
  var list = labStrategies();
  var rows = [];
  for (var i = 0; i < list.length; i++) {
    var s = list[i];
    try {
      var model = new FB.FootballModel(s.genome);
      model.fit(train);
      var res = model.evaluate(test);
      rows.push({ strategy: s.name, tested: res.tested, correct: res.correct,
        rps_mean: (res.rps_mean == null ? '—' : res.rps_mean) });
    } catch (e) {
      rows.push({ strategy: s.name, tested: test.length, correct: 0,
        rps_mean: '—', error: String(e && e.message || e) });
    }
  }
  rows.sort(function (a, b) { return b.correct - a.correct; });
  postMessage({ type: 'lab', rows: rows });
}

function runDefaultPreds() {
  // 默认基因走一遍测试集，只回场数统计（显示上不摆出来，后台照常算）。
  var model = new FB.FootballModel(FB.defaultGenome());
  model.fit(train);
  var correct = 0, picked = [0, 0, 0], correctBy = [0, 0, 0], rpsSum = 0;
  for (var i = 0; i < test.length; i++) {
    var m = test[i];
    var p = model.predict(m.home, m.away, m.tournament, m.neutral, m.date);
    var actual = outcome(m.home_goals, m.away_goals);
    var ok = p.pick === actual;
    if (ok) { correct++; correctBy[actual]++; }
    picked[p.pick]++;
    var cp0 = p.p_home, cp1 = p.p_home + p.p_draw;
    var ca0 = actual <= 0 ? 1 : 0, ca1 = actual <= 1 ? 1 : 0;
    rpsSum += ((cp0 - ca0) * (cp0 - ca0) + (cp1 - ca1) * (cp1 - ca1)) / 2;
    if (typeof model.observe === 'function') {
      model.observe(m.home, m.away, m.home_goals, m.away_goals, m.tournament, m.neutral, m.date);
    }
  }
  postMessage({ type: 'backtest', backtest: {
    tested: test.length, correct: correct,
    picked_home: picked[0], picked_draw: picked[1], picked_away: picked[2],
    correct_home: correctBy[0], correct_draw: correctBy[1], correct_away: correctBy[2],
    rps_mean: Math.round(rpsSum / test.length * 10000) / 10000
  } });
}

function sendGen(rep, slotLine) {
  var msg = { type: 'gen', gen: rep.gen, best: rep.best, mean: rep.mean,
    leader_genome: rep.leader_genome, leader_changed: rep.leader_changed,
    slotLine: slotLine || null, snapshot: null, slotGenomes: null };
  // 快照只每 5 代回传一次（主线程每 5 代存一次盘，省得每次都克隆几百 KB）。
  if (evo && rep.gen % 5 === 0) {
    try {
      msg.snapshot = evo.snapshot();
      msg.slotGenomes = slots ? slots.genomes() : null;
    } catch (e) { /* 快照失败不挡进化 */ }
  }
  postMessage(msg);
}

function oneGen() {
  var rep;
  try {
    rep = evo.step();
  } catch (e) {
    postMessage({ type: 'error', where: 'step', message: String(e && e.message || e) });
    return;
  }
  var slotLine = null;
  if (slots && slots.slots) {
    try {
      var fitByKey = {};
      (evo.pop || []).forEach(function (x) { fitByKey[JSON.stringify(x.genome)] = x.fit; });
      slots.slots.forEach(function (s) {
        var k = JSON.stringify(s.genome);
        s.recent = (fitByKey[k] != null) ? fitByKey[k] : evaluator(s.genome);
        s.total = test.length;
      });
      slotLine = slots.refresh();
    } catch (e) { /* 槽位失败不挡进化 */ }
  }
  sendGen(rep, slotLine);
  setTimeout(oneGen, 1000);
}

onmessage = function (e) {
  var d = e.data || {};
  try {
    if (d.type === 'init') {
      train = d.train || [];
      test = d.test || [];
      evo = new FB.Evolution(evaluator, POP, ELITE, d.seed || SEED);
      if (d.snapshot) {
        try { evo.restore(d.snapshot); } catch (err) { /* 快照坏了就从头跑 */ }
      }
      slots = new FB.LiveSlots(d.slotGenomes || [FB.defaultGenome()]);
      setTimeout(oneGen, 100);
    } else if (d.type === 'lab') {
      runLab();
    } else if (d.type === 'defaultPreds') {
      runDefaultPreds();
    }
  } catch (err) {
    postMessage({ type: 'error', where: 'onmessage:' + (d.type || '?'),
      message: String(err && err.message || err) });
  }
};
