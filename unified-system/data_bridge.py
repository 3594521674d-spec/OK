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

# 蓝鱼 9 个特征（ml-model.json 的 features 顺序，ml-test38.py 的 V9）
# 2026-12-07 郝爷令删 elo_diff_c：AI 诊断罪魁第一名，信号本身有问题，直接删
FEATURES = ["elo_chg_diff", "pi_gd", "att_diff", "def_diff",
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
    ml-test38：其余三项按 idx 取，缺了补 0.0。
    （elo_diff_c = elo_diff 截尾到 ±150 那句 2026-12-07 郝爷令删了，不再算。）
    """
    f = dict(base_feats)
    f["g_att_diff"] = (f["gF_h"] - f["gA_h"]) - (f["gF_a"] - f["gA_a"])
    for fn in ("sp_diff", "bc_diff"):
        f[fn] = float(extra.get(fn, 0.0))
    for fn in ("simH_pts_diff", "simH_gd_diff"):
        f[fn] = float(venue.get(fn, 0.0))
    fin5_diff = last5.get("fin5_diff")
    feats = [float(f[c]) for c in FEATURES]
    return feats, (None if fin5_diff is None else float(fin5_diff))


# 2026-12-14：赔率派生特征一律不进管线（郝爷硬规则：不用赔率、不混市场
# 概率）。研究层的 FEATURE_CANDIDATES 里还留着 power_gap / add_gap，注册表
# 若被标成 kept，ratings-cache 里那两列就是从博彩赔率去水算出来的主客隐含
# 概率差——等于把市场概率换个名字塞进研究特征。这里按名字过滤掉，注册表
# 状态怎么变都不进（研究层自己的候选表不归本轮改）。
ODDS_DERIVED_FEATURES = {"power_gap", "add_gap", "power_devig", "add_devig",
                        "tly_h", "tly_d", "tly_a", "tly_diff",
                        "odds_imp_home", "odds_gap", "pinnacle_gap"}


def _kept_features():
    """研究层注册表里留下的特征名（research_registry.json）。"""
    try:
        reg = _load_json(os.path.join(
            os.path.dirname(os.path.abspath(__file__)),
            "research_registry.json"))
        return [n for n, e in reg.get("candidates", {}).items()
                if e.get("kind") == "feature" and e.get("status") == "kept"
                and n not in ODDS_DERIVED_FEATURES]
    except Exception:
        return []


def _load_extra_values(kept):
    """留下的特征每场的原始值：{idx: {特征名: 值}}。

    来源与 research_loop._enrich_cases 一致：ratings-cache.json（派生特征）
    + per-idx 特征文件 + features3.json 行特征；概率列表派生的标量
    （power_gap 等）从列表现算，保证任何进程读到都一致。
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
    # 2026-12-08 郝爷令删 Dixon-Coles 期望进球：dc_ph_gap、dc_pd、dyn_dc_gap、
    # nb_gap、skel_gap 全删（派生自 dc_probs/dyn_dc_probs/nb_dc_probs/
    # skellam_probs）；注册表里也已标 dropped，特征值不再进管线。
    # 其余派生标量（power_gap/add_gap）是赔率去水，不是 DC，留着。
    der = {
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
        # 2026-12-23：基因位 gaH2_diff 这一列读到的其实是 ratings-cache 里的
        # 同名键（近两个半场进球差，只有 479 场有值），不是 xpts5_diff。
        # 注册表里这一位对应的特征说明写的是「近 5 场预期积分差」，但数据从未
        # 接上（xpts-features.json 里键名是 xpts5_diff）。这里把它接上：有值
        # 就用 xpts5_diff（覆盖掉无意义的 gaH2 旧值），没值才退回旧值。
        if "gaH2_diff" in kept and "gaH2_diff" in d:
            _xv = (per_idx.get("xpts-features.json") or {}).get(
                str(idx), {}).get("xpts5_diff")
            if isinstance(_xv, (int, float)):
                d["gaH2_diff"] = float(_xv)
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
    # 训练集已扩到 2457 场，但首发身价表仍停在 2360 场；后半段（含全部
    # 2026-27 赛季）此前让 value_diff 静默归零，等于关掉了这一路信号。
    # Transfermarkt 全队身价表（tm-features.json）由同一更新链产出且覆盖
    # 全部 2457 场，这里统一改用它，训练、回测、未来预测保持同一口径。
    p = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                     "tm-features.json")
    try:
        with open(p, encoding="utf-8") as f:
            d = json.load(f)
        return {int(k): {"value_diff": float(v.get("tm_logratio", 0.0)),
                         "home_sum_m": float(v.get("tm_vh", 0.0)),
                         "away_sum_m": float(v.get("tm_va", 0.0)),
                         "missing": not v.get("tm_logratio")}
                for k, v in d.items()}
    except Exception:
        return {}


FORM_FEATURE_KEYS = ("pts5_diff", "gd5_diff", "streak_diff")


def _form_row(base_feats):
    """从 features3 的逐场基础特征取球队自身状态三条（主减客，无前视）。

    近 5 场积分差 / 净胜球差 / 连胜连败延续差，都是 build-features3 在
    "这场比赛之前"算好的滚动量。缺失补 0（显式 missing，不掺噪声）。
    """
    out = {}
    for k in FORM_FEATURE_KEYS:
        try:
            out[k] = float(base_feats.get(k) or 0.0)
        except (TypeError, ValueError):
            out[k] = 0.0
    return out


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
            # 球队自身状态（2026-12-14）：近 5 场积分/净胜球/连胜延续的
            # 主减客差，直接来自 features3 的同场基础特征（无前视）。全局
            # LR 设计阵的 FORM_DESIGN_NAMES 四列从这里取；原来那三列读
            # 的是 extra_feats 里不存在的键，训练 2183 场 1131 场是 0。
            "form": _form_row(r["features"]),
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
        # 球队身价差（tm-features.json 算的）：对数比
        # ln(主队全队身价) - ln(客队全队身价），不标准化——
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
        # 2026-12-08 郝爷令删 Dixon-Coles 期望进球：预建 extra_feats 里还带
        # 着 dyn_dc_gap（值是 live 均值，标准化后为 0，本来就不起作用），
        # 这里按加载时剥掉，胜平负层彻底读不到它（与 load_history_eval_pool
        # 同一处理）；浅拷贝的 dict 要先复制再剥。
        try:
            with open(HISTORY_CASES_PATH, encoding="utf-8") as f:
                hist = json.load(f)
            for _c in hist:
                for _k in ("extra_feats", "extra_stats"):
                    if isinstance(_c.get(_k), dict) and "dyn_dc_gap" in _c[_k]:
                        _c[_k] = {k: v for k, v in _c[_k].items()
                                  if k != "dyn_dc_gap"}
            out.extend(hist)
        except Exception as e:
            print(f"历史训练集没读上（{HISTORY_CASES_PATH}）：{e}，只用 live 数据",
                  flush=True)
    return CaseList(out)


def upcoming_case(rp, home_en, away_en, ddate, league, home_zh=None,
                  away_zh=None, cases=None):
    """用重放状态机算一场未来比赛、按训练同一口径挂特征，返回 case dict。

    训练/回测里每场都同时带两组信号：9 个主特征（replay_features.Replayer
    能按 build-features3 逐位重放）+ 研究层附加特征（adj_xg_diff /
    home_adv_diff / elo_conf_diff，来自 ratings-cache 的 as-of 值）。未来
    场次的 Elo、衰减累计、同档战绩只能靠重放算；xG / 主场优势这两条没有
    逐日重放的状态，就用「该队最近一场的 as-of 值」——它反映的正是这支
    球队当下的状态，不会掺进本场结果。主客对调时 xG 与主场优势要换号
    （两个都是主减客的差），elo_conf_diff 是「Elo 差 × 互相熟悉度」，用
    本场的 Elo 差重算。

    2026-12-10 修：原来 xG/主场优势/首发/身价信号在 live 路径全缺，等于
    模型在训练时学的 0.3 × adj_xg_diff、0.1 × lineup_diff、0.25 ×
    value_diff 到了面板排序时全失效，所有场次的三条概率都被下限整形压成
    49/20/31 这种同一组数，串子是在按噪声排序。

    cases：用来查「该队最近一场的 as-of 附加特征」，默认现读 load_cases()。
    返回 None 表示重放不出这场比赛（没有历史可参考）。
    """
    feats, _extra = rp.features(home_en, away_en, ddate, league)
    if feats is None:
        return None
    if cases is None:
        cases = load_cases()
    last_side = {}
    for c in cases:
        if c.get("date", "") >= ddate:
            continue
        for side in ("home", "away"):
            nm = c.get(side + "Name")
            if nm not in last_side or c["date"] > last_side[nm][0]:
                last_side[nm] = (c["date"], c, side)

    def _prev(nm):
        return last_side.get(nm, (None, None, None))[1:]

    def _xfer(c, side):
        """该队上一场作为 side 时的 xG 与主场优势，主队视角返回原号，
        客队视角换号（两个特征都是「主减客」）。"""
        if not c:
            return 0.0, 0.0
        ef = c.get("extra_feats") or {}
        sign = 1.0 if side == "home" else -1.0
        return (sign * float(ef.get("adj_xg_diff") or 0.0),
                sign * float(ef.get("home_adv_diff") or 0.0))

    hc, hs = _prev(home_en)
    ac, as_ = _prev(away_en)
    xg_h, ha_h = _xfer(hc, hs)
    xg_a, ha_a = _xfer(ac, as_)
    # 混队数据用对方上一场的值补，补不上一律 0（显式 missing）。
    if hc is None or ac is None:
        xg_h = xg_a = ha_h = ha_a = 0.0
    feat_map = dict(zip(FEATURES, [float(v) for v in feats]))
    elo_diff = float(_extra.get("elo_diff") or 0.0)
    # elo_conf_diff（2026-12-11 修）：训练时的口径是 ratings.py
    # elo_diff × conf，conf = sqrt(nh×na)/(sqrt(nh×na)+5) ∈ [0,1]，单位是
    # 「Elo 分 / 100」（features3 的 elo_diff 就是百分制，百分位 0.1~99.9
    # 落在 ±3）。replay_features 的 _extra["elo_diff"] 是原始 Elo 分
    # （会到几千），按 0.5 直接乘会把未来场次打成 ±50 量级——
    # 2026-12-12 那批 87 场里 71 场被推成 94%~100% 的尖峰（"不莱梅 99.9%
    # 赢勒沃库森"），串子也按这个尖峰排序。这里按训练同口径重算：
    # 除 100 折成百分制、乘互相熟悉度 conf（用该队最近 180 天场次），
    # 再截到训练实际范围 ±3.6，保证面板/串子的概率和模型验证时同一量纲。
    from datetime import date as _date

    def _days_before(d0, d1):
        try:
            y0, m0, dd0 = (int(x) for x in str(d0).split("-")[:3])
            y1, m1, dd1 = (int(x) for x in str(d1).split("-")[:3])
            return (_date(y0, m0, dd0) - _date(y1, m1, dd1)).days
        except (TypeError, ValueError):
            return 9999

    _h180 = 0
    for c in cases:
        if str(c.get("date", "")) >= ddate:
            continue
        if not any(c.get(k) in (home_en, away_en)
                   for k in ("homeName", "awayName")):
            continue
        _gap = _days_before(ddate, c["date"])
        if 0 <= _gap <= 180:
            _h180 += 1
    _n180 = _h180 / 2.0  # 两队合计场次 / 2 ≈ 每队平均场次
    _conf = (_n180 / (_n180 + 5.0)) if _n180 > 0 else 0.5
    _elo_conf = max(-3.6, min(3.6, elo_diff / 100.0 * _conf))
    extra_feats = {
        "adj_xg_diff": xg_h - xg_a,
        "home_adv_diff": ha_h - ha_a,
        "elo_conf_diff": _elo_conf,  # 训练同口径：百分制 Elo 差 × 熟悉度
    }
    extra_stats = {"adj_xg_diff": [0.0, 1.0], "home_adv_diff": [0.0, 1.0],
                   "elo_conf_diff": [0.0, 1.0]}
    for _k in ("common_gd_diff", "commonHA_pts_diff", "commonHA_gd_diff",
               "gaH2_diff", "dyn_dc_gap"):
        extra_feats[_k] = 0.0
        extra_stats[_k] = [0.0, 1.0]
    # 2026-12-23：gaH2_diff 现在接的是 xpts5_diff（近 5 场预期积分差）。
    # 未来场次没有逐场 xG 可重放，用「该队最近一场赛前那份 xpts5」当代理：
    # 主队取它最近一场的 xpts5_h/xpts5_a（按它当时主客），客队同理，再相减。
    try:
        _xp = _load_json(os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                      "xpts-features.json"))
        def _xpts_of(c, side):
            if not c or c.get("idx") is None:
                return None
            row = _xp.get(str(c.get("idx")), {})
            return row.get("xpts5_h" if side == "home" else "xpts5_a")
        _xh = _xpts_of(hc, hs)
        _xa = _xpts_of(ac, as_)
        if _xh is not None and _xa is not None:
            extra_feats["gaH2_diff"] = float(_xh) - float(_xa)
    except Exception:
        extra_feats["gaH2_diff"] = 0.0
    # 共同对手 / 交手类（common_gd_diff、commonHA_*）：这几列是按
    # 「这一对主客」算的，不是球队自己的状态，不能让上一场的对手替这一场
    # 说话（两队主客一对调就换号）。未来场次一律按 missing=0 处理，本来就
    # 是各自 0.0 起的系数（默认基因组全 0）。gaH2_diff 已改接 xpts5_diff，
    # 上面按球队自身滚动状态算，特殊处理。

    # 首发缺主力 / 身价差（2026-12-10 第二轮修）：原来直接拿「两队各自
    # 最近一场」的 as-of 值相减，但两队最近一场经常就是同一场（A 刚主场
    # 打过 B），缺主力数一减就得 0；87 场未来场 87 场身价差全 0、串子
    # 排序塌成按噪声。现在按「球队」各取各自最近一场的**自身**状态，再
    # 相减：缺主力数用该队最近一场的 mh（作主）或 ma（作客），身价用
    # 该队最近一场所在场的首发 11 人身价和（主队取 home_sum_m、客队取
    # away_sum_m），主减客再取 ln 比，与训练口径 value_diff 同义。
    def _own(c, side, feat):
        if not c:
            return None
        ef = c.get("extra_feats") or {}
        return ef.get(feat)

    def _own_value(c, side):
        if not c:
            return None
        try:
            if side == "home":
                a = float(c.get("value_home_sum_m") or 0.0)
                b = float(c.get("value_away_sum_m") or 0.0)
                return a if a > 1.0 else (b if b > 1.0 else None)
            a = float(c.get("value_away_sum_m") or 0.0)
            b = float(c.get("value_home_sum_m") or 0.0)
            return a if a > 1.0 else (b if b > 1.0 else None)
        except (TypeError, ValueError):
            return None

    if hc is not None and ac is not None:
        try:
            # 主队自己的缺人数：最近一场它作主就取 mh，作客取 ma；
            # 客队自己的缺人数：最近一场它作客就取 ma，作主取 mh。
            mh = float(hc.get("lineup_mh") if hs == "home" else hc.get("lineup_ma"))
            ma = float(ac.get("lineup_ma") if as_ == "away" else ac.get("lineup_mh"))
            extra_feats["lineup_diff"] = ma - mh
        except (TypeError, ValueError):
            extra_feats["lineup_diff"] = 0.0
        _hv = _own_value(hc, hs)
        _av = _own_value(ac, as_)
        if _hv is not None and _av is not None:
            import math as _math
            extra_feats["value_diff"] = _math.log(_hv) - _math.log(_av)
        else:
            extra_feats["value_diff"] = 0.0
    else:
        extra_feats["lineup_diff"] = 0.0
        extra_feats["value_diff"] = 0.0
    extra_feats["redcard_diff"] = 0.0
    extra_stats["lineup_diff"] = [0.0, 1.0]
    extra_stats["redcard_diff"] = [0.0, 1.0]
    extra_stats["value_diff"] = [0.0, 1.0]
    # 球队自身状态三条（2026-12-14；2026-12-16 补上重放值）：replay_features
    # 现在按训练时的同一口径返回 pts5_diff / gd5_diff / streak_diff
    # （pts5/gd5 = 不限赛季最近 5 场积分/净胜球差；streak = 同赛季最近 5 场
    # (胜-负)/5 差）。原来 _extra 里没有这三个键，这一路未来场次状态列恒为
    # 0 = 线上面板把训练里学到的状态信号关掉了。h2h_gd 未来场次沿用 0
    # （按"这一对主客"查最近三次，重放里没做，按 missing=0）。
    form = {k: 0.0 for k in FORM_FEATURE_KEYS}
    for k in FORM_FEATURE_KEYS:
        try:
            form[k] = float(_extra.get(k) or 0.0)
        except (TypeError, ValueError):
            form[k] = 0.0
    return {
        "idx": -1,
        "date": ddate,
        "league": league,
        "homeName": home_en,
        "awayName": away_en,
        "homeNameZh": home_zh or home_en,
        "awayNameZh": away_zh or away_en,
        "features": [float(v) for v in feats],
        "h2h_gd": 0.0,
        "fin5_diff": feat_map.get("simH_gd_diff", 0.0),
        "form": form,
        "extra_feats": extra_feats,
        "extra_stats": extra_stats,
    }


