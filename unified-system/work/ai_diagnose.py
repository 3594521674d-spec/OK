"""AI 逐场诊断驱动（第一件 a）。

放在 OK 库 unified-system/work/ai_diagnose.py，Actions 里跑。
只读模型、不改基因、不改面板、不推 GitHub。

干的事：
  1. 拿最好基因组跑测试集，挑出诊断目标：猜错的场 + 猜对但给实际结果
     的数 < 0.40 的场（郝爷 2026-12-07 06:12 定的“差太多”标准）。
  2. 把每场的因子、预测三数、实际比分发给 AI 模型，让它逐场指哪个信号
     推错了、该怎么改。AI 的判断必须落到结构化 verdict（罪魁信号 +
     改法），只说空话（比如“强队输球”）的 verdict 直接判无效。
  3. 汇总罪魁信号；离线测按 AI 的诊断改完之后对了多少场：
     (1) 逐场改：只在被诊断的那几场上按 verdict 改，看翻对几场（诊断，
         不是通用规则）；(2) 聚合规则：罪魁最多的那个（信号，方向）做成
         一条赛前规则，全测试集重算，报场数。
  4. 结果写 work/ai_diagnose_result.json，控制台只报场数。

用法：
  cd unified-system && python3 work/ai_diagnose.py [--limit N] [--mock-verdicts FILE]
  --mock-verdicts：不用调 AI，用给定的 verdict 文件跑 3、4 步（网关挂了时
  验通路用，文件名必须带 mock，免得假数混进真结果）。

网关挂了时：写 status=gateway_down 的结果文件，退出 1，不硬编诊断。
"""
import copy
import json
import os
import sys
import time

_HERE = os.path.dirname(os.path.abspath(__file__))
_SYS = os.path.dirname(_HERE)
if _SYS not in sys.path:
    sys.path.insert(0, _SYS)

from ai_model import call_ai, check_gateway, GatewayError  # noqa: E402
from data_bridge import load_cases, test_cases  # noqa: E402
from evolve import (FEATURE_NAMES, GENOME_NAMES, clear_prob_cache,  # noqa: E402
                    evaluate_genome, genome_from_dict)

SIDES = ["H", "D", "A"]
SIDE_ZH = ["主胜", "平局", "客胜"]
FAR_OFF = 0.40  # 猜对但给实际结果的数 < 0.40 算“差太多”
BATCH = int(os.environ.get("AI_DIAG_BATCH", "4"))
RESULT_PATH = os.path.join(_HERE, "ai_diagnose_result.json")

EFFECTS = ["overrated_home", "overrated_away", "overrated_draw",
           "underrated_home", "underrated_away", "underrated_draw"]

FEATURE_MEANING = {
    "elo_diff_c": "队伍实力分差（主减客，正数主队强）",
    "elo_chg_diff": "实力分近期变化差（主减客）",
    "pi_gd": "Pi 评分净胜球差（主减客）",
    "att_diff": "进攻差（主减客，正数主队进攻强）",
    "def_diff": "防守差（主减客）",
    "g_att_diff": "进球减失球差（主减客）",
    "sp_diff": "射门相关差（主减客）",
    "bc_diff": "控球相关差（主减客）",
    "simH_pts_diff": "同档对手主场积分差（主减客）",
    "simH_gd_diff": "同档对手主场净胜球差（主减客）",
    "adj_xg_diff": "修正后预期进球差（主减客）",
    "home_adv_diff": "主场优势差",
    "elo_conf_diff": "实力信心差",
    "dyn_dc_gap": "动态 Dixon-Coles 差",
    "common_gd_diff": "共同对手净胜球差（主减客）",
    "commonHA_pts_diff": "共同对手主客积分差（主减客）",
    "commonHA_gd_diff": "共同对手主客净胜球差（主减客）",
    "gaH2_diff": "下半场进球差（主减客）",
    "lineup_diff": "缺主力差（客队缺人数减主队缺人数，正数利主）",
    "redcard_diff": "红牌率差（客队减主队，正数利主）",
    "value_diff": "首发身价对数比（主减客，正数主队身价高）",
}

SYSTEM_PROMPT = (
    "你是足球预测模型的诊断员。只根据给定的赛前数据说话，不许编比赛过程，"
    "不许说“强队输球”“冷门”“运气”这种空话。每场必须指认一个具体的信号"
    "（只能从给定的信号名里选），并给出能落地的改法。只输出 JSON 数组，"
    "不要输出其他文字。"
)


