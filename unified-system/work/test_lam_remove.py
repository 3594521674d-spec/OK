"""lam 删除验证（work/test_lam_remove.py）。

郝爷 2026-12-08 05:51 令：进球期望值 lam 没用，删掉。
只报场数，不报百分比、不报 Brier。

用法（离线、本地，不推 GitHub，不动 results.json / loop.py / 15 分钟跑器）：
  删前：python3 work/test_lam_remove.py before
  删后：python3 work/test_lam_remove.py after
输出：本文件 stdout + work/lam_remove_result.json（before/after 两相 + 对比）。

锚定：基因组冻结在 work/lam_remove_snapshot_results.json
（删前 copy 的 results.json，generated_at 2026-12-08 05:54:52 CST，
shipped seed 123）；默认基因组取 evolve.DEFAULT_GENOME。
胜平负评测走线上 evaluate_genome（raw -> Elo 倍率 -> 下限整形 ->
draw_aware 平局规则 -> 取最大，再走对赛胜平负覆盖）。
评估池 = load_oos_test_set(n_oos=500, pool_n=934) 切出的选择集 417 场 +
纯样本外 517 场，另直接跑全池 934 场交叉核对（逐场相加必须等于全池数）。
"""
import hashlib
import json
import os
import re
import sys
import time

_HERE = os.path.dirname(os.path.abspath(__file__))
_SYS = os.path.dirname(_HERE)
if _SYS not in sys.path:
    sys.path.insert(0, _SYS)
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from data_bridge import load_cases, load_oos_test_set, test_cases, train_cases  # noqa: E402
from evolve import DEFAULT_GENOME, evaluate_genome, genome_from_dict, pick_for_case  # noqa: E402

SNAP_PATH = os.path.join(_HERE, "lam_remove_snapshot_results.json")
OUT_PATH = os.path.join(_HERE, "lam_remove_result.json")
LIVE_FILES = ["full_predict.py", "market_pick.py", "evolve.py",
              "upcoming_feats.py", "lanyu_wrap.py", "pick-parlays.py",
              "run.py", "loop.py"]
BUILD_FILE = os.path.join("work", "full_predict_build.py")
# 删掉的进球数层键（full_predict.evaluate 旧返回里这些键应消失）
REMOVED_FP_KEYS = ["score_correct", "ou_correct", "corners_exact",
                   "corners_ou_correct", "handicap_correct"]
KEPT_FP_KEYS = ["n", "redcards_bucket_correct", "redcards_exact",
                "redcards_ou_correct"]
REMOVED_MARKETS = ["大小球", "角球", "让球"]


def _fp(cases):
    """输入指纹：场数 + 日期范围 + (date, idx, actual, 比分) 哈希。"""
    h = hashlib.sha256()
    for c in sorted(cases, key=lambda x: (x["date"], x["idx"])):
        h.update(f"{c['date']}|{c['idx']}|{c.get('actual')}|"
                 f"{c.get('homeGoals')}|{c.get('awayGoals')};".encode())
    dates = [c["date"] for c in cases]
    return {"n": len(cases),
            "dates": f"{min(dates)}~{max(dates)}" if dates else None,
            "sha256": h.hexdigest()[:16]}


def _wdl_summary(res, cases):
    """evaluate_genome 结果 -> 场数 + 翻转错/平局错拆分（只报场数）。"""
    picks, n = res["picks"], len(cases)
    flip_ha = flip_ah = draw_err = 0
    for p, c in zip(picks, cases):
        a = c.get("actual")
        if p is None or a not in ("H", "D", "A"):
            continue
        pred = "HDA"[p]
        if pred == a:
            continue
        if (pred, a) in (("H", "A"), ("A", "H")):
            if pred == "H":
                flip_ha += 1
            else:
                flip_ah += 1
        else:
            draw_err += 1
    return {"n": n, "n_selected": res["n_selected"],
            "correct": res["correct"], "wrong": n - res["correct"],
            "flip_errors": flip_ha + flip_ah,
            "flip_H_to_A": flip_ha, "flip_A_to_H": flip_ah,
            "draw_errors": draw_err}


