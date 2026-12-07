"""全预测（只剩红牌数 / 红牌大小盘）。

2026-12-08 05:51 郝爷令：进球期望值 lam 没用，删掉。
删掉的东西（不再算、不再读、不再出）：
  比分、最可能比分、大小球、让球、角球个数、角球大小盘，
  以及它们底下的独立柏松比分分布、胜平负加权分布、进球期望倍数/倾斜。
胜平负层不在这里（走 evolve.pick_for_case 的 LR + 基因组 + 整形），
对赛胜平负覆盖表 MATCHUP_WDL_OVERRIDES 留着（只改判边，不用 lam）。
红牌层留着：红牌率（hr_rate/ar_rate）不是 lam，红牌预测不走进球期望；
郝爷 2026-12-08 05:18 那次也只从胜平负层去掉红牌率，红牌当玩法没碰。

只用 Python 标准库。
"""
import json
import math
import os

_HERE = os.path.dirname(os.path.abspath(__file__))
FEATS_PATH = os.path.join(_HERE, "full-predict-features.json")

# 对赛胜平负覆盖表（郝爷 2026-12-08 05:41 令：进球数没必要，只挑胜平负
# 就够了，方向是一个东西，调一个东西就行；进球数那层的对赛覆盖已去掉，
# 只留胜平负的调整）。按（主队，客队）key，以后能往里加别的对赛。
# 不是基因：不进化、不参与训练、不进 fitness。只改判边（pick），胜平负
# 三数本身不动；覆盖在整形 + 平局规则之后生效，确定性翻边。
#   赫塔费主场打瓦伦西亚：判客胜（瓦伦西亚赢）。
#   瓦伦西亚主场打赫塔费：判主胜（本来就对，保持）。
MATCHUP_WDL_OVERRIDES = {
    ("瓦伦西亚", "赫塔费"): 0,
    ("赫塔费", "瓦伦西亚"): 2,
}


def apply_matchup_wdl_override(pick, home=None, away=None):
    """对赛胜平负覆盖：(home, away) 在覆盖表里就返回表里的边，否则原样返回。
    返回 (pick, overridden)。主客队名没给（None）或 pick 是 None 时不覆盖。"""
    if pick is None or home is None or away is None:
        return pick, False
    ov = MATCHUP_WDL_OVERRIDES.get((home, away))
    if ov is None:
        return pick, False
    return ov, True


def poisson_pmf(k, lam):
    """柏松 P(X=k)，标准库实现。通用小工具，留给 work/ 诊断脚本用；
    live 预测层已不用它（红牌大小盘走 math.exp，比分层已删）。"""
    if lam <= 0:
        return 1.0 if k == 0 else 0.0
    return math.exp(-lam) * (lam ** k) / math.factorial(k)


def predict_redcards_ou(exp_total):
    """红牌大小盘（0.5 张）：有红牌 vs 无红牌。返回 (pick, p_any, p_none)。"""
    p_none = math.exp(-exp_total)
    p_any = 1.0 - p_none
    pick = "有" if p_any >= p_none else "无"
    return pick, p_any, p_none


def predict_redcards(exp_total):
    """红牌个数分档：取柏松众数（最可能那个数），封顶 2。
    lam<1 众数是 0，1<=lam<2 众数是 1，lam>=2 众数是 2+。
    之前用 0.5 当阈值，lam 在 0.5-1 之间就猜 1，结果比永远猜 0 还差
    （测试 148 对 149 场），众数才是对的。返回 (bucket, exp)。
    bucket 是 0 / 1 / 2（2 代表 2+）。"""
    return min(int(exp_total), 2), float(exp_total)


def load_feats(path=FEATS_PATH):
    """读 full-predict-features.json，返回 {idx: feat}（idx 转 int）。"""
    with open(path, encoding="utf-8") as f:
        d = json.load(f)
    return {int(k): v for k, v in d.items()}


