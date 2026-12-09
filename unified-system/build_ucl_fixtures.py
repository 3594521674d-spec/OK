"""把 ESPN 的欧冠赛程（/tmp/ucl-dec8-10.json）转成统一系统用的 fixtures。

- 只留窗口 2026-12-06T11:00+08:00 -> 2026-12-10T11:00+08:00 内的场。
- 时间转北京时间（+08:00）。
- 队名按 matches.js teams 表对 ID（人工核对过）；表里没有的队 ID 为 null，
  预测时用负数假 ID 跑模型（没数据，Elo 默认 1500），并标 nodata。
- 中文名过 clubnames.js，表里没有的留英文名，不自己编。
输出：ucl-fixtures.json（同目录）。
用法：python3 build_ucl_fixtures.py
"""
import json
import os
import sys
from datetime import datetime, timezone, timedelta

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from data_bridge import TeamNames  # noqa: E402

# ESPN displayName -> matches.js teams 表里的名字（人工核对过）
NAME_MAP = {
    "Viking FK": "Viking FK",
    "Feyenoord Rotterdam": "Feyenoord",
    "Villarreal": "Villarreal",
    "Sabah FK": "Sabah FC",
    "Bayern Munich": "FC Bayern München",
    "Slavia Prague": None,
    "Barcelona": "FC Barcelona",
    "Manchester City": "Manchester City",
    "Aston Villa": "Aston Villa",
    "Paris Saint-Germain": "Paris Saint-Germain",
    "Napoli": "SSC Napoli",
    "Club Brugge": None,
    "AS Roma": "AS Roma",
    "Sporting CP": None,
    "AEK Athens": None,
    "Galatasaray": None,
    "Manchester United": "Manchester United",
    "RB Leipzig": "RB Leipzig",
    "Slovan Bratislava": None,
    "Shakhtar Donetsk": None,
    "Real Betis": "Real Betis",
    "Como": "Como",
    "LASK Linz": None,
    "Fenerbahce": None,
    "VfB Stuttgart": "VfB Stuttgart",
    "Lille": "Lille OSC",
    "PSV Eindhoven": "PSV",
    "Atlético Madrid": "Club Atlético Madrid",
    "Arsenal": "Arsenal",
    "Real Madrid": "Real Madrid",
    "Borussia Dortmund": "Borussia Dortmund",
    "Internazionale": "FC Internazionale Milano",
    "Liverpool": "Liverpool",
    "FC Porto": "Porto",
    "Lens": "RC Lens",
    "Bodo/Glimt": "Bodo/Glimt",
}


def main():
    _src_path = os.environ.get("FOOTBALL_MATCHES") or os.path.join(
        os.path.dirname(os.path.abspath(__file__)),
        "..", "FOOTBALL", "dist", "data", "matches.js")
    src = open(_src_path,
               encoding="utf-8").read()
    data = json.loads(src.replace("export const ", "", 1).split("=", 1)[1].rsplit(";", 1)[0])
    teams = data["teams"]
    id_by_name = {t: i for i, t in enumerate(teams)}

    names = TeamNames()
    espn = json.load(open("/tmp/ucl-dec8-10.json", encoding="utf-8"))
    start = datetime(2026, 12, 6, 3, 0, tzinfo=timezone.utc)
    end = datetime(2026, 12, 10, 3, 0, tzinfo=timezone.utc)
    cst = timezone(timedelta(hours=8))
    out = []
    for e in espn.get("events", []):
        dt = datetime.fromisoformat(e["date"].replace("Z", "+00:00"))
        if not (start <= dt < end):
            continue
        comps = e.get("competitors", [])
        hn = next((t.get("displayName") for t in comps if t.get("homeAway") == "home"), None)
        an = next((t.get("displayName") for t in comps if t.get("homeAway") == "away"), None)
        if not hn or not an:
            continue
        hmapped = NAME_MAP.get(hn)
        amapped = NAME_MAP.get(an)
        hi = id_by_name.get(hmapped) if hmapped else None
        ai = id_by_name.get(amapped) if amapped else None
        local = dt.astimezone(cst)
        out.append({
            "date": local.strftime("%Y-%m-%d"),
            "time": local.strftime("%H:%M"),
            "league": "欧冠",
            "home": names.zh(hmapped) if hmapped else hn,
            "away": names.zh(amapped) if amapped else an,
            "home_en": hmapped or hn,
            "away_en": amapped or an,
            "hi": hi, "ai": ai,
            "src": "ESPN",
        })
    out.sort(key=lambda m: (m["date"], m["time"]))
    with open(os.path.join(_HERE, "ucl-fixtures.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print(f"窗口内欧冠：{len(out)} 场")
    for m in out:
        print(f"  {m['date']} {m['time']} {m['home']} vs {m['away']} "
              f"(hi={m['hi']}, ai={m['ai']})")


if __name__ == "__main__":
    main()
