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
        feats, _ = rp.features(t["homeName"], t["awayName"],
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
        if diff:
            bad.append((t, "; ".join(diff)))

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
    return 0


if __name__ == "__main__":
    sys.exit(main())
