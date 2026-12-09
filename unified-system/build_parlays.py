#!/usr/bin/env python3
"""把未来场次预测整理成面板串子（parlays.json）

读 upcoming-predictions.json（predict-upcoming.py 按模型概率算好的未来场次），
只留还能买的场（今天及以后的日期、胜平负没踢），按"最有把握那条"的概率从高到低
取 10 场，串成一个 10串1，写进 parlays.json 的 parlay1。

规则（panel-skill.md）：一个串子、10 场、只买胜平负、队名中文、
串子里只报比赛和买哪边；不报百分比、不报除法。
"""
import json
import os
from datetime import datetime, timedelta, timezone

_HERE = os.path.dirname(os.path.abspath(__file__))
PRED = os.path.join(_HERE, "upcoming-predictions.json")
OUT = os.path.join(_HERE, "parlays.json")
N_LEGS = 10


def main():
    with open(PRED, encoding="utf-8") as f:
        pred = json.load(f)
    today = datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d")
    picks = [s for s in pred.get("picks", []) if str(s.get("date", "")) >= today]
    picks.sort(key=lambda s: (-float(s.get("favored_prob") or 0), s.get("date", "")))
    legs = []
    for i, s in enumerate(picks[:N_LEGS], 1):
        legs.append({
            "no": i,
            "date": s["date"],
            "league": s.get("league", ""),
            "home": s["home"],
            "away": s["away"],
            "pick": s.get("favored", ""),
        })
    out = {
        "meta": {
            "window": "未来场次，按模型概率从高到低取前 10 场",
            "model": "蓝鱼 v15-global · 只用实力/xG/状态/首发/身价，不看赔率",
            "generated_at": datetime.now(timezone(timedelta(hours=8))).strftime(
                "%Y-%m-%d %H:%M:%S CST"),
        },
        "parlay1": legs,
    }
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print(f"写出 {OUT}：{len(legs)} 场")
    for m in legs:
        print(f"  {m['date']} {m['league']} {m['home']} vs {m['away']} 买{m['pick']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