def _lam_audit():
    """live 文件里 lam 残留审计：lam_h/lam_a 裸 token 出现次数；
    g_lam_scale/g_lam_tilt 是基因占位名（基因不动），单列。"""
    out = {}
    for rel in LIVE_FILES + [BUILD_FILE]:
        p = os.path.join(_SYS, rel)
        try:
            txt = open(p, encoding="utf-8").read()
        except Exception as e:
            out[rel] = {"error": str(e)}
            continue
        out[rel] = {
            "lam_h_lam_a": len(re.findall(r"\blam_[ha]\b", txt)),
            "bare_lam_scale_tilt": len(re.findall(r"(?<![\w])lam_(scale|tilt)\b", txt)),
            "gene_names_g_lam": len(re.findall(r"g_lam_(scale|tilt)", txt)),
        }
    return out


def run_phase(phase):
    t0 = time.time()
    snap = json.load(open(SNAP_PATH, encoding="utf-8"))
    best = genome_from_dict(snap["evolution"]["best_genome"])
    default = list(DEFAULT_GENOME)
    cases = load_cases()
    train, test = train_cases(cases), test_cases(cases)
    selection, oos = load_oos_test_set(n_oos=500, pool_n=934)
    pool = list(selection) + list(oos)
    inputs = {"test_177": _fp(test), "selection_417": _fp(selection),
              "oos_517": _fp(oos), "pool_934": _fp(pool)}
    print(f"输入指纹：测试 {inputs['test_177']['n']} 场 "
          f"{inputs['test_177']['dates']}；选择集 {inputs['selection_417']['n']} 场；"
          f"纯样本外 {inputs['oos_517']['n']} 场；全池 {inputs['pool_934']['n']} 场",
          flush=True)
    wdl = {}
    for gname, g in (("best", best), ("default", default)):
        wdl[gname] = {}
        for label, subset in (("test_177", test), ("selection_417", selection),
                              ("oos_517", oos), ("pool_934", pool)):
            wdl[gname][label] = _wdl_summary(evaluate_genome(g, subset), subset)
        # 全池交叉核对：选择集 + 纯样本外逐场相加必须等于全池数
        s, o, p = (wdl[gname]["selection_417"], wdl[gname]["oos_517"],
                   wdl[gname]["pool_934"])
        wdl[gname]["pool_crosscheck_sum_eq_total"] = (
            s["correct"] + o["correct"] == p["correct"]
            and s["flip_errors"] + o["flip_errors"] == p["flip_errors"]
            and s["draw_errors"] + o["draw_errors"] == p["draw_errors"])
        print(f"胜平负 {gname}：测试 {wdl[gname]['test_177']['correct']} 场，"
              f"选择集 {s['correct']} 场，纯样本外 {o['correct']} 场，"
              f"全池 {p['correct']} 场"
              f"（交叉核对 {'一致' if wdl[gname]['pool_crosscheck_sum_eq_total'] else '不一致！！'}）",
              flush=True)
    # 全预测层（删前有比分/大小球/角球/让球/红牌；删后只剩红牌）
    from full_predict import evaluate as fp_evaluate, load_feats
    feats = load_feats()
    wdl_probs = {}
    for c in test:
        _, info = pick_for_case(c, best)
        wdl_probs[c["idx"]] = info["floored"]
    fp = fp_evaluate(test, feats, wdl_probs, mgenes=best[26:31])
    fp_out = {"removed_keys_present": [k for k in REMOVED_FP_KEYS if k in fp],
              "removed_keys_gone": [k for k in REMOVED_FP_KEYS if k not in fp],
              "kept": {k: fp.get(k) for k in KEPT_FP_KEYS if k in fp},
              "n": fp.get("n"), "has_removed_flag": "removed" in fp,
              "removed_flag": fp.get("removed")}
    print(f"全预测（测试）：{fp_out}", flush=True)
    # 挑玩法层（删前 5 个玩法；删后只剩胜平负 + 红牌）
    from market_pick import base_rates, evaluate_picker, handicap_base_rates
    from evolve import HANDICAP_LINE_GENE_INDEX
    mp_base = base_rates(train, feats)
    mp_base["handicap"] = handicap_base_rates(
        train, feats, best, line=float(best[HANDICAP_LINE_GENE_INDEX]))
    mp = evaluate_picker(test, feats, best, mp_base, mgenes=best[26:31])
    mp_out = {"n": mp["n"], "correct": mp["correct"],
              "per_market": mp["per_market"],
              "markets_picked": sorted({d["market"] for d in mp["detail"]})}
    print(f"挑玩法（测试）：共对 {mp_out['correct']} 场；"
          + "、".join(f"{m}推{mp_out['per_market'][m]['n']}场"
                      f"对{mp_out['per_market'][m]['correct']}场"
                      for m in mp_out["per_market"]), flush=True)
    # 未来场次挑法探针：pick_for_upcoming 在 2 场测试特征上跑
    from market_pick import pick_for_upcoming
    probe = []
    for c in test[:2]:
        f = feats.get(c["idx"])
        if f is None:
            continue
        rec = pick_for_upcoming(wdl_probs[c["idx"]], f, mp_base,
                                mgenes=best[26:31])
        probe.append({"idx": c["idx"], "market": rec["market"],
                      "side": rec["side"]})
    print(f"未来场次挑法探针：{probe}", flush=True)
    audit = _lam_audit()
    print(f"lam 残留审计：{json.dumps(audit, ensure_ascii=False)}", flush=True)
    phase_out = {
        "phase": phase,
        "snapshot_generated_at": snap.get("generated_at"),
        "snapshot_shipped_seed": snap["evolution"].get("shipped_seed"),
        "genome_best": [round(v, 4) for v in best],
        "genome_default": [round(v, 4) for v in default],
        "genome_best_market_genes_26_31": [round(v, 4) for v in best[26:31]],
        "inputs": inputs,
        "wdl": wdl,
        "full_predict": fp_out,
        "market_pick": mp_out,
        "pick_for_upcoming_probe": probe,
        "lam_audit": audit,
        "seconds": round(time.time() - t0, 1),
    }
    prev = {}
    if os.path.exists(OUT_PATH):
        prev = json.load(open(OUT_PATH, encoding="utf-8"))
    prev[phase] = phase_out
    prev["task"] = ("郝爷 2026-12-08 05:51 令：进球期望值 lam 没用，删掉。"
                    "只做离线、本地，不推 GitHub。")
    if "before" in prev and "after" in prev:
        b, a = prev["before"], prev["after"]
        cmp_wdl = {}
        for gname in ("best", "default"):
            cmp_wdl[gname] = {}
            for label in ("test_177", "selection_417", "oos_517", "pool_934"):
                bb, aa = b["wdl"][gname][label], a["wdl"][gname][label]
                cmp_wdl[gname][label] = {
                    "correct_before": bb["correct"], "correct_after": aa["correct"],
                    "identical": bb == aa,
                    "flip_before": bb["flip_errors"], "flip_after": aa["flip_errors"],
                    "draw_before": bb["draw_errors"], "draw_after": aa["draw_errors"]}
        prev["compare"] = {
            "wdl": cmp_wdl,
            "wdl_all_identical": all(
                cmp_wdl[g][l]["identical"]
                for g in ("best", "default")
                for l in ("test_177", "selection_417", "oos_517", "pool_934")),
            "inputs_identical": b["inputs"] == a["inputs"],
            "full_predict_removed_gone_after": (
                a["full_predict"]["removed_keys_present"] == []
                and a["full_predict"]["removed_keys_gone"] == REMOVED_FP_KEYS),
            "market_pick_only_wdl_redcard_after": (
                set(a["market_pick"]["markets_picked"]) <= {"胜平负", "红牌"}),
            "lam_h_lam_a_zero_in_live_after": all(
                a["lam_audit"][f]["lam_h_lam_a"] == 0
                for f in LIVE_FILES),
        }
        print(f"对比：胜平负全部一致 = {prev['compare']['wdl_all_identical']}；"
              f"输入一致 = {prev['compare']['inputs_identical']}；"
              f"进球数层键全消失 = {prev['compare']['full_predict_removed_gone_after']}；"
              f"挑玩法只剩胜平负+红牌 = {prev['compare']['market_pick_only_wdl_redcard_after']}；"
              f"live 文件 lam_h/lam_a 归零 = {prev['compare']['lam_h_lam_a_zero_in_live_after']}",
              flush=True)
    json.dump(prev, open(OUT_PATH, "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)
    print(f"写了 {OUT_PATH}（{phase} 相，用时 {phase_out['seconds']} 秒）",
          flush=True)
    return prev


if __name__ == "__main__":
    run_phase(sys.argv[1] if len(sys.argv) > 1 else "before")
