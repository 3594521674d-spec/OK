/* 蓝鱼模型 · 数据适配器（接老系统的数据）
   只用库里已有的数据（老系统每 2 小时刷新的 fixtures.js / matches.js），不拉新数据，不动老系统。
   赔率锚例外：优先用蓝鱼目录里 offshore-odds.json 的外围平均值（懂球帝分析接口拉的，
   拉取脚本在 lanyu-backtest/fetch-offshore-odds.js），没有外围数才回落到 fixtures.js 的竞彩 odds。
   只放当前赛季：按联赛分，8 月到次年 7 月踢的联赛当前赛季是 2026-27；
   按日历年踢的联赛（中超、日职联、巴甲、挪超）当前赛季是 2026。
   赛季一换，数据层自动清旧数、重新拉（接 data.js 的口子）；拉不到等下一轮。
   模型要的状态摘要在这里算：进攻/失球按最近 10 场，主客分开按最近 8 个主/客场，势头按最近 5 场胜负。
   注意：这里的 defense 是“失球率”（越高越漏），因为强度分的净值是进攻减失球；
   缺数据就取中性值，模型不会炸，没状态的队靠赔率锚或中性数算。 */
(function (global) {
  "use strict";
  var LY = global.蓝鱼 = global.蓝鱼 || {};

  // 按日历年踢的联赛：当前赛季就是日历年。其他联赛按 8 月到次年 7 月算。
  var CALENDAR_LEAGUES = { "中超": true, "日职联": true, "巴甲": true, "挪超": true };

  // 队名重名（12-02 那次的教训）：赛程里的队 id 有时指到一个中文名条目，
  // 那个条目一场球都没有，真正的比赛记在英文名条目下。先修好再算，别拿 0 场算数。
  // 键是赛程里的 id，值是真正有比赛的那个 id。没在这里的 0 场队是库里真没有（比如日职乙），只能中性算。
  var ID_ALIAS = {
    473: 264, // 名古屋鲸鱼 -> Nagoya Grampus
    280: 279, // PSV埃因霍温 -> PSV
    491: 162, // 弗罗西诺内 -> Frosinone
    493: 390, // 悉尼 -> Sydney FC
    494: 295, // 普雷斯顿 -> Preston
    507: 131, // 阿马多拉之星 -> Estrela
    472: 172, // 吉尔维森特 -> Gil Vicente
    477: 343, // 埃尔沃斯贝格 -> SV 07 Elversberg
    499: 321  // 皇家贝蒂斯 -> Real Betis
  };

  function resolveTeamId(id) {
    return ID_ALIAS[id] || id;
  }

  // 老数据文件在哪：面板在 /OK/football-oss/lanyu/，老数据在 /OK/FOOTBALL/dist/data/。
  function baseDir() {
    try {
      var p = (global.location && global.location.pathname) || "";
      var i = p.indexOf("/football-oss/lanyu/");
      if (i >= 0) return p.slice(0, i) + "/FOOTBALL/dist/data/";
    } catch (e) { /* 没 location 就走相对路径 */ }
    return "../../FOOTBALL/dist/data/";
  }

  // 按小时打戳：老数据 2 小时一刷，一小时内走浏览器缓存，一小时后重新拉。
  function hourStamp(d) {
    function p(n) { return (n < 10 ? "0" : "") + n; }
    return "" + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + p(d.getHours());
  }

  function fetchText(url) {
    return global.fetch(url).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status + " " + url);
      return r.text();
    });
  }

  // 老数据文件是 export const X = {...}; 格式，剥掉头尾当 JSON 解析。
  function parseExported(text) {
    var t = text.replace(/^\s*export\s+const\s+\w+\s*=\s*/, "").replace(/;\s*$/, "");
    return JSON.parse(t);
  }

  // 这场比赛属不属于它那个联赛的当前赛季（today 是“今天”）。
  // 日历年联赛看年份是不是今年；其他联赛看 8 月到次年 7 月的赛季键是不是今年的。
  function isCurrentSeason(dateStr, leagueName, today) {
    var d = new Date(dateStr + "T00:00:00");
    if (isNaN(d.getTime())) return false;
    if (d > today) return false; // 还没踢的不算记录
    if (CALENDAR_LEAGUES[leagueName]) return d.getFullYear() === today.getFullYear();
    return LY.season.seasonKey(d) === LY.season.seasonKey(today);
  }

  // 这场比赛在它那个联赛里的赛季标签（只做记录，不决定去留）。
  function leagueSeasonLabel(dateStr, leagueName) {
    var d = new Date(dateStr + "T00:00:00");
    if (CALENDAR_LEAGUES[leagueName]) return String(d.getFullYear());
    return LY.season.seasonKey(d);
  }

  function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

  // 一支队的当前赛季状态摘要。list 是该队当前赛季的比赛，按日期升序，每场 {date, homeId, awayId, hg, ag}。
  // 进攻/失球按最近 10 场，主客分开按最近 8 个主/客场（少于 2 场就不填，模型会退到不分主客的），
  // 势头按最近 5 场胜负（赢减输，再除以 5），场数就是最近 10 场实际用了几场。
  function teamForm(teamId, list) {
    function gf(m) { return m.homeId === teamId ? m.hg : m.ag; }
    function ga(m) { return m.homeId === teamId ? m.ag : m.hg; }
    function avg(arr, fn) {
      if (!arr.length) return null;
      var s = 0, i;
      for (i = 0; i < arr.length; i++) s += fn(arr[i]);
      return s / arr.length;
    }
    var last10 = list.slice(-10);
    var form = { games: last10.length };
    var atk = avg(last10, gf), def = avg(last10, ga);
    if (atk !== null) {
      form.attack = clamp01(atk / 3);
      form.defense = clamp01(def / 3);
    }
    var homeList = [], awayList = [], i;
    for (i = 0; i < list.length; i++) {
      if (list[i].homeId === teamId) homeList.push(list[i]);
      else awayList.push(list[i]);
    }
    homeList = homeList.slice(-8);
    awayList = awayList.slice(-8);
    var ha = avg(homeList, gf), hd = avg(homeList, ga);
    if (ha !== null && homeList.length >= 2) {
      form.homeAttack = clamp01(ha / 3);
      form.homeDefense = clamp01(hd / 3);
    }
    var aa = avg(awayList, gf), ad = avg(awayList, ga);
    if (aa !== null && awayList.length >= 2) {
      form.awayAttack = clamp01(aa / 3);
      form.awayDefense = clamp01(ad / 3);
    }
    var last5 = list.slice(-5), w = 0, l = 0;
    for (i = 0; i < last5.length; i++) {
      var g = gf(last5[i]), a = ga(last5[i]);
      if (g > a) w++;
      else if (g < a) l++;
    }
    form.streak = (w - l) / 5;
    return form;
  }

  // 赔率 "1.94 3.45 3.00" 拆成三个数；拆不出来就当没赔率。
  function parseOdds(s) {
    if (!s || typeof s !== "string") return null;
    var parts = s.split(/\s+/);
    if (parts.length < 3) return null;
    var h = parseFloat(parts[0]), d = parseFloat(parts[1]), a = parseFloat(parts[2]);
    if (!(h > 1 && d > 1 && a > 1)) return null;
    return { home: h, draw: d, away: a };
  }

  // 外围赔率（懂球帝分析接口的 16 家平均值，见 offshore-odds.json）：
  // 键是“开球日期|竞彩编号”，比如 "2026-12-05|周六005"。每场 {offshore:{home,draw,away}|null, ...}。
  // 赔率锚优先用外围平均值；某场没有外围数时回落到竞彩 odds；都没有就当没赔率（原来行为）。
  function offshoreKey(date, num) { return date + "|" + num; }

  /* SofaScore 滚盘（开赛后实时赔率）：浏览器直调，不走 JSON，不用密钥。
     域名必须用 www.sofascore.com（api.sofascore.com 是 403）；响应头带
     Access-Control-Allow-Origin: *，浏览器直接调不被跨域拦。
     赔率接口 GET /api/v1/event/{id}/odds/1/all，取 marketId=1、marketGroup=1X2、
     marketPeriod=Full-time 那个市场；choices 里 name=1/X/2，fractionalValue 是分数制
     （5/2=3.50、14/5=3.80、1/1=2.00），initialFractionalValue 是赛前初盘。
     开赛后同一市场 isLive=true，没开赛 isLive=false。任何一步失败都返回 null，不抛错。 */
  var SOFA_BASE = "https://www.sofascore.com/api/v1";
  var LIVE_CACHE_KEY = "lanyu-live-event-v1";
  var LIVE_MAX_FAIL = 3; // 同一场 resolve 失败 3 次就放弃，下轮不再试
  var liveEventCache = {}; // 内存缓存：键 "开球日期|竞彩编号" -> event id
  var liveFailCount = {};  // 键 -> resolve 失败次数
  var liveCacheLoaded = false;

  // 分数制赔率转十进制：5/2 -> 3.50，14/5 -> 3.80，1/1 -> 2.00。转不出来返回 null。
  function fracToDec(s) {
    if (typeof s !== "string") return null;
    var p = s.split("/");
    if (p.length !== 2) return null;
    var n = parseFloat(p[0]), d = parseFloat(p[1]);
    if (!(n >= 0 && d > 0)) return null;
    return Math.round((n / d + 1) * 100) / 100;
  }

  function fetchJson(url) {
    return global.fetch(url).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status + " " + url);
      return r.json();
    });
  }

  function hasCJK(s) { return typeof s === "string" && /[\u4e00-\u9fff]/.test(s); }

  // 队名归一化：只留小写字母数字，SofaScore 名和 matches.js 名写法有小出入时也能对上。
  function normName(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9]/g, ""); }
  function nameHit(a, b) {
    var x = normName(a), y = normName(b);
    if (!x || !y) return false;
    return x.indexOf(y) >= 0 || y.indexOf(x) >= 0;
  }
  // 一场比赛的两边队名要对上：搜的那队在一边，另一队在另一边。
  // 另一队是中文名（搜不到）时只凭时间 + 搜到的这队认。
  function namesMatch(hn, an, q, other) {
    var qHome = nameHit(hn, q), qAway = nameHit(an, q);
    if (!qHome && !qAway) return false;
    if (!other || hasCJK(other)) return true;
    var oHome = nameHit(hn, other), oAway = nameHit(an, other);
    return (qHome && oAway) || (qAway && oHome);
  }

  function loadLiveEventCache() {
    if (liveCacheLoaded) return;
    liveCacheLoaded = true;
    try {
      if (typeof localStorage !== "undefined") {
        var raw = localStorage.getItem(LIVE_CACHE_KEY);
        if (raw) { var d = JSON.parse(raw); if (d && typeof d === "object") liveEventCache = d; }
      }
    } catch (e) { /* 缓存读不到就不用 */ }
  }

  function saveLiveEventCache() {
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem(LIVE_CACHE_KEY, JSON.stringify(liveEventCache));
    } catch (e) { /* 存不进就不存 */ }
  }

  // 用一个队名搜 SofaScore，取 type=team、分数最高的那条，再拉它 next 25 场，
  // 找 startTimestamp 跟赛程开球时间差 10 分钟以内、对手也对得上的那场。
  function searchTeamEvent(q, other, kickoffMs) {
    return fetchJson(SOFA_BASE + "/search/all?q=" + encodeURIComponent(q)).then(function (d) {
      var cands = [];
      ((d && d.results) || []).forEach(function (r) {
        if (r.type === "team" && r.entity && r.entity.id != null) cands.push(r);
      });
      if (!cands.length) return null;
      // 搜出来的同名队可能不止一支（比如 Albirex Niigata 新加坡队分数比日本新潟还高）：
      // 先要名字完全对得上的（同名里分数最高的），没有才退回分数最高的那条。
      var exact = cands.filter(function (r) { return normName(r.entity.name) === normName(q); });
      var pool = exact.length ? exact : cands;
      var best = pool[0];
      pool.forEach(function (r) { if ((r.score || 0) > (best.score || 0)) best = r; });
      return fetchJson(SOFA_BASE + "/team/" + best.entity.id + "/events/next/0");
    }).then(function (d) {
      var events = (d && d.events) || [];
      for (var i = 0; i < events.length; i++) {
        var ev = events[i];
        if (typeof ev.startTimestamp !== "number") continue;
        if (Math.abs(ev.startTimestamp * 1000 - kickoffMs) > 10 * 60 * 1000) continue;
        var hn = ev.homeTeam && ev.homeTeam.name, an = ev.awayTeam && ev.awayTeam.name;
        if (namesMatch(hn, an, q, other)) return ev.id;
      }
      return null;
    }).catch(function () { return null; });
  }

  // 赛程 -> SofaScore event id。key 是 "开球日期|竞彩编号"，内存 + localStorage 双缓存。
  // 中文名搜不到就改用另一队的英文名搜；两队都是中文名就放弃这场。失败返回 null，不抛错。
  function resolveEventId(enHome, enAway, kickoffMs, key) {
    if (key) {
      loadLiveEventCache();
      if (liveEventCache[key]) return Promise.resolve(liveEventCache[key]);
      if ((liveFailCount[key] || 0) >= LIVE_MAX_FAIL) return Promise.resolve(null);
    }
    var tries = [];
    if (enHome && !hasCJK(enHome)) tries.push({ q: enHome, other: enAway });
    if (enAway && !hasCJK(enAway)) tries.push({ q: enAway, other: enHome });
    if (!tries.length) return Promise.resolve(null);
    var chain = Promise.resolve(null);
    tries.forEach(function (t) {
      chain = chain.then(function (found) {
        if (found) return found;
        return searchTeamEvent(t.q, t.other, kickoffMs);
      });
    });
    return chain.then(function (id) {
      if (key) {
        if (id) { liveEventCache[key] = id; saveLiveEventCache(); }
        else liveFailCount[key] = (liveFailCount[key] || 0) + 1;
      }
      return id;
    }).catch(function () {
      if (key) liveFailCount[key] = (liveFailCount[key] || 0) + 1;
      return null;
    });
  }

  // 拉一场实时赔率：isLive 为 true 才用当前分数值，返回 {home,draw,away,isLive}；
  // 失败 / 没开赛 / 市场 suspended / 数不全都返回 null，不抛错。
  function fetchLiveOdds(eventId) {
    if (!eventId) return Promise.resolve(null);
    return fetchJson(SOFA_BASE + "/event/" + eventId + "/odds/1/all").then(function (d) {
      var markets = (d && d.markets) || [];
      var m = null, i, x;
      for (i = 0; i < markets.length; i++) {
        x = markets[i];
        if (Number(x.marketId) === 1 && x.marketGroup === "1X2" && x.marketPeriod === "Full-time") { m = x; break; }
      }
      if (!m) {
        for (i = 0; i < markets.length; i++) {
          x = markets[i];
          if (Number(x.marketId) === 1 && x.marketGroup === "1X2") { m = x; break; }
        }
      }
      if (!m || m.suspended || !m.isLive) return null;
      var byName = {};
      (m.choices || []).forEach(function (c) { byName[c.name] = c; });
      var h = byName["1"] && fracToDec(byName["1"].fractionalValue);
      var dr = byName["X"] && fracToDec(byName["X"].fractionalValue);
      var a = byName["2"] && fracToDec(byName["2"].fractionalValue);
      if (!(h > 1 && dr > 1 && a > 1)) return null;
      return { home: h, draw: dr, away: a, isLive: true };
    }).catch(function () { return null; });
  }

  function validOdds(o) {
    return o && typeof o.home === "number" && typeof o.draw === "number" && typeof o.away === "number"
      && o.home > 1 && o.draw > 1 && o.away > 1;
  }

  // 一场赛程的赔率锚：外围优先，竞彩兜底。返回 {odds, source}，source 是 "offshore" / "jingcai" / null。
  function pickOdds(f, offshoreMap) {
    var entry = offshoreMap && offshoreMap[offshoreKey(f.date, f.num)];
    if (entry && validOdds(entry.offshore)) {
      return { odds: { home: entry.offshore.home, draw: entry.offshore.draw, away: entry.offshore.away }, source: "offshore" };
    }
    var j = parseOdds(f.odds);
    if (j) return { odds: j, source: "jingcai" };
    return { odds: null, source: null };
  }

  // offshore-odds.json 就放在面板同目录（football-oss/lanyu/），跟 adapter.js 一起。
  // 拉不到（文件还没推上去、断网）也不炸，返回空表，全部回落到竞彩。
  function loadOffshoreOdds(stamp) {
    return fetchText("offshore-odds.json?v=" + stamp).then(function (t) {
      var d = JSON.parse(t);
      return (d && d.odds) || {};
    }).catch(function () { return {}; });
  }

  // 一条赛程拼成模型要的样子：队名中文直接用赛程里的，主客状态现算，赔率有就带上。
  // 队 id 先过重名表（见 ID_ALIAS），再去查状态；显示的名字不动，还是赛程里的中文名。
  // offshoreMap 不传就全走竞彩（老行为）。teams 不传就没有英文队名（老行为）；
  // 传了就把英文队名带进 context.enHome/enAway（中文名也照带，由 resolveEventId 判断），
  // 供 SofaScore 滚盘拿 event id 用。
  function buildFixture(f, byTeam, offshoreMap, teams) {
    var hi = resolveTeamId(f.hi), ai = resolveTeamId(f.ai);
    var hf = teamForm(hi, byTeam[hi] || []);
    var af = teamForm(ai, byTeam[ai] || []);
    if (typeof console !== "undefined" && console.warn) {
      if (hf.games === 0) console.warn("[蓝鱼] " + f.num + " 主队 " + f.home + " 当前赛季没有比赛记录，中性算");
      if (af.games === 0) console.warn("[蓝鱼] " + f.num + " 客队 " + f.away + " 当前赛季没有比赛记录，中性算");
    }
    var picked = pickOdds(f, offshoreMap);
    var context = { league: f.league, kickoff: f.date + "T" + f.time + ":00", num: f.num };
    if (teams) {
      if (teams[hi]) context.enHome = teams[hi];
      if (teams[ai]) context.enAway = teams[ai];
    }
    return {
      home: { id: hi, name: f.home, form: hf },
      away: { id: ai, name: f.away, form: af },
      context: context,
      odds: picked.odds,
      oddsSource: picked.source
    };
  }

  // 拉数函数（交给数据层）：拉 fixtures.js 和 matches.js，只留当前赛季的记录，
  // 给每场赛程算好状态摘要，返回 { records, fixtures }。
  // records 里 season 是数据仓当季的键（过 data.js 的赛季筛子），leagueSeason 是它在自己联赛里的真赛季标签。
  function fetchAdapter() {
    var today = new Date();
    var base = baseDir();
    var stamp = hourStamp(today);
    return Promise.all([
      fetchText(base + "fixtures.js?v=" + stamp).then(parseExported),
      fetchText(base + "matches.js?v=" + stamp).then(parseExported),
      loadOffshoreOdds(stamp)
    ]).then(function (parts) {
      var fx = parts[0], data = parts[1], offshoreMap = parts[2];
      var leagues = data.leagues || [];
      var seasonKey = LY.season.seasonKey(today);
      var records = [];
      var byTeam = {};
      (data.matches || []).forEach(function (m) {
        var date = m[0], lid = m[1], hi = m[2], ai = m[3], hg = m[4], ag = m[5];
        var lname = leagues[lid];
        if (typeof hg !== "number" || typeof ag !== "number") return;
        if (!isCurrentSeason(date, lname, today)) return;
        records.push({
          date: date, league: lname, homeId: hi, awayId: ai,
          homeGoals: hg, awayGoals: ag,
          season: seasonKey, leagueSeason: leagueSeasonLabel(date, lname)
        });
        var one = { date: date, homeId: hi, awayId: ai, hg: hg, ag: ag };
        (byTeam[hi] = byTeam[hi] || []).push(one);
        (byTeam[ai] = byTeam[ai] || []).push(one);
      });
      Object.keys(byTeam).forEach(function (k) {
        byTeam[k].sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
      });
      var fixtures = (fx.fixtures || []).map(function (f) { return buildFixture(f, byTeam, offshoreMap, data.teams); });
      return { records: records, fixtures: fixtures };
    });
  }

  LY.adapter = {
    CALENDAR_LEAGUES: CALENDAR_LEAGUES,
    ID_ALIAS: ID_ALIAS,
    resolveTeamId: resolveTeamId,
    baseDir: baseDir,
    isCurrentSeason: isCurrentSeason,
    leagueSeasonLabel: leagueSeasonLabel,
    teamForm: teamForm,
    parseOdds: parseOdds,
    offshoreKey: offshoreKey,
    pickOdds: pickOdds,
    fracToDec: fracToDec,
    resolveEventId: resolveEventId,
    fetchLiveOdds: fetchLiveOdds,
    loadOffshoreOdds: loadOffshoreOdds,
    buildFixture: buildFixture,
    fetchAdapter: fetchAdapter
  };

  // 交给数据层：以后面板的自动循环（data.js）每轮调这个拉数，赛季一换自动清旧数、拉新数。
  LY.data.setFetcher(fetchAdapter);
})(typeof window !== "undefined" ? window : globalThis);
