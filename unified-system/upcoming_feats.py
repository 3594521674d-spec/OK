"""未来场次的全预测特征（upcoming_feats.py）。

库里比赛的特征在 full-predict-features.json 里按 idx 存着，未来场次
没 idx、没比分，得现算：只用这场之前已打完的联赛历史（杜绝前视），
口径与 work/full_predict_build.py 完全一致：
  角球率 / 红牌率：近 10 场，向联赛均值收缩

2026-12-08 05:51 郝爷令：进球期望值已删，这里不再算、不再出进球期望；
角球率/红牌率还算（红牌玩法还在，角球率留给底数/实际数对表）。

队名：CSV 里是英文名（Fiorentina、Vallecano、Ath Bilbao……），
窗口/赛程文件里是中文名。中文 -> CSV 英文名的映射见 zh_team_map.json，
由 build_zh_map() 生成：赛程 fixtures.js（中文名 + 队 ID）->
matches.js teams 表（队 ID -> 库里英文名）-> redcard_build 自举映射
（库里英文名 -> CSV 英文名，110 支队、0 冲突）。
对不上映射的队不静默归零：feat_for 返回 None，调用方只用胜平负推，
并在输出里标出来。
"""
import csv
import glob
import json
import os
import re
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
_WORK = os.path.join(_HERE, "work")
if _WORK not in sys.path:
    sys.path.insert(0, _WORK)

HIST = "/home/hatch/workspace/football-history/raw"
MATCHES_JS = "/home/hatch/workspace/strategy-repos/FOOTBALL/dist/data/matches.js"
FIXTURE_PATHS = (
    "/tmp/fixtures-latest.js",
    "/home/hatch/workspace/strategy-repos/FOOTBALL/dist/data/fixtures.js",
    "/home/hatch/workspace/sets-pages/FOOTBALL/dist/data/fixtures.js",
)
MAP_PATH = os.path.join(_HERE, "zh_team_map.json")
SEASONS = ("2324", "2425", "2526", "2627")
DIV2LEAGUE = {"E0": "英超", "SP1": "西甲", "I1": "意甲", "D1": "德甲", "F1": "法甲"}
WINDOW = 10
WINDOW_GOALS = 20
SHRINK = 10.0

# 赛程文件没覆盖的队，人工核对过才放进来（别随手加）：
#   巴列卡诺：库里只有 "Rayo Vallecano Madrid" 一个 Rayo，是西甲队；
#     predictions-3day.json 里巴列卡诺也是西甲；CSV 名 Vallecano 是
#     自举映射里 "Rayo Vallecano Madrid" 对应的名字。
#   毕尔巴鄂竞技：库里只有 "Athletic Club" 一个 Athletic，是西甲队；
#     predictions-3day.json 里毕尔巴鄂竞技也是西甲；CSV 名 Ath Bilbao
#     是自举映射里 "Athletic Club" 对应的名字。
EXTRAS_CASE = {"巴列卡诺": "Rayo Vallecano Madrid",
               "毕尔巴鄂竞技": "Athletic Club"}


def _parse_exported(text):
    return json.loads(re.sub(r"^\s*export\s+const\s+\w+\s*=\s*",
                             "", text).rstrip().rstrip(";"))


def load_history():
    """CSV 历史：hist[CSV队名] = [(日期, 进球, 失球, 角球, 红牌)]（按日期排），
    lg_hist[联赛] = [(日期, 主进球, 客进球, 主角球, 客角球)]。与
    full_predict_build.py 的 load_csvs + 建表逻辑同口径。"""
    from full_predict_build import load_csvs
    rows = load_csvs()
    hist = {}
    lg_hist = {}
    for r in rows:
        hist.setdefault(r["home"], []).append(
            (r["date"], r["hg"], r["ag"], r["hc"], r["hr"]))
        hist.setdefault(r["away"], []).append(
            (r["date"], r["ag"], r["hg"], r["ac"], r["ar"]))
        lg_hist.setdefault(r["league"], []).append(
            (r["date"], r["hg"], r["ag"], r["hc"], r["ac"]))
    for t in hist:
        hist[t].sort(key=lambda x: x[0])
    for lg in lg_hist:
        lg_hist[lg].sort(key=lambda x: x[0])
    return hist, lg_hist


def _league_avg(lg_hist, league, date):
    xs = [x for x in lg_hist.get(league, []) if x[0] < date]
    if len(xs) < 20:
        xs = lg_hist.get(league, [])
    if not xs:
        return 1.35, 1.15, 5.2
    n = len(xs)
    return (sum(x[1] for x in xs) / n, sum(x[2] for x in xs) / n,
            sum(x[3] + x[4] for x in xs) / (2 * n))


def _rate(hist, team, date, col, window=WINDOW):
    hs = [d for d in hist.get(team, []) if d[0] < date]
    last = hs[-window:]
    return sum(d[col] for d in last), len(last)


