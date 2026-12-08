"""Walk-forward 特征构建 v3（实验用）：在 v2 基础上加
  - Dixon-Coles 极大似然 λ（每月初按联赛重拟合一次，时间衰减加权，
    只用当月 1 日之前的比赛；参数：基准 c、主场 home、每队 att/def，
    att/def 均值向 0 收缩）；
  - 近 5 场状态：积分、净胜球、主客场分拆积分；
  - 交锋：两队近 3 次交锋的主队视角净胜球/积分。
其余与 v2 相同（Elo/pi 跨赛季、xG 真实+射门代理、休息天数等）。
用法：venv/bin/python build-features3.py
"""
import json, math, os
from datetime import date, timedelta
import numpy as np

WORK = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "work"))
from scipy.optimize import minimize

CASES = json.load(open(os.path.join(WORK, "five-leagues-cases-2season.json"), encoding="utf-8"))["cases"]
XG = json.load(open(os.path.join(WORK, "cases-xg-2season.json"), encoding="utf-8"))
LY = json.load(open(os.path.join(WORK, "ly-probs-2season.json"), encoding="utf-8"))
HALF = 180.0
PRIOR = 4.0

def dparse(s):
    y, m, d = map(int, s.split("-"))
    return date(y, m, d)

def wfun(d0, d1):
    return 0.5 ** ((d0 - d1).days / HALF)

def shin_from_odds(h, dr, a):
    q0 = [1 / h, 1 / dr, 1 / a]
    s = sum(q0)
    q = [v / s for v in q0]
    def probs(z):
        if z < 1e-9:
            return q[:]
        return [(math.sqrt(z * z + 4 * (1 - z) * qi * qi) - z) / (2 * (1 - z)) for qi in q]
    lo, hi = 0.0, 0.99
    for _ in range(80):
        mid = (lo + hi) / 2
        if sum(probs(mid)) > 1:
            lo = mid
        else:
            hi = mid
    return probs((lo + hi) / 2)

def xg_proxy(shots, sot):
    return 0.30 * sot + 0.06 * max(0, shots - sot)

order = sorted(range(len(CASES)), key=lambda i: (CASES[i]["date"], i))
by_date = {}
for i in order:
    by_date.setdefault(CASES[i]["date"], []).append(i)

allm = []
for i, c in enumerate(CASES):
    x = XG.get(str(i)) or {}
    hxg = x.get("hxg")
    axg = x.get("axg")
    if hxg is None:
        hxg = xg_proxy(x.get("hs", 0), x.get("hst", 0))
    if axg is None:
        axg = xg_proxy(x.get("as", 0), x.get("ast", 0))
    allm.append({**c, "hxg": hxg, "axg": axg})

# ---------- Dixon-Coles MLE：每月初每联赛拟合一次 ----------
def fit_dc(league, month_start):
    ms = month_start.strftime("%Y-%m-%d")
    hist = [m for m in allm if m["league"] == league and m["date"] < ms]
    teams = sorted({m["homeId"] for m in hist} | {m["awayId"] for m in hist})
    if len(hist) < 20 or len(teams) < 4:
        return None
    tix = {t: k for k, t in enumerate(teams)}
    nT = len(teams)
    H = np.array([m["homeGoals"] for m in hist], dtype=float)
    A = np.array([m["awayGoals"] for m in hist], dtype=float)
    hi = np.array([tix[m["homeId"]] for m in hist])
    ai = np.array([tix[m["awayId"]] for m in hist])
    w = np.array([wfun(month_start, dparse(m["date"])) for m in hist])
    w = w / w.mean()
    def nll(p):
        c, home = p[0], p[1]
        att = p[2:2 + nT]
        dfn = p[2 + nT:2 + 2 * nT]
        lamH = np.exp(c + home + att[hi] - dfn[ai])
        lamA = np.exp(c + att[ai] - dfn[hi])
        ll = np.sum(w * (H * np.log(lamH) - lamH + A * np.log(lamA) - lamA))
        ridge = 0.5 * np.sum(att ** 2 + dfn ** 2)
        return -(ll - ridge)
    p0 = np.zeros(2 + 2 * nT)
    p0[0] = math.log(1.25)
    res = minimize(nll, p0, method="L-BFGS-B",
                   options={"maxiter": 300})
    p = res.x
    return {"teams": tix, "c": p[0], "home": p[1],
            "att": p[2:2 + nT], "def": p[2 + nT:2 + 2 * nT]}

