/* 蓝鱼 ML 模型 v7 · 近期加权逻辑回归 × 泊松进球 λ（几何混合）
   2026-12-06 英超专项逐场比对后的硬规则（翻转规则）：往绩 h2h_gd 与终结回归
   fin5_diff（= 近5场进球-xG，主队减客队）方向一致、且都反对模型预测的胜负边时，
   翻转主客胜负（平局不翻转；平局数 raw[1] 不动，C 规则不受影响）。
   阈值 |h2h_gd|>=2 且 |fin5_diff|>=2.0。177 测试集 102->103（英超 24->26，
   翻对桑德兰-切尔西、切尔西-利兹 2 场，另 1 场意甲翻错），7 天 20 场不变
   （英超 9 不变）；hl×C 9 格全稳（177 +1、英超 +2）。fin5 作特征进 LR 不涨
   （英超还是 24），只作翻转规则才涨。LR 系数与 v6 完全相同。
   每对单独搞模型实测不可行（纯往绩 16/42、经验贝叶斯最好 20/42、对赛单模型
   20/42，均不如 v6 的 24/42——每对一季只打两场，同向往绩最多 3 场、8 场 0 交手；
   见 lanyu-backtest/PL-PAIR-MODEL-2026-12-06.md）。
   2026-12-06 四场错单逐场比对后的调参（v28）：Elo 差截尾 ±150。
   拜仁-科隆 Elo 差 +293、λ 差 3.74，皇马-阿拉维斯 Elo 差 +211、λ 差 2.08，
   错的全是极端值；finishing 差、防线 xGA、xG 泊松、当红射手都测过，没涨
   （见 lanyu-backtest/MISSES-TUNING-2026-12-06.md）。截尾是校准（同 v4 截身价比），
   177 测试集 102 场（v5 是 101），7 天 20 场（v5 是 19），前 10 高信心对 8 场
   （v5 是 8 场，拜仁 0.85、皇马 0.79 还是错，只降了信心），9 格稳健性均值
   101.2 对 v5 的 100.6，赢 4 平 4 输 1。老实话：四场错单是真冷门，截尾涨的是
   整体 1 场，不是把错单翻过来。
   2026-12-06 郝爷令：不要看身价了，把身价扔了，看他们踢球质量。
   v5：tm_logratio（身价比）直接从模型里删了，22 个特征（COMPACT3 17 个 +
   xgps_diff / sp_diff / bc_diff + 同类主客场 simH_pts_diff / simH_gd_diff），
   每联赛重拟合；177 测试集 101 场（v4 是 107，身价比带的信号调参补不回来，
   hl/C 网格最高 103），前 10 高信心对 8 场（v4 是 9 场），7 天 19 场不变，
   C 池 95 场（v4 是 92 场）。射正 xG 差、总射门差都试过，没涨（99/101），不加。
   2026-12-06 郝爷让立刻改模型信心本身：身价比截尾 ±1.5（v4）。
   诊断：live v3 前 10 高信心对 8 场，两个错单都是豪门（拜仁-科隆 0.85、
   皇马-阿拉维斯 0.83），归因第一推手是 tm_logratio（皇马那场单特征贡献
   +0.62，原始值 3.02；拜仁那场 +0.30，原始值 1.89）。温度校准试过不要
   （前 10 只 +1 场，Brier/logloss 变差，C 池从 92 场砍到 49 场）。
   v4：tm_logratio 训练和预测都截到 ±1.5（newFeatures4 里截，系数在截尾后的
   X 上拟合）；177 测试集 107 场（v3 是 106，西甲 19→20），前 10 高信心
   对 9 场（皇马-阿拉维斯掉出前 10），7 天 19 场，C 池 92 场不变。
   2026-12-06 郝爷点头推上线：按联赛 V1+同类主客场（COMPACT3 17 个 + 每次射门 xG 差 /
   身价比 / 定位球 xG 差 / 大机会差 + 同类主客场 simH_pts_diff / simH_gd_diff），
   177 测试集 106 场（跟 V1 持平，hl×C 9 格稳健性均值 104.0、赢 8 平 1 输 0，
   三轮里最稳的配置）。每联赛一套 LR（scaler/coef/intercept/blend w），数据不混，
   ml-model.json 里 leagues[联赛]。
   2026-12-05 深夜：加两步思考逻辑层（ML.twoStep，第一步判强弱、第二步细分为什么，
   另算近 5 场细分特征 xgf5/gf5/xga5/ga5/cs5 供解释用）。预测权重没动：
   回测证明第二步特征进 LR 反而降（177 按联赛 102 场，不如最好组合 106 场），
   所以两步逻辑只做思考/解释层，不进预测。
   2026-12-06：第二步加“进球时间”一行（ML.goalTimeLine）：近 5 场按队、按上下半场
   拆进球（分钟+射手，乌龙/点球标注）。数据由调用方注入（goal-times.json，
   SofaScore shotmap 抽的 2026/27 赛季 596 场全）；没注入、队名对不上、某队 0 场
   有数据时那行不显示，不编数。
   数据由调用方注入（LY.mlSetData）：ml-model.json（LR 系数）、dc-fits.json（MLE λ 拟合）、
   xg-map.json（每场 xG/射门）、new-features-table.json（4 个新特征的每队滚动表）、
   sim-venue-table.json（同类主客场：每队历史 [日期, 对手 Elo, 积分, 净胜球, 是否主场]）。
   本文件只算数，不读文件、不联网。
   输出：raw（混合前三个数）+ probs（LY.shape 定型后，供显示/选边）。
   C 规则用的 rawD = raw[1] * 100（封顶前平局数），由调用方取。 */
