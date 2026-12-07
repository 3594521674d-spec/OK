"""Brier 目标进化实验（2026-12-06，郝爷定的新目标，先实验、不动线上）

目标：进化不要再按“对了多少场”选基因组，改按“概率离赛果多近”自动调参。

Brier 定义（按任务）：
  每场取整形后概率 [主胜, 平局, 客胜]（apply_floors 之后、系统真正输出的数），
  实际结果做成 one-hot（赢/平/输里一个是 1、其余是 0），
  每场 Brier = 三项 (p - y)^2 的平均；整批 Brier = 所有场的平均。越小越好。
  均匀 1/3 预测的 Brier 是 0.2222（参考线）；范围 0~0.667。
  log-loss 当参考：-mean(log(p_实际结果))，p 截到 1e-9。

关键设计（实验决定，写在这里）：
  - Brier 算在全部场上（训练 2183 / 测试 177），不只算选中的场。
    只算选中的场会被 GA 钻空子（只挑容易的场）；算全部场就没得躲。
  - 因此 C 阈值、gap 这两个“选场基因”在 Brier 目标下没有选择压力，
    会随机漂；这是 Brier 目标的固有特性，实验里如实报出来。
  - 适应度 = -训练集平均 Brier（GA 是最大化适应度），不加选场惩罚。
  - GA 设置跟线上 run.py 完全一致：pop 20、10 代、seed 42，
    种子 = 默认基因组 + 研究种子 + 线上最好基因组（保证不比线上差）。

不动的东西：evolve.py、run.py、loop.py、results.json、面板、parlays.json、
predictions-window.json、蓝鱼模型和面板、SETS、下限基因范围、数据。
只写一个新结果文件 brier-experiment-20261206.json，不推 GitHub，不真下单。
"""

import json
import math
import os
import sys
import time

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from evolve import (DEFAULT_GENOME, GENOME_NAMES, GeneticAlgorithm,  # noqa: E402
                    evaluate_genome, genome_from_dict,
                    research_seed_genome, using_real_scorer)

SIDES = ("H", "D", "A")


def batch_metrics(genome, cases):
    """一个基因组在一批 cases 上的全部指标。

    返回：brier（整形后概率，三项平方差平均，再对场平均）、
    logloss（参考）、correct/selected（按老口径，选中的场里对的场）、
    mean_p_actual（整形后概率分给实际结果的那一项的平均——
    概率离赛果有多近的直观数）、n（有 actual 的场数）。
    """
    res = evaluate_genome(genome, cases)
    n = 0
    brier_sum = 0.0
    ll_sum = 0.0
    p_actual_sum = 0.0
    for case, info in zip(cases, res["infos"]):
        actual = case.get("actual")
        if actual not in SIDES:
            continue
        p = info["floored"]
        y = [1.0 if SIDES[i] == actual else 0.0 for i in range(3)]
        brier_sum += sum((p[i] - y[i]) ** 2 for i in range(3)) / 3.0
        pa = max(p[SIDES.index(actual)], 1e-9)
        ll_sum += -math.log(pa)
        p_actual_sum += p[SIDES.index(actual)]
        n += 1
    return {
        "n": n,
        "brier": brier_sum / n if n else None,
        "logloss": ll_sum / n if n else None,
        "mean_p_actual": p_actual_sum / n if n else None,
        "selected": res["n_selected"],
        "correct": res["correct"],
    }


class BrierGA(GeneticAlgorithm):
    """只换适应度：训练集平均 Brier 越小越好（适应度取负号）。

    其余算子（锦标赛选择、单点交叉、变异、精英保留 2 个）跟线上 GA 一样。
    """

    def fitness(self, genome, train_cases, test_cases=None):
        genome = self.clamp(genome)
        m = batch_metrics(genome, train_cases)
        return -m["brier"]


