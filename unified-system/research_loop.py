"""足球版统一系统 · 研究层（第 2 层）

对应开源组合：RD-Agent（自动提因子 / 跑验证 / 反馈再提）+ Qlib 因子库。
本文件是轻量实现，不依赖 RD-Agent / Qlib 本体。

2026-12-06 接线版：两份调研报告里的全部候选都注册进这里，由系统每轮
自己评估、自己留、自己扔，不用人一个一个手动测。

候选分五种（kind）：
  feature：加一个新特征进逻辑回归，测试集对的场数涨了就留。
  drop：删一个（或一组）已有特征，删完测试集对的场数涨了就留
         （删了更好 = 该特征是冗余/噪声，系统自己把它扔掉）。
  model：整一个新预测器（Dixon-Coles 比分矩阵、堆叠等），直接跟
         baseline 逻辑回归比测试集对的场数。
  post：对 baseline 概率做后处理（赔率融合、温度缩放、Platt 校准），
        测试集对的场数涨了就留。
  evo：换一种进化/调参办法（自适应变异、NSGA-II、Optuna），同预算下
       最好基因组的测试集对的场数涨了就留。
  diagnostic：只出数字的诊断（分组归因、四步分解、模型对市场分解），
        不参与留/扔。

状态存在 research_registry.json 里，持久化：每轮只测 pending 的，
测过的（kept/dropped/no_data）不再重复测；留下的特征进库，下一轮
继续用；删掉的特征从库里拿掉。

只用 Python 标准库 + numpy；Optuna/NSGA-II 走 venv 子进程。
"""

import json
import math
import os
import subprocess
import sys
import time

import numpy as np

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
# 原来写死 ~/workspace/lanyu-backtest（生成这套代码的机器上的路径），
# GitHub Actions 里没有这个目录，研究层每轮都 FileNotFoundError 空转。
# 改成：环境变量优先 -> 仓库内 unified-system 自己 -> 老的 ~ 路径。
BACKTEST_DIR = (
    os.environ.get("LANYU_BACKTEST_DIR")
    or os.path.dirname(os.path.abspath(__file__))
    or os.path.expanduser("~/workspace/lanyu-backtest")
)
CASES_PATH = os.path.join(BACKTEST_DIR, "five-leagues-cases-2season.json")
REGISTRY_PATH = os.path.join(BASE_DIR, "research_registry.json")
RATINGS_CACHE_PATH = os.path.join(BASE_DIR, "ratings-cache.json")
DIAGNOSTICS_PATH = os.path.join(BASE_DIR, "research_diagnostics.json")
VENV_PYTHON = os.path.expanduser(
    "~/workspace/lanyu-backtest/venv/bin/python")

# 蓝鱼 baseline：9 个特征（2026-12-07 删 elo_diff_c 后，顺序与 data_bridge 一致）
BASELINE_FEATURES = [
    "elo_chg_diff", "pi_gd", "att_diff", "def_diff",
    "g_att_diff", "sp_diff", "bc_diff",
    "simH_pts_diff", "simH_gd_diff",
]

IDX = {"H": 0, "D": 1, "A": 2}


def _current_features():
    """当前数据的特征名（data_bridge 的 9 个，elo_diff_c 已删）。

    之前 BASELINE_FEATURES 还是 10 个名（含已删的 elo_diff_c），直接用它
    在 _enrich_cases 里按错位下标拼 9 个数（simH_gd_diff 缺失），校验
    抓住后回退到 _load_cases_minimal() 老组装，研究层拿含 elo_diff_c
    的老特征集验因子，跟线上模型用的 9 特征集不是同一套。
    跟 predictors.py 同一个办法：特征名以 data_bridge 为准。
    """
    try:
        from data_bridge import FEATURES
        return list(FEATURES)
    except Exception:
        return None


def _dict_features(case):
    """把 list 型 features 按当前 9 特征顺序转成 dict；dict 的原样返回。

    原地改 case（_enrich_cases 就是原地改）。转成 dict 后 _design 走
    名字取数（f.get(k, 0.0)），不再依赖旧表下标，错位问题就没了。
    data_bridge 读不到时返回原样（调用方再按 BASELINE_FEATURES 兜底）。
    """
    f = case.get("features")
    if isinstance(f, dict):
        return case
    names = _current_features()
    if names is None:
        return case
    case["features"] = dict(zip(names, [float(v) for v in f]))
    return case

# 派生特征缓存（ratings.py 算好的）里列表型概率的键
PROB_KEYS = ("dc_probs", "dc_probs_norho", "dc_b_probs", "dc_x_probs",
             "dyn_dc_probs", "nb_dc_probs", "skellam_probs",
             "power_devig", "add_devig", "bwd_probs", "cons_vote_probs")


# ---------------------------------------------------------------- 数据
def _load_cases_minimal():
    """最小组装：读 cases + features3.json + 三个外部特征 JSON。

    组装办法同 ml-test38.py：features3.json 提供基础特征，
    all-new-features.json 补 xgps/sp/bc，matchup-venue-features.json
    补 simH_*，last5xg-features.json 补 fin5_diff，再派生
    xg_att_diff / g_att_diff（elo_diff_c 2026-12-07 已删，不再派生）。
    返回的每条 case 都带 "features" 字典和 "actual" / "split" 字段。
    """
    with open(CASES_PATH, encoding="utf-8") as f:
        cases = json.load(f)["cases"]
    rows = json.load(open(os.path.join(BACKTEST_DIR, "features3.json"),
                          encoding="utf-8"))
    row_by_idx = {r["idx"]: r for r in rows}
    extra = json.load(open(os.path.join(BACKTEST_DIR, "all-new-features.json"),
                           encoding="utf-8"))
    venue = json.load(open(os.path.join(BACKTEST_DIR, "matchup-venue-features.json"),
                           encoding="utf-8"))
    last5 = json.load(open(os.path.join(BACKTEST_DIR, "last5xg-features.json"),
                           encoding="utf-8"))
    for i, c in enumerate(cases):
        r = row_by_idx.get(i)
        f = dict(r["features"]) if r else {}
        e = extra.get(str(i), {})
        for fn in ("xgps_diff", "sp_diff", "bc_diff", "npxg_diff",
                   "gp5_diff", "tm_logratio"):
            f[fn] = float(e.get(fn, 0.0))
        v = venue.get(str(i), {})
        for fn in ("simH_pts_diff", "simH_gd_diff", "h2hH_gd", "venue_gd_diff"):
            f[fn] = float(v.get(fn, 0.0))
        l5 = last5.get(str(i), {})
        for fn in ("fin5_diff", "xga5_diff", "gf5_diff", "xgf5_diff"):
            f[fn] = float(l5.get(fn, 0.0))
        f["xg_att_diff"] = ((f.get("xgF_h", 0.0) - f.get("xgA_h", 0.0))
                            - (f.get("xgF_a", 0.0) - f.get("xgA_a", 0.0)))
        f["g_att_diff"] = ((f.get("gF_h", 0.0) - f.get("gA_h", 0.0))
                           - (f.get("gF_a", 0.0) - f.get("gA_a", 0.0)))
        c["features"] = f
    return cases


def _load_ratings_cache():
    """ratings-cache.json：{idx: {派生特征}}；没有就返回空 dict。"""
    if not os.path.exists(RATINGS_CACHE_PATH):
        return {}
    try:
        with open(RATINGS_CACHE_PATH, encoding="utf-8") as f:
            return json.load(f).get("values", {})
    except Exception:
        return {}


def _load_per_idx(fn):
    p = os.path.join(BACKTEST_DIR, fn)
    if not os.path.exists(p):
        return {}
    try:
        return json.load(open(p, encoding="utf-8"))
    except Exception:
        return {}


def _load_pinnacle():
    """Pinnacle 收盘赔率缓存；没有就现算（ratings.load_pinnacle）。"""
    cache = os.path.join(BASE_DIR, "pinnacle-cache.json")
    if os.path.exists(cache):
        try:
            return {int(k): v for k, v in
                    json.load(open(cache, encoding="utf-8")).items()}
        except Exception:
            pass
    try:
        sys.path.insert(0, BASE_DIR)
        import ratings
        out = ratings.load_pinnacle()
        with open(cache, "w", encoding="utf-8") as f:
            json.dump({str(k): v for k, v in out.items()}, f)
        return out
    except Exception:
        return {}