def _fmt(v):
    try:
        return round(float(v), 3)
    except Exception:
        return v


def build_targets(genome):
    """返回 (targets, baseline)：baseline 是最好基因组在测试集的场数。"""
    cases = load_cases()
    tests = test_cases(cases)
    res = evaluate_genome(genome, tests)
    baseline = {"selected": res["n_selected"], "correct": res["correct"],
                "n": len(tests)}
    targets = []
    for case, pick, info in zip(tests, res["picks"], res["infos"]):
        if pick is None:
            continue
        actual = case["actual"]
        actual_i = SIDES.index(actual)
        floored = info["floored"]
        if SIDES[pick] != actual:
            kind = "wrong"
        elif floored[actual_i] < FAR_OFF:
            kind = "far_off"
        else:
            continue
        extra = dict(case.get("extra_feats") or {})
        targets.append({
            "idx": case["idx"], "kind": kind,
            "date": case["date"], "league": case["league"],
            "home": case.get("homeNameZh") or case["homeName"],
            "away": case.get("awayNameZh") or case["awayName"],
            "score": "%s-%s" % (case["homeGoals"], case["awayGoals"]),
            "actual": actual, "actual_zh": SIDE_ZH[actual_i],
            "pick": SIDES[pick], "pick_zh": SIDE_ZH[pick],
            "probs": [_fmt(v) for v in floored],
            "raw": [_fmt(v) for v in info["raw"]],
            "draw_rule": bool(info.get("draw_rule")),
            "features": {name: _fmt(v) for name, v in
                         zip(FEATURE_NAMES, case["features"])},
            "extra": {k: _fmt(v) for k, v in sorted(extra.items())},
            "odds": case.get("odds"),
        })
    allowed = list(FEATURE_NAMES)
    for t in targets:
        for k in t["extra"]:
            if k not in allowed:
                allowed.append(k)
    return targets, baseline, allowed, tests


def build_prompt(batch, allowed):
    lines = [
        "下面 %d 场比赛，模型猜错了边，或者猜对了边但给实际结果的概率低于 0.40。"
        "每场数据：日期、联赛、比分（实际）、模型预测三数 [主胜，平局，客胜]、"
        "模型选边、10 个基础信号、附加信号。所有信号都是主队减客队的差值，"
        "正数表示主队占优。只根据这些赛前信号诊断。" % len(batch),
        "信号说明：" + "；".join(
            "%s：%s" % (n, FEATURE_MEANING.get(n, "附加信号（主减客差值）"))
            for n in allowed),
        "每场输出一个对象：{\"idx\": 场次编号, \"culprit\": \"罪魁信号名（只能从上面"
        "的信号名里选）\", \"effect\": \"overrated_home | overrated_away | "
        "overrated_draw | underrated_home | underrated_away | underrated_draw"
        "（该信号把哪边捧高了、或把哪边压低了）\", \"fix\": {\"type\": \"damp\" "
        "或 \"boost\", \"feature\": \"要改的信号名（一般就是 culprit）\", "
        "\"factor\": 数字}, \"reason\": \"一句话，说清这个信号怎么把边带偏了\"}。"
        "effect 是 overrated 时 fix.type 必须是 damp 且 0 < factor < 1；"
        "effect 是 underrated 时 fix.type 必须是 boost 且 1 < factor <= 2。"
        "只输出 JSON 数组，不要输出其他文字。",
    ]
    for t in batch:
        lines.append(json.dumps(t, ensure_ascii=False))
    return "\n".join(lines)


def parse_verdicts(text, want_idx):
    """解析 AI 返回的 JSON 数组；返回 (valid, invalid_reasons)。"""
    try:
        start = text.index("[")
        end = text.rindex("]") + 1
        arr = json.loads(text[start:end])
    except Exception as e:
        return [], ["AI 返回的不是 JSON 数组：%s" % str(e)[:200]]
    valid, invalid = [], []
    for v in arr if isinstance(arr, list) else []:
        try:
            idx = int(v["idx"])
            culprit = str(v["culprit"])
            effect = str(v["effect"])
            fix = v["fix"]
            ftype = str(fix["type"])
            feature = str(fix["feature"])
            factor = float(fix["factor"])
            reason = str(v.get("reason", ""))[:200]
        except Exception as e:
            invalid.append("verdict 缺字段：%s" % str(e)[:150])
            continue
        if idx not in want_idx:
            invalid.append("verdict idx %s 不在诊断目标里" % idx)
            continue
        if effect not in EFFECTS:
            invalid.append("idx %s effect 非法：%s" % (idx, effect))
            continue
        if ftype == "damp" and not (0 < factor < 1):
            invalid.append("idx %s damp 的 factor 必须在 0 和 1 之间" % idx)
            continue
        if ftype == "boost" and not (1 < factor <= 2):
            invalid.append("idx %s boost 的 factor 必须在 1 和 2 之间" % idx)
            continue
        if ftype not in ("damp", "boost"):
            invalid.append("idx %s fix.type 非法：%s" % (idx, ftype))
            continue
        if effect.startswith("overrated") and ftype != "damp":
            invalid.append("idx %s overrated 必须配 damp" % idx)
            continue
        if effect.startswith("underrated") and ftype != "boost":
            invalid.append("idx %s underrated 必须配 boost" % idx)
            continue
        valid.append({"idx": idx, "culprit": culprit, "effect": effect,
                      "fix": {"type": ftype, "feature": feature,
                              "factor": factor},
                      "reason": reason})
    return valid, invalid


