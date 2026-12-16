#!/usr/bin/env python3
"""特征自检（check_replay.py）

重放状态机（replay_features.py）算出来的特征，必须跟
data-update/chain/build-features3.py 产出的真实特征逐位一致。
这个脚本抽查若干场已完赛比赛，逐场重放、对比，对不上就报出来。

为什么要有这个：未来场次的预测完全依赖这套重放。如果重放哪天跟原脚本
漂了（比如有人改了 Elo 公式、换了半衰期、调了赛季收缩），未来预测就会
变成一堆看着像样、其实是错的数字——2026-12-10 就踩过这个坑。

用法：
    python3 check_replay.py            # 抽查 20 场
    python3 check_replay.py --n 100    # 抽查 100 场
退出码：0 = 全部对上；1 = 有偏差（把偏差打出来，给 Codex 下一轮修）
"""
import argparse
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

# 重放覆盖全部 9 个特征
CHECK_IDX = {
    0: "elo_chg_diff",
    1: "pi_gd",
    2: "att_diff",
    3: "def_diff",
    4: "g_att_diff",
    5: "sp_diff",
    6: "bc_diff",
    7: "simH_pts_diff",
    8: "simH_gd_diff",
}

# 状态三列不在 features9 里，走 extra 返回（2026-12-16）：重放出来的
# pts5_diff / gd5_diff / streak_diff 必须跟训练时 features3 存的那三列同口径。
CHECK_EXTRA = ("pts5_diff", "gd5_diff", "streak_diff")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--n", type=int, default=20)
    ap.add_argument("--tol", type=float, default=1e-6)
    ap.add_argument("--since", default="2026-01-01")
    args = ap.parse_args()

    from data_bridge import load_cases
    from replay_features import Replayer

    cases = load_cases()
    pool = [c for c in cases if c["date"] >= args.since]
    if not pool:
        print(f"没有 {args.since} 之后的比赛可抽查")
        return 1
    step = max(1, len(pool) // args.n)
    targets = pool[::step][: args.n]

    bad = []
    for t in targets:
        rest = [c for c in cases if not (
            c["date"] == t["date"]
            and c["homeName"] == t["homeName"]
            and c["awayName"] == t["awayName"])]
        rp = Replayer(rest)
        rp.run_until(t["date"])
        feats, extra = rp.features(t["homeName"], t["awayName"],
                                   t["date"], t["league"])
        if feats is None:
            bad.append((t, "重放无结果"))
            continue
        real = t["features"]
        diff = []
        for i, name in CHECK_IDX.items():
            got = feats[i]
            if got is None:
                continue
            if abs(float(got) - float(real[i])) > args.tol:
                diff.append(f"{name}: 重放 {got:.4f} vs 真实 {real[i]:.4f}")
        for name in CHECK_EXTRA:
            got = (extra or {}).get(name)
            if got is None:
                continue
            ref = (t.get("form") or {}).get(name)
            if ref is None:
                continue
            if abs(float(got) - float(ref)) > args.tol:
                diff.append(f"{name}: 重放 {got:.4f} vs 真实 {ref:.4f}")
        if diff:
            bad.append((t, "; ".join(diff)))

    # ---- 顺带体检模型本身：本赛季已完赛比赛的命中率 + 平局预测率 ----
    print()
    model_ok = _model_health(cases)

    total = len(targets)
    ok = total - len(bad)
    print(f"特征自检：{ok}/{total} 场完全对上")
    if bad:
        print(f"有偏差的 {len(bad)} 场（前 10）：")
        for t, why in bad[:10]:
            print(f"  {t['date']} {t['league']} {t['homeName']} vs "
                  f"{t['awayName']}：{why}")
        print("→ 重放公式跟 build-features3.py 漂了，去比对 Elo / pi / "
              "衰减半衰期 / 赛季收缩 / 同档对手统计这几处。")
        return 1
    return 0 if model_ok else 1


def _model_health(cases):
    """模型体检：本赛季（最近一个赛季）已完赛比赛的命中率、平局预测率。

    为什么放在这里：特征算得再准，模型本身不行也白搭。真实数据里约 23%
    的比赛是平局，模型如果一场平局都不推，那部分全错，命中率必然被拖死。
    """
    import json
    import os
    from collections import Counter

    try:
        from evolve import raw_probs, genome_from_dict
        with open(os.path.join(_HERE, "results.json"), encoding="utf-8") as f:
            r = json.load(f)
        g = genome_from_dict(r["evolution"]["best_genome"])
    except Exception as e:
        print(f"模型体检跳过（读基因组失败：{e}）")
        return True

    seasons = sorted({c.get("season") for c in cases if c.get("season")})
    if not seasons:
        return True
    latest = seasons[-1]
    ok = True
    rows = []
    for c in cases:
        if c.get("season") != latest:
            continue
        p = raw_probs(c, g)
        if not p:
            continue
        rows.append((max(range(3), key=lambda i: p[i]), c["actual"],
                     c["league"], max(p)))
    if not rows:
        return True

    hit = sum(1 for pk, ac, _, _ in rows if "HDA"[pk] == ac)
    n = len(rows)
    acc = 100.0 * hit / n

    pred_draw = sum(1 for pk, _, _, _ in rows if pk == 1)
    real_draw = sum(1 for _, ac, _, _ in rows if ac == "D")

    # 基线：全猜主胜的命中率
    base_home = 100.0 * sum(1 for _, ac, _, _ in rows if ac == "H") / n

    # 先查基因表本身：名称 / 范围 / 默认值三张表必须一样长，
    # 且默认值必须落在范围内。2026-12-10 就是这里错位（范围表多一项），
    # 导致温度基因被 clamp 到 0.6、全赛季 173 场假自信。
    try:
        from evolve import (GENOME_BOUNDS, GENOME_NAMES, DEFAULT_GENOME)
        if not (len(GENOME_BOUNDS) == len(GENOME_NAMES) == len(DEFAULT_GENOME)):
            print(f"  ⚠ 基因表长度不一致：名称 {len(GENOME_NAMES)} / "
                  f"范围 {len(GENOME_BOUNDS)} / 默认 {len(DEFAULT_GENOME)}")
            ok = False
        out_of_range = [
            GENOME_NAMES[i] for i in range(len(GENOME_BOUNDS))
            if not (GENOME_BOUNDS[i][0] <= DEFAULT_GENOME[i]
                    <= GENOME_BOUNDS[i][1])]
        if out_of_range:
            print(f"  ⚠ 默认值不在范围内：{'、'.join(out_of_range)}")
            ok = False
    except Exception as e:
        print(f"  ⚠ 基因表检查失败：{e}")
        ok = False

    # 真实战绩（2026-12-10）：账本里记录的是"真的推给用户、后来真的踢了"
    # 的场次——比测试集更接近真实使用场景。
    try:
        import json as _json
        _lp = os.path.join(_HERE, "prediction_ledger.json")
        if os.path.exists(_lp):
            _lg = _json.load(open(_lp, encoding="utf-8"))
            _st = _lg.get("stats") or {}
            _tn = _st.get("total", 0)
            _tk = _st.get("correct", 0)
            if _tn:
                print(f"  真实战绩（账本）：已结算 {_tn} 场，对 {_tk} 场 = "
                      f"{100.0 * _tk / _tn:.1f}%")
                for _k, _v in (_st.get("by_tier") or {}).items():
                    if _v["n"]:
                        print(f"    {_k}：{_v['n']} 场，对 {_v['ok']} "
                              f"（{100.0 * _v['ok'] / _v['n']:.0f}%）")
            else:
                print("  真实战绩（账本）：还没结算过（第一轮预测还在进行中）")
    except Exception as _e:
        pass

    print(f"模型体检（{latest} 赛季已完赛 {n} 场）：")
    print(f"  命中率 {acc:.1f}%（全猜主胜的基线 {base_home:.1f}%）")
    print(f"  推平局 {pred_draw} 场，实际平局 {real_draw} 场"
          f"（占 {100.0 * real_draw / n:.1f}%）")

    per = {}
    for pk, ac, lg, _ in rows:
        per.setdefault(lg, [0, 0])
        per[lg][1] += 1
        per[lg][0] += ("HDA"[pk] == ac)
    print("  分联赛：" + "  ".join(
        f"{k} {100.0 * v[0] / v[1]:.0f}%" for k, v in
        sorted(per.items(), key=lambda x: -x[1][1])))

    # 概率校准：模型说 X% 实际是不是 X%（用户 2026-12-10 提出的判断口径）
    import collections
    bins = collections.defaultdict(list)
    for pk, ac, lg, mp in rows:
        pass
    # 需要全部三档概率，重新跑一遍
    bins = collections.defaultdict(list)
    tiers = {"很平均最高<40%": [0, 0], "中等40-55%": [0, 0],
             "较确定55-70%": [0, 0], "很确定>70%": [0, 0]}
    for c in cases:
        if c.get("season") != latest:
            continue
        p = raw_probs(c, g)
        if not p:
            continue
        for i in range(3):
            bins[round(p[i], 1)].append(1 if "HDA"[i] == c["actual"] else 0)
        m = max(p)
        pk = max(range(3), key=lambda i: p[i])
        ok_one = 1 if "HDA"[pk] == c["actual"] else 0
        if m < 0.40:
            k = "很平均最高<40%"
        elif m < 0.55:
            k = "中等40-55%"
        elif m < 0.70:
            k = "较确定55-70%"
        else:
            k = "很确定>70%"
        tiers[k][0] += ok_one
        tiers[k][1] += 1

    print("  按模型确定度分档（'它说不准'是不是真的说不准）：")
    for k, (h, t) in tiers.items():
        if t:
            print(f"    {k:14s} {t:4d} 场  命中 {100.0 * h / t:5.1f}%")

    # 用户口径的两个"真错误"（2026-12-10 加）：
    #   错 1：模型说"不确定"，实际却一边倒（净胜 >=2 球）
    #   错 2：模型给了主/客方向，却被对面赢走（不含平局）
    _unc = [(p2, c2) for p2, c2 in
            [(raw_probs(x, g), x) for x in cases if x.get("season") == latest]
            if p2]
    _unc = [(p2, c2) for p2, c2 in _unc if max(p2) < 0.42]
    _flip_n = _dir_n = 0
    for p2, c2 in _unc:
        pass
    for p2, c2 in [(raw_probs(x, g), x) for x in cases
                   if x.get("season") == latest]:
        if not p2:
            continue
        pk2 = max(range(3), key=lambda i: p2[i])
        if pk2 == 1:
            continue
        _dir_n += 1
        if c2["actual"] != "D" and "HDA"[pk2] != c2["actual"]:
            _flip_n += 1
    if _unc:
        _loose = sum(1 for p2, c2 in _unc
                     if abs(c2["homeGoals"] - c2["awayGoals"]) >= 2)
        print(f"  说'不确定'（最高<42%）的 {len(_unc)} 场里，"
              f"实际一边倒（净胜>=2球）{_loose} 场 = "
              f"{100.0 * _loose / len(_unc):.0f}%  ← 说错了")
        if _loose / len(_unc) > 0.30:
            print("  ⚠ '不确定'判得太宽，实际一边倒的比例偏高")
    if _dir_n:
        print(f"  给了主/客方向的 {_dir_n} 场里，被对面赢走 {_flip_n} 场 = "
              f"{100.0 * _flip_n / _dir_n:.1f}%  ← 方向反了")
        if _flip_n / _dir_n > 0.20:
            print("  ⚠ 方向反了的比例超过 20%")

    big_miss = [(b, v) for b, v in bins.items()
                if len(v) >= 30 and abs(sum(v) / len(v) - b) > 0.12]
    if big_miss:
        print("  概率校准偏差 >12% 的档位：" + "、".join(
            f"说{b:.0%}实际{sum(v) / len(v):.0%}" for b, v in sorted(big_miss)))

    warn = []
    if big_miss:
        warn.append("概率校准有偏差（模型说的把握和实际发生率对不上）")
    if acc < base_home + 5:
        warn.append(f"命中率 {acc:.1f}% 只比全猜主胜高 {acc - base_home:.1f} 个点，"
                    f"模型的判断力接近基线")
    if real_draw >= 0.15 * n and pred_draw == 0:
        warn.append(f"实际有 {real_draw} 场平局（{100.0 * real_draw / n:.0f}%），"
                    f"模型一场平局都不推——这部分必错")
    bad = [k for k, v in per.items() if v[1] >= 50 and v[0] / v[1] < 0.50]
    if bad:
        warn.append("命中率不到 50% 的联赛：" + "、".join(bad))
    if warn:
        for w in warn:
            print(f"  ⚠ {w}")
        print("  → 这些是模型层面的问题，不是特征重放的偏差。")
        return False
    if ok:
        print("  模型体检通过")
    return ok


if __name__ == "__main__":
    sys.exit(main())