def _enrich_cases(cases):
    """把 data_bridge 的 case 补全成研究层要的样子（原地改，返回 cases）。

    data_bridge 的 features 是 9 个数的 list（删 elo_diff_c 后顺序），
    先按 _current_features() 的 9 个名转成 dict；再从 features3.json +
    外部特征 JSON + ratings-cache.json + per-idx 特征文件里把候选因子
    要的原始字段并进 features（只补没有的键，不覆盖已组装好的 9 个）。
    Pinnacle 收盘赔率单独挂在 features 的 "pinnacle" 键上（list [PSH, PSD, PSA]）。
    """
    rows = json.load(open(os.path.join(BACKTEST_DIR, "features3.json"),
                          encoding="utf-8"))
    row_by_idx = {r["idx"]: r for r in rows}
    extra = json.load(open(os.path.join(BACKTEST_DIR, "all-new-features.json"),
                           encoding="utf-8"))
    last5 = json.load(open(os.path.join(BACKTEST_DIR, "last5xg-features.json"),
                           encoding="utf-8"))
    raw = json.load(open(CASES_PATH, encoding="utf-8"))["cases"]
    ratings_cache = _load_ratings_cache()
    common = _load_per_idx("common-opp-features.json")
    xpts = _load_per_idx("xpts-features.json")
    topsc = _load_per_idx("topscorer-features.json")
    permatch = _load_per_idx("permatch-features.json")
    matchup = _load_per_idx("matchup-features.json")
    multiwin = _load_per_idx("multiwindow-features.json")
    pinnacle = _load_pinnacle()
    for c in cases:
        idx = c.get("idx")
        _dict_features(c)  # list 型按当前 9 特征顺序转 dict，dict 原样不动
        f = c["features"]
        r = row_by_idx.get(idx, {})
        for k, v in r.get("features", {}).items():
            f.setdefault(k, float(v))
        e = extra.get(str(idx), {})
        for k in ("tm_logratio", "npxg_diff", "gp5_diff"):
            f.setdefault(k, float(e.get(k, 0.0)))
        l5 = last5.get(str(idx), {})
        for k in ("fin5_diff", "xga5_diff", "gf5_diff", "xgf5_diff"):
            f.setdefault(k, float(l5.get(k, 0.0)))
        # per-idx 特征文件：数值字段直接并进；概率列表（PROB_KEYS）也并进
        for src in (common, xpts, topsc, permatch, matchup, multiwin):
            s = src.get(str(idx), {})
            for k, v in s.items():
                if isinstance(v, (int, float)) and k not in f:
                    f[k] = float(v)
                elif isinstance(v, list) and k in PROB_KEYS and k not in f:
                    try:
                        f[k] = [float(x) for x in v]
                    except (TypeError, ValueError):
                        pass
        # ratings-cache：数值标量并进；概率列表原样挂上
        rc = ratings_cache.get(str(idx), {})
        for k, v in rc.items():
            if isinstance(v, (int, float)):
                f.setdefault(k, float(v))
            elif isinstance(v, list) and k in PROB_KEYS:
                f.setdefault(k, [float(x) for x in v])
        # 派生标量（从概率列表现算；缓存里已有就直接用，没有就现算，
        # 保证任何进程读到同一个特征都是同一个数）
        _der = {
            "dc_ph_gap": ("dc_probs", lambda p: p[0] - p[2]),
            "dc_pd": ("dc_probs", lambda p: p[1]),
            "dyn_dc_gap": ("dyn_dc_probs", lambda p: p[0] - p[2]),
            "nb_gap": ("nb_dc_probs", lambda p: p[0] - p[2]),
            "skel_gap": ("skellam_probs", lambda p: p[0] - p[2]),
            "power_gap": ("power_devig", lambda p: p[0] - p[2]),
            "add_gap": ("add_devig", lambda p: p[0] - p[2]),
        }
        for dk, (sk, fn) in _der.items():
            if dk not in f:
                p = f.get(sk)
                if isinstance(p, (list, tuple)) and len(p) == 3:
                    try:
                        f[dk] = float(fn([float(x) for x in p]))
                    except (TypeError, ValueError):
                        f[dk] = 0.0
                else:
                    f[dk] = 0.0
        # Pinnacle 收盘赔率（只有 2025-26 有）
        if idx in pinnacle:
            f["pinnacle"] = [float(v) for v in pinnacle[idx]]
        f.setdefault("xg_att_diff",
                    (f.get("xgF_h", 0.0) - f.get("xgA_h", 0.0))
                    - (f.get("xgF_a", 0.0) - f.get("xgA_a", 0.0)))
        f.setdefault("g_att_diff",
                    (f.get("gF_h", 0.0) - f.get("gA_h", 0.0))
                    - (f.get("gF_a", 0.0) - f.get("gA_a", 0.0)))
        f.setdefault("h2h_gd", float(c.get("h2h_gd") or 0.0))
        f.setdefault("fin5_diff", float(c.get("fin5_diff") or 0.0))
        if idx is not None and idx < len(raw):
            c.setdefault("home", raw[idx].get("home"))
            c.setdefault("away", raw[idx].get("away"))
    return cases


def load_cases():
    """拿比赛数据：先试同目录 data_bridge.load_cases()，失败走最小组装。

    data_bridge 返回的 case 里 features 是 9 个数的 list，且只有这 9 个
    特征；_enrich_cases 会把它转成 dict 并补上候选因子要的原始字段。
    校验不过（缺 features/actual、特征数不对）就走最小组装。
    """
    try:
        from data_bridge import load_cases as _dbc_load
        cases = _dbc_load()
        if (isinstance(cases, list) and cases
                and isinstance(cases[0], dict)
                and "features" in cases[0] and "actual" in cases[0]):
            cases = _enrich_cases(cases)
            f0 = cases[0]["features"]
            if isinstance(f0, dict) and all(
                    k in f0 for k in BASELINE_FEATURES):
                return cases
    except Exception:
        pass
    return _load_cases_minimal()


def split_cases(cases):
    """按 split 字段分训练 / 测试；没有 split 就按日期 9:1 切。"""
    train = [c for c in cases if c.get("split") == "train"]
    test = [c for c in cases if c.get("split") == "test"]
    if train and test:
        return train, test
    ordered = sorted(cases, key=lambda c: c.get("date", ""))
    cut = int(len(ordered) * 0.9)
    return ordered[:cut], ordered[cut:]


# ------------------------------------------------------- numpy 逻辑回归
def _design(cases, cols):
    # 按名字取数：data_bridge 当前 9 特征顺序（_current_features），读不到
    # 时兜底 BASELINE_FEATURES（也是 9 个名）。不再用旧 10 名表下标取值。
    names = _current_features() or BASELINE_FEATURES

    def _feat(c, k):
        f = c["features"]
        if isinstance(f, dict):
            return float(f.get(k, 0.0))
        if k in names:
            return float(f[names.index(k)])
        return 0.0
    X = np.array([[float(_feat(c, k)) for k in cols]
                  for c in cases], dtype=float)
    y = np.array([IDX[c["actual"]] for c in cases], dtype=int)
    return X, y


def fit_softmax_lr(cases, cols, l2=0.03, epochs=400, lr=0.05, seed=0):
    """手写 softmax 三分类逻辑回归（Adam，全批量）。

    返回模型 dict：{"cols", "mean", "std", "W", "b"}。
    训练集上标准化，测试集用同一套 mean/std。
    """
    rng = np.random.default_rng(seed)
    X, y = _design(cases, cols)
    n, d = X.shape
    mean = X.mean(axis=0)
    std = X.std(axis=0)
    std = np.where(std < 1e-6, 1.0, std)
    Xs = (X - mean) / std
    W = rng.normal(0.0, 0.01, size=(d, 3))
    b = np.zeros(3)
    mW, vW = np.zeros_like(W), np.zeros_like(W)
    mb, vb = np.zeros_like(b), np.zeros_like(b)
    Y = np.eye(3)[y]
    for t in range(1, epochs + 1):
        z = Xs @ W + b
        z = z - z.max(axis=1, keepdims=True)
        p = np.exp(z)
        p = p / p.sum(axis=1, keepdims=True)
        g = (p - Y) / n
        gW = Xs.T @ g + l2 * W / n
        gb = g.sum(axis=0)
        for param, grad, m, v in ((W, gW, mW, vW), (b, gb, mb, vb)):
            m[:] = 0.9 * m + 0.1 * grad
            v[:] = 0.999 * v + 0.001 * grad * grad
            mh = m / (1 - 0.9 ** t)
            vh = v / (1 - 0.999 ** t)
            param -= lr * mh / (np.sqrt(vh) + 1e-8)
    return {"cols": list(cols), "mean": mean, "std": std, "W": W, "b": b}


def predict_probs(model, cases):
    """模型对一批 case 输出每场 [P(主胜), P(平局), P(客胜)]。"""
    X, _ = _design(cases, model["cols"])
    Xs = (X - model["mean"]) / model["std"]
    z = Xs @ model["W"] + model["b"]
    z = z - z.max(axis=1, keepdims=True)
    p = np.exp(z)
    return p / p.sum(axis=1, keepdims=True)


def count_correct(model, cases):
    """模型在这些场上猜对几场（猜概率最大的那个）。"""
    if not cases:
        return 0
    p = predict_probs(model, cases)
    y = np.array([IDX[c["actual"]] for c in cases])
    return int((np.argmax(p, axis=1) == y).sum())


def probs_correct(probs, cases):
    """一组现成的概率（np 数组，n x 3）在这些场上猜对几场。"""
    if not cases:
        return 0
    y = np.array([IDX[c["actual"]] for c in cases])
    return int((np.argmax(np.asarray(probs), axis=1) == y).sum())


def rps(probs, cases):
    """Ranked Probability Score（越小越好）：三分类的累积概率平方误差。"""
    y = np.array([IDX[c["actual"]] for c in cases])
    p = np.asarray(probs, dtype=float)
    Y = np.eye(3)[y]
    cp = np.cumsum(p, axis=1)
    cY = np.cumsum(Y, axis=1)
    return float(np.mean(np.sum((cp - cY) ** 2, axis=1)))


def logloss(probs, cases):
    """多分类对数损失（越小越好），概率截到 1e-9。"""
    y = np.array([IDX[c["actual"]] for c in cases])
    p = np.clip(np.asarray(probs, dtype=float), 1e-9, 1.0)
    return float(-np.mean(np.log(p[np.arange(len(y)), y])))


# ---------------------------------------------------------------- 候选取值
def _f(c, key, default=0.0):
    v = c.get("features", {}).get(key, default)
    try:
        return float(v)
    except (TypeError, ValueError):
        return float(default)


def _plist(c, key):
    """features 里挂的概率列表 [H, D, A]；没有返回 None。"""
    v = c.get("features", {}).get(key)
    if isinstance(v, (list, tuple)) and len(v) == 3:
        try:
            return [float(x) for x in v]
        except (TypeError, ValueError):
            return None
    return None


def _gap(c, key):
    """概率列表的主客差 [0]-[2]；没有返回 0.0。"""
    p = _plist(c, key)
    return (p[0] - p[2]) if p else 0.0


def _v14_raw(c):
    """v14 模型原数概率 [H, D, A]（lanyu_wrap），算一次缓存到 case 上。"""
    if "_v14_raw" not in c:
        try:
            from lanyu_wrap import score_case
            c["_v14_raw"] = [float(v) for v in score_case(c)]
        except Exception:
            c["_v14_raw"] = [1.0 / 3.0] * 3
    return c["_v14_raw"]


def _poisson_matrix_probs(lam_h, lam_a, rho=-0.05, max_goals=8):
    """泊松比分矩阵 -> [P主胜, P平局, P客胜]（通用小函数，只用标准库）。

    2026-12-08 郝爷令删 Dixon-Coles 期望进球后从 ratings.py 挪过来：
    这里喂的是逐场 xG 当 lam（四步诊断里拿 xG 矩阵选边对照），不是
    DC 的 lam，矩阵数学本身是通用的泊松独立矩阵 + rho 低比分修正。"""
    import math as _math
    from scipy.stats import poisson as _poisson
    import numpy as _np
    rng = _np.arange(max_goals + 1)
    ph = _poisson.pmf(rng, max(lam_h, 1e-6))
    pa = _poisson.pmf(rng, max(lam_a, 1e-6))
    m = _np.outer(ph, pa)
    m[0, 0] *= 1 - lam_h * lam_a * rho
    m[0, 1] *= 1 + lam_h * rho
    m[1, 0] *= 1 + lam_a * rho
    m[1, 1] *= 1 - rho
    m = _np.clip(m, 0, None)
    s = m.sum()
    if s > 0:
        m = m / s
    return [float(_np.tril(m, -1).sum()), float(_np.trace(m)),
            float(_np.triu(m, 1).sum())]


