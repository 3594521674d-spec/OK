"""每场挑玩法：胜平负 / 红牌，哪个把握最大推哪个。

2026-12-08 05:51 郝爷令：进球期望值 lam 没用，删掉。大小球、角球、
让球三个玩法是靠 lam 的柏松比分分布算的，lam 一删它们也没了，
只剩胜平负（走胜平负三数）和红牌（走红牌率，不用 lam）。

把握 = 模型给这边的概率 - 训练集里这边的底数（实际占比）。
不用原始概率直接比：红牌“无”原始概率常年 0.8 以上，比谁都高，
但底数也是 0.84，减完把握接近 0，等于没信息——不拿它当推荐。
底数在训练集上算（只用已打完的训练场，不碰测试集）。

MARKETS 仍列 5 个玩法名（per_market 上报口径不变，删掉的 3 个永远是
0 场 0 对）；真正会推的只有胜平负和红牌。离线测：每个玩法各推了多少场、
各对了多少场。
"""
import json
import math
import os

_HERE = os.path.dirname(os.path.abspath(__file__))

MARKETS = ("胜平负", "大小球", "角球", "让球", "红牌")


def base_rates(train, feats):
    """训练集底数：每个玩法每一边的实际占比。"""
    wdl = {"H": 0, "D": 0, "A": 0}
    ou = {"大": 0, "小": 0}
    cou = {"大": 0, "小": 0}
    rou = {"有": 0, "无": 0}
    n = 0
    for c in train:
        f = feats.get(c["idx"])
        if f is None:
            continue
        n += 1
        if c.get("actual") in wdl:
            wdl[c["actual"]] += 1
        hg, ag = int(c["homeGoals"]), int(c["awayGoals"])
        ou["大" if hg + ag >= 3 else "小"] += 1
        cou["大" if int(f["hc"]) + int(f["ac"]) >= 10 else "小"] += 1
        rou["有" if int(f["hr"]) + int(f["ar"]) >= 1 else "无"] += 1
    # 让球底数不在这里算：强队要胜平负三数来定，调用方用 handicap_base_rates
    # 在训练集上单独算，再拼进 base。
    return {
        "wdl": {k: v / n for k, v in wdl.items()},
        "ou": {k: v / n for k, v in ou.items()},
        "corners_ou": {k: v / n for k, v in cou.items()},
        "redcards_ou": {k: v / n for k, v in rou.items()},
        "n": n,
    }


def pick_from_wdl(floored, feat, base, mgenes=None, bias=None, home=None, away=None):
    """一场挑一个玩法：输入已整形好的胜平负三数 floored（不再跑 case）。
    给未来场次用：窗口文件的 raw 经下限+Elo 整形后直接传进来，不用
    库里 case。行为与原来 pick_for_match 完全一致（平局规则、两个玩法
    的算法、并列顺序都不变）。返回 dict：market/side/p/edge + 各玩法明细。
    bias 是 5 个把握偏置基因（胜平负/大小球/角球/让球/红牌顺序），
    None 时按 0 算：加在各玩法的把握上再取最大，管“每场选哪个市场”
    这条选择逻辑本身（2026-12-07 郝爷骂训练偷懒后真训）。
    2026-12-08 05:51 郝爷令删 lam：大小球/角球/让球三个玩法靠 lam 的
    柏松比分分布，已删；只剩胜平负和红牌。mgenes 只剩第 5 个（红牌率
    修正）还在用，其余 4 个不再读。home/away 是主客队中文名：在对赛
    胜平负覆盖表里的对赛，胜平负 pick 在平局规则之后被覆盖表改写
    （full_predict.apply_matchup_wdl_override，与 evolve.pick_for_case
    同一入口、同一张表）。"""
    from evolve import draw_aware
    from full_predict import apply_matchup_wdl_override, predict_redcards_ou
    if mgenes is None:
        red_scale = 1.0
    else:
        red_scale = float(mgenes[4])
    sides = ["H", "D", "A"]
    side_zh = {"H": "主胜", "D": "平局", "A": "客胜"}
    # 胜平负 pick：平局规则先判（与 pick_for_case 同口径），再走对赛胜平负覆盖
    if draw_aware(floored):
        wdl_pick = 1
    else:
        wdl_pick = max(range(3), key=lambda i: floored[i])
    if home is None:
        home = feat.get("home")
    if away is None:
        away = feat.get("away")
    wdl_pick, wdl_overridden = apply_matchup_wdl_override(wdl_pick, home, away)
    exp_r = (float(feat["hr_rate"]) + float(feat["ar_rate"])) * red_scale

    cands = {}
    # 胜平负
    p_wdl = floored[wdl_pick]
    cands["胜平负"] = (side_zh[sides[wdl_pick]], p_wdl,
                       p_wdl - base["wdl"][sides[wdl_pick]])
    # 红牌
    rou_pick, p_any, p_none = predict_redcards_ou(exp_r)
    if rou_pick == "有":
        cands["红牌"] = ("有", p_any, p_any - base["redcards_ou"]["有"])
    else:
        cands["红牌"] = ("无", p_none, p_none - base["redcards_ou"]["无"])

    # 把握最大的那个；并列按 胜平负 > 红牌。把握偏置基因（bias）先加在
    # 各玩法的把握上再比：管选择逻辑本身；bias 里只有下标 0（胜平负）
    # 和下标 4（红牌）还在用，其余 3 个是已删玩法的偏置，不再读。
    if bias is None:
        bias = [0.0] * 5
    else:
        bias = [float(v) for v in bias]
    live = ("胜平负", "红牌")
    live_bias = {"胜平负": bias[0], "红牌": bias[4]}
    best_market = None
    best_edge = None
    for m in live:
        edge = cands[m][2] + live_bias[m]
        if best_edge is None or edge > best_edge:
            best_market, best_edge = m, edge
    side, p, edge = cands[best_market]
    return {
        "market": best_market, "side": side, "p": round(p, 3),
        "edge": round(edge, 3),
        "fav_home": floored[0] >= floored[2], "wdl_pick": sides[wdl_pick],
        "wdl_pick_zh": side_zh[sides[wdl_pick]],
        "wdl_override": wdl_overridden,
        "detail": {m: {"side": s, "p": round(pp, 3), "edge": round(e, 3)}
                   for m, (s, pp, e) in cands.items()},
    }


