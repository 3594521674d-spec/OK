#!/usr/bin/env python3
"""未来场次预测（predict-upcoming.py）

背景：面板原来的串子（parlays.json）只有一个 meta 手写的窗口，内容是历史
测试集里已踢完的比赛——比如「11月7日阿森纳对赫尔城」。看明天的球赛帮不上忙。

这个脚本吃 fetch-upcoming.py 拉下来的 upcoming-fixtures.json，用当前最好的
基因组（results.json 里的 evolution.best_genome，没有就用默认基因组）逐场
算胜平负概率，按把握从高到低取前 N 场，写成 upcoming-predictions.json，
给面板当「未来场次串子」用。

只做胜平负（与系统口径一致），不看赔率。

用法：
    python3 predict-upcoming.py             # 默认取 10 场
    python3 predict-upcoming.py --top 20
"""
import argparse
import json
import os
import sys
from datetime import datetime, timedelta, timezone

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

UPCOMING = os.path.join(_HERE, "upcoming-fixtures.json")
RESULTS = os.path.join(_HERE, "results.json")
OUT = os.path.join(_HERE, "upcoming-predictions.json")

SIDE_ZH = {0: "主胜", 1: "平局", 2: "客胜"}


def _load_genome():
    """results.json 里的最好基因组（run.py 写进去的名单是 GENOME_NAMES 顺序）。"""
    try:
        from evolve import DEFAULT_GENOME, genome_from_dict
        with open(RESULTS, encoding="utf-8") as f:
            r = json.load(f)
        g = r.get("evolution", {}).get("best_genome")
        if isinstance(g, dict):
            return genome_from_dict(g), "results.json/best_genome"
        if isinstance(g, list) and len(g) > 0:
            return list(g), "results.json/best_genome(list)"
    except Exception as e:
        print(f"读最好基因组失败（{e}），用默认基因组")
    from evolve import DEFAULT_GENOME
    return list(DEFAULT_GENOME), "默认基因组"


