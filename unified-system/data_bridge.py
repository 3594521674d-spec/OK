"""足球数据层（足球版统一系统）：读 cases + 组装蓝鱼 10 个特征（2026-12-07 删 xG）。

只读，不改蓝鱼 / 回测目录里的任何文件。

来源（全部在 ~/workspace/lanyu-backtest/ 下）：
  - five-leagues-cases-2season.json：2360 场，cases 列表按 idx 排（cases[idx] 就是
    features3.json 里 idx 的那场；已核对 2360 场 date/league/split/actual 全对上）。
    每场有 date/season/league/homeName/awayName/homeGoals/awayGoals/actual/odds/split。
  - features3.json：每场的基础特征（ml-test20.py 的 ROWS），含 elo_diff、elo_chg_diff、
    pi_gd、att_diff、def_diff、xgF/xgA/gF/gA、h2h_gd 等。
  - all-new-features.json：按 idx 补 xgps_diff、sp_diff、bc_diff。
  - matchup-venue-features.json：按 idx 补 simH_pts_diff、simH_gd_diff。
  - last5xg-features.json：按 idx 补 fin5_diff。
  组装方法与 ml-test38.py（经 ml-test20.py）一致，见 _assemble_features。

队名中文：~/workspace/football-oss-js/js/clubnames.js 的 CLUB_CN 表（英文规范名 -> 中文名），
先过 CLUB_ALIASES 归一化（"FC Bayern München" -> "Bayern Munich" -> "拜仁慕尼黑"），
cases 里已是中文名的（"巴黎FC"）直接留着；表里找不到的留英文名，不自己编中文名。

只用 Python 标准库 + numpy（本文件实际只用标准库）。
"""

import json
import os
import re
import unicodedata

_HERE = os.path.dirname(os.path.abspath(__file__))
# 数据目录：默认就是本文件所在的 unified-system/（仓库里和本地同一份）；
# 本地旧目录可用环境变量 LANYU_BACKTEST_DIR 指回去。只改路径，不改逻辑。
BACKTEST_DIR = os.environ.get("LANYU_BACKTEST_DIR", _HERE)
CLUBNAMES_PATH = os.environ.get(
    "LANYU_CLUBNAMES_PATH", os.path.join(_HERE, "clubnames.js"))
HISTORY_CASES_PATH = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "history-train-cases.json")


class CaseList(list):
    """case 列表（可挂额外属性，如 evolve.attach_matrix 挂的向量化矩阵）。

    普通 list 不能挂属性；需要矩阵加速的训练集用这个类型。
    """

CASES_PATH = f"{BACKTEST_DIR}/five-leagues-cases-2season.json"
FEATURES3_PATH = f"{BACKTEST_DIR}/features3.json"
EXTRA_PATH = f"{BACKTEST_DIR}/all-new-features.json"
VENUE_PATH = f"{BACKTEST_DIR}/matchup-venue-features.json"
LAST5_PATH = f"{BACKTEST_DIR}/last5xg-features.json"

# 蓝鱼 12 个特征（ml-model.json 的 features 顺序，ml-test38.py 的 V9）
FEATURES = ["elo_diff_c", "elo_chg_diff", "pi_gd", "att_diff", "def_diff",
            "g_att_diff", "sp_diff", "bc_diff",
            "simH_pts_diff", "simH_gd_diff"]  # 2026-12-07 删 xG：去掉 xg_att_diff、xgps_diff

IDX = {"H": 0, "D": 1, "A": 2}

_cache = {}


def _load_json(path):
    if path not in _cache:
        with open(path, encoding="utf-8") as f:
            _cache[path] = json.load(f)
    return _cache[path]


def _parse_js_str_dict(src, var):
    """从 clubnames.js 里抠一个 {"英文名": "中文名"} 形的 JS 对象字面量。"""
    m = re.search(re.escape(var) + r"\s*=\s*\{(.*?)\n\};", src, re.S)
    if not m:
        raise ValueError(f"clubnames.js 里找不到 {var}")
    out = {}
    for k, v in re.findall(r'"((?:[^"\\]|\\.)*)"\s*:\s*"((?:[^"\\]|\\.)*)"', m.group(1)):
        out[json.loads('"' + k + '"')] = json.loads('"' + v + '"')
    return out


