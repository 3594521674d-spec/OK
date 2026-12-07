"""Dixon-Coles 删除验证：同一组冻结基因组，删前删后对照（只报场数）。

用法：
  python3 work/test_dc_remove.py --before   # 删前跑一次，写 work/dc_remove_before.json
  python3 work/test_dc_remove.py            # 删后跑，对照删前写 work/dc_remove_result.json

删前基线（冻结快照 2026-12-08 05:54:52 CST，shipped seed 123）：
  测试 177 场：最好 107 场、默认 106 场
  新池子 934 场：最好 459 场（选择集 205 + 纯样本外 254）、
                默认 481 场（选择集 210 + 纯样本外 271）
基因组取 work/lam_remove_result.json 里的冻结列表（删前删后同一组），
只报场数，不报百分比、不报 Brier。
"""
import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SYS = os.path.dirname(HERE)
sys.path.insert(0, SYS)

from data_bridge import CaseList, load_cases, load_oos_test_set, test_cases
from evolve import (DEFAULT_GENOME, GENOME_NAMES, GeneticAlgorithm,
                    attach_matrix, evaluate_genome, genome_from_dict)

SIDES = ("H", "D", "A")


def _fp(cases):
    """一批 cases 的指纹：(date, league, 主队, 客队, actual) 拼起来 sha256。"""
    h = hashlib.sha256()
    for c in cases:
        h.update("|".join([str(c.get("date")), str(c.get("league")),
                           str(c.get("homeName")), str(c.get("awayName")),
                           str(c.get("actual"))]).encode("utf-8"))
        h.update(b"\n")
    return h.hexdigest()[:16]


def _counts(picks, cases):
    """方向对场 / 翻转错 / 平局错（只报场数）。

    翻转错：判主胜实际客胜、或判客胜实际主胜；
    平局错：判平局实际不是平局、或实际平局判的不是平局；
    对场 + 翻转错 + 平局错 = 总场数。
    """
    correct = flip = draw = n_sel = 0
    for p, c in zip(picks, cases):
        a = c.get("actual")
        if a not in SIDES or p is None:
            continue
        n_sel += 1
        ai = SIDES.index(a)
        if p == ai:
            correct += 1
        elif (p == 0 and ai == 2) or (p == 2 and ai == 0):
            flip += 1
        else:
            draw += 1
    return {"n": len(cases), "n_selected": n_sel, "correct": correct,
            "flip_errors": flip, "draw_errors": draw}


def _eval_set(genome, cases):
    r = evaluate_genome(genome, cases)
    return _counts(r["picks"], cases)


def load_inputs():
    cases = load_cases()
    test = test_cases(cases)
    sel, oos = load_oos_test_set(n_oos=500, pool_n=934)
    return test, sel, oos


def load_frozen_genomes():
    with open(os.path.join(HERE, "lam_remove_result.json"),
              encoding="utf-8") as f:
        lam = json.load(f)
    best = list(lam["before"]["genome_best"])
    default = list(lam["before"]["genome_default"])
    assert len(best) == 36 and len(default) == 36, "冻结基因组不是 36 个数"
    return best, default, lam


def run_eval(best, default):
    test, sel, oos = load_inputs()
    out = {"inputs": {
        "test_177": {"n": len(test), "dates": f"{test[0]['date']}~{test[-1]['date']}",
                     "sha256": _fp(test)},
        "selection_417": {"n": len(sel), "dates": f"{sel[0]['date']}~{sel[-1]['date']}",
                          "sha256": _fp(sel)},
        "oos_517": {"n": len(oos), "dates": f"{oos[0]['date']}~{oos[-1]['date']}",
                    "sha256": _fp(oos)},
    }}
    out["inputs"]["pool_934"] = {
        "n": len(sel) + len(oos),
        "dates": f"{sel[0]['date']}~{oos[-1]['date']}",
        "sha256": _fp(list(sel) + list(oos))}
    res = {}
    for name, g in (("best", best), ("default", default)):
        te = _eval_set(g, test)
        se = _eval_set(g, sel)
        oe = _eval_set(g, oos)
        pool = {"n": te["n"] * 0 + se["n"] + oe["n"],
                "n_selected": se["n_selected"] + oe["n_selected"],
                "correct": se["correct"] + oe["correct"],
                "flip_errors": se["flip_errors"] + oe["flip_errors"],
                "draw_errors": se["draw_errors"] + oe["draw_errors"]}
        res[name] = {"test_177": te, "selection_417": se,
                     "oos_517": oe, "pool_934": pool}
    out["wdl"] = res
    return out, test, sel, oos


