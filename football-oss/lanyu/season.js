/* 蓝鱼模型 · 赛季规矩
   只放当前赛季的数据，不要以前的。赛季一换，旧赛季的数据自动清掉。
   这里只有规矩和口子，不读任何数据：调用方把记录交进来，函数只按日期筛；
   数据层以后在每次入库前调 ensureCurrentSeason，赛季变了就自动清空。
   赛季从 8 月 1 日开始，到次年 7 月 31 日结束；6、7 月算刚结束的那个赛季。 */
(function (global) {
  "use strict";
  var LY = global.蓝鱼 = global.蓝鱼 || {};

  function seasonKey(date) {
    var d = (date instanceof Date) ? date : new Date(date);
    var y = d.getFullYear(), m = d.getMonth(); // 0 起，8 月 = 7
    var startYear = (m >= 7) ? y : y - 1;
    return startYear + "-" + String((startYear + 1) % 100).padStart(2, "0");
  }

  function seasonWindow(key) {
    var startYear = parseInt(key.slice(0, 4), 10);
    return { key: key, start: new Date(startYear, 7, 1), end: new Date(startYear + 1, 6, 31, 23, 59, 59) };
  }

  function isCurrentSeason(date, today) {
    return seasonKey(date) === seasonKey(today || new Date());
  }

  // 记录要有 date（ISO 字符串或 Date）或 season 字段；只留当前赛季的。
  function prune(records, today) {
    var key = seasonKey(today || new Date());
    var kept = [], dropped = 0;
    (records || []).forEach(function (r) {
      var rk = r.season || (r.date ? seasonKey(r.date) : null);
      if (rk === key) kept.push(r); else dropped++;
    });
    return { season: key, kept: kept, dropped: dropped };
  }

  // 数据层持有的数据仓：{ season, records }。赛季变了就清空旧记录，只剩当前赛季。
  function ensureCurrentSeason(store, today) {
    var key = seasonKey(today || new Date());
    store = store || {};
    if (!store.records) store.records = [];
    if (store.season !== key) {
      var dropped = store.records.length;
      store.records = [];
      store.season = key;
      return { changed: true, dropped: dropped, season: key };
    }
    var pruned = prune(store.records, today);
    store.records = pruned.kept;
    store.season = key;
    return { changed: false, dropped: pruned.dropped, season: key };
  }

  LY.season = {
    seasonKey: seasonKey,
    seasonWindow: seasonWindow,
    isCurrentSeason: isCurrentSeason,
    prune: prune,
    ensureCurrentSeason: ensureCurrentSeason
  };
})(typeof window !== "undefined" ? window : globalThis);
