"""足球版统一系统 · 防过拟合 (kernel.py)

架构对应：alphaevo 的 EvaluationKernel（DSR + 零控制 + 锁定 holdout）。
历史回测只能否决，不能晋升：基因组要过这一关才算能用。

check(genome, train_cases, test_cases) 返回：
    train_correct  训练集上按该基因组选出来的场里对的场数
    test_correct   测试集上按该基因组选出来的场里对的场数
    holdout_gap    训练对数减测试对数（按任务的字面口径报；
                   注意训练集 2183 场、测试集 177 场，场数差得大，
                   所以这个数本身会被规模顶高，过不过关不看它，
                   看下面 rate_gap）
    shuffle_correct 把 actual 随机打乱后重算对的场数（零控制，
                   应接近随机水平约 1/3，即 shuffle_rate ≈ 0.333）
    pass_          holdout（按准度率算的差距）不大、且 shuffle 接近
                   随机水平时才算过

另外多报几个数方便看：train_rate / test_rate（选出来的场里对的比例）、
rate_gap（训练准度率减测试准度率）、n_train_selected / n_test_selected、
shuffle_rate、pass_reason（没过时是哪一关没过）。

只用 Python 标准库。
"""

import os
import random
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from evolve import (DEFAULT_GENOME, SIDES, evaluate_genome, load_cases,  # noqa: E402
                    pick_for_case)

RANDOM_LEVEL = 1.0 / 3.0  # 三选一，随机水平约 1/3


def _floored_probs(genome, cases):
    """基因组在每场上的托底后概率 [H, D, A]（下限加 Elo 倍率后的数）。"""
    out = []
    for c in cases:
        _pick, info = pick_for_case(c, genome)
        out.append(info["floored"])
    return out


def rps_of_probs(probs, cases):
    """Ranked Probability Score（越小越好）。"""
    import numpy as np
    p = np.asarray(probs, dtype=float)
    y = np.array([SIDES.index(c["actual"]) for c in cases])
    Y = np.eye(3)[y]
    cp = np.cumsum(p, axis=1)
    cY = np.cumsum(Y, axis=1)
    return float(np.mean(np.sum((cp - cY) ** 2, axis=1)))


def logloss_of_probs(probs, cases):
    """多分类对数损失（越小越好）。"""
    import numpy as np
    p = np.clip(np.asarray(probs, dtype=float), 1e-9, 1.0)
    y = np.array([SIDES.index(c["actual"]) for c in cases])
    return float(-np.mean(np.log(p[np.arange(len(y)), y])))


def walk_forward(genome, train_cases, n_folds=3):
    """按日期把训练集切成 n 段，同一基因组在每段上选几场、对几场。

    只量稳定性，不重新训、不改基因组；某段明显掉说明基因组在那段时间
    不适用（漂移），不是过拟合的证据。"""
    ordered = sorted(train_cases, key=lambda c: c.get("date", ""))
    n = len(ordered)
    out = []
    for i in range(n_folds):
        lo = i * n // n_folds
        hi = (i + 1) * n // n_folds
        chunk = ordered[lo:hi]
        if not chunk:
            continue
        res = evaluate_genome(genome, chunk)
        out.append({
            "fold": i + 1,
            "date_from": chunk[0].get("date"),
            "date_to": chunk[-1].get("date"),
            "n": len(chunk),
            "selected": res["n_selected"],
            "correct": res["correct"],
        })
    return out


