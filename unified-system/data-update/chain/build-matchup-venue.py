"""对赛数据主客场分开版（郝爷补的令：对赛要分主客场分开算）。
我主场打他、我客场打他是两回事；他主场打我、他客场打我也是两回事。
实力相差多少也要按主客场分开算。每个队的主场实力和客场实力分开，
每个对赛组合的主客场分开。全部 walk-forward（只用本场日期之前的同联赛比赛）。
输出 matchup-venue-features.json：idx -> 特征。
用法：venv/bin/python build-matchup-venue.py
"""
import json, importlib.util, os
from collections import defaultdict

_HERE = os.path.dirname(os.path.abspath(__file__))
WORK = os.path.normpath(os.path.join(_HERE, "..", "work"))
DATA = os.path.normpath(os.path.join(_HERE, "..", "data"))
_spec = importlib.util.spec_from_file_location("bs", os.path.join(os.path.dirname(os.path.abspath(__file__)), "build-shot2025.py"))
_bs = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_bs)
norm = _bs.norm

cases = json.load(open(os.path.join(WORK, "five-leagues-cases-2season.json"), encoding="utf-8"))["cases"]
rows = json.load(open(os.path.join(WORK, "features3.json"), encoding="utf-8"))
assert len(cases) == len(rows), f"cases {len(cases)} != rows {len(rows)}"

# ---------- 组 1：H2H 按主客场分开 ----------
# (league, min_id, max_id) -> [(date, homeId, homeGoals, awayGoals)]
h2h_hist = defaultdict(list)
for c in cases:
    k = (c["league"], min(c["homeId"], c["awayId"]), max(c["homeId"], c["awayId"]))
    h2h_hist[k].append((c["date"], c["homeId"], c["homeGoals"], c["awayGoals"]))
for k in h2h_hist:
    h2h_hist[k].sort(key=lambda t: t[0])

def _h2h_side(prior, home_id):
    """prior 是按日期排好的交手（主队视角换算），返回 胜场差/净胜球差/积分差/最近一场。"""
    if not prior:
        return 0.0, 0.0, 0.0, 0.0, 0
    wins = draws = losses = gd = 0
    last = 0.0
    for j, (d, hid, hg, ag) in enumerate(prior):
        if hid == home_id:
            gf, ga = hg, ag
        else:
            gf, ga = ag, hg
        gd += gf - ga
        if gf > ga:
            wins += 1
        elif gf == ga:
            draws += 1
        else:
            losses += 1
        if j == len(prior) - 1:
            last = 1.0 if gf > ga else (-1.0 if gf < ga else 0.0)
    hpts = 3 * wins + draws
    apts = 3 * losses + draws
    return float(wins - losses), float(gd), float(hpts - apts), last, len(prior)

def h2h_venue_feats(c):
    k = (c["league"], min(c["homeId"], c["awayId"]), max(c["homeId"], c["awayId"]))
    prior = [m for m in h2h_hist[k] if m[0] < c["date"]]
    # 同向：当前主队当时也是主场；反向：当前客队当时是主场
    same = [m for m in prior if m[1] == c["homeId"]][-5:]
    opp = [m for m in prior if m[1] == c["awayId"]][-5:]
    w, g, p, l, n = _h2h_side(same, c["homeId"])
    w2, g2, p2, l2, n2 = _h2h_side(opp, c["homeId"])
    return {"h2hH_wins": w, "h2hH_gd": g, "h2hH_pts": p, "h2hH_last": l, "h2hH_n": n,
            "h2hA_wins": w2, "h2hA_gd": g2, "h2hA_pts": p2, "h2hA_last": l2, "h2hA_n": n2}

# ---------- 组 2：每队主客场实力分开 ----------
# 每队历史：(date, 积分, 净胜球, 进球, 失球, 是否主场)，同联赛
team_venue = defaultdict(list)
for c in cases:
    hp = 3 if c["homeGoals"] > c["awayGoals"] else (1 if c["homeGoals"] == c["awayGoals"] else 0)
    ap = 3 - hp if c["homeGoals"] != c["awayGoals"] else 1
    hgd = c["homeGoals"] - c["awayGoals"]
    team_venue[(c["league"], c["homeId"])].append(
        (c["date"], hp, hgd, c["homeGoals"], c["awayGoals"], True))
    team_venue[(c["league"], c["awayId"])].append(
        (c["date"], ap, -hgd, c["awayGoals"], c["homeGoals"], False))
for k in team_venue:
    team_venue[k].sort(key=lambda t: t[0])

