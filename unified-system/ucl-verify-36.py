"""欧冠历史核对（36 队规则版）：取最近 25 场两队都在上赛季欧冠 36 支队
名单里的欧冠比赛，用蓝鱼 v14 + 进化后最好基因组打分，按信心取前 6 场
串成一个六串一，跟实际赛果对。

跟 ucl-verify.py 的区别：
- 25 场筛选：两队都在 36 队名单里（ucl-cases-raw.json，2025-26 赛季），
  不再要求两队都是五大联赛球队。
- 打分：走统一系统现在的欧冠办法——lanyu_wrap.score_case(league='欧冠')，
  五大联赛 5 套系数 raw 平均（predict-window.js 同款）。
- 没联赛状态的队（不在五大联赛 cases 里）不跳过比赛，用中性状态算，
  并标 fallback_state（实话：这队联赛里没数据，数偏弱）。
- 基因组变换与 evolve.pick_for_case 一致：raw -> Elo 倍率 -> 下限整形，
  rawD < C 且头两名差 >= gap 才选中；信心 = 整形后最大的那个数。
- 串子：只取选中的、且 pick 不是平局的场，按信心从高到低取 6 场；
  不够 6 场时从未选中的（不买平局）按信心补。
输出：ucl-verify-36.json（不覆盖 ucl-verify-25.json）。
"""
import json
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
EVO_STATE = "/home/hatch/workspace/unified-system/evolution_state.json"
UCL_RAW = "/home/hatch/workspace/unified-system/ucl-cases-raw.json"

SIDES = ["H", "D", "A"]
# pkl 中文名 -> cases 英文名（pkl 里巴萨就是巴萨，cases 里是 FC Barcelona）
ZH2EN_ALIAS = {"巴萨": "巴塞罗那"}


def clamp01(v):
    return max(0.0, min(1.0, v))


def xg_proxy(shots, sot):
    return 0.30 * sot + 0.06 * max(0, shots - sot)


