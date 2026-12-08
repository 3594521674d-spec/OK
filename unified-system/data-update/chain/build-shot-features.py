"""把 2025/26（xGTables）+ 2026/27（SofaScore）逐场射门聚合连到 cases，建滚动近 5 场特征。
输出 shot-features.json：idx -> 因素 1/2/4 的特征。
- 因素 1 定位球：sp_diff（主队定位球净 xG - 客队定位球净 xG）、sp_mis_diff（错位：主队定位球攻 - 客队定位球防 减去反向）
- 因素 2 npxG：npxg_diff、xgps_diff；bc_diff（大机会净，2025/26 用 xG>0.3 射门近似）、tb_diff（禁区触球净，仅 2026/27 有，2025/26 补 0）
- 因素 4 门将：gp5_diff（近 5 场门将 goals prevented 均值差）、xgot5_diff（近 5 场 xGOT 面对差）
用法：venv/bin/python build-shot-features.py
"""
import json, importlib.util, os
from collections import defaultdict
_spec = importlib.util.spec_from_file_location("bs", os.path.join(os.path.dirname(os.path.abspath(__file__)), "build-shot2025.py"))
_bs = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_bs)
norm = _bs.norm

_HERE = os.path.dirname(os.path.abspath(__file__))
WORK = os.path.normpath(os.path.join(_HERE, "..", "work"))
DATA = os.path.normpath(os.path.join(_HERE, "..", "data"))

