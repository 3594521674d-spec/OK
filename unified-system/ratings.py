"""足球版统一系统 · 评分与派生因子 (ratings.py)

把两份调研报告里“能算”的东西都算成逐场数值，存在 ratings-cache.json，
供研究层（research_loop.py）当候选、供进化层当新基因。

来源（全部本地或已下载，见 external/）：
- Pi-rating：Constantinou & Fenton 2013，lam=0.054、gamma=0.79、b=10、c=3。
  （Dixon-Coles 期望进球已删：2026-12-08 郝爷令，进球数都改成胜平负了，
  期望值和进球数都不算了；比分矩阵、动态 DC、静态 DC lam 全删。）
- 逐场 xG：本地 shotagg2025.json + shotagg2627.json（SofaScore/xGTables），
  已按 _bs.norm 与 cases 全量对上（1752+598）。
- 交叉 xG：external/xgmind_matches.csv（67.9% 宣称不可信，只拿它的 xG 数，
  先与 shotagg 的 xG 对过相关系数再用）。
- 比分历史：cases + external/openfootball 2023-24/2024-25（CC0），
  只拿 2025-08-15 之前的比赛给评分冷启动，不与 cases 重复计数。
- 其余派生字段直接取本地已建好的 per-idx 文件：
  common-opp / xpts / topscorer / permatch / matchup / all-new-features /
  last5xg / features3（lam/pi/xg/射门/elo 等）。

所有派生值都是 as-of（只用该场比赛日期之前的比赛算），不碰未来数据。
只用 Python 标准库 + numpy + scipy（系统 python 自带）。
"""

import csv
import json
import math
import os
import re
import unicodedata
from datetime import date

import numpy as np

_HERE = os.path.dirname(os.path.abspath(__file__))
BACKTEST_DIR = "/home/hatch/workspace/lanyu-backtest"
EXT_DIR = os.path.join(_HERE, "external")
CACHE_PATH = os.path.join(_HERE, "ratings-cache.json")

LEAGUES = ["英超", "西甲", "意甲", "德甲", "法甲"]
# openfootball 文件名 -> 联赛
OF_FILES = {
    "英超": "en.1.json", "西甲": "es.1.json", "意甲": "it.1.json",
    "德甲": "de.1.json", "法甲": "fr.1.json",
}
OF_SEASONS = ["2023-24", "2024-25"]  # 只拿 cases 开始之前的赛季做冷启动


def norm_name(s):
    """队名归一化（与 lanyu-backtest/build-shot2025.py 的 norm 同款逻辑，
    再加：去单独的 de、去队名里的年份数字、去开头的 1.）。"""
    if s is None:
        return ""
    s = str(s).strip()
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode()
    s = s.lower().replace("&", "and")
    s = re.sub(r"[^a-z0-9 ]", " ", s)
    stop = {"fc", "afc", "cf", "sc", "ac", "as", "rc", "us", "ss", "ud", "cd",
            "sd", "ca", "rcd", "real", "club", "athletic", "deportivo",
            "olympique", "united", "city", "town", "hotspur", "albion",
            "wanderers", "rovers", "athletic", "sporting", "de"}
    words = [w for w in s.split() if w not in stop
             and not re.fullmatch(r"(18|19|20)\d\d", w)]
    if words and words[0] == "1":
        words = words[1:]
    return re.sub(r"\s+", " ", " ".join(words)).strip()


def _alias_map(of_names, case_names):
    """openfootball 队名 -> cases 队名：按 token 交集配对（同联赛内）。

    两边写法常差后缀/年份（如 Stade Rennais FC 1901 vs Stade Rennais），
    用 token Jaccard 配对，>=0.5 接受；配不上的返回原名。"""
    def toks(s):
        return set(s.split())

    out = {}
    for of in of_names:
        best, best_score = None, 0.0
        ot = toks(of)
        for cn in case_names:
            ct = toks(cn)
            if not ot or not ct:
                continue
            inter = len(ot & ct)
            union = len(ot | ct)
            score = inter / union if union else 0.0
            if score > best_score:
                best, best_score = cn, score
        out[of] = best if best is not None and best_score >= 0.5 else of
    return out


def dparse(s):
    y, m, d = map(int, str(s).split("-")[:3])
    return date(y, m, d)


