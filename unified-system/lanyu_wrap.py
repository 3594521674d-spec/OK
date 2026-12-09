"""蓝鱼模型包装（足球版统一系统）。

只读蓝鱼模型文件，不改蓝鱼任何文件。
模型：~/workspace/football-oss-js/lanyu/ml-model.json（v14，三分类 [H, D, A]，
每联赛一个 LR：coef 3x12、intercept 3 个数、scaler_mean/scaler_scale 标准化）。

打分流程与 ml-test43.py 的 score_saved 一致：
  标准化 -> coef @ x + intercept -> softmax 得 raw
  -> 翻转（换 raw 的 H/A，D 不动）-> shape_floors 下限托底
  -> pick = argmax(shaped)。

概率口径：
  raw / shaped 都是 0~1 的小数（三个数之和为 1）；
  rawD 是 raw 平局数换算成百分比（0~100），仅作诊断输出。
  C、gap 已删（2026-12-07 郝爷令），不再有 C 池、gap 跳过。
只用 Python 标准库 + numpy。
"""

import json
import math
import os

import numpy as np

# 模型文件：默认就是本文件所在的 unified-system/ml-model.json（仓库里和本地同一份）；
# 可用环境变量 LANYU_MODEL_PATH 覆盖。只改路径，不改逻辑。
DEFAULT_MODEL_PATH = os.environ.get(
    "LANYU_MODEL_PATH",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "ml-model.json"))

CLASSES = ["H", "D", "A"]

FEATURES = ["elo_chg_diff", "pi_gd", "att_diff", "def_diff",
            "g_att_diff", "sp_diff", "bc_diff",
            "simH_pts_diff", "simH_gd_diff"]  # 2026-12-07 删 xG：去掉 xg_att_diff、xgps_diff；2026-12-07 删 elo_diff_c：AI 诊断罪魁第一名，信号本身有问题，直接删

DEFAULT_FLOORS = [0.25, 0.20, 0.25]



def load_model(path=DEFAULT_MODEL_PATH):
    """读模型 JSON，返回 dict（原样，不做改写）。"""
    with open(path, encoding="utf-8") as f:
        model = json.load(f)
    if "leagues" not in model or "features" not in model:
        raise ValueError(f"模型文件缺 leagues/features：{path}")
    return model


def _softmax(logits):
    e = np.exp(np.asarray(logits, dtype=float) - np.max(logits))
    return [float(v) for v in e / e.sum()]


def shape_floors(p, floors=DEFAULT_FLOORS):
    """按 shape_floors 托底：低于下限的补到下限，缺的从高于下限的数里按比例扣。

    与 ml-test38.py 的 shape_floors 逐字一致（10 轮迭代、每轮先归一化）。
    输入/输出都是 0~1 的小数，三个数之和为 1。
    """
    floors = [float(v) for v in floors]
    out = [float(p[0]), float(p[1]), float(p[2])]
    for _ in range(10):
        s = out[0] + out[1] + out[2]
        out = [v / s for v in out]
        need = sum(floors[i] - out[i] for i in range(3) if out[i] < floors[i])
        if need > 0:
            excess = sum(out[i] - floors[i] for i in range(3) if out[i] > floors[i])
            if excess > 0:
                for i in range(3):
                    if out[i] < floors[i]:
                        out[i] = floors[i]
                    else:
                        out[i] -= need * (out[i] - floors[i]) / excess
        s = out[0] + out[1] + out[2]
        out = [v / s for v in out]
        if all(out[i] >= floors[i] - 1e-12 for i in range(3)):
            break
    return out


