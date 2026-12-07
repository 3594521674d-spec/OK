"""pymoo NSGA-II 多目标进化（研究层 evo 候选 nsga2 的子进程）。

用 venv python 跑（有 pymoo 的那个）。
目标（都取负变最小化）：训练集对场数越多越好、选场数越多越好。
预算与对照 GA 相同：种群 20，5 代。跑完取训练对场数最多的解，
报它在测试集上对几场。
输出行：NSGA2_BEST_TEST=<int>
"""

import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import numpy as np

from research_loop import load_cases, split_cases


def main():
    from pymoo.algorithms.moo.nsga2 import NSGA2
    from pymoo.core.problem import Problem
    from pymoo.optimize import minimize

    from evolve import (DEFAULT_GENOME, GENOME_BOUNDS, GeneticAlgorithm,
                        evaluate_genome)

    cases = load_cases()
    train, test = split_cases(cases)
    bounds = np.array(GENOME_BOUNDS, dtype=float)
    xl, xu = bounds[:, 0], bounds[:, 1]
    n_var = len(GENOME_BOUNDS)
    n_extra = max(0, n_var - len(DEFAULT_GENOME))
    init = np.array(list(DEFAULT_GENOME) + [0.0] * n_extra, dtype=float)

    class EvoProblem(Problem):
        def __init__(self):
            super().__init__(n_var=n_var, n_obj=2, n_constr=0,
                             xl=xl, xu=xu)

        def _evaluate(self, X, out, *args, **kwargs):
            F = np.zeros((X.shape[0], 2))
            for i, g in enumerate(X):
                res = evaluate_genome([float(v) for v in g], train)
                F[i, 0] = -res["correct"]
                F[i, 1] = -res["n_selected"]
            out["F"] = F

    # 初始种群：默认基因组 + 随机
    rng = np.random.default_rng(42)
    X0 = rng.uniform(xl, xu, size=(19, n_var))
    X0[0] = init
    algorithm = NSGA2(pop_size=20, sampling=X0)
    res = minimize(EvoProblem(), algorithm, ("n_gen", 5), seed=42,
                   verbose=False)
    # 帕累托前沿里训练对场数最多的解（平局取选场多的）
    F = res.F
    order = sorted(range(len(F)),
                   key=lambda i: (F[i][0], F[i][1]))
    best_x = res.X[order[0]]
    best_genome = [float(v) for v in best_x]
    te = evaluate_genome(best_genome, test)["correct"]
    tr = evaluate_genome(best_genome, train)["correct"]
    print(f"NSGA2_BEST_TEST={te}")
    print(f"NSGA2_BEST_TRAIN={tr} pareto={len(F)}")


if __name__ == "__main__":
    main()