def _load_json(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


# ------------------------------------------------------------------ 基础表
def load_history():
    """比分历史：openfootball 2023-24/2024-25（冷启动）+ cases 全部。

    返回按 (date, idx) 排好的 list，每项：
    {date, league, home, away, hg, ag, idx}，idx 是 cases 里的 idx，
    openfootball 的比赛 idx=None（只用来养评分，不进 cases）。
    """
    hist = []
    # 先收两边队名，建 openfootball -> cases 的别名映射（同联赛内配对）
    of_names = {lg: set() for lg in LEAGUES}
    for season in OF_SEASONS:
        for lg, fn in OF_FILES.items():
            p = os.path.join(EXT_DIR, f"{season}_{fn}")
            if not os.path.exists(p):
                continue
            d = _load_json(p)
            for m in d.get("matches", []):
                of_names[lg].add(norm_name(m["team1"]))
                of_names[lg].add(norm_name(m["team2"]))
    cases = _load_json(os.path.join(BACKTEST_DIR,
                                    "five-leagues-cases-2season.json"))["cases"]
    case_names = {lg: set() for lg in LEAGUES}
    for c in cases:
        case_names[c["league"]].add(norm_name(c["homeName"]))
        case_names[c["league"]].add(norm_name(c["awayName"]))
    alias = {}
    for lg in LEAGUES:
        alias[lg] = _alias_map(of_names[lg], case_names[lg])
    for season in OF_SEASONS:
        for lg, fn in OF_FILES.items():
            p = os.path.join(EXT_DIR, f"{season}_{fn}")
            if not os.path.exists(p):
                continue
            d = _load_json(p)
            for m in d.get("matches", []):
                ft = (m.get("score") or {}).get("ft")
                if not ft or len(ft) != 2:
                    continue
                hist.append({"date": m["date"], "league": lg,
                             "home": alias[lg].get(norm_name(m["team1"]),
                                                   norm_name(m["team1"])),
                             "away": alias[lg].get(norm_name(m["team2"]),
                                                  norm_name(m["team2"])),
                             "hg": int(ft[0]), "ag": int(ft[1]),
                             "idx": None})
    for i, c in enumerate(cases):
        hist.append({"date": c["date"], "league": c["league"],
                     "home": norm_name(c["homeName"]),
                     "away": norm_name(c["awayName"]),
                     "hg": int(c["homeGoals"]), "ag": int(c["awayGoals"]),
                     "idx": i})
    hist.sort(key=lambda m: (m["date"], m["idx"] if m["idx"] is not None else -1))
    return hist, cases


def load_shotagg():
    """逐场 xG：shotagg2025 + shotagg2627，按 _bs.norm 对到 cases idx。

    返回 {idx: {xg_h, xg_a, sh_h, sh_a, npxg_h, npxg_a, xgps_h, xgps_a}}。
    """
    import importlib.util
    spec = importlib.util.spec_from_file_location(
        "bs", os.path.join(BACKTEST_DIR, "build-shot2025.py"))
    bs = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bs)
    norm = bs.norm
    cases = _load_json(os.path.join(BACKTEST_DIR,
                                    "five-leagues-cases-2season.json"))["cases"]
    by_key = {}
    for i, c in enumerate(cases):
        by_key[(c["date"], c["league"], norm(c["homeName"]),
                norm(c["awayName"]))] = i
    out = {}
    for fn in ("shotagg2025.json", "shotagg2627.json"):
        rows = _load_json(os.path.join(BACKTEST_DIR, fn))
        for r in rows:
            k = (r["date"], r["league"], norm(r["home"]), norm(r["away"]))
            idx = by_key.get(k)
            if idx is None:
                continue
            out[idx] = {
                "xg_h": float(r.get("xg_h") or 0.0),
                "xg_a": float(r.get("xg_a") or 0.0),
                "sh_h": float(r.get("sh_h") or 0.0),
                "sh_a": float(r.get("sh_a") or 0.0),
                "npxg_h": float(r.get("npxg_h") or 0.0),
                "npxg_a": float(r.get("npxg_a") or 0.0),
                "xgps_h": float(r.get("xgps_h") or 0.0),
                "xgps_a": float(r.get("xgps_a") or 0.0),
            }
    return out