def _norm_name(s):
    """clubnames.js 的 normName：小写、去重音、去 ' 和 .、空白归一。"""
    s = unicodedata.normalize("NFD", str(s).strip().lower())
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    s = s.replace("\u2019", "'").replace("'", "").replace(".", "")
    return re.sub(r"\s+", " ", s).strip()


class TeamNames:
    """clubnames.js 的 CLUB_CN + CLUB_ALIASES（只读解析）。"""

    def __init__(self, path=CLUBNAMES_PATH):
        src = open(path, encoding="utf-8").read()
        self.cn = _parse_js_str_dict(src, "FB.CLUB_CN")
        self.aliases = _parse_js_str_dict(src, "var CLUB_ALIASES")
        self._cn_values = set(self.cn.values())

    def canonical(self, name):
        key = _norm_name(name)
        return self.aliases.get(key, name)

    def zh(self, name):
        """英文队名 -> 中文名；已是中文名、或表里没有的，原样返回。"""
        if name in self._cn_values:
            return name
        canon = self.canonical(name)
        if canon in self.cn:
            return self.cn[canon]
        if name in self.cn:
            return self.cn[name]
        return name


def _assemble_features(base_feats, extra, venue, last5):
    """按 ml-test20.py + ml-test38.py 组装 10 个特征（返回 list + fin5_diff）。

    ml-test20：g_att_diff 由 gF/gA 现算（xg_att_diff 已删）；
    ml-test38：elo_diff_c = elo_diff 截尾到 ±150；其余三项按 idx 取，缺了补 0.0。
    """
    f = dict(base_feats)
    f["g_att_diff"] = (f["gF_h"] - f["gA_h"]) - (f["gF_a"] - f["gA_a"])
    f["elo_diff_c"] = max(-150, min(150, f["elo_diff"]))
    for fn in ("sp_diff", "bc_diff"):
        f[fn] = float(extra.get(fn, 0.0))
    for fn in ("simH_pts_diff", "simH_gd_diff"):
        f[fn] = float(venue.get(fn, 0.0))
    fin5_diff = last5.get("fin5_diff")
    feats = [float(f[c]) for c in FEATURES]
    return feats, (None if fin5_diff is None else float(fin5_diff))


def _kept_features():
    """研究层注册表里留下的特征名（research_registry.json）。"""
    try:
        reg = _load_json(os.path.join(
            os.path.dirname(os.path.abspath(__file__)),
            "research_registry.json"))
        return [n for n, e in reg.get("candidates", {}).items()
                if e.get("kind") == "feature" and e.get("status") == "kept"]
    except Exception:
        return []


