/* 蓝鱼模型 · 数据层（自动化）
   数据更新是自动的，不用手动弄：赛季一换，系统自己把旧赛季的数据清掉，
   再自己把当前赛季的数据拉进来。循环在页面里跑，不挂定时任务。
   这里只有自动化的机制和口子：拉数据的函数由数据层以后交进来（setFetcher），
   没交之前自动循环只做赛季检查，不拉数据。 */
(function (global) {
  "use strict";
  var LY = global.蓝鱼 = global.蓝鱼 || {};

  var fetcher = null;

  LY.data = {
    // 数据仓：赛季 + 比赛记录 + 赛程（今天+明天凌晨的场次）。
    createStore: function () {
      return { season: null, records: [], fixtures: [], updatedAt: null };
    },

    // 拉数据的函数以后交进来：fn(赛季) 返回比赛记录数组，或 { records, fixtures }。
    setFetcher: function (fn) { fetcher = (typeof fn === "function") ? fn : null; },
    hasFetcher: function () { return !!fetcher; },

    status: function (store) {
      return {
        season: store.season,
        records: store.records.length,
        fixtures: store.fixtures.length,
        updatedAt: store.updatedAt
      };
    },

    // 刷新一次：赛季检查 → 赛季变了就清旧数 → 有拉数函数就拉当前赛季 → 入库。
    // 赛季没变、数据还新鲜（freshMs 内）就跳过，不白拉。
    refresh: function (store, today, opts) {
      opts = opts || {};
      var freshMs = (opts.freshMs === undefined) ? 30 * 60 * 1000 : opts.freshMs;
      var res = LY.season.ensureCurrentSeason(store, today);
      var out = { season: store.season, cleared: res.changed, dropped: res.dropped, fetched: 0, skipped: false, updatedAt: store.updatedAt };
      if (!res.changed && store.updatedAt && (Date.now() - new Date(store.updatedAt).getTime() < freshMs)) {
        out.skipped = true;
        return Promise.resolve(out);
      }
      if (!fetcher) return Promise.resolve(out);
      var got;
      try { got = fetcher(store.season); } catch (e) { return Promise.reject(e); }
      return Promise.resolve(got).then(function (data) {
        var recs = Array.isArray(data) ? data : (data.records || []);
        var fixs = Array.isArray(data) ? [] : (data.fixtures || []);
        var pruned = LY.season.prune(recs, today);
        store.records = pruned.kept;
        if (fixs.length) store.fixtures = fixs;
        store.updatedAt = new Date().toISOString();
        out.fetched = pruned.kept.length;
        out.updatedAt = store.updatedAt;
        return out;
      });
    },

    // 自动循环：每隔 intervalMs 自己刷新一次；赛季一换，刷新里自动清旧数、拉新数。
    // 拉不到就等下一轮，不报错、不停循环。返回 { stop }，不用了就停掉。
    startAuto: function (store, opts) {
      opts = opts || {};
      var intervalMs = opts.intervalMs || 30 * 60 * 1000;
      var onUpdate = opts.onUpdate || null;
      var timer = setInterval(function () {
        LY.data.refresh(store, new Date(), opts).then(function (st) {
          if (onUpdate) onUpdate(st);
        }).catch(function () { /* 拉不到就等下一轮 */ });
      }, intervalMs);
      return { stop: function () { clearInterval(timer); } };
    }
  };
})(typeof window !== "undefined" ? window : globalThis);