_dc_cache = {}
def dc_mle_lambda(league, hid, aid, d0):
    key = (league, d0.year, d0.month)
    if key not in _dc_cache:
        _dc_cache[key] = fit_dc(league, date(d0.year, d0.month, 1))
    fit = _dc_cache[key]
    if fit is None:
        return 1.35, 1.1
    def get(arr, tid):
        k = fit["teams"].get(tid)
        return arr[k] if k is not None else 0.0
    lamH = math.exp(fit["c"] + fit["home"] + get(fit["att"], hid) - get(fit["def"], aid))
    lamA = math.exp(fit["c"] + get(fit["att"], aid) - get(fit["def"], hid))
    return lamH, lamA

# ---------- 以下与 v2 相同 ----------
elo = {}
piH = {}
piA = {}
elo_hist = {}
prior = {}
last_date = {}
shrunk = set()
team_matches = {}  # tid -> list of (date, gf, ga, is_home) 按日期
pair_matches = {}  # (min_id, max_id) -> list of (date, homeId, homeGoals, awayGoals)

def team_prior(league, tid):
    return prior.setdefault((league, tid), [])

def decay_stats(league, tid, d0):
    gf = ga = xf = xa = shf = sha = sotf = sota = gw = 0.0
    for (d, gfor, gagainst, xfor, xagainst, s1, s2, t1, t2) in team_prior(league, tid):
        w = wfun(d0, d)
        gf += w * gfor; ga += w * gagainst
        xf += w * xfor; xa += w * xagainst
        shf += w * s1; sha += w * s2; sotf += w * t1; sota += w * t2; gw += w
    return gf, ga, xf, xa, shf, sha, sotf, sota, gw

def league_avgs(league, dstr, all_matches):
    th = ta = tx = n = 0
    for m in all_matches:
        if m["league"] != league or m["date"] >= dstr:
            continue
        th += m["homeGoals"]; ta += m["awayGoals"]; n += 1
        tx += (m.get("hxg") or 0) + (m.get("axg") or 0)
    if n == 0:
        return 1.35, 1.1, 1.25
    return th / n, ta / n, tx / (2 * n)

def dc_lambda(league, hid, aid, d0, use_xg):
    avgH, avgA, avgX = league_avgs(league, d0.strftime("%Y-%m-%d"), allm)
    def strength(tid):
        gf, ga, xf, xa, _a, _b, _c, _d, gw = decay_stats(league, tid, d0)
        if use_xg:
            f, a, avg = xf, xa, avgX
        else:
            f, a, avg = gf, ga, (avgH + avgA) / 2
        att = ((f + PRIOR * avg) / (gw + PRIOR)) / avg if avg > 0 else 1.0
        dfn = ((a + PRIOR * avg) / (gw + PRIOR)) / avg if avg > 0 else 1.0
        return att, dfn
    ha, hd = strength(hid)
    aa, ad = strength(aid)
    if use_xg:
        return ha * ad * avgX, aa * hd * avgX
    return ha * ad * avgH, aa * hd * avgA

def form_of(team):
    f = (team or {}).get("form") or {}
    def g(k, d):
        v = f.get(k)
        return d if v is None else v
    return {"attack": g("attack", 0.5), "defense": g("defense", 0.5),
            "streak": g("streak", 0.0), "games": g("games", 0)}

def season_shrink(tid):
    if tid in shrunk:
        return
    shrunk.add(tid)
    if tid in elo:
        elo[tid] = 1500 + 0.75 * (elo[tid] - 1500)
    if tid in piH:
        piH[tid] *= 0.75
    if tid in piA:
        piA[tid] *= 0.75

def elo_30d_ago(tid, d0):
    hist = elo_hist.get(tid) or []
    target = d0 - timedelta(days=30)
    val = None
    for (d, e) in hist:
        if d <= target:
            val = e
        else:
            break
    return val

def last5_stats(tid, d0, home_only=None):
    """近 5 场：积分、净胜球（只用当场日期之前的比赛）。"""
    ms = [m for m in team_matches.get(tid, []) if m[0] < d0]
    if home_only is True:
        ms = [m for m in ms if m[3]]
    elif home_only is False:
        ms = [m for m in ms if not m[3]]
    ms = ms[-5:]
    pts = gd = gf = 0
    for (_d, gfor, gagainst, _h) in ms:
        pts += 3 if gfor > gagainst else (1 if gfor == gagainst else 0)
        gd += gfor - gagainst
        gf += gfor
    return pts, gd, gf, len(ms)

