"""Optuna 调 LR 超参（研究层 evo 候选 optuna_lr 的子进程）。

用 venv python 跑（有 optuna + sklearn 依赖的那个）。
做法：训练集按日期切最后 20% 当验证集，Optuna 在验证集上搜
(epochs, lr, l2)，20 次试验；最好超参在全训练集上重训，报测试集对场数。
对照是默认超参（epochs=400, lr=0.05, l2=0.03）的 LR。
输出行：OPTUNA_BEST_TEST=<int> 和 OPTUNA_PARAMS=<...>
"""

import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import numpy as np

from research_loop import (BASELINE_FEATURES, count_correct, fit_softmax_lr,
                           kept_features, load_cases, load_registry,
                           split_cases)


def library_features():
    """当前库里的特征：baseline 加留下的，减掉的拿掉（读注册表）。"""
    reg = load_registry()
    dropped = set(reg.get("dropped_features", []))
    feats = [f for f in BASELINE_FEATURES if f not in dropped]
    for k in kept_features(reg):
        if k not in feats:
            feats.append(k)
    return feats


def main():
    import optuna
    optuna.logging.set_verbosity(optuna.logging.WARNING)
    cases = load_cases()
    train, test = split_cases(cases)
    cols = library_features()
    print(f"OPTUNA_COLS={len(cols)}")
    ordered = sorted(train, key=lambda c: c.get("date", ""))
    cut = int(len(ordered) * 0.8)
    subtrain, val = ordered[:cut], ordered[cut:]

    def objective(trial):
        epochs = trial.suggest_int("epochs", 100, 800, step=50)
        lr = trial.suggest_float("lr", 0.01, 0.2, log=True)
        l2 = trial.suggest_float("l2", 0.001, 0.3, log=True)
        m = fit_softmax_lr(subtrain, cols, l2=l2,
                           epochs=epochs, lr=lr, seed=0)
        return count_correct(m, val)

    study = optuna.create_study(direction="maximize",
                                sampler=optuna.samplers.TPESampler(seed=42))
    study.optimize(objective, n_trials=20, show_progress_bar=False)
    best = study.best_params
    print(f"OPTUNA_PARAMS=epochs={best['epochs']} lr={best['lr']:.4f} "
          f"l2={best['l2']:.4f} val_correct={study.best_value}")
    m = fit_softmax_lr(train, cols, l2=best["l2"],
                       epochs=best["epochs"], lr=best["lr"], seed=0)
    te = count_correct(m, test)
    print(f"OPTUNA_BEST_TEST={te}")
    # 对照：默认超参（同一套特征）
    m0 = fit_softmax_lr(train, cols)
    print(f"OPTUNA_DEFAULT_TEST={count_correct(m0, test)}")


if __name__ == "__main__":
    main()
