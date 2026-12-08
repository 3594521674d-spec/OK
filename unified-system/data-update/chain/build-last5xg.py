"""近 5 场 finishing / xG 特征（v28 第二轮）：调查里的信号是“近 5 场”原样，
不是半年衰减。按 build-features3.py 同一口径 walk-forward：
按日期分组，先算特征再追加当天比赛，只用 date < 比赛日的比赛。
输出 last5xg-features.json，key=str(idx)。
特征（主队视角减客队视角）：
  fin5_diff / fin5_h / fin5_a：近 5 场（进球 - xG），超水平发挥为正
  xga5_diff / xga5_h / xga5_a：近 5 场被预期进球和（防线绝对漏）
  xgf5_diff：近 5 场预期进球差
  fin5H_diff：主队近 5 个主场 finishing 减客队近 5 个客场 finishing（主客场版）
  xga5H_diff：主队近 5 个主场被预期进球减客队近 5 个客场被预期进球
用法：venv/bin/python build-last5xg.py
"""
import json, math, os
WORK = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "work"))
CASES = json.load(open(os.path.join(WORK, "five-leagues-cases-2season.json"), encoding="utf-8"))["cases"]
XG = json.load(open(os.path.join(WORK, "cases-xg-2season.json"), encoding="utf-8"))

def xg_proxy(shots, sot):
    return 0.30 * sot + 0.06 * max(0, shots - sot)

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

order = sorted(range(len(CASES)), key=lambda i: (CASES[i]["date"], i))
by_date = {}
for i in order:
    by_date.setdefault(CASES[i]["date"], []).append(i)

prior = {}  # (league, tid) -> list of (date, gf, ga, xf, xa, is_home)
def team_prior(league, tid):
    return prior.setdefault((league, tid), [])

def last5_stats(league, tid, d0, home_only=None):
    ms = [m for m in team_prior(league, tid) if m[0] < d0]
    if home_only is True:
        ms = [m for m in ms if m[5]]
    elif home_only is False:
        ms = [m for m in ms if not m[5]]
    ms = ms[-5:]
    gf = sum(m[1] for m in ms); ga = sum(m[2] for m in ms)
    xf = sum(m[3] for m in ms); xa = sum(m[4] for m in ms)
    return {"gf": gf, "ga": ga, "xf": xf, "xa": xa, "n": len(ms)}

out = {}
for dstr in sorted(by_date):
    for i in by_date[dstr]:
        c = CASES[i]
        lg, hid, aid = c["league"], c["homeId"], c["awayId"]
        h = last5_stats(lg, hid, dstr)
        a = last5_stats(lg, aid, dstr)
        hH = last5_stats(lg, hid, dstr, home_only=True)
        aA = last5_stats(lg, aid, dstr, home_only=False)
        out[str(i)] = {
            "fin5_diff": (h["gf"] - h["xf"]) - (a["gf"] - a["xf"]),
            "fin5_h": h["gf"] - h["xf"],
            "fin5_a": a["gf"] - a["xf"],
            "xga5_diff": h["xa"] - a["xa"],
            "xga5_h": h["xa"],
            "xga5_a": a["xa"],
            "xgf5_diff": h["xf"] - a["xf"],
            "gf5_diff": h["gf"] - a["gf"],
            "fin5H_diff": (hH["gf"] - hH["xf"]) - (aA["gf"] - aA["xf"]),
            "xga5H_diff": hH["xa"] - aA["xa"],
            "n_h": h["n"], "n_a": a["n"],
        }
    for i in by_date[dstr]:
        c = CASES[i]
        lg, hid, aid = c["league"], c["homeId"], c["awayId"]
        hg, ag = c["homeGoals"], c["awayGoals"]
        m = allm[i]
        team_prior(lg, hid).append((dstr, hg, ag, m["hxg"], m["axg"], True))
        team_prior(lg, aid).append((dstr, ag, hg, m["axg"], m["hxg"], False))

json.dump(out, open(os.path.join(WORK, "last5xg-features.json"), "w", encoding="utf-8"))
print("last5xg-features.json 写出，共", len(out), "场")
# 自查：抽几场看数
for idx in ["0", "100", "1000", "2000"]:
    print(idx, out[idx])