def feature_value(case, name):
    """取一个信号在一场 case 里的原始值；返回 (place, pos, value)。
    place 是 'base'（features 列表）或 'extra'（extra_feats）。"""
    if name in FEATURE_NAMES:
        return "base", FEATURE_NAMES.index(name), float(
            case["features"][FEATURE_NAMES.index(name)])
    extra = case.get("extra_feats") or {}
    if name in extra:
        return "extra", name, float(extra[name])
    return None, None, None


def apply_fix_to_case(case, fix, effect):
    """按一条 verdict 的 fix 改一场 case 的信号值（改副本，不动原数据）。

    方向条件：overrated_home / underrated_home 只在信号值 > 0（利主）时改；
    overrated_away / underrated_away 只在信号值 < 0（利客）时改；
    平局方向没有信号方向可依，返回 None（不改）。
    """
    if effect in ("overrated_draw", "underrated_draw"):
        return None
    place, pos, val = feature_value(case, fix["feature"])
    if place is None:
        return None
    if effect in ("overrated_home", "underrated_home") and val <= 0:
        return None
    if effect in ("overrated_away", "underrated_away") and val >= 0:
        return None
    new = copy.deepcopy(case)
    if place == "base":
        feats = list(new["features"])
        feats[pos] = feats[pos] * fix["factor"]
        new["features"] = feats
    else:
        new["extra_feats"] = dict(new.get("extra_feats") or {})
        new["extra_feats"][pos] = new["extra_feats"][pos] * fix["factor"]
    return new


def score_cases(genome, cases):
    clear_prob_cache()
    res = evaluate_genome(genome, cases)
    return res["n_selected"], res["correct"]


