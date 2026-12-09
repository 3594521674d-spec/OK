#!/usr/bin/env python3
"""足球系统集中配置（config.py）

把所有以前写死在各个脚本里的「定死规则」抽到这里，一处改、全链路生效。
环境变量优先，其次用下面的默认值。改行为不用再翻 build-matches.py /
update-data.py / build-five-leagues-2season.js。

用法：
    import config
    config.SEASONS            # ('2526', '2627')
    config.FD_CODES           # ('E0', 'SP1', 'D1', 'I1', 'F1')
    config.TEST_CUT           # '2026-11-01'
"""
import os


def _csv(name, default):
    raw = os.environ.get(name)
    if not raw:
        return default
    return tuple(x.strip() for x in raw.split(",") if x.strip())


# ---- 赛季 ----
# football-data.co.uk 的赛季代码：2526 = 2025-26，2627 = 2026-27。
# 跨赛季时改这里（或设环境变量 FB_SEASONS=2526,2627,2728）。
SEASONS = _csv("FB_SEASONS", ("2526", "2627"))
SEASON_LABEL = {s: f"20{s[:2]}-{s[2:]}" for s in SEASONS}

# ---- 联赛代码 ----
# E0 英超 / SP1 西甲 / D1 德甲 / I1 意甲 / F1 法甲。
# 想加联赛（如英冠 E1、荷甲 N1）加在这里，数据自动跟着进。
# 注意：新联赛要有 team_names.py 里的队名映射，否则队名对不上历史。
FD_CODES = _csv("FB_FD_CODES", ("E0", "SP1", "D1", "I1", "F1"))

# ---- 测试集切分日期 ----
# 这个日期之后（含）的比赛算测试集，之前的算训练集。
# 原来写死在 build-five-leagues-2season.js 的 CUT = "2026-11-01"。
# 设成空字符串 "" 表示「滚动切分」：取最新的前 N 场当测试集。
TEST_CUT = os.environ.get("FB_TEST_CUT", "2026-11-01").strip()

# 滚动切分用（TEST_CUT 为空时生效）：最新多少场当测试集。
TEST_LAST_N = int(os.environ.get("FB_TEST_LAST_N", "250"))

# ---- 文件路径常量（相对 unified-system/）----
CASES_FILE = "five-leagues-cases-2season.json"
RESULTS_FILE = "results.json"
FEATURES_FILE = "features3.json"