def _pinnacle_gap(c):
    """Pinnacle 收盘赔率 Power 去水后的主客差；没 Pinnacle 返回 0。"""
    pin = c.get("features", {}).get("pinnacle")
    if not pin:
        return 0.0
    try:
        sys.path.insert(0, BASE_DIR)
        import ratings
        p = ratings.power_devig([float(v) for v in pin])
        return p[0] - p[2]
    except Exception:
        return 0.0


# ------------------------------------------------------- 特征候选（feature）
# 每项：(name, 一句话说明, 取值函数)。函数只读 case 字段，不碰未来数据。
# 来源：report1 = 缺失数据报告，report2 = 开源增补报告，dont-touch = 别碰档
# 里抠出来的有用部分（只拿方法/因子/代码片段，不照搬仓库、不信宣称的数）。
FEATURE_CANDIDATES = [
    # -- report1 值得试 --
    ("dc_att_diff", "report1值得试：Dixon-Coles 攻防分拆，log 主队期望进球减 log 客队期望进球",
     lambda c: _f(c, "dc_att_diff")),
    ("dc_tot", "report1值得试：Dixon-Coles 总进球期望（主队加客队）",
     lambda c: _f(c, "dc_tot")),
    ("pi_egd", "report1值得试：Pi-rating 主客场分拆后预期净胜球",
     lambda c: _f(c, "pi_egd")),
    ("adj_xg_diff", "report1值得试：对手调整加时间衰减加主客场分拆的 xG 差",
     lambda c: _f(c, "adj_xg_diff")),
    ("res_diff", "report1值得试：进球减 xG 残差（终结能力差）",
     lambda c: _f(c, "res_diff")),
    ("xgpshot_diff", "report1值得试：xG 除以射门（每次射门质量差）",
     lambda c: _f(c, "xgpshot_diff")),
    ("home_adv_diff", "report1值得试：球队特异主场优势差（收缩估计）",
     lambda c: _f(c, "home_adv_diff")),
    ("power_gap", "report1值得试：赔率锚 Power 去水，主客隐含概率差",
     lambda c: _gap(c, "power_devig")),
    ("add_gap", "report1值得试：赔率锚加法去水，主客隐含概率差",
     lambda c: _gap(c, "add_devig")),
    ("form3_pts_diff", "report1值得试：3 场窗口积分差（jdgoated1 多窗口形态）",
     lambda c: _f(c, "form3_pts_diff")),
    ("form3_gd_diff", "report1值得试：3 场窗口净胜球差",
     lambda c: _f(c, "form3_gd_diff")),
    ("form10_pts_diff", "report1值得试：10 场窗口积分差",
     lambda c: _f(c, "form10_pts_diff")),
    ("form10_gd_diff", "report1值得试：10 场窗口净胜球差",
     lambda c: _f(c, "form10_gd_diff")),
    ("xg10_diff", "report1值得试：10 场滚动 xG 差",
     lambda c: _f(c, "xg10_diff")),
    ("cong7_diff", "report1值得试：拥堵，7 天内比赛场数差",
     lambda c: _f(c, "cong7_diff")),
    ("prom_diff", "report1值得试：升班马差（赛季初先验）",
     lambda c: _f(c, "prom_diff")),
    ("elo_conf_diff", "report1值得试：不确定性加权 Elo 差（Glicko 式）",
     lambda c: _f(c, "elo_conf_diff")),
    ("xgmind_xg_diff", "report2数据：xgmind 外部 xG 差（与本地 xG 相关 0.93，宣称的 67.9% 不信）",
     lambda c: _f(c, "xgmind_xg_diff")),
    ("dc_ph_gap", "report1/report2：Dixon-Coles 比分矩阵主胜减客胜概率",
     lambda c: _gap(c, "dc_probs")),
    ("dc_pd", "report1/report2：Dixon-Coles 比分矩阵平局概率",
     lambda c: (_plist(c, "dc_probs") or [0, 0, 0])[1]),
    ("dyn_dc_gap", "report1推理：贝叶斯动态攻防主客胜概率差",
     lambda c: _gap(c, "dyn_dc_probs")),
    ("nb_gap", "report2借鉴：负二项 Dixon-Coles 主客胜概率差（goalmodel 思路）",
     lambda c: _gap(c, "nb_dc_probs")),
    ("skel_gap", "report2借鉴：Skellam 差分模型主客胜概率差（goalmodel 思路）",
     lambda c: _gap(c, "skellam_probs")),
    ("mkt_gap", "report1推理：模型对市场分解，v14 原数主客差减市场主客差",
     lambda c: (_v14_raw(c)[0] - _v14_raw(c)[2])
               - (_f(c, "mkt_h") - _f(c, "mkt_a"))),
    ("pinnacle_gap", "report2数据：Pinnacle 收盘赔率 Power 去水主客差（2025-26 有，2026-27 无）",
     _pinnacle_gap),
    # -- report1 可以试 --
    ("topsc_diff", "report1可以试：头号射手进球差",
     lambda c: _f(c, "topsc_diff")),
    ("red_net_diff", "report1可以试：红牌净差（停赛的队伍级代理）",
     lambda c: _f(c, "red_net_diff")),
    ("cor_net_diff", "report1可以试：角球净差（报告说别试原始角球，系统自己验）",
     lambda c: _f(c, "cor_net_diff")),
    ("xpts5_diff", "report1可以试：近 5 场预期积分差",
     lambda c: _f(c, "xpts5_diff")),
    ("xpts_gap_diff", "report1可以试：预期积分总差",
     lambda c: _f(c, "xpts_gap_diff")),
    ("npxg_diff", "report1冗余档：非点球 xG 差（测它是不是和 xG 重叠）",
     lambda c: _f(c, "npxg_diff")),
    ("common_pts_diff", "report1可以试：共同对手积分差",
     lambda c: _f(c, "common_pts_diff")),
    ("common_gd_diff", "report1可以试：共同对手净胜球差",
     lambda c: _f(c, "common_gd_diff")),
    ("commonHA_pts_diff", "report1可以试：共同对手主客场积分差",
     lambda c: _f(c, "commonHA_pts_diff")),
    ("commonHA_gd_diff", "report1可以试：共同对手主客场净胜球差",
     lambda c: _f(c, "commonHA_gd_diff")),
    ("sim_pts_diff", "report1可以试：相似对手积分差",
     lambda c: _f(c, "sim_pts_diff")),
    ("sim_gd_diff", "report1可以试：相似对手净胜球差",
     lambda c: _f(c, "sim_gd_diff")),
    ("h2h5_gd", "report1可以试：交锋近 5 场净胜球",
     lambda c: _f(c, "h2h5_gd")),
    ("h2h5_pts", "report1可以试：交锋近 5 场积分差",
     lambda c: _f(c, "h2h5_pts")),
    ("tly_diff", "report1可以试：上个模型概率主客差（旧模型当特征）",
     lambda c: _f(c, "tly_h") - _f(c, "tly_a")),
    ("yel_diff", "report1可以试：黄牌差",
     lambda c: _f(c, "yel_diff")),
    ("fou_diff", "report1可以试：犯规差",
     lambda c: _f(c, "fou_diff")),
    ("w5_diff", "report1可以试：近 5 场胜场差",
     lambda c: _f(c, "w5_diff")),
    ("d5_diff", "report1可以试：近 5 场平场差",
     lambda c: _f(c, "d5_diff")),
    ("l5_diff", "report1可以试：近 5 场负场差",
     lambda c: _f(c, "l5_diff")),
    ("cs5_diff", "report1可以试：近 5 场零封差",
     lambda c: _f(c, "cs5_diff")),
    ("gf5_diff", "report1可以试：近 5 场进球差",
     lambda c: _f(c, "gf5_diff")),
    ("ga5_diff", "report1可以试：近 5 场失球差",
     lambda c: _f(c, "ga5_diff")),
    ("gfH1_diff", "report1可以试：近 5 场上半场进球差",
     lambda c: _f(c, "gfH1_diff")),
    ("gfH2_diff", "report1可以试：近 5 场下半场进球差",
     lambda c: _f(c, "gfH2_diff")),
    ("gaH1_diff", "report1可以试：近 5 场上半场失球差",
     lambda c: _f(c, "gaH1_diff")),
    ("gaH2_diff", "report1可以试：近 5 场下半场失球差",
     lambda c: _f(c, "gaH2_diff")),
    ("xgps_mis_diff", "report1可以试：定位球 xG 缺失标记差",
     lambda c: _f(c, "xgps_mis_diff")),
    ("sh_mis_diff", "report1可以试：射门数据缺失标记差",
     lambda c: _f(c, "sh_mis_diff")),
    ("bc_mis_diff", "report1可以试：大机会数据缺失标记差",
     lambda c: _f(c, "bc_mis_diff")),
    # -- report3 第二轮：多窗口 Elo / 窗口 xG / 分歧 / 终结 --
    ("elo_fade_diff", "report3多窗口：指数衰减 Elo 差（每天向 1500 衰减 0.5%）",
     lambda c: _f(c, "elo_fade_diff")),
    ("elo_form5_diff", "report3多窗口：近 5 场 Form Elo 差（从 1500 重算）",
     lambda c: _f(c, "elo_form5_diff")),
    ("elo_form7_diff", "report3多窗口：近 7 场 Form Elo 差",
     lambda c: _f(c, "elo_form7_diff")),
    ("elo_form10_diff", "report3多窗口：近 10 场 Form Elo 差",
     lambda c: _f(c, "elo_form10_diff")),
    ("elo_mom5_diff", "report3多窗口：近 5 场 Elo 动量差",
     lambda c: _f(c, "elo_mom5_diff")),
    ("elo_seasreg_diff", "report3多窗口：赛季初向均值回归 Elo 差",
     lambda c: _f(c, "elo_seasreg_diff")),
    ("adj_xg3_diff", "report3窗口 xG：3 场对手调整 xG 差",
     lambda c: _f(c, "adj_xg3_diff")),
    ("adj_xg5_diff", "report3窗口 xG：5 场对手调整 xG 差",
     lambda c: _f(c, "adj_xg5_diff")),
    ("adj_xg10_diff", "report3窗口 xG：10 场对手调整 xG 差",
     lambda c: _f(c, "adj_xg10_diff")),
    ("form3_xg_diff", "report3否定性验证：3 场滚动 xG 差（短周期，报告称信号弱）",
     lambda c: _f(c, "form3_xg_diff")),
    ("long_gax_diff", "report3终结：近 20 场进球减 xG 净差",
     lambda c: _f(c, "long_gax_diff")),
    ("xg_disagree", "report3分歧：xG 与 Elo 符号不一致指示",
     lambda c: _f(c, "xg_disagree")),
    ("xg_boost", "report3分歧：分歧时 xG 差（分歧才有值）",
     lambda c: _f(c, "xg_boost")),
    ("bwd_gap", "report3 BayesWDFM 近似：自适应时变精度攻防主客胜概率差",
     lambda c: _gap(c, "bwd_probs")),
    ("cons_count", "report3共识借鉴：DC/动态DC/市场三模型同意多数的个数",
     lambda c: _f(c, "cons_count")),
]

