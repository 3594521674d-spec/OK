/* app.js — 足球 JS 版页面主逻辑（最终形态）。
 *
 * 页面只显示一件事：今天 + 明天凌晨的竞彩比赛预测（概率图，中文队名），
 * 加上预测区底部的大模型分析。其他板块（数据收集、准度曲线、基因变化、
 * 策略实验室、联赛参数）不在页面上显示，但后台逻辑照常跑，一个不少：
 * 数据收集、国家队进化、实验室、默认预测、槽位，全在 Worker 里或后台跑。
 *
 * 卡顿根因（2026-12-02 实测）：进化每代在主线程占 9-16 秒（iPhone 20-60 秒），
 * 间隔只有 50ms，主线程被占 99% 以上。所以进化 / 实验室 / 默认预测
 * 全部放进 js/evo-worker.js（Web Worker），主线程只做数据、俱乐部模型、
 * 赛程渲染和大模型调用。Worker 挂了（30 秒没回代）自动退回主线程节流跑。
 *
 * 俱乐部模型：单独的 FootballModel 实例，只拿俱乐部比赛训练，
 * 绝不混国家队比赛。基因用国家队进化的领头基因组（变了就节流重拟合）。
 * 赛程：旧系统每天刷新的 fixtures.js（懂球帝竞彩，今天+明天）。
 *
 * 普通 <script>，不要 ES module。版本戳 V：每次部署改一次，防缓存。
 */