def venue_stats(league, team_id, d0, want_home, n=5):
    hist = [t for t in team_venue.get((league, team_id), [])
            if t[0] < d0 and t[5] == want_home][-n:]
    if not hist:
        return 0.0, 0.0, 0.0, 0
    m = len(hist)
    ppg = sum(t[1] for t in hist) / m
    gdg = sum(t[2] for t in hist) / m
    gfg = sum(t[3] for t in hist) / m
    return ppg, gdg, gfg, m

def venue_strength_feats(c):
    # 本场：主队主场实力 vs 客队客场实力
    hh_pts, hh_gd, hh_gf, hn = venue_stats(c["league"], c["homeId"], c["date"], True)
    aa_pts, aa_gd, aa_gf, an = venue_stats(c["league"], c["awayId"], c["date"], False)
    # 反向：主队客场实力、客队主场实力（作对照，看主客场依赖）
    ha_pts, ha_gd, ha_gf, _ = venue_stats(c["league"], c["homeId"], c["date"], False)
    ah_pts, ah_gd, ah_gf, _ = venue_stats(c["league"], c["awayId"], c["date"], True)
    return {"venue_pts_diff": round(hh_pts - aa_pts, 3),
            "venue_gd_diff": round(hh_gd - aa_gd, 3),
            "venue_gf_diff": round(hh_gf - aa_gf, 3),
            "venue_gap_h": round(hh_pts - ha_pts, 3),
            "venue_gap_a": round(ah_pts - aa_pts, 3),
            "venue_gap_gd_h": round(hh_gd - ha_gd, 3),
            "venue_gap_gd_a": round(ah_gd - aa_gd, 3)}

# ---------- 组 3：同类对手按主客场分开 ----------
# 每队历史：(date, 对手 Elo, 积分, 净胜球, 是否主场)
team_sim = defaultdict(list)
for idx, c in enumerate(cases):
    r = rows[idx]
    eh, ea = r["features"]["elo_h"], r["features"]["elo_a"]
    hp = 3 if c["homeGoals"] > c["awayGoals"] else (1 if c["homeGoals"] == c["awayGoals"] else 0)
    ap = 3 - hp if c["homeGoals"] != c["awayGoals"] else 1
    hgd = c["homeGoals"] - c["awayGoals"]
    team_sim[(c["league"], c["homeId"])].append((c["date"], ea, hp, hgd, True))
    team_sim[(c["league"], c["awayId"])].append((c["date"], eh, ap, -hgd, False))
for k in team_sim:
    team_sim[k].sort(key=lambda t: t[0])

def sim_venue_stats(league, team_id, opp_elo, d0, want_home, band=75.0, want=10):
    hist = [t for t in team_sim.get((league, team_id), [])
            if t[0] < d0 and t[4] == want_home]
    sim = [t for t in hist if abs(t[1] - opp_elo) <= band][-want:]
    use = sim if len(sim) >= 3 else hist[-want:]
    if not use:
        return 0.0, 0.0, 0
    return sum(t[2] for t in use) / len(use), sum(t[3] for t in use) / len(use), len(use)

def sim_venue_feats(idx, c):
    r = rows[idx]
    eh, ea = r["features"]["elo_h"], r["features"]["elo_a"]
    # 主队主场打同档队 vs 客队客场打同档队
    hppg, hgd, hn = sim_venue_stats(c["league"], c["homeId"], ea, c["date"], True)
    appg, agd, an = sim_venue_stats(c["league"], c["awayId"], eh, c["date"], False)
    return {"simH_pts_diff": round(hppg - appg, 3), "simH_gd_diff": round(hgd - agd, 3),
            "simH_n_h": hn, "simH_n_a": an}

# ---------- 组 4：风格克制按主客场分开 ----------
a25 = json.load(open(os.path.join(DATA, "shotagg2025.json"), encoding="utf-8"))
a27 = json.load(open(os.path.join(DATA, "shotagg2627.json"), encoding="utf-8"))
agg = {}
for a in a25:
    agg[(a["date"], a["league"], norm(a["home"]), norm(a["away"]))] = {
        "sp_h": a["sp_h"], "sp_a": a["sp_a"], "bc_h": None, "bc_a": None,
        "xgps_h": a["xgps_h"], "xgps_a": a["xgps_a"],
        "sh_h": a["sh_h"], "sh_a": a["sh_a"],
    }
for a in a27:
    agg[(a["date"], a["league"], norm(a["home"]), norm(a["away"]))] = {
        "sp_h": a["sp_h"], "sp_a": a["sp_a"], "bc_h": a["bc_h"], "bc_a": a["bc_a"],
        "xgps_h": a["xgps_h"], "xgps_a": a["xgps_a"],
        "sh_h": a["sh_h"], "sh_a": a["sh_a"],
    }