def _load_extra_values(kept):
    """留下的特征每场的原始值：{idx: {特征名: 值}}。

    来源与 research_loop._enrich_cases 一致：ratings-cache.json（派生特征）
    + per-idx 特征文件 + features3.json 行特征；概率列表派生的标量
    （dyn_dc_gap 等）从列表现算，保证任何进程读到都一致。
    """
    import math as _math
    vals = {}
    if not kept:
        return vals
    kept = set(kept)
    _here = os.path.dirname(os.path.abspath(__file__))
    rc = {}
    rc_path = os.path.join(_here, "ratings-cache.json")
    if os.path.exists(rc_path):
        try:
            rc = json.load(open(rc_path, encoding="utf-8")).get("values", {})
        except Exception:
            rc = {}
    else:
        # 仓库里按 idx 分成 3 个 part 文件（单个 7.3MB 推不上去），
        # 合并后与原文件逐字一致。
        import glob
        for part in sorted(glob.glob(
                os.path.join(_here, "ratings-cache-part*.json"))):
            try:
                rc.update(json.load(open(part, encoding="utf-8")).get(
                    "values", {}))
            except Exception:
                pass
    per_idx = {}
    for fn in ("common-opp-features.json", "xpts-features.json",
               "topscorer-features.json", "permatch-features.json",
               "matchup-features.json", "all-new-features.json",
               "last5xg-features.json"):
        p = os.path.join(BACKTEST_DIR, fn)
        if os.path.exists(p):
            try:
                per_idx[fn] = json.load(open(p, encoding="utf-8"))
            except Exception:
                per_idx[fn] = {}
    rows = _load_json(FEATURES3_PATH)
    row_by_idx = {r["idx"]: r for r in rows}
    der = {
        "dc_ph_gap": ("dc_probs", lambda p: p[0] - p[2]),
        "dc_pd": ("dc_probs", lambda p: p[1]),
        "dyn_dc_gap": ("dyn_dc_probs", lambda p: p[0] - p[2]),
        "nb_gap": ("nb_dc_probs", lambda p: p[0] - p[2]),
        "skel_gap": ("skellam_probs", lambda p: p[0] - p[2]),
        "power_gap": ("power_devig", lambda p: p[0] - p[2]),
        "add_gap": ("add_devig", lambda p: p[0] - p[2]),
    }
    all_idx = set()
    for src in (rc, row_by_idx):
        all_idx.update(int(k) if isinstance(k, str) else k for k in src)
    for fn in per_idx.values():
        all_idx.update(int(k) if isinstance(k, str) else k for k in fn)
    for idx in all_idx:
        d = {}
        c = rc.get(str(idx), {})
        for k in kept:
            if isinstance(c.get(k), (int, float)):
                d[k] = float(c[k])
        for fn in per_idx.values():
            s = fn.get(str(idx), {})
            for k in kept:
                if k not in d and isinstance(s.get(k), (int, float)):
                    d[k] = float(s[k])
        r = row_by_idx.get(idx, {})
        for k in kept:
            if k not in d and isinstance(r.get("features", {}).get(k),
                                         (int, float)):
                d[k] = float(r["features"][k])
        # 派生标量从概率列表现算
        for k in kept:
            if k in d:
                continue
            if k in der:
                sk, fn = der[k]
                p = c.get(sk)
                if isinstance(p, (list, tuple)) and len(p) == 3:
                    try:
                        d[k] = float(fn([float(x) for x in p]))
                    except (TypeError, ValueError):
                        d[k] = 0.0
        if d:
            vals[idx] = d
    return vals


def _load_lineup_values():
    """首发缺主力特征（lineup-features.json，按 idx）：
    {idx: {lineup_diff, mh, ma, missing, dqd_id}}。

    没这文件时返回 {}（特征全按 missing 处理，值 0，不调整；
    不静默吞掉——load_cases 里每场都挂 lineup_missing=True，看得见）。
    """
    p = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                     "lineup-features.json")
    try:
        with open(p, encoding="utf-8") as f:
            d = json.load(f)
        return {int(k): v for k, v in d.items()}
    except Exception:
        return {}


def _load_redcard_values():
    """红牌率特征（redcard-features.json，按 idx）：
    {idx: {redcard_diff, hr_rate, ar_rate, missing}}。

    红牌率 = 该队这场之前最近 10 场联赛的红牌数/场（football-data.co.uk
    CSV 的 HR/AR，只用赛前已打完的比赛，不含这场）；redcard_diff =
    客队红牌率 - 主队红牌率（正数利主队，与 lineup_diff 同号约定）。
    没这文件时返回 {}（特征全按 missing 处理，值 0，不调整）。
    """
    p = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                     "redcard-features.json")
    try:
        with open(p, encoding="utf-8") as f:
            d = json.load(f)
        return {int(k): v for k, v in d.items()}
    except Exception:
        return {}


