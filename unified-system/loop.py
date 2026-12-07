"""足球版统一系统 · 进化常驻循环 (loop.py)

后台一直跑，不停：每代评估、选优、写 evolution_state.json，睡 30 秒再下一代。
种子：郝爷规则基因组 + 上一轮最好基因组 + 随机。
只跑模拟盘，不真下单；不改蓝鱼任何文件。

用法：nohup python3 loop.py > loop.log 2>&1 &
状态：evolution_state.json（每代原子写）
停掉：kill $(cat loop.pid)
"""
import json
import os
import sys
import time

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from data_bridge import load_cases, train_cases, test_cases  # noqa: E402
from evolve import (DEFAULT_GENOME, EXTRA_FEATURES, GENOME_NAMES,  # noqa: E402
                    GeneticAlgorithm, attach_market, attach_matrix,
                    batch_brier, evaluate_genome, genome_from_dict,
                    research_seed_genome, using_real_scorer)
from full_predict import load_feats as _fp_load_feats  # noqa: E402
from market_pick import base_rates as _mp_base_rates  # noqa: E402
from market_pick import handicap_base_rates as _mp_hc_base_rates  # noqa: E402

STATE_PATH = os.path.join(_HERE, "evolution_state.json")
PID_PATH = os.path.join(_HERE, "loop.pid")
SLEEP_SEC = 30


def _kept_now():
    """注册表里现在留下的特征名（基因组长度的依据）。"""
    try:
        reg = json.load(open(os.path.join(_HERE, "research_registry.json"),
                             encoding="utf-8"))
        return [n for n, e in reg.get("candidates", {}).items()
                if e.get("kind") == "feature" and e.get("status") == "kept"]
    except Exception:
        return list(EXTRA_FEATURES)


def _write_state(state):
    tmp = STATE_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=1)
    os.replace(tmp, STATE_PATH)


SNAP_DIR = os.path.join(_HERE, "work", "snapshots")
SNAP_KEEP = 50


def _write_snapshot(state, gen):
    """每代存档：最好基因组存一份，重启不丢进度。存档失败不影响循环。"""
    try:
        os.makedirs(SNAP_DIR, exist_ok=True)
        path = os.path.join(SNAP_DIR,
                            f"gen_{os.getpid()}_{gen:06d}.json")
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=1)
        os.replace(tmp, path)
        with open(os.path.join(SNAP_DIR, "latest.json"), "w",
                  encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=1)
        files = sorted(
            (os.path.join(SNAP_DIR, fn) for fn in os.listdir(SNAP_DIR)
             if fn.startswith("gen_") and fn.endswith(".json")),
            key=os.path.getmtime)
        for old in files[:-SNAP_KEEP]:
            try:
                os.remove(old)
            except OSError:
                pass
    except Exception:
        pass


