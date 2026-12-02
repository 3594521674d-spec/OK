/* collect.js — 足球 JS 版数据收集器（C 组）
 *
 * 挂全局 FB.collectFreshData(onStatus)，普通 <script>，不要 ES module。
 * 每个渠道独立 try/catch，一个渠道挂掉不影响其他渠道；超时 20 秒。
 * 所有网络失败都在页面上如实显示，不静默吞掉。
 *
 * 渠道实测结论（2026-12-02 curl + Node fetch 实测）：
 *  s1 Kaggle 国际比赛 results.csv：raw.githubusercontent.com，CORS *，浏览器能直接拉。
 *    但上游今天最新也是 2026-11-17（上游本身没更新，不是我们没拉）。
 *  s4 ESPN 记分板：CORS *，能拉。俱乐部比赛，不混进国家队 Elo/DC 训练，只单独存着。
 *  s4 OpenFootball：同在 raw.githubusercontent.com，CORS *，能拉；只拉一个文件做探针。
 *  s2 football-data.co.uk：302 且没 CORS 头，浏览器读不到，要服务器端拉。
 *  s4 FotMob：实测 404，接口不可用。
 *  s3 ClubElo：http 链接，https 页面会被浏览器拦（混合内容），拉不到。
 *  s3 football-data.org：已接（密钥已填进程序，2026-12-02 郝爷给的）。
 *  s3 API-Football：要密钥，没接。
 */
