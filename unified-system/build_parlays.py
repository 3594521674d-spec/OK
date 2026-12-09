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
    # 2026-12-10 修：原来只读 picks 里预存的 10 场（predict-upcoming 按
    # 最短的一条串子取 top 10），再排一遍——等于在 10 场里排序，永远还是
    # 那 10 场。现在按"模型给这个买边的实际概率"对全部能买场次排序：
    # 偏平局的买边概率藏在 p_draw 里（picks 的 favored 只记最热那条），
    # 这里按 favored 标签从 p 里取对应那条，取满 10 场。
    _side_idx = {"主胜": 0, "平局": 1, "客胜": 2}
    pool = []
    for s in pred.get("picks", []):
        if str(s.get("date", "")) < today:
            continue
        p = s.get("p") or [s.get("p_home"), s.get("p_draw"), s.get("p_away")]
        side = s.get("favored") or ""
        prob = s.get("favored_prob")
        if p and side in _side_idx and p[_side_idx[side]] is not None:
            prob = p[_side_idx[side]]
        pool.append((float(prob or 0), s))
    pool.sort(key=lambda t: (-t[0], t[1].get("date", "")))
    picks = [s for _prob, s in pool]
    legs = []
    for i, s in enumerate(picks[:N_LEGS], 1):
        legs.append({
            "no": i,
            "date": s["date"],
            "league": s.get("league", ""),
            "home": s["home"],
            "away": s["away"],
            "pick": s.get("favored", ""),
            # 面板只显示哪场买哪边；这两个字段留着给状态区和调试看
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
