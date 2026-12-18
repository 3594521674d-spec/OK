#!/usr/bin/env python3
"""把未来场次预测整理成面板串子（parlays.json）

规则（2026-12-10 用户最终口径）：
- **只做一个 10 串 1**：能买的未来场次里，按模型给这一边（胜平负）的概率
  从高到低取前 10 场，串成一串。
- 只买胜平负；平局不买（模型选不到平局，串子也不买平局）。
- 不按档位拆串、不拿低把握另起一串。
- 窗口默认：明天起 5 天（与工作流一致）。

输出：parlays.json
    {"meta": {...}, "parlay1": [10 场], "parlay2": []}

用法：
    python3 build_parlays.py
    python3 build_parlays.py --from 2026-12-11 --to 2026-12-15
    python3 build_parlays.py --legs 10       # 串子场数（默认 10：一个 10 串 1）

2026-12-10 用户口径改版：**只做一个 10 串 1**，从能买的场次里按模型给
这一边的概率从高到低取前 10 场；不再按档位拆两个六串一。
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
# 低把握的"可入串"下限（2026-12-10 用户要求）：
# 高把握凑不满时，可以拿低把握的补，但只补"概率高一点的"那种。
# 实测 11-15 号窗口：前 4 场 72-79%（高把握），第 5 场起 67/66/64/62/62/61/60，
# 第 12 场正好 60%，第 13 场掉到 59%。所以卡 0.60 —— 低于这个的不要。
MIN_FILL = 0.60


def _side_prob(item):
    """这一边（胜平负）的模型概率。

    只用模型自己逐场给的概率（p_raw，全局设计阵 + 状态四列 + softmax
    温度算出来的真实胜平负概率），不读任何赔率、不混市场概率。
    """
    fate = item.get("favored")
    pr = item.get("p_raw")
    idx = {"主胜": 0, "平局": 1, "客胜": 2}.get(fate)
    # 2026-12-14：模型 raw 现在是逐场校准过的真实概率（全局设计阵 + 状态
    # 四列 + softmax 温度），不再是 0/1 尖峰。排序与档位直接用这个数——
    # 以前 "raw 是尖峰、优先用对数优势" 的老逻辑会把模型概率只用来看
    # 尖峰间的次序，等于把已校准的概率又打回成一团。raw 不在时退回
    # 存下来的 side_prob / favored_prob。
    if idx is not None and isinstance(pr, list) and len(pr) == 3:
        try:
            return float(pr[idx])
        except (TypeError, ValueError):
            pass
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
    ap.add_argument("--legs", type=int, default=10,
                    help="串子几场（默认 10：一个 10 串 1）")
    args = ap.parse_args()

    with open(PRED, encoding="utf-8") as f:
        pred = json.load(f)
    pool = pred.get("all") or pred.get("picks") or []

    today = datetime.now(timezone(timedelta(hours=8))).date()
    dfrom = args.dfrom or (today + timedelta(days=1)).isoformat()
    dto = args.dto or (today + timedelta(days=5)).isoformat()

    # 2026-12-18: 串子是「能买的全部未来场次」——不按 5 天窗口截断再补低把握。
    # 以前只拿明天起 5 天（20 场）再排序，窗口外 24 场里 8 场概率比窗口内
    # 第 1 名以下的高，却被迫拿 54% 的场凑满 10 场。现在缺省 dfrom/dto 不设限：
    # 只要日期 >= 今天（还没开赛）、方向不是平局，就按模型概率取前 10 场；
    # 显式传 --from/--to 仍按窗口查（保留旧用法）。
    all_dates = sorted(x["date"] for x in pool if x.get("date"))
    if not args.dfrom and not args.dto:
        dfrom = today.isoformat()
        dto = all_dates[-1] if all_dates else today.isoformat()
    win = [x for x in pool if x["date"] >= dfrom and x["date"] <= dto]
    win = [x for x in win if x.get("favored") != "平局"]

    # 2026-12-10 修：tier / side_prob 都是按四舍五入到 4 位存的，
    # 72.0% 这种卡在门槛上的会被判成"低把握"。这里先按存储值重算一遍
    # tier，把 recommended / tier 字段覆盖掉，免得面板和顺序不一致。
    for x in win:
        t, nm = _tier(x)
        x["tier"] = nm
        x["recommended"] = (t <= 1)

    # 分三组（只用于 meta 报数）：高把握 / 可补低把握 / 太低的
    good = [x for x in win if _tier(x)[0] <= 1]
    fill = [x for x in win if _tier(x)[0] == 2 and _side_prob(x) >= MIN_FILL]
    too_low = [x for x in win if _tier(x)[0] == 2 and _side_prob(x) < MIN_FILL]
    good_cnt = len(good)

    legs = args.legs

    def leg(item, no):
        t, name = _tier(item)
        ev = item.get("evidence") or {}
        lg = ev.get("league") or {}
        tm = ev.get("team") or {}
        bd = ev.get("band") or {}
        return {
            "no": no,
            "date": item["date"],
            "league": item["league"],
            "home": item["home"],
            "away": item["away"],
            "pick": item["favored"],
            "prob": round(_side_prob(item), 4),
            "certainty": item.get("certainty", ""),
            "tier": name,          # 重点 / 推荐 / 低把握
            # 实测依据（2026-12-10 用户要求：每场都要实测，不只看直觉）
            "ev_league": {"rate": lg.get("rate"), "n": lg.get("n")},
            "ev_team": {"rate": tm.get("rate"), "n": tm.get("n"),
                        "kind": tm.get("kind")},
            "ev_band": {"rate": bd.get("rate"), "n": bd.get("n")},
            "ev_verdict": ev.get("verdict"),
        }

    # 2026-12-10 用户口径（最终，2026-12-14 收口）：**只有一个 10 串 1**。
    # 从能买的场次里，按模型给这一边（胜平负）的概率从高到低取前 10 场，
    # 串成一串；不按档位拆两串、不拿低把握挑着凑、不因凑不满就改场数。
    ten = sorted([x for x in win if x.get("favored") != "平局"],
                 key=lambda x: (-_side_prob(x), x["date"]))[:legs]
    p1 = [leg(x, i + 1) for i, x in enumerate(ten)]
    p2 = []
    not_enough = len(ten) < legs

    out = {
        "meta": {
            "window": f"{all_dates[0] if all_dates else dfrom} 至 {all_dates[-1] if all_dates else dto}",
            "rule": ("10串1：能买的未来场次里，按模型给这一边（胜平负）的"
                     "概率从高到低取前 10 场，串成一串"),
            "window_matches": len(win),
            "good_matches": good_cnt,
            "high_matches": good_cnt,
            "fill_matches": len(fill) + len(too_low),
            "excluded_low": len(too_low),
            "model": "蓝鱼 v15-global · 只用实力/xG/状态/首发/身价，不看赔率",
            "generated_at": datetime.now(timezone(timedelta(hours=8))).strftime(
                "%Y-%m-%d %H:%M:%S CST"),
        },
        "parlay1": p1,
        "parlay2": p2,
        "not_enough": not_enough,
        "excluded_low": len(too_low),
    }
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)

    print(f"窗口 {dfrom} ~ {dto}：{len(win)} 场可买（非平局方向）")
    print(f"  高把握 {good_cnt} 场，低把握 {len(fill) + len(too_low)} 场")
    for name, arr in (("串一", p1),):
        if not arr:
            print(f"{name}：无场次")
            continue
        print(f"{name}（{len(arr)} 串 1）：")
        for l in arr:
            et = l.get("ev_team") or {}
            el = l.get("ev_league") or {}
            def _pct(v):
                return '—' if v is None else ('%.0f%%' % (v * 100))
            print(f"  {l['date']} {l['league']} {l['home']} vs {l['away']} "
                  f"买{l['pick']} {l['prob']:.1%} [{l['tier']}]"
                  f"  实测: 联赛{_pct(el.get('rate'))}({el.get('n') or 0}场)"
                  f" 该队{_pct(et.get('rate'))}({et.get('n') or 0}场)")
    print(f"串一 {len(p1)} 场（一个 10 串 1，按模型概率前 {len(p1)} 场）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