def main():
    model = lanyu_wrap.load_model()
    # 基因组：进化循环的 evolution_state.json 最新就用它，否则 results.json
    genome = None
    src = None
    try:
        st = json.load(open(EVO_STATE, encoding="utf-8"))
        bg = st.get("best_genome") or {}
        genome = [bg["C_rawD"], bg["gap"], bg["floor_H"], bg["floor_D"],
                  bg["floor_A"], bg["elo_mult"]]
        src = "evolution_state.json %s（第 %s 代）" % (
            st.get("updated_at"), st.get("generations_done"))
    except Exception as e:
        print("evolution_state.json 读失败：", e)
    if genome is None:
        res = json.load(open(RESULTS, encoding="utf-8"))
        bg = res["evolution"]["best_genome"]
        genome = [bg["C_rawD"], bg["gap"], bg["floor_H"], bg["floor_D"],
                  bg["floor_A"], bg["elo_mult"]]
        src = "results.json %s" % res.get("generated_at")
    print("基因组（%s）：C=%.4f gap=%.4f 下限=%.4f/%.4f/%.4f elo_mult=%.3f"
          % (src, *genome))

    pkl = pickle.load(open(PKL, "rb"))
    cases = json.load(open(f"{BACKTEST}/five-leagues-cases-2season.json",
                           encoding="utf-8"))["cases"]
    rows = json.load(open(f"{BACKTEST}/features3.json", encoding="utf-8"))
    xgmap = json.load(open(f"{BACKTEST}/cases-xg-2season.json", encoding="utf-8"))
    tn = TeamNames()

    # ---- 36 队名单：ucl-cases-raw.json 的队名 -> pkl 中文名 ----
    raw36 = json.load(open(UCL_RAW, encoding="utf-8"))
    names36 = sorted(set([c["homeName"] for c in raw36["cases"]] +
                         [c["awayName"] for c in raw36["cases"]]))
    print("36 队名单原始（共 %d 支）：" % len(names36))
    zh36 = set()
    unresolved = []
    cn_values = tn._cn_values
    for nm in names36:
        if nm in cn_values:
            zh36.add(nm)
            continue
        z = tn.zh(nm)
        if z:
            zh36.add(z)
        else:
            unresolved.append(nm)
    # pkl 里巴萨就是巴萨；36 名单里的 FC Barcelona 转中文是巴塞罗那。
    # tn.zh() 表里没有的原样返回，4 个得手工对：Ajax/本菲卡/PSV/Sp Lisbon。
    zh36.add("巴萨")
    for _en, _zh in {"Ajax": "阿贾克斯", "Benfica": "本菲卡",
                     "PSV": "埃因霍温", "Sp Lisbon": "里斯本"}.items():
        zh36.discard(_en)
        zh36.add(_zh)
    print("36 队转 pkl 中文名后共 %d 支；未解析：%s" % (len(zh36), unresolved))
    print("36 队（pkl 中文名）：", "、".join(sorted(zh36)))

    # EN -> ZH，ZH -> EN（五大联赛 cases）
    en2zh, zh2en = {}, {}
    league_of = {}
    for c in cases:
        for nm in (c["homeName"], c["awayName"]):
            en2zh[nm] = tn.zh(nm)
        league_of[(c["homeName"], c["season"])] = c["league"]
        league_of[(c["awayName"], c["season"])] = c["league"]
    for en, zh in en2zh.items():
        zh2en.setdefault(zh, en)
    for alias, real in ZH2EN_ALIAS.items():
        zh2en[alias] = zh2en[real]

    def en_of(zh_name):
        return zh2en.get(zh_name)

    def league_of_team(en_name, season):
        if not en_name:
            return None
        lg = league_of.get((en_name, season))
        if lg:
            return lg
        for (nm, _s), v in league_of.items():
            if nm == en_name:
                return v
        return None

    # ---- 每队状态时间线（features3 行，按日期排）----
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
        """该队在 date_str 之前的最新状态；没有联赛状态则中性（并标记）。"""
        if not en_name:
            return (1500.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0), True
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
    fin5_hist = defaultdict(list)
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
        if not en_name:
            return 0.0
        ms = [m for m in fin5_hist.get(en_name, []) if m[0] < date_str][-5:]
        return sum(g - x for (_d, g, x) in ms)

    # ---- simH 历史 ----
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
        if not league or not en_name:
            return 0.0, 0.0
        hist = [t for t in team_sim.get((league, en_name), [])
                if t[0] < date_str and t[4] == want_home]
        sim = [t for t in hist if abs(t[1] - opp_elo) <= 75.0][-10:]
        use = sim if len(sim) >= 3 else hist[-10:]
        if not use:
            return 0.0, 0.0
        return (sum(t[2] for t in use) / len(use),
                sum(t[3] for t in use) / len(use))

    # ---- pkl 索引：队史（teamForm 用，当赛季联赛）与交锋 ----
    pkl_by_team = defaultdict(list)
    pair_hist = defaultdict(list)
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
        if not league:
            return 0.5, 0.5, 0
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

    # ---- 选 25 场：最近的、两队都在 36 队名单里的欧冠比赛 ----
    ucl = sorted([m for m in pkl if m["league"] == "欧冠"],
                 key=lambda m: (m["date"], m["time"] or ""))
    picked25 = []
    for m in reversed(ucl):
        if m["home"] not in zh36 or m["away"] not in zh36:
            continue
        picked25.append(m)
        if len(picked25) == 25:
            break
    picked25.reverse()
    print("欧冠总数 %d 场；最近 25 场两队都在 36 队里：%s 至 %s"
          % (len(ucl), picked25[0]["date"], picked25[-1]["date"]))

    # ---- 逐场打分（统一系统现在的欧冠办法：5 套系数 raw 平均）----
    scored = []
    for m in picked25:
        d0 = m["date"]
        hz, az = m["home"], m["away"]
        h_en, a_en = en_of(hz), en_of(az)
        lg_h = league_of_team(h_en, m["season"])
        lg_a = league_of_team(a_en, m["season"])
        lg = lg_h or lg_a
        st_h, fb_h = state_before(h_en, d0)
        st_a, fb_a = state_before(a_en, d0)
        elo_h, pi_h, xgf_h, xga_h, gf_h, ga_h, chg_h = st_h
        elo_a, pi_a, xgf_a, xga_a, gf_a, ga_a, chg_a = st_a
        atk_h, def_h, _n_h = team_form(hz, lg_h, m["season"], d0)
        atk_a, def_a, _n_a = team_form(az, lg_a, m["season"], d0)
        h2h, h2h_n = h2h_gd(hz, az, d0)
        fin5 = fin5_of(h_en, d0) - fin5_of(a_en, d0)
        shp, shgd = sim_venue(lg_h, h_en, elo_a, d0, True)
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
        case = {"league": "欧冠", "features": feats,
                "h2h_gd": h2h, "fin5_diff": fin5}
        raw = lanyu_wrap.score_case(case, model)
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
            "flipped": None, "h2h_gd": h2h, "h2h_n": h2h_n,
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

    out = {"genome": genome, "genome_source": src,
           "n25": len(scored), "scored": scored, "parlay": parlay,
           "filled_from_unselected": len(filled)}
    json.dump(out, open("/home/hatch/workspace/unified-system/ucl-verify-36.json",
                        "w", encoding="utf-8"), ensure_ascii=False, indent=1)

    print("\n25 场逐场（信心=整形后最大数）：")
    for s in sorted(scored, key=lambda x: x["conf"], reverse=True):
        print("%s %s vs %s | 买%s 信心%.1f%% rawD %.1f gap %.3f %s | 实际 %s %s %s%s"
              % (s["date"], s["home"], s["away"], s["pick_zh"],
                 s["conf"] * 100, s["rawD"], s["gap"],
                 "选中" if s["selected"] else "跳过",
                 s["score"], s["actual"],
                 "对" if s["correct"] else "错",
                 " [没联赛状态]" if s["fallback_state"] else ""))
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
        print("注意：%d 场有一队没联赛状态（中性状态算的）" % len(fb))


if __name__ == "__main__":
    main()