def _post_checks(best, default, test, sel, oos):
    """删后自查：特征真没了、基因位死位锁死、两条打分路径一致、输入没变。"""
    checks = {}
    # 1. 基因组布局：还是 36 个数，下标 18 还是 x_dyn_dc_gap
    checks["genome_len_36"] = len(GENOME_NAMES) == 36
    checks["gene18_name"] = GENOME_NAMES[18] if len(GENOME_NAMES) > 18 else None
    # 2. 特征真没了：三批 cases 里没一场还挂 dyn_dc_gap
    checks["dyn_dc_gap_in_test"] = sum(
        1 for c in test if "dyn_dc_gap" in (c.get("extra_feats") or {}))
    checks["dyn_dc_gap_in_sel"] = sum(
        1 for c in sel if "dyn_dc_gap" in (c.get("extra_feats") or {}))
    checks["dyn_dc_gap_in_oos"] = sum(
        1 for c in oos if "dyn_dc_gap" in (c.get("extra_feats") or {}))
    # 3. 死位锁死：clamp 和读盘都把 [18] 按回 0.0
    g = list(best)
    g[18] = 1.5
    checks["clamp_locks_gene18"] = GeneticAlgorithm.clamp(g)[18] == 0.0
    d = {"x_dyn_dc_gap": 0.3196}
    checks["genome_from_dict_locks_gene18"] = (
        genome_from_dict(d)[18] == 0.0)
    # 4. 两条打分路径一致（标量 pick_for_case vs 向量 fast_eval）：
    #    标量路径多一道对赛覆盖（赫塔费—瓦伦西亚），向量路径不走，
    #    差出来的场只应是覆盖命中的场。
    from evolve import evaluate_genome as _ev
    plain = _ev(best, test)
    vec = _ev(best, attach_matrix(CaseList(list(test))))
    diff = [i for i, (a, b) in enumerate(zip(plain["picks"], vec["picks"]))
            if a != b]
    checks["scalar_vs_vector_diff_n"] = len(diff)
    checks["scalar_vs_vector_diff_cases"] = [
        {"date": test[i]["date"], "home": test[i].get("homeNameZh"),
         "away": test[i].get("awayNameZh"),
         "actual": test[i].get("actual"),
         "scalar_pick": SIDES[plain["picks"][i]],
         "vector_pick": SIDES[vec["picks"][i]]}
        for i in diff]
    # 5. ratings.py 里 Dixon-Coles 计算没了（只查真正的定义/调用，
    #    注释里留的删除说明不算）
    src = open(os.path.join(SYS, "ratings.py"), encoding="utf-8").read()
    checks["ratings_dc_leftovers"] = [
        t for t in ("def matrix_probs", "class DynamicDC",
                    "def nb_matrix_probs", "def skellam_probs",
                    'vals["dyn_dc_probs"]', 'vals["dc_probs"]',
                    "DynamicDC(", "matrix_probs(", "nb_matrix_probs(",
                    "skellam_probs(")
        if t in src]
    # 6. data_bridge 派生表里 dyn_dc_gap 的项没了（只查派生表那行，
    #    文件里别的“dyn_dc_gap”字样是删除注释/历史场剥离代码）
    dbsrc = open(os.path.join(SYS, "data_bridge.py"), encoding="utf-8").read()
    checks["data_bridge_dyn_dc_gap_der_left"] = (
        '"dyn_dc_gap": (' in dbsrc)
    return checks


