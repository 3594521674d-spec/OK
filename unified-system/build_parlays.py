#!/usr/bin/env python3
"""把未来场次预测整理成面板串子（parlays.json）

规则（2026-12-10，按用户最终要求改）：
- 只串"高把握"的场：**只要推荐档以内的**，低把握的一律不进串子。
- 推荐档门槛：推主胜 >= 72%、推客胜 >= 60%（实测这两条线下命中 70%+）
- 优先级：重点档（>=78%）最高，其次推荐档
- 两个串子：凑够 6 场就串六串一；不够就按实际场数串（四串一/五串一都行），
  **绝不拿低把握的场凑数**
- 只买胜平负；推平局的不要（串子买单场平局不划算，模型也选不到）
- 窗口默认：明天起 5 天

输出：parlays.json
    {"meta": {...},
     "parlay1": [..], "parlay2": [..],
     "not_enough": true/false,     # 场次不够两个满六串
     "excluded_low": N}            # 因为低把握被排除的场次数

用法：
    python3 build_parlays.py
    python3 build_parlays.py --from 2026-12-11 --to 2026-12-15
    python3 build_parlays.py --legs 6        # 每串场数（默认 6）
"""
import argparse
import json
import os
from datetime import datetime, timedelta, timezone

_HERE = os.path.dirname(os.path.abspath(__file__))
PRED = os.path.join(_HERE, "upcoming-predictions.json")
OUT = os.path.join(_HERE, "parlays.json")

# 推荐档门槛（与 predict-upcoming.py 一致）
CUT_HOME = 0.72
CUT_AWAY = 0.60
STRONG = 0.78


def _side_prob(item):
    return float(item.get("side_prob") or item.get("favored_prob") or 0.0)


def _tier(item):
    """返回 (档位序号, 档位名)。数字越小越优先。0=重点 1=推荐 2=低把握"""
    if item.get("favored") == "平局":
        return 9, "平局"
    p = _side_prob(item)
    if p >= STRONG:
        return 0, "重点"
    cut = CUT_HOME if item.get("favored") == "主胜" else CUT_AWAY
    if p >= cut:
        return 1, "推荐"
    return 2, "低把握"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--from", dest="dfrom", default=None)
    ap.add_argument("--to", dest="dto", default=None)
    ap.add_argument("--legs", type=int, default=6, help="每串几场（默认 6）")
    args = ap.parse_args()

    with open(PRED, encoding="utf-8") as f:
        pred = json.load(f)
    pool = pred.get("all") or pred.get("picks") or []

    today = datetime.now(timezone(timedelta(hours=8))).date()
    dfrom = args.dfrom or (today + timedelta(days=1)).isoformat()
    dto = args.dto or (today + timedelta(days=5)).isoformat()

    win = [x for x in pool if dfrom <= x["date"] <= dto]
    win = [x for x in win if x.get("favored") != "平局"]

    # 只留推荐档以内（重点 + 推荐），低把握一律不要
    good = []
    low = []
    for x in win:
        t, _ = _tier(x)
        if t <= 1:
            good.append(x)
        else:
            low.append(x)

    good.sort(key=lambda x: (_tier(x)[0], -_side_prob(x), x["date"]))

    n_parlay = 2
    legs = args.legs
    need = legs * n_parlay
    picked = good[:need]
    not_enough = len(picked) < need

    def leg(item, no):
        t, name = _tier(item)
        return {
            "no": no,
            "date": item["date"],
            "league": item["league"],
            "home": item["home"],
            "away": item["away"],
            "pick": item["favored"],
            "prob": round(_side_prob(item), 4),
            "certainty": item.get("certainty", ""),
            "tier": name,          # 重点 / 推荐
            "recommended": True,   # 进了串子的都是推荐档以内
        }

    p1 = [leg(x, i + 1) for i, x in enumerate(picked[:legs])]
    p2 = [leg(x, i + 1) for i, x in enumerate(picked[legs:legs * 2])]

    out = {
        "meta": {
            "window": f"{dfrom} 至 {dto}",
            "rule": (f"只串高把握场（重点>= {STRONG:.0%} / "
                     f"推荐：主胜>={CUT_HOME:.0%} 客胜>={CUT_AWAY:.0%}），"
                     f"低把握的不进串子"),
            "window_matches": len(win),
            "good_matches": len(good),
            "excluded_low": len(low),
            "model": "蓝鱼 v15-global · 只用实力/xG/状态/首发/身价，不看赔率",
            "generated_at": datetime.now(timezone(timedelta(hours=8))).strftime(
                "%Y-%m-%d %H:%M:%S CST"),
        },
        "parlay1": p1,
        "parlay2": p2,
        "not_enough": not_enough,
        "excluded_low": len(low),
    }
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)

    print(f"窗口 {dfrom} ~ {dto}：{len(win)} 场")
    print(f"  高把握（重点/推荐）{len(good)} 场，低把握排除 {len(low)} 场")
    for name, arr in (("串一", p1), ("串二", p2)):
        if not arr:
            print(f"{name}：无场次")
            continue
        print(f"{name}（{len(arr)} 串 1）：")
        for l in arr:
            print(f"  {l['date']} {l['league']} {l['home']} vs {l['away']} "
                  f"买{l['pick']} {l['prob']:.0%} [{l['tier']}]")
    if not_enough:
        print(f"⚠ 高把握场只有 {len(good)} 场，凑不满两个 {legs} 串 1，"
              f"已按实际场数出串（没拿低把握的凑）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