def pick_for_match(case, feat, genome, base, mgenes=None):
    """一场挑一个玩法。返回 dict：market/side/p/edge + 各玩法明细。
    mgenes 是 5 个玩法基因（None 时就是原来公式版）。把握偏置基因
    从 BIAS_GENE_START 起的 5 位取（跨联赛尺度基因插入后不是写死的 31），
    genome 短于偏置段末尾时偏置按 0 算（老基因组照样跑）。"""
    from evolve import BIAS_GENE_START, pick_for_case
    wdl_pick, info = pick_for_case(case, genome)
    bias = [float(genome[BIAS_GENE_START + i])
            if len(genome) > BIAS_GENE_START + i else 0.0
            for i in range(5)]
    return pick_from_wdl(info["floored"], feat, base, mgenes, bias=bias,
                         home=case.get("homeNameZh") or case.get("homeName"),
                         away=case.get("awayNameZh") or case.get("awayName"))


def pick_for_upcoming(floored, feat, base, mgenes=None, bias=None, home=None, away=None):
    """未来场次挑一个玩法：floored 是窗口 raw 经下限+Elo 整形后的
    胜平负三数。返回同 pick_for_match 的 dict。bias 是 5 个把握偏置
    基因（None 时按 0 算），调用方从最好基因组的偏置段取。
    home/away 给了才走对赛胜平负覆盖；调用方（pick-parlays.py）目前没传，
    未来场次那条线暂不覆盖（与进球数覆盖那时的同一口子，见
    work/matchup_goal_override_result.json）。"""
    return pick_from_wdl(floored, feat, base, mgenes, bias=bias,
                         home=home, away=away)


def _actuals(case, feat, fav_home, line=1.5):
    """一场五个玩法的实际结果。让球实际：强队净胜球 > line 才算穿。"""
    hg, ag = int(case["homeGoals"]), int(case["awayGoals"])
    actual_cover = (hg - ag > line) if fav_home else (ag - hg > line)
    return {
        "胜平负": case.get("actual"),
        "大小球": "大" if hg + ag >= 3 else "小",
        "角球": "大" if int(feat["hc"]) + int(feat["ac"]) >= 10 else "小",
        "让球": "穿" if actual_cover else "不穿",
        "红牌": "有" if int(feat["hr"]) + int(feat["ar"]) >= 1 else "无",
    }


def _side_to_wdl(side):
    return {"主胜": "H", "平局": "D", "客胜": "A"}[side]


DOUBLE_CHANCE_MARKETS = ("胜平负", "双选")


def _normalize_wdl(probs):
    """任意三个数 -> 归一化的 [H, D, A]；和不为正时给均匀。"""
    p = [max(0.0, float(v)) for v in probs]
    s = sum(p)
    return [v / s for v in p] if s > 0 else [1.0 / 3.0] * 3