def train_cases(cases=None):
    """训练集（split == "train"）。不传 cases 就现读（live，不含历史）。"""
    return CaseList([c for c in (cases if cases is not None else load_cases())
                     if c["split"] == "train"])


def test_cases(cases=None):
    """测试集（split == "test"，177 场）。不传 cases 就现读。"""
    return CaseList([c for c in (cases if cases is not None else load_cases())
                     if c["split"] == "test"])


def load_history_eval_pool(n=1600):
    """P0 评估池（2026-12-08）：历史最近 n 场（默认 1600 场，
    2024-09-14 ~ 2025-05-25，两个连续 800 场块互相排 Spearman 0.876，
    口径稳定；177 场测试集太小太吵，和大池子排不起来 Spearman 只有 0.23）。

    特征 remap 成模型 9 特征（去掉第 0 位 elo_diff_c），可直接进
    build_matrix / fast_eval。注意：研究特征/阵容在历史里是 live 均值
    （标准化后为 0，不起作用），射门/绝佳机会无历史数据（为 0），
    红牌是真值；所以这个池子评的是核心模型（9 特征 + Elo + 下限 +
    平局规则 + 红牌基因），研究/阵容/身价基因只能由 177 场测试集评。
    返回带 .matrix 的 CaseList（已 attach_matrix）。"""
    from evolve import attach_matrix
    with open(HISTORY_CASES_PATH, encoding="utf-8") as f:
        hist = json.load(f)
    hist = sorted(hist, key=lambda c: c["date"])
    pool = []
    for c in hist[-n:]:
        d = dict(c)
        d["features"] = list(c["features"][1:])  # 去掉 elo_diff_c
        # 状态/交手四列（2026-12-14）：历史池没有 features3 的逐场滚动量，
        # 显式按 missing=0 处理（与训练里缺哪场就算 0 同一口径）。
        d.setdefault("form", {})
        # 2026-12-08 郝爷令删 Dixon-Coles 期望进球：历史场预建时 extra_feats
        # 里还带着 dyn_dc_gap（值是 live 均值，标准化后为 0，本来就不起作用），
        # 这里按加载时剥掉，胜平负层彻底读不到它；浅拷贝的 dict 要先复制再剥，
        # 别动原 hist。
        for _k in ("extra_feats", "extra_stats"):
            if isinstance(d.get(_k), dict) and "dyn_dc_gap" in d[_k]:
                d[_k] = {k: v for k, v in d[_k].items() if k != "dyn_dc_gap"}
        pool.append(d)
    return attach_matrix(CaseList(pool))