def load_xgmind():
    """xgmind 的逐场 xG（只拿数，不信它宣称的命中率）。

    按 (date, norm(home), norm(away)) 对到 cases idx。
    返回 ({idx: {xg_h, xg_a}}, join_rate)。
    """
    path = os.path.join(EXT_DIR, "xgmind_matches.csv")
    if not os.path.exists(path):
        return {}, 0.0
    cases = _load_json(os.path.join(BACKTEST_DIR,
                                    "five-leagues-cases-2season.json"))["cases"]
    lg_map = {"Premier League": "英超", "La Liga": "西甲", "Serie A": "意甲",
              "Bundesliga": "德甲", "Ligue 1": "法甲"}
    by_key = {}
    for i, c in enumerate(cases):
        by_key[(c["date"], norm_name(c["homeName"]),
                norm_name(c["awayName"]))] = i
    out = {}
    n = 0
    with open(path, encoding="utf-8") as f:
        for r in csv.DictReader(f):
            lg = lg_map.get(r.get("league", ""))
            if not lg:
                continue
            n += 1
            try:
                xh = float(r["xg_home"])
                xa = float(r["xg_away"])
            except (TypeError, ValueError):
                continue
            k = (r["match_date"], norm_name(r["home_team"]),
                 norm_name(r["away_team"]))
            idx = by_key.get(k)
            if idx is not None:
                out[idx] = {"xg_h": xh, "xg_a": xa}
    return out, (len(out) / max(n, 1))


# ------------------------------------------------------------------ Pi-rating
class PiRating:
    """Constantinou & Fenton 2013（jdgoated1/football-predictor 的参数）。

    每队主、客两套评分；按净胜球 discrepancy 更新，主更新 lam，交叉更新
    lam*gamma；净胜球经 b^(|r|/c)-1 换算。"""

    def __init__(self, lam=0.054, gamma=0.79, b=10.0, c=3.0):
        self.lam = lam
        self.gamma = gamma
        self.b = b
        self.c = c
        self.home_rating = {}
        self.away_rating = {}

    def get_h(self, team):
        return self.home_rating.get(team, 0.0)

    def get_a(self, team):
        return self.away_rating.get(team, 0.0)

    def _rating_to_goals(self, r):
        return math.copysign(self.b ** (abs(r) / self.c) - 1, r)

    def expected_gd(self, home, away):
        return (self._rating_to_goals(self.get_h(home))
                - self._rating_to_goals(self.get_a(away)))

    def update(self, home, away, hg, ag):
        expected = self.expected_gd(home, away)
        sat = math.copysign(math.log1p(abs(hg - ag)), hg - ag)
        err = sat - math.copysign(math.log1p(abs(expected)), expected)
        self.home_rating[home] = self.get_h(home) + self.lam * err
        self.away_rating[away] = self.get_a(away) - self.lam * err
        self.away_rating[home] = (self.get_a(home)
                                  + self.lam * self.gamma * err)
        self.home_rating[away] = (self.get_h(away)
                                  - self.lam * self.gamma * err)


# ------------------------------------------------------------------ 比分矩阵
# 2026-12-08 郝爷令删 Dixon-Coles 期望进球：比分矩阵（matrix_probs）、
# 负二项矩阵（nb_matrix_probs）、Skellam（skellam_probs）、动态 DC
#（DynamicDC 类）全删。研究层 multiwindow.py / research_loop.py 里
# 拿泊松矩阵当通用工具的两处（BayesWDFM 自家 lam、xG 当 lam）已各挪
# 一份本地小函数过去，不再从这里 import。


def power_devig(odds):
    """Power 法去水（122,130 场实测最接近无偏的两种方法之一）。

    odds 是 [主胜, 平局, 客胜] 三个赔率；解 k 使 sum((1/o)^k)=1，
    返回去水后的三个概率。赔率缺失/非法时返回等概率。"""
    try:
        q = [1.0 / float(o) for o in odds]
    except (TypeError, ValueError, ZeroDivisionError):
        return [1 / 3, 1 / 3, 1 / 3]
    if any(v <= 0 for v in q):
        return [1 / 3, 1 / 3, 1 / 3]
    s = sum(q)
    if s <= 1.0:
        return [v / s for v in q]
    lo, hi = 0.0, 20.0
    for _ in range(60):
        mid = (lo + hi) / 2
        if sum(v ** mid for v in q) > 1.0:
            lo = mid
        else:
            hi = mid
    k = (lo + hi) / 2
    p = [v ** k for v in q]
    s = sum(p)
    return [v / s for v in p]


