"""因素 3：预期积分差（xPts gap）。
- 每场 xPts：2025/26 用 Understat fixtures.csv 自带的胜/平/负概率（xPts=3*P胜+P平）；
  2026/27 用 fd HxG/AxG 独立泊松算 P(胜/平/负)。
- 滚动近 5 场（同联赛、按日期，跨赛季连续）：实际积分 - xPts。
- 特征：xpts_gap_diff（主队近5场超常分 - 客队近5场超常分）、xpts5_diff（近5场 xPts/场差）。
用法：venv/bin/python build-xpts.py
"""
import csv, json, math, importlib.util, os
_spec = importlib.util.spec_from_file_location("bs", os.path.join(os.path.dirname(os.path.abspath(__file__)), "build-shot2025.py"))
_bs = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_bs)
norm = _bs.norm

_HERE = os.path.dirname(os.path.abspath(__file__))
WORK = os.path.normpath(os.path.join(_HERE, "..", "work"))
DATA = os.path.normpath(os.path.join(_HERE, "..", "data"))

def pois(k, lam):
    p = math.exp(-lam)
    for i in range(1, k + 1):
        p *= lam / i
    return p

def pois_probs(lh, la):
    ph = pd = pa = 0.0
    for h in range(9):
        for a in range(9):
            p = pois(h, lh) * pois(a, la)
            if h > a:
                ph += p
            elif h == a:
                pd += p
            else:
                pa += p
    s = ph + pd + pa
    return ph / s, pd / s, pa / s

def main():
    cases = json.load(open(os.path.join(WORK, "five-leagues-cases-2season.json"), encoding="utf-8"))["cases"]
    xgmap = json.load(open(os.path.join(WORK, "cases-xg-2season.json"), encoding="utf-8"))
    # 2025/26 Understat 概率
    LG = {"英超": "epl", "西甲": "la-liga", "意甲": "serie-a", "德甲": "bundesliga", "法甲": "ligue-1"}
    prob = {}
    for lg, slug in LG.items():
        for r in csv.DictReader(open(os.path.join(DATA, "xg2025", f"{slug}-fixtures.csv"), encoding="utf-8")):
            key = (r["date"], lg, norm(r["home"]), norm(r["away"]))
            prob[key] = (float(r["home_win_probability"]), float(r["draw_probability"]),
                         float(r["away_win_probability"]))
    print("Understat 2025/26 概率场次：", len(prob))

    # 每场 xPts
    per_match = []  # (idx, date, league, home, away, xpts_h, xpts_a, pts_h, pts_a)
    miss25 = 0
    for idx, c in enumerate(cases):
        hg, ag = c["homeGoals"], c["awayGoals"]
        pts_h = 3 if hg > ag else (1 if hg == ag else 0)
        pts_a = 3 if ag > hg else (1 if ag == hg else 0)
        if c["season"] == "2025-26":
            key = (c["date"], c["league"], norm(c["homeName"]), norm(c["awayName"]))
            p = prob.get(key)
            if p is None:
                miss25 += 1
                continue
            xh = 3 * p[0] + p[1]
            xa = 3 * p[2] + p[1]
        else:
            x = xgmap[str(idx)]
            if x.get("hxg") is None:
                continue
            ph, pd, pa = pois_probs(x["hxg"], x["axg"])
            xh = 3 * ph + pd
            xa = 3 * pa + pd
        per_match.append((idx, c["date"], c["league"], c["homeName"], c["awayName"], xh, xa, pts_h, pts_a))
    print(f"有 xPts 的场次：{len(per_match)}（2025/26 未连上 {miss25} 场）")

    # 滚动近 5 场：按（联赛，球队）分组，按日期排序
    from collections import defaultdict
    team_hist = defaultdict(list)  # (league, normname) -> list of (date, pts, xpts)
    for (idx, d, lg, hn, an, xh, xa, ph, pa) in per_match:
        team_hist[(lg, norm(hn))].append((d, ph, xh))
        team_hist[(lg, norm(an))].append((d, pa, xa))
    for k in team_hist:
        team_hist[k].sort(key=lambda t: t[0])

    def last5_gap(lg, name, d0):
        hist = [t for t in team_hist.get((lg, norm(name)), []) if t[0] < d0][-5:]
        if not hist:
            return 0.0, 0.0, 0
        gap = sum(p - x for _, p, x in hist)
        xpm = sum(x for _, _, x in hist) / len(hist)
        return gap, xpm, len(hist)

    out = {}
    for (idx, d, lg, hn, an, xh, xa, ph, pa) in per_match:
        gh, xh5, nh = last5_gap(lg, hn, d)
        ga, xa5, na = last5_gap(lg, an, d)
        out[str(idx)] = {
            "xpts_gap_h": round(gh, 3), "xpts_gap_a": round(ga, 3),
            "xpts_gap_diff": round(gh - ga, 3),
            "xpts5_h": round(xh5, 3), "xpts5_a": round(xa5, 3),
            "xpts5_diff": round(xh5 - xa5, 3),
            "xpts_gap_n_h": nh, "xpts_gap_n_a": na,
        }
    with open(os.path.join(WORK, "xpts-features.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False)
    print("写出 xpts-features.json：", len(out), "条")
    # 分布检查
    import statistics
    gd = [v["xpts_gap_diff"] for v in out.values()]
    print(f"xpts_gap_diff 均值 {statistics.mean(gd):.2f} 标准差 {statistics.pstdev(gd):.2f} 范围 [{min(gd):.1f},{max(gd):.1f}]")

if __name__ == "__main__":
    main()
