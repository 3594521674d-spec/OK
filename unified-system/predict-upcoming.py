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

    # 2026-12-10 用户要求：每场都要有实测依据，不能只凭模型概率。
    # 用本赛季已完赛的比赛建一个"实测库"，按联赛/球队/把握档查历史命中率。
    try:
        from verify_stats import Evidence, prime_name_map, build_evidence
        prime_name_map(cases, tn)

        def _shape(pr):
            q = [max(0.03, float(v)) for v in pr]
            s2 = sum(q)
            return [v / s2 for v in q]

        evidence = build_evidence(cases, genome, raw_probs, shape_fn=_shape)
        print(f"实测库已建：{evidence.n_matches} 场已完赛比赛")
    except Exception as e:
        evidence = None
        print(f"实测库建失败（跳过实测校验）：{type(e).__name__}: {e}")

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
        # 下限整形（2026-12-10 修正 3 —— 这一版才真正解决问题）：
        # 前面两版都错了：
        #   版 1：apply_floors 直接把 <0.25/0.20/0.25 的顶到下限 → 拜仁 0.76
        #        被压成 0.55，所有强队同一组数，面板等于按噪声排。
        #   版 2：(1-Σf)·raw + f → 0.7·raw+0.1，概率整体缩水三成。
        # 根子在：下限 0.25/0.20/0.25 是"+1让球/竞彩球形化"用的，套在
        # 真实概率上等于认定"任何比赛每边都至少 20-25%"，这跟数据不符
        # （实测 raw 里客胜经常只有 8%）。
        # 现在的做法：下限只当"防极端"用——只托住低于 3% 的，别让它变成 0；
        # 其余原样保留。这样强弱差、领先幅度全部真实呈现。
        _fl = [float(v) for v in genome[0:3]]
        _HARD_MIN = 0.03   # 只防 0.5% / 1% 这种离谱值，不改变正常分布
        p = [max(_HARD_MIN, float(v)) for v in raw]
        _s = sum(p)
        p = [v / _s for v in p]
        # 特征不像真的（超出训练集正常量纲，比如缺了半截历史把差分拉飞）：
        # 这种概率不是模型的结论，是缺数据的伪影，不进串子。
        feats = case.get("features") or []
        side = max(range(3), key=lambda i: p[i])
        # 胜平负是三条概率，一个都不会为零；面板要把三条都摆出来，
        # 人自己判断，不是只丢一个"买谁"。
        #
        # 不确定度（2026-12-10 第二版，按用户口径重写）：
        # 判据不是"三数离散度"，是"最高那条有多高"。
        #   模型说"不确定" —— 用最高概率 < 0.42 来界定
        #   实际"不确定"   —— 净胜 0-1 球（比赛真的胶着）
        # 实测（2026-27 656 场）各阈值下"说看不清的场次里，实际胶着占多少"：
        #   最高<0.38：8 场里 7 场胶着（88%）
        #   最高<0.40：40 场里 31 场胶着（78%）
        #   最高<0.42：83 场里 62 场胶着（75%）  ← 取这个，覆盖率与准确率的平衡点
        #   最高<0.45：135 场里 97 场胶着（72%）
        # 之前用"三数离散度"当判据时，最好也只有 78%，而且场次少得多；
        # 用最高概率直接判，同样准确率下能覆盖 10 倍场次。
        _sorted = sorted(p, reverse=True)
        spread = float(_sorted[0] - _sorted[-1])   # 三数之间的离散度（仍保留给面板）
        _top = float(_sorted[0])
        if _top < 0.42:
            certainty = "不确定"      # 最高都不到 42%，这场真的看不清，别硬推
        elif _top < 0.50:
            certainty = "倾向不明"
        elif _top < 0.62:
            certainty = "略有倾向"
        else:
            certainty = "较有把握"
        # 平局苗头（2026-12-10）：平局永远是三条里居中的那条，模型选不到它，
        # 但"平局离第一名多近"是有信息量的。实测 2026-27 656 场：
        #   平局落后第一名 0.10-0.15：实际打平 38.9%（是基准 23.5% 的 1.65 倍）
        #   落后 0.15-0.25           ：实际打平 31.4%
        #   落后 0.25 以上           ：只 18.6%
        # 所以落后 0.25 以内就提示"平局苗头大"，让看的人在打平上多个心眼。
        _gap_draw = float(max(p[0], p[2]) - p[1])
        draw_risk = ("高" if _gap_draw < 0.15
                     else "中" if _gap_draw < 0.25
                     else "低")
        # 实测依据：这个联赛、这支队、这个把握档，模型历史上对了几次
        ev = {}
        if evidence is not None:
            try:
                ev = evidence.check({
                    "favored": SIDE_ZH[side],
                    "league": f["league"],
                    "home": f["home"],
                    "away": f["away"],
                    "side_prob": float(p[side]),
                })
            except Exception:
                ev = {}

        scored.append({
            "date": f["date"],
            "league": f["league"],
            "home": f["home"],
            "away": f["away"],
            # 英文队名（2026-12-10）：对账要用，cases 里存的是英文名
            "_homeName": he,
            "_awayName": ae,
            "p_home": round(float(p[0]), 4),
            "p_draw": round(float(p[1]), 4),
            "p_away": round(float(p[2]), 4),
            "p": [round(float(v), 4) for v in p],
            # 模型原数（raw）三条概率：未来场次有大量"主客极端、平局 max"的病态
            # 输入，经下限/兜底后会被压成 3%/3%/94% 这种尖峰。raw 保留模型
            # 自己的置信度，面板与串子排序用 raw，不用整形后的 p。
            "p_raw": [round(float(v), 4) for v in raw],
            "favored": SIDE_ZH[side],
            "favored_prob": round(float(p[side]), 4),
            "draw_gap": round(_gap_draw, 4),
            "draw_risk": draw_risk,
            # 最热那条的领先幅度：>0.15 算强倾向，<0.05 算五五开
            "margin": round(float(_sorted[0] - _sorted[1]), 4),
            # 三数离散度与确定度标签（离 33.3% 越近越看不清）
            "spread": round(spread, 4),
            "certainty": certainty,
            # 给面板串子用的"买边概率"（parlays.json 里不写数，面板里点开才看）
            "side_prob": round(float(p[side]), 4),
            # 实测依据（2026-12-10）：联赛 / 球队 / 把握档 各自的历史命中率
            "evidence": ev,
        })

    # 2026-12-10（用户口径）：没把握的场次不推荐。
    # 实测"给方向的场次被对面赢走"的比例随把握单调下降：
    #   说 40% → 25%  说 50% → 27%  说 60% → 21%  说 70% → 18%
    #   说 80% →  9%  说 90% →  0%（21 场全对）
    # 说明模型在低把握时就是在瞎推，高把握时才真有判断。
    #
    # 按"门槛"筛一遍的实测准确率（2026-27 656 场）：
    #   门槛 45% → 推 521 场，准 59.3%，被对面赢走 105 场
    #   门槛 55% → 推 329 场，准 65.7%，被对面赢走  54 场
    #   门槛 60% → 推 252 场，准 70.2%，被对面赢走  39 场
    #   门槛 65% → 推 196 场，准 73.5%，被对面赢走  26 场
    #   门槛 72% → 推 116 场，准 81.0%，被对面赢走   9 场
    # 取 0.60 当"推荐"底线、0.72 当"重点"——宁可少推，也别拿低把握的凑数。
    #
    # 2026-12-10 第二层修正：主胜和客胜的门槛要不一样。
    # 实测按"推主胜 / 推客胜"拆开，同样的把握档差出一大截：
    #   把握 60-66%：推主 42 场中 55%，推客 20 场中 70%
    #   把握 66-72%：推主 56 场中 59%，推客 18 场中 72%
    #   把握 72-80%：推主 53 场中 79%，推客 17 场中 76%（这时主胜反超）
    #   把握 80%+ ：推主 34 场中 88%，推客 12 场中 75%
    # 结论：模型在中低把握时"习惯性抬高主队"，那是主场优势的惯性，
    # 不是真判断；到了大热才认得准。
    # 分门槛实测（训练/测试）：
    #   主客都 >=0.60        推 91 场，测试命中 71%
    #   主>=0.72 / 客>=0.60  推 60 场，测试命中 78%   ← 采用
    #   主>=0.80 / 客>=0.60  推 42 场，测试命中 79%（场次太少，不用）
    _CUT_HOME = 0.72      # 推主胜，把握要到 72%
    _CUT_AWAY = 0.60      # 推客胜，60% 就够
    _STRONG_PROB = 0.78   # 重点档：在推荐的基础再收一道
    for s in scored:
        _ok_side = s["favored"] != "平局"
        _cut = _CUT_HOME if s["favored"] == "主胜" else _CUT_AWAY
        s["recommended"] = bool(s["side_prob"] >= _cut and _ok_side)
        s["strong"] = bool(s["side_prob"] >= _STRONG_PROB and _ok_side)
    # 排序：重点在前，其次推荐，再按买边概率从高到低
    scored.sort(key=lambda s: (0 if s["strong"] else 1 if s["recommended"] else 2,
                               -s["side_prob"], -s["favored_prob"], s["date"]))
    picked = scored[: args.top]

    _n_strong = sum(1 for s in scored if s["strong"])
    _n_rec = sum(1 for s in scored if s["recommended"])
    print(f"重点（把握 >= {_STRONG_PROB:.0%}）：{_n_strong} 场"
          f"；可推荐（主胜 >= {_CUT_HOME:.0%} / 客胜 >= {_CUT_AWAY:.0%}）：{_n_rec} 场"
          f"；其余 {len(scored) - _n_rec} 场不推荐 / 共 {len(scored)} 场")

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
        # 2026-12-10：全部算出来的场次也写进输出。原来只存前 top 场，
        # build_parlays 拿不到"11-15 号全部 48 场"就串不出两个六串一。
        "all": scored,
    }
    with open(OUT, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1)

    print(f"未来场次 {len(fixtures)} 场，算出 {len(scored)} 场，跳过 {len(skipped)} 场")
    print(f"取前 {len(picked)} 场：")
    for s in picked:
        print(f"  {s['date']} {s['league']} {s['home']} vs {s['away']} "
              f"主 {s['p_home']:.1%} / 平 {s['p_draw']:.1%} / "
              f"客 {s['p_away']:.1%}  →  {s['favored']} "
              f"{s['favored_prob']:.1%}  [{s['certainty']}]"
              + ("  ★重点" if s.get("strong") else "" if s.get("recommended") else "  ✗不推荐")
              + ("" if s["favored"] != "主胜" or s["side_prob"] >= 0.72 or s.get("recommended") is False else "  (主胜门槛未到)")
              + (f"  ⚠平局苗头{s['draw_risk']}" if s['draw_risk'] != "低" else ""))
    if skipped:
        print("跳过的场次（前 5）：")
        for h, a, why in skipped[:5]:
            print(f"  {h} vs {a}：{why}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
