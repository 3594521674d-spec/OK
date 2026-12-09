#!/usr/bin/env python3
"""把未来场次预测整理成面板串子（parlays.json）

读 upcoming-predictions.json 里的全部场次，按日期窗口筛出要串的比赛，
挑"把握最高"的若干场串成串子。

规则（2026-12-10 用户要求）：
- 两个六串一（parlay1 / parlay2），各 6 场
- 只从指定日期窗口里挑（默认 11-15 号）
- 只买胜平负；推平局的场不要（串子没法买单场平局以外的）
- 优先挑"推荐档"的场内（主胜>=72% / 客胜>=60%），不够再从高把握往下降
- 队名中文；串子里只报比赛和买哪边，不报百分比（面板规则）

输出：parlays.json
    {"meta": {...}, "parlay1": [6 场], "parlay2": [6 场], "backup": [备用场]}

用法：
    python3 build_parlays.py                    # 默认 11-15 号
    python3 build_parlays.py --from 12-11 --to 12-15
"""
import argparse
import json
import os
from datetime import datetime, timedelta, timezone

_HERE = os.path.dirname(os.path.abspath(__file__))
PRED = os.path.join(_HERE, "upcoming-predictions.json")
OUT = os.path.join(_HERE, "parlays.json")

LEGS_PER_PARLAY = 6
N_PARLAYS = 2

# 推荐档门槛（与 predict-upcoming.py 一致）
CUT_HOME = 0.72
CUT_AWAY = 0.60

SIDE_IDX = {"主胜": 0, "平局": 1, "客胜": 2}


def _side_prob(item):
    """取"买边"那条的实际概率。favored 记的是最热那条，
    但串子要的是"买这条"的概率——两处一致时就是它。"""
    return float(item.get("side_prob") or item.get("favored_prob") or 0.0)


def _is_recommended(item):
    side = item.get("favored")
    if side == "平局":
        return False
    cut = CUT_HOME if side == "主胜" else CUT_AWAY
    return _side_prob(item) >= cut


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--from", dest="dfrom", default=None,
                    help="窗口起始 YYYY-MM-DD，默认明天")
    ap.add_argument("--to", dest="dto", default=None,
                    help="窗口结束 YYYY-MM-DD，默认起始 +4 天")
    args = ap.parse_args()

    with open(PRED, encoding="utf-8") as f:
        pred = json.load(f)
    pool = pred.get("all") or pred.get("picks") or []

    today = datetime.now(timezone(timedelta(hours=8))).date()
    dfrom = args.dfrom or (today + timedelta(days=1)).isoformat()
    dto = args.dto or (today + timedelta(days=5)).isoformat()

    # 窗口筛选
    sel = [x for x in pool if dfrom <= x["date"] <= dto]
    sel = [x for x in sel if x.get("favored") != "平局"]

    # 分两层：推荐档优先，其次按把握从高到低
    rec = [x for x in sel if _is_recommended(x)]
    rest = [x for x in sel if not _is_recommended(x)]
    rec.sort(key=lambda x: (-_side_prob(x), x["date"]))
    rest.sort(key=lambda x: (-_side_prob(x), x["date"]))
    ordered = rec + rest

    need = LEGS_PER_PARLAY * N_PARLAYS
    picked = ordered[:need]
    backup = ordered[need:need + 6]

    def leg(item, no):
        return {
            "no": no,
            "date": item["date"],
            "league": item["league"],
            "home": item["home"],
            "away": item["away"],
            "pick": item["favored"],
            "prob": round(_side_prob(item), 4),
            "certainty": item.get("certainty", ""),
            "recommended": _is_recommended(item),
        }

    p1 = [leg(x, i + 1) for i, x in enumerate(picked[:LEGS_PER_PARLAY])]
    p2 = [leg(x, i + 1) for i, x in enumerate(
        picked[LEGS_PER_PARLAY:LEGS_PER_PARLAY * 2])]

    n_rec = sum(1 for x in picked if _is_recommended(x))

    out = {
        "meta": {
            "window": f"{dfrom} 至 {dto}",
            "rule": (f"{N_PARLAYS} 个 {LEGS_PER_PARLAY} 串 1，只买胜平负，"
                     f"从窗口内按把握从高到低取；推荐档"
                     f"（主胜>={CUT_HOME:.0%} / 客胜>={CUT_AWAY:.0%}）优先"),
            "window_matches": len(sel),
            "recommended_in_picks": n_rec,
            "model": "蓝鱼 v15-global · 只用实力/xG/状态/首发/身价，不看赔率",
            "generated_at": datetime.now(timezone(timedelta(hours=8))).strftime(
                "%Y-%m-%d %H:%M:%S CST"),
        },
        "parlay1": p1,
        "parlay2": p2,
        "backup": [leg(x, i + 1) for i, x in enumerate(backup)],
    }
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)

    print(f"窗口 {dfrom} ~ {dto}：{len(sel)} 场可串")
    print(f"其中推荐档 {sum(1 for x in sel if _is_recommended(x))} 场")
    for name, arr in (("串一", p1), ("串二", p2)):
        print(f"{name}（{len(arr)} 场）：")
        for l in arr:
            flag = "" if l["recommended"] else "  (低把握)"
            print(f"  {l['date']} {l['league']} {l['home']} vs {l['away']} "
                  f"买{l['pick']} {l['prob']:.0%}{flag}")
    if not p1 or not p2:
        print("⚠ 场次不够，串不满两串")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