def main():
    with open(PID_PATH, "w") as f:
        f.write(str(os.getpid()))
    print(f"[{time.strftime('%H:%M:%S')}] 进化循环启动，pid={os.getpid()}，"
          f"打分={'真打分' if using_real_scorer() else '占位打分！！'}", flush=True)
    # 默认只用 live 2183 场（历史 59,510 场接进训练后 GA 测试 104 -> 90 对，
    # 根因是 Brier 适应度看不见选场、C/gap 漂走；开关留着，等护栏修好再开）。
    cases = load_cases()
    train = train_cases(cases)
    test = test_cases(cases)
    train = attach_matrix(train)  # 向量化矩阵，GA 适应度走批量版
    print(f"[{time.strftime('%H:%M:%S')}] 数据：{len(cases)} 场"
          f"（训练 {len(train)} / 测试 {len(test)}）", flush=True)
    # 玩法训练数据：挂不上就退回只看胜平负 Brier，不影响循环。
    try:
        _fp = _fp_load_feats()
        _base = _mp_base_rates(train, _fp)
        _base["handicap"] = _mp_hc_base_rates(train, _fp, DEFAULT_GENOME,
                                              line=1.5)
        attach_market(train, _fp, _base)
        print(f"[{time.strftime('%H:%M:%S')}] 玩法训练数据已挂", flush=True)
    except Exception as e:
        print(f"[{time.strftime('%H:%M:%S')}] 玩法训练数据挂不上"
              f"（只看胜平负 Brier）：{e}", flush=True)

    prev_best = None
    try:
        res = json.load(open(os.path.join(_HERE, "results.json"), encoding="utf-8"))
        prev_best = genome_from_dict(res["evolution"]["best_genome"])
        print(f"[{time.strftime('%H:%M:%S')}] 读到上一轮最好基因组："
              f"{[round(v, 4) for v in prev_best]}", flush=True)
    except Exception as e:
        print(f"[{time.strftime('%H:%M:%S')}] 没读到上一轮最好基因组：{e}", flush=True)

    ga = GeneticAlgorithm(pop_size=20, generations=1,
                          seed=int(time.time()) % 100000)
    pop = [list(DEFAULT_GENOME)]
    try:
        _seed = research_seed_genome()
        if _seed != list(DEFAULT_GENOME):
            pop.append(_seed)
    except Exception:
        pass
    if prev_best:
        pop.append(list(prev_best))
    while len(pop) < ga.pop_size:
        pop.append(ga.random_genome())

    best_genome, best_fit = None, None
    gen = 0
    base_te = evaluate_genome(DEFAULT_GENOME, test)
    while True:
        gen += 1
        # 基因组长度变了（研究层留下/扔掉了特征）就自己重启，
        # 用新长度的基因组继续跑，不拿旧长度的基因组硬跑。
        if _kept_now() != list(EXTRA_FEATURES):
            print(f"[{time.strftime('%H:%M:%S')}] 研究层改了留下的特征，"
                  f"基因组长度变了，自己重启。", flush=True)
            os.execv(sys.executable, [sys.executable,
                                       os.path.abspath(__file__)])
        t0 = time.time()
        fits = [ga.fitness(g, train, test) for g in pop]
        order = sorted(range(len(pop)), key=lambda i: fits[i], reverse=True)
        if best_fit is None or fits[order[0]] > best_fit:
            best_fit = fits[order[0]]
            best_genome = list(pop[order[0]])
        te = evaluate_genome(best_genome, test)
        tr_brier = batch_brier(best_genome, train)
        te_brier = batch_brier(best_genome, test)
        draw_correct = sum(
            1 for p, info, c in zip(te["picks"], te["infos"], test)
            if info.get("draw_rule") and p == 1 and c.get("actual") == "D")
        draw_pred = sum(1 for info in te["infos"] if info.get("draw_rule"))
        state = {
            "running": True,
            "pid": os.getpid(),
            "generations_done": gen,
            "best_genome": dict(zip(GENOME_NAMES,
                                    [round(v, 4) for v in best_genome])),
            "best_fitness_train": round(best_fit, 5),
            "best_brier_train": round(tr_brier["brier"], 5),
            "best_test": {"selected": te["n_selected"], "correct": te["correct"],
                          "brier": round(te_brier["brier"], 5),
                          "draw_rule_pred": draw_pred,
                          "draw_rule_correct_draws": draw_correct},
            "default_test": {"selected": base_te["n_selected"],
                             "correct": base_te["correct"]},
            "updated_at": time.strftime("%Y-%m-%d %H:%M:%S",
                                        time.localtime(time.time() + 8 * 3600)) + " CST",
        }
        _write_state(state)
        _write_snapshot(state, gen)
        print(f"[{time.strftime('%H:%M:%S')}] 第 {gen} 代：最好 fitness={best_fit:.5f}，"
              f"训练 Brier={tr_brier['brier']:.5f}，测试 Brier={te_brier['brier']:.5f}，"
              f"测试选 {te['n_selected']} 场对 {te['correct']} 场，"
              f"平局规则触发 {draw_pred} 场、对 {draw_correct} 场，"
              f"基因组={[round(v, 3) for v in best_genome]}，"
              f"用时 {time.time() - t0:.1f} 秒", flush=True)
        nxt = [list(pop[order[0]]), list(pop[order[1]])]
        while len(nxt) < ga.pop_size:
            p1 = ga._tournament(pop, fits)
            p2 = ga._tournament(pop, fits)
            c1, c2 = ga._crossover(p1, p2)
            nxt.append(ga._mutate(c1))
            if len(nxt) < ga.pop_size:
                nxt.append(ga._mutate(c2))
        pop = nxt
        time.sleep(SLEEP_SEC)


if __name__ == "__main__":
    main()
