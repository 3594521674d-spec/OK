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

    2026-12-10 修：未来场次的 p / side_prob 是下限整形后的数——病态输入
    （主客极端、平局 max）会被压成 3%/3%/94% 这种同一组数，单看这张尺子
    排序会塌成按日期。这里优先用 raw 概率排序（模型自己的置信度），raw
    几乎全是 0/1 尖峰（也是病态输入），所以 raw 也并列时，用「raw 尖峰
    被压回去多少」当次序：raw 越接近 0.5、这次预测越没有把握；同一批
    1.0 里，只有真把两条边全压没的才排前。两步都不读赔率。
    """
    fate = item.get("favored")
    pr = item.get("p_raw")
    idx = {"主胜": 0, "平局": 1, "客胜": 2}.get(fate)
    if idx is not None and isinstance(pr, list) and len(pr) == 3:
        try:
            # 用 raw 的对数优势：ln(本边) - ln(次高边)，越大越有把握；
            # 并列的 1.0 之间由次高边的量级分先后。
            a = max(float(pr[idx]), 1e-4)
            b = sorted(float(x) for x in pr)[-2]
            return a - max(b, 1e-4)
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

    win = [x for x in pool if dfrom <= x["date"] <= dto]
    win = [x for x in win if x.get("favored") != "平局"]

    # 2026-12-10 修：tier / side_prob 都是按四舍五入到 4 位存的，
    # 72.0% 这种卡在门槛上的会被判成"低把握"。这里先按存储值重算一遍
    # tier，把 recommended / tier 字段覆盖掉，免得面板和顺序不一致。
    for x in win:
        t, nm = _tier(x)
        x["tier"] = nm
        x["recommended"] = (t <= 1)

    # 分三组：重点/推荐（高把握） → 可补的低把握（>=MIN_FILL） → 太低的（不要）
    good = [x for x in win if _tier(x)[0] <= 1]
    fill = [x for x in win if _tier(x)[0] == 2 and _side_prob(x) >= MIN_FILL]
    too_low = [x for x in win if _tier(x)[0] == 2 and _side_prob(x) < MIN_FILL]

    good.sort(key=lambda x: (-_side_prob(x), x["date"]))
    fill.sort(key=lambda x: (-_side_prob(x), x["date"]))
    # 高把握用完再用可补的
    good = good + fill

    # 2026-12-10 用户口径（最终版）：两个串子按档位分开，不混装。
    #   串一 = 重点档 + 推荐档（高把握），有几场串几场
    #   串二 = 低把握里概率高的那批（>=MIN_FILL），有几场串几场
    # 两串互不挪用：串一不拿低把握补，串二也不往上蹭高把握的场。
    legs = args.legs
    high = [x for x in win if _tier(x)[0] <= 1]
    lowfill = [x for x in win if _tier(x)[0] == 2 and _side_prob(x) >= MIN_FILL]
    high.sort(key=lambda x: (-_side_prob(x), x["date"]))
    lowfill.sort(key=lambda x: (-_side_prob(x), x["date"]))
    picked = high            # 串一用高把握
    not_enough = len(high) < legs or len(lowfill) < legs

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

    # 2026-12-10 用户口径（最终）：**只有一个 10 串 1**。
    # 从能买的场次里，按模型给这一边（胜平负）的概率从高到低取前 10 场，
    # 串成一串；不按档位拆两串、不拿低把握挑着凑。
    ten = sorted([x for x in win if x.get("favored") != "平局"],
                 key=lambda x: (-_side_prob(x), x["date"]))[:max(legs, 10)]
    p1 = [leg(x, i + 1) for i, x in enumerate(ten)]
    p2 = []

    out = {
        "meta": {
            "window": f"{dfrom} 至 {dto}",
            "rule": ("10串1：能买的未来场次里，按模型给这一边（胜平负）的"
                     "概率从高到低取前 10 场，串成一串"),
            "window_matches": len(win),
            "good_matches": len(good),
            "high_matches": len(good) - len(fill),
            "fill_matches": len(fill),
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

    print(f"窗口 {dfrom} ~ {dto}：{len(win)} 场")
    print(f"  高把握 {len(good) - len(fill)} 场，可补低把握 {len(fill)} 场"
          f"（>={MIN_FILL:.0%}），太低的排除 {len(too_low)} 场")
    for name, arr in (("串一", p1), ("串二", p2)):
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
    print(f"串一（重点/推荐）{len(p1)} 场；串二（低把握>= {MIN_FILL:.0%}）"
          f"{len(p2)} 场 —— 各按各的，有几场串几场")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