def h2h_stats(hid, aid, d0):
    key = (min(hid, aid), max(hid, aid))
    ms = [m for m in pair_matches.get(key, []) if m[0] < d0][-3:]
    pts_h = gd_h = 0
    for (_d, hId, hg, ag) in ms:
        if hId == hid:
            pts_h += 3 if hg > ag else (1 if hg == ag else 0)
            gd_h += hg - ag
        else:
            pts_h += 3 if ag > hg else (1 if ag == hg else 0)
            gd_h += ag - hg
    return pts_h, gd_h, len(ms)

feats = {}
for dstr in sorted(by_date):
    d0 = dparse(dstr)
    for i in by_date[dstr]:
        c = CASES[i]
        lg, hid, aid = c["league"], c["homeId"], c["awayId"]
        if c.get("season") == "2026-27":
            season_shrink(hid)
            season_shrink(aid)
        eh = elo.get(hid, 1500.0)
        ea = elo.get(aid, 1500.0)
        pih_h = piH.get(hid, 0.0)
        pia_a = piA.get(aid, 0.0)
        lamHg, lamAg = dc_lambda(lg, hid, aid, d0, False)
        lamHx, lamAx = dc_lambda(lg, hid, aid, d0, True)
        lamHb = 0.6 * lamHx + 0.4 * lamHg
        lamAb = 0.6 * lamAx + 0.4 * lamAg
        lamHm, lamAm = dc_mle_lambda(lg, hid, aid, d0)
        gf_h, ga_h, xf_h, xa_h, shf_h, sha_h, sotf_h, sota_h, gw_h = decay_stats(lg, hid, d0)
        gf_a, ga_a, xf_a, xa_a, shf_a, sha_a, sotf_a, sota_a, gw_a = decay_stats(lg, aid, d0)
        hf, af = form_of(c["home"]), form_of(c["away"])
        ld_h = last_date.get((lg, hid))
        ld_a = last_date.get((lg, aid))
        rest_h = min(30, (d0 - ld_h).days) if ld_h else 30
        rest_a = min(30, (d0 - ld_a).days) if ld_a else 30
        e30h = elo_30d_ago(hid, d0)
        e30a = elo_30d_ago(aid, d0)
        echg_h = (eh - e30h) if e30h is not None else 0.0
        echg_a = (ea - e30a) if e30a is not None else 0.0
        if c.get("odds"):
            mkt = shin_from_odds(c["odds"]["home"], c["odds"]["draw"], c["odds"]["away"])
        else:
            x = XG.get(str(i)) or {}
            if x.get("avgH"):
                mkt = shin_from_odds(x["avgH"], x["avgD"], x["avgA"])
            else:
                mkt = [1 / 3, 1 / 3, 1 / 3]
        ly = LY[str(i)]
        pts5_h, gd5_h, _gf5_h, _n5h = last5_stats(hid, d0)
        pts5_a, gd5_a, _gf5_a, _n5a = last5_stats(aid, d0)
        pts5H_h, _gd5H_h, _gf5H_h, _n5Hh = last5_stats(hid, d0, home_only=True)
        pts5A_a, _gd5A_a, _gf5A_a, _n5Aa = last5_stats(aid, d0, home_only=False)
        h2h_pts, h2h_gd, h2h_n = h2h_stats(hid, aid, d0)
        feats[i] = {
            "elo_diff": eh - ea, "elo_h": eh, "elo_a": ea,
            "elo_chg_h": echg_h, "elo_chg_a": echg_a, "elo_chg_diff": echg_h - echg_a,
            "pi_gd": pih_h - pia_a, "pi_h": pih_h, "pi_a": pia_a,
            "lamH_g": lamHg, "lamA_g": lamAg,
            "lamH_x": lamHx, "lamA_x": lamAx,
            "lamH_b": lamHb, "lamA_b": lamAb,
            "lam_diff_b": lamHb - lamAb, "lam_tot_b": lamHb + lamAb,
            "lam_diff_g": lamHg - lamAg, "lam_diff_x": lamHx - lamAx,
            "lamH_m": lamHm, "lamA_m": lamAm,
            "lam_diff_m": lamHm - lamAm, "lam_tot_m": lamHm + lamAm,
            "xgF_h": xf_h, "xgA_h": xa_h, "xgF_a": xf_a, "xgA_a": xa_a,
            "gF_h": gf_h, "gA_h": ga_h, "gF_a": gf_a, "gA_a": ga_a,
            "shF_h": shf_h, "shA_h": sha_h, "shF_a": shf_a, "shA_a": sha_a,
            "sotF_h": sotf_h, "sotA_h": sota_h, "sotF_a": sotf_a, "sotA_a": sota_a,
            "gw_h": gw_h, "gw_a": gw_a,
            "rest_h": rest_h, "rest_a": rest_a, "rest_diff": rest_h - rest_a,
            "att_diff": hf["attack"] - af["attack"],
            "def_diff": hf["defense"] - af["defense"],
            "streak_diff": hf["streak"] - af["streak"],
            "games_min": min(hf["games"], af["games"]),
            "pts5_h": pts5_h, "pts5_a": pts5_a, "pts5_diff": pts5_h - pts5_a,
            "gd5_h": gd5_h, "gd5_a": gd5_a, "gd5_diff": gd5_h - gd5_a,
            "pts5H_h": pts5H_h, "pts5A_a": pts5A_a,
            "h2h_pts": h2h_pts, "h2h_gd": h2h_gd, "h2h_n": h2h_n,
            "mkt_h": mkt[0], "mkt_d": mkt[1], "mkt_a": mkt[2],
            "ly_h": ly["raw"][0], "ly_d": ly["raw"][1], "ly_a": ly["raw"][2],
            "lys_h": ly["shaped"][0], "lys_d": ly["shaped"][1], "lys_a": ly["shaped"][2],
            "lyn_h": ly["rawNoOdds"][0], "lyn_d": ly["rawNoOdds"][1], "lyn_a": ly["rawNoOdds"][2],
        }
    for i in by_date[dstr]:
        c = CASES[i]
        lg, hid, aid = c["league"], c["homeId"], c["awayId"]
        hg, ag = c["homeGoals"], c["awayGoals"]
        m = allm[i]
        team_prior(lg, hid).append((d0, hg, ag, m["hxg"], m["axg"],
                                    XG[str(i)]["hs"], XG[str(i)]["as"],
                                    XG[str(i)]["hst"], XG[str(i)]["ast"]))
        team_prior(lg, aid).append((d0, ag, hg, m["axg"], m["hxg"],
                                    XG[str(i)]["as"], XG[str(i)]["hs"],
                                    XG[str(i)]["ast"], XG[str(i)]["hst"]))
        last_date[(lg, hid)] = d0
        last_date[(lg, aid)] = d0
        team_matches.setdefault(hid, []).append((d0, hg, ag, True))
        team_matches.setdefault(aid, []).append((d0, ag, hg, False))
        pair_matches.setdefault((min(hid, aid), max(hid, aid)), []).append((d0, hid, hg, ag))
        eh = elo.get(hid, 1500.0)
        ea = elo.get(aid, 1500.0)
        we = 1 / (1 + 10 ** (-(eh + 80 - ea) / 400))
        w = 1.0 if hg > ag else (0.5 if hg == ag else 0.0)
        gd = abs(hg - ag)
        gm = 1.0 if gd <= 1 else (1.5 if gd == 2 else (11 + gd) / 8)
        delta = 20 * gm * (w - we)
        elo[hid] = eh + delta
        elo[aid] = ea - delta
        elo_hist.setdefault(hid, []).append((d0, elo[hid]))
        elo_hist.setdefault(aid, []).append((d0, elo[aid]))
        pih_h = piH.get(hid, 0.0)
        pia_a = piA.get(aid, 0.0)
        e = (hg - ag) - (pih_h - pia_a)
        psi = 3 * math.log10(1 + abs(e)) * (1 if e >= 0 else -1)
        d_h = 0.035 * psi
        d_a = -0.035 * psi
        piH[hid] = pih_h + d_h
        piA[aid] = pia_a + d_a
        piA[hid] = piA.get(hid, 0.0) + 0.7 * d_h
        piH[aid] = piH.get(aid, 0.0) + 0.7 * d_a

out = []
for i, c in enumerate(CASES):
    out.append({"idx": i, "date": c["date"], "league": c["league"],
                "season": c.get("season"), "split": c["split"],
                "actual": c["actual"], "features": feats[i]})
json.dump(out, open(os.path.join(WORK, "features3.json"), "w", encoding="utf-8"))
print("特征写出 features3.json，共", len(out), "场")
