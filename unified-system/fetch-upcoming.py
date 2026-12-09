#!/usr/bin/env python3
"""未来赛程抓取（fetch-upcoming.py）

背景：面板原来的赛程来自 FOOTBALL/dist/data/fixtures.js（懂球帝竞彩，
由另一台虚拟机每 2 小时推）。2026-12-06 之后那个推送停了，fixtures.js
里只剩 5 场 12-08 的旧数据，面板串子只能从历史测试集里挑已踢完的比赛。

这个脚本改成从 openfootball 的公开 JSON 拉五大联赛赛程：
    https://raw.githubusercontent.com/openfootball/football.json/master/2026-27/<code>.json
    （不通时自动回落 jsdelivr 镜像）
只留「今天及以后、且还没有比分」的场次，队名过一遍 clubnames / team_names
的中文映射，写成 unified-system/upcoming-fixtures.json，给面板和预测用。

输出格式：
{
  "generated_at": "...",
  "source": "openfootball",
  "from": "2026-12-09",
  "days": 14,
  "count": 123,
  "fixtures": [
    {"date": "2026-12-10", "league": "英超", "leagueCode": "en.1",
     "home": "曼城", "away": "富勒姆",
     "homeEn": "Manchester City FC", "awayEn": "Fulham FC"}
  ]
}

用法：
    python3 fetch-upcoming.py             # 默认取今天起 14 天
    python3 fetch-upcoming.py --days 30   # 取 30 天
    python3 fetch-upcoming.py --all       # 全赛季所有未赛场次
"""
import argparse
import json
import os
import sys
import urllib.request
from datetime import datetime, timedelta, timezone

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

OUT = os.path.join(_HERE, "upcoming-fixtures.json")
SEASON = os.environ.get("FB_SEASON_DIR", "2026-27")

# openfootball 的文件代码 -> 中文联赛名（与 cases 里一致）
LEAGUES = {
    "en.1": "英超",
    "es.1": "西甲",
    "de.1": "德甲",
    "it.1": "意甲",
    "fr.1": "法甲",
}

SOURCES = [
    "https://raw.githubusercontent.com/openfootball/football.json/master/{season}/{code}.json",
    "https://cdn.jsdelivr.net/gh/openfootball/football.json@master/{season}/{code}.json",
    "https://fastly.jsdelivr.net/gh/openfootball/football.json@master/{season}/{code}.json",
]


def _fetch(code, timeout=25):
    for tpl in SOURCES:
        url = tpl.format(season=SEASON, code=code)
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                raw = r.read().decode("utf-8")
            if raw.strip().startswith("{"):
                return json.loads(raw), url
        except Exception as e:
            print(f"  [{code}] {url.split('/')[2]} 失败: {type(e).__name__}")
            continue
    return None, None


def _to_cn(name):
    """英文队名 -> 中文。用 data_bridge.TeamNames（跟模型同一套映射）。"""
    try:
        from data_bridge import TeamNames
        tn = TeamNames()
        zh = tn.zh(name)
        return zh or name
    except Exception:
        return name


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=14)
    ap.add_argument("--all", action="store_true")
    args = ap.parse_args()

    today = datetime.now(timezone(timedelta(hours=8))).date()
    limit = None if args.all else today + timedelta(days=args.days)

    out = []
    for code, league in LEAGUES.items():
        data, src = _fetch(code)
        if not data:
            print(f"{league}（{code}）拉取失败，跳过")
            continue
        ms = data.get("matches", [])
        n_ok = 0
        for m in ms:
            d = m.get("date")
            if not d:
                continue
            try:
                dt = datetime.strptime(d, "%Y-%m-%d").date()
            except ValueError:
                continue
            if dt < today:
                continue
            if limit and dt > limit:
                continue
            if m.get("score"):
                continue
            out.append({
                "date": d,
                "league": league,
                "leagueCode": code,
                "home": _to_cn(m.get("team1", "")),
                "away": _to_cn(m.get("team2", "")),
                "homeEn": m.get("team1", ""),
                "awayEn": m.get("team2", ""),
            })
            n_ok += 1
        print(f"{league}（{code}）：{n_ok} 场未赛（源 {src.split('/')[2]}）")

    out.sort(key=lambda x: (x["date"], x["league"], x["home"]))
    payload = {
        "generated_at": datetime.now(timezone(timedelta(hours=8))).strftime(
            "%Y-%m-%d %H:%M:%S CST"),
        "source": "openfootball/football.json",
        "from": today.isoformat(),
        "days": None if args.all else args.days,
        "count": len(out),
        "fixtures": out,
    }
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=1)
    print(f"写出 {OUT}：{len(out)} 场")
    return 0


if __name__ == "__main__":
    sys.exit(main())
