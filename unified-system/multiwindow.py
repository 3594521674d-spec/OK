"""第二轮研究特征计算（multiwindow.py）

从本地已有数据（比分历史 + shotagg xG）算第二轮报告里能算的候选，
写进 ~/workspace/lanyu-backtest/multiwindow-features.json（按 idx），
研究层 _enrich_cases 会把它并进 case features。

全部是赛前快照（算完该场特征再拿该场赛果更新状态），不碰未来数据。

算的特征（report3）：
  多窗口 Elo：elo_fade_diff（指数衰减 Elo）、elo_form5/7/10_diff
    （只取近 N 场、从联赛均值 1500 重新算）、elo_mom5_diff（近 5 场
    Elo 动量）、elo_seasreg_diff（赛季初向均值回归 0.75 的标准 Elo）。
  窗口 xG：adj_xg3/5/10_diff（对手调整 xG 差，窗口 3/5/10，同
    ratings.py 的 adj_xg_diff 算法）、form3_xg_diff（3 场滚动 xG
    差，不做对手调整——短周期否定性验证）、long_gax_diff（近 20 场
    进球减 xG 的净终结差）。
  分歧：xg_disagree（xG 与 Elo 符号不一致）、xg_boost（分歧时 xG 差）。
  BayesWDFM 思路的 Python 近似：自适应时变精度攻防（AdaptiveDC，
    球队波动大时学习率变大、快速跟上；平稳时学习率变小、多借历史），
    出 bwd_probs（三分类概率）与 bwd_gap（主客差）。
  W-5 共识方法借鉴（85.9% 那个数不信）：cons_count（三模型
    DC/动态DC/市场里同意多数的个数）、cons_vote_probs（三模型等权平均）。

没法算的（要 PitchAPI 密钥或事件流）不在这里，注册表里记 no_data。
只用 Python 标准库。
"""

import json
import math
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import ratings  # noqa: E402

BACKTEST_DIR = os.path.expanduser("~/workspace/lanyu-backtest")
OUT_PATH = os.path.join(BACKTEST_DIR, "multiwindow-features.json")
LEAGUES = ("英超", "西甲", "意甲", "德甲", "法甲")
K_ELO = 20.0
HOME_ADV = 40.0
FADE_DECAY = 0.005  # 每天向 1500 衰减 0.5%
SEASON_KEEP = 0.75  # 赛季初保留 (elo-1500) 的 75%


def dparse(s):
    import datetime
    return datetime.date(int(s[:4]), int(s[5:7]), int(s[8:10]))


def season_key(d):
    y, m = int(d[:4]), int(d[5:7])
    if m >= 7:
        return "%d-%02d" % (y, (y + 1) % 100)
    return "%d-%02d" % (y - 1, y % 100)


def _poisson_matrix_probs(lam_h, lam_a, rho=-0.05, max_goals=8):
    """泊松比分矩阵 -> [P主胜, P平局, P客胜]（通用小函数，只用标准库）。

    2026-12-08 郝爷令删 Dixon-Coles 期望进球后从 ratings.py 挪过来：
    这里喂的是 BayesWDFM 自家 AdaptiveDC 的 lam（不是 DC 的 lam），
    矩阵数学本身是通用的泊松独立矩阵 + rho 低比分修正。"""
    def _pmf(k, lam):
        return math.exp(-lam) * (lam ** k) / math.factorial(k)
    ph = [_pmf(k, max(lam_h, 1e-6)) for k in range(max_goals + 1)]
    pa = [_pmf(k, max(lam_a, 1e-6)) for k in range(max_goals + 1)]
    m = [[ph[i] * pa[j] for j in range(max_goals + 1)]
         for i in range(max_goals + 1)]
    m[0][0] *= 1 - lam_h * lam_a * rho
    m[0][1] *= 1 + lam_h * rho
    m[1][0] *= 1 + lam_a * rho
    m[1][1] *= 1 - rho
    m = [[max(v, 0.0) for v in row] for row in m]
    s = sum(sum(row) for row in m)
    if s > 0:
        m = [[v / s for v in row] for row in m]
    ph_ = sum(m[i][j] for i in range(max_goals + 1)
              for j in range(max_goals + 1) if i > j)
    pd_ = sum(m[i][i] for i in range(max_goals + 1))
    pa_ = sum(m[i][j] for i in range(max_goals + 1)
              for j in range(max_goals + 1) if i < j)
    return [float(ph_), float(pd_), float(pa_)]


def elo_expected(eh, ea):
    return 1.0 / (1.0 + 10.0 ** (-(eh + HOME_ADV - ea) / 400.0))