def _load_value_values():
    """球员身价特征（player-value-features.json，按 idx）：
    {idx: {value_diff, home_sum_m, away_sum_m, home_matched, away_matched,
           home_xi, away_xi, missing}}。

    value_diff = ln(主队首发 11 人身价和) - ln(客队首发 11 人身价和)
    （对数比，无量纲；正数利主队）。身价是德转（Transfermarkt）该赛季
    阵容页的身价（同赛季内最近一期，不跨赛季；身价历史页被人机验证拦了，
    拿不到逐日价）。首发 11 人是懂球帝阵容 API 的球衣号，按（队，赛季，
    球衣号）对上德转阵容页。一边少于 9 人对上号就标 missing，值 0。
    没这文件时返回 {}（特征全按 missing 处理，值 0，不调整）。
    """
    p = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                     "player-value-features.json")
    try:
        with open(p, encoding="utf-8") as f:
            d = json.load(f)
        return {int(k): v for k, v in d.items()}
    except Exception:
        return {}


def load_cases(cases_path=CASES_PATH, features3_path=FEATURES3_PATH,
               extra_path=EXTRA_PATH, venue_path=VENUE_PATH,
               last5_path=LAST5_PATH, clubnames_path=CLUBNAMES_PATH,
               include_history=False):
    """读 cases 并组装每场的 10 个特征。

    include_history=True 时再拼进 history-train-cases.json 的 57,327 场
    历史训练场（1993-07-23 ~ 2025-05-25，全部标 split="train"，与 live
    2360 场 0 重叠；缺的因子显式标 missing，见 build_history_cases.py）。
    默认 False：只读 live 2360 场，其他调用方（loop.py、research_loop）
    的行为不动。

    返回 list（按 date、idx 排，与 ml-test38.py 的 ROWS 顺序一致），每场：
      idx/date/season/league/homeName/awayName/homeNameZh/awayNameZh/
      homeGoals/awayGoals/actual/odds/split/features(10 个数)/h2h_gd/fin5_diff。
    h2h_gd 在 features3.json 的基础特征里；fin5_diff 在 last5xg-features.json 里，
    哪项在源文件里没有就为 None（当前数据里两项全有）。
    """
    cases = _load_json(cases_path)["cases"]
    rows = _load_json(features3_path)
    extra = _load_json(extra_path)
    venue = _load_json(venue_path)
    last5 = _load_json(last5_path)
    names = TeamNames(clubnames_path)
    kept = _kept_features()
    extra_vals = _load_extra_values(kept)
    lineup_vals = _load_lineup_values()
    redcard_vals = _load_redcard_values()
    value_vals = _load_value_values()
    # 留下的特征在训练集上的均值/标准差（供 lanyu_wrap 标准化用）
    extra_stats = {}
    if kept and extra_vals:
        train_idx = {r["idx"] for r in rows if r.get("split") == "train"}
        for k in kept:
            xs = [extra_vals[i][k] for i in train_idx
                  if i in extra_vals and k in extra_vals[i]]
            if len(xs) > 10:
                m = sum(xs) / len(xs)
                sd = (sum((x - m) ** 2 for x in xs) / len(xs)) ** 0.5
                extra_stats[k] = [m, sd if sd > 1e-9 else 1.0]
            else:
                extra_stats[k] = [0.0, 1.0]

    out = []
    for r in sorted(rows, key=lambda x: (x["date"], x["idx"])):
        idx = r["idx"]
        c = cases[idx]
        feats, fin5_diff = _assemble_features(
            r["features"],
            extra.get(str(idx), {}),
            venue.get(str(idx), {}),
            last5.get(str(idx), {}),
        )
        h2h_gd = r["features"].get("h2h_gd")
        case = {
            "idx": idx,
            "date": r["date"],
            "season": r["season"],
            "league": r["league"],
            "homeName": c["homeName"],
            "awayName": c["awayName"],
            "homeNameZh": names.zh(c["homeName"]),
            "awayNameZh": names.zh(c["awayName"]),
            "homeGoals": c["homeGoals"],
            "awayGoals": c["awayGoals"],
            "actual": r["actual"],
            "odds": c.get("odds"),
            "split": r["split"],
            "features": feats,
            "h2h_gd": None if h2h_gd is None else float(h2h_gd),
            "fin5_diff": fin5_diff,
        }
        # 研究层留下的新特征（原始值 + 训练集标准化统计），供基因组用
        if kept:
            case["extra_feats"] = {k: float(extra_vals.get(idx, {}).get(k, 0.0))
                                   for k in kept}
            case["extra_stats"] = extra_stats
        # 首发缺主力（lineup.py 算的）：原始数差 ma - mh，不标准化——
        # 标准化统计固定 [0.0, 1.0]，0 是天然中点（两边一样残 / 没数据）。
        # 没阵容的场值 0 并显式标 lineup_missing=True，不调整、不静默归零。
        if "extra_feats" not in case:
            case["extra_feats"] = {}
        if "extra_stats" not in case:
            case["extra_stats"] = {}
        lv = lineup_vals.get(idx)
        case["extra_feats"]["lineup_diff"] = (
            float(lv["lineup_diff"]) if lv else 0.0)
        case["extra_stats"]["lineup_diff"] = [0.0, 1.0]
        case["lineup_missing"] = True if not lv else bool(lv.get("missing"))
        case["lineup_mh"] = int(lv.get("mh", 0)) if lv else 0
        case["lineup_ma"] = int(lv.get("ma", 0)) if lv else 0
        # 红牌率差（redcard-features.json 算的）：原始率差 ar_rate - hr_rate，
        # 不标准化——标准化统计固定 [0.0, 1.0]，0 是天然中点（两边一样守规矩 /
        # 没数据）。没历史的场值 0 并显式标 redcard_missing=True，不调整。
        rv = redcard_vals.get(idx)
        case["extra_feats"]["redcard_diff"] = (
            float(rv["redcard_diff"]) if rv else 0.0)
        case["extra_stats"]["redcard_diff"] = [0.0, 1.0]
        case["redcard_missing"] = True if not rv else bool(rv.get("missing"))
        case["redcard_hr_rate"] = float(rv.get("hr_rate", 0.0)) if rv else 0.0
        case["redcard_ar_rate"] = float(rv.get("ar_rate", 0.0)) if rv else 0.0
        # 球员身价差（player-value-features.json 算的）：对数比
        # ln(主队首发 11 人身价和) - ln(客队首发 11 人身价和），不标准化——
        # 标准化统计固定 [0.0, 1.0]，0 是天然中点（两边一样贵 / 没数据）。
        # 没对上号的场值 0 并显式标 value_missing=True，不调整。
        vv = value_vals.get(idx)
        case["extra_feats"]["value_diff"] = (
            float(vv["value_diff"]) if vv else 0.0)
        case["extra_stats"]["value_diff"] = [0.0, 1.0]
        case["value_missing"] = True if not vv else bool(vv.get("missing"))
        case["value_home_sum_m"] = float(vv.get("home_sum_m", 0.0)) if vv else 0.0
        case["value_away_sum_m"] = float(vv.get("away_sum_m", 0.0)) if vv else 0.0
        out.append(case)
    if include_history:
        # 历史训练场：预建好的同形状 case dict（57,327 场，1993-07-23 起，
        # 全部 split="train"，与 live 2360 场 0 重叠；缺因子已显式标 missing）。
        try:
            with open(HISTORY_CASES_PATH, encoding="utf-8") as f:
                hist = json.load(f)
            out.extend(hist)
        except Exception as e:
            print(f"历史训练集没读上（{HISTORY_CASES_PATH}）：{e}，只用 live 数据",
                  flush=True)
    return CaseList(out)


def train_cases(cases=None):
    """训练集（split == "train"）。不传 cases 就现读（live，不含历史）。"""
    return CaseList([c for c in (cases if cases is not None else load_cases())
                     if c["split"] == "train"])


def test_cases(cases=None):
    """测试集（split == "test"，177 场）。不传 cases 就现读。"""
    return CaseList([c for c in (cases if cases is not None else load_cases())
                     if c["split"] == "test"])
