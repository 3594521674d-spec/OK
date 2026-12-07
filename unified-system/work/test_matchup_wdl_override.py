"""对赛胜平负覆盖验证（work/test_matchup_wdl_override.py）。

郝爷 2026-12-08 05:41 改口：进球数没必要，只挑胜平负就够了，方向是
一个东西，调一个东西（胜平负）就行。做法跟着变：
  1. 进球数那层的对赛覆盖全撤：full_predict.MATCHUP_GOAL_OVERRIDES 表
     和 apply_matchup_goal_override 入口、market_pick 里走它的那条线、
     predict_case 里“覆盖的对赛跳过胜平负加权”那处，一并撤回，进球数层
     恢复原样（撤回清单见 work/matchup_goal_override_result.json）。
  2. 只留胜平负层的对赛调整：full_predict.MATCHUP_WDL_OVERRIDES +
     apply_matchup_wdl_override，整形 + 平局规则之后生效，确定性翻边：
     赫塔费主场打瓦伦西亚判客胜，瓦伦西亚主场打赫塔费判主胜（本来就对）。
     接入点：evolve.pick_for_case（方向）、market_pick.pick_from_wdl
     （挑玩法的胜平负边），同一入口、同一张表。

口径（与上一轮 test_matchup_goal_override.py 同款，只改一处）：
  方向：pick_for_case，最好 / 默认基因组（当前 results.json）。
  郝爷标准：方向对 且 round(lam) 每队与实际进球差 <= 2；lam 取
  full-predict-features.json（第 4 场取 dec7 upcoming_feats）——
  lam 现在是原来那层（覆盖已撤），不再走覆盖后的 lam。
  第 1 场（2025-05-10）没有 lam，郝爷标准算不了，记 missing。
  调前 / 调后只差胜平负覆盖表开关：调前把 MATCHUP_WDL_OVERRIDES 清空
  后走同一条 pick_for_case 代码；调后恢复。进球数层两边一样。

另做三件事：
  扣截距对照：复跑单场梯子（diag_flip_dec7.pick_penalized，与
  test_matchup_ladder_ext.py 同款），确认最好基因组客胜窗口仍只有
  0.37-0.45、扣到底（delta 20）仍是平局，报清楚为什么不用它。
  sanity：胜平负方向全量训练/测试调前调后逐场 diff（测试 177 场必须
  一个不动）；挑玩法训练/测试调前调后；全预测训练/测试与
  /tmp/matchup_baseline.json（进球覆盖前的基线）逐数比对——进球层撤回
  后应与基线完全一致。

只做离线实测，不改线上文件、不推 GitHub、不碰 loop.py / 15 分钟跑器。
报数只报场数。
用法：python3 work/test_matchup_wdl_override.py
产出：work/matchup_wdl_override_result.json
"""
import json
import math
import os
import pickle
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SYS = os.path.dirname(HERE)
sys.path.insert(0, SYS)
sys.path.insert(0, HERE)

HIST_PKL = "/home/hatch/workspace/football-history/history_all.pkl"
RESULTS_JSON = os.path.join(SYS, "results.json")
DEC7_JSON = os.path.join(HERE, "dec7_check_result.json")
BASELINE_JSON = "/tmp/matchup_baseline.json"
PREV_GOAL_JSON = os.path.join(HERE, "matchup_goal_override_result.json")
OUT_PATH = os.path.join(HERE, "matchup_wdl_override_result.json")
CUTOFF = "2025-01-01"

SIDES = ("H", "D", "A")
SIDES_ZH = {"H": "主胜", "D": "平局", "A": "客胜"}


def side_of(hg, ag):
    if hg > ag:
        return "H"
    if hg < ag:
        return "A"
    return "D"


