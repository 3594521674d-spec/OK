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
# 低把握的"可入串"下限（2026-12-10 用户要求）：
# 高把握凑不满时，可以拿低把握的补，但只补"概率高一点的"那种。
# 实测 11-15 号窗口：前 4 场 72-79%（高把握），第 5 场起 67/66/64/62/62/61/60，
# 第 12 场正好 60%，第 13 场掉到 59%。所以卡 0.60 —— 低于这个的不要。
MIN_FILL = 0.60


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

    # 串一：重点/推荐档，有几场串几场（最多 legs 场）
    p1 = [leg(x, i + 1) for i, x in enumerate(high[:legs])]
    # 串二：低把握里概率高的那批，有几场串几场（最多 legs 场）
    p2 = [leg(x, i + 1) for i, x in enumerate(lowfill[:legs])]

    out = {
        "meta": {
            "window": f"{dfrom} 至 {dto}",
            "rule": (f"串一 = 重点档(>={STRONG:.0%}) + 推荐档(主胜>="
                     f"{CUT_HOME:.0%} 客胜>={CUT_AWAY:.0%})；"
                     f"串二 = 低把握里把握>={MIN_FILL:.0%} 的。两串不混装，"
                     f"有几场串几场"),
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
