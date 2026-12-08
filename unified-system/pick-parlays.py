"""足球版统一系统 · 选两个六串一 (pick-parlays.py)

输入：predictions-window.json（窗口比赛，v14 模型 raw 三个数）
      evolution_state.json / results.json（最好基因组，31 个数，含 5 个玩法基因）
      zh_team_map.json（中文队名 -> CSV 英文名）+ CSV 历史（算未来场次特征）
选法（郝爷令：每场按最有把握的玩法推，不只买胜平负；2026-12-07）：
  1. 每场 raw 经下限+Elo 整形得胜平负三数；平局规则先判。
  2. 有特征的场跑挑玩法（2026-12-08 05:51 郝爷令删进球期望值后只剩
     胜平负和红牌，哪个把握最大推哪个）；
     没队名映射的场只推胜平负，并在输出里标出来（不静默）。
  3. 胜平负推平局的场不要（串子没法买平局）；没数据的场不要。
  4. 按把握从高到低排，把握并列按概率、再按开球早晚。
  5. 取前 12 场：前 6 场串一，后 6 场串二。
输出：parlays.json（两个串子 + 落选场；每场标玩法和一边）。
只写统一系统自己的文件，不碰蓝鱼。模拟盘，不真下单。
用法：python3 pick-parlays.py [输出路径，缺省 parlays.json]
"""
import json
import os
import sys
import time

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from evolve import (HANDICAP_LINE_GENE_INDEX, LAM_SCALE_GENE_INDEX,  # noqa: E402
                    apply_elo_multiplier,
                    apply_floors, draw_aware, genome_from_dict)
from market_pick import (base_rates, edge_pct, handicap_base_rates,  # noqa: E402
                        pick_for_upcoming, train_edge_dist)
from upcoming_feats import feat_for, load_history, load_zh_map  # noqa: E402

SIDES = ("H", "D", "A")
SIDE_ZH = {"H": "主胜", "D": "平局", "A": "客胜"}


def _load_genome():
    """最好基因组（完整 31 个数）。读不到 evolution_state 就读 results.json。"""
    for path, key in ((os.path.join(_HERE, "evolution_state.json"), "best_genome"),
                      (os.path.join(_HERE, "results.json"), None)):
        try:
            d = json.load(open(path, encoding="utf-8"))
            bg = d["best_genome"] if key else d["evolution"]["best_genome"]
            g = genome_from_dict(bg)
            print(f"用最好基因组（{os.path.basename(path)}）：{len(g)} 个数，"
                  f"下限 {[round(v, 4) for v in g[0:3]]}，Elo 倍率 {g[3]:.4f}，"
                  f"玩法基因 {[round(v, 4) for v in g[LAM_SCALE_GENE_INDEX:LAM_SCALE_GENE_INDEX + 5]]}")
            return g
        except Exception as e:
            print(f"读 {path} 失败：{e}")
    raise SystemExit("没找到最好基因组，选不了串子")


def _load_base(genome):
    """训练集底数（只用训练集，不碰测试集/窗口场），玩法基因用最好基因组那 5 个。
    口径与 run.py 挑玩法那步一致。另算训练集上每个玩法被挑中时的把握分布，
    供跨玩法排位用（见 market_pick.train_edge_dist）。"""
    from data_bridge import load_cases, train_cases
    from full_predict import load_feats
    cases = load_cases()
    train = train_cases(cases)
    feats = load_feats()
    base = base_rates(train, feats)
    base["handicap"] = handicap_base_rates(
        train, feats, genome, line=float(genome[HANDICAP_LINE_GENE_INDEX]))
    print(f"底数（训练集 {len(train)} 场）：胜平负 "
          + " ".join(f"{k}{round(v, 3)}" for k, v in base["wdl"].items())
          + "；大小球 "
          + " ".join(f"{k}{round(v, 3)}" for k, v in base["ou"].items())
          + "；角球 "
          + " ".join(f"{k}{round(v, 3)}" for k, v in base["corners_ou"].items())
          + "；让球 "
          + " ".join(f"{k}{round(v, 3)}" for k, v in base["handicap"].items())
          + "；红牌 "
          + " ".join(f"{k}{round(v, 3)}" for k, v in base["redcards_ou"].items()))
    mgenes = list(genome[LAM_SCALE_GENE_INDEX:LAM_SCALE_GENE_INDEX + 5])
    dist = train_edge_dist(train, feats, genome, base, mgenes=mgenes)
    print("训练集各玩法被挑中时的把握个数："
          + "、".join(f"{m}{len(dist[m])}场" for m in
                      ("胜平负", "大小球", "角球", "让球", "红牌")))
    return base, mgenes, dist