def main():
    t0 = time.time()
    print(f"打分={'lanyu_wrap 真打分' if using_real_scorer() else '占位打分！！'}")
    from evolve import load_cases
    train, test = load_cases()
    print(f"数据：训练 {len(train)} / 测试 {len(test)}")

    # 1. 基线：线上最好基因组 + 默认基因组
    results = json.load(open(os.path.join(_HERE, "results.json"), encoding="utf-8"))
    current_best = genome_from_dict(results["evolution"]["best_genome"])
    print(f"线上最好基因组训练 fitness={results['evolution']['best_fitness_train']}，"
          f"测试选 {results['evolution']['test']['selected']} 场"
          f"对 {results['evolution']['test']['correct']} 场")

    base_cur_tr = batch_metrics(current_best, train)
    base_cur_te = batch_metrics(current_best, test)
    base_def_tr = batch_metrics(DEFAULT_GENOME, train)
    base_def_te = batch_metrics(DEFAULT_GENOME, test)
    print("基线（线上最好基因组）：")
    print(f"  训练 Brier={base_cur_tr['brier']:.5f} logloss={base_cur_tr['logloss']:.5f} "
          f"mean_p_actual={base_cur_tr['mean_p_actual']:.4f} "
          f"选 {base_cur_tr['selected']} 场对 {base_cur_tr['correct']} 场")
    print(f"  测试 Brier={base_cur_te['brier']:.5f} logloss={base_cur_te['logloss']:.5f} "
          f"mean_p_actual={base_cur_te['mean_p_actual']:.4f} "
          f"选 {base_cur_te['selected']} 场对 {base_cur_te['correct']} 场")
    print("基线（默认基因组）：")
    print(f"  训练 Brier={base_def_tr['brier']:.5f} logloss={base_def_tr['logloss']:.5f} "
          f"mean_p_actual={base_def_tr['mean_p_actual']:.4f} "
          f"选 {base_def_tr['selected']} 场对 {base_def_tr['correct']} 场")
    print(f"  测试 Brier={base_def_te['brier']:.5f} logloss={base_def_te['logloss']:.5f} "
          f"mean_p_actual={base_def_te['mean_p_actual']:.4f} "
          f"选 {base_def_te['selected']} 场对 {base_def_te['correct']} 场")

    # 2. Brier 目标跑一轮 GA（设置跟 run.py 一致）
    ga = BrierGA(pop_size=20, generations=10, seed=42)
    init = [list(DEFAULT_GENOME)]
    try:
        seed_g = research_seed_genome()
        if seed_g != list(DEFAULT_GENOME):
            init.append(seed_g)
    except Exception:
        pass
    init.append(list(current_best))
    best, history = ga.run(train, init_pop=init)
    print(f"Brier-GA 10 代跑完：history(每代最好 -Brier)={[round(h, 5) for h in history]}")

    brier_tr = batch_metrics(best, train)
    brier_te = batch_metrics(best, test)
    print("Brier 最好基因组：")
    print(f"  训练 Brier={brier_tr['brier']:.5f} logloss={brier_tr['logloss']:.5f} "
          f"mean_p_actual={brier_tr['mean_p_actual']:.4f} "
          f"选 {brier_tr['selected']} 场对 {brier_tr['correct']} 场")
    print(f"  测试 Brier={brier_te['brier']:.5f} logloss={brier_te['logloss']:.5f} "
          f"mean_p_actual={brier_te['mean_p_actual']:.4f} "
          f"选 {brier_te['selected']} 场对 {brier_te['correct']} 场")
    print(f"  基因组：{dict(zip(GENOME_NAMES, [round(v, 4) for v in best]))}")

    out = {
        "version": "brier-experiment-20261206",
        "generated_at": time.strftime("%Y-%m-%d %H:%M:%S",
                                      time.localtime(time.time() + 8 * 3600)) + " CST",
        "brier_definition": "per-match mean over 3 classes of (p-y)^2 on floored probs, "
                            "then mean over matches; uniform 1/3 forecast = 0.2222; "
                            "computed over ALL cases (not only selected)",
        "ga": {"pop_size": 20, "generations": 10, "seed": 42,
               "fitness": "-train mean Brier",
               "history_neg_brier": history},
        "baseline_current_best": {
            "genome": dict(zip(GENOME_NAMES, [round(v, 4) for v in current_best])),
            "train": base_cur_tr, "test": base_cur_te},
        "baseline_default": {
            "genome": dict(zip(GENOME_NAMES, DEFAULT_GENOME)),
            "train": base_def_tr, "test": base_def_te},
        "brier_best": {
            "genome": dict(zip(GENOME_NAMES, [round(v, 4) for v in best])),
            "train": brier_tr, "test": brier_te},
        "elapsed_sec": round(time.time() - t0, 1),
    }
    out_path = os.path.join(_HERE, "brier-experiment-20261206.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print(f"写出 {out_path}，用时 {time.time() - t0:.1f} 秒")
    return out


if __name__ == "__main__":
    main()