# 旧 12 个候选（2026-12-06 之前已测过，全扔了；注册表种子里记为 dropped，
# 不再重复测；新基线变化后可手动改回 pending 重测）。
OLD_CANDIDATE_DEFS = [
    ("home_att5", "主队近5场进攻：主队进 xG 减失 xG"),
    ("away_def5", "客队近5场防守：客队失 xG 减进 xG"),
    ("streak_diff", "连胜/连败：主队连胜势头减客队连胜势头"),
    ("odds_imp_home", "赔率隐含主胜概率：1 / 主胜赔率"),
    ("odds_gap", "主客赔率差：隐含主胜概率减隐含客胜概率"),
    ("h2h_gd", "历史交锋净胜：两队交锋主队净胜球"),
    ("fin5_diff", "近5场终结能力差：主队终结减客队终结"),
    ("rest_diff", "休息天数差：主队休息天数减客队"),
    ("pts5_diff", "近5场积分差：主队近5场积分减客队"),
    ("gd5_diff", "近5场净胜球差：主队近5场净胜球减客队"),
    ("tm_logratio", "身价比：两队总身价对数比"),
    ("lam_diff_g", "泊松进球期望差：主队期望进球减客队"),
]

# --------------------------------------------------------- 删除候选（drop）
# 每项：(name, 说明, 要删掉的 baseline 特征列表)。删完测试集对的场数涨了，
# 说明被删的是冗余/噪声，系统自己把它从库里拿掉。
DROP_CANDIDATES = [
    ("drop_elo_diff_c", "删 elo_diff_c（Elo 和积分净胜球重叠，测删了会不会更好）",
     ["elo_diff_c"]),
    ("drop_elo_chg_diff", "删 elo_chg_diff（Elo 变化差，测删了会不会更好）",
     ["elo_chg_diff"]),
    ("drop_pi_gd", "删 pi_gd（Pi-rating 和 Elo 重叠，测删了会不会更好）",
     ["pi_gd"]),
    ("drop_att_diff", "删 att_diff（进攻差）", ["att_diff"]),
    ("drop_def_diff", "删 def_diff（防守差）", ["def_diff"]),
    ("drop_xg_att_diff", "删 xg_att_diff（xG 链里的一环，测删了会不会更好）",
     ["xg_att_diff"]),
    ("drop_g_att_diff", "删 g_att_diff（进球链里的一环，测删了会不会更好）",
     ["g_att_diff"]),
    ("drop_xgps_diff", "删 xgps_diff（定位球 xG 是 xG 子集，测删了会不会更好）",
     ["xgps_diff"]),
    ("drop_sp_diff", "删 sp_diff（射正差，xG 链里的一环）", ["sp_diff"]),
    ("drop_bc_diff", "删 bc_diff（大机会差，xG 链里的一环）", ["bc_diff"]),
    ("drop_simH_pts_diff", "删 simH_pts_diff（同场地历史两项之一）",
     ["simH_pts_diff"]),
    ("drop_simH_gd_diff", "删 simH_gd_diff（同场地历史两项之一）",
     ["simH_gd_diff"]),
    ("drop_block_strength", "整块删：实力块（elo_diff_c、elo_chg_diff、pi_gd）",
     ["elo_diff_c", "elo_chg_diff", "pi_gd"]),
    ("drop_block_xg", "整块删：xG 链（xg_att_diff、g_att_diff、xgps_diff、sp_diff、bc_diff）",
     ["xg_att_diff", "g_att_diff", "xgps_diff", "sp_diff", "bc_diff"]),
    ("drop_block_venue", "整块删：同场地历史（simH_pts_diff、simH_gd_diff）",
     ["simH_pts_diff", "simH_gd_diff"]),
    ("drop_block_form", "整块删：近况块（att_diff、def_diff）",
     ["att_diff", "def_diff"]),
]

# --------------------------------------------------------- 模型候选（model）
# 每项：(name, 说明, 概率键或特殊标记)。概率直接从 features 里取列表；
# 特殊标记 "lam_lr" / "stack_lr_dc" / "stack_lr_dc_mkt" 走下面的函数。
MODEL_CANDIDATES = [
    ("dc_matrix", "report2核心缺口：Dixon-Coles 比分矩阵（rho=-0.05）直接当预测器",
     "dc_probs"),
    ("dc_matrix_norho", "Dixon-Coles 比分矩阵，无 rho 修正",
     "dc_probs_norho"),
    ("dc_blended", "Dixon-Coles 混合 lambda（进球加 xG）比分矩阵",
     "dc_b_probs"),
    ("dc_xg", "Dixon-Coles xG lambda 比分矩阵",
     "dc_x_probs"),
    ("dyn_dc", "report1推理：贝叶斯动态攻防（footBayes 思路，序贯更新）比分矩阵",
     "dyn_dc_probs"),
    ("nb_dc", "dont-touch 借鉴：负二项 Dixon-Coles 比分矩阵（goalmodel 思路）",
     "nb_dc_probs"),
    ("skellam", "dont-touch 借鉴：Skellam 差分模型（goalmodel 思路）",
     "skellam_probs"),
    ("lam_lr", "只用 lambda 特征的逻辑回归（lam_diff_b、lam_tot_b、lam_diff_x、lam_diff_m、lam_tot_m、lam_diff_g）",
     "lam_lr"),
    ("stack_lr_dc", "report2：堆叠，baseline LR 概率加 DC 矩阵概率再训一层 LR",
     "stack_lr_dc"),
    ("stack_lr_dc_mkt", "report2：堆叠，baseline LR 概率加 DC 概率加 Power 去水市场再训一层 LR",
     "stack_lr_dc_mkt"),
    ("bwd_matrix", "report3 BayesWDFM 近似：自适应时变精度攻防比分矩阵",
     "bwd_probs"),
    ("cons_vote", "report3共识借鉴：DC+动态DC+市场三模型等权平均（W-5 的 85.9% 不信，只借共识方法）",
     "cons_vote_probs"),
]

LAM_COLS = ["lam_diff_b", "lam_tot_b", "lam_diff_x", "lam_diff_m",
            "lam_tot_m", "lam_diff_g"]

# --------------------------------------------------------- 后处理候选（post）
# 每项：(name, 说明)。在 baseline LR 概率上做后处理，测试集对的场数涨了就留。
POST_CANDIDATES = [
    ("fusion_global", "report2（rrclaw 公式）：全局融合，LR 概率与 Power 去水市场按训练集 RPS 最优 w 混合",
     "fusion_global"),
    ("fusion_bucket", "report1推理：粗粒度融合，联赛乘阶段乘分歧三分位分桶，n 小于 200 用全局 w",
     "fusion_bucket"),
    ("temperature", "report2校准：温度缩放，T 在训练集上按对数损失网格搜",
     "temperature"),
    ("platt", "report2校准：Platt 多项式重校准（训练集上拟合）",
     "platt"),
    ("league_feedback", "report3 roni 闭环借鉴：按联赛误差学每联赛每类对数偏差，训练集拟合、测试集应用",
     "league_feedback"),
]

# --------------------------------------------------------- 进化候选（evo）
# 每项：(name, 说明)。同预算下最好基因组的测试集对的场数涨了就留。
EVO_CANDIDATES = [
    ("adaptive_mut", "dont-touch 借鉴（DEAP 思路）：自适应变异率 GA，卡住了就加大变异、顺了就收小",
     "adaptive_mut"),
    ("nsga2", "report2：pymoo NSGA-II 多目标（训练对场数加选场数），同预算对标准 GA",
     "nsga2"),
    ("optuna_lr", "report2：Optuna 调 LR 超参（epochs、lr、l2），20 次试验对默认超参",
     "optuna_lr"),
]