def additive_devig(odds):
    """加法去水（与 Power 法并列最接近无偏）：每家先减水钱再归一。"""
    try:
        q = [1.0 / float(o) for o in odds]
    except (TypeError, ValueError, ZeroDivisionError):
        return [1 / 3, 1 / 3, 1 / 3]
    if any(v <= 0 for v in q):
        return [1 / 3, 1 / 3, 1 / 3]
    s = sum(q)
    if s <= 1.0:
        return [v / s for v in q]
    margin = (s - 1.0) / 3.0
    p = [max(v - margin, 1e-6) for v in q]
    s = sum(p)
    return [v / s for v in p]


# ------------------------------------------------------------------ 主构建
def _per_idx_files():
    """读本地已建好的 per-idx 特征文件，返回 {文件名: {idx_str: dict}}。"""
    out = {}
    for fn in ("common-opp-features.json", "xpts-features.json",
               "topscorer-features.json", "permatch-features.json",
               "matchup-features.json", "all-new-features.json",
               "last5xg-features.json"):
        p = os.path.join(BACKTEST_DIR, fn)
        out[fn] = _load_json(p) if os.path.exists(p) else {}
    return out


def build_all(force=False):
    """算全部派生值，写 ratings-cache.json，返回 {idx_str: dict}。

    流程：历史按日期重放一遍。
      - Pi-rating、主场优势、拥堵、form3/10：序贯更新，case 之前
        的状态快照进该 case。（动态 DC 已删，2026-12-08 郝爷令）
      - 对手调整 xG、终结残差、xG10：先重放一遍攒每队逐场 xG，再二遍调整。
      - 其余直接取 features3 / per-idx 文件 / xgmind / 赔率。
    """
    if not force and os.path.exists(CACHE_PATH):
        try:
            return _load_json(CACHE_PATH)
        except Exception:
            pass

    hist, cases = load_history()
    feats3 = _load_json(os.path.join(BACKTEST_DIR, "features3.json"))
    f3 = {r["idx"]: r["features"] for r in feats3}
    shotagg = load_shotagg()
    xgmind, xg_join = load_xgmind()
    extra = _per_idx_files()
    xg_cases = _load_json(os.path.join(BACKTEST_DIR, "cases-xg-2season.json"))
    ly = _load_json(os.path.join(BACKTEST_DIR, "ly-probs-tuned.json"))

    # ---- 逐场 xG 时间序列（shotagg 对到 cases）----
    # team -> [(date, xgf, xga, opp)]，按日期；只含 cases 里的比赛。
    xg_series = {}
    for idx, v in shotagg.items():
        c = cases[idx]
        d = c["date"]
        xg_series.setdefault((c["league"], norm_name(c["homeName"])), []).append(
            (d, v["xg_h"], v["xg_a"], norm_name(c["awayName"])))
        xg_series.setdefault((c["league"], norm_name(c["awayName"])), []).append(
            (d, v["xg_a"], v["xg_h"], norm_name(c["homeName"])))
    for k in xg_series:
        xg_series[k].sort()

    def rolling_xg(league, team, d0, n=10, half=180.0):
        """该队 d0 之前最近 n 场的衰减 xG for/against 均值 + 对手名单。"""
        rows = [r for r in xg_series.get((league, team), []) if r[0] < d0]
        rows = rows[-n:]
        if not rows:
            return None, None, []
        ws, xfs, xas, opps = [], [], [], []
        d0d = dparse(d0)
        for (d, xf, xa, opp) in rows:
            w = 0.5 ** ((d0d - dparse(d)).days / half)
            ws.append(w)
            xfs.append(xf)
            xas.append(xa)
            opps.append(opp)
        sw = sum(ws)
        return (sum(w * x for w, x in zip(ws, xfs)) / sw,
                sum(w * x for w, x in zip(ws, xas)) / sw, opps)

    def opp_strength(league, opp, d0, n=10):
        """对手在 d0 之前的滚动 xG against（防守弱=丢 xG 多）。"""
        xf, xa, _ = rolling_xg(league, opp, d0, n=n)
        return xa  # 对手的场均丢 xG

    # ---- 序贯状态 ----
    pi = {lg: PiRating() for lg in LEAGUES}
    # 每队主客积分：(league, team) -> [主场场次, 主场积分, 客场场次, 客场积分]
    home_rec = {}
    # 联赛主客积分率：league -> [主场总场次, 主场总积分, 客场总场次, 客场总积分]
    lg_rec = {lg: [0, 0.0, 0, 0.0] for lg in LEAGUES}
    # 每队最近比赛日期（拥堵）：(league, team) -> [dates]
    play_dates = {}
    # 每队比分序列：(league, team) -> [(date, pts, gd)]，算 form3/10
    form_hist = {}
    # 赛季球队集合（升班马判断）
    season_teams = {}
    for m in hist:
        season_teams.setdefault((m["league"], m["date"][:4]), set()).add(m["home"])
        season_teams.setdefault((m["league"], m["date"][:4]), set()).add(m["away"])
    prev_season_teams = {}
    for (lg, y), teams in season_teams.items():
        # y 赛季的上赛季是 y-1：prev_season_teams[(lg, y)] = y-1 赛季的队
        prev_season_teams[(lg, y)] = season_teams.get(
            (lg, str(int(y) - 1)), set())

    # ---- 逐场进球速查（终结残差用）：(date, team) -> (进, 失) ----
    goals_by_dt = {}
    for cc in cases:
        goals_by_dt[(cc["date"], norm_name(cc["homeName"]))] = (
            int(cc["homeGoals"]), int(cc["awayGoals"]))
        goals_by_dt[(cc["date"], norm_name(cc["awayName"]))] = (
            int(cc["awayGoals"]), int(cc["homeGoals"]))

    out = {}
    case_by_idx = {i: c for i, c in enumerate(cases)}

    def _promoted(lg, team, d0):
        """该队在 d0 所在赛季是否升班马（上赛季同联赛没它）。"""
        y = d0[:4]
        prev = prev_season_teams.get((lg, str(int(y) - 1)))
        if prev is None:
            return 0.0
        return 0.0 if team in prev else 1.0

    def _form(league, team, d0, n):
        rows = [r for r in form_hist.get((league, team), []) if r[0] < d0]
        rows = rows[-n:]
        if not rows:
            return 1.0, 0.0  # 场均积分 1.0（平局水平）、净胜 0
        return (sum(r[1] for r in rows) / len(rows),
                sum(r[2] for r in rows) / len(rows))

    for m in hist:
        lg = m["league"]
        d0 = m["date"]
        h, a = m["home"], m["away"]
        hg, ag = m["hg"], m["ag"]
        idx = m["idx"]
        if idx is not None:
            c = case_by_idx[idx]
            f = f3.get(idx, {})
            vals = {}
            # ---- Pi-rating（jdgoated1 参数，赛前快照）----
            pir = pi[lg]
            vals["pi_h2"] = pir.get_h(h)
            vals["pi_a2"] = pir.get_a(a)
            vals["pi_egd"] = pir.expected_gd(h, a)
            # ---- Dixon-Coles 期望进球已删（2026-12-08 郝爷令）----
            # 原来这里算动态 DC（dyn_dc_probs/dyn_lam_h/dyn_lam_a）、
            # 静态 DC（dc_probs/dc_probs_norho/dc_b_probs/dc_x_probs/
            # dc_att_diff/dc_tot/nb_dc_probs/skellam_probs）和派生标量
            #（dc_ph_gap/dc_pd/dyn_dc_gap/nb_gap/skel_gap），全删；
            # Pi-rating 在上面，照常。
            # ---- 球队特异主场优势（收缩后）----
            hr = home_rec.get((lg, h), [0, 0.0, 0, 0.0])
            ar = home_rec.get((lg, a), [0, 0.0, 0, 0.0])
            lr_ = lg_rec[lg]
            lg_home_rate = (lr_[1] / lr_[0]) if lr_[0] else 1.4
            lg_away_rate = (lr_[3] / lr_[2]) if lr_[2] else 1.4
            h_home_rate = (hr[1] / hr[0]) if hr[0] else lg_home_rate
            a_away_rate = (ar[3] / ar[2]) if ar[2] else lg_away_rate
            nh = hr[0] + 20.0
            na = ar[2] + 20.0
            h_adv = (hr[0] * (h_home_rate - lg_home_rate)) / nh if hr[0] else 0.0
            a_dis = (ar[2] * (a_away_rate - lg_away_rate)) / na if ar[2] else 0.0
            vals["home_adv_diff"] = h_adv - a_dis
            # ---- 拥堵（近 7 天场次差）----
            def _cong(team):
                ds = play_dates.get((lg, team), [])
                d0d = dparse(d0)
                return sum(1 for d in ds if 0 <= (d0d - dparse(d)).days <= 7)
            vals["cong7_diff"] = _cong(h) - _cong(a)
            # ---- form3 / form10（场均积分、净胜球）----
            for n in (3, 10):
                ph, gh = _form(lg, h, d0, n)
                pa, ga = _form(lg, a, d0, n)
                vals[f"form{n}_pts_diff"] = ph - pa
                vals[f"form{n}_gd_diff"] = gh - ga
            # ---- 升班马 / 赛季阶段 ----
            vals["prom_diff"] = _promoted(lg, h, d0) - _promoted(lg, a, d0)
            vals["gw_stage"] = (float(f.get("gw_h", 0) or 0)
                                + float(f.get("gw_a", 0) or 0)) / 2.0
            # ---- Glicko 式不确定度加权 Elo ----
            def _n180(team):
                ds = play_dates.get((lg, team), [])
                d0d = dparse(d0)
                return sum(1 for d in ds if 0 <= (d0d - dparse(d)).days <= 180)
            nh180, na180 = _n180(h), _n180(a)
            conf = math.sqrt(max(nh180, 0) * max(na180, 0))
            conf = conf / (conf + 5.0) if conf > 0 else 0.0
            vals["elo_conf_diff"] = float(f.get("elo_diff", 0.0) or 0.0) * conf
            # ---- xG/shot（features3 的近 5 场衰减聚合）----
            def _xps(xf, sf, xa, sa):
                a = (xf / sf) if sf and sf > 0 else 0.0
                b = (xa / sa) if sa and sa > 0 else 0.0
                return a - b
            vals["xgpshot_diff"] = (
                _xps(float(f.get("xgF_h", 0) or 0), float(f.get("shF_h", 0) or 0),
                     float(f.get("xgA_h", 0) or 0), float(f.get("shA_h", 0) or 0))
                - _xps(float(f.get("xgF_a", 0) or 0), float(f.get("shF_a", 0) or 0),
                       float(f.get("xgA_a", 0) or 0), float(f.get("shA_a", 0) or 0)))
            # ---- 对手调整 xG / 终结残差 / xG10（shotagg 逐场 xG）----
            xgf_h, xga_h, opps_h = rolling_xg(lg, h, d0, n=10)
            xgf_a, xga_a, opps_a = rolling_xg(lg, a, d0, n=10)
            if xgf_h is None or xgf_a is None:
                vals["adj_xg_diff"] = 0.0
                vals["res_diff"] = 0.0
                vals["xg10_diff"] = 0.0
            else:
                lg_xga = 1.35  # 联赛场均丢 xG 的粗略中心
                opp_def_h = [opp_strength(lg, o, d0) for o in opps_h]
                opp_def_a = [opp_strength(lg, o, d0) for o in opps_a]
                opp_def_h = [v for v in opp_def_h if v is not None]
                opp_def_a = [v for v in opp_def_a if v is not None]
                adj_h = xgf_h * (lg_xga / (sum(opp_def_h) / len(opp_def_h))) \
                    if opp_def_h and sum(opp_def_h) > 0 else xgf_h
                adj_a = xgf_a * (lg_xga / (sum(opp_def_a) / len(opp_def_a))) \
                    if opp_def_a and sum(opp_def_a) > 0 else xgf_a
                vals["adj_xg_diff"] = (adj_h - xga_h) - (adj_a - xga_a)
                vals["xg10_diff"] = (xgf_h - xga_h) - (xgf_a - xga_a)
                # 终结残差：近 10 场（进球 - xG）for/against
                def _resid(team):
                    rows = [r for r in xg_series.get((lg, team), [])
                            if r[0] < d0][-10:]
                    if not rows:
                        return 0.0, 0.0
                    rf = ra = 0.0
                    for (dd, xf, xa, opp) in rows:
                        g = goals_by_dt.get((dd, team))
                        if g is None:
                            continue
                        rf += g[0] - xf
                        ra += g[1] - xa
                    return rf / len(rows), ra / len(rows)
                rh_f, rh_a = _resid(h)
                ra_f, ra_a = _resid(a)
                vals["res_diff"] = (rh_f - rh_a) - (ra_f - ra_a)
            # ---- xgmind 交叉 xG ----
            xm = xgmind.get(idx)
            if xm is not None:
                vals["xgmind_xg_h"] = xm["xg_h"]
                vals["xgmind_xg_a"] = xm["xg_a"]
                vals["xgmind_xg_diff"] = xm["xg_h"] - xm["xg_a"]
            else:
                vals["xgmind_xg_h"] = None
                vals["xgmind_xg_a"] = None
                vals["xgmind_xg_diff"] = None
            # ---- 赔率去水（Power / 加法），取 cases odds 或 cases-xg 均赔 ----
            odds = c.get("odds")
            if not odds:
                x = xg_cases.get(str(idx)) or {}
                if x.get("avgH"):
                    odds = [x["avgH"], x["avgD"], x["avgA"]]
            if odds:
                vals["power_devig"] = power_devig(odds)
                vals["add_devig"] = additive_devig(odds)
            else:
                vals["power_devig"] = [1 / 3, 1 / 3, 1 / 3]
                vals["add_devig"] = [1 / 3, 1 / 3, 1 / 3]
            vals["power_gap"] = vals["power_devig"][0] - vals["power_devig"][2]
            vals["add_gap"] = vals["add_devig"][0] - vals["add_devig"][2]
            # ---- 本地 per-idx 文件直接并进来 ----
            for fn, key in (
                    ("common-opp-features.json", None),
                    ("xpts-features.json", None),
                    ("topscorer-features.json", None),
                    ("permatch-features.json", None),
                    ("matchup-features.json", None),
                    ("all-new-features.json", None),
                    ("last5xg-features.json", None)):
                src = extra.get(fn, {}).get(str(idx), {})
                for k, v in src.items():
                    if isinstance(v, (int, float)):
                        vals[k] = float(v)
            # ---- tly（上个模型调过的 raw 概率）----
            t = ly.get(str(idx))
            if t and isinstance(t, dict) and "raw" in t:
                vals["tly_h"], vals["tly_d"], vals["tly_a"] = (
                    float(t["raw"][0]), float(t["raw"][1]), float(t["raw"][2]))
            elif isinstance(t, (list, tuple)) and len(t) >= 3:
                vals["tly_h"], vals["tly_d"], vals["tly_a"] = (
                    float(t[0]), float(t[1]), float(t[2]))
            else:
                vals["tly_h"] = vals["tly_d"] = vals["tly_a"] = 1 / 3
            out[str(idx)] = vals
        # ---- 赛后更新序贯状态 ----
        pi[lg].update(h, a, hg, ag)
        hp = 3 if hg > ag else (1 if hg == ag else 0)
        ap = 3 if ag > hg else (1 if hg == ag else 0)
        hr = home_rec.setdefault((lg, h), [0, 0.0, 0, 0.0])
        hr[0] += 1
        hr[1] += hp
        ar = home_rec.setdefault((lg, a), [0, 0.0, 0, 0.0])
        ar[2] += 1
        ar[3] += ap
        lr_ = lg_rec[lg]
        lr_[0] += 1
        lr_[1] += hp
        lr_[2] += 1
        lr_[3] += ap
        play_dates.setdefault((lg, h), []).append(d0)
        play_dates.setdefault((lg, a), []).append(d0)
        form_hist.setdefault((lg, h), []).append((d0, hp, hg - ag))
        form_hist.setdefault((lg, a), []).append((d0, ap, ag - hg))

    with open(CACHE_PATH, "w", encoding="utf-8") as f:
        json.dump({"xgmind_join_rate": xg_join, "values": out,
                   "stats": _train_stats(out, cases)}, f,
                  ensure_ascii=False)
    return {"xgmind_join_rate": xg_join, "values": out,
            "stats": _train_stats(out, cases)}