def double_chance_choice(floored, top_k=2):
    """双选（复式）：挑两个最可能的胜负方向合买，只排除一个。

    floored 是整形后 [H, D, A]。top_k=2 时买概率最大两边，排除最小的
    那一边；top_k=3 时三边全包（= 不选，仅作对照）。返回
    (买的边列表按概率从高到低, 排除的边)。
    2026-12-08 加：模型的平局概率校准好，但几乎不判平局（选边阶段
    平局总被压掉），平局只能靠复式兜住。串子面板只买胜平负、照旧不动。
    """
    order = sorted(range(3), key=lambda i: -floored[i])
    k = max(1, min(3, int(top_k)))
    return order[:k], order[k:]


def evaluate_double_chance(cases, feats, genome, base, top_k=2, mgenes=None):
    """测试集口径的复式（双选）报数：每场买 top_k 边，覆盖到就记对。

    与 evaluate_picker 同一批场（有 full-predict 特征的场），
    返回 {"n", "correct", "covered_single", ...}：covered_single 是同样
    只买最高边（= 单关口径）的对场数，便于对照复式多兜了几场。
    不进 GA 适应度、不改任何选择逻辑，只报数。
    """
    from evolve import pick_for_case
    n = correct = single = 0
    by_pick = {"H": 0, "D": 0, "A": 0}
    for case in cases:
        if feats.get(case["idx"]) is None:
            continue
        _pick, info = pick_for_case(case, genome)
        fl = _normalize_wdl(info["floored"])
        buy, _excluded = double_chance_choice(fl, top_k)
        act = case.get("actual")
        if act not in ("H", "D", "A"):
            continue
        n += 1
        ai = ("H", "D", "A").index(act)
        if ai in buy:
            correct += 1
            by_pick[act] += 1
        if buy and ai == buy[0]:
            single += 1
    return {"n": n, "correct": correct, "covered_single": single,
            "covered_by_actual": by_pick, "top_k": top_k}


def evaluate_picker(cases, feats, genome, base, mgenes=None):
    """一批 cases 跑挑玩法（2026-12-08 删 lam 后只剩胜平负和红牌两个玩法，
    大小球/角球/让球的 per_market 永远是 0 场 0 对）。返回每个玩法推了多少场、
    对了多少场 + 逐场明细 + skill（玩法技能分 =（对场数 - 按底数期望对场数）
    / 场数）。
    base 必须含 handicap（调用方在训练集上用 handicap_base_rates 算好），
    底数一律只用训练集，不碰被评的这批。mgenes 是 5 个玩法基因
    （None 时就是原来公式版）；把握偏置基因从基因组里的偏置段取
    （BIAS_GENE_START 起 5 个，跨联赛强弱尺度基因 [31] 插在前面后不再写死 31）。
    技能分不用 raw 对场率：全推高底数边（红牌“无”）期望也一样高，
    技能分是 0，白推。"""
    hc_line = float(mgenes[3]) if mgenes is not None else 1.5
    per_market = {m: {"n": 0, "correct": 0} for m in MARKETS}
    total = correct = 0
    base_expected = 0.0
    detail = []
    for case in cases:
        feat = feats.get(case["idx"])
        if feat is None:
            continue
        rec = pick_for_match(case, feat, genome, base, mgenes)
        act = _actuals(case, feat, rec["fav_home"], line=hc_line)
        m = rec["market"]
        if m == "胜平负":
            ok = _side_to_wdl(rec["side"]) == act["胜平负"]
        else:
            ok = rec["side"] == act[m]
        # 按底数期望对场数：这场推的那边，训练集底数是多少
        if m == "胜平负":
            base_expected += base["wdl"][_side_to_wdl(rec["side"])]
        elif m == "大小球":
            base_expected += base["ou"][rec["side"]]
        elif m == "角球":
            base_expected += base["corners_ou"][rec["side"]]
        elif m == "让球":
            base_expected += base["handicap"][rec["side"]]
        else:
            base_expected += base["redcards_ou"][rec["side"]]
        per_market[m]["n"] += 1
        if ok:
            per_market[m]["correct"] += 1
        total += 1
        if ok:
            correct += 1
        detail.append({
            "idx": case["idx"], "date": case["date"], "league": case["league"],
            "home": case.get("homeNameZh") or case["homeName"],
            "away": case.get("awayNameZh") or case["awayName"],
            "market": m, "side": rec["side"], "p": rec["p"], "edge": rec["edge"],
            "fav_home": rec["fav_home"],
            "actual_score": [int(case["homeGoals"]), int(case["awayGoals"])],
            "actual": act, "correct": ok,
            "detail": rec["detail"],
        })
    skill = (correct - base_expected) / total if total else 0.0
    return {"n": total, "correct": correct, "per_market": per_market,
            "skill": skill, "base_expected": base_expected,
            "detail": detail}