def score_features(model, league, feats12, h2h_gd=None, fin5_diff=None,
                   coef_mult=None, intercept_mult=1.0,
                   extra_feats=None, extra_coef=None, temp=1.0):
    """给一场打分。

    model：load_model() 读出的 dict；league：联赛中文名（英超/西甲/意甲/德甲/法甲）。
    feats12：9 个特征（2026-12-07 删 xG、删 elo_diff_c 后的 kept 顺序；也可传 dict，按特征名取；
        传 12 个数的旧 list 也兼容，按 kept 下标取）。
    h2h_gd / fin5_diff：已不用（翻转规则去掉后不再翻转）。
    coef_mult：9 个数，乘在 kept 的 coef 列上（调各因子权重），默认 None = 不动。
    intercept_mult：一个数，整条 intercept 一起缩放（含主队优势），默认 1.0 = 不动。
    extra_feats：研究层留下的新特征，dict {名: 已标准化的值}（训练集均值 0、
        标准差 1）；extra_coef：dict {名: 系数}，每个新特征一个基因，
        默认 0.0 = 不起作用。作用在主客对数赔率差上：H 的 logit 加 c*v，
        A 的 logit 减 c*v，D 不动。
    返回 dict：{"raw": [H,D,A] 小数, "shaped": [H,D,A] 小数,
                "pick": 0/1/2（argmax(shaped)）, "pick_label": "H"/"D"/"A",
                "rawD": raw 平局百分比（0~100）, "flipped": 是否翻转}。
    """
    lg = model["leagues"][league]
    names = model["features"]
    # 2026-12-07 删 xG、删 elo_diff_c：只留 9 个特征，coef/mean/scale 按 kept 下标切片，
    # 模型文件不动（还是 12 列），xG 两列和 elo_diff_c 列直接不进计算。
    kept_idx = [names.index(f) for f in FEATURES]
    if isinstance(feats12, dict):
        x_raw = [float(feats12[c]) for c in FEATURES]
    else:
        vals = [float(v) for v in feats12]
        if len(vals) == len(names):
            x_raw = [vals[i] for i in kept_idx]  # 12 个数的旧 list
        elif len(vals) == len(FEATURES):
            x_raw = vals
        else:
            raise ValueError(f"特征要 {len(FEATURES)} 个（或旧 12 个），给了 {len(vals)} 个")
    mean = np.array(lg["scaler_mean"], dtype=float)[kept_idx]
    scale = np.array(lg["scaler_scale"], dtype=float)[kept_idx]
    x = (np.array(x_raw, dtype=float) - mean) / scale
    coef = np.array(lg["coef"], dtype=float)[:, kept_idx]
    if coef_mult is not None:
        coef = coef * np.asarray(coef_mult, dtype=float)[None, :]
    intercept = np.array(lg["intercept"], dtype=float) * float(intercept_mult)
    logits = coef @ x + intercept
    # 研究层留下的新特征：每个一个系数，动主客对数赔率差
    if extra_feats and extra_coef:
        adj = 0.0
        for k, c in extra_coef.items():
            v = extra_feats.get(k)
            if v is None or c is None:
                continue
            try:
                adj += float(c) * float(v)
            except (TypeError, ValueError):
                continue
        logits = logits + np.array([adj, 0.0, -adj], dtype=float)
    # 概率校准温度（基因组基因 [41]）：只缩放 logit，不读外部信息。
    if abs(float(temp) - 1.0) > 1e-12:
        logits = np.asarray(logits, dtype=float) / float(temp)
    raw = _softmax(logits)
    pick_raw = int(np.argmax(raw))
    flipped = False  # 翻转规则已去掉（2026-12-07 郝爷令）
    floors = model.get("shape_floors", DEFAULT_FLOORS)
    shaped = shape_floors(raw, floors)
    pick = int(np.argmax(shaped))
    return {
        "raw": raw,
        "shaped": shaped,
        "pick": pick,
        "pick_label": CLASSES[pick],
        "rawD": raw[1] * 100.0,
        "flipped": flipped,
    }


_MODEL_CACHE = {}


FIVE_LEAGUES = ["英超", "西甲", "意甲", "德甲", "法甲"]


def score_case(case, model=None, coef_mult=None, intercept_mult=1.0,
               extra_coef=None, temp=1.0):
    """给一场 case dict 打分（供 evolve.py / kernel.py 调用）。

    case 需含 league / features（9 个数，删 xG、删 elo_diff_c 后；12 个数的旧 list 也兼容）/ h2h_gd / fin5_diff。
    coef_mult / intercept_mult：传了就按基因组调过的 coef/intercept 算 raw；
    不传（默认）就是原模型逐数不变。
    extra_coef：研究层留下的新特征的系数 dict {名: 系数}；case 里的
        extra_feats（已标准化）和 extra_stats（训练集均值/标准差）由
        data_bridge 挂上。不传或全是 0 时不起作用。
    返回 raw 三个数 [主胜, 平局, 客胜]（0~1 小数，和为 1，已含翻转、未托底）。

    欧冠（league == "欧冠"）：模型没有欧冠那套系数，取五大联赛 5 套系数
    各算一份 raw 再平均。特征是按欧冠键算的（xG/进球衰减两项为 0，
    其余 10 项是实的），见 build-ucl-cases.js 的说明。
    """
    if model is None:
        model = _MODEL_CACHE.get("default")
        if model is None:
            model = load_model()
            _MODEL_CACHE["default"] = model
    extra_feats = None
    if extra_coef and case.get("extra_feats"):
        # extra_feats 是原始值，用 extra_stats（训练集均值/标准差）标准化
        stats = case.get("extra_stats") or {}
        extra_feats = {}
        for k, v in case["extra_feats"].items():
            try:
                m, s = stats.get(k, (0.0, 1.0))
                extra_feats[k] = (float(v) - float(m)) / (float(s) or 1.0)
            except (TypeError, ValueError):
                extra_feats[k] = 0.0
    if case.get("league") == "欧冠":
        raws = [score_features(model, lg, case["features"],
                               case.get("h2h_gd"), case.get("fin5_diff"),
                               coef_mult, intercept_mult,
                               extra_feats, extra_coef, temp=temp)["raw"]
                for lg in FIVE_LEAGUES]
        return [sum(r[i] for r in raws) / len(raws) for i in range(3)]
    res = score_features(model, case["league"], case["features"],
                         case.get("h2h_gd"), case.get("fin5_diff"),
                         coef_mult, intercept_mult, extra_feats, extra_coef,
                         temp=temp)
    return res["raw"]
