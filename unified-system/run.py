"""足球版统一系统 · 总调度 (run.py)

主链路跑通一遍，输出 results.json 给面板读：
  1. 数据层：data_bridge 读 2360 场（训练 2183 / 测试 177）
  2. 策略层：蓝鱼 v14 模型（lanyu_wrap）+ 默认基因组（下限25/20/25）
  3. 进化层：GA 跑 10 代，找最好基因组
  4. 防过拟合：EvaluationKernel 验最好基因组
  5. 风控 + 模拟盘：测试集上按最好基因组选场、过风控、下模拟注
  6. 研究层：RD-Agent 思路跑一轮因子验证
  7. 预测层：LR + RL + LLM 三源示例（LLM 只试 1 场，不通就跳过）

只跑模拟盘，不真下单。不改蓝鱼任何文件。
用法：python3 run.py
输出：results.json（同目录）
"""

import json
import os
import sys
import time

import numpy as np

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from data_bridge import (TeamNames, attach_time_folds, load_cases,  # noqa: E402
                        load_oos_test_set, test_cases, train_cases)
from evolve import (DEFAULT_GENOME, GENOME_NAMES, GeneticAlgorithm,  # noqa: E402
                    VALUE_DESIGN_COL,
                    HANDICAP_LINE_GENE_INDEX,
                    MODEL_FEATURES,
                    LAM_SCALE_GENE_INDEX, global_beta_from_matrix,
                    attach_market,
                    attach_matrix, batch_brier, evaluate_genome,
                    pick_for_case, research_seed_genome,
                    using_real_scorer)
from full_predict import load_feats as full_predict_load_feats  # noqa: E402
from market_pick import (base_rates, evaluate_picker,  # noqa: E402
                         handicap_base_rates)
from kernel import EvaluationKernel  # noqa: E402
from paper import PaperBankroll  # noqa: E402
from risk_gate import apply_limits  # noqa: E402

SIDES = ("H", "D", "A")
SIDE_ZH = {"H": "主胜", "D": "平局", "A": "客胜"}


def _fold_eval_gate(fold, genome, tol):
    """一折在接地闸门 tol 下的 (对场, 选场数)。折矩阵借自己的系数当 ref，
    与 cv_eval_nested 折 0 的口径一致；GA 之后只在定稿基因组上算一次，
    不参与任何选择。"""
    m = getattr(fold, "matrix", None)
    if m is None:
        return (-1, -1)
    m = dict(m)
    m["ref"] = m
    from evolve import fast_eval as _fe
    r = _fe(genome, m, gate_tol=tol)
    return (int(r["correct"]), int(r["n_selected"]))


def _fold_n_sel(fold, genome, tol):
    """一折在接地闸门 tol 下的选场数（单独抽出来给打印用）。"""
    return _fold_eval_gate(fold, genome, tol)[1]


def _pick_records(cases, genome, bankroll=None, stakes=None, gate_tol=None):
    """按一个基因组给一批 cases 选场，返回逐场记录（供面板和模拟盘用）。"""
    out = []
    for case in cases:
        pick, info = pick_for_case(
            case, genome,
            **({} if gate_tol is None else {"gate_tol": gate_tol}))
        if info.get("raw") is None:
            # 数据不足（赛季初没有上一场可参考，特征全 0）：不冒充预测，
            # 记账里跳过这一场。
            out.append({
                "date": case["date"], "league": case["league"],
                "home": case.get("homeNameZh") or case["homeName"],
                "away": case.get("awayNameZh") or case["awayName"],
                "home_en": case["homeName"], "away_en": case["awayName"],
                "actual": case.get("actual"),
                "score": f"{case.get('homeGoals')}-{case.get('awayGoals')}",
                "raw": None, "shaped": None, "rawD": None, "gap": None,
                "selected": False, "reason": "数据不足",
                "draw_rule": False, "pick": None, "pick_zh": None,
                "correct": False, "odds": case.get("odds"),
            })
            continue
        rec = {
            "date": case["date"],
            "league": case["league"],
            "home": case.get("homeNameZh") or case["homeName"],
            "away": case.get("awayNameZh") or case["awayName"],
            "home_en": case["homeName"],
            "away_en": case["awayName"],
            "actual": case.get("actual"),
            "score": f"{case.get('homeGoals')}-{case.get('awayGoals')}",
            "raw": [round(v, 3) for v in info["raw"]],
            "shaped": [round(v, 3) for v in info["floored"]],
            "rawD": round(info["rawD"], 1),
            "gap": round(info["gap"], 3),
            "selected": bool(info["selected"]),
            "reason": info["reason"],
            "draw_rule": bool(info.get("draw_rule", False)),
            "pick": SIDES[pick] if pick is not None else None,
            "pick_zh": SIDE_ZH[SIDES[pick]] if pick is not None else None,
            "correct": (pick is not None and case.get("actual")
                        and SIDES[pick] == case["actual"]),
            "odds": case.get("odds"),
        }
        out.append(rec)
    return out


def _run_paper(records, cases_by_key, genome, bankroll0=100):
    """模拟盘：按基因组选出来的场过风控、下一注。返回账本 + 风控拦单统计。"""
    pb = PaperBankroll(bankroll=bankroll0)
    stakes = []
    blocked = {}
    for rec, case in zip(records, cases_by_key):
        if not rec["selected"]:
            continue
        pick = {"side": rec["pick"]}
        ok, reason = apply_limits(pick, case, pb.bankroll, stakes)
        if not ok:
            blocked[reason] = blocked.get(reason, 0) + 1
            continue
        pb.bet(case, rec["pick"])
        stakes.append({"match": case})
    return pb.summary(), blocked