def _market_label(market, side):
    """串子里的写法：胜平负只写一边（主胜），别的玩法写玩法+一边（大小球大）。"""
    return side if market == "胜平负" else market + side


def score_match(m, genome, base, mgenes, team_map, hist, lg_hist,
                edge_dist=None):
    """一场窗口比赛打分：整形胜平负三数 -> 有特征就挑玩法，没特征只推胜平负。
    返回 scored dict（带 market/side/label/p/edge/rank）。
    rank 是把握在自家玩法训练分布里的排位（0~1）：不同玩法量尺不一样，
    跨玩法比排位不比原始数，不然串子又全是胜平负。没给分布时 rank=把握。"""
    # 赔率融合（2026-12-08）：与 evolve 训练/评估同一套公式，模型 raw 与
    # 2026-12-09 郝爷令：禁止看赔率，不做赔率融合，只用模型自己的概率。
    raw = [float(v) for v in m["raw"]]
    adj = apply_elo_multiplier(raw, genome[3])
    shaped = apply_floors(adj, genome[0:3])
    srt = sorted(shaped, reverse=True)
    gap = srt[0] - srt[1]
    mprobs = [float(v) for v in m["probs"]]
    msrt = sorted(mprobs, reverse=True)
    mgap = msrt[0] - msrt[1]
    scored = {
        "date": m["date"], "time": m["time"], "league": m["league"],
        "home": m["home"], "away": m["away"], "src": m.get("src"),
        "nodata": bool(m.get("nodata", False)),
        "raw": raw, "rawD": m["rawD"], "flipped": m.get("flipped", False),
        "shaped": [round(v, 4) for v in shaped],
        "gap": round(gap, 4),
        "gap_model": round(mgap, 4),
        "ko": m["date"] + " " + m["time"],
    }
    csv_home = team_map.get(m["home"])
    csv_away = team_map.get(m["away"])
    if csv_home is None or csv_away is None:
        # 没队名映射：不静默归零，只推胜平负，标出来。
        if draw_aware(shaped):
            wdl_pick = 1
        else:
            wdl_pick = max(range(3), key=lambda i: shaped[i])
        side = SIDE_ZH[SIDES[wdl_pick]]
        _edge = round(shaped[wdl_pick] - base["wdl"][SIDES[wdl_pick]], 3)
        scored.update({
            "market": "胜平负", "side": side, "pick": SIDES[wdl_pick],
            "pick_zh": side, "wdl_pick": SIDES[wdl_pick],
            "wdl_pick_zh": side,
            "p": round(shaped[wdl_pick], 3),
            "edge": _edge,
            "rank": edge_pct(edge_dist, "胜平负", _edge)
                    if edge_dist is not None else _edge,
            "no_feat": True,
            "feat_note": "没队名映射，只推胜平负",
        })
    else:
        feat = feat_for(hist, lg_hist, m["date"], m["league"],
                        csv_home, csv_away)
        rec = pick_for_upcoming(shaped, feat, base, mgenes)
        side = rec["side"]
        scored.update({
            "market": rec["market"], "side": side,
            "pick": rec["wdl_pick"], "pick_zh": _market_label(rec["market"], side),
            "wdl_pick": rec["wdl_pick"], "wdl_pick_zh": rec["wdl_pick_zh"],
            "p": rec["p"], "edge": rec["edge"],
            "rank": edge_pct(edge_dist, rec["market"], rec["edge"])
                    if edge_dist is not None else rec["edge"],
            "detail": rec["detail"],
            "no_feat": False,
            "feat_missing": bool(feat.get("missing")),
        })
    scored["conf_pct"] = round(scored["p"] * 100, 1)
    scored["label"] = (f"{m['home']}对{m['away']}，"
                       f"买{_market_label(scored['market'], scored['side'])}")
    return scored