def train_edge_dist(train, feats, genome, base, mgenes=None):
    """训练集上每个玩法被挑中时的把握分布（排好序的把握列表）。
    用途：不同玩法的把握量尺不一样——胜平负把握能上 0.43，红牌把握
    顶多 0.18，直接比大小永远是胜平负赢，串子又变回全是胜平负。
    所以跨玩法比的是把握在自家玩法里的排位（百分位），不是原始数。
    底数、基因都与调用方一致（训练集，不碰测试集/窗口场）。
    2026-12-08 删 lam 后只剩胜平负和红牌会被挑中，其余玩法的分布是空表。"""
    r = evaluate_picker(train, feats, genome, base, mgenes=mgenes)
    dist = {m: [] for m in MARKETS}
    for d in r["detail"]:
        dist[d["market"]].append(d["edge"])
    for m in MARKETS:
        dist[m].sort()
    return dist


def edge_pct(dist, market, edge):
    """把握在自家玩法训练分布里的排位（0~1，越大越靠前）。
    拉普拉斯平滑 (k+1)/(n+2)：该玩法训练集里挑得少的（红牌训练只挑
    3 场），排位再高也被压下来——3 个样本的第 1 名不等于 100 个样本
    的第 1 名。一个没挑过时返回 0.5（中位，不偏不倚）。"""
    import bisect
    xs = dist.get(market) or []
    if not xs:
        return 0.5
    k = bisect.bisect_right(xs, edge)
    return (k + 1) / (len(xs) + 2)


def handicap_base_rates(cases, feats, genome, line=1.5):
    """让球底数（强队让 line 口径）：训练集强队穿 / 不穿的实际占比。
    底数必须按基因的盘口现算（盘口变了，不穿的底数跟着变），不然
    把握会被虚算大。调用方在训练集上算好、按基因盘口传进来。"""
    from evolve import pick_for_case
    cover = not_cover = 0
    n = 0
    for c in cases:
        f = feats.get(c["idx"])
        if f is None:
            continue
        _, info = pick_for_case(c, genome)
        fl = info["floored"]
        fav_home = fl[0] >= fl[2]
        hg, ag = int(c["homeGoals"]), int(c["awayGoals"])
        if (hg - ag > line) if fav_home else (ag - hg > line):
            cover += 1
        else:
            not_cover += 1
        n += 1
    return {"穿": cover / n, "不穿": not_cover / n}


if __name__ == "__main__":
    import sys
    sys.path.insert(0, _HERE)
    from data_bridge import load_cases, train_cases, test_cases
    from evolve import DEFAULT_GENOME, genome_from_dict
    from full_predict import load_feats
    cases = load_cases()
    feats = load_feats()
    train = train_cases(cases)
    test = test_cases(cases)
    try:
        res = json.load(open(os.path.join(_HERE, "results.json"), encoding="utf-8"))
        genome = genome_from_dict(res["evolution"]["best_genome"])
    except Exception:
        genome = list(DEFAULT_GENOME)
    base = base_rates(train, feats)
    from evolve import HANDICAP_LINE_GENE_INDEX, LAM_SCALE_GENE_INDEX
    _line = float(genome[HANDICAP_LINE_GENE_INDEX]) if len(genome) > HANDICAP_LINE_GENE_INDEX else 1.5
    base["handicap"] = handicap_base_rates(train, feats, genome, line=_line)
    print("底数（训练集）：胜平负 " +
          " ".join(f"{k}{round(v, 3)}" for k, v in base["wdl"].items()) +
          "；大小球 " +
          " ".join(f"{k}{round(v, 3)}" for k, v in base["ou"].items()) +
          "；角球 " +
          " ".join(f"{k}{round(v, 3)}" for k, v in base["corners_ou"].items()) +
          "；让球 " +
          " ".join(f"{k}{round(v, 3)}" for k, v in base["handicap"].items()) +
          "；红牌 " +
          " ".join(f"{k}{round(v, 3)}" for k, v in base["redcards_ou"].items()))
    for label, subset in (("训练", train), ("测试", test)):
        r = evaluate_picker(subset, feats, genome, base,
                            mgenes=genome[LAM_SCALE_GENE_INDEX:LAM_SCALE_GENE_INDEX + 5])
        parts = "、".join(
            f"{m}推{r['per_market'][m]['n']}场对{r['per_market'][m]['correct']}场"
            for m in MARKETS)
        print(f"{label} {r['n']} 场：共对 {r['correct']} 场；{parts}")
    # 测试集逐场推荐写文件
    r = evaluate_picker(test, feats, genome, base, mgenes=genome[LAM_SCALE_GENE_INDEX:LAM_SCALE_GENE_INDEX + 5])
    with open(os.path.join(_HERE, "market-picks.json"), "w", encoding="utf-8") as f:
        json.dump(r["detail"], f, ensure_ascii=False)
    print(f"写了 market-picks.json（{len(r['detail'])} 场）")