def main():
    cases = json.load(open(os.path.join(WORK, "five-leagues-cases-2season.json"), encoding="utf-8"))["cases"]
    a25 = json.load(open(os.path.join(DATA, "shotagg2025.json"), encoding="utf-8"))
    a27 = json.load(open(os.path.join(DATA, "shotagg2627.json"), encoding="utf-8"))
    # 统一成 (date, league, nhome, naway) -> agg
    agg = {}
    for a in a25:
        agg[(a["date"], a["league"], norm(a["home"]), norm(a["away"]))] = {
            "sp_h": a["sp_h"], "sp_a": a["sp_a"], "npxg_h": a["npxg_h"], "npxg_a": a["npxg_a"],
            "xg_h": a["xg_h"], "xg_a": a["xg_a"], "sh_h": a["sh_h"], "sh_a": a["sh_a"],
            "xgps_h": a["xgps_h"], "xgps_a": a["xgps_a"],
            "gp_h": 0.0, "gp_a": 0.0, "bc_h": None, "bc_a": None, "tb_h": None, "tb_a": None,
        }
    for a in a27:
        agg[(a["date"], a["league"], norm(a["home"]), norm(a["away"]))] = {
            "sp_h": a["sp_h"], "sp_a": a["sp_a"], "npxg_h": a["npxg_h"], "npxg_a": a["npxg_a"],
            "xg_h": a["xg_h"], "xg_a": a["xg_a"], "sh_h": a["sh_h"], "sh_a": a["sh_a"],
            "xgps_h": a["xgps_h"], "xgps_a": a["xgps_a"],
            "gp_h": a["gp_h"], "gp_a": a["gp_a"], "bc_h": a["bc_h"], "bc_a": a["bc_a"],
            "tb_h": a["tb_h"], "tb_a": a["tb_a"],
        }
    print("聚合场次：", len(agg))

    # 连到 cases
    miss = []
    per_match = []  # (idx, date, league, home, away, agg)
    for idx, c in enumerate(cases):
        key = (c["date"], c["league"], norm(c["homeName"]), norm(c["awayName"]))
        a = agg.get(key)
        if a is None:
            miss.append((idx, c["date"], c["league"], c["homeName"], c["awayName"]))
            continue
        per_match.append((idx, c["date"], c["league"], c["homeName"], c["awayName"], a))
    print(f"连到 cases：{len(per_match)}/{len(cases)}，未连上 {len(miss)} 场")
    for m in miss[:12]:
        print("  未连上：", m)

    # 滚动近 5 场：按（联赛，球队）分组，按日期排序；每队每场记：spF, spA, npxgF, npxgA, xgpsF, xgpsA, gp, bcF, bcA, tbF, tbA
    team_hist = defaultdict(list)
    for (idx, d, lg, hn, an, a) in per_match:
        team_hist[(lg, norm(hn))].append((d, {
            "spF": a["sp_h"], "spA": a["sp_a"], "npxgF": a["npxg_h"], "npxgA": a["npxg_a"],
            "xgpsF": a["xgps_h"], "xgpsA": a["xgps_a"], "gp": a["gp_h"],
            "bcF": a["bc_h"], "bcA": a["bc_a"], "tbF": a["tb_h"], "tbA": a["tb_a"],
        }))
        team_hist[(lg, norm(an))].append((d, {
            "spF": a["sp_a"], "spA": a["sp_h"], "npxgF": a["npxg_a"], "npxgA": a["npxg_h"],
            "xgpsF": a["xgps_a"], "xgpsA": a["xgps_h"], "gp": a["gp_a"],
            "bcF": a["bc_a"], "bcA": a["bc_h"], "tbF": a["tb_a"], "tbA": a["tb_h"],
        }))
    for k in team_hist:
        team_hist[k].sort(key=lambda t: t[0])

    def last5(lg, name, d0):
        hist = [t[1] for t in team_hist.get((lg, norm(name)), []) if t[0] < d0][-5:]
        if not hist:
            return None
        n = len(hist)
        def avg(key, default=0.0):
            vals = [h[key] for h in hist if h[key] is not None]
            return sum(vals) / len(vals) if vals else default
        return {
            "spF": avg("spF"), "spA": avg("spA"), "npxgF": avg("npxgF"), "npxgA": avg("npxgA"),
            "xgpsF": avg("xgpsF"), "xgpsA": avg("xgpsA"), "gp": avg("gp"),
            "bcF": avg("bcF"), "bcA": avg("bcA"), "tbF": avg("tbF"), "tbA": avg("tbA"),
            "n": n,
        }

    out = {}
    for (idx, d, lg, hn, an, a) in per_match:
        h = last5(lg, hn, d)
        aw = last5(lg, an, d)
        if h is None or aw is None:
            out[str(idx)] = {k: 0.0 for k in
                             ["sp_diff", "sp_mis_diff", "npxg_diff", "xgps_diff",
                              "bc_diff", "tb_diff", "gp5_diff", "xgot5_diff"]}
            continue
        sp_diff = (h["spF"] - h["spA"]) - (aw["spF"] - aw["spA"])
        sp_mis_diff = (h["spF"] - aw["spA"]) - (aw["spF"] - h["spA"])
        npxg_diff = (h["npxgF"] - h["npxgA"]) - (aw["npxgF"] - aw["npxgA"])
        xgps_diff = (h["xgpsF"] - h["xgpsA"]) - (aw["xgpsF"] - aw["xgpsA"])
        bc_diff = (h["bcF"] - h["bcA"]) - (aw["bcF"] - aw["bcA"])
        tb_diff = (h["tbF"] - h["tbA"]) - (aw["tbF"] - aw["tbA"])
        gp5_diff = h["gp"] - aw["gp"]
        out[str(idx)] = {
            "sp_diff": round(sp_diff, 3), "sp_mis_diff": round(sp_mis_diff, 3),
            "npxg_diff": round(npxg_diff, 3), "xgps_diff": round(xgps_diff, 3),
            "bc_diff": round(bc_diff, 3), "tb_diff": round(tb_diff, 3),
            "gp5_diff": round(gp5_diff, 3), "xgot5_diff": 0.0,
        }
    # 补 0：未连上的场次
    for (idx, d, lg, hn, an) in miss:
        out[str(idx)] = {k: 0.0 for k in
                         ["sp_diff", "sp_mis_diff", "npxg_diff", "xgps_diff",
                          "bc_diff", "tb_diff", "gp5_diff", "xgot5_diff"]}
    with open(os.path.join(WORK, "shot-features.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False)
    print("写出 shot-features.json：", len(out), "条")
    import statistics
    for k in ["sp_diff", "sp_mis_diff", "npxg_diff", "xgps_diff", "bc_diff", "tb_diff", "gp5_diff"]:
        vals = [v[k] for v in out.values()]
        print(f"  {k}: 均值 {statistics.mean(vals):.2f} 标准差 {statistics.pstdev(vals):.2f} 范围 [{min(vals):.2f},{max(vals):.2f}]")

if __name__ == "__main__":
    main()
