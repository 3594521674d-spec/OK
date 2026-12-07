"""欧冠历史验证：取最近 25 场两边都是五大联赛球队的欧冠比赛，
用蓝鱼 v14 + 进化后基因组打分，按信心取前 6 场串成一串，跟实际赛果对。

特征口径（与五大联赛管道一致，全部只用比赛日之前的数据）：
- Elo / pi / xgF/xgA / gF/gA / elo_chg：取 features3.json 里该队最近一场
  联赛 case 算出的状态（日期 < 比赛日）。欧冠场次本身不参与状态更新，
  只用两队在各自联赛里的状态来算——模型只懂联赛数据。
- att/def：按 adapter.teamForm：当赛季联赛近 10 场，attack=clamp01(场均进球/3)，
  defense=clamp01(场均丢球/3)，没比赛则 0.5。
- h2h_gd：pkl 里两队最近 3 次交锋（所有赛事，联赛里跨联赛队本来就碰不到），
  主队视角净胜球。
- fin5_diff：两队近 5 场联赛（进球 - xG）之差，xG 来自 cases-xg-2season.json，
  没有 xG 的用 shots 代理（与 build-last5xg.py 同口径）。
- xgps/sp/bc：欧冠没有射门/大机会数据，取 0.0（与 _assemble_features 缺省一致）。
- simH：主队主场打同档队（对手 Elo ±75）近 10 场场均积分/净胜球，
  减客队客场打同档队近 10 场；不足 3 场同档则取近 10 场主客场（与
  build-matchup-venue.py 同口径）。
- 联赛模型：用主队所在联赛的 LR（主队优势是该联赛的）。
- 基因组变换与 evolve.pick_for_case 完全一致：raw -> Elo 倍率 -> 下限整形，
  rawD < C 且头两名差 >= gap 才选中；信心 = 整形后最大的那个数。
- 串子：只取选中的、且 pick 不是平局的场（串子没法买平局），按信心从高到低取 6 场。
"""
import json
import math
import pickle
import sys
from collections import defaultdict

sys.path.insert(0, "/home/hatch/workspace/unified-system")
from data_bridge import TeamNames
import lanyu_wrap
from evolve import apply_elo_multiplier, apply_floors

BACKTEST = "/home/hatch/workspace/lanyu-backtest"
PKL = "/home/hatch/workspace/football-project/football_project/football_data.pkl"
RESULTS = "/home/hatch/workspace/unified-system/results.json"

SIDES = ["H", "D", "A"]
ZH2EN_ALIAS = {"巴萨": "巴塞罗那"}


def clamp01(v):
    return max(0.0, min(1.0, v))


def xg_proxy(shots, sot):
    return 0.30 * sot + 0.06 * max(0, shots - sot)


