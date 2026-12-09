#!/usr/bin/env python3
"""从 football-data.co.uk 的公开 CSV 建最小 matches.js（只含五大联赛）。

只做 build-five-leagues-2season.js 需要的那几列：日期、联赛、主客队、
比分、赔率（FD AvgH/AvgD/AvgA）。不拉 ESPN、不拉懂球帝、不拉 BSD、
不算 Elo——链路里用不到的都不做。

队名用 team_names / team_cn_full 跟 football-refresh.py 同一套
to_cn + canon 归一化，保证跟 shotagg / xg2025 / tm-values 里的
名字对得上（join 靠 build-shot2025.py 的 norm()）。

用法：
  python3 build-matches.py [--csv-dir DIR] [--out FILE]
默认 csv-dir 和 out 都在 data-update/work/ 下（跟 update-data.py 约定一致）。
只用标准库，不用 key。
"""
import argparse
import csv
import json
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _HERE)
import team_names as TN
import team_cn_full as TCF

LEAGUES = ["英超", "西甲", "德甲", "意甲", "法甲"]
# 跟 football-refresh.py 完全一致的联赛顺序：matches.js 的 leagues 表
# 按这个顺序过滤，leagueId 才能跟旧版对上（德甲 1、意甲 3、法甲 5、
# 英超 6、西甲 10）；cases 里 leagueId 只是存着，模型用联赛名，
# 但对上旧版能让 idx 完全一致，静态 per-idx 文件（首发/红牌/身价/
# ratings-cache）才不会错位。
LEAGUE_ORDER = ["巴甲", "德甲", "德乙", "意甲", "欧冠", "法甲", "英超", "英冠",
                "荷甲", "葡超", "西甲", "挪超", "亚冠精英", "德国杯", "荷兰杯",
                "意大利杯", "中超", "日职联", "韩K联", "泰超", "马超", "澳超"]
FD = {"E0": "英超", "SP1": "西甲", "D1": "德甲", "I1": "意甲", "F1": "法甲"}
# 赛季/联赛改成从 ../config.py 读（集中配置）；读不到时退回原默认值。
try:
    import os, sys
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    import config as _CFG
    SEASONS = tuple(_CFG.SEASONS)
    SEASON_LABEL = dict(_CFG.SEASON_LABEL)
except Exception:  # 极端情况下配置读不到，保持老行为
    SEASONS = ("2526", "2627")
    SEASON_LABEL = {"2526": "2025-26", "2627": "2026-27"}


def to_cn(name):
    if not name:
        return name
    fixed = TN.fix(name)
    if fixed in TN.CN:
        return TN.CN[fixed]
    if name in TN.CN:
        return TN.CN[name]
    if fixed in TCF.CN:
        return TCF.CN[fixed]
    if name in TCF.CN:
        return TCF.CN[name]
    return name


_REV = {}
for _en, _cn in TN.CN.items():
    _REV.setdefault(_cn, _en)


def canon(name):
    cn = to_cn(name)
    return _REV.get(cn, cn)


def parse_date(s):
    p = (s or "").strip().split("/")
    if len(p) != 3:
        return None
    dd, mm, yy = p
    yyyy = yy if len(yy) == 4 else "20" + yy
    return f"{yyyy}-{mm.zfill(2)}-{dd.zfill(2)}"