# --------------------------------------------------------- 没数据，没法测（no_data）
# 数据断供的那几个（FBref、ClubElo、StatsBomb、Understat）是真没数据，跳过；
# 其他没法测的也记在这里，带原因。
NO_DATA_CANDIDATES = [
    ("epv_xt", "EPV/xT 真值：要逐脚传球事件流，本地只有 SofaScore 射门图加统计，没有传球事件；11footy play_by_play 约 170MB 没拉",
     "no_data"),
    ("xi_rating_diff", "预期首发 XI 评分差：要首发名单加球员评分（FIFA 式），本地没有阵容数据",
     "no_data"),
    ("true_suspensions", "真停赛：要球员级红黄牌累积，本地只有队伍级红牌历史（已注册 red_net_diff 当代理）",
     "no_data"),
    ("rotation_travel", "轮换分钟加旅行距离：要球员出场分钟加球场坐标，本地没有",
     "no_data"),
    ("self_xg", "dont-touch 借鉴（soccer_xg 清单）：自训 xG，2025-26 赛季射门坐标本地没有（只有 2026-27 的 596 场），且与现成 xG 同源，收益极小",
     "no_data"),
    ("monte_carlo_season", "蒙特卡洛赛季模拟：不是单场预测器，只做研究，不进进化循环",
     "no_data"),
    ("conformal", "共形预测：只给区间不给单场 pick，研究用，不进进化循环",
     "no_data"),
    ("fbref_advanced", "FBref 高级数据：2026-01-20 已删，断供，真没数据",
     "no_data"),
    ("clubelo_api", "ClubElo：公共 API 已无，2026-11-16 冻结，真没数据",
     "no_data"),
    ("statsbomb_open", "StatsBomb Open：无当前赛季，只有历史，真没数据",
     "no_data"),
    ("understat", "Understat：2026-11-25 已挂，真没数据",
     "no_data"),
    ("worldfootballr", "worldfootballR：已归档，数据源已死，真没数据",
     "no_data"),
    ("kaggle_euro", "Kaggle 欧洲足球库：2008-2016，漂移加要授权，不用",
     "no_data"),
    ("soccerdata", "soccerdata：接口层，无自有数据，分支已死，不用",
     "no_data"),
    ("deap_lib", "DEAP 库本身：LGPL-3.0 不用；自适应变异的思路已注册成 adaptive_mut",
     "no_data"),
    ("sixty_pct_repos", "宣称 60% 以上的仓库：只抠了 xgmind 的 xG 数（已注册 xgmind_xg_diff，相关 0.93，宣称的数不信）；其余没给出可验证的方法或数据",
     "no_data"),
    # -- report3 第二轮：没数据，没法测 --
    ("pitchapi_xgot", "report3 PitchAPI：xGOT 要 PitchAPI 射门级数据，需免费 key（邮箱注册），本次没 key",
     "no_data"),
    ("pitchapi_xt", "report3 PitchAPI：xT/VAEP 要 PitchAPI 事件流，需免费 key，本次没 key",
     "no_data"),
    ("pitchapi_ppda", "report3 PitchAPI：PPDA/field tilt 要 PitchAPI 高级指标，需免费 key，本次没 key",
     "no_data"),
    ("gax_by_type", "report3终结：按射门类型拆的长期 GAX，本地没有射门类型数据",
     "no_data"),
    ("xgot_diff", "report3第二信号：xGOT 差，要射门落点数据，本地没有（PitchAPI 可给，需 key）",
     "no_data"),
    ("mgr_uncertainty", "report3否定性落地：换帅后放大评分不确定性，本地没有换帅日期数据；缩短半衰期由自适应精度 bwd 覆盖",
     "no_data"),
    ("w5_llm", "report3别碰档：W-5 LLM 共识号称 85.9% 是模拟演示数据加闭源二进制，数不信；方法（多模型共识）已注册 cons_vote/cons_count",
     "no_data"),
    ("transfermarkt_snapshot", "report3数据：Transfermarkt 数据集停在 2026-07-06，2026/27 阵容未覆盖，只当历史快照",
     "no_data"),
    ("spai_full", "report3别碰档：SoccerPredictAI 全套 K8s/DVC 不搬；轻量三件（数据质量门、冠军/挑战者、漂移端点）已进诊断",
     "no_data"),
    ("jayden_leak", "report3借鉴：Jayden Powell 泄漏审计已进诊断；赛后评分泄漏那部分不学",
     "no_data"),
]


# ---------------------------------------------------------------- 注册表
def _now():
    return time.strftime("%Y-%m-%d %H:%M:%S",
                         time.localtime(time.time() + 8 * 3600)) + " CST"


def _source_of(desc):
    if desc.startswith("report1"):
        return "report1"
    if desc.startswith("report2"):
        return "report2"
    if desc.startswith("report3"):
        return "report3"
    if desc.startswith("dont-touch"):
        return "dont-touch"
    return "report1/report2"


def _seed_registry():
    """建新注册表：旧 12 个记为已扔（带之前测的数），新的全是 pending，
    没数据的记 no_data。"""
    reg = {"updated": _now(), "baseline_test_correct": None, "n_test": None,
           "dropped_features": [], "candidates": {}}
    old_nums = {}
    try:
        res = json.load(open(os.path.join(BASE_DIR, "results.json"),
                             encoding="utf-8"))
        for r in res.get("research", []):
            old_nums[r["name"]] = r
    except Exception:
        pass
    for name, desc in OLD_CANDIDATE_DEFS:
        r = old_nums.get(name, {})
        reg["candidates"][name] = {
            "kind": "feature", "source": "old", "desc": desc,
            "status": "dropped",
            "train_correct": r.get("train_correct"),
            "test_correct": r.get("test_correct"),
            "baseline_test_correct": r.get("baseline_test_correct", 102),
            "note": "2026-12-06 之前已测，baseline 102 场时没跑赢；"
                    "新基线变化后可改回 pending 重测",
            "updated": _now()}
    for name, desc, _fn in FEATURE_CANDIDATES:
        reg["candidates"][name] = {
            "kind": "feature", "source": _source_of(desc), "desc": desc,
            "status": "pending", "train_correct": None, "test_correct": None,
            "baseline_test_correct": None, "note": "", "updated": _now()}
    for name, desc, _drop in DROP_CANDIDATES:
        reg["candidates"][name] = {
            "kind": "drop", "source": "report1", "desc": desc,
            "status": "pending", "train_correct": None, "test_correct": None,
            "baseline_test_correct": None, "note": "", "updated": _now()}
    for name, desc, _key in MODEL_CANDIDATES:
        reg["candidates"][name] = {
            "kind": "model", "source": _source_of(desc), "desc": desc,
            "status": "pending", "train_correct": None, "test_correct": None,
            "baseline_test_correct": None, "note": "", "updated": _now()}
    for name, desc, _key in POST_CANDIDATES:
        reg["candidates"][name] = {
            "kind": "post", "source": _source_of(desc), "desc": desc,
            "status": "pending", "train_correct": None, "test_correct": None,
            "baseline_test_correct": None, "note": "", "updated": _now()}
    for name, desc, _key in EVO_CANDIDATES:
        reg["candidates"][name] = {
            "kind": "evo", "source": _source_of(desc), "desc": desc,
            "status": "pending", "train_correct": None, "test_correct": None,
            "baseline_test_correct": None, "note": "", "updated": _now()}
    for name, reason, _ in NO_DATA_CANDIDATES:
        reg["candidates"][name] = {
            "kind": "no_data", "source": "report1/report2", "desc": reason,
            "status": "no_data", "train_correct": None, "test_correct": None,
            "baseline_test_correct": None, "note": reason, "updated": _now()}
    return reg


def load_registry():
    """读注册表；没有就种子化并写出。"""
    if os.path.exists(REGISTRY_PATH):
        try:
            with open(REGISTRY_PATH, encoding="utf-8") as f:
                reg = json.load(f)
            if isinstance(reg, dict) and "candidates" in reg:
                return reg
        except Exception:
            pass
    reg = _seed_registry()
    save_registry(reg)
    return reg


def save_registry(reg):
    reg["updated"] = _now()
    with open(REGISTRY_PATH, "w", encoding="utf-8") as f:
        json.dump(reg, f, ensure_ascii=False, indent=1)


def kept_features(reg=None):
    """注册表里留下的特征候选名（供进化层把它们接进基因组）。"""
    reg = reg or load_registry()
    return [n for n, e in reg.get("candidates", {}).items()
            if e.get("kind") == "feature" and e.get("status") == "kept"]


def dropped_features(reg=None):
    """注册表里删掉的 baseline 特征名（drop 候选被采纳后记在这里）。"""
    reg = reg or load_registry()
    return list(reg.get("dropped_features", []))


# 名字 -> 定义（评估时查）
_FEATURE_MAP = {n: (d, fn) for n, d, fn in FEATURE_CANDIDATES}
_DROP_MAP = {n: (d, drop) for n, d, drop in DROP_CANDIDATES}
_MODEL_MAP = {n: (d, key) for n, d, key in MODEL_CANDIDATES}
_POST_MAP = {n: (d, key) for n, d, key in POST_CANDIDATES}
_EVO_MAP = {n: (d, key) for n, d, key in EVO_CANDIDATES}

# 兼容旧版：旧 12 个候选的 (name, desc, fn) 列表
CANDIDATE_DEFS = [
    (n, d, _FEATURE_MAP[n][1]) if n in _FEATURE_MAP else (n, d, lambda c: 0.0)
    for n, d in OLD_CANDIDATE_DEFS
]


def _compute_feature_values(name, fn, cases):
    """把一个特征候选的值算进每场 case 的 features 里；返回非 0 占比。"""
    vals = []
    for c in cases:
        try:
            v = float(fn(c))
        except Exception:
            v = 0.0
        if not math.isfinite(v):
            v = 0.0
        c.setdefault("features", {})[name] = v
        vals.append(v)
    nz = sum(1 for v in vals if v != 0.0)
    return round(nz / len(vals), 3) if vals else 0.0


def _market_probs(cases):
    """每场 Power 去水市场概率；没有赔率的场用 1/3 顶上。"""
    out = []
    for c in cases:
        p = _plist(c, "power_devig")
        out.append(p if p else [1.0 / 3.0] * 3)
    return np.array(out, dtype=float)


def _synth_cases(probs, cases, extra=None):
    """把一组概率（加可选的额外概率向量）包成能喂 fit_softmax_lr 的假 cases。"""
    out = []
    for i, (p, c) in enumerate(zip(probs, cases)):
        f = {"p0": float(p[0]), "p1": float(p[1]), "p2": float(p[2])}
        if extra is not None:
            for j, e in enumerate(extra[i]):
                f[f"e{j}"] = float(e)
        out.append({"features": f, "actual": c["actual"]})
    return out


# ---------------------------------------------------------------- 评估
def _eval_feature(name, train, test, lib):
    """加一个特征进库，测试集对的场数涨了就留。"""
    _desc, fn = _FEATURE_MAP[name]
    cov = _compute_feature_values(name, fn, train + test)
    cols = lib.features + [name]
    model = fit_softmax_lr(train, cols)
    tr = count_correct(model, train)
    te = count_correct(model, test)
    tp = predict_probs(model, test)
    note = f"覆盖 {cov}，RPS {rps(tp, test):.4f}，logloss {logloss(tp, test):.4f}"
    return tr, te, note


def _eval_drop(name, train, test, lib):
    """删一个（或一组）特征，删完测试集对的场数涨了就留（删了更好）。"""
    _desc, drop = _DROP_MAP[name]
    cols = [f for f in lib.features if f not in drop]
    if not cols:
        return None, None, "删完没特征了，没法比"
    model = fit_softmax_lr(train, cols)
    tr = count_correct(model, train)
    te = count_correct(model, test)
    tp = predict_probs(model, test)
    note = f"删 {drop}，RPS {rps(tp, test):.4f}，logloss {logloss(tp, test):.4f}"
    return tr, te, note


def _probs_from_key(key, cases):
    """features 里挂的概率列表取出来；缺了用 1/3 顶上。"""
    out = []
    for c in cases:
        p = _plist(c, key)
        out.append(p if p else [1.0 / 3.0] * 3)
    return np.array(out, dtype=float)