def main():
    model = lanyu_wrap.load_model()
    res = json.load(open(RESULTS, encoding="utf-8"))
    bg = res["evolution"]["best_genome"]
    genome = [bg["C_rawD"], bg["gap"], bg["floor_H"], bg["floor_D"],
              bg["floor_A"], bg["elo_mult"]]
    print("基因组（results.json %s）：C=%.4f gap=%.4f 下限=%.4f/%.4f/%.4f elo_mult=%.3f"
          % (res.get("generated_at"), *genome))

    pkl = pickle.load(open(PKL, "rb"))
    cases = json.load(open(f"{BACKTEST}/five-leagues-cases-2season.json",
                           encoding="utf-8"))["cases"]
    rows = json.load(open(f"{BACKTEST}/features3.json", encoding="utf-8"))
    xgmap = json.load(open(f"{BACKTEST}/cases-xg-2season.json", encoding="utf-8"))
    tn = TeamNames()

    # EN -> ZH，ZH -> EN
    en2zh, zh2en = {}, {}
    league_of = {}  # (EN, season) -> league
    for c in cases:
        for nm in (c["homeName"], c["awayName"]):
            en2zh[nm] = tn.zh(nm)
        league_of[(c["homeName"], c["season"])] = c["league"]
        league_of[(c["awayName"], c["season"])] = c["league"]
    for en, zh in en2zh.items():
        zh2en.setdefault(zh, en)
    for alias, real in ZH2EN_ALIAS.items():
        zh2en[alias] = zh2en[real]
    zh5 = set(en2zh.values())

    def en_of(zh_name):
        return zh2en.get(zh_name)

    def league_of_team(en_name, season):
        lg = league_of.get((en_name, season))
        if lg:
            return lg
        for (nm, _s), v in league_of.items():
            if nm == en_name:
                return v
        return None

    # ---- 每队状态时间线（features3 行，按日期排）----
    # (date, elo, pi, xgF, xgA, gF, gA, elo_chg)
    timeline = defaultdict(list)
    for r in sorted(rows, key=lambda x: (x["date"], x["idx"])):
        c = cases[r["idx"]]
        f = r["features"]
        timeline[c["homeName"]].append(
            (r["date"], f["elo_h"], f["pi_h"], f["xgF_h"], f["xgA_h"],
             f["gF_h"], f["gA_h"], f["elo_chg_h"]))
        timeline[c["awayName"]].append(
            (r["date"], f["elo_a"], f["pi_a"], f["xgF_a"], f["xgA_a"],
             f["gF_a"], f["gA_a"], f["elo_chg_a"]))
    for t in timeline:
        timeline[t].sort(key=lambda e: e[0])

    def state_before(en_name, date_str):
        """该队在 date_str 之前的最新状态；没有则中性（并标记）。"""
        tl = timeline.get(en_name, [])
        best = None
        for e in tl:
            if e[0] < date_str:
                best = e
            else:
                break
        if best is None:
            return (1500.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0), True
        return (best[1], best[2], best[3], best[4], best[5], best[6],
                best[7]), False

    # ---- 每队近 5 场联赛 (gf, xf)（fin5 用）----
    fin5_hist = defaultdict(list)  # EN -> [(date, gf, xf)]
    for i, c in enumerate(cases):
        x = xgmap.get(str(i)) or {}
        hxg = x.get("hxg")
        axg = x.get("axg")
        if hxg is None:
            hxg = xg_proxy(x.get("hs", 0), x.get("hst", 0))
        if axg is None:
            axg = xg_proxy(x.get("as", 0), x.get("ast", 0))
        fin5_hist[c["homeName"]].append((c["date"], c["homeGoals"], hxg))
        fin5_hist[c["awayName"]].append((c["date"], c["awayGoals"], axg))
    for t in fin5_hist:
        fin5_hist[t].sort(key=lambda e: e[0])

    def fin5_of(en_name, date_str):
        ms = [m for m in fin5_hist.get(en_name, []) if m[0] < date_str][-5:]
        return sum(g - x for (_d, g, x) in ms)

    # ---- simH 历史：(league, EN) -> [(date, opp_elo, pts, gd, is_home)] ----
    team_sim = defaultdict(list)
    for r in rows:
        c = cases[r["idx"]]
        f = r["features"]
        hp = 3 if c["homeGoals"] > c["awayGoals"] else (
            1 if c["homeGoals"] == c["awayGoals"] else 0)
        ap = 3 - hp if c["homeGoals"] != c["awayGoals"] else 1
        hgd = c["homeGoals"] - c["awayGoals"]
        team_sim[(c["league"], c["homeName"])].append(
            (c["date"], f["elo_a"], hp, hgd, True))
        team_sim[(c["league"], c["awayName"])].append(
            (c["date"], f["elo_h"], ap, -hgd, False))
    for k in team_sim:
        team_sim[k].sort(key=lambda t: t[0])

    def sim_venue(league, en_name, opp_elo, date_str, want_home):
        hist = [t for t in team_sim.get((league, en_name), [])
                if t[0] < date_str and t[4] == want_home]
        sim = [t for t in hist if abs(t[1] - opp_elo) <= 75.0][-10:]
        use = sim if len(sim) >= 3 else hist[-10:]
        if not use:
            return 0.0, 0.0
        return (sum(t[2] for t in use) / len(use),
                sum(t[3] for t in use) / len(use))

    # ---- pkl 索引：队史（teamForm 用，当赛季联赛）与交锋 ----
    pkl_by_team = defaultdict(list)  # ZH -> [(date, gf, ga, is_home, league, season)]
    pair_hist = defaultdict(list)    # frozenset({ZH, ZH}) -> [(date, homeZH, hg, ag)]
    for m in pkl:
        h, a = m["home"], m["away"]
        pkl_by_team[h].append((m["date"], m["hg"], m["ag"], True,
                               m["league"], m["season"]))
        pkl_by_team[a].append((m["date"], m["ag"], m["hg"], False,
                               m["league"], m["season"]))
        pair_hist[frozenset((h, a))].append((m["date"], h, m["hg"], m["ag"]))
    for t in pkl_by_team:
        pkl_by_team[t].sort(key=lambda e: e[0])
    for k in pair_hist:
        pair_hist[k].sort(key=lambda e: e[0])

    def team_form(zh_name, league, season, date_str):
        ms = [m for m in pkl_by_team.get(zh_name, [])
              if m[4] == league and m[5] == season and m[0] < date_str][-10:]
        if not ms:
            return 0.5, 0.5, 0
        atk = clamp01(sum(m[1] for m in ms) / len(ms) / 3.0)
        dfn = clamp01(sum(m[2] for m in ms) / len(ms) / 3.0)
        return atk, dfn, len(ms)

    def h2h_gd(home_zh, away_zh, date_str):
        ms = [m for m in pair_hist.get(frozenset((home_zh, away_zh)), [])
              if m[0] < date_str][-3:]
        gd = 0
        for (_d, hzh, hg, ag) in ms:
            gd += (hg - ag) if hzh == home_zh else (ag - hg)
        return float(gd), len(ms)

    # ---- 选 25 场：最近的、两边都是五大联赛球队的欧冠比赛 ----
    ucl = sorted([m for m in pkl if m["league"] == "欧冠"],
                 key=lambda m: (m["date"], m["time"] or ""))
    def is_five_league(zh_name):
        # 中文名在五大联赛队表里（精确），或在别名表里（巴萨->巴塞罗那）
        return zh_name in zh5 or zh_name in ZH2EN_ALIAS

    picked25 = []
    for m in reversed(ucl):
        if not is_five_league(m["home"]) or not is_five_league(m["away"]):
            continue
        if en_of(m["home"]) is None or en_of(m["away"]) is None:
            continue
        picked25.append(m)
        if len(picked25) == 25:
            break
    picked25.reverse()
    print("欧冠总数 %d 场；最近 25 场两边五大联赛：%s 至 %s"
          % (len(ucl), picked25[0]["date"], picked25[-1]["date"]))

    # ---- 逐场打分 ----
    scored = []
    for m in picked25:
        d0 = m["date"]
        hz, az = m["home"], m["away"]
        h_en, a_en = en_of(hz), en_of(az)
        lg = league_of_team(h_en, m["season"])
        st_h, fb_h = state_before(h_en, d0)
        st_a, fb_a = state_before(a_en, d0)
        elo_h, pi_h, xgf_h, xga_h, gf_h, ga_h, chg_h = st_h
        elo_a, pi_a, xgf_a, xga_a, gf_a, ga_a, chg_a = st_a
        atk_h, def_h, _n_h = team_form(hz, lg, m["season"], d0)
        lg_a = league_of_team(a_en, m["season"])
        atk_a, def_a, _n_a = team_form(az, lg_a, m["season"], d0)
        h2h, h2h_n = h2h_gd(hz, az, d0)
        fin5 = fin5_of(h_en, d0) - fin5_of(a_en, d0)
        shp, shgd = sim_venue(lg, h_en, elo_a, d0, True)
        sap, sagd = sim_venue(lg_a, a_en, elo_h, d0, False)
        feats = [
            max(-150.0, min(150.0, elo_h - elo_a)),
            chg_h - chg_a,
            pi_h - pi_a,
            atk_h - atk_a,
            def_h - def_a,
            (xgf_h - xga_h) - (xgf_a - xga_a),
            (gf_h - ga_h) - (gf_a - ga_a),
            0.0, 0.0, 0.0,
            shp - sap,
            shgd - sagd,
        ]
        res = lanyu_wrap.score_features(model, lg, feats, h2h, fin5)
        raw = res["raw"]
        adj = apply_elo_multiplier(raw, genome[5])
        floored = apply_floors(adj, genome[2:5])
        rawD = raw[1] * 100.0
        srt = sorted(floored, reverse=True)
        gap = srt[0] - srt[1]
        selected = rawD < genome[0] and gap >= genome[1]
        pick = max(range(3), key=lambda i: floored[i])
        actual = "H" if m["hg"] > m["ag"] else (
            "D" if m["hg"] == m["ag"] else "A")
        scored.append({
            "date": d0, "time": m.get("time") or "", "season": m["season"],
            "league": lg, "home": hz, "away": az,
            "home_en": h_en, "away_en": a_en,
            "score": "%d-%d" % (m["hg"], m["ag"]), "actual": actual,
            "raw": [round(v, 4) for v in raw],
            "shaped": [round(v, 4) for v in floored],
            "rawD": round(rawD, 1), "gap": round(gap, 3),
            "selected": selected, "pick": SIDES[pick],
            "pick_zh": ["主胜", "平局", "客胜"][pick],
            "conf": round(max(floored), 4),
            "correct": SIDES[pick] == actual,
            "flipped": res["flipped"], "h2h_gd": h2h, "h2h_n": h2h_n,
            "fin5_diff": round(fin5, 2),
            "fallback_state": fb_h or fb_a,
        })

    cands = [s for s in scored if s["selected"] and s["pick"] != "D"]
    cands.sort(key=lambda s: s["conf"], reverse=True)
    parlay = cands[:6]
    filled = []
    if len(parlay) < 6:
        rest = [s for s in scored if s not in parlay and s["pick"] != "D"]
        rest.sort(key=lambda s: s["conf"], reverse=True)
        filled = rest[:6 - len(parlay)]
        parlay = parlay + filled

    out = {"genome": genome, "generated_from": res.get("generated_at"),
           "n25": len(scored), "scored": scored, "parlay": parlay,
           "filled_from_unselected": len(filled)}
    json.dump(out, open("/home/hatch/workspace/unified-system/ucl-verify-25.json",
                        "w", encoding="utf-8"), ensure_ascii=False, indent=1)

    print("\n25 场逐场（信心=整形后最大数）：")
    for s in sorted(scored, key=lambda x: x["conf"], reverse=True):
        print("%s %s vs %s | 买%s 信心%.1f%% rawD %.1f gap %.3f %s | 实际 %s %s %s%s"
              % (s["date"], s["home"], s["away"], s["pick_zh"],
                 s["conf"] * 100, s["rawD"], s["gap"],
                 "选中" if s["selected"] else "跳过",
                 s["score"], s["actual"],
                 "对" if s["correct"] else "错",
                 " [翻转]" if s["flipped"] else ""))
    print("\n串子 6 场：")
    for s in parlay:
        print("%s %s %s vs %s | 买%s 信心%.1f%% | 实际 %s %s"
              % (s["date"], s["time"], s["home"], s["away"], s["pick_zh"],
                 s["conf"] * 100, s["score"],
                 "对" if s["correct"] else "错"))
    n_ok = sum(1 for s in parlay if s["correct"])
    print("\n串子对了 %d 场 / 6 场；25 场里模型单场对 %d 场"
          % (n_ok, sum(1 for s in scored if s["correct"])))
    print("25 场里基因组选中 %d 场；候选（选中且不买平局）%d 场%s"
          % (sum(1 for s in scored if s["selected"]), len(cands),
             ("；补了 %d 场未选中的" % len(filled)) if filled else ""))
    fb = [s for s in scored if s["fallback_state"]]
    if fb:
        print("注意：%d 场用了中性状态（该队在比赛日前没有联赛 case）" % len(fb))


if __name__ == "__main__":
    main()