# ---------------------------------------------------------------- 评估池时序切分
# 2026-12-08 改法 B（时序 500 场纯样本外测试集，模型 20261208-001 定方向）：
# 评估池 1600 场按时间切成选择集 + 纯样本外评估集。选择集和评估集物理
# 隔离，评估集只在最后跑一次（run.py 里 GA 定稿之后才跑默认基因组和
# 上线基因组各一次，不参与任何选择、不进 GA、不选种子）。
def split_eval_pool(pool, n_oos=500):
    """把评估池按时间切成 (选择集, 纯样本外评估集)。

    切法：按 (date, idx) 排好，取倒数第 n_oos 场的日期 D 为边界；
    选择集 = date < D 的全部场，评估集 = date >= D 的全部场。
    按日期边界切（不按序号硬切）：同一天的比赛绝不拆到两边，
    选择集最晚日期 < 评估集最早日期，没有未来信息泄漏。
    因此评估集场数 >= n_oos（边界那天的场全归评估集；1600 场池子
    切出来是选择集 1083 场 + 评估集 517 场，边界日 2025-03-08）。

    两边各自重新 attach_matrix（直接进 evaluate_genome / fast_eval）。
    内部断言：两边场数之和 = 池子场数、(date, 主队, 客队) 键无重叠、
    选择集最晚日期 < 评估集最早日期。

    注意：池子本身来自 history-train-cases.json（训练开关
    include_history=True 时那文件会进训练集）；“纯样本外”只在默认
    训练（live 2183 场，include_history=False）下成立，调用方须另行
    核对评估集与 live 训练/测试集无重叠（run.py 里现算现报）。
    """
    from evolve import attach_matrix
    ordered = sorted(pool, key=lambda c: (c["date"], c["idx"]))
    if len(ordered) < n_oos:
        raise ValueError(f"池子只有 {len(ordered)} 场，切不出 {n_oos} 场评估集")
    cut_date = ordered[-n_oos]["date"]
    sel = [c for c in ordered if c["date"] < cut_date]
    oos = [c for c in ordered if c["date"] >= cut_date]
    assert len(sel) + len(oos) == len(ordered), "切分丢场"
    assert len(oos) >= n_oos, f"评估集只有 {len(oos)} 场，不到 {n_oos} 场"
    sel_keys = {(c["date"], c["homeName"], c["awayName"]) for c in sel}
    oos_keys = {(c["date"], c["homeName"], c["awayName"]) for c in oos}
    assert not (sel_keys & oos_keys), "选择集和评估集有重叠场次"
    assert sel[-1]["date"] < oos[0]["date"], "选择集和评估集日期边界没切开"
    return attach_matrix(CaseList(sel)), attach_matrix(CaseList(oos))


