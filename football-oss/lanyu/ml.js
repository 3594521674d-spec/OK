/* 蓝鱼 ML 模型 v1 · 近期加权逻辑回归 × 泊松进球 λ（几何混合 0.9/0.1）
   2026-12-05 郝爷点头推上线：五大联赛测试集 108 场（基线 103 场）。
   特征：COMPACT3（17 个），全部 walk-forward（只用当场日期之前的比赛）。
   数据由调用方注入（LY.mlSetData）：ml-model.json（LR 系数）、dc-fits.json（MLE λ 拟合）、
   xg-map.json（每场 xG/射门）。本文件只算数，不读文件、不联网。
   输出：raw（混合前三个数）+ probs（LY.shape 定型后，供显示/选边）。
   C 规则用的 rawD = raw[1] * 100（封顶前平局数），由调用方取。 */
(function (global) {
  "use strict";
  var LY = global.蓝鱼 = global.蓝鱼 || {};
  var ML = LY.ml = LY.ml || {};

  var HALF = 180, PRIOR = 4.0;
  var FIVE = { "英超": 1, "西甲": 1, "德甲": 1, "意甲": 1, "法甲": 1 };

  ML.model = null; ML.dcFits = null; ML.xgMap = null;

  ML.setData = function (d) {
    if (d.model) ML.model = d.model;
    if (d.dcFits) ML.dcFits = d.dcFits;
    if (d.xgMap) ML.xgMap = d.xgMap;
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

  // fx：{date, league, homeId, awayId}；state 必须已 advanceTo(fx.date)。
  // 返回 17 个 COMPACT3 特征（按 ml-model.json 的 features 顺序）+ λ。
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
    var h2h = h2hStats(st, hid, aid, d0n);
    var xgAttDiff = (dsH.xf - dsH.xa) - (dsA.xf - dsA.xa);
    var gAttDiff = (dsH.gf - dsH.ga) - (dsA.gf - dsA.ga);
    return {
      feats: {
        elo_diff: eh - ea, elo_chg_diff: echgH - echgA, pi_gd: piGd,
        lam_diff_b: lamHb - lamAb, lam_tot_b: lamHb + lamAb,
        lam_diff_x: lx[0] - lx[1], lam_diff_m: lm[0] - lm[1], lam_tot_m: lm[0] + lm[1],
        rest_diff: restH - restA,
        att_diff: attH - attA, def_diff: defH - defA, streak_diff: stkH - stkA,
        pts5_diff: p5h.pts - p5a.pts, gd5_diff: p5h.gd - p5a.gd, h2h_gd: h2h.gd,
        xg_att_diff: xgAttDiff, g_att_diff: gAttDiff
      },
      lamH_g: lg_[0], lamA_g: lg_[1], lamH_x: lx[0], lamA_x: lx[1],
      lamH_b: lamHb, lamA_b: lamAb, lamH_m: lm[0], lamA_m: lm[1]
    };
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

  // feats：ML.features 返回的 {feats, lamH_g, lamA_g}。返回 {raw, probs}。
  ML.predictFromFeatures = function (f) {
    var mdl = ML.model;
    if (!mdl) throw new Error("ML 模型没注入（先调 LY.mlSetData）");
    var names = mdl.features;
    var x = names.map(function (n) { return f.feats[n]; });
    var z = [0, 0, 0], c, j;
    for (c = 0; c < 3; c++) {
      var s = mdl.intercept[c];
      for (j = 0; j < x.length; j++) {
        s += mdl.coef[c][j] * ((x[j] - mdl.scaler_mean[j]) / mdl.scaler_scale[j]);
      }
      z[c] = s;
    }
    var mx = Math.max(z[0], z[1], z[2]);
    var e0 = Math.exp(z[0] - mx), e1 = Math.exp(z[1] - mx), e2 = Math.exp(z[2] - mx);
    var es = e0 + e1 + e2;
    var lr = [e0 / es, e1 / es, e2 / es];
    var poisP = matrixProbs(f.lamH_g, f.lamA_g, mdl.poisson ? mdl.poisson.rho : 0);
    var raw = geoBlend([lr, poisP], [mdl.blend.rec_weight, mdl.blend.pois_weight]);
    var probs = LY.shape ? LY.shape(raw.slice()) : raw.slice();
    return { raw: raw, probs: probs, lr: lr, pois: poisP };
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
    return {
      probs: r.probs, home: r.probs[0], draw: r.probs[1], away: r.probs[2],
      raw: r.raw, rawD: r.raw[1] * 100,
      trace: { model: "ml-v1", lr: r.lr, pois: r.pois, lamH_g: f.lamH_g, lamA_g: f.lamA_g }
    };
  };
})(typeof window !== "undefined" ? window : globalThis);
