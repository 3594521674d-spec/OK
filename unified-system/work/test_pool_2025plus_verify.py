"""评估池换成只留 2025 年以后的 934 场 + 红牌基因置 0，两件事都做完后的离线实测。

只做离线测量：不改 ml-model.json / evolve.py / run.py / lanyu_wrap.py /
data_bridge.py / results.json / evolution_state.json 等任何线上文件，
不推 GitHub，不写 model_inbox.json。

口径：与 work/test_redcard_remove.py 同款——线上 evaluate_genome
（raw -> Elo 倍率 -> 下限整形 -> draw_aware 平局规则 -> 取最大），
live 测试集 177 场；评估池 = 选择集 417 场（2025-01-01~2025-03-07）
+ 纯样本外 517 场（2025-03-08~2025-05-25），全池 934 场逐场相加，
并直接跑全池交叉核对一次。只报场数。

新池子定义：history-train-cases.json 末尾 1600 场（2024-09-14~
2025-05-25）里 date >= 2025-01-01 的 934 场；等价于
load_history_eval_pool(934)（按日期排好、取末尾 934 场，同一集合，
脚本里用 (date, idx) 键核对过）。选择集/纯样本外切分仍是
split_eval_pool(n_oos=500) 的日期边界切法（边界日 2025-03-08 不变）。

红牌去掉：只动胜负测算，基因组 24 号位 x_redcard_diff 置 0.0
（直接赋给基因组列表，不走 genome_from_dict，那会按 GENOME_BOUNDS
把 0.0 钳到 0.5；evaluate_genome / raw_probs 本身不钳制）。

输出：
  work/pool_2025plus_verify.json —— 全部实测数 + 跑器改法
  work/eval_pool_2025plus.json   —— 934 场池子定义 + 逐场清单（可复现）
用法：python3 work/test_pool_2025plus_verify.py
"""
import json
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(_HERE)
sys.path.insert(0, _ROOT)
sys.path.insert(0, _HERE)

from data_bridge import (CaseList, load_cases, load_history_eval_pool,  # noqa: E402
                         load_oos_test_set, split_eval_pool, test_cases)
from evolve import (DEFAULT_GENOME, attach_matrix,  # noqa: E402
                    evaluate_genome)
import diag_flip_dec7 as d7  # noqa: E402

