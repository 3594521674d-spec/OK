"""平局规则评判补充（2026-12-06，郝爷刚定）：

规则：整形后三个数（主胜、平局、客胜）两两之差都在 5% 以内就算平局，
即 max - min < 0.05 就判平局。判对平局算对。之前“主客差距小于 5%”
的说法以这条为准。

评判方式（两种顺序都算，如实报）：
  A. 规则优先：先判是不是平局规则场（max-min < 0.05）→ 是就选平局，
     不受 gap 跳过影响；不是再按老流程（C 池、gap 跳过、argmax）。
     这是郝爷的意思：咬得紧的场改判平局，而不是跳过。
  B. 老流程优先：先按老流程选场（C 池、gap 跳过），只在选中的场里
     把 argmax 换成平局规则。用来说明 gap 跳过会不会把规则场吃掉。

算的数：每个基因组（线上最好、Brier 最好、默认）在训练/测试上，
按规则预测的平局场数、其中猜对的平局场数、按规则后的总对场数。
只写新文件 draw-rule-20261206.json，不动线上任何东西。
"""

import json
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from evolve import (DEFAULT_GENOME, GENOME_NAMES, evaluate_genome,  # noqa: E402
                    genome_from_dict, load_cases, pick_for_case)

SIDES = ("H", "D", "A")
DRAW_RULE = 0.05  # max - min < 0.05 判平局


def is_draw_rule(floored):
    """三个数最大值减最小值小于 5% → 判平局。"""
    return max(floored) - min(floored) < DRAW_RULE


def eval_with_draw_rule(genome, cases, variant):
    """按平局规则评判一批 cases。

    variant A：规则优先（规则场不受 gap 跳过影响，只受 C 池限制）。
    variant B：老流程优先（先 C 池、gap 跳过，选中场里再用规则改 pick）。
    返回：预测平局场数、猜对平局场数、总选场、总对场、实际平局场数。
    """
    n_pred_draw = n_correct_draw = 0
    n_selected = n_correct = 0
    n_actual_draw = 0
    for case in cases:
        actual = case.get("actual")
        if actual not in SIDES:
            continue
        if actual == "D":
            n_actual_draw += 1
        pick, info = pick_for_case(case, genome)
        floored = info["floored"]
        rule_draw = is_draw_rule(floored)
        if variant == "A":
            # C 池外照样跳过；规则场直接选平局；其余按老流程。
            if info["rawD"] >= genome[0]:
                continue
            if rule_draw:
                pick = 1
            elif pick is None:
                continue
        else:  # variant B
            if pick is None:
                continue
            if rule_draw:
                pick = 1
        n_selected += 1
        if pick == 1:
            n_pred_draw += 1
        if SIDES[pick] == actual:
            n_correct += 1
            if pick == 1:
                n_correct_draw += 1
    return {
        "pred_draw": n_pred_draw,
        "correct_draw": n_correct_draw,
        "selected": n_selected,
        "correct": n_correct,
        "actual_draw": n_actual_draw,
    }


def main():
    train, test = load_cases()
    print(f"数据：训练 {len(train)} / 测试 {len(test)}")
    exp = json.load(open(os.path.join(_HERE, "brier-experiment-20261206.json"),
                         encoding="utf-8"))
    results = json.load(open(os.path.join(_HERE, "results.json"), encoding="utf-8"))
    current_best = genome_from_dict(results["evolution"]["best_genome"])
    brier_best = [exp["brier_best"]["genome"][name] for name in GENOME_NAMES]

    genomes = {
        "current_best": current_best,
        "brier_best": brier_best,
        "default": list(DEFAULT_GENOME),
    }
    out = {"rule": "max(floored) - min(floored) < 0.05 -> pick D",
           "genomes": {}}
    for name, g in genomes.items():
        # 老口径对照（argmax，不用平局规则）
        base_tr = evaluate_genome(g, train)
        base_te = evaluate_genome(g, test)
        row = {
            "old_rule": {
                "train": {"selected": base_tr["n_selected"], "correct": base_tr["correct"]},
                "test": {"selected": base_te["n_selected"], "correct": base_te["correct"]},
            }
        }
        for variant in ("A", "B"):
            row[f"draw_rule_{variant}"] = {
                "train": eval_with_draw_rule(g, train, variant),
                "test": eval_with_draw_rule(g, test, variant),
            }
        out["genomes"][name] = row
        print(f"== {name} ==")
        print(f"  老口径：训练选 {base_tr['n_selected']} 对 {base_tr['correct']}；"
              f"测试选 {base_te['n_selected']} 对 {base_te['correct']}")
        for variant in ("A", "B"):
            d = row[f"draw_rule_{variant}"]
            print(f"  平局规则{variant}：训练预测平局 {d['train']['pred_draw']} 场、"
                  f"猜对平局 {d['train']['correct_draw']} 场（实际平局 "
                  f"{d['train']['actual_draw']} 场），总对 {d['train']['correct']} 场；"
                  f"测试预测平局 {d['test']['pred_draw']} 场、"
                  f"猜对平局 {d['test']['correct_draw']} 场（实际平局 "
                  f"{d['test']['actual_draw']} 场），总对 {d['test']['correct']} 场")

    out_path = os.path.join(_HERE, "draw-rule-20261206.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print(f"写出 {out_path}")


if __name__ == "__main__":
    main()