def elo_update(eh, ea, hg, ag, k=K_ELO):
    e = elo_expected(eh, ea)
    s = 1.0 if hg > ag else (0.5 if hg == ag else 0.0)
    return eh + k * (s - e), ea + k * ((1.0 - s) - (1.0 - e))


class AdaptiveDC:
    """BayesWDFM 思路的 Python 近似：自适应时变精度攻防。

    每队攻防强度序贯更新（泊松对数似然梯度步进 + 向 0 收缩），
    学习率随该队近期波动自适应：波动大（换帅/转会期）时学习率变大、
    快速跟上；平稳时学习率变小、多借历史。vol 是 |进球-期望| 的
    指数加权均值，gain = lr * (0.5 + vol)。
    """

    def __init__(self, lr=0.03, shrink=0.999, home0=0.25):
        self.lr = lr
        self.shrink = shrink
        self.home = home0
        self.att = {}
        self.dfn = {}
        self.vol = {}

    def lambdas(self, home, away):
        lam_h = math.exp(self.att.get(home, 0.0)
                         - self.dfn.get(away, 0.0) + self.home)
        lam_a = math.exp(self.att.get(away, 0.0)
                         - self.dfn.get(home, 0.0))
        return (min(max(lam_h, 0.05), 8.0), min(max(lam_a, 0.05), 8.0))

    def update(self, home, away, hg, ag):
        lam_h, lam_a = self.lambdas(home, away)
        eh = hg - lam_h
        ea = ag - lam_a
        for team, err in ((home, eh), (away, ea)):
            v = self.vol.get(team, 0.5)
            self.vol[team] = 0.9 * v + 0.1 * abs(err)
        gh = self.lr * (0.5 + self.vol.get(home, 0.5))
        ga = self.lr * (0.5 + self.vol.get(away, 0.5))
        self.att[home] = self.att.get(home, 0.0) * self.shrink + gh * eh
        self.dfn[away] = self.dfn.get(away, 0.0) * self.shrink - gh * eh
        self.att[away] = self.att.get(away, 0.0) * self.shrink + ga * ea
        self.dfn[home] = self.dfn.get(home, 0.0) * self.shrink - ga * ea
        self.home = self.home * self.shrink + self.lr * 0.1 * (eh - ea)