# 每队分主客场历史：主场场次记主场攻/守，客场场次记客场攻/守
style_home = defaultdict(list)  # (league, team) -> [(date, {bcF, bcA, xgpsF, xgpsA, shF, shA})] 主场
style_away = defaultdict(list)
for idx, c in enumerate(cases):
    key = (c["date"], c["league"], norm(c["homeName"]), norm(c["awayName"]))
    a = agg.get(key)
    if a is None:
        continue
    style_home[(c["league"], norm(c["homeName"]))].append((c["date"], {
        "bcF": a["bc_h"], "bcA": a["bc_a"], "xgpsF": a["xgps_h"], "xgpsA": a["xgps_a"],
        "shF": a["sh_h"], "shA": a["sh_a"]}))
    style_away[(c["league"], norm(c["awayName"]))].append((c["date"], {
        "bcF": a["bc_a"], "bcA": a["bc_h"], "xgpsF": a["xgps_a"], "xgpsA": a["xgps_h"],
        "shF": a["sh_a"], "shA": a["sh_h"]}))
for k in style_home:
    style_home[k].sort(key=lambda t: t[0])
for k in style_away:
    style_away[k].sort(key=lambda t: t[0])

def last5_venue(hist_map, league, name, d0):
    hist = [t[1] for t in hist_map.get((league, norm(name)), []) if t[0] < d0][-5:]
    if not hist:
        return None
    def avg(key):
        vals = [h[key] for h in hist if h[key] is not None]
        return sum(vals) / len(vals) if vals else 0.0
    return {"bcF": avg("bcF"), "bcA": avg("bcA"), "xgpsF": avg("xgpsF"),
            "xgpsA": avg("xgpsA"), "shF": avg("shF"), "shA": avg("shA")}

def style_venue_feats(c):
    # 主队主场攻 vs 客队客场守；客队客场攻 vs 主队主场守
    h = last5_venue(style_home, c["league"], c["homeName"], c["date"])
    aw = last5_venue(style_away, c["league"], c["awayName"], c["date"])
    if h is None or aw is None:
        return {"bc_misH_diff": 0.0, "xgps_misH_diff": 0.0, "sh_misH_diff": 0.0}
    bc_mis = (h["bcF"] - aw["bcA"]) - (aw["bcF"] - h["bcA"])
    xgps_mis = (h["xgpsF"] - aw["xgpsA"]) - (aw["xgpsF"] - h["xgpsA"])
    sh_mis = (h["shF"] - aw["shA"]) - (aw["shF"] - h["shA"])
    return {"bc_misH_diff": round(bc_mis, 3), "xgps_misH_diff": round(xgps_mis, 3),
            "sh_misH_diff": round(sh_mis, 3)}

# ---------- 合成 ----------
out = {}
for idx, c in enumerate(cases):
    f = {}
    f.update(h2h_venue_feats(c))
    f.update(venue_strength_feats(c))
    f.update(sim_venue_feats(idx, c))
    f.update(style_venue_feats(c))
    out[str(idx)] = f

with open(os.path.join(WORK, "matchup-venue-features.json"), "w", encoding="utf-8") as fo:
    json.dump(out, fo, ensure_ascii=False)
print("写出 matchup-venue-features.json：", len(out), "条")
import statistics
for k in ["h2hH_wins", "h2hH_gd", "h2hH_pts", "h2hH_last",
          "h2hA_wins", "h2hA_gd", "h2hA_pts", "h2hA_last",
          "venue_pts_diff", "venue_gd_diff", "venue_gf_diff",
          "venue_gap_h", "venue_gap_a",
          "simH_pts_diff", "simH_gd_diff",
          "bc_misH_diff", "xgps_misH_diff", "sh_misH_diff"]:
    vals = [v[k] for v in out.values()]
    nz = sum(1 for v in vals if v != 0)
    print(f"  {k}: 均值 {statistics.mean(vals):.2f} 标准差 {statistics.pstdev(vals):.2f} "
          f"范围 [{min(vals):.2f},{max(vals):.2f}] 非零 {nz}/{len(vals)}")
test_idx = [i for i, r in enumerate(rows) if r["split"] == "test"]
print("测试集 177 场：同向 H2H>=1 场 ",
      sum(1 for i in test_idx if out[str(i)]["h2hH_n"] >= 1),
      "场；反向 H2H>=1 场 ",
      sum(1 for i in test_idx if out[str(i)]["h2hA_n"] >= 1),
      "场；同类主客场 >=3 场 ",
      sum(1 for i in test_idx if out[str(i)]["simH_n_h"] >= 3 and out[str(i)]["simH_n_a"] >= 3),
      "场")