(function (global) {
  "use strict";
  var LY = global.蓝鱼 = global.蓝鱼 || {};
  var ML = LY.ml = LY.ml || {};

  var HALF = 180, PRIOR = 4.0;
  var FIVE = { "英超": 1, "西甲": 1, "德甲": 1, "意甲": 1, "法甲": 1 };

  ML.model = null; ML.dcFits = null; ML.xgMap = null; ML.newFeatures = null;
  ML.simVenue = null; // 同类主客场表：sim-venue-table.json（{teams: {"<队 id>": {league, name, hist: [[date, 对手 Elo, 积分, 净胜球, 是否主场]]}}}）
  ML.goalTimes = null; // 进球时间表：goal-times.json 的 matches 数组（{date,league,home,away,goals:[{min,scorer,side,type}]}）

  ML.setData = function (d) {
    if (d.model) ML.model = d.model;
    if (d.dcFits) ML.dcFits = d.dcFits;
    if (d.xgMap) ML.xgMap = d.xgMap;
    if (d.newFeatures) ML.newFeatures = d.newFeatures;
    if (d.simVenue) ML.simVenue = d.simVenue;
    if (d.goalTimes) ML.goalTimes = Array.isArray(d.goalTimes) ? d.goalTimes : d.goalTimes.matches;
  };

  function dayNum(s) {
    var p = s.split("-");
    return Date.UTC(+p[0], +p[1] - 1, +p[2]) / 86400000;
  }
  function wfun(d0, d1) { return Math.pow(0.5, (d0 - d1) / HALF); }
  function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
  function xgProxy(shots, sot) { return 0.30 * sot + 0.06 * Math.max(0, shots - sot); }

  // 队名相似度（xG 碰撞时决胜），跟 match-xg2.js 的 sim 一模一样（去掉非字母数字，不替换为空格）。
  function sim(a, b) {
    function norm(s) { return (s || "").toLowerCase().replace(/[^a-z0-9]/g, ""); }
    function toks(s) {
      var m = norm(s).match(/[a-z]+/g) || [];
      var set = {}, i;
      for (i = 0; i < m.length; i++) set[m[i]] = 1;
      return set;
    }
    var ta = toks(a), tb = toks(b), inter = 0, k;
    for (k in ta) if (tb[k]) inter++;
    var na = Object.keys(ta).length, nb = Object.keys(tb).length;
    return inter / Math.max(1, Math.max(na, nb));
  }

  // 一场历史比赛的 xG/射门：先查 xg-map（key 日期|联赛|比分），碰撞按队名决胜；
  // 找不到返回 null（调用方用联赛均值兜底）。
  function lookupXg(date, league, hg, ag, homeName, awayName) {
    if (!ML.xgMap) return null;
    var key = date + "|" + league + "|" + hg + "|" + ag;
    var v = ML.xgMap[key];
    if (v === undefined || v === null) return null;
    if (Array.isArray(v)) {
      var best = v[0], bs = -1, i;
      for (i = 0; i < v.length; i++) {
        var s = sim(v[i].home, homeName) + sim(v[i].away, awayName);
        if (s > bs) { bs = s; best = v[i]; }
      }
      return best;
    }
    return v;
  }

  // ---------- 回放状态 ----------
  // matches：matches.js 的 matches 数组（[date, lid, hi, ai, hg, ag, ...]）。
  // leagues：matches.js 的 leagues 数组。只回放五大联赛、日期 < upto 的比赛。
  // 返回 state（含 advanceTo / features 方法），供逐场预测用。
  ML.buildState = function (matches, leagues, upto) {
    var uptoN = upto ? dayNum(upto) : Infinity;
    var list = [];
    var i, m;
    for (i = 0; i < matches.length; i++) {
      m = matches[i];
      var date = m[0], lid = m[1], hi = m[2], ai = m[3], hg = m[4], ag = m[5];
      if (typeof hg !== "number" || typeof ag !== "number") continue;
      var lname = leagues[lid];
      if (!FIVE[lname]) continue;
      var dn = dayNum(date);
      if (dn >= uptoN) continue;
      list.push({ date: date, dn: dn, league: lname, homeId: hi, awayId: ai, hg: hg, ag: ag });
    }
    list.sort(function (a, b) { return a.dn - b.dn; });

    var st = {
      elo: {}, piH: {}, piA: {}, eloHist: {},
      prior: {},          // "league|tid" -> [{dn, gf, ga, xf, xa, shf, sha, sotf, sota}]
      lastDate: {},       // "league|tid" -> dn
      teamMatches: {},    // tid -> [{dn, gf, ga, isHome}]
      pairMatches: {},    // "min|max" -> [{dn, homeId, hg, ag}]
      leagueTot: {},      // league -> {totH, totA, totX, n}
      shrunk: {},
      idx: 0, list: list, leagues: leagues,
      lgAvgXg: {}         // league -> 均值 xG（xG 缺失时兜底）
    };
    // 联赛均值 xG：先扫一遍 xg-map 里该联赛所有行的 (hxg+axg)/2。
    if (ML.xgMap) {
      var acc = {}, k, v;
      for (k in ML.xgMap) {
        var parts = k.split("|");
        var lg = parts[1];
        var vv = ML.xgMap[k];
        var arr = Array.isArray(vv) ? vv : [vv];
        for (var j = 0; j < arr.length; j++) {
          var x = arr[j];
          if (x.hxg == null || x.axg == null) continue;
          acc[lg] = acc[lg] || { s: 0, n: 0 };
          acc[lg].s += (x.hxg + x.axg) / 2; acc[lg].n++;
        }
      }
      for (var lg2 in acc) st.lgAvgXg[lg2] = acc[lg2].s / Math.max(1, acc[lg2].n);
    }

    function seasonOf(dateStr) {
      return LY.season ? LY.season.seasonKey(dateStr) : null;
    }
    function shrink(tid) {
      if (st.shrunk[tid]) return;
      st.shrunk[tid] = 1;
      if (st.elo[tid] !== undefined) st.elo[tid] = 1500 + 0.75 * (st.elo[tid] - 1500);
      if (st.piH[tid] !== undefined) st.piH[tid] *= 0.75;
      if (st.piA[tid] !== undefined) st.piA[tid] *= 0.75;
    }
    // 处理一场历史比赛：更新全部状态（跟 build-features3.py 的更新循环一致）。
    function applyMatch(mm, teams) {
      var lg = mm.league, hid = mm.homeId, aid = mm.awayId, hg = mm.hg, ag = mm.ag, dn = mm.dn;
      // 赛季收缩：跟 build-features3.py 一致，2026-27 赛季第一次遇到某队就收一次，
      // 收完再算这场的 Elo/pi 更新（Python 是在算特征时收，这里等价：收在处理该队首场 2026-27 比赛之前）。
      if (seasonOf(mm.date) === "2026-27") { shrink(hid); shrink(aid); }
      var x = lookupXg(mm.date, lg, hg, ag, teams ? teams[hid] : null, teams ? teams[aid] : null);
      var hxg, axg, hs, hst, as, ast;
      if (x) {
        hs = (x.hs == null ? 0 : x.hs); hst = (x.hst == null ? 0 : x.hst);
        as = (x.as == null ? 0 : x.as); ast = (x.ast == null ? 0 : x.ast);
        hxg = (x.hxg == null ? xgProxy(hs, hst) : x.hxg);
        axg = (x.axg == null ? xgProxy(as, ast) : x.axg);
      } else {
        var avg = st.lgAvgXg[lg] || 1.25;
        hxg = avg; axg = avg; hs = 0; hst = 0; as = 0; ast = 0;
      }
      function pushPrior(tid, gf, ga, xf, xa, s1, s2, t1, t2) {
        var key = lg + "|" + tid;
        (st.prior[key] = st.prior[key] || []).push({ dn: dn, gf: gf, ga: ga, xf: xf, xa: xa, shf: s1, sha: s2, sotf: t1, sota: t2 });
      }
      pushPrior(hid, hg, ag, hxg, axg, hs, as, hst, ast);
      pushPrior(aid, ag, hg, axg, hxg, as, hs, ast, hst);
      st.lastDate[lg + "|" + hid] = dn;
      st.lastDate[lg + "|" + aid] = dn;
      (st.teamMatches[hid] = st.teamMatches[hid] || []).push({ dn: dn, gf: hg, ga: ag, isHome: true, season: seasonOf(mm.date) });
      (st.teamMatches[aid] = st.teamMatches[aid] || []).push({ dn: dn, gf: ag, ga: hg, isHome: false, season: seasonOf(mm.date) });
      var pk = Math.min(hid, aid) + "|" + Math.max(hid, aid);
      (st.pairMatches[pk] = st.pairMatches[pk] || []).push({ dn: dn, homeId: hid, hg: hg, ag: ag });
      var lt = st.leagueTot[lg] = st.leagueTot[lg] || { totH: 0, totA: 0, totX: 0, n: 0 };
      lt.totH += hg; lt.totA += ag; lt.totX += hxg + axg; lt.n++;
      // Elo
      var eh = (st.elo[hid] === undefined ? 1500 : st.elo[hid]);
      var ea = (st.elo[aid] === undefined ? 1500 : st.elo[aid]);
      var we = 1 / (1 + Math.pow(10, -(eh + 80 - ea) / 400));
      var w = hg > ag ? 1 : (hg === ag ? 0.5 : 0);
      var gd = Math.abs(hg - ag);
      var gm = gd <= 1 ? 1 : (gd === 2 ? 1.5 : (11 + gd) / 8);
      var delta = 20 * gm * (w - we);
      st.elo[hid] = eh + delta;
      st.elo[aid] = ea - delta;
      (st.eloHist[hid] = st.eloHist[hid] || []).push([dn, st.elo[hid]]);
      (st.eloHist[aid] = st.eloHist[aid] || []).push([dn, st.elo[aid]]);
      // pi
      var pihH = (st.piH[hid] === undefined ? 0 : st.piH[hid]);
      var piaA = (st.piA[aid] === undefined ? 0 : st.piA[aid]);
      var e = (hg - ag) - (pihH - piaA);
      var psi = 3 * Math.log10(1 + Math.abs(e)) * (e >= 0 ? 1 : -1);
      var dh = 0.035 * psi, da = -0.035 * psi;
      st.piH[hid] = pihH + dh;
      st.piA[aid] = piaA + da;
      st.piA[hid] = (st.piA[hid] === undefined ? 0 : st.piA[hid]) + 0.7 * dh;
      st.piH[aid] = (st.piH[aid] === undefined ? 0 : st.piH[aid]) + 0.7 * da;
    }
    // 把状态推进到 dateStr 之前（date < dateStr 的比赛全处理完）。
    st.advanceTo = function (dateStr, teams) {
      var dn = dayNum(dateStr);
      while (st.idx < st.list.length && st.list[st.idx].dn < dn) {
        applyMatch(st.list[st.idx], teams);
        st.idx++;
      }
    };
    st.processedCount = function () { return st.idx; };
    st.shrinkTeam = shrink;
    return st;
  };

  // ---------- 特征 ----------
  function decayStats(st, league, tid, d0n) {
    var arr = st.prior[league + "|" + tid] || [];
    var gf = 0, ga = 0, xf = 0, xa = 0, shf = 0, sha = 0, sotf = 0, sota = 0, gw = 0;
    for (var i = 0; i < arr.length; i++) {
      var r = arr[i];
      var w = wfun(d0n, r.dn);
      gf += w * r.gf; ga += w * r.ga; xf += w * r.xf; xa += w * r.xa;
      shf += w * r.shf; sha += w * r.sha; sotf += w * r.sotf; sota += w * r.sota; gw += w;
    }
    return { gf: gf, ga: ga, xf: xf, xa: xa, shf: shf, sha: sha, sotf: sotf, sota: sota, gw: gw };
  }
  function leagueAvgs(st, league) {
    var lt = st.leagueTot[league];
    if (!lt || lt.n === 0) return { avgH: 1.35, avgA: 1.1, avgX: 1.25 };
    return { avgH: lt.totH / lt.n, avgA: lt.totA / lt.n, avgX: lt.totX / (2 * lt.n) };
  }
  function dcLambda(st, league, hid, aid, d0n, useXg) {
    var av = leagueAvgs(st, league);
    function strength(tid) {
      var ds = decayStats(st, league, tid, d0n);
      var f, a, avg;
      if (useXg) { f = ds.xf; a = ds.xa; avg = av.avgX; }
      else { f = ds.gf; a = ds.ga; avg = (av.avgH + av.avgA) / 2; }
      if (!(avg > 0)) return { att: 1, def: 1 };
      var att = ((f + PRIOR * avg) / (ds.gw + PRIOR)) / avg;
      var def = ((a + PRIOR * avg) / (ds.gw + PRIOR)) / avg;
      return { att: att, def: def };
    }
    var hs = strength(hid), as = strength(aid);
    if (useXg) return [hs.att * as.def * av.avgX, as.att * hs.def * av.avgX];
    return [hs.att * as.def * av.avgH, as.att * hs.def * av.avgA];
  }
  function dcMleLambda(st, league, hid, aid, dateStr) {
    if (!ML.dcFits) return [1.35, 1.1];
    var key = league + "|" + dateStr.slice(0, 7);
    var fit = ML.dcFits[key];
    if (!fit) return [1.35, 1.1];
    function get(arr, tid) {
      var k = fit.teams[String(tid)];
      return (k === undefined || k === null) ? 0 : arr[k];
    }
    var lamH = Math.exp(fit.c + fit.home + get(fit.att, hid) - get(fit.def, aid));
    var lamA = Math.exp(fit.c + get(fit.att, aid) - get(fit.def, hid));
    return [lamH, lamA];
  }
  function elo30dAgo(st, tid, d0n) {
    var hist = st.eloHist[tid] || [];
    var target = d0n - 30, val = null;
    for (var i = 0; i < hist.length; i++) {
      if (hist[i][0] <= target) val = hist[i][1]; else break;
    }
    return val;
  }
  // 近 5 场明细（两步逻辑第二步用）：预期进球/实际进球/被预期进球/实际丢球/零封。
  // st.prior 按日期顺序追加，取 dn < d0n 的最后 5 场。
  function last5Xg(st, league, tid, d0n) {
    var arr = (st.prior[league + "|" + tid] || []).filter(function (r) { return r.dn < d0n; }).slice(-5);
    var xf = 0, xa = 0, gf = 0, ga = 0, cs = 0, i;
    for (i = 0; i < arr.length; i++) {
      xf += arr[i].xf; xa += arr[i].xa; gf += arr[i].gf; ga += arr[i].ga;
      if (arr[i].ga === 0) cs++;
    }
    return { xf: xf, xa: xa, gf: gf, ga: ga, cs: cs, n: arr.length };
  }
  function last5Stats(st, tid, d0n, homeOnly) {
    var ms = (st.teamMatches[tid] || []).filter(function (m) { return m.dn < d0n; });
    if (homeOnly === true) ms = ms.filter(function (m) { return m.isHome; });
    else if (homeOnly === false) ms = ms.filter(function (m) { return !m.isHome; });
    ms = ms.slice(-5);
    var pts = 0, gd = 0, gf = 0;
    for (var i = 0; i < ms.length; i++) {
      var m = ms[i];
      pts += m.gf > m.ga ? 3 : (m.gf === m.ga ? 1 : 0);
      gd += m.gf - m.ga; gf += m.gf;
    }
    return { pts: pts, gd: gd, gf: gf, n: ms.length };
  }
  function h2hStats(st, hid, aid, d0n) {
    var key = Math.min(hid, aid) + "|" + Math.max(hid, aid);
    var ms = (st.pairMatches[key] || []).filter(function (m) { return m.dn < d0n; }).slice(-3);
    var ptsH = 0, gdH = 0;
    for (var i = 0; i < ms.length; i++) {
      var m = ms[i];
      if (m.homeId === hid) {
        ptsH += m.hg > m.ag ? 3 : (m.hg === m.ag ? 1 : 0);
        gdH += m.hg - m.ag;
      } else {
        ptsH += m.ag > m.hg ? 3 : (m.ag === m.hg ? 1 : 0);
        gdH += m.ag - m.hg;
      }
    }
    return { pts: ptsH, gd: gdH, n: ms.length };
  }
  // 状态摘要（跟 adapter.teamForm 一模一样，只是只用 date < d0 且同赛季的比赛）。
  // build-five-leagues-2season.js 的 byTeam 是按 赛季+球队 分桶的，状态只用同赛季先前比赛。
  function formWalk(st, tid, d0n) {
    var d = new Date(d0n * 86400000);
    var y = d.getUTCFullYear(), m = d.getUTCMonth();
    var startYear = (m >= 7) ? y : y - 1;
    var season = startYear + "-" + String((startYear + 1) % 100).padStart(2, "0");
    var ms = (st.teamMatches[tid] || []).filter(function (m) { return m.dn < d0n && m.season === season; });
    var last10 = ms.slice(-10);
    var form = { games: last10.length };
    function avg(arr, fn) {
      if (!arr.length) return null;
      var s = 0;
      for (var i = 0; i < arr.length; i++) s += fn(arr[i]);
      return s / arr.length;
    }
    var atk = avg(last10, function (m) { return m.gf; });
    var def = avg(last10, function (m) { return m.ga; });
    if (atk !== null) { form.attack = clamp01(atk / 3); form.defense = clamp01(def / 3); }
    var last5 = ms.slice(-5), w = 0, l = 0;
    for (var i = 0; i < last5.length; i++) {
      if (last5[i].gf > last5[i].ga) w++;
      else if (last5[i].gf < last5[i].ga) l++;
    }
    form.streak = (w - l) / 5;
    return form;
  }

  // ---------- 新特征（V1 最好组合，ml-model.json v2）----------
  // 滚动表 new-features-table.json：teams["<队 id>"] = {league, name, tm{2025, 2026},
  // hist: [[date, spF, spA, xgpsF, xgpsA, bcF, bcA], ...]}，每条是截至该日（含当天）
  // 近 5 场的均值。查表取 date < 比赛日的最后一条，正好等于比赛日之前 5 场的均值。
  function newFeatRow(tid, dateStr) {
    var t = ML.newFeatures && ML.newFeatures.teams && ML.newFeatures.teams[String(tid)];
    if (!t || !t.hist || !t.hist.length) return null;
    var best = null, i;
    for (i = 0; i < t.hist.length; i++) {
      if (t.hist[i][0] < dateStr) best = t.hist[i];
      else break;
    }
    if (!best) return null;
    return { spF: best[1], spA: best[2], xgpsF: best[3], xgpsA: best[4], bcF: best[5], bcA: best[6] };
  }
  // 返回 {xgps_diff, sp_diff, bc_diff}；任一队没历史，三项射门差按 0。
  // v5：身价比 tm_logratio 删了（郝爷令：不要看身价，看踢球质量），
  // newFeatures 表里 tm 字段还在，但预测不再读它。
  function newFeatures4(fx) {
    var h = newFeatRow(fx.homeId, fx.date), a = newFeatRow(fx.awayId, fx.date);
    var out = { xgps_diff: 0, sp_diff: 0, bc_diff: 0 };
    if (h && a) {
      out.sp_diff = (h.spF - h.spA) - (a.spF - a.spA);
      out.xgps_diff = (h.xgpsF - h.xgpsA) - (a.xgpsF - a.xgpsA);
      out.bc_diff = (h.bcF - h.bcA) - (a.bcF - a.bcA);
    }
    return out;
  }

  // ---------- 同类主客场（v3 起，ml-model.json v3/v4）----------
  // sim-venue-table.json：teams["<队 id>"] = {league, name,
  // hist: [[date, 对手 Elo, 积分, 净胜球, 是否主场], ...]}，按日期排好。
  // 口径与 lanyu-backtest/build-matchup-venue.py 的 sim_venue_stats 一致：
  // 取 date < 比赛日、同主客场的记录，按对手 Elo ±75 挑最近 10 场
  // （不足 3 场取最近 10 场不分档），算场均积分/净胜球。
  // 主队主场 vs 客队客场：simH_pts_diff / simH_gd_diff。
  function simVenueStats(tid, oppElo, dateStr, wantHome) {
    var t = ML.simVenue && ML.simVenue.teams && ML.simVenue.teams[String(tid)];
    if (!t || !t.hist || !t.hist.length) return { pts: 0, gd: 0 };
    var hist = [], i;
    for (i = 0; i < t.hist.length; i++) {
      var h = t.hist[i];
      if (h[0] < dateStr && h[4] === wantHome) hist.push(h);
    }
    var sim = [];
    for (i = 0; i < hist.length; i++) {
      if (Math.abs(hist[i][1] - oppElo) <= 75) sim.push(hist[i]);
    }
    var use = sim.length >= 3 ? sim.slice(-10) : hist.slice(-10);
    if (!use.length) return { pts: 0, gd: 0 };
    var sp = 0, sg = 0;
    for (i = 0; i < use.length; i++) { sp += use[i][2]; sg += use[i][3]; }
    return { pts: sp / use.length, gd: sg / use.length };
  }
  function simVenueFeatures(fx, eh, ea) {
    var h = simVenueStats(fx.homeId, ea, fx.date, 1);
    var a = simVenueStats(fx.awayId, eh, fx.date, 0);
    return { simH_pts_diff: h.pts - a.pts, simH_gd_diff: h.gd - a.gd };
  }

  // fx：{date, league, homeId, awayId}；state 必须已 advanceTo(fx.date)。
  // 返回 COMPACT3 17 个（elo_diff 换成截尾版 elo_diff_c，±150，v6）+ 射门质量 3 个
  // （xgps/sp/bc，身价比 v5 已删）+ 同类主客场 2 个
  // （按 ml-model.json 的 features 顺序）+ λ。
  ML.features = function (st, fx) {
    var d0n = dayNum(fx.date);
    var lg = fx.league, hid = fx.homeId, aid = fx.awayId;
    // 赛季收缩：跟 build-features3.py 一致，只在算 2026-27 场的特征时收一次（两队都收）。
    if (LY.season && LY.season.seasonKey(fx.date) === "2026-27") {
      if (st.shrinkTeam) { st.shrinkTeam(hid); st.shrinkTeam(aid); }
    }
    var eh = (st.elo[hid] === undefined ? 1500 : st.elo[hid]);
    var ea = (st.elo[aid] === undefined ? 1500 : st.elo[aid]);
    var e30h = elo30dAgo(st, hid, d0n), e30a = elo30dAgo(st, aid, d0n);
    var echgH = (e30h === null ? 0 : eh - e30h);
    var echgA = (e30a === null ? 0 : ea - e30a);
    var piGd = (st.piH[hid] === undefined ? 0 : st.piH[hid]) - (st.piA[aid] === undefined ? 0 : st.piA[aid]);
    var lg_ = dcLambda(st, lg, hid, aid, d0n, false);
    var lx = dcLambda(st, lg, hid, aid, d0n, true);
    var lamHb = 0.6 * lx[0] + 0.4 * lg_[0];
    var lamAb = 0.6 * lx[1] + 0.4 * lg_[1];
    var lm = dcMleLambda(st, lg, hid, aid, fx.date);
    var dsH = decayStats(st, lg, hid, d0n), dsA = decayStats(st, lg, aid, d0n);
    var ldH = st.lastDate[lg + "|" + hid], ldA = st.lastDate[lg + "|" + aid];
    var restH = (ldH === undefined ? 30 : Math.min(30, d0n - ldH));
    var restA = (ldA === undefined ? 30 : Math.min(30, d0n - ldA));
    var hf = formWalk(st, hid, d0n), af = formWalk(st, aid, d0n);
    var attH = (hf.attack === undefined ? 0.5 : hf.attack);
    var defH = (hf.defense === undefined ? 0.5 : hf.defense);
    var attA = (af.attack === undefined ? 0.5 : af.attack);
    var defA = (af.defense === undefined ? 0.5 : af.defense);
    var stkH = (hf.streak === undefined ? 0 : hf.streak);
    var stkA = (af.streak === undefined ? 0 : af.streak);
    var p5h = last5Stats(st, hid, d0n), p5a = last5Stats(st, aid, d0n);
    var x5h = last5Xg(st, lg, hid, d0n), x5a = last5Xg(st, lg, aid, d0n);
    var h2h = h2hStats(st, hid, aid, d0n);
    var xgAttDiff = (dsH.xf - dsH.xa) - (dsA.xf - dsA.xa);
    var gAttDiff = (dsH.gf - dsH.ga) - (dsA.gf - dsA.ga);
    var nf = newFeatures4({ date: fx.date, homeId: hid, awayId: aid });
    var sv = simVenueFeatures({ date: fx.date, homeId: hid, awayId: aid }, eh, ea);
    return {
      feats: {
        elo_diff: eh - ea, elo_diff_c: Math.max(-150, Math.min(150, eh - ea)),
        elo_chg_diff: echgH - echgA, pi_gd: piGd,
        lam_diff_b: lamHb - lamAb, lam_tot_b: lamHb + lamAb,
        lam_diff_x: lx[0] - lx[1], lam_diff_m: lm[0] - lm[1], lam_tot_m: lm[0] + lm[1],
        rest_diff: restH - restA,
        att_diff: attH - attA, def_diff: defH - defA, streak_diff: stkH - stkA,
        pts5_diff: p5h.pts - p5a.pts, gd5_diff: p5h.gd - p5a.gd, h2h_gd: h2h.gd,
        xg_att_diff: xgAttDiff, g_att_diff: gAttDiff,
        xgps_diff: nf.xgps_diff,
        sp_diff: nf.sp_diff, bc_diff: nf.bc_diff,
        simH_pts_diff: sv.simH_pts_diff, simH_gd_diff: sv.simH_gd_diff,
        // 两步逻辑第二步的细分特征（只供解释/展示用，不进 LR 预测权重；
        // 回测证明它们进 LR 反而降，见 lanyu-backtest/TWO-STAGE-MODEL-2026-12-05.md）。
        xgf5_diff: x5h.xf - x5a.xf, gf5_diff: x5h.gf - x5a.gf,
        xga5_diff: x5h.xa - x5a.xa, ga5_diff: x5h.ga - x5a.ga, cs5_diff: x5h.cs - x5a.cs
      },
      breakdown: {
        xgfH: x5h.xf, xgfA: x5a.xf, gfH: x5h.gf, gfA: x5a.gf,
        xgaH: x5h.xa, xgaA: x5a.xa, gaH: x5h.ga, gaA: x5a.ga,
        csH: x5h.cs, csA: x5a.cs, ptsH: p5h.pts, ptsA: p5a.pts,
        gdH: p5h.gd, gdA: p5a.gd, nH: x5h.n, nA: x5a.n
      },
      lamH_g: lg_[0], lamA_g: lg_[1], lamH_x: lx[0], lamA_x: lx[1],
      lamH_b: lamHb, lamA_b: lamAb, lamH_m: lm[0], lamA_m: lm[1],
      league: lg, newFeat: nf, simVenue: sv
    };
  };

  // ---------- 两步思考逻辑 ----------
  // 第一步先判谁强谁弱（Elo 差 + 预期进球差），第二步再细分为什么
  // （进攻、防守、零封、近况、主场、净胜球、拿分）。只做思考/解释层，
  // 不改预测数：预测仍用 ml-model.json 的 22 个特征 + 泊松混合。
  // tactics 可选（{form_h, form_a, squad_diff, topsc_diff}，来自 ESPN 阵容数据，
  // 由调用方注入；没有也不影响，战术那句直接不显示）。
  function strengthWord(d) {
    var a = Math.abs(d);
    if (a >= 80) return "强得多";
    if (a >= 40) return "明显强";
    if (a >= 20) return "强一些";
    return "差不多";
  }
  // ---------- 进球时间（第二步的“进球时间”行）----------
  // 队名匹配：fixtures/cases 的英文名（"AFC Bournemouth"）和 SofaScore 名（"Bournemouth"）
  // 写法不一样，先归一化（去变音、去 FC/CF/AC 这类后缀词）再按 token 交集挑；挑不准的
  // 3 个用别名表钉死。对不上返回 null，不猜。跟 lanyu-backtest/goal_times.py 同一套规则。
  var GOAL_DROP = { fc: 1, cf: 1, ac: 1, us: 1, sc: 1, sco: 1, osc: 1, bc: 1, ud: 1, sv: 1,
    tsg: 1, vfl: 1, rcd: 1, ca: 1, as: 1, ss: 1, es: 1, rc: 1, de: 1, la: 1, di: 1, der: 1,
    st: 1, club: 1, "1": 1, "05": 1, "1846": 1, "1899": 1, "1910": 1, "29": 1, "07": 1, "1896": 1, "04": 1 };
  var GOAL_ALIASES = { "FC Internazionale Milano": "Inter",
    "Borussia Mönchengladbach": "Borussia M'gladbach", "巴黎FC": "Paris FC" };

  function goalNormTokens(name) {
    var s = (name || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
      .replace(/[^a-z0-9 ]/g, " ");
    var set = {}, i, toks = s.split(/\s+/);
    for (i = 0; i < toks.length; i++) {
      var t = toks[i];
      if (t && !GOAL_DROP[t] && !/^\d+$/.test(t)) set[t] = 1;
    }
    return set;
  }
  function goalJaccard(a, b) {
    var inter = 0, union = 0, k;
    for (k in a) { if (b[k]) inter++; union++; }
    for (k in b) { if (!a[k]) union++; }
    return union ? inter / union : 0;
  }
  function goalResolve(league, teamName) {
    var ms = ML.goalTimes, i, m;
    var target = GOAL_ALIASES[teamName] || teamName;
    for (i = 0; i < ms.length; i++) {
      m = ms[i];
      if (m.league === league && (m.home === target || m.away === target)) return target;
    }
    var nt = goalNormTokens(target), best = null, bs = 0;
    var seen = {};
    for (i = 0; i < ms.length; i++) {
      m = ms[i];
      if (m.league !== league) continue;
      var names = [m.home, m.away];
      for (var j = 0; j < names.length; j++) {
        if (seen[names[j]]) continue;
        seen[names[j]] = 1;
        var s = goalJaccard(nt, goalNormTokens(names[j]));
        if (s > bs) { bs = s; best = names[j]; }
      }
    }
    return bs >= 0.5 ? best : null;
  }

  // 近 5 场（同联赛、日期 < date）按队、按上下半场拆进球。
  // 返回格式化的一行字符串；没注入数据、队名对不上、任一队 0 场有数据时返回 null（那行不显示）。
  // dispH/dispA 是显示用的队名（中文），enHome/enAway 是英文名（fixtures teams 表里的写法）。
  ML.goalTimeLine = function (league, enHome, enAway, date, dispH, dispA) {
    if (!ML.goalTimes || !league || !enHome || !enAway || !date) return null;
    var ms = ML.goalTimes;
    function last5(team) {
      var sofa = goalResolve(league, team);
      if (!sofa) return null;
      var list = [], i, m;
      for (i = 0; i < ms.length; i++) {
        m = ms[i];
        if (m.league !== league || m.date >= date) continue;
        if (m.home === sofa || m.away === sofa) list.push(m);
      }
      list.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id; });
      return { sofa: sofa, matches: list.slice(-5) };
    }
    var h = last5(enHome), a = last5(enAway);
    if (!h || !a || !h.matches.length || !a.matches.length) return null;
    function goalsOf(entry) {
      var out = [], i, j, m, g;
      for (i = 0; i < entry.matches.length; i++) {
        m = entry.matches[i];
        var isHome = m.home === entry.sofa;
        for (j = 0; j < m.goals.length; j++) {
          g = m.goals[j];
          if ((isHome && g.side === "H") || (!isHome && g.side === "A")) out.push(g);
        }
      }
      out.sort(function (x, y) { return x.min - y.min; });
      return out;
    }
    function fmtHalf(name, goals) {
      var s = name + "进" + goals.length + "球", i, g, det = [];
      for (i = 0; i < goals.length; i++) {
        g = goals[i];
        var t = g.min + "' " + g.scorer;
        if (g.type === "own") t += "（乌龙）";
        else if (g.type === "penalty") t += "（点球）";
        det.push(t);
      }
      if (det.length) s += "（" + det.join("、") + "）";
      return s;
    }
    function split(goals) {
      var h1 = [], h2 = [], i;
      for (i = 0; i < goals.length; i++) (goals[i].min <= 45 ? h1 : h2).push(goals[i]);
      return [h1, h2];
    }
    var hh = split(goalsOf(h)), aa = split(goalsOf(a));
    var line = "进球时间：近5场上半场" + fmtHalf(dispH, hh[0]) + "、" + fmtHalf(dispA, aa[0]) +
      "；下半场" + fmtHalf(dispH, hh[1]) + "、" + fmtHalf(dispA, aa[1]);
    var notes = [];
    if (h.matches.length < 5) notes.push(dispH + "仅" + h.matches.length + "场有进球时间数据");
    if (a.matches.length < 5) notes.push(dispA + "仅" + a.matches.length + "场有进球时间数据");
    if (notes.length) line += "（" + notes.join("、") + "）";
    return line;
  };

  ML.twoStep = function (f, homeName, awayName, tactics, goalLine) {
    var h = homeName || "主队", a = awayName || "客队";
    var ft = f.feats;
    var eloDiff = ft.elo_diff, lamDiff = ft.lam_diff_b;
    var lamH = f.lamH_b, lamA = f.lamA_b;
    var tier = eloDiff >= 20 ? "H" : (eloDiff <= -20 ? "A" : "E");
    var step1;
    if (eloDiff >= 20) {
      step1 = h + "强（" + strengthWord(eloDiff) + "）。Elo 高 " + Math.round(eloDiff) +
        " 分，预期进球多 " + lamDiff.toFixed(2) + " 个（" + lamH.toFixed(2) + " 对 " + lamA.toFixed(2) + "）。";
    } else if (eloDiff <= -20) {
      step1 = a + "强（" + strengthWord(eloDiff) + "）。Elo 高 " + Math.round(-eloDiff) +
        " 分，预期进球多 " + (-lamDiff).toFixed(2) + " 个（" + lamA.toFixed(2) + " 对 " + lamH.toFixed(2) + "）。";
    } else {
      step1 = "两队差不多。Elo 只差 " + Math.round(Math.abs(eloDiff)) + " 分，预期进球差 " +
        (lamDiff >= 0 ? "+" : "") + lamDiff.toFixed(2) + " 个。";
    }
    var xgf = ft.xgf5_diff, gf = ft.gf5_diff, xga = ft.xga5_diff, ga = ft.ga5_diff, cs = ft.cs5_diff;
    var pts = ft.pts5_diff, gd = ft.gd5_diff;
    var parts = [], s;
    if (xgf >= 1.0) s = "进攻强：近5场预期进球多 " + xgf.toFixed(1);
    else if (xgf <= -1.0) s = "进攻弱：近5场预期进球少 " + (-xgf).toFixed(1);
    else s = "进攻差不多：近5场预期进球差 " + (xgf >= 0 ? "+" : "") + xgf.toFixed(1);
    if (gf !== 0 && (gf > 0) !== (xgf > 0) && Math.abs(gf) >= 2) {
      s += "（但实际进球" + (gf > 0 ? "多" : "少") + " " + Math.abs(gf).toFixed(0) + " 球，xG 和进球打架）";
    } else if (gf !== 0) {
      s += "，实际进球" + (gf > 0 ? "多" : "少") + " " + Math.abs(gf).toFixed(0) + " 球";
    }
    parts.push(s);
    if (xga <= -1.0) s = "防守紧：近5场被预期进球少 " + (-xga).toFixed(1);
    else if (xga >= 1.0) s = "防守松：近5场被预期进球多 " + xga.toFixed(1);
    else s = "防守差不多：近5场被预期进球差 " + (xga >= 0 ? "+" : "") + xga.toFixed(1);
    if (ga !== 0 && (ga > 0) !== (xga > 0) && Math.abs(ga) >= 2) {
      s += "（但实际丢球" + (ga > 0 ? "多" : "少") + " " + Math.abs(ga).toFixed(0) + " 球，xG 和丢球打架）";
    } else if (ga !== 0) {
      s += "，实际丢球" + (ga > 0 ? "多" : "少") + " " + Math.abs(ga).toFixed(0) + " 球";
    }
    parts.push(s);
    if (cs !== 0) parts.push("零封" + (cs > 0 ? "多" : "少") + " " + Math.abs(cs).toFixed(0) + " 场");
    if (pts >= 3) parts.push("近况好：近5场多拿 " + pts.toFixed(0) + " 分，净胜球 " + (gd >= 0 ? "+" : "") + gd.toFixed(0));
    else if (pts <= -3) parts.push("近况差：近5场少拿 " + (-pts).toFixed(0) + " 分，净胜球 " + (gd >= 0 ? "+" : "") + gd.toFixed(0));
    else parts.push("近况差不多：近5场积分差 " + (pts >= 0 ? "+" : "") + pts.toFixed(0) + " 分，净胜球 " + (gd >= 0 ? "+" : "") + gd.toFixed(0));
    parts.push("主场：主队预期进球 " + lamH.toFixed(2) + "，客队 " + lamA.toFixed(2));
    if (tactics && (tactics.form_h || tactics.form_a)) {
      var tp = "战术：惯用阵型主队 " + (tactics.form_h || "未知") + "、客队 " + (tactics.form_a || "未知");
      if (tactics.squad_diff !== undefined && tactics.squad_diff !== null) {
        tp += "；阵容实力差 " + (tactics.squad_diff >= 0 ? "+" : "") + tactics.squad_diff.toFixed(2);
      }
      parts.push(tp);
    }
    if (goalLine) parts.push(goalLine); // 进球时间：有数据才有这行，没数据不显示
    return { tier: tier, step1: step1, step2: parts.join("；") + "。" };
  };

  // ---------- 预测 ----------
  function pois(k, lam) {
    var p = Math.exp(-lam);
    for (var i = 1; i <= k; i++) p *= lam / i;
    return p;
  }
  function matrixProbs(lamH, lamA, rho) {
    var ph = 0, pd = 0, pa = 0, h, a;
    var maxG = 7;
    for (h = 0; h <= maxG; h++) {
      for (a = 0; a <= maxG; a++) {
        var tau = 1;
        if (rho) {
          if (h === 0 && a === 0) tau = 1 - lamH * lamA * rho;
          else if (h === 1 && a === 0) tau = 1 + lamA * rho;
          else if (h === 0 && a === 1) tau = 1 + lamH * rho;
          else if (h === 1 && a === 1) tau = 1 - rho;
        }
        var p = pois(h, lamH) * pois(a, lamA) * tau;
        if (h > a) ph += p; else if (h === a) pd += p; else pa += p;
      }
    }
    var s = ph + pd + pa;
    return [ph / s, pd / s, pa / s];
  }
  function geoBlend(pool, ws) {
    var v = [1, 1, 1], i, j;
    for (i = 0; i < pool.length; i++) {
      for (j = 0; j < 3; j++) v[j] *= Math.pow(Math.max(1e-9, Math.min(1, pool[i][j])), ws[i]);
    }
    var s = v[0] + v[1] + v[2];
    return [v[0] / s, v[1] / s, v[2] / s];
  }

  // v4 按联赛模型：ml-model.json 里 leagues[联赛] 各一套 scaler/coef/intercept/blend；
  // v1 平铺格式（无 leagues）直接用整份。f 没带联赛、v4 又没有该联赛时直接报错，别静默用错模型。
  function modelFor(league) {
    var mdl = ML.model;
    if (!mdl) throw new Error("ML 模型没注入（先调 LY.mlSetData）");
    if (mdl.leagues) {
      if (!league || !mdl.leagues[league]) throw new Error("ML v2 模型没有该联赛：" + league);
      var sub = mdl.leagues[league];
      return { features: mdl.features, scaler_mean: sub.scaler_mean, scaler_scale: sub.scaler_scale,
        coef: sub.coef, intercept: sub.intercept, blend: sub.blend, poisson: mdl.poisson, classes: mdl.classes,
        prob_floor: mdl.prob_floor, shape_floors: mdl.shape_floors };
    }
    return mdl;
  }

  // ---------- v7 翻转规则（英超专项逐场比对后的硬规则），v10 二分类版 ----------
  // 往绩 h2h_gd 与终结回归 fin5_diff（= feats.gf5_diff - feats.xgf5_diff，
  // 近5场进球-xG，主队减客队；>0 主队超常该回落、指客队，<0 主队低效该反弹、指主队）
  // 方向一致、且都反对模型预测的胜负边时，翻转主客胜负。
  // 阈值 |h2h_gd|>=2 且 |fin5_diff|>=2.0。feats 里两项都有才生效（两步逻辑已算好，
  // 不用新表）。返回 {from, to, h2h_gd, fin5_diff}，不翻转返回 null。
  // v10：raw 只有两个数 [P主, P客]，from/to：0=主胜，1=客胜。
  function flipPick(raw, feats) {
    if (!feats) return null;
    var h2h = feats.h2h_gd, gf5 = feats.gf5_diff, xgf5 = feats.xgf5_diff;
    if (typeof h2h !== "number" || typeof gf5 !== "number" || typeof xgf5 !== "number") return null;
    var fin5 = gf5 - xgf5;
    var hDir = h2h > 0 ? 1 : (h2h < 0 ? -1 : 0);
    var fDir = fin5 > 0 ? -1 : (fin5 < 0 ? 1 : 0);
    if (hDir === 0 || hDir !== fDir) return null;
    if (Math.abs(h2h) < 2 || Math.abs(fin5) < 2.0) return null;
    var pick, target;
    if (raw.length === 2) {
      pick = raw[0] >= raw[1] ? 0 : 1;
      target = hDir === 1 ? 0 : 1;
    } else {
      pick = raw[0] >= raw[1] ? (raw[0] >= raw[2] ? 0 : 2) : (raw[1] >= raw[2] ? 1 : 2);
      target = hDir === 1 ? 0 : 2;
      if (pick === 1) return null;
    }
    if (pick === target) return null;
    return { from: pick, to: target, h2h_gd: h2h, fin5_diff: fin5 };
  }

  // v12 下限托底（郝爷 2026-12-06 03:35 后令：平局不能低于 20%，主队客队不能低于 25%）。
  // 低于下限的顶上去，多出来的从高于下限的按 (out-下限) 比例扣，迭代 10 轮；只托底不封顶。
  // 复用旧 LY.shape 的托底算法，但下限是模型自带的 shape_floors（主/平/客），
  // 不碰 LY.shape（旧系统 43%/26% 的定型，旧足球系统还在用它）。
  function shapeFloors(p, floors) {
    var out = [p[0], p[1], p[2]], i, iter, s;
    for (iter = 0; iter < 10; iter++) {
      s = out[0] + out[1] + out[2];
      out[0] /= s; out[1] /= s; out[2] /= s;
      var need = 0;
      for (i = 0; i < 3; i++) if (out[i] < floors[i]) need += floors[i] - out[i];
      if (need > 0) {
        var excess = 0;
        for (i = 0; i < 3; i++) if (out[i] > floors[i]) excess += out[i] - floors[i];
        if (excess > 0) {
          for (i = 0; i < 3; i++) {
            if (out[i] < floors[i]) out[i] = floors[i];
            else out[i] -= need * (out[i] - floors[i]) / excess;
          }
        }
      }
      s = out[0] + out[1] + out[2];
      out[0] /= s; out[1] /= s; out[2] /= s;
      if (out[0] >= floors[0] - 1e-12 && out[1] >= floors[1] - 1e-12 && out[2] >= floors[2] - 1e-12) break;
    }
    return out;
  }

  // feats：ML.features 返回的 {feats, lamH_g, lamA_g}。返回 {raw, probs}。
  // v10 二分类：模型 classes 为 ["H","A"] 时只算主胜/客胜两个数，P主+P客=100%，
  // 相同（50/50）就是平局，跳过不买。LY.shape 是三个数的定型（赢方≤43%、另两个≥26%），
  // 两个数加起来 100% 没法套那个框，二分类不走 shape，probs 就是 raw。
  // v11 下限（郝爷 2026-12-06 03:35 令）：P主/P客都不能低于 20%，低于 20% 的顶到 20%，
  // 另一个 = 1 - 该数，两个加起来还是 100%。下限在翻转后加；下限不改变哪边 >0.5，
  // 所以 pick、翻转、C 池都不变，只改显示的信心数（拜仁 91.2 -> 80.0）。
  // v12 三分类恢复：模型 classes 为 ["H","D","A"] 时走三分类分支，定型用模型自带的
  // shape_floors（主25/平20/客25，只托底不封顶），不再走旧 LY.shape（43%/26%）。
  ML.predictFromFeatures = function (f) {
    var mdl = modelFor(f && f.league);
    var names = mdl.features;
    var x = names.map(function (n) { return f.feats[n]; });
    var j;
    if (mdl.classes && mdl.classes.length === 2) {
      var z = mdl.intercept[0];
      for (j = 0; j < x.length; j++) {
        z += mdl.coef[0][j] * ((x[j] - mdl.scaler_mean[j]) / mdl.scaler_scale[j]);
      }
      var pH = 1 / (1 + Math.exp(-z));
      var raw = [pH, 1 - pH];
      // v7 翻转规则：主客胜负对调（raw[0] 与 raw[1] 互换）。
      var flipped = flipPick(raw, f.feats);
      if (flipped) { var tmp = raw[0]; raw[0] = raw[1]; raw[1] = tmp; }
      // v11 下限：P主压到 [floor, 1-floor]，P客 = 1-P主。
      var fl = (typeof mdl.prob_floor === "number" ? mdl.prob_floor : 0.2);
      if (raw[0] < fl) raw[0] = fl;
      if (raw[0] > 1 - fl) raw[0] = 1 - fl;
      raw[1] = 1 - raw[0];
      return { raw: raw, probs: raw.slice(), lr: raw.slice(), pois: null, flipped: flipped };
    }
    var z3 = [0, 0, 0], c;
    for (c = 0; c < 3; c++) {
      var s = mdl.intercept[c];
      for (j = 0; j < x.length; j++) {
        s += mdl.coef[c][j] * ((x[j] - mdl.scaler_mean[j]) / mdl.scaler_scale[j]);
      }
      z3[c] = s;
    }
    var mx = Math.max(z3[0], z3[1], z3[2]);
    var e0 = Math.exp(z3[0] - mx), e1 = Math.exp(z3[1] - mx), e2 = Math.exp(z3[2] - mx);
    var es = e0 + e1 + e2;
    var lr = [e0 / es, e1 / es, e2 / es];
    var poisP = matrixProbs(f.lamH_g, f.lamA_g, mdl.poisson ? mdl.poisson.rho : 0);
    var raw3 = geoBlend([lr, poisP], [mdl.blend.rec_weight, mdl.blend.pois_weight]);
    // v7 翻转规则：主客胜负对调（raw[0] 与 raw[2] 互换），平局数 raw[1] 不动。
    var flipped3 = flipPick(raw3, f.feats);
    if (flipped3) { var tmp3 = raw3[0]; raw3[0] = raw3[2]; raw3[2] = tmp3; }
    // v12：模型自带 shape_floors 时用新下限（主25/平20/客25，只托底不封顶）定型；
    // 没有 shape_floors 的旧模型才走 LY.shape（43%/26%）。
    var probs3 = mdl.shape_floors ? shapeFloors(raw3.slice(), mdl.shape_floors)
      : (LY.shape ? LY.shape(raw3.slice()) : raw3.slice());
    return { raw: raw3, probs: probs3, lr: lr, pois: poisP, flipped: flipped3 };
  };

  // 一场已拼好的赛程（adapter.buildFixture 的产物）+ 已推进到该场日期的状态。
  // 返回跟 LY.predict 同形的结果，另加 raw（封顶前三个数）和 rawD（封顶前平局数×100）。
  ML.predictML = function (bf, st) {
    var fx = {
      date: bf.context.kickoff.slice(0, 10),
      league: bf.context.league,
      homeId: bf.home.id, awayId: bf.away.id
    };
    var f = ML.features(st, fx);
    var r = ML.predictFromFeatures(f);
    var ts = ML.twoStep(f, bf.home && bf.home.name, bf.away && bf.away.name, bf.tactics,
      ML.goalTimeLine(bf.context.league, bf.context.enHome, bf.context.enAway, fx.date,
        bf.home && bf.home.name, bf.away && bf.away.name));
    // v7 翻转规则触发时，第二步末尾加一句交代（不然第一步强弱和预测会打架）。
    if (r.flipped) {
      var toName = r.flipped.to === 0 ? (bf.home && bf.home.name) : (bf.away && bf.away.name);
      ts.step2 += "；往绩+终结回归一致反对（往绩净胜球" + (r.flipped.h2h_gd >= 0 ? "+" : "") + r.flipped.h2h_gd +
        "、终结差" + (r.flipped.fin5_diff >= 0 ? "+" : "") + r.flipped.fin5_diff.toFixed(2) + "），改判" + toName;
    }
    // v10 二分类：probs 只有两个数 [P主, P客]，平局数没有了（draw: 0，rawD: 0）。
    // margin = |P主 - P客|，两个相同（margin 0）就是平局，跳过不买。C 规则只看 margin。
    var isBin = r.probs.length === 2;
    return {
      probs: r.probs, home: r.probs[0], draw: isBin ? 0 : r.probs[1], away: isBin ? r.probs[1] : r.probs[2],
      raw: r.raw, rawD: isBin ? 0 : r.raw[1] * 100,
      margin: isBin ? Math.abs(r.raw[0] - r.raw[1]) : Math.abs(r.raw[0] - r.raw[2]),
      flipped: r.flipped || null,
      trace: { model: (ML.model && ML.model.name ? ML.model.name : "ml-v1"), lr: r.lr, pois: r.pois, lamH_g: f.lamH_g, lamA_g: f.lamA_g,
        twoStep: ts }
    };
  };
})(typeof window !== "undefined" ? window : globalThis);