def predict_case(feat, wdl_q=None, mgenes=None, home=None, away=None):
    """一场给红牌预测。feat 是 full-predict-features.json 里的一条。
    mgenes 是 5 个玩法基因（None 时就是原来公式版：1.0/0.0/1.0/1.5/1.0）；
    现在只有第 5 个（红牌率修正，基因下标 30）还在用，其余 4 个已随
    进球数层删掉、不再读。wdl_q/home/away 留着只为调用方签名不变，
    现在不用。
    返回 dict：redcards/exp_redcards/redcards_ou/p_red_any/p_red_none，
    外加 removed（已删的玩法名）。比分/大小球/让球/角球不再出。"""
    red_scale = float(mgenes[4]) if mgenes is not None else 1.0
    exp_r = (float(feat["hr_rate"]) + float(feat["ar_rate"])) * red_scale
    r_bucket, _ = predict_redcards(exp_r)
    rou_pick, p_r_any, p_r_none = predict_redcards_ou(exp_r)
    return {
        "redcards": r_bucket, "exp_redcards": round(exp_r, 3),
        "redcards_ou": rou_pick, "p_red_any": round(p_r_any, 3),
        "p_red_none": round(p_r_none, 3),
        "removed": ["score", "ou", "corners", "corners_ou", "handicap"],
    }


def evaluate(cases, feats, wdl_probs=None, mgenes=None):
    """一批 cases 的红牌评测。cases 需含 idx/homeGoals/awayGoals。
    wdl_probs/mgenes 留着只为调用方签名不变，现在不用（红牌不走胜平负
    加权；mgenes 只有第 5 个红牌率修正还在用）。
    返回红牌分档/精确数/大小盘的对场数 + 逐场明细 + removed。
    比分/大小球/角球/让球的键已删，调用方按旧键取会 KeyError，
    run.py 4b 那步有 try/except，会跳过并写 full_predict={}。"""
    n = 0
    red_exact = 0       # 精确总数对上
    red_bucket_ok = 0   # 0/1/2+ 分档对上
    red_always0 = 0     # 基线：永远猜 0 红牌对几场
    red_ou_ok = 0
    red_any_n = 0
    red_any_ok = 0
    red_none_n = 0
    red_none_ok = 0
    detail = []
    for case in cases:
        feat = feats.get(case["idx"])
        if feat is None:
            continue
        hg, ag = int(case["homeGoals"]), int(case["awayGoals"])
        hr, ar = int(feat["hr"]), int(feat["ar"])
        pred = predict_case(feat, None, mgenes)
        n += 1
        # 红牌
        actual_r = hr + ar
        if pred["redcards"] == min(actual_r, 2):
            red_bucket_ok += 1
        if pred["redcards"] == actual_r:
            red_exact += 1
        if actual_r == 0:
            red_always0 += 1
        actual_rou = "有" if actual_r >= 1 else "无"
        if pred["redcards_ou"] == actual_rou:
            red_ou_ok += 1
        if actual_rou == "有":
            red_any_n += 1
            if pred["redcards_ou"] == "有":
                red_any_ok += 1
        else:
            red_none_n += 1
            if pred["redcards_ou"] == "无":
                red_none_ok += 1
        detail.append({
            "idx": case["idx"], "date": case["date"], "league": case["league"],
            "home": case.get("homeNameZh") or case["homeName"],
            "away": case.get("awayNameZh") or case["awayName"],
            "actual_score": [hg, ag],
            "actual_redcards": actual_r, "pred_redcards": pred["redcards"],
            "pred_redcards_ou": pred["redcards_ou"],
        })
    return {
        "n": n,
        "redcards_bucket_correct": red_bucket_ok,
        "redcards_exact": red_exact,
        "redcards_always0_correct": red_always0,
        "redcards_ou_correct": red_ou_ok,
        "redcards_ou_any": {"n": red_any_n, "correct": red_any_ok},
        "redcards_ou_none": {"n": red_none_n, "correct": red_none_ok},
        "removed": ["score", "ou", "corners", "corners_ou", "handicap"],
        "detail": detail,
    }


if __name__ == "__main__":
    from data_bridge import load_cases, train_cases, test_cases
    cases = load_cases()
    feats = load_feats()
    print(f"特征：{len(feats)} 场（进球期望值已删，只剩红牌层）")
    for label, subset in (("训练", train_cases(cases)), ("测试", test_cases(cases))):
        r = evaluate(subset, feats)
        print(f"{label} {r['n']} 场：红牌分档对 {r['redcards_bucket_correct']} 场、"
              f"精确数对 {r['redcards_exact']} 场"
              f"（永远猜 0 红牌对 {r['redcards_always0_correct']} 场），"
              f"红牌大小 0.5 对 {r['redcards_ou_correct']} 场"
              f"（有 {r['redcards_ou_any']['correct']}/{r['redcards_ou_any']['n']}，"
              f"无 {r['redcards_ou_none']['correct']}/{r['redcards_ou_none']['n']}）；"
              f"已删：{', '.join(r['removed'])}")
