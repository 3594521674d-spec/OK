/* 蓝鱼模型 · 总口
   把各模块拼成一个名字：蓝鱼（window.蓝鱼，也叫 LANYU）。
   数据以后从这几个口子接进来：面板的 setFixtures / setGenome / setDataSource / setFitnessFn，
   数据层的 setFetcher，以及赛季规矩 LY.season.ensureCurrentSeason。 */
(function (global) {
  "use strict";
  var LY = global.蓝鱼 = global.蓝鱼 || {};
  global.LANYU = LY;

  LY.NAME = "蓝鱼";
  LY.VERSION = "20261205";

  LY.info = function () {
    return {
      name: LY.NAME, version: LY.VERSION,
      genes: LY.GENES.length,
      hardRules: { winMax: LY.WIN_MAX, otherMin: LY.OTHER_MIN },
      currents: ["强度分", "对阵分", "势头分", "赔率锚"],
      dataHooks: ["panel.setFixtures", "panel.setGenome", "panel.setDataSource", "panel.setFitnessFn", "data.setFetcher", "data.startAuto", "season.ensureCurrentSeason"]
    };
  };
})(typeof window !== "undefined" ? window : globalThis);
