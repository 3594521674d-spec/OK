"""令 1——红牌去掉：胜负测算里拿掉红牌率差特征（系数置 0.0），离线重测。

只做离线测量：不改 ml-model.json / evolve.py / run.py / lanyu_wrap.py /
data_bridge.py / results.json 等任何线上文件，不推 GitHub，不写 model_inbox.json。
只动胜负测算（基因组 24 号位 x_redcard_diff）；红牌当玩法预测
（market_pick.py / full_predict.py）不碰。

口径：与 work/diag_flip.py 同款——live 测试集 177 场（test_cases）、
评估池选择集 1083 场 + 纯样本外 517 场（load_oos_test_set n_oos=500,
pool_n=1600），全池 1600 场 = 选择集 + 纯样本外逐场相加（基线处用
直接跑全池交叉核对一次）。报数只报场数。

注意：genome_from_dict 会按 GENOME_BOUNDS 把 0.0/0.25 钳到 0.5，
所以扫值直接赋给基因组列表，不再过 genome_from_dict / 不再钳制
（evaluate_genome / raw_probs 本身不钳制）。旧注释“系数 0.0 时测试
101 场、1.0 时 106 场”是 v15 之前的扫数，本次以 v15 下重测为准。

输出：work/redcard_remove_result.json
用法：python3 work/test_redcard_remove.py
"""
import json
import math
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(_HERE)
sys.path.insert(0, _ROOT)
sys.path.insert(0, _HERE)

from data_bridge import (load_cases, load_history_eval_pool,  # noqa: E402
                         load_oos_test_set, test_cases)
from evolve import evaluate_genome, genome_from_dict, pick_for_case  # noqa: E402
import diag_flip_dec7 as d7  # noqa: E402

SIDES = ("H", "D", "A")
REDCARD_IDX = 24


def confusion_from_eval(cases, result):
    conf = {(a, p): 0 for a in SIDES for p in SIDES}
    actual_tot = {a: 0 for a in SIDES}
    n = 0
    for case, pick in zip(cases, result["picks"]):
        a = case.get("actual")
        if a not in SIDES or pick is None:
            continue
        p = SIDES[pick]
        conf[(a, p)] += 1
        actual_tot[a] += 1
        n += 1
    correct = sum(conf[(s, s)] for s in SIDES)
    flip = conf[("H", "A")] + conf[("A", "H")]
    draw_err = (conf[("D", "H")] + conf[("D", "A")]
                + conf[("H", "D")] + conf[("A", "D")])
    assert n - correct == flip + draw_err
    return {
        "n": n,
        "n_selected": result["n_selected"],
        "correct": correct,
        "wrong": n - correct,
        "flip_errors": flip,
        "flip_H_to_A": conf[("H", "A")],
        "flip_A_to_H": conf[("A", "H")],
        "draw_errors": draw_err,
        "confusion": {f"actual_{a}_pred_{p}": conf[(a, p)]
                      for a in SIDES for p in SIDES},
        "actual_totals": dict(actual_tot),
    }


def add_conf(a, b):
    out = {"n": a["n"] + b["n"],
           "n_selected": a["n_selected"] + b["n_selected"],
           "correct": a["correct"] + b["correct"],
           "wrong": a["wrong"] + b["wrong"],
           "flip_errors": a["flip_errors"] + b["flip_errors"],
           "flip_H_to_A": a["flip_H_to_A"] + b["flip_H_to_A"],
           "flip_A_to_H": a["flip_A_to_H"] + b["flip_A_to_H"],
           "draw_errors": a["draw_errors"] + b["draw_errors"],
           "confusion": {k: a["confusion"][k] + b["confusion"][k]
                         for k in a["confusion"]},
           "actual_totals": {k: a["actual_totals"][k] + b["actual_totals"][k]
                             for k in a["actual_totals"]}}
    return out


def eval_all(genome, test, selection, oos):
    out = {}
    for name, cases in (("test_177", test), ("selection_1083", selection),
                        ("oos_517", oos)):
        out[name] = confusion_from_eval(cases, evaluate_genome(genome, cases))
    out["full_1600"] = add_conf(out["selection_1083"], out["oos_517"])
    return out