def form_parlays(scored):
    """打分好的场次 -> 两个六串一 + 落选。胜平负推平局的场不要，
    没数据的场不要；按排位（把握在自家玩法里的百分位）排，排位并列
    按把握、再按开球早晚。排位不比原始把握：胜平负把握能上 0.43，
    角球把握顶多 0.18，比原始数串子又全是胜平负。"""
    nodata = [s for s in scored if s["nodata"]]
    pool = [s for s in scored
            if not s["nodata"]
            and not (s["market"] == "胜平负" and s["side"] == "平局")]
    pool.sort(key=lambda s: (-s.get("rank", s["edge"]), -s["edge"], s["ko"]))
    picked = pool[:12]
    picked_ids = {id(s) for s in picked}
    dropped = []
    for s in scored:
        if id(s) in picked_ids:
            continue
        if s["nodata"]:
            reason = "没数据"
        elif s["market"] == "胜平负" and s["side"] == "平局":
            reason = "胜平负推平局"
        else:
            reason = "把握最低"
        dropped.append((s, reason))
    return picked[:6], picked[6:12], dropped, nodata


def _leg(s):
    return {"date": s["date"], "time": s["time"], "league": s["league"],
            "home": s["home"], "away": s["away"],
            "market": s["market"], "side": s["side"],
            "label": s["label"],
            "pick": s["pick"], "pick_zh": s["pick_zh"],
            "p": s["p"], "edge": s["edge"],
            "rank": round(s.get("rank", s["edge"]), 3),
            "conf_pct": s["conf_pct"],
            "rawD": s["rawD"],
            "no_feat": bool(s.get("no_feat", False))}


def main(out_path=None):
    genome = _load_genome()
    base, mgenes, edge_dist = _load_base(genome)
    try:
        team_map = load_zh_map()
        print(f"队名映射：{len(team_map)} 支")
    except Exception as e:
        print(f"队名映射读不到（{e}）：全部场只推胜平负")
        team_map = {}
    hist, lg_hist = load_history()
    pred = json.load(open(os.path.join(_HERE, "predictions-window.json"),
                          encoding="utf-8"))
    matches = pred["matches"]
    print(f"窗口比赛：{len(matches)} 场（{pred['meta']['start']} -> {pred['meta']['end']}）")

    scored = [score_match(m, genome, base, mgenes, team_map, hist, lg_hist,
                          edge_dist)
              for m in matches]
    for s in scored:
        print(f"  {s['ko']} {s['league']} {s['label']} 把握 {s['edge']} "
              f"排位 {round(s.get('rank', s['edge']), 3)} "
              f"概率 {s['p']} rawD {s['rawD']}"
              f"{' 没特征' if s.get('no_feat') else ''}"
              f"{' 翻转' if s['flipped'] else ''}")
    parlay1, parlay2, dropped, nodata = form_parlays(scored)
    print(f"没数据不进串子：{len(nodata)} 场")
    print(f"选中 {len(parlay1) + len(parlay2)} 场")
    for s, reason in dropped:
        print(f"  落选：{s['ko']} {s['home']} vs {s['away']} {s['label']} "
              f"把握 {s['edge']}（{reason}）")

    out = {
        "meta": {"window_start": pred["meta"]["start"],
                 "window_end": pred["meta"]["end"],
                 "model": "lanyu-ml-v14",
                 "genome": dict(zip(["floor_H", "floor_D",
                                     "floor_A", "elo_mult"],
                                    [round(v, 4) for v in genome[0:4]])),
                 "market_genes": [round(v, 4) for v in mgenes],
                 "pick_rule": "每场把握最大的玩法（2026-12-08 删进球期望值后只剩"
                              "胜平负和红牌）；串子按把握在自家玩法里的排位取前 12 场",
                 "candidates": len(matches),
                 "generated_at": time.strftime(
                     "%Y-%m-%d %H:%M:%S",
                     time.localtime(time.time() + 8 * 3600)) + " CST"},
        "parlay1": [_leg(s) for s in parlay1],
        "parlay2": [_leg(s) for s in parlay2],
        "dropped": [{"date": s["date"], "time": s["time"], "league": s["league"],
                     "home": s["home"], "away": s["away"],
                     "market": s["market"], "side": s["side"],
                     "label": s["label"],
                     "pick_zh": s["pick_zh"], "conf_pct": s["conf_pct"],
                     "rank": round(s.get("rank", s["edge"]), 3),
                     "reason": reason}
                    for s, reason in dropped],
    }
    out_path = out_path or os.path.join(_HERE, "parlays.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print(f"写出 {out_path}")
    return out


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else None)