def _eval_model(name, train, test, lib, base_train_probs, base_test_probs):
    """整一个新预测器，直接跟 baseline LR 比测试集对的场数。"""
    _desc, key = _MODEL_MAP[name]
    if key == "lam_lr":
        model = fit_softmax_lr(train, LAM_COLS)
        tr = count_correct(model, train)
        te = count_correct(model, test)
        tp = predict_probs(model, test)
        return tr, te, f"RPS {rps(tp, test):.4f}，logloss {logloss(tp, test):.4f}"
    if key in ("stack_lr_dc", "stack_lr_dc_mkt"):
        dc_tr = _probs_from_key("dc_probs", train)
        dc_te = _probs_from_key("dc_probs", test)
        if key == "stack_lr_dc_mkt":
            mk_tr = _market_probs(train)
            mk_te = _market_probs(test)
            extra_tr = np.hstack([dc_tr, mk_tr])
            extra_te = np.hstack([dc_te, mk_te])
        else:
            extra_tr, extra_te = dc_tr, dc_te
        synth_tr = _synth_cases(base_train_probs, train, extra_tr)
        synth_te = _synth_cases(base_test_probs, test, extra_te)
        cols = ["p0", "p1", "p2"] + [f"e{j}" for j in range(extra_tr.shape[1])]
        model = fit_softmax_lr(synth_tr, cols)
        tr = count_correct(model, synth_tr)
        te = count_correct(model, synth_te)
        tp = predict_probs(model, synth_te)
        return tr, te, f"RPS {rps(tp, test):.4f}，logloss {logloss(tp, test):.4f}"
    # 概率列表直接当预测器
    tp = _probs_from_key(key, test)
    trp = _probs_from_key(key, train)
    tr = probs_correct(trp, train)
    te = probs_correct(tp, test)
    return tr, te, f"RPS {rps(tp, test):.4f}，logloss {logloss(tp, test):.4f}"


def _eval_post(name, train, test, base_train_probs, base_test_probs):
    """对 baseline LR 概率做后处理，测试集对的场数涨了就留。"""
    _desc, key = _POST_MAP[name]
    mk_tr = _market_probs(train)
    mk_te = _market_probs(test)
    if key == "fusion_global":
        best_w, best_r = 1.0, rps(base_train_probs, train)
        for w in np.arange(0.0, 1.01, 0.05):
            b = w * base_train_probs + (1 - w) * mk_tr
            rr = rps(b, train)
            if rr < best_r:
                best_r, best_w = rr, float(w)
        tp = best_w * base_test_probs + (1 - best_w) * mk_te
        return (probs_correct(best_w * base_train_probs + (1 - best_w) * mk_tr, train),
                probs_correct(tp, test),
                f"w={best_w:.2f}，RPS {rps(tp, test):.4f}，logloss {logloss(tp, test):.4f}")
    if key == "fusion_bucket":
        # 分桶：联赛 x 阶段 x 分歧三分位；桶内训练 n 小于 200 用全局 w
        def _stage(d):
            m = int(d[5:7])
            return "early" if m in (8, 9, 10) else ("mid" if m in (11, 12, 1)
                                                    else "late")
        dis_tr = np.abs(np.max(base_train_probs, axis=1)
                        - np.max(mk_tr, axis=1))
        q1, q2 = np.quantile(dis_tr, [1 / 3, 2 / 3])
        def _bucket(c, d):
            t = 0 if d < q1 else (1 if d < q2 else 2)
            return (c["league"], _stage(c["date"]), t)
        # 全局 w
        gw, gr = 1.0, rps(base_train_probs, train)
        for w in np.arange(0.0, 1.01, 0.05):
            rr = rps(w * base_train_probs + (1 - w) * mk_tr, train)
            if rr < gr:
                gr, gw = rr, float(w)
        buckets = {}
        for i, c in enumerate(train):
            b = _bucket(c, dis_tr[i])
            buckets.setdefault(b, []).append(i)
        wmap = {}
        for b, idxs in buckets.items():
            if len(idxs) < 200:
                wmap[b] = gw
                continue
            bw, br = 1.0, rps(base_train_probs[idxs], [train[i] for i in idxs])
            for w in np.arange(0.0, 1.01, 0.1):
                rr = rps(w * base_train_probs[idxs] + (1 - w) * mk_tr[idxs],
                         [train[i] for i in idxs])
                if rr < br:
                    br, bw = rr, float(w)
            wmap[b] = bw
        dis_te = np.abs(np.max(base_test_probs, axis=1)
                        - np.max(mk_te, axis=1))
        tp = np.array([wmap.get(_bucket(c, dis_te[i]), gw) * base_test_probs[i]
                       + (1 - wmap.get(_bucket(c, dis_te[i]), gw)) * mk_te[i]
                       for i, c in enumerate(test)])
        trp = np.array([wmap.get(_bucket(c, dis_tr[i]), gw) * base_train_probs[i]
                        + (1 - wmap.get(_bucket(c, dis_tr[i]), gw)) * mk_tr[i]
                        for i, c in enumerate(train)])
        return (probs_correct(trp, train), probs_correct(tp, test),
                f"全局 w={gw:.2f}，{len(wmap)} 个桶，RPS {rps(tp, test):.4f}，"
                f"logloss {logloss(tp, test):.4f}")
    if key == "temperature":
        best_T, best_l = 1.0, logloss(base_train_probs, train)
        for T in (0.5, 0.7, 0.85, 1.0, 1.2, 1.5, 2.0):
            p = np.power(np.clip(base_train_probs, 1e-9, 1.0), 1.0 / T)
            p = p / p.sum(axis=1, keepdims=True)
            ll = logloss(p, train)
            if ll < best_l:
                best_l, best_T = ll, T
        tp = np.power(np.clip(base_test_probs, 1e-9, 1.0), 1.0 / best_T)
        tp = tp / tp.sum(axis=1, keepdims=True)
        trp = np.power(np.clip(base_train_probs, 1e-9, 1.0), 1.0 / best_T)
        trp = trp / trp.sum(axis=1, keepdims=True)
        return (probs_correct(trp, train), probs_correct(tp, test),
                f"T={best_T}，RPS {rps(tp, test):.4f}，logloss {logloss(tp, test):.4f}")
    if key == "platt":
        lp_tr = np.log(np.clip(base_train_probs, 1e-9, 1.0))
        lp_te = np.log(np.clip(base_test_probs, 1e-9, 1.0))
        synth_tr = [{"features": {"lp0": float(lp_tr[i][0]),
                                  "lp1": float(lp_tr[i][1]),
                                  "lp2": float(lp_tr[i][2])},
                     "actual": c["actual"]} for i, c in enumerate(train)]
        synth_te = [{"features": {"lp0": float(lp_te[i][0]),
                                  "lp1": float(lp_te[i][1]),
                                  "lp2": float(lp_te[i][2])},
                     "actual": c["actual"]} for i, c in enumerate(test)]
        model = fit_softmax_lr(synth_tr, ["lp0", "lp1", "lp2"])
        tr = count_correct(model, synth_tr)
        te = count_correct(model, synth_te)
        tp = predict_probs(model, synth_te)
        return tr, te, f"RPS {rps(tp, test):.4f}，logloss {logloss(tp, test):.4f}"
    if key == "league_feedback":
        # roni 闭环借鉴：每联赛每类对数偏差，训练集上梯度步进拟合
        # log-loss（30 步），再应用到测试集；联赛训练场少于 50 场的不学。
        leagues = sorted({c.get("league", "?") for c in train})
        bias = {lg: np.zeros(3) for lg in leagues}
        lp_tr = np.log(np.clip(base_train_probs, 1e-9, 1.0))
        y_tr = np.array([IDX[c["actual"]] for c in train])
        for _ in range(30):
            for lg in leagues:
                idxs = [i for i, c in enumerate(train)
                        if c.get("league") == lg]
                if len(idxs) < 50:
                    continue
                z = lp_tr[idxs] + bias[lg]
                z = z - z.max(axis=1, keepdims=True)
                p = np.exp(z)
                p = p / p.sum(axis=1, keepdims=True)
                Y = np.eye(3)[y_tr[idxs]]
                g = (p - Y).mean(axis=0)
                bias[lg] = bias[lg] - 0.5 * g

        def _apply(probs, cases):
            out = np.array(probs, dtype=float).copy()
            for i, c in enumerate(cases):
                b = bias.get(c.get("league"), np.zeros(3))
                z = np.log(np.clip(out[i], 1e-9, 1.0)) + b
                z = z - z.max()
                p = np.exp(z)
                out[i] = p / p.sum()
            return out

        trp = _apply(base_train_probs, train)
        tp = _apply(base_test_probs, test)
        return (probs_correct(trp, train), probs_correct(tp, test),
                f"{len(bias)} 个联赛偏差，RPS {rps(tp, test):.4f}，"
                f"logloss {logloss(tp, test):.4f}")
    return None, None, "未知后处理"


_CONTROL_GA_CACHE = {}


def _control_ga_test(train, test):
    """对照 GA（标准变异率，同预算 pop 20 x 5 代）最好基因组的测试对场数。
    同一批数据只算一次，后面复用。"""
    key = (len(train), len(test))
    if key in _CONTROL_GA_CACHE:
        return _CONTROL_GA_CACHE[key]
    from evolve import (DEFAULT_GENOME, GENOME_BOUNDS, GeneticAlgorithm,
                        evaluate_genome)
    n_extra = max(0, len(GENOME_BOUNDS) - len(DEFAULT_GENOME))
    init = list(DEFAULT_GENOME) + [0.0] * n_extra
    ga = GeneticAlgorithm(pop_size=20, generations=5, seed=42)
    best, _hist = ga.run(train, init_pop=[init])
    out = (evaluate_genome(best, test)["correct"], ga.fitness(best, train))
    _CONTROL_GA_CACHE[key] = out
    return out