def _f(v):
    try:
        return float(v) if v not in (None, "") else None
    except (TypeError, ValueError):
        return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--csv-dir", default=os.path.join(_HERE, "work"))
    ap.add_argument("--out", default=os.path.join(_HERE, "work", "matches.js"))
    # 旧 cases 文件：拿它当顺序基准（见下）。没有就按 (date, league, home中文名) 排。
    ap.add_argument("--order-from", default=None)
    args = ap.parse_args()

    rows = []
    per_league = {lg: 0 for lg in LEAGUES}
    max_date = {}
    for season in SEASONS:
        for code, lg in FD.items():
            path = os.path.join(args.csv_dir, f"fd{season}-{code}.csv")
            if not os.path.exists(path):
                print(f"  缺 CSV：{path}，跳过")
                continue
            with open(path, encoding="utf-8-sig", newline="") as f:
                for r in csv.DictReader(f):
                    fthg = (r.get("FTHG") or "").strip()
                    ftag = (r.get("FTAG") or "").strip()
                    if fthg == "" or ftag == "":
                        continue  # 未开赛的不进
                    d = parse_date(r.get("Date") or "")
                    if not d:
                        continue
                    rows.append({
                        "season": SEASON_LABEL[season],
                        "league": lg,
                        "date": d,
                        "home": canon((r.get("HomeTeam") or "").strip()),
                        "away": canon((r.get("AwayTeam") or "").strip()),
                        # 中文名只用来排序：旧版 export_all 按 (date, league,
                        # home中文名) 排，home 当时是 to_cn() 后的中文名；
                        # 按英文 canon 名排会在同一天里排错位，cases 的 idx
                        # 就跟旧版对不上，静态 per-idx 文件全错位。
                        "home_cn": to_cn((r.get("HomeTeam") or "").strip()),
                        "hg": int(fthg),
                        "ag": int(ftag),
                        "oh": _f(r.get("AvgH")),
                        "od": _f(r.get("AvgD")),
                        "oa": _f(r.get("AvgA")),
                    })
                    per_league[lg] += 1
                    if d > max_date.get(lg, ""):
                        max_date[lg] = d
    # 顺序基准：cases 的 idx 是静态 per-idx 文件（首发/红牌/身价/
    # ratings-cache）的 join 键，idx 错位会让那些特征全张冠李戴。
    # 旧版 matches.js 的天内顺序没法从排序键反推（实测同一天里既不是
    # 按英文名、也不是按中文名、也不是按开球时间），所以直接拿现有
    # cases 文件当顺序基准：已有的比赛按它原来的相对顺序排，新比赛
    # （日期都在旧数据之后）追加到最后。这样 idx 跨轮次完全稳定。
    order = {}
    if args.order_from and os.path.exists(args.order_from):
        try:
            old_cases = json.load(open(args.order_from, encoding="utf-8"))["cases"]
            for i, c in enumerate(old_cases):
                order[(c["date"], c["league"], c["homeName"], c["awayName"])] = i
            log_n = len(order)
        except Exception as e:
            print(f"  读顺序基准失败 {type(e).__name__} {e}，退回日期排序")
            order = {}
            log_n = 0
    else:
        log_n = 0
    rows.sort(key=lambda m: (
        order.get((m["date"], m["league"], m["home"], m["away"]), 1 << 30),
        m["date"], m["league"], m["home_cn"]))
    if log_n:
        n_old = sum(1 for m in rows
                    if (m["date"], m["league"], m["home"], m["away"]) in order)
        print(f"  顺序基准：现有 cases {log_n} 场，其中 {n_old} 场按原顺序，"
              f"{len(rows) - n_old} 场新比赛追加到最后")
    leagues = LEAGUE_ORDER  # 全表 22 个：leagueId 跟旧版对上（德甲 1、意甲 3、
    # 法甲 5、英超 6、西甲 10）；没比赛的联赛只是占位，不影响 cases。
    teams = sorted({m["home"] for m in rows} | {m["away"] for m in rows})
    t_idx = {t: i for i, t in enumerate(teams)}
    l_idx = {lg: i for i, lg in enumerate(leagues)}
    matches = [[
        m["date"], l_idx[m["league"]], t_idx[m["home"]], t_idx[m["away"]],
        m["hg"], m["ag"],
        None, None, None, None,  # hst/ast/hxg/axg：链路不用，留空
        m["oh"], m["od"], m["oa"],
    ] for m in rows]
    out = {"teams": teams, "leagues": leagues, "matches": matches,
           "seasons": sorted({m["season"] for m in rows})}
    with open(args.out, "w", encoding="utf-8") as f:
        f.write("export const DATA = " + json.dumps(
            out, ensure_ascii=False, separators=(",", ":")) + ";\n")
    print(f"matches.js: {len(matches)} 场，{len(teams)} 队，"
          f"各联赛 {per_league}，最大日期 {max_date}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