SIDES = ("H", "D", "A")
REDCARD_IDX = 24
CUTOFF = "2025-01-01"
KEY = lambda c: (c["date"], c["idx"])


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
    return {"n": a["n"] + b["n"],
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


def eval_all(genome, test, sel, oos, pool, sel_label="selection_417",
             pool_label="pool_934"):
    out = {}
    for name, cases in (("test_177", test), (sel_label, sel),
                        ("oos_517", oos), (pool_label + "_direct", pool)):
        out[name] = confusion_from_eval(cases, evaluate_genome(genome, cases))
    out[pool_label] = add_conf(out[sel_label], out["oos_517"])
    out[pool_label + "_sum_matches_direct"] = all(
        out[pool_label + "_direct"][k] == out[pool_label][k]
        for k in ("n", "correct", "flip_errors", "draw_errors"))
    return out


def main():
    model, best_loaded, res, dec7 = d7.load_all()
    assert len(best_loaded) == 36, len(best_loaded)
    # ---- 基因组锚定（2026-12-08 05:14 现场发现，必须写清楚）----
    # 任务简报锚的是“线上基因组 seed 123”（测试 109/30/38、旧池
    # 805/333/462）。但 05:14:40（CST）15 分钟跑器刚跑完一轮新的 GA，
    # 把 results.json 重写了：新最好基因组仍是 seed 123 出品，测试却只有
    # 107 场、选择集 531 场——跑器每 15 分钟都会重写 results.json，
    # “线上最好基因组”是活的，不是简报里那组。
    # 所以简报那组不能从现在的 results.json 拿，改从磁盘快照锚定：
    # work/bounds_sweep_snapshot.json 的 "best123"
    # （snapshot_at 2026-12-08 02:19:51 CST，results_generated_at
    # 02:13:03 CST），36 个数、[24]=1.0，与简报基线逐项核对过才采用。
    # 现在 results.json 里那组新的最好基因组，附录里另算一遍，不混进主数。
    snap = json.load(open(os.path.join(_HERE, "bounds_sweep_snapshot.json"),
                          encoding="utf-8"))
    best123 = [float(v) for v in snap["best123"]]
    assert len(best123) == 36 and best123[REDCARD_IDX] == 1.0
    best_before = list(best123)
    best_after = list(best123)
    best_after[REDCARD_IDX] = 0.0
    # 另一现场发现：红牌那个 worker 已把锁推进线上 evolve.py——
    # REDCARD_DEFAULT 改成 0.0，genome_from_dict /
    # GeneticAlgorithm._lock_dead_and_market 都把 24 号位强制按回 0.0，
    # results.json 字典里的 x_redcard_diff 也已被改成 0.0。
    # 所以 load_all() 拿到的 best_loaded 已是红牌去掉后的新基因组，
    # 只作“现在线上那组”的附录；主数不用它。
    assert best_loaded[REDCARD_IDX] == 0.0, best_loaded[REDCARD_IDX]
    current_best_after = list(best_loaded)
    current_best_before = list(best_loaded)
    current_best_before[REDCARD_IDX] = 1.0
    default_loaded = list(DEFAULT_GENOME)
    assert default_loaded[REDCARD_IDX] == 0.0, default_loaded[REDCARD_IDX]
    default_before = list(default_loaded)
    default_before[REDCARD_IDX] = 1.0
    default_after = list(default_loaded)
    print(f"锚定最好基因组 seed 123（快照 02:19:51）：[24]={best123[REDCARD_IDX]}；"
          f"现在 results.json 里那组新的最好基因组 [24]={best_loaded[REDCARD_IDX]}"
          f"（05:14:40 跑器重写），只进附录", flush=True)
    cases = load_cases()
    test = test_cases(cases)
    selection, oos = load_oos_test_set(n_oos=500, pool_n=1600)
    pool1600 = load_history_eval_pool(1600)
    assert len(test) == 177 and len(selection) == 1083 and len(oos) == 517
    assert len(pool1600) == 1600

    # ---- 新池子：1600 场里 date >= 2025-01-01 ----
    sel25 = attach_matrix(CaseList([c for c in selection
                                    if c["date"] >= CUTOFF]))
    pool25 = attach_matrix(CaseList([c for c in pool1600
                                     if c["date"] >= CUTOFF]))
    assert len(sel25) == 417, len(sel25)
    assert len(pool25) == 934, len(pool25)
    assert all(c["date"] >= CUTOFF for c in oos)  # 纯样本外本来就全在 2025 年以后
    assert {KEY(c) for c in pool25} == ({KEY(c) for c in sel25}
                                        | {KEY(c) for c in oos})
    assert not ({KEY(c) for c in sel25} & {KEY(c) for c in oos})
    # 等价性：load_history_eval_pool(934)（取末尾 934 场）= 同一集合
    pool934_direct = load_history_eval_pool(934)
    same_as_tail934 = ({KEY(c) for c in pool934_direct}
                       == {KEY(c) for c in pool25})
    # 切分不变性：934 场池子按 n_oos=500 再切一次，还是 417 + 517、边界日不变
    sel_re, oos_re = split_eval_pool(pool934_direct, n_oos=500)
    split_unchanged = (len(sel_re) == 417 and len(oos_re) == 517
                       and {KEY(c) for c in sel_re} == {KEY(c) for c in sel25}
                       and {KEY(c) for c in oos_re} == {KEY(c) for c in oos})
    print(f"新池子：{len(pool25)} 场（选择集 {len(sel25)} + 纯样本外 "
          f"{len(oos)}），{pool25[0]['date']}~{pool25[-1]['date']}；"
          f"与 load_history_eval_pool(934) 同一集合：{same_as_tail934}；"
          f"934 场再切一次仍是 417+517：{split_unchanged}", flush=True)

    # ---- 1. 只换池子（红牌系数仍 1.0）：最好 + 默认 ----
    expected_pool25 = {
        # work/train_2025plus_result.json pool_2025plus_eval（另一条代码路
        # lr_two_layer_test.eval_model_on + shim 算的），拿来交叉核对
        "best": {"pool_correct": 474, "pool_flip": 200, "pool_draw": 260,
                 "sel_correct": 215, "sel_flip": 88, "sel_draw": 114},
        "default": {"pool_correct": 477, "pool_flip": 183, "pool_draw": 274,
                    "sel_correct": 208, "sel_flip": 81, "sel_draw": 128},
    }
    expected_old = {
        "best": {"test_correct": 109, "test_flip": 30, "test_draw": 38,
                 "oos_correct": 259, "oos_flip": 112, "oos_draw": 146},
        "default": {"test_correct": 107, "test_flip": 27, "test_draw": 43,
                    "oos_correct": 269, "oos_flip": 102, "oos_draw": 146},
    }
    step1 = {}
    step1_match = {}
    for gkey, g in (("best", best_before), ("default", default_before)):
        step1[gkey] = eval_all(g, test, sel25, oos, pool25)
        # 旧池子 1600 场复核：锚定的基因组必须先复现简报基线，否则锚错了
        step1[gkey]["old_pool_1600"] = eval_all(
            g, test, selection, oos, pool1600,
            sel_label="selection_1083", pool_label="full_1600")
        r = step1[gkey]
        e = expected_pool25[gkey]
        eo = expected_old[gkey]
        o = r["old_pool_1600"]
        step1_match[gkey] = (
            r["pool_934"]["correct"] == e["pool_correct"]
            and r["pool_934"]["flip_errors"] == e["pool_flip"]
            and r["pool_934"]["draw_errors"] == e["pool_draw"]
            and r["selection_417"]["correct"] == e["sel_correct"]
            and r["selection_417"]["flip_errors"] == e["sel_flip"]
            and r["selection_417"]["draw_errors"] == e["sel_draw"]
            and r["test_177"]["correct"] == eo["test_correct"]
            and r["test_177"]["flip_errors"] == eo["test_flip"]
            and r["test_177"]["draw_errors"] == eo["test_draw"]
            and r["oos_517"]["correct"] == eo["oos_correct"]
            and r["oos_517"]["flip_errors"] == eo["oos_flip"]
            and r["oos_517"]["draw_errors"] == eo["oos_draw"]
            and o["full_1600"]["correct"] == (805 if gkey == "best" else 820)
            and o["full_1600"]["flip_errors"] == (333 if gkey == "best" else 300)
            and o["full_1600"]["draw_errors"] == (462 if gkey == "best" else 480)
            and r["pool_934_sum_matches_direct"]
            and o["full_1600_sum_matches_direct"])
        print(f"只换池子 {gkey}：测试对 {r['test_177']['correct']} 场，翻转错 "
              f"{r['test_177']['flip_errors']} 场，平局错 "
              f"{r['test_177']['draw_errors']} 场；新池子对 "
              f"{r['pool_934']['correct']} 场，翻转错 "
              f"{r['pool_934']['flip_errors']} 场，平局错 "
              f"{r['pool_934']['draw_errors']} 场（选择集 "
              f"{r['selection_417']['correct']} 场、纯样本外 "
              f"{r['oos_517']['correct']} 场）；与先前实测一致："
              f"{step1_match[gkey]}", flush=True)

    # ---- 2. 两件事都做完：红牌基因 24 号位置 0.0，同样三口径重算 ----
    # 先在旧池子上复核红牌去掉的已知数（work/redcard_remove_result.json
    # sweep 系数 0.0：最好测试 106/30/41、全池 814/325/461、纯样本外
    # 265/112/140、选择集 549/213/321），确认本脚本代码路没走样。
    expected_nocard_old = {
        "best": {"test_correct": 106, "test_flip": 30, "test_draw": 41,
                 "full_correct": 814, "full_flip": 325, "full_draw": 461,
                 "oos_correct": 265, "oos_flip": 112, "oos_draw": 140,
                 "sel_correct": 549, "sel_flip": 213, "sel_draw": 321},
        "default": None,  # 默认基因组红牌去掉旧池子数之前没测过，本次只测新池子
    }
    step2 = {}
    old_pool_nocard_check = {}
    for gkey, g in (("best", best_after), ("default", default_after)):
        step2[gkey] = eval_all(g, test, sel25, oos, pool25)
        r = step2[gkey]
        print(f"两件事都做完 {gkey}（红牌 0.0）：测试对 "
              f"{r['test_177']['correct']} 场，翻转错 "
              f"{r['test_177']['flip_errors']} 场，平局错 "
              f"{r['test_177']['draw_errors']} 场；新池子对 "
              f"{r['pool_934']['correct']} 场，翻转错 "
              f"{r['pool_934']['flip_errors']} 场，平局错 "
              f"{r['pool_934']['draw_errors']} 场（选择集 "
              f"{r['selection_417']['correct']} 场、纯样本外 "
              f"{r['oos_517']['correct']} 场）", flush=True)
        if gkey == "best":
            old = eval_all(g, test, selection, oos, pool1600,
                           sel_label="selection_1083", pool_label="full_1600")
            e = expected_nocard_old["best"]
            old_pool_nocard_check = {
                "test_match": (old["test_177"]["correct"] == e["test_correct"]
                               and old["test_177"]["flip_errors"] == e["test_flip"]
                               and old["test_177"]["draw_errors"] == e["test_draw"]),
                "full_1600_match": (old["full_1600"]["correct"] == e["full_correct"]
                                    and old["full_1600"]["flip_errors"] == e["full_flip"]
                                    and old["full_1600"]["draw_errors"] == e["full_draw"]),
                "oos_match": (old["oos_517"]["correct"] == e["oos_correct"]
                              and old["oos_517"]["flip_errors"] == e["oos_flip"]
                              and old["oos_517"]["draw_errors"] == e["oos_draw"]),
                "selection_1083_match": (old["selection_1083"]["correct"] == e["sel_correct"]
                                         and old["selection_1083"]["flip_errors"] == e["sel_flip"]
                                         and old["selection_1083"]["draw_errors"] == e["sel_draw"]),
                "old_pool_detail": old,
            }
            print(f"红牌去掉旧池子复核（最好）：与 redcard_remove_result.json "
                  f"一致：{all(v for k, v in old_pool_nocard_check.items() if k.endswith('_match'))}",
                  flush=True)

    # ---- 附录：现在 results.json 里那组新的最好基因组（05:14:40 跑器重写）----
    # 只作对照，不进主数：跑器每 15 分钟重写 results.json，下次跑又会变。
    appendix = {}
    for gkey, g in (("current_best_redcard_1.0_restored", current_best_before),
                    ("current_best_redcard_0.0_as_loaded", current_best_after)):
        appendix[gkey] = eval_all(g, test, sel25, oos, pool25)
        r = appendix[gkey]
        print(f"附录 {gkey}：测试对 {r['test_177']['correct']} 场，翻转错 "
              f"{r['test_177']['flip_errors']} 场，平局错 "
              f"{r['test_177']['draw_errors']} 场；新池子对 "
              f"{r['pool_934']['correct']} 场，翻转错 "
              f"{r['pool_934']['flip_errors']} 场，平局错 "
              f"{r['pool_934']['draw_errors']} 场", flush=True)

    # ---- 3. 934 池子定义文件（逐场清单） ----
    seg_of = {}
    for c in sel25:
        seg_of[KEY(c)] = "selection_417"
    for c in oos:
        seg_of[KEY(c)] = "oos_517"
    ordered25 = sorted(pool25, key=lambda c: (c["date"], c["idx"]))
    pool_def = {
        "pool": "eval_pool_2025plus",
        "definition": "history-train-cases.json 末尾 1600 场"
                      "（2024-09-14~2025-05-25）里 date >= 2025-01-01 的场；"
                      "等价于 load_history_eval_pool(934)（按日期排好取末尾 934 场）",
        "cutoff": CUTOFF,
        "source_file": "history-train-cases.json",
        "source_pool_n": 1600,
        "source_pool_dates": f"{pool1600[0]['date']}~{pool1600[-1]['date']}",
        "n": len(pool25),
        "dates": f"{pool25[0]['date']}~{pool25[-1]['date']}",
        "segments": {
            "selection_417": {"n": 417,
                              "dates": f"{sel25[0]['date']}~{sel25[-1]['date']}",
                              "note": "1600 场池子选择集（2024-09-14~2025-03-07）"
                                      "里 date >= 2025-01-01 的场；"
                                      "2025 年以前的 666 场全在这段里，已去掉"},
            "oos_517": {"n": 517,
                        "dates": f"{oos[0]['date']}~{oos[-1]['date']}",
                        "note": "纯样本外评估集（split_eval_pool n_oos=500，"
                                "边界日 2025-03-08），本来就全在 2025 年以后，"
                                "一字不动"},
        },
        "split_boundary_date": "2025-03-08",
        "split_rule": "split_eval_pool(pool, n_oos=500)：按 (date, idx) 排好，"
                      "取倒数第 500 场的日期为边界；选择集 = date < 边界日，"
                      "评估集 = date >= 边界日。934 场池子再切一次仍是 "
                      "417 + 517、边界日仍是 2025-03-08（已实测）",
        "identity_key": ["date", "idx"],
        "identity_note": "idx 在 history-train-cases.json 里唯一；"
                         "每场另附联赛、中文队名、比分、胜平负实际结果",
        "matches": [
            {"date": c["date"], "idx": c["idx"], "league": c.get("league"),
             "home": c.get("homeNameZh") or c.get("homeName"),
             "away": c.get("awayNameZh") or c.get("awayName"),
             "home_goals": c.get("homeGoals"), "away_goals": c.get("awayGoals"),
             "actual": c.get("actual"), "segment": seg_of[KEY(c)]}
            for c in ordered25
        ],
    }
    assert len(pool_def["matches"]) == 934
    assert sum(1 for m in pool_def["matches"]
               if m["segment"] == "selection_417") == 417
    assert sum(1 for m in pool_def["matches"]
               if m["segment"] == "oos_517") == 517
    pool_def_path = os.path.join(_HERE, "eval_pool_2025plus.json")
    with open(pool_def_path, "w", encoding="utf-8") as f:
        json.dump(pool_def, f, ensure_ascii=False, indent=1)
    print(f"写出 {pool_def_path}", flush=True)

    out = {
        "task": "评估池换成只留 2025 年以后的 934 场，并算出两件事都做完后"
                "的新数（换池子 + 红牌基因 24 号位置 0.0）；只报场数，"
                "全是离线实测，线上什么都不动，不推 GitHub，不写 model_inbox.json",
        "model": "ml-model.json v15-global",
        "genomes": "最好 seed 123：锚定 work/bounds_sweep_snapshot.json 的 "
                   "\"best123\"（snapshot_at 2026-12-08 02:19:51 CST，"
                   "results_generated_at 02:13:03 CST），36 个数、[24]=1.0；"
                   "默认基因组：evolve.DEFAULT_GENOME 把 [24] 改回 1.0。"
                   "锚定原因：15 分钟跑器 05:14:40（CST）刚重写了 results.json，"
                   "新最好基因组测试只有 107 场、选择集 531 场，不再是简报那组；"
                   "另：红牌 worker 已把锁推进线上 evolve.py（REDCARD_DEFAULT=0.0，"
                   "genome_from_dict 与 GeneticAlgorithm._lock_dead_and_market "
                   "都把 [24] 强制按回 0.0），results.json 字典里的 x_redcard_diff "
                   "也被改成 0.0；旧值 1.0 的出处是快照 best123 与 "
                   "work/redcard_remove_result.json baseline_genome_redcard_coef=1.0",
        "genome_best123": best123,
        "method": "线上 evaluate_genome（raw -> Elo 倍率 -> 下限整形 -> "
                  "draw_aware 平局规则 -> 取最大）；新池子 934 场 = 选择集 417 场 + "
                  "纯样本外 517 场逐场相加，并直接跑全池交叉核对；"
                  "红牌去掉只动胜负测算，基因组列表直接赋值 0.0，不走 "
                  "genome_from_dict（那会按 GENOME_BOUNDS 把 0.0 钳到 0.5）",
        "pool_definition": {
            "cutoff": CUTOFF,
            "n": 934,
            "dates": f"{pool25[0]['date']}~{pool25[-1]['date']}",
            "selection_417_dates": f"{sel25[0]['date']}~{sel25[-1]['date']}",
            "oos_517_dates": f"{oos[0]['date']}~{oos[-1]['date']}",
            "dropped_pre_2025": 666,
            "dropped_note": "666 场全在旧选择集里（2024-09-14~2024-12-31），"
                            "纯样本外 517 场本来就全在 2025 年以后",
            "equals_load_history_eval_pool_934": same_as_tail934,
            "resplit_934_still_417_plus_517": split_unchanged,
            "definition_file": "work/eval_pool_2025plus.json",
        },
        "step1_pool_only_redcard_1.0": step1,
        "step1_match_prior_2025plus_result": step1_match,
        "step1_expected_prior": expected_pool25,
        "step2_pool_plus_redcard_0.0": step2,
        "step2_old_pool_redcard0_crosscheck": old_pool_nocard_check,
        "appendix_live_results_json_now": {
            "note": "2026-12-08 05:14:40 CST 跑器重写 results.json 后的新最好基因组"
                    "（仍是 seed 123 出品，测试 107 场、选择集 531 场）；只作对照，"
                    "不进主数——跑器每 15 分钟重写，下次跑又会变；"
                    "current_best_redcard_1.0_restored 是把加载到的基因组 [24] 改回 1.0，"
                    "current_best_redcard_0.0_as_loaded 是加载到的原样",
            "results_generated_at": res.get("generated_at"),
            "shipped_seed": res.get("evolution", {}).get("shipped_seed"),
            "evals": appendix,
        },
        "runner_change": {
            "note": "只改一处调用即可，不用动 data_bridge.py——实测已证："
                    "load_history_eval_pool(934) 与 date>=2025-01-01 的 934 场是"
                    "同一集合；934 场池子按 n_oos=500 再切一次仍是选择集 417 + "
                    "纯样本外 517、边界日仍是 2025-03-08",
            "file": "run.py",
            "function": "main（15 分钟跑器入口）",
            "line": 172,
            "old_code": "        pool, oos = load_oos_test_set(n_oos=500, pool_n=1600)",
            "new_code": "        pool, oos = load_oos_test_set(n_oos=500, pool_n=934)",
            "comment_lines_to_update": {
                "run.py:159": "旧：# 2b. P0 评估池先加载（2026-12-08）：历史最近 1600 场\n"
                              "新：# 2b. P0 评估池先加载（2026-12-08，2026-12-08 改：只留 "
                              "2025 年以后 934 场）：历史最近 934 场",
                "run.py:160": "旧：# （2024-09-14~2025-05-25），两个连续 800 场块互相排 "
                              "Spearman 0.876，口径稳定；177 场测试集太小，只作对照。\n"
                              "新：# （2025-01-01~2025-05-25），即 1600 场旧池子去掉 2025 年以前"
                              "的 666 场；177 场测试集太小，只作对照。",
            },
            "no_change_needed": [
                "data_bridge.py:429 load_history_eval_pool(n=1600)：默认值不用改，"
                "run.py 显式传 pool_n=934 即可；其他离线脚本仍可传 1600 跑旧池子对照",
                "data_bridge.py:457 split_eval_pool / 492 load_oos_test_set："
                "切分逻辑不用改，934 场再切一次仍是 417 + 517、边界日 2025-03-08",
                "run.py 其余用到 pool / oos 的地方（2c 选择集报数、2d 纯样本外、"
                "eval_pool['n'] / dates）：全是 len(pool) / pool[0]['date'] 现算，"
                "改 pool_n 后自动变成 934 场口径，不用另改",
                "loop.py：常驻循环不加载评估池，不用改",
            ],
            "follow_up_not_runner": [
                "commander.py:41 TARGET_POOL_N = 1600（75% 目标的分母，1600 场对 1200 场）："
                "不是跑器代码，改不改由主聊定；若跟进，934 场 75% 对应 701 场（934*0.75=700.5，"
                "向上取整），本任务没动它",
            ],
            "verify_after_change": "改后跑一次 run.py，看日志里“评估池切分：选择集 417 场"
                                   "（2025-01-01~2025-03-07），纯样本外评估集 517 场"
                                   "（2025-03-08~2025-05-25）”再上线",
        },
    }
    out_path = os.path.join(_HERE, "pool_2025plus_verify.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print(f"写出 {out_path}")


if __name__ == "__main__":
    main()