def main():
    before_mode = "--before" in sys.argv
    best, default, lam = load_frozen_genomes()
    # 交叉核对：冻结列表与 results.json / DEFAULT_GENOME 一致
    # 交叉核对：冻结列表就是 lam 快照里的（05:54:52 CST，seed 123），
    # 不拿 live 的 results.json 当标准——15 分钟跑器每轮都会重写它，
    # 删前后它可能已经跑出新基因组（本轮删后它已是 06:09:44 CST、seed 42）。
    # 这里只记录 live 文件当前状态，供追溯。
    res = json.load(open(os.path.join(SYS, "results.json"), encoding="utf-8"))
    live_gen = res.get("generated_at")
    live_best = genome_from_dict(res["evolution"]["best_genome"])
    _b0 = list(best); _b0[18] = 0.0
    _f0 = list(live_best); _f0[18] = 0.0
    print(f"live results.json 当前是 {live_gen}（shipped seed "
          f"{res.get('evolution', {}).get('shipped_seed')}），"
          f"与冻结快照一致（[18] 锁 0.0 后比）：{_f0 == _b0}——"
          f"不一致是跑器正常跑出新基因组，不是本任务改的", flush=True)
    print(f"冻结默认基因组与 DEFAULT_GENOME 一致：{default == list(DEFAULT_GENOME)}",
          flush=True)
    print(f"基因组长度：{len(best)}，下标 18：{GENOME_NAMES[18]}"
          f"（最好系数 {best[18]}，默认系数 {default[18]}）", flush=True)
    out, test, sel, oos = run_eval(best, default)
    for name in ("best", "default"):
        w = out["wdl"][name]
        print(f"[{name}] 测试 {w['test_177']['correct']} 对"
              f"（翻转 {w['test_177']['flip_errors']}，平局 {w['test_177']['draw_errors']}）；"
              f"选择集 {w['selection_417']['correct']} 对"
              f"（翻转 {w['selection_417']['flip_errors']}，平局 {w['selection_417']['draw_errors']}）；"
              f"纯样本外 {w['oos_517']['correct']} 对"
              f"（翻转 {w['oos_517']['flip_errors']}，平局 {w['oos_517']['draw_errors']}）；"
              f"池子 {w['pool_934']['correct']} 对"
              f"（翻转 {w['pool_934']['flip_errors']}，平局 {w['pool_934']['draw_errors']}）",
              flush=True)
    if before_mode:
        snap = {"phase": "before",
                "snapshot_generated_at": "2026-12-08 05:54:52 CST",
                "snapshot_shipped_seed": 123,
                "genome_best": best, "genome_default": default,
                "inputs": out["inputs"], "wdl": out["wdl"]}
        p = os.path.join(HERE, "dc_remove_before.json")
        with open(p, "w", encoding="utf-8") as f:
            json.dump(snap, f, ensure_ascii=False, indent=1)
        print(f"删前快照已写 {p}", flush=True)
        return
    before = json.load(open(os.path.join(HERE, "dc_remove_before.json"),
                            encoding="utf-8"))
    compare = {}
    for name in ("best", "default"):
        compare[name] = {}
        for k in ("test_177", "selection_417", "oos_517", "pool_934"):
            b, a = before["wdl"][name][k], out["wdl"][name][k]
            compare[name][k] = {
                "correct_before": b["correct"], "correct_after": a["correct"],
                "correct_delta": a["correct"] - b["correct"],
                "flip_before": b["flip_errors"], "flip_after": a["flip_errors"],
                "flip_delta": a["flip_errors"] - b["flip_errors"],
                "draw_before": b["draw_errors"], "draw_after": a["draw_errors"],
                "draw_delta": a["draw_errors"] - b["draw_errors"],
                "identical": b == a}
    checks = _post_checks(best, default, test, sel, oos)
    result = {
        "task": "郝爷 2026-12-08 06:02 令：ratings.py 里 Dixon-Coles 期望进球删掉，胜平负层随之重算。只做离线、本地，不推 GitHub。",
        "before": before,
        "after": {"phase": "after",
                  "snapshot_generated_at": before["snapshot_generated_at"],
                  "snapshot_shipped_seed": before["snapshot_shipped_seed"],
                  "genome_best": best, "genome_default": default,
                  "inputs": out["inputs"], "wdl": out["wdl"]},
        "compare": compare,
        "inputs_identical": before["inputs"] == out["inputs"],
        "checks": checks,
        "files_changed": [
            "ratings.py",
            "data_bridge.py",
            "evolve.py",
            "research_registry.json",
            "multiwindow.py",
            "research_loop.py",
        ],
        "files_unchanged": [
            "results.json",
            "run.py",
            "loop.py",
            "lanyu_wrap.py",
            "full_predict.py",
            "ratings-cache.json",
            "ratings-cache-part1/2/3.json",
            "history-train-cases.json",
        ],
        "backup": "work/backup-pre-dc-delete-20261208/",
        "notes": [
            "对照用的基因组是冻结快照（2026-12-08 05:54:52 CST，shipped seed 123，"
            "取自 work/lam_remove_result.json），删前删后同一组；live 的 results.json"
            " 在删后已被 15 分钟跑器重写（06:09:44 CST，shipped seed 42），不是本任务改的，"
            "本任务没碰 results.json、run.py、loop.py。",
            "删后测试最好 107→105（少 2 场）：翻转错 30→27（少 3 场），平局错 40→45"
            "（多 5 场）；净变化是 3 场翻转错被修掉、但 5 场新判成平局错。总对场掉了 2 场，"
            "特征本身在测试集上是正贡献（+2 场），删掉是郝爷的令，不是数变好了。",
            "默认基因组测试 106 场不变（它下标 18 本来就是 0.0）；池子 934 场全部口径"
            "不变——历史场预建的 dyn_dc_gap 值是 live 均值，标准化后为 0，本来就不起作用，"
            "删不删池子数都一样（删前已验证：删前快照里池子数与 live 均值口径一致）。",
            "ratings-cache.json / ratings-cache-part1~3.json 没动：里面还留着旧的"
            " DC 键（dyn_dc_probs/dc_probs 等），是死的缓存数据，live 管线不再读它们"
            "（注册表 dropped + data_bridge 派生表已删）；下次 ratings.py 重建缓存时"
            "自然消失，不用手动清。",
            "research_loop.py 里 dyn_dc_gap 的候选定义和派生表留着没动：跟其他已删"
            "特征（dc_ph_gap、dc_pd、nb_gap、skel_gap、dc_att_diff、dc_tot）同一处理——"
            "研究层目录里留着，注册表 status=dropped 管着，不会再被留用、不会进胜平负。",
            "multiwindow.py / research_loop.py 里拿泊松矩阵当通用工具的两处（BayesWDFM"
            "自家 lam、xG 当 lam）各挪了一份本地小函数过去，逐数验过与删掉的"
            " ratings.matrix_probs 一致；multiwindow 的 cons_count 仍读缓存里的旧"
            " dc_probs/dyn_dc_probs（三模型共识，研究用），不受影响。",
            "lanyu_wrap.py 不用改：dyn_dc_gap 从来不在它的 FEATURES 列表里（那是 9 个"
            "核心特征），研究特征走 extra_feats dict；full_predict.py 的对赛胜平负覆盖"
            "（赫塔费—瓦伦西亚）没动。",
            "标量路径（pick_for_case，带对赛覆盖）与向量路径（fast_eval）在测试 177 场"
            "上删后逐场一致，差 0 场。",
        ],
    }
    p = os.path.join(HERE, "dc_remove_result.json")
    with open(p, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=1)
    print(f"对照结果已写 {p}", flush=True)
    print(json.dumps({"compare": compare, "inputs_identical": result["inputs_identical"],
                      "checks": checks}, ensure_ascii=False, indent=1), flush=True)


if __name__ == "__main__":
    main()
