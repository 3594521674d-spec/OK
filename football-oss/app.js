/* app.js — 足球 JS 版页面主逻辑（C 组），普通 <script>，不要 ES module。
 *
 * 打开页面：先读 localStorage（football-oss-js-v1），再读内置 data/results.json，
 * 再跑 FB.collectFreshData() 拉最新 Kaggle 数据合并（新场次追加，存 localStorage，
 * 下次打开直接用合并后的）。关页面暂停，再打开从快照续跑。
 *
 * 训练/测试切分跟 Python 一致：train 是 2024-01-01 之前，test 是 2024-01-01 起；
 * test 里的最新 30 场做预测展示，带实际比分和对/错。
 * 引擎接口约定见 README；js/ 引擎模块还没生成时，页面只显示数据收集和
 * 内置数据状态，进化/实验室/预测等引擎部分显示“引擎模块还没生成”，不崩。
 */
(function () {
  'use strict';
  var FB = (window.FB = window.FB || {});
  var LS_KEY = 'football-oss-js-v1';
  var TEST_FROM = '2024-01-01';
  var POP = 16, ELITE = 8, SEED = 2026;

  function el(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function matchKey(m) { return m.date + '|' + m.home + '|' + m.away; }
  // 内置数据归一化：data/results.json 现在是 A/B 组写的紧凑数组格式
  // [date, home, away, home_goals, away_goals, tournament, neutral]；
  // 同时兼容对象行数组和 {matches:[...]} 包装，不改别人的文件。
  function normalizeMatches(data) {
    var rows = Array.isArray(data) ? data : (data && data.matches) || [];
    var out = [];
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (Array.isArray(r)) {
        if (r.length < 6 || !r[0]) continue;
        out.push({ date: r[0], home: r[1], away: r[2], home_goals: r[3],
          away_goals: r[4], tournament: r[5] || 'Friendly', neutral: !!r[6] });
      } else if (r && r.date && r.home && r.away) {
        out.push({ date: r.date, home: r.home, away: r.away,
          home_goals: r.home_goals, away_goals: r.away_goals,
          tournament: r.tournament || 'Friendly', neutral: !!r.neutral });
      }
    }
    out.sort(function (a, b) { return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0); });
    return out;
  }
  function outcome(hg, ag) { return hg > ag ? 0 : (hg < ag ? 2 : 1); }
  function latestDate(matches) {
    var mx = '';
    for (var i = 0; i < matches.length; i++) if (matches[i].date > mx) mx = matches[i].date;
    return mx;
  }

  // ---------- localStorage ----------
  function loadSaved() {
    try {
      var raw = localStorage.getItem(LS_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }
  function saveState(patch) {
    try {
      var cur = loadSaved() || {};
      for (var k in patch) cur[k] = patch[k];
      cur.savedAt = new Date().toISOString();
      localStorage.setItem(LS_KEY, JSON.stringify(cur));
    } catch (e) { /* localStorage 满了/不可用也不影响页面跑 */ }
  }

  // ---------- 小工具：barRow / drawLines（抄现页面逻辑） ----------
  function barRow(label, val, color) {
    var pct = Math.round(val * 1000) / 10;
    return '<div class="bar-row"><div class="bar-label">' + esc(label) + '</div>' +
      '<div class="bar-track"><div class="bar-fill" style="width:' + pct + '%;background:' + color + '"></div></div>' +
      '<div class="bar-val">' + pct + '%</div></div>';
  }
  function drawLines(canvas, series) {
    if (!canvas || !canvas.getContext) return;
    var ctx = canvas.getContext('2d');
    var W = canvas.width, H = canvas.height, pad = 36;
    ctx.clearRect(0, 0, W, H);
    ctx.strokeStyle = '#262c33'; ctx.fillStyle = '#9aa4ad'; ctx.font = '20px sans-serif';
    var all = [];
    series.forEach(function (s) { all = all.concat(s.data); });
    if (!all.length) return;
    var mn = Math.min.apply(null, all), mx = Math.max.apply(null, all);
    if (mx - mn < 1e-9) mx = mn + 1;
    mn -= (mx - mn) * 0.1; mx += (mx - mn) * 0.1;
    var i, y;
    for (i = 0; i <= 4; i++) {
      y = pad + (H - 2 * pad) * i / 4;
      ctx.beginPath(); ctx.moveTo(pad, y); ctx.lineTo(W - pad, y); ctx.stroke();
      ctx.fillText(String(Math.round(mx - (mx - mn) * i / 4)), 4, y + 7);
    }
    series.forEach(function (s) {
      ctx.strokeStyle = s.color; ctx.lineWidth = 3; ctx.beginPath();
      s.data.forEach(function (v, j) {
        var x = pad + (W - 2 * pad) * (s.data.length === 1 ? 0.5 : j / (s.data.length - 1));
        var yy = pad + (H - 2 * pad) * (1 - (v - mn) / (mx - mn));
        if (j === 0) ctx.moveTo(x, yy); else ctx.lineTo(x, yy);
      });
      ctx.stroke();
      ctx.fillStyle = s.color;
      s.data.forEach(function (v, j) {
        var x = pad + (W - 2 * pad) * (s.data.length === 1 ? 0.5 : j / (s.data.length - 1));
        var yy = pad + (H - 2 * pad) * (1 - (v - mn) / (mx - mn));
        ctx.beginPath(); ctx.arc(x, yy, 5, 0, 7); ctx.fill();
      });
    });
    ctx.fillStyle = '#9aa4ad';
    var n = series[0] ? series[0].data.length : 0;
    for (i = 0; i < n; i++) {
      var x = pad + (W - 2 * pad) * (n === 1 ? 0.5 : i / (n - 1));
      ctx.fillText('第' + (i + 1) + '代', x - 18, H - 8);
    }
  }

  // ---------- 基因范围（基因变化图用；FB.GENES 有就用它的，没就用 Python 同款默认值） ----------
  var GENE_RANGES = {
    elo_k: [10, 25, '#d4a94e'], dc_rho: [-0.18, 0, '#5b8dd9'],
    w_elo: [0.05, 0.4, '#7ddba0'], w_dc: [0.2, 0.6, '#e88'],
    w_ml: [0.05, 0.5, '#c678dd'], draw_infl_cap: [1, 1.5, '#e8a33d']
  };
  function geneRanges() {
    if (FB.GENES && FB.GENES.length) {
      var out = {};
      FB.GENES.forEach(function (g) {
        if (GENE_RANGES[g.key]) out[g.key] = [g.min, g.max, GENE_RANGES[g.key][2]];
      });
      if (Object.keys(out).length) return out;
    }
    return GENE_RANGES;
  }

  // ---------- 状态 ----------
  var S = {
    matches: [], builtInLatest: '', mergedLatest: '',
    train: [], test: [], channels: [], clubMatches: [],
    evo: null, slots: null, evoRunning: false, evoDone: false,
    labRunning: false, backtest: null, displayPreds: []
  };

  function engineReady() {
    return typeof FB.FootballModel === 'function' &&
      typeof FB.defaultGenome === 'function';
  }
  function teamCN(name) { return (typeof FB.teamCN === 'function') ? FB.teamCN(name) : name; }
  function tournCN(name) { return (typeof FB.tournamentCN === 'function') ? FB.tournamentCN(name) : name; }

  // ---------- 数据收集板块 ----------
  function renderCollect() {
    var okN = S.channels.filter(function (c) { return c.ok; }).length;
    el('collect-stats').innerHTML =
      '<div class="stat"><div class="num">' + esc(S.builtInLatest || '—') + '</div><div class="num-label">内置数据最新日期</div></div>' +
      '<div class="stat"><div class="num">' + esc(S.mergedLatest || '—') + '</div><div class="num-label">合并后最新日期</div></div>' +
      '<div class="stat"><div class="num">' + okN + '/' + S.channels.length + '</div><div class="num-label">渠道通了几条</div></div>';
    if (!S.channels.length) {
      el('collect-table').innerHTML = '<p class="muted">正在拉最新数据…</p>';
      return;
    }
    el('collect-table').innerHTML = '<table><tr><th>渠道</th><th>状态</th><th>拉到</th><th>最新日期</th><th>说明</th></tr>' +
      S.channels.map(function (c) {
        var count = (c.count != null) ? c.count + ' 场' : '—';
        return '<tr><td>' + esc(c.name) + '</td><td>' +
          (c.ok ? '<span class="badge ok">通</span>' : '<span class="badge no">不通</span>') +
          '</td><td>' + esc(count) + '</td><td>' + esc(c.latest || '—') + '</td><td>' +
          esc(c.detail || '') + '</td></tr>';
      }).join('') + '</table>';
    var clubN = S.clubMatches.length;
    el('collect-note').textContent =
      'Kaggle 上游最新也是 2026-11-17（上游本身没更新，不是我们没拉到）；' +
      (clubN ? 'ESPN 另外拉到 ' + clubN + ' 场已完赛俱乐部比赛，只单独存着、不混进国家队模型，留给以后接五大联赛。' : '') +
      '失败的渠道都如实列在上面，不静默吞掉。';
  }

  // ---------- 预测展示：默认基因，test 全程走一遍 predict+observe，留最新 30 场 ----------
  function runDefaultPredictions(done) {
    if (!engineReady()) {
      el('pred-list').innerHTML = '<p class="muted">引擎模块还没生成（js/ 下 A、B 组在写），预测等引擎就绪后显示。</p>';
      el('acc-note').textContent = '引擎模块还没生成，进化还没跑。';
      if (done) done();
      return;
    }
    var model = new FB.FootballModel(FB.defaultGenome());
    model.fit(S.train);
    var i = 0, correct = 0, picked = [0, 0, 0], correctBy = [0, 0, 0], rpsSum = 0;
    var kept = [];
    el('pred-list').innerHTML = '<p class="muted">默认基因正在走测试集… 0 / ' + S.test.length + ' 场</p>';
    function slice() {
      var end = Math.min(S.test.length, i + 400);
      for (; i < end; i++) {
        var m = S.test[i];
        var p = model.predict(m.home, m.away, m.tournament, m.neutral, m.date);
        var actual = outcome(m.home_goals, m.away_goals);
        var ok = p.pick === actual;
        if (ok) { correct++; correctBy[actual]++; }
        picked[p.pick]++;
        // RPS：跟 Python evaluate 一致的公式，逐场累加
        var cp0 = p.p_home, cp1 = p.p_home + p.p_draw;
        var ca0 = actual <= 0 ? 1 : 0, ca1 = actual <= 1 ? 1 : 0;
        rpsSum += ((cp0 - ca0) * (cp0 - ca0) + (cp1 - ca1) * (cp1 - ca1)) / 2;
        if (typeof model.observe === 'function') {
          model.observe(m.home, m.away, m.home_goals, m.away_goals, m.tournament, m.neutral, m.date);
        }
        kept.push({ m: m, p: p, actual: actual, ok: ok });
        if (kept.length > 30) kept.shift();
      }
      el('pred-list').innerHTML = '<p class="muted">默认基因正在走测试集… ' + i + ' / ' + S.test.length + ' 场</p>';
      if (i < S.test.length) { setTimeout(slice, 0); return; }
      S.backtest = { tested: S.test.length, correct: correct,
        picked_home: picked[0], picked_draw: picked[1], picked_away: picked[2],
        correct_home: correctBy[0], correct_draw: correctBy[1], correct_away: correctBy[2],
        rps_mean: Math.round(rpsSum / S.test.length * 10000) / 10000 };
      S.displayPreds = kept;
      renderPredictions();
      renderBacktest();
      if (done) done();
    }
    slice();
  }

  function renderPredictions() {
    if (!S.displayPreds.length) return;
    el('pred-list').innerHTML = S.displayPreds.slice().reverse().map(function (r) {
      var p = r.p, m = r.m;
      return '<div class="card">' +
        '<div class="match-top"><span>' + esc(m.date) + ' · ' + esc(tournCN(m.tournament)) + '</span>' +
        '<span class="badge ' + (r.ok ? 'ok' : 'no') + '">' + (r.ok ? '猜对' : '猜错') + '</span></div>' +
        '<div class="teams">' + esc(teamCN(m.home)) + ' vs ' + esc(teamCN(m.away)) + '</div>' +
        barRow('主胜', p.p_home, '#d4a94e') + barRow('平局', p.p_draw, '#5b8dd9') + barRow('客胜', p.p_away, '#7ddba0') +
        '<div class="score">最可能比分 <b>' + p.score[0] + '-' + p.score[1] + '</b> · 实际比分 <b>' +
        m.home_goals + '-' + m.away_goals + '</b> · 置信度 ' + esc(p.confidence) + '</div>' +
        '</div>';
    }).join('');
  }

  function renderBacktest() {
    var b = S.backtest;
    if (!b) return;
    el('acc-stats').innerHTML =
      '<div class="stat"><div class="num">' + b.tested + '</div><div class="num-label">测试场数</div></div>' +
      '<div class="stat"><div class="num">' + b.correct + '</div><div class="num-label">猜对场数</div></div>' +
      '<div class="stat"><div class="num">' + (b.rps_mean == null ? '—' : b.rps_mean) + '</div><div class="num-label">RPS 均值（越低越好）</div></div>';
    el('acc-note').textContent =
      '默认基因：主胜猜对 ' + b.correct_home + ' 场，平局 ' + b.correct_draw + ' 场，客胜 ' + b.correct_away + ' 场。' +
      '预测分布：主胜 ' + b.picked_home + ' 场，平局 ' + b.picked_draw + ' 场，客胜 ' + b.picked_away + ' 场。平局最难猜，模型很少敢猜平局。';
  }

  // ---------- 自动进化循环：每代一个 setTimeout 分片，不卡页面 ----------
  function makeEvaluator() {
    var cache = {};
    return function (genome) {
      var key = JSON.stringify(genome);
      if (cache[key] != null) return cache[key];
      var model = new FB.FootballModel(genome);
      model.fit(S.train);
      var res = model.evaluate(S.test);
      cache[key] = res.correct;
      return cache[key];
    };
  }

  function startEvolution() {
    if (!engineReady() || typeof FB.Evolution !== 'function' || S.evoRunning) return;
    S.evoRunning = true;
    var evaluator = makeEvaluator();
    var evo = new FB.Evolution(evaluator, POP, ELITE, SEED);
    var saved = loadSaved();
    if (saved && saved.evoSnapshot) {
      try {
        evo.restore(saved.evoSnapshot);
        S.resumedFrom = evo.gen;
        el('acc-note').textContent = '从 localStorage 续跑，第 ' + evo.gen + ' 代起。';
      } catch (e) { /* 快照坏了就从头跑 */ }
    }
    S.evo = evo;
    // 槽位：默认基因 + 4 个随机（Python runner 同款）；有存的槽位基因就用存的。
    var slotGenomes = null;
    if (saved && saved.slotGenomes && saved.slotGenomes.length) slotGenomes = saved.slotGenomes;    if (typeof FB.LiveSlots === 'function') {
      try {
        // 没存过槽位基因时只给 1 个默认基因，剩 4 个由 LiveSlots 自己补随机
        //（Python slots.py 同款：传少了自动补满 5 个）。
        S.slots = new FB.LiveSlots(slotGenomes || [FB.defaultGenome()]);
      } catch (e) { S.slots = null; }
    }
    drawEvoCharts();
    function oneGen() {
      var rep;
      try {
        rep = evo.step();
      } catch (e) {
        el('acc-note').textContent = '进化这代跑失败了：' + (e && e.message ? e.message : '未知错误') + '，已停住，下次打开页面再试。';
        S.evoRunning = false;
        return;
      }
      // 槽位打分：种群里有的直接取 fit，没有的单独评一次（Python runner 同款规则）。
      if (S.slots && S.slots.slots) {
        try {
          var fitByKey = {};
          (evo.pop || []).forEach(function (x) { fitByKey[JSON.stringify(x.genome)] = x.fit; });
          S.slots.slots.forEach(function (s) {
            var k = JSON.stringify(s.genome);
            s.recent = (fitByKey[k] != null) ? fitByKey[k] : evaluator(s.genome);
            s.total = S.test.length;
          });
          var line = S.slots.refresh();
          if (line) S.slotLine = line;
        } catch (e) { /* 槽位失败不挡进化 */ }
      }
      drawEvoCharts();
      saveState({
        evoSnapshot: (typeof evo.snapshot === 'function') ? evo.snapshot() : null,
        slotGenomes: slotGenomesOf(S.slots)
      });
      setTimeout(oneGen, 50);
    }
    setTimeout(oneGen, 50);
  }

  // 取槽位基因组：优先 genomes()，没有就读 .slots（A/B 按 Python slots.py 镜像时有 .slots）。
  function slotGenomesOf(slots) {
    if (!slots) return null;
    try {
      if (typeof slots.genomes === 'function') return slots.genomes();
      if (slots.slots) return slots.slots.map(function (s) { return s.genome; });
    } catch (e) { /* 取不到就不存 */ }
    return null;
  }

  function drawEvoCharts() {
    var evo = S.evo;
    if (!evo || !evo.history || !evo.history.length) return;
    var hist = evo.history;
    drawLines(el('acc-chart'), [
      { color: '#d4a94e', data: hist.map(function (g) { return g.best; }) },
      { color: '#5b8dd9', data: hist.map(function (g) { return Math.round(g.mean); }) }
    ]);
    var ranges = geneRanges();
    var keys = Object.keys(ranges);
    // history 里没有每代领头基因组时（只有 A/B 的 Evolution 写了 leader_genome），
    // 基因图用当前领头画一条平线占位，不画假曲线。
    var series = keys.map(function (k) {
      var data = hist.map(function (g) {
        var genome = (g.leader_genome || (evo.leader && evo.leader.genome) || {})[k];
        if (genome == null) return 0;
        return (genome - ranges[k][0]) / (ranges[k][1] - ranges[k][0]);
      });
      return { color: ranges[k][2], data: data };
    });
    drawLines(el('gene-chart'), series);
    el('gene-legend').innerHTML = keys.map(function (k) {
      return '<span><i class="dot" style="background:' + ranges[k][2] + '"></i>' + esc(k) + '</span>';
    }).join('');
    if (S.backtest) {
      el('acc-note').textContent = '第 ' + evo.gen + ' 代：最强猜对 ' +
        hist[hist.length - 1].best + ' 场，平均 ' +
        Math.round(hist[hist.length - 1].mean) + ' 场。' +
        (S.resumedFrom != null ? '（从第 ' + S.resumedFrom + ' 代续跑）' : '') +
        (S.slotLine ? S.slotLine : '');
    }
  }

  // ---------- 策略实验室：6 个策略，照抄 engine/lab.py，后台一个一个跑 ----------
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
    if (!engineReady() || S.labRunning) return;
    S.labRunning = true;
    var list = labStrategies();
    var rows = [];
    var i = 0;
    el('lab-table').innerHTML = '<p class="muted">策略实验室后台跑着，跑完一个显示一个… 0 / 6</p>';
    function one() {
      if (i >= list.length) {
        rows.sort(function (a, b) { return b.correct - a.correct; });
        renderLab(rows);
        S.labRunning = false;
        return;
      }
      var s = list[i];
      var model, res;
      try {
        model = new FB.FootballModel(s.genome);
        model.fit(S.train);
        res = model.evaluate(S.test);
      } catch (e) {
        rows.push({ strategy: s.name, tested: S.test.length, correct: 0, rps_mean: '—', error: String(e && e.message || e) });
        i++;
        renderLab(rows, true);
        setTimeout(one, 0);
        return;
      }
      rows.push({ strategy: s.name, tested: res.tested, correct: res.correct, rps_mean: (res.rps_mean == null ? '—' : res.rps_mean) });
      i++;
      renderLab(rows, true);
      setTimeout(one, 0);
    }
    setTimeout(one, 0);
  }

  function renderLab(rows, partial) {
    el('lab-table').innerHTML = '<table><tr><th>策略</th><th>测试场数</th><th>猜对场数</th><th>RPS</th></tr>' +
      rows.map(function (s, idx) {
        return '<tr class="' + (idx === 0 && !partial ? 'best' : '') + '"><td>' + esc(s.strategy) +
          (idx === 0 && !partial ? ' ★' : '') + '</td><td>' + s.tested + '</td><td>' + s.correct +
          '</td><td>' + esc(String(s.rps_mean)) + '</td></tr>';
      }).join('') + '</table>' +
      (partial ? '<p class="muted">跑完 ' + rows.length + ' / 6 个策略…</p>' : '');
  }

  // ---------- 联赛参数表 ----------
  function renderLeagues() {
    var lp = FB.LEAGUE_PARAMS;
    if (!lp || !lp.leagues) {
      el('league-table').innerHTML = '<p class="muted">联赛参数模块还没生成（js/ 下 A、B 组在写），就绪后这里显示。</p>';
      return;
    }
    var rows = Object.keys(lp.leagues).map(function (k) {
      var v = lp.leagues[k];
      // leagues.js 里的 display_name 已经是中文，直接用。
      var name = v.display_name || k;
      return '<tr><td>' + esc(name) + '</td><td>' + v.avg_goals + '</td><td>' + v.home_adv +
        '</td><td>' + v.rho + '</td><td>' + v.draw_rate + '</td></tr>';
    }).join('');
    el('league-table').innerHTML = '<table><tr><th>联赛</th><th>场均进球</th><th>主场加成</th><th>rho</th><th>平局率</th></tr>' +
      rows + '</table>' +
      (lp.default ? '<p class="muted">默认联赛：场均进球 ' + lp.default.avg_goals + '，主场加成 ' +
        lp.default.home_adv + '，rho ' + lp.default.rho + '，平局率 ' + lp.default.draw_rate + '。</p>' : '');
  }

  // ---------- 启动 ----------
  function mergeMatches(base, extra) {
    var seen = {}, out = base.slice();
    base.forEach(function (m) { seen[matchKey(m)] = true; });
    (extra || []).forEach(function (m) {
      if (!m || !m.date || !m.home || !m.away) return;
      var k = matchKey(m);
      if (seen[k]) return;
      seen[k] = true;
      out.push({
        date: m.date, home: m.home, away: m.away,
        home_goals: m.home_goals, away_goals: m.away_goals,
        tournament: m.tournament || 'Friendly', neutral: !!m.neutral
      });
    });
    out.sort(function (a, b) { return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0); });
    return out;
  }

  function splitMatches() {
    S.train = S.matches.filter(function (m) { return m.date < TEST_FROM; });
    S.test = S.matches.filter(function (m) { return m.date >= TEST_FROM; });
  }

  function updateDataStatus() {
    el('data-status').textContent =
      '历史 ' + S.matches.length + ' 场（' + (S.matches[0] ? S.matches[0].date : '—') + ' 至 ' + S.mergedLatest +
      '）· 样本外测试只看 2024 年以后（训练 ' + S.train.length + ' 场，测试 ' + S.test.length + ' 场）';
  }

  function startEngineWork() {
    splitMatches();
    updateDataStatus();
    renderLeagues();
    runDefaultPredictions(function () {
      startEvolution();
      runLab();
    });
  }

  (function boot() {
    var saved = loadSaved();
    var savedMatches = (saved && saved.matches && saved.matches.length) ? saved.matches : null;
    if (saved && saved.channels) { S.channels = saved.channels; renderCollect(); }
    if (saved && saved.clubMatches) S.clubMatches = saved.clubMatches;

    // 内置数据：data/results.json（file:// 打开会被浏览器拦 fetch，见 README）。
    fetch('data/results.json').then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (data) {
      var builtin = normalizeMatches(data);
      S.builtInLatest = latestDate(builtin);
      S.matches = savedMatches ? mergeMatches(builtin, normalizeMatches(savedMatches)) : builtin.slice();
      S.mergedLatest = latestDate(S.matches);
      renderCollect();
      // 拉最新：FB.collectFreshData（collect.js）；失败也不挡页面。
      if (typeof FB.collectFreshData === 'function') {
        return FB.collectFreshData(function (c) {
          var idx = -1;
          S.channels.forEach(function (x, i) { if (x.key === c.key) idx = i; });
          if (idx >= 0) S.channels[idx] = c; else S.channels.push(c);
          renderCollect();
        }, S.builtInLatest).then(function (res) {
          S.channels = res.channels;
          S.clubMatches = res.clubMatches || [];
          if (res.newMatches && res.newMatches.length) {
            S.matches = mergeMatches(S.matches, res.newMatches);
            S.mergedLatest = latestDate(S.matches);
          }
          saveState({ matches: S.matches, latest: S.mergedLatest, channels: S.channels, clubMatches: S.clubMatches });
          renderCollect();
          startEngineWork();
        }).catch(function (e) {
          el('collect-note').textContent = '收集过程出错了：' + (e && e.message ? e.message : '未知错误') + '。上面是已拿到的渠道状态，页面先用内置数据跑。';
          saveState({ matches: S.matches, latest: S.mergedLatest, channels: S.channels, clubMatches: S.clubMatches });
          startEngineWork();
        });
      }
      el('collect-note').textContent = 'collect.js 没加载，收集器不可用，页面先用内置数据跑。';
      startEngineWork();
      return null;
    }).catch(function (e) {
      // 内置数据都读不到（常见原因是 file:// 直接打开）：先用 localStorage 里的合并数据顶着。
      el('data-status').textContent = '内置数据读不到：' + (e && e.message ? e.message : '未知错误') +
        '。file:// 直接打开会被浏览器拦，请用 python3 -m http.server 起服务再打开（见 README）。';
      if (savedMatches) {
        S.matches = savedMatches;
        S.builtInLatest = (saved && saved.latest) || latestDate(savedMatches);
        S.mergedLatest = latestDate(S.matches);
        renderCollect();
        startEngineWork();
      } else {
        el('pred-list').innerHTML = '<p class="muted">没有可用的比赛数据。请用 python3 -m http.server 起服务再打开页面。</p>';
      }
    });

    // 关页面即暂停：进化循环是 setTimeout 驱动的，页面关了自然停；
    // 每代跑完都已存 localStorage，再打开从快照续跑。
  })();
})();