class EvaluationKernel:
    """防过拟合门：锁定 holdout 对照 + 打乱 actual 的零控制。

    max_rate_gap：训练准度率与测试准度率之差超过这个数，判过拟合。
    shuffle_tol：打乱后的准度率离 1/3 超过这个数，说明选择本身
        就带偏（比如只挑某种 actual 猜），判不过。
    """

    def __init__(self, max_rate_gap=0.15, shuffle_tol=0.12, seed=0):
        self.max_rate_gap = float(max_rate_gap)
        self.shuffle_tol = float(shuffle_tol)
        self.seed = seed

    def check(self, genome, train_cases, test_cases, seed=None):
        """返回上面文档里那 5 个键 + 几个辅助数。"""
        tr = evaluate_genome(genome, train_cases)
        te = evaluate_genome(genome, test_cases)
        train_correct = tr["correct"]
        test_correct = te["correct"]
        # 字面口径：训练对数减测试对数（规模不同，仅作记录，不用于判过）
        holdout_gap = train_correct - test_correct

        n_tr = tr["n_selected"]
        n_te = te["n_selected"]
        train_rate = train_correct / n_tr if n_tr else 0.0
        test_rate = test_correct / n_te if n_te else 0.0
        rate_gap = train_rate - test_rate

        # 零控制：只在训练集上，把 actual 随机打乱后重算对的场数。
        # pick 本身只看概率不看 actual，所以打乱只换“答案”，选场不变。
        rng = random.Random(self.seed if seed is None else seed)
        picked = [(p, c["actual"]) for p, c in zip(tr["picks"], train_cases)
                  if p is not None and c.get("actual") in SIDES]
        actuals = [a for _, a in picked]
        shuffled = list(actuals)
        rng.shuffle(shuffled)
        shuffle_correct = sum(1 for (p, _), a in zip(picked, shuffled)
                              if SIDES[p] == a)
        shuffle_rate = shuffle_correct / len(picked) if picked else 0.0

        reasons = []
        if rate_gap > self.max_rate_gap:
            reasons.append(f"准度率差距 {rate_gap:.3f} > {self.max_rate_gap}（过拟合）")
        if abs(shuffle_rate - RANDOM_LEVEL) > self.shuffle_tol:
            reasons.append(f"打乱后准度率 {shuffle_rate:.3f} 离随机水平 1/3 太远")
        if n_te == 0:
            reasons.append("测试集一场没选上，没法验证")
        passed = not reasons

        # 诊断数（只量，不参与判过）：RPS/logloss + 按日期分段
        try:
            tr_probs = _floored_probs(genome, train_cases)
            te_probs = _floored_probs(genome, test_cases)
            rps_train = round(rps_of_probs(tr_probs, train_cases), 4)
            rps_test = round(rps_of_probs(te_probs, test_cases), 4)
            ll_train = round(logloss_of_probs(tr_probs, train_cases), 4)
            ll_test = round(logloss_of_probs(te_probs, test_cases), 4)
            wf = walk_forward(genome, train_cases)
        except Exception:
            rps_train = rps_test = ll_train = ll_test = None
            wf = []

        return {
            "train_correct": train_correct,
            "test_correct": test_correct,
            "holdout_gap": holdout_gap,
            "shuffle_correct": shuffle_correct,
            "pass_": passed,
            # 辅助数（判过用的是这几个，不是上面的 holdout_gap）
            "train_rate": round(train_rate, 4),
            "test_rate": round(test_rate, 4),
            "rate_gap": round(rate_gap, 4),
            "n_train_selected": n_tr,
            "n_test_selected": n_te,
            "shuffle_rate": round(shuffle_rate, 4),
            "pass_reason": "通过" if passed else "；".join(reasons),
            # 诊断（只量，不判过）
            "rps_train": rps_train,
            "rps_test": rps_test,
            "logloss_train": ll_train,
            "logloss_test": ll_test,
            "walk_forward": wf,
        }


if __name__ == "__main__":
    train, test = load_cases()
    k = EvaluationKernel()
    res = k.check(DEFAULT_GENOME, train, test)
    print(f"默认基因组 {DEFAULT_GENOME}：")
    for key in ("train_correct", "test_correct", "holdout_gap",
                "shuffle_correct", "pass_"):
        print(f"  {key} = {res[key]}")
    print(f"  辅助：train_rate={res['train_rate']} test_rate={res['test_rate']} "
          f"rate_gap={res['rate_gap']} shuffle_rate={res['shuffle_rate']} "
          f"选场 train={res['n_train_selected']} test={res['n_test_selected']}")
    print(f"  pass_reason：{res['pass_reason']}")