def _train_stats(values, cases):
    """每派生特征在训练集上的均值/标准差（供进化层标准化新基因用）。"""
    split = {i: c.get("split") for i, c in enumerate(cases)}
    keys = set()
    for v in values.values():
        for k, x in v.items():
            if isinstance(x, (int, float)):
                keys.add(k)
    stats = {}
    for k in sorted(keys):
        xs = [float(values[str(i)][k]) for i in range(len(cases))
              if split.get(i) == "train" and k in values.get(str(i), {})
              and isinstance(values[str(i)][k], (int, float))]
        if len(xs) > 10:
            m = sum(xs) / len(xs)
            sd = (sum((x - m) ** 2 for x in xs) / len(xs)) ** 0.5
            stats[k] = [m, sd if sd > 1e-9 else 1.0]
    return stats


def load_pinnacle():
    """Pinnacle 收盘赔率（fd-csv，2025-26 有，2026-27 已无该列）。

    按 (date, league, homeGoals, awayGoals) 对到 cases idx。
    返回 {idx: [PSH, PSD, PSA]}，附带覆盖场数。只读，不下新数据。"""
    import csv as _csv
    div_map = {"英超": "E0", "西甲": "SP1", "意甲": "I1", "德甲": "D1",
               "法甲": "F1"}
    cases = _load_json(os.path.join(BACKTEST_DIR,
                                    "five-leagues-cases-2season.json"))["cases"]
    by_key = {}
    for i, c in enumerate(cases):
        by_key.setdefault((c["date"], c["league"], int(c["homeGoals"]),
                           int(c["awayGoals"])), []).append(i)
    out = {}
    for season in ("fd2324", "fd2425", "fd2526", "fd2627"):
        for lg, div in div_map.items():
            p = os.path.join(BACKTEST_DIR, "fd-csv", f"{season}-{div}.csv")
            if not os.path.exists(p):
                continue
            with open(p, encoding="utf-8-sig") as f:
                rdr = _csv.DictReader(f)
                if not rdr.fieldnames or "PSH" not in rdr.fieldnames:
                    continue
                for r in rdr:
                    try:
                        d = r["Date"]
                        dd, mm, yy = d.split("/")
                        yy = int(yy)
                        # 年份可能是 2 位（25）也可能是 4 位（2025）
                        yyyy = (yy if yy > 100 else
                                (2000 + yy if yy < 50 else 1900 + yy))
                        dt = f"{yyyy}-{int(mm):02d}-{int(dd):02d}"
                        hg, ag = int(r["FTHG"]), int(r["FTAG"])
                        ps = [float(r["PSH"]), float(r["PSD"]),
                              float(r["PSA"])]
                    except (KeyError, TypeError, ValueError):
                        continue
                    for idx in by_key.get((dt, lg, hg, ag), []):
                        out.setdefault(idx, ps)
    return out


if __name__ == "__main__":
    import time
    t0 = time.time()
    res = build_all(force=True)
    vals = res["values"]
    print(f"算完 {len(vals)} 场，用时 {time.time() - t0:.1f} 秒，"
          f"xgmind 对上率 {res['xgmind_join_rate']:.3f}")
    # xgmind xG 与 shotagg xG 的相关系数（交叉验证它的数靠不靠谱）
    import importlib.util
    shotagg = load_shotagg()
    xs, ys = [], []
    for idx, v in vals.items():
        if v.get("xgmind_xg_h") is not None and int(idx) in shotagg:
            xs.append(v["xgmind_xg_h"])
            ys.append(shotagg[int(idx)]["xg_h"])
    if len(xs) > 20:
        c = float(np.corrcoef(xs, ys)[0, 1])
        print(f"xgmind xG vs shotagg xG：n={len(xs)}，相关系数 {c:.3f}")
    print("示例 idx=0：", {k: (round(v, 3) if isinstance(v, float) else v)
                          for k, v in list(vals.get("0", {}).items())[:14]})