def _shrink(total, n, avg):
    return (total + SHRINK * avg) / (n + SHRINK)


def feat_for(hist, lg_hist, date, league, home_csv, away_csv):
    """一场未来比赛的特征。只用 date 之前的历史。返回 dict（与
    full-predict-features.json 一条同口径，少了实际比分/角球/红牌数，
    因为还没打）。队在 CSV 里没历史时 missing=True。
    2026-12-08 05:51 郝爷令删进球期望值：不再算、不再出进球期望。"""
    mu_h, mu_a, mu_c = _league_avg(lg_hist, league, date)
    h_n = _rate(hist, home_csv, date, 1, WINDOW_GOALS)[1]
    a_n = _rate(hist, away_csv, date, 1, WINDOW_GOALS)[1]
    h_c, h_cn = _rate(hist, home_csv, date, 3)
    a_c, a_cn = _rate(hist, away_csv, date, 3)
    hc_rate = _shrink(h_c, h_cn, mu_c)
    ac_rate = _shrink(a_c, a_cn, mu_c)
    h_r, h_rn = _rate(hist, home_csv, date, 4)
    a_r, a_rn = _rate(hist, away_csv, date, 4)
    hr_rate = _shrink(h_r, h_rn, 0.12)
    ar_rate = _shrink(a_r, a_rn, 0.12)
    return {
        "hc_rate": round(hc_rate, 3), "ac_rate": round(ac_rate, 3),
        "hr_rate": round(hr_rate, 4), "ar_rate": round(ar_rate, 4),
        "missing": (h_n == 0 or a_n == 0),
        "hist_n": [h_n, a_n],
    }


def build_zh_map():
    """中文队名 -> CSV 英文名。主来源是 lineup-raw.json：每条按 case idx
    存着两队中文名（主队在前、客队在后），case 文件里同一 idx 有英文名，
    两边一对就是中文 -> 库里英文名，覆盖 107 支队。赛程 fixtures.js
    再补一层（当前未来场次的队，含库里没有的新队）。最后过自举映射
    （库里英文名 -> CSV 英文名）。写 zh_team_map.json，返回 map。"""
    from redcard_build import build_name_map, load_csvs as rc_load_csvs
    cases = json.load(open(
        "/home/hatch/workspace/lanyu-backtest/five-leagues-cases-2season.json",
        encoding="utf-8"))["cases"]
    rows = rc_load_csvs()
    case2csv, _, unmatched, conflicts = build_name_map(rows, cases)
    assert not unmatched and not conflicts, (len(unmatched), len(conflicts))
    zh2case = {}
    try:
        raw = json.load(open(os.path.join(_HERE, "lineup-raw.json"),
                             encoding="utf-8"))
        for idx, v in raw.items():
            xi = v.get("xi") or {}
            names = list(xi.keys())
            if len(names) != 2:
                continue
            c = cases[int(idx)]
            # 阵容页主队在前、客队在后，与 case 的主客队一一对应
            zh2case[names[0]] = c["homeName"]
            zh2case[names[1]] = c["awayName"]
    except Exception as e:
        print(f"lineup-raw.json 读不到（{e}），只用赛程补映射")
    # 赛程 fixtures.js 再补一层（当前未来场次的队）
    fixtures = None
    used_path = None
    for p in FIXTURE_PATHS:
        if os.path.exists(p):
            fixtures = _parse_exported(
                open(p, encoding="utf-8").read())["fixtures"]
            used_path = p
            break
    if fixtures is not None:
        teams = _parse_exported(
            open(MATCHES_JS, encoding="utf-8").read())["teams"]
        for f in fixtures:
            zh2case.setdefault(f["home"], teams[f["hi"]])
            zh2case.setdefault(f["away"], teams[f["ai"]])
    zh2case.update(EXTRAS_CASE)
    out = {}
    missing = []
    for zh, case_name in zh2case.items():
        csv_name = case2csv.get(case_name)
        if csv_name is None:
            missing.append((zh, case_name))
        else:
            out[zh] = csv_name
    meta = {"fixtures": used_path,
            "n_fixtures": len(fixtures) if fixtures else 0,
            "n_teams": len(out), "extras": sorted(EXTRAS_CASE),
            "unmapped": missing}
    with open(MAP_PATH, "w", encoding="utf-8") as f:
        json.dump({"meta": meta, "map": out}, f, ensure_ascii=False, indent=1)
    print(f"队名映射：{len(out)} 支"
          f"（阵容库主来源，赛程 {used_path}，{len(fixtures) if fixtures else 0} 场）")
    if missing:
        print(f"  没对上 CSV 的队：{missing}")
    print(f"  写了 {MAP_PATH}")
    return out


def load_zh_map():
    d = json.load(open(MAP_PATH, encoding="utf-8"))
    return d["map"]


if __name__ == "__main__":
    build_zh_map()