def _eval_evo(name, train, test, lr_base_test):
    """换一种进化/调参办法，同预算下最好基因组的测试对场数涨了就留。

    adaptive_mut / nsga2 的对照是标准 GA；optuna_lr 的对照是默认 LR。
    返回 (test_correct, baseline_test_correct, (train_correct, note))，
    测不成返回 (None, baseline, (None, note))。"""
    _desc, key = _EVO_MAP[name]
    ctrl_test, ctrl_fit = _control_ga_test(train, test)
    if key == "adaptive_mut":
        from evolve import (DEFAULT_GENOME, GENOME_BOUNDS, GeneticAlgorithm,
                            evaluate_genome)
        n_extra = max(0, len(GENOME_BOUNDS) - len(DEFAULT_GENOME))
        init = list(DEFAULT_GENOME) + [0.0] * n_extra

        class AdaptiveGA(GeneticAlgorithm):
            """自适应变异率（DEAP 思路）：卡住了就加大变异、顺了就收小。"""

            def __init__(self, *a, **kw):
                super().__init__(*a, **kw)
                self._mut_rate = 0.10
                self._best_fit = None
                self._stagnant = 0

            def _mutate(self, genome):
                out = list(genome)
                for i, (lo, hi) in enumerate(GENOME_BOUNDS):
                    if self.rng.random() < self._mut_rate:
                        out[i] += self.rng.uniform(-1, 1) * 0.1 * (hi - lo)
                return self.clamp(out)

            def run(self, train_cases=None, init_pop=None):
                if train_cases is None:
                    train_cases, _ = load_cases()
                pop = []
                if init_pop:
                    for g in init_pop:
                        pop.append(list(self.clamp(g)))
                while len(pop) < self.pop_size:
                    pop.append(self.random_genome())
                pop = pop[:self.pop_size]
                self.history = []
                best_genome, best_fit = None, None
                for _ in range(self.generations):
                    fits = [self.fitness(g, train_cases) for g in pop]
                    order = sorted(range(len(pop)),
                                   key=lambda i: fits[i], reverse=True)
                    if best_fit is None or fits[order[0]] > best_fit:
                        best_fit = fits[order[0]]
                        best_genome = list(pop[order[0]])
                        self._stagnant = 0
                        self._mut_rate = 0.08
                    else:
                        self._stagnant += 1
                        if self._stagnant >= 2:
                            self._mut_rate = 0.30
                    self.history.append(fits[order[0]])
                    nxt = [list(pop[order[0]]), list(pop[order[1]])]
                    while len(nxt) < self.pop_size:
                        p1 = self._tournament(pop, fits)
                        p2 = self._tournament(pop, fits)
                        c1, c2 = self._crossover(p1, p2)
                        nxt.append(self._mutate(c1))
                        if len(nxt) < self.pop_size:
                            nxt.append(self._mutate(c2))
                    pop = nxt
                self.best_genome = best_genome
                self.best_fitness = best_fit
                return best_genome, list(self.history)

        ga = AdaptiveGA(pop_size=20, generations=5, seed=42)
        best, _hist = ga.run(train, init_pop=[init])
        te = evaluate_genome(best, test)["correct"]
        return te, ctrl_test, (ga.fitness(best, train),
                               f"对照 GA 测试对 {ctrl_test} 场，"
                               f"自适应变异测试对 {te} 场")
    if key == "nsga2":
        if not os.path.exists(os.path.join(BASE_DIR, "nsga_run.py")):
            return None, ctrl_test, (None, "nsga_run.py 不在，跳过")
        try:
            r = subprocess.run([VENV_PYTHON, "nsga_run.py"],
                               cwd=BASE_DIR, capture_output=True, text=True,
                               timeout=900)
            out = r.stdout + r.stderr
            m = None
            for line in out.splitlines():
                if line.startswith("NSGA2_BEST_TEST="):
                    m = int(line.split("=", 1)[1])
            if m is None:
                return None, ctrl_test, (None, f"nsga_run.py 没出数：{out[-300:]}")
            return m, ctrl_test, (None,
                                  f"对照 GA 测试对 {ctrl_test} 场，"
                                  f"NSGA-II 测试对 {m} 场")
        except Exception as e:
            return None, ctrl_test, (None, f"nsga_run.py 跑失败：{e}")
    if key == "optuna_lr":
        if not os.path.exists(os.path.join(BASE_DIR, "optuna_tune.py")):
            return None, ctrl_test, (None, "optuna_tune.py 不在，跳过")
        try:
            r = subprocess.run([VENV_PYTHON, "optuna_tune.py"],
                               cwd=BASE_DIR, capture_output=True, text=True,
                               timeout=900)
            out = r.stdout + r.stderr
            m = None
            params = ""
            for line in out.splitlines():
                if line.startswith("OPTUNA_BEST_TEST="):
                    m = int(line.split("=", 1)[1])
                if line.startswith("OPTUNA_PARAMS="):
                    params = line.split("=", 1)[1]
            if m is None:
                return None, lr_base_test, (None, f"optuna_tune.py 没出数：{out[-300:]}")
            return m, lr_base_test, (None,
                                     f"默认 LR 测试对 {lr_base_test} 场，"
                                     f"Optuna 调参测试对 {m} 场，{params}")
        except Exception as e:
            return None, lr_base_test, (None, f"optuna_tune.py 跑失败：{e}")
    return None, ctrl_test, (None, "未知进化候选")


# ---------------------------------------------------------------- 诊断
def run_diagnostics(base_model, train, test, base_test_correct):
    """只出数字的诊断，不参与留/扔。

    1. 分组置换重要性：把一组特征在测试集上联合打乱，测试对场数掉多少。
    2. 赛后四步分解：猜错的场里，xG 对不对、DC 对不对、模型是不是跟 xG 走。
    3. 模型对市场分解：模型和市场意见一致/不一致时，各对几场。
    """
    out = {"permutation": {}, "four_step": {}, "market": {}}
    base_probs = predict_probs(base_model, test)
    y = np.array([IDX[c["actual"]] for c in test])

    # 1. 分组置换重要性（联合打乱，保留组内相关）
    blocks = {
        "strength": ["elo_diff_c", "elo_chg_diff", "pi_gd"],
        "matchup": ["att_diff", "def_diff", "simH_pts_diff", "simH_gd_diff"],
        "momentum": ["xg_att_diff", "g_att_diff", "xgps_diff", "sp_diff",
                     "bc_diff"],
    }
    rng = np.random.default_rng(0)
    for bname, cols in blocks.items():
        idx = rng.permutation(len(test))
        shuffled = []
        for i, c in enumerate(test):
            cc = dict(c)
            f = dict(c["features"])
            src = test[idx[i]]["features"]
            for col in cols:
                f[col] = float(src.get(col, 0.0))
            cc["features"] = f
            shuffled.append(cc)
        out["permutation"][bname] = {
            "test_correct": count_correct(base_model, shuffled),
            "drop": base_test_correct - count_correct(base_model, shuffled),
        }

    # 2. 赛后四步分解（有 xG 的场才算）
    xg_by_idx = {}
    try:
        xg_raw = json.load(open(os.path.join(BACKTEST_DIR,
                                             "cases-xg-2season.json"),
                                encoding="utf-8"))
        # 文件是 {idx: {hxg, axg, ...}} 的 dict；也兼容 list 形
        if isinstance(xg_raw, dict):
            for k, it in xg_raw.items():
                if isinstance(it, dict):
                    xg_by_idx[int(k)] = it
        else:
            for it in xg_raw:
                if isinstance(it, dict) and "idx" in it:
                    xg_by_idx[int(it["idx"])] = it
    except Exception:
        pass
    try:
        with_xg = wrong = xg_right = dc_right = follow_xg = 0
        for i, c in enumerate(test):
            x = xg_by_idx.get(c.get("idx"))
            if not x or x.get("hxg") is None or x.get("axg") is None:
                continue
            with_xg += 1
            actual = IDX[c["actual"]]
            mp = int(np.argmax(base_probs[i]))
            if mp == actual:
                continue
            wrong += 1
            xp = int(np.argmax(_poisson_matrix_probs(float(x["hxg"]),
                                                    float(x["axg"]))))
            dp_list = _plist(c, "dc_probs")
            dp = int(np.argmax(dp_list)) if dp_list else -1
            if xp == actual:
                xg_right += 1
            if dp == actual:
                dc_right += 1
            if mp == xp:
                follow_xg += 1
        out["four_step"] = {"with_xg": with_xg, "wrong": wrong,
                            "xg_right_model_wrong": xg_right,
                            "dc_right_model_wrong": dc_right,
                            "model_followed_xg": follow_xg}
    except Exception as e:
        out["four_step"] = {"error": str(e)}

    # 3. 模型对市场分解
    mkt = _market_probs(test)
    mpick = np.argmax(mkt, axis=1)
    bpick = np.argmax(base_probs, axis=1)
    agree = mpick == bpick
    out["market"] = {
        "n_test": len(test),
        "agree": int(agree.sum()),
        "disagree": int((~agree).sum()),
        "agree_correct": int(((agree) & (bpick == y)).sum()),
        "disagree_model_correct": int(((~agree) & (bpick == y)).sum()),
        "disagree_market_correct": int(((~agree) & (mpick == y)).sum()),
        "market_correct": int((mpick == y).sum()),
        "model_correct": base_test_correct,
    }

    # 4. 轻量监控（SoccerPredictAI 轻量三件借鉴：每周按联赛 log-loss /
    #    Brier / ECE + 漂移；只出数字，不参与留/扔）
    try:
        mon = {}
        for lg in sorted({c.get("league", "?") for c in test}):
            idxs = [i for i, c in enumerate(test) if c.get("league") == lg]
            if not idxs:
                continue
            sub = [test[i] for i in idxs]
            pb = base_probs[idxs]
            yt = y[idxs]
            p_true = pb[np.arange(len(idxs)), yt]
            brier = float(np.mean((1.0 - p_true) ** 2))
            conf = pb.max(axis=1)
            ece = 0.0
            for lo in np.arange(0.0, 1.0, 0.2):
                m = (conf >= lo) & (conf < lo + 0.2)
                if m.sum() > 0:
                    ece += float(m.mean() * abs(
                        conf[m].mean()
                        - (np.argmax(pb[m], axis=1) == yt[m]).mean()))
            # 漂移：该联赛库特征的训练/测试均值偏移（最大的 3 个）
            drift = []
            for col in base_model["cols"]:
                tr_v = np.array([float(c["features"].get(col, 0.0))
                                 for c in train
                                 if c.get("league") == lg])
                te_v = np.array([float(c["features"].get(col, 0.0))
                                 for c in sub])
                if len(tr_v) and len(te_v) and tr_v.std() > 1e-9:
                    drift.append((col, round(
                        abs(float(te_v.mean() - tr_v.mean())
                            / float(tr_v.std())), 3)))
            drift.sort(key=lambda t: -t[1])
            mon[lg] = {"n": len(idxs),
                       "correct": int((np.argmax(pb, axis=1) == yt).sum()),
                       "logloss": round(logloss(pb, sub), 4),
                       "brier": round(brier, 4),
                       "ece": round(ece, 4),
                       "drift_top3": drift[:3]}
        out["monitoring"] = mon
    except Exception as e:
        out["monitoring"] = {"error": str(e)}

    # 5. 数据质量门（SoccerPredictAI 轻量件）：库特征缺失/非有限值计数
    try:
        dq = {}
        for col in base_model["cols"]:
            vals = [float(c["features"].get(col, 0.0)) for c in test]
            bad = sum(1 for v in vals if not math.isfinite(v))
            dq[col] = {"missing_nonfinite": bad, "n": len(vals)}
        out["data_quality"] = dq
    except Exception as e:
        out["data_quality"] = {"error": str(e)}

    # 6. 泄漏审计（Jayden Powell 借鉴）：每特征与赛果的相关系数，
    #    |r| > 0.85 标可疑（赛后特征/未来信息泄漏的信号）
    try:
        audit = {}
        y_all = np.array([IDX[c["actual"]] for c in train])
        for col in base_model["cols"]:
            vals = np.array([float(c["features"].get(col, 0.0))
                             for c in train])
            if vals.std() < 1e-9:
                continue
            rH = float(np.corrcoef(vals, (y_all == 0).astype(float))[0, 1])
            rA = float(np.corrcoef(vals, (y_all == 2).astype(float))[0, 1])
            if max(abs(rH), abs(rA)) > 0.85:
                audit[col] = {"rH": round(rH, 3), "rA": round(rA, 3),
                              "flag": "suspicious"}
        out["leak_audit"] = audit
    except Exception as e:
        out["leak_audit"] = {"error": str(e)}
    return out