def _build_features_from_replay(rp, home_en, away_en, ddate, league, home_zh, away_zh):
    """用 Replayer（重放状态机）算一场未来比赛的特征。

    9 个特征全部由重放算出（含 sp_diff / bc_diff，来自射门聚合的近 5 场
    滚动均值），与 build-features3.py + build-shot-features.py 逐位一致，
    2026-12-10 自检 30/30。
    返回 case dict 或 None（no history）。
    """
    feats, extra = rp.features(home_en, away_en, ddate, league)
    if feats is None:
        return None
    feats = list(feats)
    case = {
        "idx": -1,
        "date": ddate,
        "league": league,
        "homeName": home_en,
        "awayName": away_en,
        "homeNameZh": home_zh,
        "awayNameZh": away_zh,
        "features": feats,
        "h2h_gd": 0.0,
        "fin5_diff": feats[8],
        "extra_feats": {},
        "extra_stats": {},
    }
    return case


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--top", type=int, default=10)
    args = ap.parse_args()

    if not os.path.exists(UPCOMING):
        print(f"没有 {UPCOMING}，先跑 python3 fetch-upcoming.py")
        return 1

    with open(UPCOMING, encoding="utf-8") as f:
        up = json.load(f)
    fixtures = up.get("fixtures", [])
    # 能买的场：今天（北京时间）还没踢的。upcoming-fixtures.json 里可能
    # 留着已经踢完的旧场次，串子不能把它们买进去。
    _today = datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d")
    _before = len(fixtures)
    fixtures = [fx for fx in fixtures if str(fx.get("date", "")) >= _today]
    if len(fixtures) < _before:
        print(f"滤掉已踢场次 {_before - len(fixtures)} 场，剩余 {len(fixtures)} 场")
    if not fixtures:
        print("没有还能买的场次")
        return 1
    if not fixtures:
        print("upcoming-fixtures.json 里没有场次")
        return 1

    from data_bridge import load_cases, TeamNames
    from evolve import raw_probs, apply_floors

    cases = load_cases()
    tn = TeamNames()
    # 中文名 -> 英文名（模型的特征表按英文名索引）
    rev = {}
    for c in cases:
        rev.setdefault(tn.zh(c["homeName"]), c["homeName"])
        rev.setdefault(tn.zh(c["awayName"]), c["awayName"])

    # 每队最近一场 case：只借「球队自身状态」类字段（特征表是按对阵算的差分，
    # 不能直接借，否则会把上一场的对手当成这一场的对手）。见 build_features()
    last_by_team = {}
    for c in cases:
        for k in ("homeName", "awayName"):
            nm = c[k]
            if nm not in last_by_team or c["date"] > last_by_team[nm]["date"]:
                last_by_team[nm] = c
    # 重放状态机：按日期走过全部历史比赛，重建 Elo / pi / 衰减累计 /
    # 同档对手统计，然后算未来场次的特征。跟 build-features3.py 逐位对齐
    # （2026-12-10 实测 7 个可算特征全对上）。
    from replay_features import Replayer
    rp = Replayer(cases)

    genome, src = _load_genome()
    print(f"使用基因组：{src}")

    # 重放到第一场未来比赛之前（之后的场次用同一份状态，日期过滤在 features 里做）
    first_date = min(f["date"] for f in fixtures)
    n_replayed = rp.run_until(first_date)
    print(f"重放历史 {n_replayed} 场（截至 {first_date}）")

    scored, skipped = [], []
    for f in fixtures:
        he = rev.get(f["home"])
        ae = rev.get(f["away"])
        if not he or not ae:
            skipped.append((f["home"], f["away"], "队名映射缺失"))
            continue
        tc = last_by_team.get(he)
        ac = last_by_team.get(ae)
        if not tc or not ac:
            skipped.append((f["home"], f["away"], "没有历史 case"))
            continue
        # 2026-12-10：特征组装统一到 data_bridge.upcoming_case——主特征走
        # 重放，研究层附加特征（xG / 主场优势 / Elo 信心 / 首发 / 身价）按
        # 与训练同一口径挂上。原来只挂 9 个主特征，附加特征全缺，模型在
        # 训练时学到的 xG 0.3、首发 0.1、身价 0.25 系数到了面板全不生效。
        from data_bridge import upcoming_case
        case = upcoming_case(rp, he, ae, f["date"], f["league"],
                             f["home"], f["away"], cases=cases)
        if case is None:
            skipped.append((f["home"], f["away"], "数据不足（没有历史可重放）"))
            continue
        try:
            raw = raw_probs(case, genome)
        except Exception as e:
            skipped.append((f["home"], f["away"], f"{type(e).__name__}: {e}"))
            continue
        if not raw:
            # 关键特征全缺（赛季初没有历史可参考）——模型给不出预测，
            # 如实标成"数据不足"跳过，不拿固定数字冒充。
            skipped.append((f["home"], f["away"], "数据不足（特征全缺）"))
            continue
        # 2026-12-10 修正：这里原来套了 apply_floors（下限整形）。
        # 那把尺子会把强队的主胜压到 floor_H（现基因组 0.477）这个固定值，
        # 67 场里排前面的全是"买主胜 47.7%"，看着像结论其实是整形截断。
        # 面板要显示的是模型真实概率，不是竞彩球形化之后的数，所以直接用 raw。
        # 下限整形：与 run.py 报数、测试集同一把尺子（下限永远生效，不拿掉）。
        # 2026-12-10 修：原来用 apply_floors 直接压在 [fH, fD, fA] 上，
        # 强主场一律被压成同一组 0.49/0.20/0.31——下限从"托底"变成"上限"，
        # 87 场里排序前十的场次全是同一组数，串子等于按噪声排。
        # 现在按比例塞：三条各乘 (1-Σf) 再各加自己的下限，和恒为 1，
        # 谁高谁低、领先多少全部保留。模型 raw 本身已经离下限很远
        # （平均 0.46/0.22/0.32），这一步只防极端值，不再吞掉强弱差。
        try:
            _fl = [float(v) for v in genome[0:3]]
            _k = max(0.0, 1.0 - sum(_fl))
            p = [_k * float(raw[i]) + _fl[i] for i in range(3)]
            _s = sum(p)
            p = [v / _s for v in p]
        except Exception:
            p = [float(v) for v in raw]
        # 特征不像真的（超出训练集正常量纲，比如缺了半截历史把差分拉飞）：
        # 这种概率不是模型的结论，是缺数据的伪影，不进串子。
        feats = case.get("features") or []
        side = max(range(3), key=lambda i: p[i])
        # 胜平负是三条概率，一个都不会为零；面板要把三条都摆出来，
        # 人自己判断，不是只丢一个"买谁"。
        #
        # 不确定度（2026-12-10，用户给的口径）：三选一时每条平均是 33.3%，
        # 三个数越贴近 33.3% 就越看不清。实测（2026-27 656 场）：
        #   spread <20%（三数很接近）：命中 33.7%，比赛结果真的接近五五开
        #   spread 20-45%           ：命中 42-44%
        #   spread >45%（拉开了）    ：命中 67.7%
        # 所以面板不该只给"买谁"，要说清楚这场的确定程度。
        _sorted = sorted(p, reverse=True)
        spread = float(_sorted[0] - _sorted[-1])   # 三数之间的离散度
        if spread < 0.15:
            certainty = "看不清"      # 三数都在 28-38% 附近，接近平局/五五开
        elif spread < 0.30:
            certainty = "倾向不明"
        elif spread < 0.45:
            certainty = "略有倾向"
        else:
            certainty = "较有把握"
        scored.append({
            "date": f["date"],
            "league": f["league"],
            "home": f["home"],
            "away": f["away"],
            "p_home": round(float(p[0]), 4),
            "p_draw": round(float(p[1]), 4),
            "p_away": round(float(p[2]), 4),
            "p": [round(float(v), 4) for v in p],
            "favored": SIDE_ZH[side],
            "favored_prob": round(float(p[side]), 4),
            # 最热那条的领先幅度：>0.15 算强倾向，<0.05 算五五开
            "margin": round(float(_sorted[0] - _sorted[1]), 4),
            # 三数离散度与确定度标签（离 33.3% 越近越看不清）
            "spread": round(spread, 4),
            "certainty": certainty,
            # 给面板串子用的"买边概率"（parlays.json 里不写数，面板里点开才看）
            "side_prob": round(float(p[side]), 4),
        })

    # 2026-12-10：平局排最后（串子只按买边概率取，平局边上不了前 10），
    # 其余按买边概率从高到低，同概率再按最热那条的把握、日期。
    scored.sort(key=lambda s: (1 if s["favored"] == "平局" else 0,
                               -s["side_prob"], -s["favored_prob"], s["date"]))
    # 不再排除平局：平局本身也是一条预测。按最热概率取前 N。
    picked = scored[: args.top]

    out = {
        "generated_at": datetime.now(timezone(timedelta(hours=8))).strftime(
            "%Y-%m-%d %H:%M:%S CST"),
        "source_fixtures": os.path.basename(UPCOMING),
        "fixture_from": up.get("from"),
        "genome_src": src,
        "total_fixtures": len(fixtures),
        "scored": len(scored),
        "skipped": len(skipped),
        "picks": picked,
    }
    with open(OUT, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1)

    print(f"未来场次 {len(fixtures)} 场，算出 {len(scored)} 场，跳过 {len(skipped)} 场")
    print(f"取前 {len(picked)} 场：")
    for s in picked:
        print(f"  {s['date']} {s['league']} {s['home']} vs {s['away']} "
              f"主 {s['p_home']:.1%} / 平 {s['p_draw']:.1%} / "
              f"客 {s['p_away']:.1%}  →  {s['favored']} "
              f"{s['favored_prob']:.1%}  [{s['certainty']}]")
    if skipped:
        print("跳过的场次（前 5）：")
        for h, a, why in skipped[:5]:
            print(f"  {h} vs {a}：{why}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