def main():
    hist, cases = ratings.load_history()
    shotagg = ratings.load_shotagg()
    f3 = json.load(open(os.path.join(BACKTEST_DIR, "features3.json"),
                        encoding="utf-8"))
    f3_by_idx = {r["idx"]: r.get("features", {}) for r in f3}
    cache = ratings._load_json(os.path.join(_HERE, "ratings-cache.json"))
    cache_vals = cache.get("values", {})

    # xG 序列：(league, team) -> [(date, xgf, xga, opp)]，只含 cases 的比赛
    xg_series = {}
    # 进球+xG 序列：(league, team) -> [(date, gf, ga, xgf, xga)]
    gax_series = {}
    for idx, v in shotagg.items():
        c = cases[idx]
        d = c["date"]
        xg_series.setdefault((c["league"], ratings.norm_name(c["homeName"])), []).append(
            (d, v["xg_h"], v["xg_a"], ratings.norm_name(c["awayName"])))
        xg_series.setdefault((c["league"], ratings.norm_name(c["awayName"])), []).append(
            (d, v["xg_a"], v["xg_h"], ratings.norm_name(c["homeName"])))
        gax_series.setdefault((c["league"], ratings.norm_name(c["homeName"])), []).append(
            (d, int(c["homeGoals"]), int(c["awayGoals"]), v["xg_h"], v["xg_a"]))
        gax_series.setdefault((c["league"], ratings.norm_name(c["awayName"])), []).append(
            (d, int(c["awayGoals"]), int(c["homeGoals"]), v["xg_a"], v["xg_h"]))
    for k in xg_series:
        xg_series[k].sort()
    for k in gax_series:
        gax_series[k].sort()

    def rolling_xg(league, team, d0, n=10, half=180.0):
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
        xf, xa, _ = rolling_xg(league, opp, d0, n=n)
        return xa

    def adj_xg_n(league, team_h, team_a, d0, n):
        xgf_h, xga_h, opps_h = rolling_xg(league, team_h, d0, n=n)
        xgf_a, xga_a, opps_a = rolling_xg(league, team_a, d0, n=n)
        if xgf_h is None or xgf_a is None:
            return None
        lg_xga = 1.35
        od_h = [v for v in (opp_strength(league, o, d0) for o in opps_h)
                if v is not None]
        od_a = [v for v in (opp_strength(league, o, d0) for o in opps_a)
                if v is not None]
        adj_h = xgf_h * (lg_xga / (sum(od_h) / len(od_h))) \
            if od_h and sum(od_h) > 0 else xgf_h
        adj_a = xgf_a * (lg_xga / (sum(od_a) / len(od_a))) \
            if od_a and sum(od_a) > 0 else xgf_a
        return (adj_h - xga_h) - (adj_a - xga_a)

    # ---- 序贯状态 ----
    elo_std = {lg: {} for lg in LEAGUES}
    elo_fade = {lg: {} for lg in LEAGUES}
    elo_seas = {lg: {} for lg in LEAGUES}
    last_date = {lg: {} for lg in LEAGUES}
    season_now = {lg: {} for lg in LEAGUES}
    elo_hist = {lg: {} for lg in LEAGUES}  # team -> [赛后 Elo 列表]
    team_matches = {lg: {} for lg in LEAGUES}  # team -> [(date, hg, ag, is_home)]
    bwd = {lg: AdaptiveDC() for lg in LEAGUES}

    def form_elo(league, team, d0, n):
        """只取近 N 场、从 1500 重新算的 Form Elo（赛前快照）。"""
        rows = [r for r in team_matches[league].get(team, []) if r[0] < d0]
        rows = rows[-n:]
        if not rows:
            return 1500.0
        eh = 1500.0
        # 对手的迷你 Elo 也从 1500 起，只在窗口内更新（同对手多次交锋沿用）
        opp_elo = {}
        for (d, hg, ag, is_home, opp) in rows:
            eo = opp_elo.get(opp, 1500.0)
            if is_home:
                eh, eo2 = elo_update(eh, eo, hg, ag)
            else:
                eo2, eh = elo_update(eo, eh, ag, hg)
            opp_elo[opp] = eo2
        return eh

    out = {}
    n_written = 0
    for m in hist:
        lg = m["league"]
        d0 = m["date"]
        h, a = m["home"], m["away"]
        hg, ag = m["hg"], m["ag"]
        idx = m["idx"]
        sk = season_key(d0)

        # ---- 赛前快照（只在 cases 的场写特征）----
        if idx is not None:
            vals = {}
            # 多窗口 Elo
            es_h = elo_std[lg].get(h, 1500.0)
            es_a = elo_std[lg].get(a, 1500.0)
            ef_h = elo_fade[lg].get(h, 1500.0)
            ef_a = elo_fade[lg].get(a, 1500.0)
            er_h = elo_seas[lg].get(h, 1500.0)
            er_a = elo_seas[lg].get(a, 1500.0)
            vals["elo_fade_diff"] = ef_h - ef_a
            vals["elo_seasreg_diff"] = er_h - er_a
            vals["elo_form5_diff"] = form_elo(lg, h, d0, 5) - form_elo(lg, a, d0, 5)
            vals["elo_form7_diff"] = form_elo(lg, h, d0, 7) - form_elo(lg, a, d0, 7)
            vals["elo_form10_diff"] = form_elo(lg, h, d0, 10) - form_elo(lg, a, d0, 10)
            # Elo 动量：标准 Elo 现在减 5 场前
            def _mom(team):
                L = elo_hist[lg].get(team, [])
                if not L:
                    return 0.0
                if len(L) >= 6:
                    return L[-1] - L[-6]
                return L[-1] - 1500.0
            vals["elo_mom5_diff"] = _mom(h) - _mom(a)
            # 窗口对手调整 xG
            for n in (3, 5, 10):
                v = adj_xg_n(lg, h, a, d0, n)
                vals["adj_xg%d_diff" % n] = float(v) if v is not None else 0.0
            # 3 场滚动 xG 差（不做对手调整，短周期否定性验证）
            x3h = rolling_xg(lg, h, d0, n=3)
            x3a = rolling_xg(lg, a, d0, n=3)
            if x3h[0] is None or x3a[0] is None:
                vals["form3_xg_diff"] = 0.0
            else:
                vals["form3_xg_diff"] = (x3h[0] - x3h[1]) - (x3a[0] - x3a[1])
            # 长期终结差：近 20 场（进球 - xG）净差
            def _gax(team):
                rows = [r for r in gax_series.get((lg, team), []) if r[0] < d0]
                rows = rows[-20:]
                if not rows:
                    return 0.0
                return sum((gf - xgf) - (ga - xga) for (_d, gf, ga, xgf, xga) in rows)
            vals["long_gax_diff"] = _gax(h) - _gax(a)
            # 分歧特征（features3 的 elo_diff；xg_att_diff 按 data_bridge
            # 从 xgF/xgA 现算，features3.json 里没有这个键）
            f3f = f3_by_idx.get(idx, {})
            ed = float(f3f.get("elo_diff", 0.0) or 0.0)
            xd = ((float(f3f.get("xgF_h", 0.0) or 0.0)
                   - float(f3f.get("xgA_h", 0.0) or 0.0))
                  - (float(f3f.get("xgF_a", 0.0) or 0.0)
                     - float(f3f.get("xgA_a", 0.0) or 0.0)))
            dis = 1.0 if (xd > 0) != (ed > 0) and xd != 0.0 and ed != 0.0 else 0.0
            vals["xg_disagree"] = dis
            vals["xg_boost"] = xd * dis
            # BayesWDFM 近似：自适应动态攻防比分矩阵
            lam_h, lam_a = bwd[lg].lambdas(h, a)
            bp = _poisson_matrix_probs(lam_h, lam_a, rho=-0.05)
            vals["bwd_probs"] = [float(v) for v in bp]
            vals["bwd_gap"] = float(bp[0] - bp[2])
            # 三模型共识（DC / 动态 DC / 市场）
            cv = cache_vals.get(str(idx), {})
            plist = []
            for k in ("dc_probs", "dyn_dc_probs", "power_devig"):
                p = cv.get(k)
                if isinstance(p, (list, tuple)) and len(p) == 3:
                    try:
                        plist.append([float(x) for x in p])
                    except (TypeError, ValueError):
                        pass
            if plist:
                picks = [max(range(3), key=lambda i: p[i]) for p in plist]
                vals["cons_count"] = float(max(picks.count(x) for x in set(picks)))
                avg = [sum(p[i] for p in plist) / len(plist) for i in range(3)]
                s = sum(avg)
                vals["cons_vote_probs"] = [v / s for v in avg] if s > 0 else [1 / 3.0] * 3
            else:
                vals["cons_count"] = 0.0
                vals["cons_vote_probs"] = [1 / 3.0] * 3
            out[str(idx)] = vals
            n_written += 1

        # ---- 赛后更新序贯状态 ----
        d0d = dparse(d0)
        # 标准 Elo
        es_h = elo_std[lg].get(h, 1500.0)
        es_a = elo_std[lg].get(a, 1500.0)
        es_h2, es_a2 = elo_update(es_h, es_a, hg, ag)
        elo_std[lg][h] = es_h2
        elo_std[lg][a] = es_a2
        elo_hist[lg].setdefault(h, []).append(es_h2)
        elo_hist[lg].setdefault(a, []).append(es_a2)
        # Fading Elo：先按距上场天数向 1500 衰减，再标准更新
        for team, is_home in ((h, True), (a, False)):
            prev = last_date[lg].get(team)
            cur = elo_fade[lg].get(team, 1500.0)
            if prev is not None:
                days = (d0d - dparse(prev)).days
                if days > 0:
                    cur = 1500.0 + (cur - 1500.0) * math.exp(-FADE_DECAY * days)
            elo_fade[lg][team] = cur
            last_date[lg][team] = d0
        ef_h2, ef_a2 = elo_update(elo_fade[lg][h], elo_fade[lg][a], hg, ag)
        elo_fade[lg][h] = ef_h2
        elo_fade[lg][a] = ef_a2
        # 赛季回归 Elo：新赛季第一场先向均值缩 25%，再标准更新
        for team in (h, a):
            if season_now[lg].get(team) != sk:
                cur = elo_seas[lg].get(team, 1500.0)
                elo_seas[lg][team] = 1500.0 + SEASON_KEEP * (cur - 1500.0)
                season_now[lg][team] = sk
        er_h2, er_a2 = elo_update(elo_seas[lg][h], elo_seas[lg][a], hg, ag)
        elo_seas[lg][h] = er_h2
        elo_seas[lg][a] = er_a2
        # 队伍比赛记录（Form Elo 用）
        team_matches[lg].setdefault(h, []).append((d0, hg, ag, True, a))
        team_matches[lg].setdefault(a, []).append((d0, ag, hg, False, h))
        # 自适应动态攻防
        bwd[lg].update(h, a, hg, ag)

    with open(OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False)
    print(f"写出 {OUT_PATH}：{n_written} 场")
    # 覆盖率自检
    keys = sorted({k for v in out.values() for k in v})
    print("特征键：", keys)
    for k in keys:
        if k.endswith("_probs"):
            continue
        vals = [v[k] for v in out.values()]
        nz = sum(1 for x in vals if x != 0.0)
        print(f"  {k}：非 0 {nz}/{len(vals)}，均值 {sum(vals)/len(vals):.4f}")


if __name__ == "__main__":
    main()