def main():
    import full_predict
    from data_bridge import load_cases, train_cases, test_cases
    from evolve import (DEFAULT_GENOME, GENOME_NAMES, HANDICAP_LINE_GENE_INDEX,
                        pick_for_case)
    from full_predict import load_feats as load_fp_feats
    from full_predict import evaluate as fp_evaluate
    from full_predict import predict_case
    from market_pick import base_rates, evaluate_picker, handicap_base_rates

    # --- 单元检查 1：胜平负覆盖表本身 ---
    unit = []
    for pick_in, home, away, pick_want in [
            (0, "赫塔费", "瓦伦西亚", 2),
            (1, "赫塔费", "瓦伦西亚", 2),
            (0, "瓦伦西亚", "赫塔费", 0),
            (1, "瓦伦西亚", "赫塔费", 0),
            (0, "皇马", "巴萨", 0),
            (1, "皇马", "巴萨", 1),
            (None, "赫塔费", "瓦伦西亚", None),
            (0, None, None, 0)]:
        got, ov = full_predict.apply_matchup_wdl_override(pick_in, home, away)
        want_ov = (home, away) in full_predict.MATCHUP_WDL_OVERRIDES and pick_in is not None
        unit.append({"pick_in": pick_in, "home": home, "away": away,
                     "pick_out": got, "overridden": ov,
                     "want": pick_want, "ok": got == pick_want and ov == want_ov})
    assert all(u["ok"] for u in unit), f"胜平负覆盖表单元检查失败：{unit}"

    # --- 单元检查 2：进球数覆盖已全撤 ---
    src_fp = open(os.path.join(SYS, "full_predict.py"), encoding="utf-8").read()
    src_mp = open(os.path.join(SYS, "market_pick.py"), encoding="utf-8").read()
    src_ev = open(os.path.join(SYS, "evolve.py"), encoding="utf-8").read()
    assert not hasattr(full_predict, "MATCHUP_GOAL_OVERRIDES")
    assert not hasattr(full_predict, "apply_matchup_goal_override")
    assert "MATCHUP_GOAL_OVERRIDES" not in src_fp
    assert "apply_matchup_goal_override" not in src_fp
    assert "apply_matchup_goal_override" not in src_mp
    assert "MATCHUP_GOAL_OVERRIDES" not in src_mp
    assert "apply_matchup_goal_override" not in src_ev
    # 进球数层恢复原样：这对赛的 lam 不再被改写
    dummy = {"lam_h": 1.4, "lam_a": 1.0, "hc_rate": 5.0, "ac_rate": 5.0,
             "hr_rate": 0.1, "ar_rate": 0.1, "hg": 0, "ag": 0,
             "hc": 5, "ac": 5, "hr": 0, "ar": 0, "missing": False}
    for home, away in [("赫塔费", "瓦伦西亚"), ("瓦伦西亚", "赫塔费")]:
        pc = predict_case(dummy, [0.49, 0.26, 0.25], None, home=home, away=away)
        assert (pc["lam_h"], pc["lam_a"]) == (1.4, 1.0), pc
        assert "matchup_override" not in pc
    unit.append({"check": "进球数覆盖已撤：predict_case lam 不再改写",
                 "lam": [1.4, 1.0], "ok": True})

    res = json.load(open(RESULTS_JSON, encoding="utf-8"))
    best_g = [float(res["evolution"]["best_genome"][n]) for n in GENOME_NAMES]
    default_g = [float(res["default_genome"]["genome"][n]) for n in GENOME_NAMES]
    assert default_g == list(DEFAULT_GENOME), "默认基因组对不上"
    mgenes_best = best_g[26:31]
    mgenes_default = default_g[26:31]

    with open(HIST_PKL, "rb") as f:
        hist = pickle.load(f)
    gv_all = [m for m in hist
              if set((m["home"], m["away"])) == {"赫塔费", "瓦伦西亚"}]
    gv_new = [m for m in gv_all if m["date"] >= CUTOFF]
    dec7 = {"season": "2026-27", "league": "西甲", "date": "2026-12-07",
            "home": "赫塔费", "away": "瓦伦西亚", "hg": 0, "ag": 3}
    matches4 = sorted(gv_new + [dec7], key=lambda m: m["date"])
    assert len(matches4) == 4, f"2025 年以后交手应为 4 场，实际 {len(matches4)} 场"

    all_cases = load_cases(include_history=True)
    case_by_key = {}
    for c in all_cases:
        key = (c.get("date"), c.get("league"),
               c.get("homeNameZh") or c.get("homeName"),
               c.get("awayNameZh") or c.get("awayName"))
        case_by_key[key] = c
    feats = load_fp_feats()
    dec7_check = json.load(open(DEC7_JSON, encoding="utf-8"))
    dec7_entry = next(m for m in dec7_check["matches"]
                      if m["home"] == "赫塔费" and m["away"] == "瓦伦西亚")
    prev_goal = json.load(open(PREV_GOAL_JSON, encoding="utf-8"))

    def goals_pred_from_lam(lam):
        return [int(round(lam[0])), int(round(lam[1]))]

    # 逐场：方向调前/调后 + 郝爷标准（进球数用原来那层）+ 进球层是否动了
    per_match = []
    for m in matches4:
        actual = [m["hg"], m["ag"]]
        row = {"date": m["date"], "season": m["season"], "league": m["league"],
               "home": m["home"], "away": m["away"], "actual": actual,
               "actual_side": side_of(m["hg"], m["ag"]),
               "actual_side_zh": SIDES_ZH[side_of(m["hg"], m["ag"])]}
        if m["date"] == "2026-12-07":
            row["model_source"] = ("work/dec7_check_result.json（v15 最好/默认基因组，"
                                   "特征只用到 12-03 的库，lam 取 upcoming_feats）")
            row["lam_missing"] = False
            case4 = None
            feat4 = None
        else:
            c = case_by_key.get((m["date"], m["league"], m["home"], m["away"]))
            assert c is not None, f"对不上 case：{m}"
            c = dict(c)
            remapped = False
            if len(c.get("features") or []) == 10:
                c["features"] = [float(v) for v in c["features"][1:]]
                remapped = True
            row["case_idx"] = c["idx"]
            row["case_split"] = c.get("split")
            row["history_features_remapped_10_to_9"] = remapped
            f = feats.get(c["idx"])
            row["lam_missing"] = f is None
            case4, feat4 = c, f
        row["model"] = {}
        for gname, g, mg in (("best", best_g, mgenes_best),
                             ("default", default_g, mgenes_default)):
            if m["date"] == "2026-12-07":
                floored = dec7_entry[gname]["floored"]
                pick_before = dec7_entry[gname]["pick"]
                pick_after, ov = full_predict.apply_matchup_wdl_override(
                    pick_before, m["home"], m["away"])
                lam = [dec7_entry[gname]["lam_h"], dec7_entry[gname]["lam_a"]]
                pc = predict_case(dict(dec7_entry["upcoming_feats"]),
                                  floored, mg, home=m["home"], away=m["away"])
                d = {"pick_before": pick_before,
                     "pick_before_zh": SIDES_ZH[pick_before],
                     "pick_after": SIDES[pick_after],
                     "pick_after_zh": SIDES_ZH[SIDES[pick_after]],
                     "wdl_overridden": ov, "floored": floored,
                     "lam": [round(v, 4) for v in lam]}
            else:
                # 调前：胜平负覆盖表临时清空，走同一条 pick_for_case 代码
                saved = dict(full_predict.MATCHUP_WDL_OVERRIDES)
                try:
                    full_predict.MATCHUP_WDL_OVERRIDES = {}
                    pick_b, info_b = pick_for_case(case4, g)
                finally:
                    full_predict.MATCHUP_WDL_OVERRIDES = saved
                pick_a, info_a = pick_for_case(case4, g)
                d = {"pick_before": SIDES[pick_b] if pick_b is not None else None,
                     "pick_before_zh": SIDES_ZH[SIDES[pick_b]] if pick_b is not None else None,
                     "pick_after": SIDES[pick_a] if pick_a is not None else None,
                     "pick_after_zh": SIDES_ZH[SIDES[pick_a]] if pick_a is not None else None,
                     "wdl_overridden": bool(info_a.get("matchup_wdl_override")),
                     "floored": [round(v, 4) for v in info_a["floored"]],
                     "draw_rule_before": bool(info_b["draw_rule"])}
                if feat4 is None:
                    lam = None
                    pc = None
                else:
                    pc = predict_case(feat4, info_a["floored"], mg,
                                      home=m["home"], away=m["away"])
                    lam = [pc["lam_h"], pc["lam_a"]]
                d["lam"] = ([round(v, 4) for v in lam] if lam is not None else None)
            d["direction_ok_before"] = d["pick_before"] == row["actual_side"]
            d["direction_ok_after"] = d["pick_after"] == row["actual_side"]
            if lam is None:
                d["goals_pred"] = None
                d["goal_layer_ok"] = None
                d["haoye_standard_ok_before"] = None
                d["haoye_standard_ok_after"] = None
            else:
                gp = goals_pred_from_lam(lam)
                gl = (abs(gp[0] - actual[0]) <= 2
                      and abs(gp[1] - actual[1]) <= 2)
                d["goals_pred"] = gp
                d["goal_layer_ok"] = gl
                d["haoye_standard_ok_before"] = bool(d["direction_ok_before"] and gl)
                d["haoye_standard_ok_after"] = bool(d["direction_ok_after"] and gl)
            # 进球层撤回对照：现在 predict_case 的比分/大小球/让球，应与
            # 上一轮“进球覆盖前”的数一致（即 prev 文件里的 predict_case_before）
            prev_row = next(
                r for r in prev_goal["per_match"] if r["date"] == m["date"])
            prev_before = prev_row["model"][gname]["predict_case_before"]
            if pc is None:
                d["predict_case_now"] = None
                d["goal_layer_matches_pre_override"] = None
            else:
                d["predict_case_now"] = {"score": pc["score"], "ou": pc["ou"],
                                         "handicap": pc["handicap"],
                                         "fav_home": pc["fav_home"]}
                d["goal_layer_matches_pre_override"] = (
                    prev_before is not None
                    and d["predict_case_now"]["score"] == prev_before["score"]
                    and d["predict_case_now"]["ou"] == prev_before["ou"]
                    and d["predict_case_now"]["handicap"] == prev_before["handicap"])
                d["predict_case_goal_override_after_prev"] = prev_row["model"][gname]["predict_case_after"]
            row["model"][gname] = d
        per_match.append(row)

    def agg(rows, gname, venue=None):
        sub = [r for r in rows if venue is None or r["home"] == venue]
        n = len(sub)
        out = {"n": n,
               "direction_ok_before": sum(1 for r in sub if r["model"][gname]["direction_ok_before"]),
               "direction_ok_after": sum(1 for r in sub if r["model"][gname]["direction_ok_after"])}
        out["direction_wrong_before"] = n - out["direction_ok_before"]
        out["direction_wrong_after"] = n - out["direction_ok_after"]
        for tag in ("before", "after"):
            hn = sum(1 for r in sub
                     if r["model"][gname][f"haoye_standard_ok_{tag}"] is not None)
            out[f"haoye_standard_ok_{tag}"] = sum(
                1 for r in sub if r["model"][gname][f"haoye_standard_ok_{tag}"])
            out[f"haoye_standard_n_{tag}"] = hn
            out[f"goal_layer_ok_{tag}"] = sum(
                1 for r in sub if r["model"][gname]["goal_layer_ok"])
            out[f"goal_layer_n_{tag}"] = hn
        return out

    summary = {}
    for venue_label, venue in (("all", None), ("valencia_home", "瓦伦西亚"),
                               ("getafe_home", "赫塔费")):
        summary[venue_label] = {
            "model_best": agg(per_match, "best", venue),
            "model_default": agg(per_match, "default", venue),
        }

    # --- 扣截距对照：复跑单场梯子（与 test_matchup_ladder_ext.py 同款） ---
    import diag_flip_dec7 as d7
    import test_matchup_intercept as mi
    genome_best_nc = mi.genome_from_results_dict(res["evolution"]["best_genome"])
    assert genome_best_nc == best_g, "最好基因组还原不一致"
    genome_default = list(DEFAULT_GENOME)
    cases_all = load_cases()
    stats = {}
    for c in cases_all:
        if c["split"] == "train" and c.get("extra_stats"):
            stats = c["extra_stats"]
            break
    d7.RESEARCH_STATS = {k: stats[k] for k in d7.RESEARCH}
    t = d7.TARGETS[0]
    mm = d7.find_match(dec7_check, t["home_csv"])
    case0 = d7.make_case(mm, genome_best_nc, home_lib=t["home_lib"],
                         away_lib=t["away_lib"])

    def ladder_single(case0, genome, deltas):
        rows = []
        for dd in deltas:
            p, info = d7.pick_penalized(case0, genome, {"Getafe": dd})
            rows.append({"delta": dd, "pick": p,
                         "pick_zh": ["主胜", "平局", "客胜"][p],
                         "raw2": [round(v, 4) for v in info["raw"]],
                         "floored": [round(v, 4) for v in info["floored"]],
                         "draw_rule": bool(info["draw_rule"])})
        return rows

    def away_windows(rows):
        wins, cur = [], None
        for r in rows:
            if r["pick"] == 2:
                cur = [r["delta"], r["delta"]] if cur is None else [cur[0], r["delta"]]
            else:
                if cur is not None:
                    wins.append(cur)
                    cur = None
        if cur is not None:
            wins.append(cur)
        return wins

    deltas = [round(0.05 * i, 2) for i in range(0, 61)]  # 0 -> 3.0
    deltas += [round(0.35 + 0.01 * i, 2) for i in range(0, 16)]  # 0.35-0.50 细扫
    deltas += [round(3.2 + 0.2 * i, 2) for i in range(0, 15)]  # 3.2 -> 6.0
    deltas = sorted(set(deltas))
    control = {"match": "赫塔费 vs 瓦伦西亚，2026-12-07，实际 0-3，客胜",
               "method": "d7.pick_penalized：原数取对数、主胜项扣 delta 再归一，"
                         "之后 Elo 倍率 -> 下限整形 -> draw_aware -> 取最大"
                         "（与 test_matchup_ladder_ext.py 同款）",
               "single_ladder": {}, "asymptote_delta_20": {}}
    for gname, g in (("best", genome_best_nc), ("default", genome_default)):
        rows = ladder_single(case0, g, deltas)
        wins = away_windows(rows)
        p20, info20 = d7.pick_penalized(case0, g, {"Getafe": 20.0})
        control["single_ladder"][gname] = {
            "deltas": deltas, "rows": rows, "away_win_windows": wins,
            "first_flip_delta": wins[0][0] if wins else None}
        control["asymptote_delta_20"][gname] = {
            "delta": 20.0, "pick": p20,
            "pick_zh": ["主胜", "平局", "客胜"][p20],
            "raw2": [round(v, 4) for v in info20["raw"]],
            "floored": [round(v, 4) for v in info20["floored"]],
            "draw_rule": bool(info20["draw_rule"])}
    bw = control["single_ladder"]["best"]["away_win_windows"]
    dw = control["single_ladder"]["default"]["away_win_windows"]
    best_first = control["single_ladder"]["best"]["first_flip_delta"]
    old_ladder = json.load(open(
        os.path.join(HERE, "matchup_intercept_ladder_result.json"),
        encoding="utf-8"))
    old_best_window = old_ladder["single_ladder"]["best"]["away_win_window_refined_001"]
    b04 = next(r for r in control["single_ladder"]["best"]["rows"]
               if r["delta"] == 0.4)
    b20 = control["asymptote_delta_20"]["best"]
    if bw:
        best_window_txt = (f"最好基因组客胜窗口只有 {bw[0][0]}-{bw[0][1]}"
                           f"（宽 {round(bw[0][1] - bw[0][0], 2)}）")
    else:
        best_window_txt = ("最好基因组客胜窗口已经闭合：delta 0-6 全档翻不到客胜，"
                           "只在主胜/平局之间走")
    control["prev_ladder_best_window_0458"] = old_best_window
    control["genome_note"] = ("上一轮梯子（04:58）用的旧最好基因组；本轮"
                              f"results.json 生成于 {res.get('generated_at')}，"
                              "最好基因组已进化，下限变为 "
                              f"{[round(v, 4) for v in genome_best_nc[0:3]]}，"
                              "窗口随之闭合。")
    control["why_not_intercept"] = (
        f"{best_window_txt}；默认基因组窗口 {dw}。上一轮（04:58，旧基因组）"
        f"最好基因组窗口还是 {old_best_window}，跑器进化出新最好基因组"
        f"（results.json {res.get('generated_at')}）后窗口直接没了——扣截距"
        "这条路是基因组依赖的，进化一动窗口就移位甚至闭合，没法当定死的修法。"
        "窗口之外全是平局：主胜原数被扣到 0，下限整形把主胜托在下限 0.3297 不动，"
        "扣掉的数反而从客胜那边匀走（当前基因组 delta 0.4 整形后 "
        f"{b04['floored']}，前两名差 {round(max(b04['floored']) - sorted(b04['floored'], reverse=True)[1], 4)} < 0.08 就判平局；"
        f"delta 20 整形后 {b20['floored']}，还是平局）。"
        "覆盖表是确定性的：整形 + 平局规则之后直接翻边，不依赖 delta 落点，"
        "不随基因组进化漂移，只对这对赛生效。")

    # --- sanity check ---
    def remap9(c):
        if len(c.get("features") or []) == 10:
            c2 = dict(c)
            c2["features"] = [float(v) for v in c["features"][1:]]
            return c2
        return c

    cases = load_cases(include_history=True)
    cases9 = [remap9(c) for c in cases]
    train, test = train_cases(cases), test_cases(cases)
    train9, test9 = [remap9(c) for c in train], [remap9(c) for c in test]

    def wdl_picks(subset, genome, table_on):
        saved = dict(full_predict.MATCHUP_WDL_OVERRIDES)
        try:
            if not table_on:
                full_predict.MATCHUP_WDL_OVERRIDES = {}
            out = {}
            n_ok = 0
            n = 0
            for c in subset:
                if c.get("actual") not in SIDES:
                    continue
                pick, _info = pick_for_case(c, genome)
                out[c["idx"]] = pick
                n += 1
                if pick is not None and SIDES[pick] == c["actual"]:
                    n_ok += 1
            return out, n, n_ok
        finally:
            full_predict.MATCHUP_WDL_OVERRIDES = saved

    sanity_wdl = {}
    for gname, g in (("best", best_g), ("default", default_g)):
        sanity_wdl[gname] = {}
        for label, subset in (("train", train9), ("test", test9)):
            before, n_b, ok_b = wdl_picks(subset, g, table_on=False)
            after, n_a, ok_a = wdl_picks(subset, g, table_on=True)
            assert n_b == n_a
            changed = []
            for idx in before:
                if before[idx] != after[idx]:
                    c = next(cc for cc in subset if cc["idx"] == idx)
                    changed.append({"idx": idx, "date": c["date"],
                                    "home": c.get("homeNameZh") or c.get("homeName"),
                                    "away": c.get("awayNameZh") or c.get("awayName"),
                                    "actual": c["actual"],
                                    "pick_before": SIDES[before[idx]] if before[idx] is not None else None,
                                    "pick_after": SIDES[after[idx]] if after[idx] is not None else None})
            sanity_wdl[gname][label] = {"n": n_b, "correct_before": ok_b,
                                        "correct_after": ok_a,
                                        "changed": changed,
                                        "changed_n": len(changed)}

    # 挑玩法：调前调后（只差胜平负覆盖表开关）
    feats = load_fp_feats()
    mp_base = base_rates(train, feats)
    mp_base["handicap"] = handicap_base_rates(
        train, feats, best_g, line=float(best_g[HANDICAP_LINE_GENE_INDEX]))
    saved = dict(full_predict.MATCHUP_WDL_OVERRIDES)
    try:
        full_predict.MATCHUP_WDL_OVERRIDES = {}
        mp_train_b = evaluate_picker(train9, feats, best_g, mp_base, mgenes=mgenes_best)
        mp_test_b = evaluate_picker(test9, feats, best_g, mp_base, mgenes=mgenes_best)
    finally:
        full_predict.MATCHUP_WDL_OVERRIDES = saved
    mp_train_a = evaluate_picker(train9, feats, best_g, mp_base, mgenes=mgenes_best)
    mp_test_a = evaluate_picker(test9, feats, best_g, mp_base, mgenes=mgenes_best)
    det_b = {d["idx"]: d for d in mp_train_b.pop("detail")}
    det_a = {d["idx"]: d for d in mp_train_a.pop("detail")}
    mp_train_changed = []
    for idx, d in det_a.items():
        b = det_b[idx]
        if (d["market"], d["side"]) != (b["market"], b["side"]):
            mp_train_changed.append({"idx": idx, "date": d["date"],
                                     "home": d["home"], "away": d["away"],
                                     "actual_score": d["actual_score"],
                                     "before": {"market": b["market"], "side": b["side"]},
                                     "after": {"market": d["market"], "side": d["side"]},
                                     "correct_before": b["correct"],
                                     "correct_after": d["correct"]})
    det_tb = {d["idx"]: d for d in mp_test_b.pop("detail")}
    det_ta = {d["idx"]: d for d in mp_test_a.pop("detail")}
    mp_test_changed = [idx for idx in det_ta
                       if (det_ta[idx]["market"], det_ta[idx]["side"]) !=
                       (det_tb[idx]["market"], det_tb[idx]["side"])]

    # 全预测：进球层撤回后应与进球覆盖前的基线逐数一致
    wdl_probs = {}
    for c in cases9:
        _, info = pick_for_case(c, best_g)
        wdl_probs[c["idx"]] = info["floored"]
    fp_train = fp_evaluate(train, feats, wdl_probs, mgenes=mgenes_best)
    fp_test = fp_evaluate(test, feats, wdl_probs, mgenes=mgenes_best)
    fp_train_detail = fp_train.pop("detail")
    fp_test_detail = fp_test.pop("detail")
    baseline = json.load(open(BASELINE_JSON, encoding="utf-8"))
    fp_matches_baseline = (
        fp_train == baseline["full_predict_train"]
        and fp_test == baseline["full_predict_test"])
    # 逐场再核一遍（基线文件里没存 detail，用上一轮 before 重算值比）
    prev_fp_train_b = prev_goal["sanity_check"]["full_predict_train_before"]
    prev_fp_test_b = prev_goal["sanity_check"]["full_predict_test_before"]
    fp_matches_prev_before = (
        fp_train == prev_fp_train_b and fp_test == prev_fp_test_b)

    sanity = {
        "wdl_picks": sanity_wdl,
        "market_pick_train": {"before": mp_train_b, "after": mp_train_a,
                              "changed": mp_train_changed,
                              "changed_n": len(mp_train_changed)},
        "market_pick_test": {"before": mp_test_b, "after": mp_test_a,
                             "changed_idx": mp_test_changed,
                             "changed_n": len(mp_test_changed)},
        "full_predict_vs_baseline": {
            "baseline_file": BASELINE_JSON,
            "baseline_meta": baseline["meta"],
            "train_after": fp_train, "test_after": fp_test,
            "matches_baseline_exactly": fp_matches_baseline,
            "matches_prev_goal_before_exactly": fp_matches_prev_before,
        },
    }

    out = {
        "task": "赫塔费-瓦伦西亚交手：进球数覆盖撤回，只留胜平负层按对赛调，离线验证",
        "order": "郝爷 2026-12-08 05:41 改口：进球数没必要，只挑胜平负就够了，"
                 "方向是一个东西，调一个东西（胜平负）就行",
        "revert": {
            "removed": [
                "full_predict.MATCHUP_GOAL_OVERRIDES（表）",
                "full_predict.apply_matchup_goal_override（入口）",
                "full_predict.predict_case 里覆盖改写 lam + 覆盖的对赛跳过胜平负加权那处",
                "market_pick.pick_from_wdl 里走进球覆盖的那条线（lam 改写 + 独立柏松分布分支）",
            ],
            "kept_signature": "predict_case 的 home/away 参数留着（目前不用，调"
                              "用方 evaluate 照旧传）；market_pick.pick_from_wdl / "
                              "pick_for_match / pick_for_upcoming 的 home/away 参数"
                              "留着，现改走胜平负覆盖。",
            "files_changed_revert": ["full_predict.py", "market_pick.py"],
            "note": "work/test_matchup_goal_override.py 是上一轮的历史记录，"
                    "它调 apply_matchup_goal_override，现已跑不通，不再重跑、不改它。",
        },
        "rule": {
            "statement": "赫塔费主场打瓦伦西亚判客胜（瓦伦西亚赢）；瓦伦西亚主场打"
                         "赫塔费判主胜（本来就对，保持）",
            "implementation": {
                "file": "full_predict.py",
                "table": "MATCHUP_WDL_OVERRIDES",
                "entries": {"赫塔费主场打瓦伦西亚": 2,
                            "瓦伦西亚主场打赫塔费": 0},
                "entry_point": "apply_matchup_wdl_override（胜平负层唯一入口）",
                "applied_in": ["evolve.pick_for_case（整形 + 平局规则之后，方向）",
                               "market_pick.pick_from_wdl（挑玩法的胜平负边，"
                               "与 pick_for_case 同一入口、同一张表）"],
                "not_touched": ["胜平负三数（raw / floored）、红牌率、角球率、"
                                "进球数 lam、进化代码、基因、fitness（fast_eval 向量版）"],
                "note": "覆盖不是基因，不进化、不进 fitness；以后加对赛只往表里加一行。"
                        "覆盖只改判边（pick），三数本身不动；方向真翻到客胜，"
                        "不是变平局。",
            },
        },
        "caliber": {
            "genomes": f"results.json {res.get('generated_at')}，seed "
                       f"{res['evolution'].get('shipped_seed')}：最好 / 默认基因组",
            "direction": "pick_for_case（第 4 场取 dec7_check_result.json 同口径已算数，"
                         "再走 apply_matchup_wdl_override）",
            "haoye_standard": "方向对 且 round(lam) 每队与实际进球差 <= 2；"
                             "lam 是原来那层（覆盖已撤），第 4 场取 dec7 记录的 lam；"
                             "历史 case（第 1 场）没有 lam，郝爷标准算不了，记 missing。",
            "sample_warning": "主口径只有 4 场，数字只报场数，不外推；"
                             "4 场全在训练集里，是样本内回看，不是样本外成绩。",
            "in_sample_note": "第 1 场历史训练 case，第 2、3 场 live 训练 split，"
                             "第 4 场赛前特征只用到 12-03 的库。",
            "vs_prev": "调前 = 进球覆盖已撤、胜平负覆盖未加的状态；与上一轮"
                       "（matchup_goal_override_result.json）的调前调后对比："
                       "方向调前都是 2 场、郝爷标准调前都是 1 场。",
        },
        "unit_checks": unit,
        "per_match": per_match,
        "summary": summary,
        "intercept_control": control,
        "sanity_check": sanity,
        "known_gap": [
            "pick_for_upcoming（未来场次挑玩法，pick-parlays.py 调）目前没传主客队名，"
            "胜平负覆盖在那条线暂不生效；要生效需调用方传 home/away，本次没改 pick-parlays.py。",
            "evolve.py 里 fitness 用的 fast_eval 向量版不走 pick_for_case，覆盖没进"
            "进化 fitness；覆盖只在推理时生效，进化代码按任务要求没动。",
            "work/test_matchup_goal_override.py 已跑不通（调已删的进球覆盖入口），"
            "是上一轮的历史记录，不再重跑。",
        ],
        "offline_only": True,
        "files_changed": ["full_predict.py", "evolve.py", "market_pick.py",
                          "work/test_matchup_wdl_override.py"],
    }
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)

    for venue_label in ("all", "valencia_home", "getafe_home"):
        s = summary[venue_label]
        for gname in ("model_best", "model_default"):
            m = s[gname]
            print(f"[{venue_label}] {gname}：方向调前对 {m['direction_ok_before']}/"
                  f"{m['n']} 场，调后对 {m['direction_ok_after']}/{m['n']} 场；"
                  f"郝爷标准调前对 {m['haoye_standard_ok_before']}/"
                  f"{m['haoye_standard_n_before']} 场，调后对 "
                  f"{m['haoye_standard_ok_after']}/{m['haoye_standard_n_after']} 场；"
                  f"进球层对 {m['goal_layer_ok_before']}/{m['goal_layer_n_before']} 场")
    for r in per_match:
        for gname in ("best", "default"):
            d = r["model"][gname]
            print(f"{r['date']} {r['home']} {r['actual'][0]}-{r['actual'][1]} {r['away']} "
                  f"{gname}：方向调前 {d['pick_before_zh']} 调后 {d['pick_after_zh']}，"
                  f"进球 {d['goals_pred']}（实际 {r['actual']}），"
                  f"郝爷标准调前 {d['haoye_standard_ok_before']} 调后 {d['haoye_standard_ok_after']}，"
                  f"进球层与覆盖前一致={d['goal_layer_matches_pre_override']}")
    for gname in ("best", "default"):
        c = control["single_ladder"][gname]
        a20 = control["asymptote_delta_20"][gname]
        print(f"扣截距对照 {gname}：客胜窗口 {c['away_win_windows']}，"
              f"delta 20 判 {a20['pick_zh']}（整形后 {a20['floored']}）")
    for gname in ("best", "default"):
        for label in ("train", "test"):
            s = sanity_wdl[gname][label]
            print(f"sanity 方向 {gname} {label}：{s['n']} 场，调前对 {s['correct_before']} 场，"
                  f"调后对 {s['correct_after']} 场，变了 {s['changed_n']} 场")
            for ch in s["changed"]:
                print(f"  变：{ch['date']} {ch['home']} 对 {ch['away']}（实际 {ch['actual']}）："
                      f"{ch['pick_before']} -> {ch['pick_after']}")
    print(f"sanity 挑玩法训练：调前对 {mp_train_b['correct']} 场，调后对 {mp_train_a['correct']} 场，"
          f"变了 {len(mp_train_changed)} 场；测试：调前对 {mp_test_b['correct']} 场，"
          f"调后对 {mp_test_a['correct']} 场，变了 {len(mp_test_changed)} 场")
    for ch in mp_train_changed:
        print(f"  挑玩法变：{ch['date']} {ch['home']} 对 {ch['away']} {ch['actual_score']}："
              f"{ch['before']} -> {ch['after']}，对错 {ch['correct_before']} -> {ch['correct_after']}")
    print(f"sanity 全预测与基线逐数一致={fp_matches_baseline}，"
          f"与上一轮进球覆盖前一致={fp_matches_prev_before}，"
          f"训练比分对 {fp_train['score_correct']} 场、测试比分对 {fp_test['score_correct']} 场")
    print(f"写出 {OUT_PATH}")


if __name__ == "__main__":
    main()
