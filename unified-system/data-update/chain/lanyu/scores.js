/* 蓝鱼模型 · 三股流
   强度分、对阵分、势头分。三股流各自给一个倾向（主胜/平局/客胜），再由每场权重合成。
   注意：这里没有持续积分表（不用 Elo 那套），也没有进球数分布（不用泊松那套），
   更没有机器学习分类器；强度分是每次现算的快照，对阵分是两队风格的交叉，
   势头分是近况的方向。赔率锚单独算，有赔率才有，没赔率就没有。 */
(function (global) {
  "use strict";
  var LY = global.蓝鱼 = global.蓝鱼 || {};

  function num(v, dflt, lo, hi) {
    if (typeof v !== "number" || isNaN(v)) return dflt;
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
  }

  // 球队状态摘要归一化：进攻/防守类 0..1，势头 -1..1，场数 >= 0。
  // 缺失就取中性值（主客分开的缺失就退到不分主客的）。
  function form(f) {
    f = f || {};
    var atk = num(f.attack, 0.5, 0, 1);
    var def = num(f.defense, 0.5, 0, 1);
    return {
      attack: atk,
      defense: def,
      homeAttack: num(f.homeAttack, atk, 0, 1),
      homeDefense: num(f.homeDefense, def, 0, 1),
      awayAttack: num(f.awayAttack, atk, 0, 1),
      awayDefense: num(f.awayDefense, def, 0, 1),
      streak: num(f.streak, 0, -1, 1),
      games: Math.max(0, Math.floor(typeof f.games === "number" ? f.games : 0))
    };
  }
  LY.normalizeForm = form;

  LY.scores = {
    // 强度分：两队攻防净值之差 + 主场加成；分差越小，平局倾向相对越高。
    // 2026-12-05 删基因：str_draw_pull 消融为 0，已删，平局拉力恒为 0。
    strength: function (homeForm, awayForm, g) {
      var h = form(homeForm), a = form(awayForm);
      var hn = g.str_attack_w * h.attack - g.str_def_w * h.defense;
      var an = g.str_attack_w * a.attack - g.str_def_w * a.defense;
      var edge = (hn - an) + g.str_home_bonus;
      return { h: edge, d: 0, a: -edge };
    },
    // 对阵分：主场进攻对客场防守、客场进攻对主场防守，两组交叉相减；
    // 不是历史交锋表，是两队风格当场的交叉。
    // 2026-12-05 删基因：match_draw_pull 消融为 0，已删，平局拉力恒为 0。
    matchup: function (homeForm, awayForm, g) {
      var h = form(homeForm), a = form(awayForm);
      var m = (h.homeAttack - a.awayDefense) - (a.awayAttack - h.homeDefense);
      m = m * g.match_w;
      return { h: m, d: 0, a: -m };
    },
    // 势头分：两队近况方向之差，封顶。
    // 2026-12-05 删基因：mom_draw_pull 消融为 0，已删，平局拉力恒为 0。
    momentum: function (homeForm, awayForm, g) {
      var h = form(homeForm), a = form(awayForm);
      var mom = h.streak - a.streak;
      if (mom > g.mom_cap) mom = g.mom_cap;
      if (mom < -g.mom_cap) mom = -g.mom_cap;
      mom = mom * g.mom_w;
      return { h: mom, d: 0, a: -mom };
    },
    // 赔率锚：把赔率换成去水概率，再减 1/3 得到倾向；没赔率就返回 null。
    odds: function (odds) {
      if (!odds) return null;
      var ih = 1 / odds.home, id = 1 / odds.draw, ia = 1 / odds.away;
      if (!(ih > 0 && id > 0 && ia > 0)) return null;
      var s = ih + id + ia;
      ih /= s; id /= s; ia /= s;
      return { h: ih - 1 / 3, d: id - 1 / 3, a: ia - 1 / 3, implied: [ih, id, ia] };
    }
  };
})(typeof window !== "undefined" ? window : globalThis);