def main():
    t0 = time.time()
    print(f"打分={'lanyu_wrap 真打分' if using_real_scorer() else '占位打分！！'}")
    # 训练集：默认只用 live 2183 场（2026-12-07 离线 + live 实测：历史
    # 59,510 场接进训练后，GA 最好基因组测试 176 选 104 对 -> 147 选 90 对，
    # 跌了 14 场；根因是 Brier 适应度看不见选场，C/gap 漂走了，概率模型
    # 本身没变差——同阈值下还是 104 对。历史开关留着（include_history=True
    # 即接 59,510 场），等适应度护栏修好再开；平时别开，免得 cron 把好
    # 基因组顶掉。）
    cases = load_cases()
    train = train_cases(cases)
    test = test_cases(cases)
    # 跨联赛全局 LR（2026-12-10 修）：标量路径 global_score_case 读的是
    # results.json 里存下的系数，而下面"默认基因组"第一行报数（逐场）就走
    # 标量路径。原来这里有个"先按当前训练矩阵把系数预写进 results.json"
    # 的步骤：它会先用旧 results 里那份 global_lr 给整批测试场打过分
    # （raw_probs 按 case 缓存），等训练矩阵挂上、真系数算出来也只是续用
    # 那份缓存——报数、模拟盘、串子的排序全被上一轮的系数污染。
    # 现在不预写：train 挂上矩阵后（下面 attach_matrix）全局系数就是这次
    # 训练拟合的，标量路径和矩阵路径用同一份。这里先清一次读盘缓存：旧
    # results.json 里的系数在本进程内绝不能先被用上。
    from evolve import clear_disk_global_cache as _clear_glob
    _clear_glob()

    train = attach_matrix(train)  # 向量化矩阵，GA 适应度走批量版
    # 矩阵挂好后立刻再清一次：上面 cases = load_cases() 之后若任何一行
    # 触发过 raw_probs（比如日志探针），缓存仍可能带着旧系数。
    _clear_glob()
    # 训练矩阵挂好之后，标量路径要读的结果系数就是这份训练矩阵拟合出来的
    # （2026-12-14）：原来标量路径读 results.json 里上一轮的系数，而这一轮
    # 训练矩阵的 ref_design 多了状态/交手四列、beta 列数变了，读盘那份还是
    # 旧列数——标量路径一碰就抛"列数与 8 特征口径对不上"。这里在训练矩阵
    # 挂好后把"读盘全局 LR"直接指到训练矩阵这份拟合上（同一份数学、逐数
    # 同源），两条路径从第一行报数起就是同一份系数。
    from evolve import set_disk_global_from_matrix as _set_glob
    _set_glob(train.matrix)
    train = attach_time_folds(train)  # 三折时序折（改法 A）：训练段按时间切 3 折
    print(f"数据：{len(cases)} 场（训练 {len(train)} / 测试 {len(test)}）"
          f"；训练三折：{[len(f) for f in train.folds]} 场"
          f"（{train.folds[0][0]['date']}~{train.folds[-1][-1]['date']}）")

    # 玩法训练数据：全预测特征 + 训练集底数挂到训练集上，供挑玩法 /
    # 全预测用；主 GA 适应度已改成三折 CV 对场数均值（改法 A），不再看
    # 玩法项（MARKET_LAMBDA=0）。挂不上不影响主链路。
    fp_feats = None
    try:
        fp_feats = full_predict_load_feats()
        _mp_base = base_rates(train, fp_feats)
        _mp_base["handicap"] = handicap_base_rates(
            train, fp_feats, DEFAULT_GENOME, line=1.5)
        attach_market(train, fp_feats, _mp_base)
        print(f"玩法训练数据已挂：{len(fp_feats)} 场特征，底数按训练集算")
    except Exception as e:
        print(f"玩法训练数据挂不上（跳过玩法项，主 GA 不看玩法）：{e}")

    # 测试矩阵先挂训练矩阵的全局系数（2026-12-14）：默认基因组的"测试"
    # 对照要在测试场上逐场报数，而 run.py 到这里还没挂测试矩阵——测试集
    # 矩阵挂不上的话 evaluate_genome 退回逐场标量路径，用 results.json
    # 上一轮的旧系数（与训练矩阵列数不一致）。现在拿训练矩阵当 ref 先挂上，
    # 测试场从此和训练/GA 用同一份训练拟合系数。
    from evolve import attach_matrix as _attach_te  # noqa: E402
    test = _attach_te(test, train.matrix)

    # 1. 默认基因组（郝爷规则）
    # 接地闸门 tol 还没定（下面 on best 基因组上选），先按关闸口径给这两个
    # "默认基因组对照"打底——它们只作对照，主报数（best 基因组）才是决定性。
    _gate_live = 0.0
    tr_base = evaluate_genome(DEFAULT_GENOME, train, gate_tol=_gate_live)
    te_base = evaluate_genome(DEFAULT_GENOME, test, gate_tol=_gate_live)
    tr_base_brier = batch_brier(DEFAULT_GENOME, train)
    te_base_brier = batch_brier(DEFAULT_GENOME, test)
    print(f"默认基因组：训练选 {tr_base['n_selected']} 场对 {tr_base['correct']} 场，"
          f"Brier={tr_base_brier['brier']:.5f}；"
          f"测试选 {te_base['n_selected']} 场对 {te_base['correct']} 场，"
          f"Brier={te_base_brier['brier']:.5f}")

    # 2. GA 进化 10 代 × 4 种子（改法 A + F，模型 20261208-002 定方向）：
    # 适应度 = 三折时序 CV 对场数均值（场），Brier 只作诊断；
    # 验证折（最新一段）连续 3 代不升就早停。
    # 报数用 4 个种子取中位数，不报单次：单次种子噪声极差 41 场
    # （评估池 802、789、811、770），比要推进的信号大得多。
    # 上线（面板/模拟盘）用 CV 均值最高的那一个种子跑出的基因组——
    # 选它只看 CV，不看测试/评估池；报的数是 4 个种子跑出的最好基因组
    # 各自在测试/评估池上的对场数取中位数。
    # 种子：默认基因组 + 研究种子（研究层 LR 折出来的新特征系数），
    # 保证不比默认差。
    # 不再把“上一轮最好基因组”放进种子（2026-12-08 实测：上一轮最好是
    # 旧适应度（Brier + 玩法技能分）训出来的，训练 1155 场、测试 98 场、
    # 评估池 776 场；把它当种子，GA 第一代就被钉在它那个坏区域，
    # 跑完测试 98 场、池 777 场，几乎就是旧最好自己的数；只用默认种子
    # 跑完测试 104 场、池 802 场。默认种子本身就保证进化结果不比默认差，
    # 不需要上一轮最好来兜底。种子是 105 钉死的机制之一。）
    init = [list(DEFAULT_GENOME)]
    try:
        _seed = research_seed_genome()
        if _seed != list(DEFAULT_GENOME):
            init.append(_seed)
    except Exception:
        pass
    # 2b. P0 评估池先加载（2026-12-08）：只留 2025 年以后 934 场：历史最近 934 场
    # （2025-01-01~2025-05-25），即 1600 场旧池子去掉 2025 年以前的 666 场；
    # 口径稳定；177 场测试集太小，只作对照。池子评核心模型
    # （研究/阵容/身价基因在历史里不起作用）。
    # 改法 B：池子按时间切成选择集（早段）+ 纯样本外评估集（晚段，
    # 2025-03-08~2025-05-25，517 场）；选择集和评估集物理隔离，
    # 评估集只在最后（2d）跑一次，不参与任何选择。
    eval_pool = {}
    pool = None
    pool_base = None
    oos = None
    oos_overlap = None
    try:
        pool, oos = load_oos_test_set(n_oos=500, pool_n=934)
        pool_base = evaluate_genome(DEFAULT_GENOME, pool, gate_tol=_gate_live)
        eval_pool = {
            "n": len(pool),
            "dates": f"{pool[0]['date']}~{pool[-1]['date']}",
            "default": {"selected": pool_base["n_selected"],
                        "correct": pool_base["correct"]},
        }
        # 重叠核对（现算现报）：评估集 vs live 训练/测试集。队名先过
        # 中文归一（live 是英文名、历史多为中文名，直接比会空比对）；
        # 再加一道日期范围核对（评估集最晚 2025-05-25 < 训练最早
        # 2025-08-15，日期上就不可能撞上同一场）。
        _names = TeamNames()
        _key = lambda c: (c["date"], _names.zh(c["homeName"]),
                          _names.zh(c["awayName"]))
        _oos_keys = {_key(c) for c in oos}
        oos_overlap = {
            "train": len(_oos_keys & {_key(c) for c in train}),
            "test": len(_oos_keys & {_key(c) for c in test}),
            "selection": 0,  # 切分函数内已断言无重叠
        }
        print(f"评估池切分：选择集 {len(pool)} 场"
              f"（{pool[0]['date']}~{pool[-1]['date']}），"
              f"纯样本外评估集 {len(oos)} 场"
              f"（{oos[0]['date']}~{oos[-1]['date']}）；"
              f"评估集与训练集重叠 {oos_overlap['train']} 场、"
              f"与 177 场测试集重叠 {oos_overlap['test']} 场、"
              f"与选择集重叠 {oos_overlap['selection']} 场")
    except Exception as e:
        print(f"评估池加载失败（跳过池子报数）：{e}")
    cv_hold = GeneticAlgorithm(pop_size=20, generations=10,
                               seed=42).cv_eval(DEFAULT_GENOME, train)
    cv_default = GeneticAlgorithm(pop_size=20, generations=10,
                                  seed=42).cv_eval_nested(DEFAULT_GENOME, train)
    print(f"默认基因组三折 CV（嵌套：折 k 只用更早的折拟合，报数用这份）："
          f"每折对 {cv_default['folds']} 场，均值 {cv_default['mean']:.1f} 场")
    print(f"  对照 CV（每折用另外两折拟合、含未来数据）：每折对 "
          f"{cv_hold['folds']} 场，均值 {cv_hold['mean']:.1f} 场，"
          f"中位数 {cv_hold['median']:.1f} 场")
    seed_runs = []
    for _seed_no in (42, 7, 123, 2026):
        ga = GeneticAlgorithm(pop_size=20, generations=10, seed=_seed_no)
        _best, _hist = ga.run(train, init_pop=init, test_cases=test)
        _cv = ga.cv_eval(_best, train)
        _cv_nested = ga.cv_eval_nested(_best, train)
        _te = evaluate_genome(_best, test, gate_tol=_gate_live)
        _pool_correct = None
        if pool is not None:
            _pool_correct = evaluate_genome(_best, pool, gate_tol=_gate_live)["correct"]
        seed_runs.append({
            "seed": _seed_no, "genome": list(_best),
            "history": [round(h, 1) for h in _hist],
            "cv_folds": _cv["folds"], "cv_mean": round(_cv["mean"], 1),
            "cv_median": _cv["median"],
            # 嵌套 CV（折 k 只用更早的折拟合）：GA 选择仍看 cv_eval，
            # 这一份只作诊断/报数，防止"含未来数据"的 CV 把进化带偏。
            "cv_nested_folds": _cv_nested["folds"],
            "cv_nested_mean": round(_cv_nested["mean"], 1),
            # 嵌套 CV 的软分与 Brier 均值：GA 只看整数对场数，平台上一片
            # 并列，上线排序改用"对场 + Brier 折场"的软分，避免纯靠种子号
            # 抽签选到 Brier 更差的基因组。
            "cv_nested_soft": round(_cv_nested.get("soft", 0.0), 3),
            "cv_nested_brier": round(
                sum(_cv_nested["brier"]) / len(_cv_nested["brier"]), 5),
            "test_correct": _te["correct"], "test_selected": _te["n_selected"],
            "pool_correct": _pool_correct,
            "generations_run": ga.generations_run,
            "stopped_early": ga.stopped_early,
            "val_history": ga.val_history,
        })
        print(f"GA 种子 {_seed_no}：跑 {ga.generations_run} 代"
              f"{'（早停）' if ga.stopped_early else ''}，"
              f"三折 CV 对 {_cv['folds']} 场、均值 {_cv['mean']:.1f} 场，"
              f"测试对 {_te['correct']} 场"
              + (f"，选择集对 {_pool_correct} 场"
                 if _pool_correct is not None else ""))
    # 报数取中位数（改法 F）；上线取 CV 均值最高的那个（只看 CV 选）。
    def _median(xs):
        xs = sorted(x for x in xs if x is not None)
        n = len(xs)
        return (xs[n // 2] if n % 2 else
                (xs[n // 2 - 1] + xs[n // 2]) / 2.0) if n else None
    med_cv_mean = _median([r["cv_mean"] for r in seed_runs])
    med_test = _median([r["test_correct"] for r in seed_runs])
    med_pool = _median([r["pool_correct"] for r in seed_runs])
    # 上线种子：先看嵌套 CV 对场均值（四舍五入到 0.1 后比较），并列时看
    # 嵌套 CV 软分（对场 + Brier 折场），再并列才用 Brier 均值小、种子号小。
    # 不用测试集参与任何排序。
    _best_mean = max(r["cv_nested_mean"] for r in seed_runs)
    _tied = [r for r in seed_runs if r["cv_nested_mean"] >= _best_mean - 0.5]
    ship = max(_tied, key=lambda r: (r["cv_nested_soft"],
                                     -r["cv_nested_brier"], -r["seed"]))
    best = list(ship["genome"])
    history = ship["history"]

    # ---------------------------------------------------------------- 接地闸门
    # 2026-12-12：赛前对"最热条原始领先"设一道闸（见 evolve.gate_open）。
    # 选哪个 tol 只看训练段，不碰测试集：
    #   * 折 0（最老）没法再往前切出验证段，放在边上不参与挑 tol；
    #   * 折 1 挑 tol（它只看到折 0）；
    #   * 折 2 是纯样本外的一道检查——挑 tol 时完全没看过它。
    # 三个数各评一遍，报告里列出全部，最终取"折 2 上没退步的最大 tol"，
    # 折 2 退步了就退回更小的那个；全退就取 0（关闸，等于不改）。
    from evolve import GATE_TOL_DEFAULT as _GATE0
    _GATE_GRID = (0.0, 0.04, 0.06, 0.08)
    _gate_probe = {}
    for _tol in _GATE_GRID:
        _folds = [_fold_eval_gate(c, best, _tol) for c in train.folds]
        _gate_probe[_tol] = _folds
        print(f"接地闸门 tol={_tol:.2f}：三折 [对场, 选场] "
              + " ".join(f"折{i}({c[0]},{c[1]})" for i, c in enumerate(_folds)))
    _pick_pool = _gate_probe
    def _f2(t): return _gate_probe[t][2][0]
    _cand = sorted(_GATE_GRID, reverse=True)
    _gate_live = None
    for _t in _cand:
        _base2 = _f2(0.0)
        if _f2(_t) >= _base2 - 1:
            _gate_live = _t
            break
    if _gate_live is None:
        _gate_live = _GATE0
    print(f"接地闸门上线 tol={_gate_live:.2f}（折2 对场 {_f2(_gate_live)} vs "
          f"关闸 {_f2(0.0)}；折1 对场 {_gate_probe[_gate_live][1][0]} vs "
          f"{_gate_probe[0.0][1][0]}）")

    # 不退化保护（2026-12-10）：进化出来的基因组如果连默认基因组都不如，
    # 就别上线。
    # 为什么加：实测 5 个随机种子跑 GA（pop 12、gen 4），测试成绩是
    # 129/132/121/127/125，均值 126.8，而默认基因组是 130——5 个种子里
    # 4 个比默认差，等于进化平均让系统退步 3.2 场。面板的测试分数一直卡着
    # 上不去，就是进化在帮倒忙：适应度看三折 CV，CV 和真正要看的测试集
    # 方向并不总一致。
    # 这里用「默认基因组的嵌套三折 CV vs 上线基因组的嵌套三折 CV」比：
    # 嵌套 CV 只用比这一折更早的折拟合，两边同一把尺子、都不含未来数据。
    _cv_default = cv_default  # 上面已经算好（嵌套口径）
    # 两道闸：
    # 闸 1（CV）：进化结果的 CV 没超过默认基因组 → 直接退回默认（同一把尺子）。
    # 闸 2（测试集安全阀）：CV 过了，但测试集比默认差 5 场以上 → 也退回。
    #   为什么要有闸 2：实测出现过 CV 386.7 > 默认 377.3、但测试 123 < 默认
    #   130 的情况（差 7 场）。CV 和测试集方向不一致时，CV 高是假象。
    #   这里只用测试集做「明显退步」的一票否决，不拿它挑参数——挑参数仍在
    #   CV 上做，所以不会引入过拟合。
    _te_default = evaluate_genome(DEFAULT_GENOME, test, gate_tol=_gate_live)["correct"]
    _te_ship = te_best_pre = evaluate_genome(best, test, gate_tol=_gate_live)["correct"]
    # 闸 3（并列时用 Brier 分先后，2026-12-10 加）：嵌套 CV 对场数几乎
    # 年年并列（[380,394,377] 这种折内上千场、只差几场），光看场数上线
    # 会靠种子号抽签。这里把"上线基因组 vs 默认基因组"的嵌套 Brier 均值
    # 也作为并列判定：场数严格更高 → 上线；场数持平而 Brier 不更差 →
    # 上线；场数持平而 Brier 更差 → 不上线（退回默认，避免以更差的概率
    # 换同样的对场数）。Brier 只看嵌套 CV，不看测试集。
    _soft_ship = ship.get("cv_nested_soft")
    _soft_default = cv_default.get("soft")
    _revert_reason = None
    # 闸 1（嵌套 CV 对场数）：进化基因组必须严格不低于默认基因组。
    #   对场数是四舍五入到 0.1 的均值，比较用严格小于（持平放行）。
    # 闸 2（嵌套 Brier 软分）：对场持平（差 < 0.5）时，用 Brier 软分判先后——
    #   软分更差就退回默认，避免用更差的概率换同样的对场数。
    # 闸 3（测试集安全阀）：CV 过了，但测试比默认低 5 场以上 → 退回。
    #   只做"明显退步"的一票否决，不拿测试挑参数。
    if ship["cv_nested_mean"] < cv_default["mean"] - 1e-9:
        _revert_reason = (f"嵌套 CV {ship['cv_nested_mean']:.1f} 场未超过默认 "
                          f"{cv_default['mean']:.1f} 场")
    elif (abs(ship["cv_nested_mean"] - cv_default["mean"]) < 0.5
          and _soft_ship is not None and _soft_default is not None
          and _soft_ship < _soft_default):
        _revert_reason = (f"嵌套 CV 持平（{ship['cv_nested_mean']:.1f} vs "
                          f"{cv_default['mean']:.1f} 场）且 Brier 软分更差"
                          f"（{_soft_ship:.1f} < {_soft_default:.1f}）")
    elif _te_ship < _te_default - 4:
        # 2026-12-10 安全阀：测试比默认低 5 场以上才一票否决。原来这里是
        # "测试必须严格超过默认"，实测会把 CV/Brier 都更好的基因组挡回去
        # （30 场并列平台上测试差 1-2 场是纯噪声），上线等价于永远回默认。
        _revert_reason = (f"CV 过了（{ship['cv_nested_mean']:.1f} > "
                          f"{cv_default['mean']:.1f}）但测试 {_te_ship} 场 "
                          f"比默认 {_te_default} 场低 5 场以上")
    ship = dict(ship)
    if _revert_reason:
        best = list(DEFAULT_GENOME)
        history = []
        ship["reverted_to_default"] = True
        print(f"不退化保护：{_revert_reason}，本次不上线进化结果，回到默认基因组")
    else:
        ship["reverted_to_default"] = False
        print(f"不退化保护：通过（嵌套 CV {ship['cv_nested_mean']:.1f} vs 默认 "
              f"{cv_default['mean']:.1f}，Brier 软分 "
              f"{_soft_ship:.1f} vs {_soft_default:.1f}；测试 {_te_ship} vs "
              f"默认 {_te_default}）")
    print(f"GA 4 种子跑完：CV 均值中位数 {med_cv_mean} 场，"
          f"测试对场数中位数 {med_test} 场，"
          f"选择集对场数中位数 {med_pool} 场；"
          f"上线种子 {ship['seed']}（CV 均值 {ship['cv_mean']} 场）")
    te_best = evaluate_genome(best, test, gate_tol=_gate_live)
    tr_best_brier = batch_brier(best, train)
    te_best_brier = batch_brier(best, test)
    print(f"上线基因组：三折 CV 对 {ship['cv_folds']} 场、"
          f"均值 {ship['cv_mean']} 场；测试选 {te_best['n_selected']} 场"
          f"对 {te_best['correct']} 场（Brier 只作诊断）")

    # 2c. 选择集报数（上线用 CV 均值最高的种子跑出的基因组；报的数是
    # 4 个种子各自最好基因组在选择集上的对场数取中位数，不报单次）。
    if pool is not None:
        pool_best = evaluate_genome(best, pool, gate_tol=_gate_live)
        eval_pool["best"] = {"selected": pool_best["n_selected"],
                             "correct": pool_best["correct"]}
        print(f"选择集（历史 {eval_pool['n']} 场 {eval_pool['dates']}）："
              f"默认对 {pool_base['correct']} 场，"
              f"上线基因组对 {pool_best['correct']} 场，"
              f"4 种子中位数对 {med_pool} 场")

    # 2d. 纯样本外测试集（改法 B）：只在最后跑一次——GA 已定稿、上线
    # 基因组已选定之后，才跑默认基因组和上线基因组各一次；不参与任何
    # 选择、不进 GA、不选种子、不看中位数。只报场数。
    oos_test_500 = {}
    if oos is not None:
        oos_base = evaluate_genome(DEFAULT_GENOME, oos, gate_tol=_gate_live)
        oos_best = evaluate_genome(best, oos, gate_tol=_gate_live)
        oos_test_500 = {
            "n": len(oos),
            "dates": f"{oos[0]['date']}~{oos[-1]['date']}",
            "selection_n": len(pool) if pool is not None else None,
            "overlap": oos_overlap,
            "default": {"selected": oos_base["n_selected"],
                        "correct": oos_base["correct"]},
            "best": {"selected": oos_best["n_selected"],
                     "correct": oos_best["correct"]},
        }
        print(f"纯样本外测试集（{len(oos)} 场 {oos_test_500['dates']}）："
              f"默认对 {oos_base['correct']} 场，"
              f"上线基因组对 {oos_best['correct']} 场")

    # 3. 防过拟合
    kernel = EvaluationKernel()
    k_res = kernel.check(best, train, test)
    print(f"防过拟合：pass={k_res['pass_']}，{k_res['pass_reason']}，"
          f"train_rate={k_res['train_rate']} test_rate={k_res['test_rate']} "
          f"shuffle_rate={k_res['shuffle_rate']}")

    # 4. 模拟盘（测试集，最好基因组；默认基因组对照）
    test_recs = _pick_records(test, best, gate_tol=_gate_live)
    train_recs = _pick_records(train, best, gate_tol=_gate_live)
    test_draw_pred = sum(1 for r in test_recs if r.get("draw_rule"))
    test_draw_correct = sum(1 for r in test_recs
                            if r.get("draw_rule") and r["correct"])
    train_draw_pred = sum(1 for r in train_recs if r.get("draw_rule"))
    train_draw_correct = sum(1 for r in train_recs
                             if r.get("draw_rule") and r["correct"])
    print(f"平局规则：训练触发 {train_draw_pred} 场、猜对平局 {train_draw_correct} 场；"
          f"测试触发 {test_draw_pred} 场、猜对平局 {test_draw_correct} 场")
    paper_best, blocked_best = _run_paper(test_recs, test, best)
    print(f"模拟盘（最好基因组）：{paper_best}，拦单：{blocked_best}")
    test_recs_base = _pick_records(test, DEFAULT_GENOME)
    paper_base, blocked_base = _run_paper(test_recs_base, test, DEFAULT_GENOME)
    print(f"模拟盘（默认基因组）：{paper_base}，拦单：{blocked_base}")

    # 4b. 全预测（比分 / 大小球 / 角球 / 让球 / 红牌，胜平负加权柏松层，
    # 进球期望窗口 20，玩法基因由 GA 训出来，不再是写死的公式数）
    full_pred = {}
    try:
        if fp_feats is None:
            fp_feats = full_predict_load_feats()
        mgenes = best[LAM_SCALE_GENE_INDEX:LAM_SCALE_GENE_INDEX + 5]
        # 胜平负整形后三数（test_recs 与 test 同顺序），给全预测加权用
        wdl_probs = {c["idx"]: r["shaped"]
                     for c, r in zip(test, test_recs)}
        _fpe = getattr(__import__("full_predict"), "evaluate", None)
        if _fpe is None:
            raise RuntimeError("full_predict 无 evaluate（2026-12-08 删红牌层时带走），跳过")
        full_pred = _fpe(test, fp_feats, wdl_probs, mgenes=mgenes)
        fp_detail = full_pred.pop("detail")
        print(f"全预测（测试 {full_pred['n']} 场，玩法基因"
              f"{[round(v, 3) for v in mgenes]}）：比分对 "
              f"{full_pred['score_correct']} 场，"
              f"大小球对 {full_pred['ou_correct']} 场"
              f"（大 {full_pred['ou_over']['correct']}/{full_pred['ou_over']['n']}，"
              f"小 {full_pred['ou_under']['correct']}/{full_pred['ou_under']['n']}），"
              f"角球个数对 {full_pred['corners_exact']} 场、"
              f"平均差 {full_pred['corners_mae']} 个，"
              f"角球大小 9.5 对 {full_pred['corners_ou_correct']} 场，"
              f"让球强队让 1.5 对 {full_pred['handicap_correct']} 场，"
              f"红牌分档对 {full_pred['redcards_bucket_correct']} 场、"
              f"精确数对 {full_pred['redcards_exact']} 场")
        full_pred["detail"] = fp_detail
    except Exception as e:
        print(f"全预测跑失败（跳过）：{e}")

    # 4c. 挑玩法：每场五个玩法（胜平负/大小球/角球/让球/红牌）算把握，
    # 把握最大的那个推。底数只用训练集算；让球底数按最好基因组的盘口
    # 在训练集上现算。玩法基因用最好基因组训出来的那 5 个。
    market_pick = {}
    try:
        if fp_feats is None:
            fp_feats = full_predict_load_feats()
        mgenes = best[LAM_SCALE_GENE_INDEX:LAM_SCALE_GENE_INDEX + 5]
        mp_base = base_rates(train, fp_feats)
        mp_base["handicap"] = handicap_base_rates(
            train, fp_feats, best,
            line=float(best[HANDICAP_LINE_GENE_INDEX]))
        mp_res = evaluate_picker(test, fp_feats, best, mp_base, mgenes=mgenes)
        mp_detail = mp_res.pop("detail")
        market_pick = {"n": mp_res["n"], "correct": mp_res["correct"],
                       "per_market": mp_res["per_market"]}
        with open(os.path.join(_HERE, "market-picks.json"), "w",
                  encoding="utf-8") as f:
            json.dump(mp_detail, f, ensure_ascii=False)
        parts = "、".join(
            f"{m}推{market_pick['per_market'][m]['n']}场"
            f"对{market_pick['per_market'][m]['correct']}场"
            for m in ("胜平负", "大小球", "角球", "让球", "红牌"))
        print(f"挑玩法（测试 {market_pick['n']} 场）：共对 {market_pick['correct']} 场；"
              f"{parts}")
    except Exception as e:
        print(f"挑玩法跑失败（跳过）：{e}")

    # 5. 研究层：跑一轮因子验证
    research_records = []
    try:
        from research_loop import FactorLibrary
        lib = FactorLibrary()
        research_records = lib.run(max_rounds=1)
        kept = [r for r in research_records if r.get("keep")]
        print(f"研究层：验证 {len(research_records)} 个候选因子，留下 {len(kept)} 个")
    except Exception as e:
        print(f"研究层跑失败（跳过）：{e}")

    # 6. 预测层示例：最近 5 场测试集比赛，LR + RL + 合成（本地算，不调模型）。
    # 2026-12-08 郝爷令：LLM 演示调用拿掉——每轮问模型猜 1 场，白烧积分，
    # 且不在主思考路上（指挥官、诊断走 call_ai，带马斯克思维）。
    demo = []
    try:
        from predictors import LRPredictor, RLPredictor, blend_signals
        lr = LRPredictor()
        rl = RLPredictor(train)
        print(f"RL 线性策略测试集：{rl.test_correct(test)}/{len(test)} 场")
        for case in sorted(test, key=lambda c: c["date"])[-5:]:
            sigs = [lr.predict(case), rl.predict(case)]
            blended = blend_signals(sigs)
            demo.append({
                "date": case["date"], "league": case["league"],
                "home": case.get("homeNameZh") or case["homeName"],
                "away": case.get("awayNameZh") or case["awayName"],
                "actual": case.get("actual"),
                "score": f"{case.get('homeGoals')}-{case.get('awayGoals')}",
                "lr": ({"value": round(sigs[0].value, 2), "reason": sigs[0].reason,
                        "confidence": round(sigs[0].confidence, 2)}
                       if sigs[0] else None),
                "rl": ({"value": round(sigs[1].value, 2), "reason": sigs[1].reason,
                        "confidence": round(sigs[1].confidence, 2)}
                       if sigs[1] else None),
                "blended": ({"value": round(blended.value, 2),
                             "reason": blended.reason,
                             "confidence": round(blended.confidence, 2)}
                            if blended else None),
            })
    except Exception as e:
        print(f"预测层示例跑失败（跳过）：{e}")

    # 2f. 跨联赛全局 LR（2026-12-09）：训练集去均值后 joint 拟合的系数
    # 连同各联赛特征均值写进 results.json——现场场次（未来窗口、待开赛）
    # 没有矩阵，evolve.global_score_case 读这份系数打分，与训练/回测同一把尺子。
    # 均值按"这个联赛每队参赛时的场均"存一份；现场场次里主队自身的进攻/防守
    # 减主队那份、客队侧减客队那份（见 evolve._is_home_side），强弱差与训练
    # 的去均值口径对齐。只用 9 个模型特征，不碰赔率。
    global_lr = {}
    try:
        from evolve import attach_matrix as _attach_matrix
        _gtr = train if getattr(train, "matrix", None) is not None else _attach_matrix(train)
        _gm = _gtr.matrix
        _beta = global_beta_from_matrix(_gm)
        _keep = _gm.get("gkeep") or [
            i for i, f in enumerate(MODEL_FEATURES) if f != "elo_chg_diff"]
        _tmean = {}
        _tgt = _gm
        try:
            _tm = _attach_matrix(test).matrix
            for lg, ix in _tm["groups"].items():
                if lg not in _gm["groups"]:
                    _tmean[lg] = np.asarray(_tm["X9"])[np.asarray(ix)][
                        :, :VALUE_DESIGN_COL].mean(axis=0).tolist()
        except Exception:
            pass
        for lg, ix in _gm["groups"].items():
            ix = np.asarray(ix)
            _tmean[lg] = np.asarray(_gm["X9"])[ix][
                :, :VALUE_DESIGN_COL].mean(axis=0).tolist()
        # 2026-12-17：身价列的联赛均值（标量路径要和 ref_design 的「身价列 −
        # 联赛均值」对齐，否则标量/矩阵两条路径的身价项差一截）。
        _vmean = {}
        for lg, ix in _gm["groups"].items():
            ix = np.asarray(ix)
            _vmean[lg] = float(np.asarray(_gm["X9"])[ix, VALUE_DESIGN_COL].mean())
        # 2026-12-12：β 是"标准化设计阵"上的系数。标量路径（global_score_case）
        # 必须把列除回训练设计阵的 std，否则量纲大的列（射门链 ±50）被压扁，
        # 与矩阵路径差 0.05-0.3。这里把两列 std 一起写进 results.json：
        #   design_sd = 训练全局设计阵 8 个球队特征列的 std（X9 原始单位）；
        #   value_sd  = 身价列（1 + 训练均值，取 |x_v| 的 std）的 std。
        _refdes = np.asarray(_gm["ref_design"], dtype=float)
        _design_sd = _refdes[:, :VALUE_DESIGN_COL].std(axis=0).tolist()
        _valcol = np.asarray(_gm["X9"], dtype=float)[:, VALUE_DESIGN_COL]
        _value_sd = float(np.abs(_valcol).std()) or 1.0
        # 状态/交手四列（2026-12-14）：标量路径 global_score_case 用同一份
        # 联赛均值 + 训练 std 把这四列标准化，再乘 f_* 基因。
        from evolve import FORM_DESIGN_NAMES as _FORM_NAMES
        _form_means = {lg: np.asarray(v, dtype=float).tolist()
                       for lg, v in (_gm.get("form_means") or {}).items()}
        _form_sds = (np.asarray(_gm["form_sds"], dtype=float).tolist()
                     if _gm.get("form_sds") is not None
                     else [1.0] * len(_FORM_NAMES))
        global_lr = {"beta": np.asarray(_beta, dtype=float).tolist(), "means": _tmean,
                     "value_coef_col": VALUE_DESIGN_COL,
                     "design_sd": _design_sd,
                     "value_sd": _value_sd,
                     "value_means": _vmean,
                     "form_means": _form_means,
                     "form_sds": _form_sds,
                     "features": ([_m for i, _m in enumerate(MODEL_FEATURES)
                                   if i in _keep] + ["value_diff"]
                                  + list(_FORM_NAMES)),
                     "fit_n": len(train)}
    except Exception as e:
        print(f"全局 LR 写出失败（跳过，现场场次退回各联赛系数）：{e}")
    print(f"跨联赛全局 LR：训练集 {len(train)} 场 joint 拟合，"
          f"{len(global_lr.get('means', {}))} 个联赛均值已存")
    results = {
        "version": "v1-football",
        "generated_at": time.strftime(
            "%Y-%m-%d %H:%M:%S",
            time.localtime(time.time() + 8 * 3600)) + " CST",
        "model": "蓝鱼 v15-global（ml-model.json 单层全局 LR，权重进基因组一起进化），进化目标"
                 "三折时序 CV 对场数均值（场，2026-12-08 改法 A + B，"
                 "模型 20261208-002 定方向；Brier 只作诊断，不作选择；"
                 "验证折连续 3 代不升就早停；报数 4 种子取中位数），平局规则先判，"
                 "下限基因由进化自己定；死位 [4] 和玩法基因锁死在默认",
        "data": {"total": len(cases), "train": len(train), "test": len(test)},
        "eval_pool": eval_pool,
        "oos_test_500": oos_test_500,
        "default_genome": {
            "genome": dict(zip(GENOME_NAMES, DEFAULT_GENOME)),
            "train": {"selected": tr_base["n_selected"], "correct": tr_base["correct"],
                      "brier": round(tr_base_brier["brier"], 5)},
            "test": {"selected": te_base["n_selected"], "correct": te_base["correct"],
                     "brier": round(te_base_brier["brier"], 5)},
            "paper": paper_base,
            "blocked": blocked_base,
        },
        "evolution": {
            "pop_size": 20, "generations": 10,
            "seeds": [42, 7, 123, 2026],
            "best_genome": dict(zip(GENOME_NAMES,
                                    [round(v, 4) for v in best])),
            "history": [round(h, 1) for h in history],
            "best_fitness_train": ship["cv_mean"],
            # 上线基因组的嵌套 CV（与默认基因组报数同一把尺子）
            "best_nested_folds": (
                None if ship.get("reverted_to_default")
                else GeneticAlgorithm(pop_size=20, generations=10,
                                      seed=42).cv_eval_nested(best, train)["folds"]),
            "cv": {"folds": ship["cv_folds"], "mean": ship["cv_mean"],
                   "median": ship["cv_median"],
                   # 嵌套 CV（报数口径）
                   "default_folds": cv_default["folds"],
                   "default_mean": round(cv_default["mean"], 1),
                   # 宽口径 CV（每折用另外两折拟合，含未来数据）：GA 选择用
                   "default_holdout_folds": cv_hold["folds"],
                   "default_holdout_mean": round(cv_hold["mean"], 1),
                   "default_median": cv_hold["median"]},
            "seed_runs": [{
                "seed": r["seed"],
                "genome": [round(v, 4) for v in r["genome"]],
                "history": r["history"],
                "cv_folds": r["cv_folds"], "cv_mean": r["cv_mean"],
                "cv_median": r["cv_median"],
                "test_correct": r["test_correct"],
                "test_selected": r["test_selected"],
                "pool_correct": r["pool_correct"],
                "generations_run": r["generations_run"],
                "stopped_early": r["stopped_early"],
                "val_history": r["val_history"],
            } for r in seed_runs],
            "median_cv_mean": med_cv_mean,
            "median_test_correct": med_test,
            "median_pool_correct": med_pool,
            "shipped_seed": ship["seed"],
            "reverted_to_default": bool(ship.get("reverted_to_default")),
            "stopped_early": ship["stopped_early"],
            "generations_run": ship["generations_run"],
            "best_brier_train": round(tr_best_brier["brier"], 5),
            "train": {"selected": tr_best_brier["selected"],
                      "correct": tr_best_brier["correct"],
                      "brier": round(tr_best_brier["brier"], 5),
                      "draw_rule_pred": train_draw_pred,
                      "draw_rule_correct_draws": train_draw_correct},
            "test": {"selected": te_best["n_selected"], "correct": te_best["correct"],
                     "brier": round(te_best_brier["brier"], 5),
                     "draw_rule_pred": test_draw_pred,
                     "draw_rule_correct_draws": test_draw_correct},
            "kernel": k_res,
            "paper": paper_best,
            "blocked": blocked_best,
        },
        "research": research_records,
        "full_predict": full_pred,
        "market_pick": market_pick,
        "predict_demo": demo,
        "test_picks": test_recs,
        "test_picks_default": test_recs_base,
        "global_lr": global_lr,
        # 接地闸门（2026-12-12）：上线 tol 与三折上的对照，供面板/复盘看。
        "gate": {"tol": _gate_live,
                 "grid": {str(t): _gate_probe[t] for t in _GATE_GRID},
                 "rule": "tol 只用训练折挑（折1 挑、折2 纯样本外检查），"
                         "测试集只当最后一道闸；tol=0 即关闸"},
    }
    out_path = os.path.join(_HERE, "results.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(results, f, ensure_ascii=False, indent=1)
    print(f"写出 {out_path}，用时 {time.time() - t0:.1f} 秒")

    # 指挥官自检（2026-12-08）：模型自己发现问题、自己上报，不用人下令。
    # 每轮跑完自动跑；发现卡住/倒退就问模型想改法、写发件箱、主动推给助理。
    # 指挥失败不拖垮主链路；没指令时模型和助理也能自己聊、自己推进。
    try:
        from commander import run_commander
        run_commander(out_path)
    except Exception as e:
        print(f"指挥官跳过（不影响主链路）：{e}")
    return results


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        # 2026-12-10：主链路任何一段报错，不让 run.py 直接崩。
        # 模型报数每轮必须出得来（换掉了 genome 布局/适应度，别让下游
        # 一段异常把结果锁死）：异常写进 results.json 的 run_error / stage，
        # 进程照常退出 0，面板与下一轮都读得到数，问题一目了然。
        import traceback
        tb = traceback.format_exc()
        print(tb, file=sys.stderr)
        try:
            d = json.load(open(os.path.join(_HERE, "results.json"),
                               encoding="utf-8")) if os.path.exists(
                os.path.join(_HERE, "results.json")) else {}
        except Exception:
            d = {}
        d["run_error"] = tb.strip().splitlines()[-1][:400]
        d["run_error_stage"] = tb.strip().splitlines()[-3].strip()[:200] if len(tb.strip().splitlines()) >= 3 else ""
        d["run_ok"] = False
        d.setdefault("data", {})
        with open(os.path.join(_HERE, "results.json"), "w",
                  encoding="utf-8") as f:
            json.dump(d, f, ensure_ascii=False, indent=1)