def main():
    model, genome, res, dec7 = d7.load_all()
    assert len(genome) == 36, len(genome)
    cases = load_cases()
    test = test_cases(cases)
    selection, oos = load_oos_test_set(n_oos=500, pool_n=1600)
    pool = load_history_eval_pool(1600)
    assert len(test) == 177 and len(selection) == 1083 and len(oos) == 517
    assert len(pool) == 1600
    # make_case 要用的研究层统计（diag_flip_dec7.main 同款取法）
    stats = {}
    for c in cases:
        if c["split"] == "train" and c.get("extra_stats"):
            stats = c["extra_stats"]
            break
    d7.RESEARCH_STATS = {k: stats[k] for k in d7.RESEARCH}

    print(f"最好基因组红牌系数 genome[24] = {genome[24]}，"
          f"截距倍率 genome[14] = {genome[14]}", flush=True)

    # 基线 + 全池直接跑交叉核对（选择集 + 纯样本外相加 = 直接跑全池）
    base = eval_all(genome, test, selection, oos)
    direct_full = confusion_from_eval(pool, evaluate_genome(genome, pool))
    full_match = all(direct_full[k] == base["full_1600"][k]
                     for k in ("n", "correct", "flip_errors", "draw_errors"))
    print(f"基线测试：对 {base['test_177']['correct']} 场，翻转错 "
          f"{base['test_177']['flip_errors']} 场，平局错 "
          f"{base['test_177']['draw_errors']} 场；全池直接跑核对：{full_match}",
          flush=True)
    expected = {"test_correct": 109, "test_flip": 30, "test_flip_H_to_A": 10,
                "test_flip_A_to_H": 20, "test_draw": 38,
                "full_correct": 805, "full_flip": 333,
                "oos_correct": 259, "oos_flip": 112}
    got = {"test_correct": base["test_177"]["correct"],
           "test_flip": base["test_177"]["flip_errors"],
           "test_flip_H_to_A": base["test_177"]["flip_H_to_A"],
           "test_flip_A_to_H": base["test_177"]["flip_A_to_H"],
           "test_draw": base["test_177"]["draw_errors"],
           "full_correct": base["full_1600"]["correct"],
           "full_flip": base["full_1600"]["flip_errors"],
           "oos_correct": base["oos_517"]["correct"],
           "oos_flip": base["oos_517"]["flip_errors"]}
    baseline_match = got == expected

    # 12 月 7 日两场翻转错的 case（raw0 线上管线口径）
    dec7_cases = {}
    for t in d7.TARGETS:
        m = d7.find_match(dec7, t["home_csv"])
        dec7_cases[t["key"]] = (m, d7.make_case(
            m, genome, home_lib=t["home_lib"], away_lib=t["away_lib"]))

    out = {
        "task": "令 1：红牌去掉——胜负测算里红牌率差系数置 0.0（只动胜负测算，"
                "红牌当玩法预测不碰），最好基因组 v15-global seed 123 离线重测",
        "model": "ml-model.json v15-global",
        "genome": "best seed 123",
        "genome_index_redcard": REDCARD_IDX,
        "baseline_genome_redcard_coef": float(genome[24]),
        "baseline_genome_intercept_mult": float(genome[14]),
        "method": "evaluate_genome（线上 pick_for_case 同款路：raw -> Elo 倍率 "
                  "-> 下限整形 -> draw_aware 平局规则 -> 取最大）；全池 1600 场 = "
                  "选择集 1083 场 + 纯样本外 517 场逐场相加，基线处直接跑全池核对过",
        "clamp_note": "扫值直接赋给基因组列表，不再过 genome_from_dict——"
                      "那会按 GENOME_BOUNDS (0.5, 1.5) 把 0.0/0.25 钳到 0.5，"
                      "扫不出真正的 0.0；evaluate_genome / raw_probs 本身不钳制",
        "old_note": "旧注释系数 0.0 时测试 101 场、1.0 时 106 场是 v15 之前"
                    "的扫数，本次以 v15 下重测为准",
        "baseline": base,
        "baseline_expected_task_brief": expected,
        "baseline_got": got,
        "baseline_match_expected": baseline_match,
        "baseline_full_pool_direct_eval_match_sum": full_match,
        "sweep": [],
        "dec7_matches": {},
    }

    for coef in (1.0, 0.0, 0.25, 0.5, 0.75):
        g = list(genome)
        g[REDCARD_IDX] = float(coef)
        r = eval_all(g, test, selection, oos)
        row = {"redcard_coef": coef, **r}
        out["sweep"].append(row)
        print(f"红牌系数 {coef}：测试对 {r['test_177']['correct']} 场，翻转错 "
              f"{r['test_177']['flip_errors']} 场（主胜判客胜 "
              f"{r['test_177']['flip_H_to_A']} 场、客胜判主胜 "
              f"{r['test_177']['flip_A_to_H']} 场），平局错 "
              f"{r['test_177']['draw_errors']} 场；全池对 "
              f"{r['full_1600']['correct']} 场，翻转错 "
              f"{r['full_1600']['flip_errors']} 场；纯样本外对 "
              f"{r['oos_517']['correct']} 场，翻转错 "
              f"{r['oos_517']['flip_errors']} 场", flush=True)
        # 两场翻转错在该档下的判罚（std0 与 raw0 两套口径）
        for t in d7.TARGETS:
            m, case0 = dec7_cases[t["key"]]
            p_std0, _ = d7.pick_std0(model, genome, m, genome_override=g)
            p_raw0, _ = pick_for_case(case0, g)
            out["dec7_matches"].setdefault(t["key"], {
                "match": f"{t['home_zh']} vs {t['away_zh']}",
                "actual": t["actual"], "actual_side": "A",
                "redcard_diff": m["redcard_diff"],
                "picks_by_coef": {},
            })
            out["dec7_matches"][t["key"]]["picks_by_coef"][str(coef)] = {
                "std0_pick_0H_1D_2A": p_std0,
                "raw0_pick_0H_1D_2A": p_raw0,
            }

    out_path = os.path.join(_HERE, "redcard_remove_result.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print(f"写出 {out_path}")


if __name__ == "__main__":
    main()