# ---------------------------------------------------------------- 因子库
class FactorLibrary:
    """因子库：baseline 是蓝鱼的 9 个特征（2026-12-07 删 elo_diff_c 后），新因子跑赢才进库。

    2026-12-06 接线版：候选全在 research_registry.json 里注册，
    每轮只测 pending 的，测完写回注册表（kept/dropped/failed），
    留下的特征进库、删掉的特征出库，下一轮继续用。
    """

    def __init__(self, baseline=None):
        self.baseline = list(baseline or BASELINE_FEATURES)
        self.features = list(self.baseline)  # 当前库里的全部特征
        self.kept = []                       # 本次 run 留下的新因子名
        self.records = []                    # 研究记录
        self._base_model = None
        self._base_key = None
        self._base_train_probs = None
        self._base_test_probs = None
        self._base_train = None
        self._base_test = None

    # -- 当前库 ------------------------------------------------------
    def _library_features(self, reg):
        kept = kept_features(reg)
        dropped = set(reg.get("dropped_features", []))
        feats = [f for f in self.baseline if f not in dropped]
        for k in kept:
            if k not in feats:
                feats.append(k)
        return feats

    def _baseline(self, train, test):
        """当前库的 LR（库变了才重训），返回 (模型, 训练对场数, 测试对场数)。"""
        key = tuple(self.features)
        if self._base_model is None or self._base_key != key:
            m = fit_softmax_lr(train, self.features)
            self._base_model = m
            self._base_key = key
            self._base_train_probs = predict_probs(m, train)
            self._base_test_probs = predict_probs(m, test)
            self._base_train = probs_correct(self._base_train_probs, train)
            self._base_test = probs_correct(self._base_test_probs, test)
        return self._base_model, self._base_train, self._base_test

    # -- 提因子（兼容旧版）-------------------------------------------
    def propose_candidates(self, cases):
        """旧 12 个候选的兼容接口：算好值写进每场 case 的 features 里。"""
        out = []
        for name, desc, fn in CANDIDATE_DEFS:
            if name in self.features:
                continue
            cov = _compute_feature_values(name, fn, cases)
            out.append({"name": name, "description": desc, "coverage": cov})
        return out

    def evaluate(self, candidate, train_cases, test_cases):
        """兼容旧版：加一个因子后测试集对几场。"""
        name = candidate["name"] if isinstance(candidate, dict) else candidate
        _m, _tr, base_test = self._baseline(train_cases, test_cases)
        if name in _FEATURE_MAP:
            tr, te, _note = _eval_feature(name, train_cases, test_cases, self)
            return {"name": name, "train_correct": tr, "test_correct": te,
                    "baseline_test_correct": base_test, "keep": te > base_test}
        return {"name": name, "train_correct": None, "test_correct": None,
                "baseline_test_correct": base_test, "keep": False}

    # -- 单个候选评估 -------------------------------------------------
    def _evaluate_one(self, name, entry, train, test, reg):
        """按 kind 评估一个 pending 候选，返回一条记录（测不成返回 None）。"""
        kind = entry["kind"]
        _m, _tr, base_test = self._baseline(train, test)
        tr = te = None
        note = ""
        base_for_cmp = base_test
        try:
            if kind == "feature":
                tr, te, note = _eval_feature(name, train, test, self)
            elif kind == "drop":
                tr, te, note = _eval_drop(name, train, test, self)
            elif kind == "model":
                tr, te, note = _eval_model(
                    name, train, test, self,
                    self._base_train_probs, self._base_test_probs)
            elif kind == "post":
                tr, te, note = _eval_post(
                    name, train, test,
                    self._base_train_probs, self._base_test_probs)
            elif kind == "evo":
                te, base_for_cmp, (tr, note) = _eval_evo(
                    name, train, test, base_test)
            else:
                return None
        except Exception as e:
            return {"round": 1, "kind": kind, "name": name,
                    "description": entry.get("desc", ""),
                    "train_correct": None, "test_correct": None,
                    "baseline_test_correct": base_for_cmp,
                    "keep": False, "status": "failed", "n_test": len(test),
                    "note": f"评估跑失败：{e}"}
        if tr is None and te is None:
            return {"round": 1, "kind": kind, "name": name,
                    "description": entry.get("desc", ""),
                    "train_correct": None, "test_correct": None,
                    "baseline_test_correct": base_for_cmp,
                    "keep": False, "status": "failed", "n_test": len(test),
                    "note": note or "没出数"}
        keep = bool(te is not None and te > base_for_cmp)
        return {"round": 1, "kind": kind, "name": name,
                "description": entry.get("desc", ""),
                "train_correct": tr, "test_correct": te,
                "baseline_test_correct": base_for_cmp,
                "keep": keep, "status": "kept" if keep else "dropped",
                "n_test": len(test), "note": note}

    # -- 跑循环 ------------------------------------------------------
    def run(self, max_rounds=1, cases=None, verbose=True):
        """跑研究循环：只测注册表里 pending 的候选，测完写回注册表。

        每条记录：{"round", "kind", "name", "description",
        "train_correct", "test_correct", "baseline_test_correct",
        "keep", "status", "n_test", "note"}。
        诊断写 research_diagnostics.json。
        """
        cases = cases if cases is not None else load_cases()
        train_cases, test_cases = split_cases(cases)
        reg = load_registry()
        self.features = self._library_features(reg)
        self.records = []
        order = {"feature": 0, "drop": 1, "model": 2, "post": 3, "evo": 4}
        for rnd in range(1, max_rounds + 1):
            pending = [n for n, e in reg["candidates"].items()
                       if e["status"] == "pending"]
            if not pending:
                if verbose:
                    print("  注册表里没有 pending 的候选了，停。")
                break
            pending.sort(key=lambda n: (order.get(
                reg["candidates"][n]["kind"], 9), n))
            for name in pending:
                entry = reg["candidates"][name]
                rec = self._evaluate_one(name, entry, train_cases,
                                         test_cases, reg)
                if rec is None:
                    continue
                rec["round"] = rnd
                self.records.append(rec)
                entry.update({"status": rec["status"],
                              "train_correct": rec.get("train_correct"),
                              "test_correct": rec.get("test_correct"),
                              "baseline_test_correct":
                                  rec.get("baseline_test_correct"),
                              "note": rec.get("note", ""),
                              "updated": _now()})
                if rec["status"] == "kept":
                    if entry["kind"] == "feature":
                        self.kept.append(name)
                        if name not in self.features:
                            self.features.append(name)
                        self._base_model = None
                    elif entry["kind"] == "drop":
                        _desc, drop = _DROP_MAP[name]
                        for f in drop:
                            if f not in reg.setdefault("dropped_features", []):
                                reg["dropped_features"].append(f)
                            if f in self.features:
                                self.features.remove(f)
                        self._base_model = None
                if verbose:
                    tc = rec["test_correct"]
                    bc = rec["baseline_test_correct"]
                    print(f"  第{rnd}轮 [{rec['kind']}] {name}：测试对 "
                          f"{tc}/{rec['n_test']} 场（当前库 {bc} 场）"
                          f" -> {'留下' if rec['keep'] else rec['status']}"
                          f" {rec.get('note', '')[:80]}")
            save_registry(reg)
        # 诊断（用最终库的模型）
        try:
            m, _tr, te = self._baseline(train_cases, test_cases)
            diag = run_diagnostics(m, train_cases, test_cases, te)
            diag["generated_at"] = _now()
            diag["baseline_test_correct"] = te
            diag["n_test"] = len(test_cases)
            with open(DIAGNOSTICS_PATH, "w", encoding="utf-8") as f:
                json.dump(diag, f, ensure_ascii=False, indent=1)
            if verbose:
                print(f"  诊断写出 {DIAGNOSTICS_PATH}")
        except Exception as e:
            print(f"  诊断跑失败（跳过）：{e}")
        reg["baseline_test_correct"] = self._baseline(train_cases,
                                                      test_cases)[2]
        reg["n_test"] = len(test_cases)
        reg["updated"] = _now()
        save_registry(reg)
        # 研究种子：最终库 LR 里留下的特征的系数，折成基因组的新特征基因，
        # 供进化层当种子（比从 0 开始摸索快）。c = (W[H]-W[A])/2。
        try:
            m, _tr, _te = self._baseline(train_cases, test_cases)
            seed = {}
            for i, f in enumerate(self.features):
                if f in BASELINE_FEATURES:
                    continue
                c = (float(m["W"][i, 0]) - float(m["W"][i, 2])) / 2.0
                seed[f] = max(-1.5, min(1.5, c))
            with open(os.path.join(BASE_DIR, "research_seed.json"),
                      "w", encoding="utf-8") as f:
                json.dump({"features": self.features, "extra_coefs": seed,
                           "test_correct": _te, "updated": _now()},
                          f, ensure_ascii=False, indent=1)
            if verbose and seed:
                print(f"  研究种子写出 research_seed.json：{seed}")
        except Exception as e:
            if verbose:
                print(f"  研究种子写失败（跳过）：{e}")
        return self.records


if __name__ == "__main__":
    lib = FactorLibrary()
    print(f"baseline {len(lib.baseline)} 个特征，"
          f"训练/测试按 split 分。开始跑研究循环：")
    records = lib.run(max_rounds=1)
    print(f"\n留下的新因子：{lib.kept or '无'}")
    print(f"库里现有 {len(lib.features)} 个特征：{lib.features}")
    print(f"研究记录共 {len(records)} 条")