def load_oos_test_set(n_oos=500, pool_n=1600):
    """评估池切出来的纯样本外测试集（改法 B）：返回 (选择集, 评估集)。"""
    pool = load_history_eval_pool(pool_n)
    return split_eval_pool(pool, n_oos=n_oos)


# ---------------------------------------------------------------- 三折时序切分
# 2026-12-08 改法 A（三折时序 CV 适应度，模型 20261208-002 定方向）：
# 训练段按时间切成 3 个连续折（不按随机切——时序数据随机切会把未来
# 信息泄漏进训练折）。每折各自算对场数，取均值作适应度；Brier 只留作
# 诊断，不作选择依据。折 1 最老、折 3 最新；折 3（最新一段）同时是
# GA 早停的验证折。
N_TIME_FOLDS = 3


def split_time_folds(cases, n_folds=N_TIME_FOLDS):
    """把一批 cases 按时间切成 n_folds 个连续折，返回折列表。

    cases 须已按 (date, idx) 排好（load_cases 出来的就是这个顺序），
    切分按顺序等分：前面的折多 1 场（2183 场切 3 折是 728/728/727）。
    每折都是带 .matrix 的 CaseList（直接进 fast_eval）；不改原列表。
    切分只看顺序，不看 split——调用方只传训练集进来。
    """
    import evolve
    attach_matrix = evolve.attach_matrix
    ordered = sorted(cases, key=lambda c: (c["date"], c["idx"]))
    # 没有现成训练矩阵时，先在这批场上拟合一份全局 LR 给各折共用
    #（run.py 在切折前没挂矩阵）；有就沿用，训练轮里各折不自己重拟合。
    if getattr(cases, "matrix", None) is None:
        cases.matrix = attach_matrix(CaseList(ordered)).matrix
    # 训练矩阵（即被切的这批场）挂了全局 LR 的 ref 时，各折也用训练那份
    # 全局系数（cross-league refit 2026-12-09）：折只拿来验证，不自己重拟合。
    _mat = getattr(cases, "matrix", None)
    ref = _mat.get("ref") if isinstance(_mat, dict) else None
    n = len(ordered)
    folds = []
    for k in range(n_folds):
        lo = n * k // n_folds
        hi = n * (k + 1) // n_folds
        folds.append(attach_matrix(CaseList(ordered[lo:hi]), ref_matrix=ref))
    if ref is not None:
        for f in folds:
            f.matrix["ref"] = ref  # 认住训练那份全局系数（attach 里的 ref 只作拟合样本）
    return folds


def attach_time_folds(cases, n_folds=N_TIME_FOLDS):
    """给一批 cases 挂上时序折（cases.folds），就地 + 返回。

    evolve.GeneticAlgorithm.fitness 优先用 cases.folds 算三折 CV 均值；
    没挂折的调用方（loop.py）由 fitness 第一次调用时现切现挂，
    不用改调用方。"""
    cases.folds = split_time_folds(cases, n_folds)
    return cases