def main():
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--mock-verdicts", default="")
    args = ap.parse_args()

    t0 = time.time()
    result = {"status": "ok", "generated_at": time.strftime("%Y-%m-%d %H:%M:%S")}
    # 最好基因组：直接读 results.json（run.py 每次写，线上就是它）。
    with open(os.path.join(_SYS, "results.json"), encoding="utf-8") as f:
        res_json = json.load(f)
    genome = genome_from_dict(res_json["evolution"]["best_genome"])
    targets, baseline, allowed, tests = build_targets(genome)
    if args.limit:
        targets = targets[:args.limit]
    result["baseline_test"] = baseline
    result["targets"] = {
        "n_wrong": sum(1 for t in targets if t["kind"] == "wrong"),
        "n_far_off": sum(1 for t in targets if t["kind"] == "far_off"),
        "n_total": len(targets),
    }
    result["allowed_features"] = allowed

    verdicts, invalid_reasons = [], []
    if args.mock_verdicts:
        if "mock" not in os.path.basename(args.mock_verdicts).lower():
            print("mock 文件名必须带 mock，免得假数混进真结果")
            return 2
        with open(args.mock_verdicts, encoding="utf-8") as f:
            mock = json.load(f)
        verdicts, invalid_reasons = parse_verdicts(
            json.dumps(mock, ensure_ascii=False),
            {t["idx"] for t in targets})
        result["mock"] = True
    else:
        gw = check_gateway()
        result["gateway"] = gw
        if not gw.get("ok"):
            result["status"] = "gateway_down"
            result["targets_detail"] = targets
            _write(result)
            print("网关不通，诊断没跑。%s" % gw.get("error", "")[:300])
            return 1
        want_idx = {t["idx"] for t in targets}
        for i in range(0, len(targets), BATCH):
            batch = targets[i:i + BATCH]
            prompt = build_prompt(batch, allowed)
            try:
                text = call_ai(
                    [{"role": "system", "content": SYSTEM_PROMPT},
                     {"role": "user", "content": prompt}],
                    max_tokens=4000)
            except GatewayError as e:
                result["status"] = "gateway_down"
                result["gateway"] = {"ok": False, "error": str(e)[:800]}
                result["targets_detail"] = targets
                _write(result)
                print("调到一半网关断了：%s" % str(e)[:300])
                return 1
            v, bad = parse_verdicts(text, want_idx)
            verdicts.extend(v)
            invalid_reasons.extend(bad)
            print("batch %d/%d：有效 %d，无效 %d" % (
                i // BATCH + 1, (len(targets) + BATCH - 1) // BATCH,
                len(v), len(bad)))
            time.sleep(2)
    result["verdicts"] = verdicts
    result["verdict_stats"] = {"valid": len(verdicts),
                               "invalid": len(invalid_reasons),
                               "invalid_reasons": invalid_reasons[:20]}
    if not verdicts:
        result["status"] = "no_usable_verdicts"
        _write(result)
        print("AI 没给能用的诊断（有效 0 条），不往下测。")
        return 1

    # 汇总罪魁
    agg = {}
    for v in verdicts:
        key = (v["culprit"], v["effect"])
        agg[key] = agg.get(key, 0) + 1
    result["culprit_agg"] = [
        {"feature": k[0], "effect": k[1], "count": c}
        for k, c in sorted(agg.items(), key=lambda x: -x[1])
    ]

    # (1) 逐场改：只在被诊断的错场上按 verdict 改，看翻对几场（诊断用）
    by_idx = {c["idx"]: c for c in tests}
    flipped = 0
    checked = 0
    for v in verdicts:
        c = by_idx.get(v["idx"])
        if c is None or c["actual"] not in ("H", "D", "A"):
            continue
        # 只测原来猜错的场（far_off 的场本来就对，翻对不算）
        tgt = next((t for t in targets if t["idx"] == v["idx"]), None)
        if tgt is None or tgt["kind"] != "wrong":
            continue
        new = apply_fix_to_case(c, v["fix"], v["effect"])
        if new is None:
            continue
        checked += 1
        clear_prob_cache()
        from evolve import pick_for_case
        pick, _info = pick_for_case(new, genome)
        if pick is not None and SIDES[pick] == c["actual"]:
            flipped += 1
    result["per_match_fix"] = {"n_diagnosed_wrong": checked,
                               "flipped": flipped}

    # (2) 聚合规则：罪魁最多的（信号，方向）做成一条赛前规则，全测试集重算
    rule_test = {"rule": None, "touched": 0,
                 "test_before": baseline["correct"], "test_after": None}
    if result["culprit_agg"]:
        top = result["culprit_agg"][0]
        if top["count"] >= 3 and top["effect"] not in (
                "overrated_draw", "underrated_draw"):
            # 取该（信号，方向）下出现最多的 factor
            factors = [v["fix"]["factor"] for v in verdicts
                       if v["culprit"] == top["feature"]
                       and v["effect"] == top["effect"]]
            factor = sorted(factors)[len(factors) // 2] if factors else 0.5
            ftype = "damp" if top["effect"].startswith("overrated") else "boost"
            rule = {"feature": top["feature"], "effect": top["effect"],
                    "type": ftype, "factor": factor,
                    "support": top["count"]}
            rule_test["rule"] = rule
            new_tests = []
            touched = 0
            for c in tests:
                new = apply_fix_to_case(
                    c, {"type": ftype, "feature": top["feature"],
                        "factor": factor}, top["effect"])
                if new is None:
                    new_tests.append(c)
                else:
                    touched += 1
                    new_tests.append(new)
            _sel, after = score_cases(genome, new_tests)
            rule_test["touched"] = touched
            rule_test["test_after"] = after
    result["rule_test"] = rule_test
    result["elapsed_sec"] = round(time.time() - t0, 1)
    _write(result)
    print("诊断目标 %d 场（错 %d，差太多 %d）；有效 verdict %d 条；"
          "逐场改翻对 %d/%d；聚合规则 %s，测试 %s -> %s。" % (
              len(targets), result["targets"]["n_wrong"],
              result["targets"]["n_far_off"], len(verdicts),
              flipped, checked,
              json.dumps(rule_test["rule"], ensure_ascii=False),
              baseline["correct"], rule_test["test_after"]))
    return 0


def _write(result):
    with open(RESULT_PATH, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    sys.exit(main())