(function () {
  'use strict';
  var FB = (window.FB = window.FB || {});
  var V = '202612021800';
  var LS_MATCHES = 'football-oss-js-matches-v1';
  var LS_EVO = 'football-oss-js-evo-v1';
  var LS_LLM = 'football-oss-js-llm-v1';
  var TEST_FROM = '2024-01-01';
  var POP = 16, ELITE = 8, SEED = 2026;
  var FIXTURES_URL = 'https://3594521674d-spec.github.io/OK/FOOTBALL/dist/data/fixtures.js';
  var EVO_GAP_MS = 3000;          // 主线程退路：每代之间隔 3 秒
  var SAVE_EVERY_GENS = 5;        // 每 5 代存一次快照（不每代重写 1.5MB）
  var CLUB_REFIT_MIN_MS = 20000;  // 俱乐部模型重拟合最短间隔
  var LAB_START_DELAY_MS = 30000; // 主线程退路：实验室 30 秒后再跑
  var LAB_GAP_MS = 1000;          // 主线程退路：实验室策略之间隔 1 秒

  function el(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function matchKey(m) { return m.date + '|' + m.home + '|' + m.away; }
  function genomeKey(g) {
    try {
      if (typeof FB._genomeKey === 'function') return FB._genomeKey(g);
    } catch (e) { /* 掉到 JSON */ }
    return JSON.stringify(g);
  }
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
  function todayStr() {
    var d = new Date();
    var m = '' + (d.getMonth() + 1), day = '' + d.getDate();
    return d.getFullYear() + '-' + (m.length < 2 ? '0' + m : m) + '-' + (day.length < 2 ? '0' + day : day);
  }
  function fetchTimeout(url, opts, ms) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, ms || 20000);
    var o = Object.assign({}, opts || {}, { signal: ctrl.signal });
    return fetch(url, o).then(function (r) { clearTimeout(timer); return r; },
      function (e) { clearTimeout(timer); throw e; });
  }

  // ---------- localStorage：比赛和进化分开存，快照每 5 代才写一次 ----------
  function loadSaved() {
    var out = { matches: null, evoSnapshot: null, slotGenomes: null };
    try {
      var m = localStorage.getItem(LS_MATCHES);
      if (m) { var dm = JSON.parse(m); out.matches = dm.matches || null; }
      var e = localStorage.getItem(LS_EVO);
      if (e) { var de = JSON.parse(e); out.evoSnapshot = de.evoSnapshot || null; out.slotGenomes = de.slotGenomes || null; }
      if (!out.matches && !out.evoSnapshot) {
        var old = localStorage.getItem('football-oss-js-v1');
        if (old) {
          var od = JSON.parse(old);
          out.matches = od.matches || null;
          out.evoSnapshot = od.evoSnapshot || null;
          out.slotGenomes = od.slotGenomes || null;
        }
      }
    } catch (err) { /* 存档坏了就从头跑 */ }
    return out;
  }
  function saveMatches() {
    try {
      localStorage.setItem(LS_MATCHES, JSON.stringify({
        matches: S.matches, latest: S.mergedLatest, savedAt: new Date().toISOString()
      }));
    } catch (e) { /* 写不进也不影响跑 */ }
  }
  function saveEvo(snapshot, slotGenomes) {
    try {
      localStorage.setItem(LS_EVO, JSON.stringify({
        evoSnapshot: snapshot || null, slotGenomes: slotGenomes || null,
        savedAt: new Date().toISOString()
      }));
    } catch (e) { /* 写不进也不影响跑 */ }
  }

  // ---------- 小工具 ----------
  function barRow(label, val, color) {
    var pct = Math.round(val * 1000) / 10;
    return '<div class="bar-row"><div class="bar-label">' + esc(label) + '</div>' +
      '<div class="bar-track"><div class="bar-fill" style="width:' + pct + '%;background:' + color + '"></div></div>' +
      '<div class="bar-val">' + pct + '%</div></div>';
  }

  // ---------- 状态 ----------
  var S = {
    matches: [], builtInLatest: '', mergedLatest: '',
    train: [], test: [], clubMatches: [],
    evoGen: 0, evoBest: 0, leaderGenome: null,
    backtest: null, labRows: null,
    club: { matches: [], counts: {}, model: null, fittedGenKey: null, fittedAt: 0 },
    fixtures: [], fixtureUpdated: '', fixturePreds: [],
    llmDone: false, workerOk: false, workerFailed: false, fallbackOn: false
  };

  function engineReady() {
    return typeof FB.FootballModel === 'function' &&
      typeof FB.defaultGenome === 'function';
  }
  function clubCanonical(name) {
    try {
      if (typeof FB.clubCanonical === 'function') return FB.clubCanonical(name) || name;
    } catch (e) { /* 回退到原名 */ }
    return name;
  }
  function fixtureTeam(chineseName) {
    try {
      if (typeof FB.fixtureTeam === 'function') {
        var c = FB.fixtureTeam(chineseName);
        if (c) return c;
      }
    } catch (e) { /* 回退 */ }
    return null;
  }

  function updateHeaderStatus() {
    var parts = [];
    if (S.fixtures.length) parts.push('今日竞彩 ' + S.fixtures.length + ' 场');
    if (S.fixtureUpdated) parts.push(S.fixtureUpdated + ' 更新');
    if (S.evoGen) parts.push('第 ' + S.evoGen + ' 代');
    el('data-status').textContent = parts.length ? parts.join(' · ') : '数据加载中…';
  }

  // ---------- 俱乐部模型（单独实例，只拿俱乐部比赛训练） ----------
  function rebuildClubCounts() {
    var counts = {};
    S.club.matches.forEach(function (m) {
      counts[m.home] = (counts[m.home] || 0) + 1;
      counts[m.away] = (counts[m.away] || 0) + 1;
    });
    S.club.counts = counts;
  }
  function clubPlayed(team) { return S.club.counts[team] || 0; }

  function loadClubData() {
    return fetchTimeout('data/club-results.json?v=' + V, { cache: 'no-cache' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (data) {
      S.club.matches = normalizeMatches(data);
      rebuildClubCounts();
      return S.club.matches.length;
    });
  }

  function mergeClubMatches(extra) {
    // 运行时新到的俱乐部比赛（ESPN / football-data.org 数据文件）：归一队名再去重。
    var seen = {};
    S.club.matches.forEach(function (m) { seen[matchKey(m)] = true; });
    var added = 0;
    (extra || []).forEach(function (m) {
      if (!m || !m.date || !m.home || !m.away) return;
      var row = {
        date: m.date, home: clubCanonical(m.home), away: clubCanonical(m.away),
        home_goals: m.home_goals, away_goals: m.away_goals,
        tournament: m.tournament || 'Friendly', neutral: !!m.neutral
      };
      if (row.home_goals == null || row.away_goals == null) return;
      var k = matchKey(row);
      if (seen[k]) return;
      seen[k] = true;
      S.club.matches.push(row);
      added++;
    });
    if (added) {
      S.club.matches.sort(function (a, b) { return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0); });
      rebuildClubCounts();
      scheduleClubRefit();
    }
    return added;
  }

  var clubRefitTimer = null;
  function scheduleClubRefit() {
    if (clubRefitTimer) return;
    clubRefitTimer = setTimeout(function () {
      clubRefitTimer = null;
      fitClubModel(currentBestGenome());
    }, 2000);
  }
  function currentBestGenome() {
    return S.leaderGenome || FB.defaultGenome();
  }
  function fitClubModel(genome) {
    if (!engineReady() || !S.club.matches.length) return false;
    try {
      var model = new FB.FootballModel(genome);
      model.fit(S.club.matches);
      S.club.model = model;
      S.club.fittedGenKey = genomeKey(genome);
      S.club.fittedAt = Date.now();
      renderFixtures();
      return true;
    } catch (e) {
      return false;
    }
  }
  function maybeRefitClub(leaderGenome) {
    if (!leaderGenome || !S.club.matches.length) return;
    var k = genomeKey(leaderGenome);
    if (k === S.club.fittedGenKey) return;
    if (Date.now() - S.club.fittedAt < CLUB_REFIT_MIN_MS) {
      scheduleClubRefit();
      return;
    }
    fitClubModel(leaderGenome);
  }

  // ---------- 今日竞彩赛程 ----------
  function fetchFixtures() {
    return fetchTimeout(FIXTURES_URL, { cache: 'no-cache' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.text();
    }).then(function (text) {
      var json = text.replace(/^\s*export\s+const\s+FIXTURES\s*=\s*/, '').replace(/;\s*$/, '');
      var data = JSON.parse(json);
      S.fixtureUpdated = data.updated || '';
      S.fixtures = (data.fixtures || []).slice();
      S.fixtures.sort(function (a, b) {
        if (a.date !== b.date) return a.date < b.date ? -1 : 1;
        return (a.time || '') < (b.time || '') ? -1 : 1;
      });
      return S.fixtures.length;
    });
  }

  // 样本太少的队（少于 10 场）：DC/ML 都是拿两三场拟出来的，会虚高
  //（赫尔城只有 2 场，全赢，混算出主胜 75%）。这种队只用 Elo 那一档算
  //（Elo 带 1500 起步、移动慢，最稳），比分也用 Elo 的 xG 推。
  //用的是模型自己的组件，没发明新数。
  function predictFixture(model, ch, ca, f) {
    var p = model.predict(ch, ca, f.league || '', false, f.date);
    if (clubPlayed(ch) >= 10 && clubPlayed(ca) >= 10) return p;
    var eloP = model.elo.probs(ch, ca, false);
    var xg = model._eloXg(ch, ca, false);
    var mat = FB.scoreMatrixFromLambda(xg[0], xg[1], model.g.dc_rho);
    var best = -1, bestV = -Infinity;
    for (var i = 0; i < mat.length; i++) {
      for (var j = 0; j < mat.length; j++) {
        if (mat[i][j] > bestV) { bestV = mat[i][j]; best = i * mat.length + j; }
      }
    }
    var sh = Math.floor(best / mat.length), sa = best % mat.length;
    var pick = 0, k;
    for (k = 1; k < 3; k++) if (eloP[k] > eloP[pick]) pick = k;
    return { p_home: eloP[0], p_draw: eloP[1], p_away: eloP[2],
      pick: pick, score: [sh, sa] };
  }

  function renderFixtures() {
    if (!S.fixtures.length) return;
    var model = S.club.model;
    S.fixturePreds = [];
    el('fixture-list').innerHTML = S.fixtures.map(function (f) {
      var homeCN = f.home || '', awayCN = f.away || '';
      var ch = fixtureTeam(homeCN) || homeCN;
      var ca = fixtureTeam(awayCN) || awayCN;
      var meta = (f.num ? esc(f.num) + ' · ' : '') + esc(f.league || '') +
        ' · ' + esc((f.date || '').slice(5)) + ' ' + esc(f.time || '');
      var body = '';
      if (model) {
        var p;
        try {
          p = predictFixture(model, ch, ca, f);
        } catch (e) { p = null; }
        if (p) {
          S.fixturePreds.push({ f: f, p: p });
          body = barRow('主胜', p.p_home, '#d4a94e') + barRow('平局', p.p_draw, '#5b8dd9') +
            barRow('客胜', p.p_away, '#7ddba0') +
            '<div class="score">最可能比分 <b>' + p.score[0] + '-' + p.score[1] + '</b></div>';
          if (clubPlayed(ch) < 10 || clubPlayed(ca) < 10) {
            body += '<div class="thin">数据不够，仅供参考</div>';
          }
        } else {
          body = '<p class="muted">这场暂时算不出来，稍后再打开看看。</p>';
        }
      } else {
        body = '<p class="muted">俱乐部模型加载中…</p>';
      }
      return '<div class="card">' +
        '<div class="match-top"><span>' + meta + '</span></div>' +
        '<div class="teams">' + esc(homeCN) + ' vs ' + esc(awayCN) + '</div>' +
        body + '</div>';
    }).join('');
    updateHeaderStatus();
  }

  // ---------- 大模型分析（只做解释，不参与概率计算；一天缓存一次） ----------
  function analyzeFixtures() {
    if (S.llmDone || !S.fixturePreds.length) return;
    if (typeof FB.llmAnalyze !== 'function') return;
    S.llmDone = true;
    var today = todayStr();
    var key = (S.fixtureUpdated || today) + '|' + S.fixturePreds.length + '|' +
      S.fixturePreds.map(function (r) { return r.f.num; }).join(',');
    try {
      var cached = JSON.parse(localStorage.getItem(LS_LLM) || 'null');
      if (cached && cached.date === today && cached.key === key && cached.text) {
        showLlm(cached.text);
        return;
      }
    } catch (e) { /* 缓存坏了就重调 */ }
    var lines = S.fixturePreds.map(function (r) {
      var p = r.p, f = r.f;
      return (f.num || '') + ' ' + (f.league || '') + ' ' + f.home + ' vs ' + f.away +
        '：主胜 ' + Math.round(p.p_home * 100) + '%，平局 ' + Math.round(p.p_draw * 100) +
        '%，客胜 ' + Math.round(p.p_away * 100) + '%，最可能比分 ' +
        p.score[0] + '-' + p.score[1];
    }).join('\n');
    var prompt = '你是足球赛前分析师。下面是今天和明天凌晨的竞彩比赛和模型给出的胜平负概率。' +
      '请用中文给每场比赛写一两句话赛前分析：说两队强弱对比、关键点。只写分析，不给投注建议，' +
      '不编造比分和伤病信息，不知道的就说不知道。每场一行，格式：主队 vs 客队：分析。\n' + lines;
    FB.llmAnalyze(prompt, { maxTokens: 900 }).then(function (text) {
      try {
        localStorage.setItem(LS_LLM, JSON.stringify({ date: today, key: key, text: text }));
      } catch (e) { /* 缓存写不进就算了 */ }
      showLlm(text);
    }).catch(function () {
      // 这次没拿到分析就不显示，不重试，不挡页面。
    });
  }
  function showLlm(text) {
    var block = el('llm-block');
    if (!block) return;
    el('llm-text').textContent = text;
    block.style.display = '';
  }

  // ---------- Worker：进化 / 实验室 / 默认预测（主线程不卡） ----------
  var worker = null, heartbeatTimer = null, workerSawGen = false;
  function startWorker(saved) {
    if (typeof Worker !== 'function') { startFallback(saved); return; }
    try {
      worker = new Worker('js/evo-worker.js?v=' + V);
    } catch (e) {
      startFallback(saved);
      return;
    }
    worker.onmessage = function (e) {
      var d = e.data || {};
      if (d.type === 'gen') {
        workerSawGen = true;
        S.workerOk = true;
        S.evoGen = d.gen;
        S.evoBest = d.best;
        if (d.leader_genome) {
          S.leaderGenome = d.leader_genome;
          if (d.leader_changed) maybeRefitClub(d.leader_genome);
        }
        if (d.snapshot) saveEvo(d.snapshot, d.slotGenomes);
        updateHeaderStatus();
      } else if (d.type === 'lab') {
        S.labRows = d.rows;
      } else if (d.type === 'backtest') {
        S.backtest = d.backtest;
      } else if (d.type === 'error') {
        if (!workerSawGen) startFallback(saved);
      }
    };
    worker.onerror = function () {
      if (!workerSawGen) startFallback(saved);
    };
    worker.postMessage({ type: 'init', train: S.train, test: S.test,
      seed: SEED, snapshot: saved.evoSnapshot || null,
      slotGenomes: saved.slotGenomes || null });
    worker.postMessage({ type: 'defaultPreds' });
    worker.postMessage({ type: 'lab' });
    heartbeatTimer = setTimeout(function () {
      if (!workerSawGen && !S.fallbackOn) {
        try { worker.terminate(); } catch (e) { /* 已挂就不用停 */ }
        worker = null;
        startFallback(saved);
      }
    }, 30000);
  }

  // ---------- 主线程退路（Worker 挂了才用：节流跑，一样不少） ----------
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
  function runLabMain() {
    var list = labStrategies();
    var rows = [];
    var i = 0;
    function one() {
      if (i >= list.length) {
        rows.sort(function (a, b) { return b.correct - a.correct; });
        S.labRows = rows;
        return;
      }
      var s = list[i];
      try {
        var model = new FB.FootballModel(s.genome);
        model.fit(S.train);
        var res = model.evaluate(S.test);
        rows.push({ strategy: s.name, tested: res.tested, correct: res.correct,
          rps_mean: (res.rps_mean == null ? '—' : res.rps_mean) });
      } catch (e) {
        rows.push({ strategy: s.name, tested: S.test.length, correct: 0, rps_mean: '—' });
      }
      i++;
      setTimeout(one, LAB_GAP_MS);
    }
    setTimeout(one, 0);
  }
  function runDefaultPredictionsMain() {
    var model = new FB.FootballModel(FB.defaultGenome());
    model.fit(S.train);
    var i = 0, correct = 0, picked = [0, 0, 0], correctBy = [0, 0, 0], rpsSum = 0;
    function slice() {
      var end = Math.min(S.test.length, i + 200);
      for (; i < end; i++) {
        var m = S.test[i];
        var p = model.predict(m.home, m.away, m.tournament, m.neutral, m.date);
        var actual = outcome(m.home_goals, m.away_goals);
        if (p.pick === actual) { correct++; correctBy[actual]++; }
        picked[p.pick]++;
        var cp0 = p.p_home, cp1 = p.p_home + p.p_draw;
        var ca0 = actual <= 0 ? 1 : 0, ca1 = actual <= 1 ? 1 : 0;
        rpsSum += ((cp0 - ca0) * (cp0 - ca0) + (cp1 - ca1) * (cp1 - ca1)) / 2;
        if (typeof model.observe === 'function') {
          model.observe(m.home, m.away, m.home_goals, m.away_goals, m.tournament, m.neutral, m.date);
        }
      }
      if (i < S.test.length) { setTimeout(slice, 30); return; }
      S.backtest = { tested: S.test.length, correct: correct,
        picked_home: picked[0], picked_draw: picked[1], picked_away: picked[2],
        correct_home: correctBy[0], correct_draw: correctBy[1], correct_away: correctBy[2],
        rps_mean: Math.round(rpsSum / S.test.length * 10000) / 10000 };
    }
    setTimeout(slice, 0);
  }
  function slotGenomesOf(slots) {
    if (!slots) return null;
    try {
      if (typeof slots.genomes === 'function') return slots.genomes();
      if (slots.slots) return slots.slots.map(function (s) { return s.genome; });
    } catch (e) { /* 取不到就不存 */ }
    return null;
  }
  function startFallback(saved) {
    if (S.fallbackOn) return;
    S.fallbackOn = true;
    S.workerFailed = true;
    if (!engineReady() || typeof FB.Evolution !== 'function') return;
    var evaluator = makeEvaluator();
    var evo = new FB.Evolution(evaluator, POP, ELITE, SEED);
    if (saved && saved.evoSnapshot) {
      try { evo.restore(saved.evoSnapshot); } catch (e) { /* 快照坏了就从头跑 */ }
    }
    var slots = null;
    if (typeof FB.LiveSlots === 'function') {
      try {
        slots = new FB.LiveSlots((saved && saved.slotGenomes) || [FB.defaultGenome()]);
      } catch (e) { slots = null; }
    }
    function oneGen() {
      var rep;
      try {
        rep = evo.step();
      } catch (e) {
        return; // 这代失败就停住，下次打开页面再试。
      }
      S.evoGen = rep.gen;
      S.evoBest = rep.best;
      if (rep.leader_genome) {
        S.leaderGenome = rep.leader_genome;
        if (rep.leader_changed) maybeRefitClub(rep.leader_genome);
      }
      if (slots && slots.slots && rep.gen % 5 === 0) {
        try {
          var fitByKey = {};
          (evo.pop || []).forEach(function (x) { fitByKey[JSON.stringify(x.genome)] = x.fit; });
          slots.slots.forEach(function (s) {
            var k = JSON.stringify(s.genome);
            s.recent = (fitByKey[k] != null) ? fitByKey[k] : evaluator(s.genome);
            s.total = S.test.length;
          });
          slots.refresh();
        } catch (e) { /* 槽位失败不挡进化 */ }
      }
      if (rep.gen % SAVE_EVERY_GENS === 0) {
        saveEvo((typeof evo.snapshot === 'function') ? evo.snapshot() : null, slotGenomesOf(slots));
      }
      updateHeaderStatus();
      setTimeout(oneGen, EVO_GAP_MS);
    }
    runDefaultPredictionsMain();
    setTimeout(runLabMain, LAB_START_DELAY_MS);
    setTimeout(oneGen, 100);
  }

  // ---------- 数据：国家队（后台） ----------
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

  // ---------- 启动：两条线并行 ----------
  (function boot() {
    var saved = loadSaved();

    // 线路一（先显示）：俱乐部数据 + 赛程 + 预测，不等国家队那条线。
    loadClubData().then(function () {
      fitClubModel(FB.defaultGenome());
      return fetchFixtures();
    }).then(function () {
      renderFixtures();
      updateHeaderStatus();
      setTimeout(analyzeFixtures, 1000);
    }).catch(function (e) {
      // 俱乐部数据文件还没好（或赛程没拉到）：先显示赛程，模型用运行时数据补。
      fetchFixtures().then(function () {
        renderFixtures();
        updateHeaderStatus();
        setTimeout(analyzeFixtures, 1000);
      }).catch(function (e2) {
        el('fixture-list').innerHTML = '<p class="muted">今天的赛程没拉到：' +
          esc((e2 && e2.message) || '网络错误') + '。稍后再打开看看。</p>';
      });
    });

    // 线路二（后台）：国家队数据 + 收集 + Worker 进化。
    fetchTimeout('data/results.json?v=' + V, { cache: 'no-cache' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (data) {
      var builtin = normalizeMatches(data);
      S.builtInLatest = latestDate(builtin);
      S.matches = saved.matches ? mergeMatches(builtin, normalizeMatches(saved.matches)) : builtin.slice();
      S.mergedLatest = latestDate(S.matches);
      if (typeof FB.collectFreshData === 'function') {
        return FB.collectFreshData(function () { /* 渠道状态后台跑，不显示 */ },
          S.builtInLatest).then(function (res) {
          S.clubMatches = res.clubMatches || [];
          if (res.newMatches && res.newMatches.length) {
            S.matches = mergeMatches(S.matches, res.newMatches);
            S.mergedLatest = latestDate(S.matches);
            saveMatches();
          }
          if (S.clubMatches.length) mergeClubMatches(S.clubMatches);
          splitMatches();
          startWorker(saved);
        }).catch(function () {
          splitMatches();
          startWorker(saved);
        });
      }
      splitMatches();
      startWorker(saved);
      return null;
    }).catch(function () {
      // 内置数据读不到：用 localStorage 里的合并数据顶着跑后台。
      if (saved.matches) {
        S.matches = saved.matches;
        S.builtInLatest = latestDate(saved.matches);
        S.mergedLatest = S.builtInLatest;
        splitMatches();
        startWorker(saved);
      }
    });
  })();
})();