(function () {
  'use strict';
  var FB = (window.FB = window.FB || {});

  var TIMEOUT_MS = 20000;
  var KAGGLE_URL = 'https://raw.githubusercontent.com/martj42/international_results/master/results.csv';
  var OPENFOOTBALL_URL = 'https://raw.githubusercontent.com/openfootball/football.json/master/2025-26/en.1.json';
  var FOTMOB_URL = 'https://www.fotmob.com/api/matches?date=';
  var FOOTBALL_DATA_URL = 'https://www.football-data.co.uk/mmz4281/2526/E0.csv';
  var CLUB_ELO_URL = 'http://api.clubelo.com/';
  var FOOTBALL_DATA_ORG_URL = 'https://api.football-data.org/v4';
  var FOOTBALL_DATA_ORG_KEY = '8982a16340ac4855b04f60fe013f6ec4';
  // 五大联赛代码（football-data.org）：PL 英超，PD 西甲，BL1 德甲，SA 意甲，FL1 法甲。
  var FOOTBALL_DATA_ORG_LEAGUES = ['PL', 'PD', 'BL1', 'SA', 'FL1'];

  // ESPN 联赛代码：key 是 ESPN 的联赛 id，value 是页面上显示的中文/英文名。
  var ESPN_LEAGUES = {
    'eng.1': 'premier_league', 'esp.1': 'la_liga', 'ger.1': 'bundesliga',
    'ita.1': 'serie_a', 'fra.1': 'ligue_1', 'ned.1': 'eredivisie',
    'por.1': 'primeira_liga', 'usa.1': 'mls',
    'uefa.champions': 'champions_league', 'uefa.europa': 'europa_league',
    'fifa.world': 'world_cup', 'uefa.euro': 'euro',
    'conmebol.america': 'copa_america'
  };

  function fetchWithTimeout(url, opts) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, TIMEOUT_MS);
    var p = fetch(url, Object.assign({}, opts || {}, { signal: ctrl.signal }));
    return p.then(function (r) { clearTimeout(timer); return r; },
      function (e) { clearTimeout(timer); throw e; });
  }

  // 最小 CSV 解析：能处理引号里的逗号和双引号转义（""）。
  function parseCSVLine(line) {
    var out = [], cur = '', inQ = false;
    for (var i = 0; i < line.length; i++) {
      var c = line[i];
      if (inQ) {
        if (c === '"') {
          if (line[i + 1] === '"') { cur += '"'; i++; } else { inQ = false; }
        } else { cur += c; }
      } else if (c === '"') { inQ = true; }
      else if (c === ',') { out.push(cur); cur = ''; }
      else { cur += c; }
    }
    out.push(cur);
    return out;
  }

  // Kaggle CSV 列：date,home_team,away_team,home_score,away_score,
  // tournament,city,country,neutral。只取前 6 列 + neutral。
  function parseKaggleCSV(text) {
    var lines = text.split(/\r?\n/);
    var rows = [];
    for (var i = 1; i < lines.length; i++) {
      var line = lines[i];
      if (!line.trim()) continue;
      var f = parseCSVLine(line);
      if (f.length < 6 || !/^\d{4}-\d{2}-\d{2}$/.test((f[0] || '').trim())) continue;
      var hs = parseInt(f[3], 10), as = parseInt(f[4], 10);
      if (isNaN(hs) || isNaN(as)) continue;
      rows.push({
        date: f[0].trim(),
        home: (f[1] || '').trim(), away: (f[2] || '').trim(),
        home_goals: hs, away_goals: as,
        tournament: (f[5] || 'Friendly').trim(),
        neutral: (f[8] || '').trim().toUpperCase() === 'TRUE'
      });
    }
    return rows;
  }

  function yyyymmdd(d) {
    var m = '' + (d.getMonth() + 1), day = '' + d.getDate();
    return d.getFullYear() + (m.length < 2 ? '0' + m : m) + (day.length < 2 ? '0' + day : day);
  }

  function dateNDaysAgo(n) {
    var d = new Date();
    d.setDate(d.getDate() - n);
    return d;
  }

  function espnScoreboardURL(league, ymd) {
    return 'https://site.web.api.espn.com/apis/site/v2/sports/soccer/' +
      league + '/scoreboard?dates=' + ymd;
  }

  // ESPN 一场已完赛的 event -> 比赛行（俱乐部数据，单独存，不进国家队训练）。
  function espnEventToRow(ev, leagueKey) {
    if (!ev || !ev.competitions || !ev.competitions[0]) return null;
    var comp = ev.competitions[0];
    if ((comp.status || {}).type == null) return null;
    var state = comp.status.type.state;
    if (state !== 'post') return null; // 只要已完赛的
    var cs = comp.competitors || [];
    if (cs.length < 2) return null;
    var home = cs.filter(function (c) { return c.homeAway === 'home'; })[0] || cs[0];
    var away = cs.filter(function (c) { return c.homeAway === 'away'; })[0] || cs[1];
    var hs = parseInt(home.score, 10), as = parseInt(away.score, 10);
    if (isNaN(hs) || isNaN(as)) return null;
    var date = (ev.date || '').slice(0, 10);
    return {
      date: date, home: home.team.displayName || home.team.shortDisplayName,
      away: away.team.displayName || away.team.shortDisplayName,
      home_goals: hs, away_goals: as,
      tournament: (ev.league && ev.league.name) || ESPN_LEAGUES[leagueKey] || leagueKey,
      league: leagueKey, source: 'espn', neutral: false
    };
  }

  function ch(key, name, ok, detail, extra) {
    var r = { key: key, name: name, ok: !!ok, detail: detail || '' };
    if (extra) for (var k in extra) r[k] = extra[k];
    return r;
  }

  /* FB.collectFreshData(onStatus, builtInLatest)
   * onStatus: 可选回调，每完成一个渠道调一次 (channel)。
   * builtInLatest: 内置数据最新日期 'YYYY-MM-DD'（不传则只按上游最新报）。
   * resolve { newMatches, clubMatches, channels:[{key,name,ok,detail,...}] }
   * newMatches：Kaggle 里日期晚于 builtInLatest 的国家队比赛行（去重后）。
   * clubMatches：ESPN 最近 14 天已完赛的俱乐部比赛行（单独存，不进国家队训练）。
   */
  FB.collectFreshData = function (onStatus, builtInLatest) {
    var channels = [];
    var newMatches = [];
    var clubMatches = [];
    var seen = {};
    var seenClub = {};

    function report(c) {
      channels.push(c);
      if (typeof onStatus === 'function') { try { onStatus(c); } catch (e) { /* 回调挂了不影响收集 */ } }
    }

    function kaggle() {
      return fetchWithTimeout(KAGGLE_URL).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      }).then(function (text) {
        var rows = parseKaggleCSV(text);
        var latest = rows.length ? rows[rows.length - 1].date : '';
        // CSV 已按日期升序；取晚于内置最新日期的，去重 key = 日期|主队|客队。
        var fresh = [];
        for (var i = 0; i < rows.length; i++) {
          var m = rows[i];
          if (builtInLatest && m.date <= builtInLatest) continue;
          var k = m.date + '|' + m.home + '|' + m.away;
          if (seen[k]) continue;
          seen[k] = true;
          fresh.push(m);
        }
        newMatches = fresh;
        var detail;
        if (rows.length && latest === builtInLatest) {
          detail = '上游最新也是 ' + latest + '，没更新；拉到 ' + rows.length + ' 场，新场次 0 场';
        } else if (fresh.length) {
          detail = '上游最新 ' + latest + '，新场次 ' + fresh.length + ' 场（晚于内置 ' + (builtInLatest || '—') + '）';
        } else {
          detail = '拉到 ' + rows.length + ' 场，上游最新 ' + (latest || '未知') + '，新场次 0 场';
        }
        report(ch('s1_kaggle', 'Kaggle 国际比赛', true, detail,
          { count: rows.length, latest: latest, newCount: fresh.length }));
      }).catch(function (e) {
        report(ch('s1_kaggle', 'Kaggle 国际比赛', false,
          '拉不到：' + (e && e.name === 'AbortError' ? '超时 20 秒' : (e && e.message) || '网络错误')));
      });
    }

    function espn() {
      // 最近 14 天，每天拉一次记分板；只拉 3 个大联赛做探针量（eng.1/esp.1/ger.1），
      // 免得 14×13 次请求把页面拖慢；其余联赛代码见 ESPN_LEAGUES。
      var leagues = ['eng.1', 'esp.1', 'ger.1'];
      var days = [];
      for (var n = 13; n >= 0; n--) days.push(yyyymmdd(dateNDaysAgo(n)));
      var jobs = [];
      leagues.forEach(function (lg) {
        days.forEach(function (ymd) {
          jobs.push(fetchWithTimeout(espnScoreboardURL(lg, ymd)).then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
          }).then(function (data) {
            (data.events || []).forEach(function (ev) {
              var row = espnEventToRow(ev, lg);
              if (!row) return;
              var k = row.date + '|' + row.home + '|' + row.away + '|' + lg;
              if (seenClub[k]) return;
              seenClub[k] = true;
              clubMatches.push(row);
            });
          }));
        });
      });
      return Promise.allSettled(jobs).then(function (results) {
        var okN = results.filter(function (r) { return r.status === 'fulfilled'; }).length;
        var fail = results.filter(function (r) { return r.status === 'rejected'; });
        var latest = clubMatches.length ?
          clubMatches.map(function (m) { return m.date; }).sort().pop() : '';
        if (clubMatches.length) {
          report(ch('s4_espn', 'ESPN 记分板', true,
            '拉到 ' + clubMatches.length + ' 场已完赛俱乐部比赛（最近 14 天，' +
            leagues.length + ' 个联赛探针，' + okN + '/' + jobs.length + ' 次请求成功）；' +
            '俱乐部数据不混进国家队模型，只单独存着，留给以后接五大联赛',
            { count: clubMatches.length, latest: latest }));
        } else {
          report(ch('s4_espn', 'ESPN 记分板', false,
            '一次也没拉到：' + (fail[0] && fail[0].reason ? fail[0].reason.message : '无已完赛场次')));
        }
      });
    }

    function openfootball() {
      return fetchWithTimeout(OPENFOOTBALL_URL).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      }).then(function (data) {
        var n = (data.matches || []).length;
        report(ch('s4_openfootball', 'OpenFootball（备用探针）', true,
          '通了：2025-26/en.1.json 拉到 ' + n + ' 场；俱乐部数据，不混进国家队模型',
          { count: n }));
      }).catch(function (e) {
        report(ch('s4_openfootball', 'OpenFootball（备用探针）', false,
          '拉不到：' + (e && e.name === 'AbortError' ? '超时 20 秒' : (e && e.message) || '网络错误')));
      });
    }

    function footballDataCoUk() {
      // 实测：302 且没 CORS 头，浏览器 fetch 跨域读不到响应。
      // 这里仍发一次请求验证状态，失败/读不到都如实记，不重试。
      return fetchWithTimeout(FOOTBALL_DATA_URL, { redirect: 'manual' }).then(function (r) {
        if (r.type === 'opaque' || r.status === 0) {
          throw new Error('跨域响应读不到（没开 CORS）');
        }
        // 302 手动跟随被拦时浏览器会报 TypeError；能读到状态就按状态报。
        report(ch('s2_football_data_co_uk', 'football-data.co.uk', false,
          '浏览器拉不到（没开跨域）：HTTP ' + r.status + '，要服务器端拉'));
      }).catch(function (e) {
        report(ch('s2_football_data_co_uk', 'football-data.co.uk', false,
          '浏览器拉不到（没开跨域）：' + ((e && e.message) || '跨域被拦') + '，要服务器端拉'));
      });
    }

    function fotmob() {
      var ymd = yyyymmdd(new Date());
      return fetchWithTimeout(FOTMOB_URL + ymd).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      }).then(function (data) {
        var n = (data && data.leagues) ? data.leagues.length : 0;
        report(ch('s4_fotmob', 'FotMob', true, '通了，今天 ' + n + ' 个联赛', { count: n }));
      }).catch(function (e) {
        report(ch('s4_fotmob', 'FotMob', false,
          '接口不可用：' + ((e && e.message) || '请求失败') + '（实测 404）'));
      });
    }

    function clubelo() {
      // http 链接：https 页面 fetch 会被浏览器以混合内容拦掉，不发请求，直接标。
      report(ch('s3_clubelo', 'ClubElo', false,
        'http 会被拦，拉不到：' + CLUB_ELO_URL + ' 是 http，https 页面混合内容会被浏览器拦'));
      return Promise.resolve();
    }

    function footballDataOrg() {
      // 最近 14 天已完赛的五大联赛比赛；免费档每分钟 10 次，5 个联赛 5 次请求。
      // 俱乐部数据，不混进国家队模型，只单独存着。
      function fmt(d) {
        var m = '' + (d.getMonth() + 1), day = '' + d.getDate();
        return d.getFullYear() + '-' + (m.length < 2 ? '0' + m : m) + '-' + (day.length < 2 ? '0' + day : day);
      }
      var qs = '?status=FINISHED&dateFrom=' + fmt(dateNDaysAgo(14)) + '&dateTo=' + fmt(new Date());
      var added = [];
      var jobs = FOOTBALL_DATA_ORG_LEAGUES.map(function (code) {
        return fetchWithTimeout(FOOTBALL_DATA_ORG_URL + '/competitions/' + code + '/matches' + qs, {
          headers: { 'X-Auth-Token': FOOTBALL_DATA_ORG_KEY }
        }).then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        }).then(function (data) {
          (data.matches || []).forEach(function (m) {
            var ft = (m.score || {}).fullTime || {};
            var hs = parseInt(ft.home, 10), as = parseInt(ft.away, 10);
            if (isNaN(hs) || isNaN(as)) return;
            var row = {
              date: (m.utcDate || '').slice(0, 10),
              home: (m.homeTeam || {}).name || '', away: (m.awayTeam || {}).name || '',
              home_goals: hs, away_goals: as,
              tournament: (m.competition || {}).name || code,
              league: code, source: 'football-data.org', neutral: false
            };
            if (!row.date || !row.home || !row.away) return;
            var k = row.date + '|' + row.home + '|' + row.away + '|' + code;
            if (seenClub[k]) return;
            seenClub[k] = true;
            added.push(row);
          });
        });
      });
      return Promise.allSettled(jobs).then(function (results) {
        var okN = results.filter(function (r) { return r.status === 'fulfilled'; }).length;
        if (okN > 0 && added.length) {
          added.forEach(function (r) { clubMatches.push(r); });
          var latest = added.map(function (m) { return m.date; }).sort().pop();
          report(ch('s3_football_data_org', 'football-data.org', true,
            '拉到 ' + added.length + ' 场已完赛俱乐部比赛（最近 14 天，5 大联赛，' +
            okN + '/' + jobs.length + ' 次请求成功）；俱乐部数据不混进国家队模型，只单独存着',
            { count: added.length, latest: latest }));
        } else {
          var fail = results.filter(function (r) { return r.status === 'rejected'; });
          report(ch('s3_football_data_org', 'football-data.org', false,
            '拉不到：' + (fail[0] && fail[0].reason ? fail[0].reason.message : '无已完赛场次')));
        }
      });
    }

    function apiFootball() {
      report(ch('s3_api_football', 'API-Football（需密钥）', false,
        '需要密钥，没接'));
      return Promise.resolve();
    }

    return Promise.all([
      kaggle(), espn(), openfootball(), footballDataCoUk(), fotmob(), clubelo(),
      footballDataOrg(), apiFootball()
    ]).then(function () {
      return { newMatches: newMatches, clubMatches: clubMatches, channels: channels };
    });
  };

  // 导出给 Node 测试用（浏览器里 module 不存在，不影响）。
  FB._collectInternals = {
    parseCSVLine: parseCSVLine, parseKaggleCSV: parseKaggleCSV,
    espnEventToRow: espnEventToRow, ESPN_LEAGUES: ESPN_LEAGUES,
    KAGGLE_URL: KAGGLE_URL, OPENFOOTBALL_URL: OPENFOOTBALL_URL
  };
})();
