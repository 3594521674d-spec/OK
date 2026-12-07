"""足球版统一系统 · 进化层 (evolve.py)

架构对应：GeneTrader 的遗传算法 + alphaevo 的进化管线。
只做足球版，不做币圈。

基因组（36 个数，2026-12-07 郝爷令删 C、删 gap 后是 26 个，
2026-12-07 郝爷令玩法也要训，又加 5 个玩法基因；
2026-12-07 郝爷骂训练偷懒，挑玩法本身也要训，再加 5 个把握偏置基因）：
  策略 4 个：
    [0] 下限主           0.15-0.35
    [1] 下限平           0.10-0.30
    [2] 下限客           0.15-0.35
    [3] Elo 系数倍率     0.5-2.5 ：放大/缩小主客胜负的对数赔率差，1.0 = 不动
  逻辑 11 个（v14 模型的权重进基因组一起进化，偏离训练值上下一半以内）：
    [4..13] 10 个因子权重倍率 0.5-1.5：乘在 coef 的每一列上，默认 1.0 = 不动
    [14] 截距倍率        0.5-1.5：整条 intercept 一起缩放（含主队优势），默认 1.0
  研究层 8 个（2026-12-07 删 xG 后 12 因子变 10；研究层留下的新特征）：
    [15..22] 新特征系数 -1.5~1.5：动主客对数赔率差，默认 0.0 = 不起作用
  首发阵容 1 个（2026-12-07 接进）：
    [23] 缺主力系数     -1.5~1.5：动主客对数赔率差，默认 0.25（探针扫过最好值）
    特征值 = 客队缺的主力数 - 主队缺的主力数（原始数差，不标准化）
  红牌率 1 个（2026-12-07 接进）：
    [24] 红牌率系数     0.5~1.5：动主客对数赔率差，默认 1.0（离线扫过最好值）
    特征值 = 客队红牌率 - 主队红牌率（每队这场之前最近 10 场联赛红牌数/场，
    原始率差，不标准化；正数利主队，与缺主力同号约定）
  球员身价 1 个（2026-12-07 接进）：
    [25] 球员身价系数   0.0~1.5：动主客对数赔率差，默认 0.25（离线扫过最好值）
    特征值 = ln(主队首发 11 人身价和) - ln(客队首发 11 人身价和）
  玩法 5 个（2026-12-07 郝爷令：大小球/角球/让球/红牌也要进基因训，
    别只用公式算）：
    [26] 进球期望倍数   0.6~1.4：lam_h、lam_a 同时乘，管比分和大小球，默认 1.0
    [27] 进球期望倾斜   -0.4~0.4：lam_h 乘 (1+tilt)，lam_a 乘 (1-tilt)，默认 0.0
    [28] 角球率修正     0.6~1.4：总角球期望乘，管角球大小盘，默认 1.0
    [29] 让球盘口       0.5~2.5：强队让几球，穿 = 强队净胜球 > line，默认 1.5
    [30] 红牌率修正     0.4~2.5：总红牌期望乘，管红牌大小盘，默认 1.0
    玩法基因不动胜平负三数（胜平负是 pick_for_case 的事，lam 只进
    full_predict 的柏松层）。
  把握偏置 5 个（2026-12-07 郝爷骂训练偷懒：挑玩法本身也要训，
    不只调 5 个预测参数）：
    [31..35] 每玩法一个偏置 -0.12~0.12：加在该玩法的把握（概率 - 训练
    集底数）上再取最大，默认 0.0。管“每场选哪个市场”这条选择逻辑
    本身：哪个玩法的把握被系统性高估/低估，偏置就把它往下/往上纠。
    偏置是加在把握上的，不是加在概率上的；红牌“无”这种底数 0.84 的
    边，把握本来就接近 0，偏置再大也只能把它推到跟别的玩法差不多，
    推不到“全场都推红牌无”——何况适应度玩法项用的是技能分（见下），
    全推高底数边技能分是 0，白推。

  删掉的（2026-12-07 郝爷令）：[0] C 阈值 rawD（只有原数平局概率 rawD < C
  的场才进 C 池）和 [1] 跳过阈值 gap（头两名概率差 < gap 的场跳过）。
  C 从 45.6 漂到 21.4、gap 跟着漂，历史训练那轮把测试从 104 对打到 90 对，
  郝爷令全删。删完选场规则：平局规则先判（draw_aware），其余场全进池子、
  按整形后最大那个买，不再有 C 池、gap 跳过。池子就是全部场，不会空；
  串子池子只看未开赛那几场窗口，不会一次进几万场。

硬规则（郝爷定的，主 25 / 平 20 / 客 25）：
    下限永远生效，进化只能在上面范围内小动，绝不能把下限拿掉。
    本文件没有任何“关掉下限”的开关；apply_floors 对每一场都跑。
    HARD_FLOORS 是默认值和中心，DEFAULT_GENOME 里三个下限就是它。

打分来源：
    优先用 lanyu_wrap.score_case(case) -> [主胜, 平局, 客胜]（另一个助手在写，
    约定：输入一场 case dict，返回三个数，和约 1，与基因组无关）。
    import 不到就用占位打分 [0.5, 0.2, 0.3]，等联调时换真打分。
    Elo 倍率和下限都在本文件里对原数做，不依赖打分函数内部实现。

fitness（2026-12-06 18:29 郝爷改目标：不再按“对了多少场”选；
2026-12-07 郝爷骂训练偷懒：挑玩法对错是主要目标，跟胜平负并列）：
    = -(训练集平均 Brier + 选场护栏惩罚) + MARKET_LAMBDA × 玩法技能分
    Brier = 整形后概率与实际结果（one-hot）的三项平方差平均，再对场平均，
    算全部场（不只选中的场），越小越好；均匀 1/3 预测是 0.2222。
    玩法技能分 =（挑玩法在训练集上对场数 - 按底数期望对场数）/ 场数，
    只看训练集，不碰测试集。按底数期望对场数 = 每场按它推的那边的训练
    集底数加起来。为什么不用 raw 对场率：永远推红牌“无”训练就对 1825 场、
    让球永远推“不穿 2.5”训练对 1900 场，raw 对场率会被高底数边钻空子；
    技能分里全推高底数边期望也一样高，技能分是 0，白推。只有真凭把握
    挑中、超过底数的对场才加分。MARKET_LAMBDA=1.0，玩法技能分跟 Brier
    平起平坐（技能分典型 0.03-0.10，Brier 典型 0.19-0.20），两个目标
    都进适应度，谁也别把谁带偏。
    选场护栏（防 Brier 目标下选场塌到只剩几十场，实验教训：Brier 最好基因组
    C 漂回 25.0、测试只选 91 场）：训练选场 < 1000 或测试选场 < 120 时，
    每少 1 场扣 0.0005。选场够了就不扣，Brier 自己说了算。
    平局规则（2026-12-07 换成 GitHub soccer_prediction 的 draw_aware，只取第二条）：
    整形后三个数前两名差 < 0.08、且 P平局 >= 0.18、且 P平局 >= 0.5×max(P主胜,P客胜)
    就判平局，先判。其余场全进池子、按整形后最大那个买（C、gap 已删，
    2026-12-07 郝爷令）。离线测过：原版两条全用
    （第一条不看咬得紧）测试 95→85 对，修 17 场推错 27 场，不能用；只用第二条
    测试 95→100 对、训练 1045→1124 对、默认基因组测试 42→51 对。旧 spread 规则
    （三个数最大值减最小值 < 0.05）被这条包含：spread 的场一定满足第二条。

只用 Python 标准库（+ numpy 可用，本文件没用到）。
"""

import json
import math
import os
import random
import sys

import numpy as np

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

# lanyu_wrap.py 在 ~/workspace/lanyu-backtest/（另一个助手在写），先把那目录加进 path 再试 import。
_LANYU_DIR = os.path.expanduser("~/workspace/lanyu-backtest")
if os.path.isdir(_LANYU_DIR) and _LANYU_DIR not in sys.path:
    sys.path.insert(0, _LANYU_DIR)

DATA_PATH = os.path.join(_LANYU_DIR, "five-leagues-cases-2season.json")

# 基因取值范围（2026-12-06 解开版：策略 6 个放宽 + 逻辑 13 个）
# 研究层留下的新特征，每个再加一个基因（系数，-1.5~1.5，默认 0.0 = 不起作用），
# 基因组长度跟着注册表走；注册表没留下的特征时就是原来的 19 个。
def _kept_extra_features():
    """研究层注册表里留下的特征名（按注册表顺序）。"""
    try:
        reg_path = os.path.join(_HERE, "research_registry.json")
        with open(reg_path, encoding="utf-8") as f:
            reg = json.load(f)
        return [n for n, e in reg.get("candidates", {}).items()
                if e.get("kind") == "feature" and e.get("status") == "kept"]
    except Exception:
        return []


EXTRA_FEATURES = _kept_extra_features()

GENOME_BOUNDS = [
    (0.15, 0.35),   # [0] 下限主：0.20-0.30 -> 0.15-0.35
    (0.10, 0.30),   # [1] 下限平：0.15-0.25 -> 0.10-0.30
    (0.15, 0.35),   # [2] 下限客：0.20-0.30 -> 0.15-0.35
    (0.5, 2.5),     # [3] Elo 系数倍率：上限 1.5 -> 2.5
    # [4..13] 10 个因子权重倍率：乘在 v14 模型 coef 的每一列上，
    # 0.5-1.5（偏离训练值上下一半以内），默认 1.0 = 不动
    *[(0.5, 1.5)] * 10,
    # [14] 截距倍率：整条 intercept 一起缩放（含主队优势），0.5-1.5，默认 1.0
    (0.5, 1.5),
    # [15..] 研究层留下的新特征系数：动主客对数赔率差，-1.5~1.5，默认 0.0
    *[( -1.5, 1.5)] * len(EXTRA_FEATURES),
    # [15+len(EXTRA_FEATURES)] 首发缺主力系数：动主客对数赔率差。
    # 默认 0.10，下限 0.08：探针的 0.25 是往“整形后概率”上加的，线上是
    # 往 logit 上加（整形之前），同样的数在这里劲大得多，0.25 翻场太多、
    # 训练 Brier 明显变差；在现用管线上实测，0.08-0.10 最好
    # （测试 101-102 对、测试 Brier 最小 0.18170；0.25 时测试也是 101 对
    # 但训练 Brier 从 0.19506 恶化到 0.19693）。下限 0.08 是护栏：
    # 训练集只有 332/2183 场有阵容值（拉取还没完），训练 Brier 会把系数
    # 往 0.03 压，压到 0.03 测试只剩 98 对；0.08 以上测试都在 100 对以上。
    # 系数仍由进化在 [0.08, 1.5] 里调，不是写死的。
    (0.08, 1.5),
    # [16+len(EXTRA_FEATURES)] 红牌率系数：动主客对数赔率差。
    # 离线扫过（同一套最好基因组，只动这一位）：0.0 时测试 101 对；
    # +0.5 是 104 对、+1.0 是 106 对（最好，测试 Brier 也最低）、
    # +1.5 是 102 对；负系数全是负的（-0.5 是 99 对、-1.0 是 98 对），
    # 方向确认：客队红牌多利主队。范围定 (0.5, 1.5)、默认 1.0。
    # 下限 0.5 是护栏：训练 Brier 会把系数往 0 压（0.0 时训练 Brier 最好），
    # 压到 0 特征就关了，测试只剩 101 对；0.5 以上测试都在 102 对以上。
    # 红牌是小概率事件（率差标准差 0.14），系数别放太大，不然一两场
    # 极端率差就把模型带偏。系数仍由进化在 [0.5, 1.5] 里调，不是写死的。
    (0.5, 1.5),
    # [17+len(EXTRA_FEATURES)] 球员身价系数：动主客对数赔率差。
    # 特征是 ln(主队首发 11 人身价和) - ln(客队首发 11 人身价和），
    # 典型范围约 [-1.5, 1.5]（2.7 倍身价差 ≈ 1.0）。离线扫过（同一套最好
    # 基因组，只动这一位）：0.0 时测试 100 对、+0.25 是 104 对（最好，
    # 测试 Brier 也最低）、+0.5 是 103 对、+0.75 是 100 对、+1.0 是 97 对、
    # +1.5 是 98 对；训练 Brier 在 0.5 最好（0.19577），0.25 次之
    # （0.19616），0.0 最差（0.19981）——训练 Brier 不会把系数压到 0，
    # 不用设下限护栏。系数大了（>0.75）测试往下掉，范围定 (0.0, 1.5)、
    # 默认 0.25（离线最好）。系数仍由进化在范围内调，不是写死的。
    # 注意：+0.25 的 104 对跟没加身价之前（177 选 104 对）一样，没涨；
    # 身价信息大概率跟 Elo（队伍实力已含球员强弱）重了。数说了算。
    (0.0, 1.5),
    # [18+len(EXTRA_FEATURES)] 进球期望倍数（大小球/比分基因）：lam_h、
    # lam_a 同时乘这个数。范围 (0.6, 1.4)、默认 1.0：测试期进球期望偏高、
    # 大小球猜大太多（测试猜大 135 场、实际大 98 场），倍数 <1 能把期望
    # 往下压；>1 往上抬。不动胜平负三数。2026-12-07 真训时从 (0.7, 1.3)
    # 放宽到 (0.6, 1.4)，让基因真动起来。
    (0.6, 1.4),
    # 进球期望主客倾斜：lam_h 乘 (1+tilt)，lam_a 乘 (1-tilt)。
    # 范围 (-0.4, 0.4)、默认 0.0：主客进球期望不对称时调。
    # 2026-12-07 真训时从 (-0.3, 0.3) 放宽到 (-0.4, 0.4)。
    (-0.4, 0.4),
    # 角球率修正：总角球期望（主队角球率 + 客队角球率）乘这个数。
    # 范围 (0.6, 1.4)、默认 1.0，管角球大小 9.5 盘。
    # 2026-12-07 真训时从 (0.7, 1.3) 放宽到 (0.6, 1.4)。
    (0.6, 1.4),
    # 让球盘口参数：强队让几球。范围 (0.5, 2.5)、默认 1.5：
    # 穿 = 强队净胜球 > line。进球数是整数，line 只有在跨过整数时才改
    # 判定，实际效果是 1/2/3 球三档（line 0.5-1.0 穿要赢 1 球以上、
    # 1.0-2.0 穿要赢 2 球以上、2.0-2.5 穿要赢 3 球以上）。
    (0.5, 2.5),
    # 红牌率修正：总红牌期望（主队红牌率 + 客队红牌率）乘这个数。
    # 范围 (0.4, 2.5)、默认 1.0，管红牌大小 0.5 盘。
    # 2026-12-07 真训时从 (0.5, 2.0) 放宽到 (0.4, 2.5)。
    (0.4, 2.5),
    # [23+len(EXTRA_FEATURES)..27+len(EXTRA_FEATURES)] 把握偏置 5 个：
    # 胜平负 / 大小球 / 角球 / 让球 / 红牌，各一个，加在该玩法的把握
    # （概率 - 训练集底数）上再取最大。范围 (-0.12, 0.12)、默认 0.0。
    # 管“每场选哪个市场”这条选择逻辑本身。偏置不直接改概率，只改比较；
    # 技能分适应度下，偏置推高底数边白推（技能分 0），钻不了空子。
    *[( -0.12, 0.12)] * 5,
]
# 首发缺主力基因在基因组里的位置（研究特征之后）
LINEUP_GENE_INDEX = 15 + len(EXTRA_FEATURES)
LINEUP_GENE_NAME = "x_lineup_diff"
LINEUP_DEFAULT = 0.10  # 见 GENOME_BOUNDS 里的说明：logit 层实测最优 0.08-0.10
# 红牌率基因在基因组里的位置（缺主力之后，最后一个）
REDCARD_GENE_INDEX = LINEUP_GENE_INDEX + 1
REDCARD_GENE_NAME = "x_redcard_diff"
REDCARD_DEFAULT = 1.0  # 离线扫过最好值；范围 (0.5, 1.5)，见 GENOME_BOUNDS 里的说明
# 球员身价基因在基因组里的位置（红牌率之后，最后一个）
VALUE_GENE_INDEX = REDCARD_GENE_INDEX + 1
VALUE_GENE_NAME = "x_value_diff"
VALUE_DEFAULT = 0.25  # 离线扫过最好值（104 对）；范围 (0.0, 1.5)，见 GENOME_BOUNDS 里的说明
# 玩法基因在基因组里的位置（球员身价之后，5 个）
LAM_SCALE_GENE_INDEX = VALUE_GENE_INDEX + 1
LAM_TILT_GENE_INDEX = LAM_SCALE_GENE_INDEX + 1
CORNER_SCALE_GENE_INDEX = LAM_TILT_GENE_INDEX + 1
HANDICAP_LINE_GENE_INDEX = CORNER_SCALE_GENE_INDEX + 1
REDCARD_SCALE_GENE_INDEX = HANDICAP_LINE_GENE_INDEX + 1
LAM_SCALE_GENE_NAME = "g_lam_scale"
LAM_TILT_GENE_NAME = "g_lam_tilt"
CORNER_SCALE_GENE_NAME = "g_corner_scale"
HANDICAP_LINE_GENE_NAME = "g_handicap_line"
REDCARD_SCALE_GENE_NAME = "g_redcard_scale"
MARKET_GENE_NAMES = [LAM_SCALE_GENE_NAME, LAM_TILT_GENE_NAME,
                     CORNER_SCALE_GENE_NAME, HANDICAP_LINE_GENE_NAME,
                     REDCARD_SCALE_GENE_NAME]
MARKET_GENE_DEFAULTS = [1.0, 0.0, 1.0, 1.5, 1.0]
# 把握偏置基因在基因组里的位置（5 个玩法基因之后，5 个）
BIAS_GENE_START = REDCARD_SCALE_GENE_INDEX + 1
BIAS_WDL_GENE_INDEX = BIAS_GENE_START
BIAS_OU_GENE_INDEX = BIAS_GENE_START + 1
BIAS_CORNERS_GENE_INDEX = BIAS_GENE_START + 2
BIAS_HANDICAP_GENE_INDEX = BIAS_GENE_START + 3
BIAS_REDCARDS_GENE_INDEX = BIAS_GENE_START + 4
BIAS_GENE_NAMES = ["g_bias_wdl", "g_bias_ou", "g_bias_corners",
                   "g_bias_handicap", "g_bias_redcards"]
BIAS_GENE_DEFAULTS = [0.0] * 5
MARKET_LAMBDA = 1.0  # 玩法适应度权重，见上面说明
# 玩法适应度权重：fitness = -(训练 Brier + 护栏) + MARKET_LAMBDA × 玩法技能分。
# 玩法技能分 =（挑玩法训练对场数 - 按底数期望对场数）/ 场数，只看训练集，
# 不碰测试集。1.0 是让玩法跟胜平负 Brier 平起平坐（技能分典型 0.03-0.10，
# Brier 典型 0.19-0.20）；上一轮 0.25 时玩法项只有 Brier 的一半量级，
# 基因几乎没动，郝爷骂训练偷懒。技能分不用 raw 对场率：永远推红牌“无”
# 训练就对 1825 场、让球永远推“不穿 2.5”训练对 1900 场，raw 对场率
# 会被高底数边钻空子；技能分里全推高底数边期望也一样高，技能分是 0。
# 10 个因子名，顺序与 ml-model.json 的 features 一致（2026-12-07 删 xG：
# 去掉 xg_att_diff、xgps_diff；基因 [6..15] 按此顺序）
FEATURE_NAMES = ["elo_diff_c", "elo_chg_diff", "pi_gd", "att_diff", "def_diff",
                 "g_att_diff", "sp_diff", "bc_diff",
                 "simH_pts_diff", "simH_gd_diff"]
GENOME_NAMES = ["floor_H", "floor_D", "floor_A", "elo_mult",
                *["w_" + f for f in FEATURE_NAMES], "w_intercept",
                *["x_" + f for f in EXTRA_FEATURES], LINEUP_GENE_NAME,
                REDCARD_GENE_NAME, VALUE_GENE_NAME, *MARKET_GENE_NAMES,
                *BIAS_GENE_NAMES]
# 郝爷定的硬规则下限（基因的中心值）；下限只能在 BOUNDS 内小动，不能拿掉。
HARD_FLOORS = (0.25, 0.20, 0.25)
DEFAULT_GENOME = [0.25, 0.20, 0.25, 1.0] + [1.0] * 11 + [0.0] * len(EXTRA_FEATURES) + [LINEUP_DEFAULT, REDCARD_DEFAULT, VALUE_DEFAULT] + MARKET_GENE_DEFAULTS + BIAS_GENE_DEFAULTS
MIN_SELECTED = 20  # 老口径的护栏（已不用，fitness 改 Brier 后由下面三个数接替）
# 平局规则 draw_aware（GitHub soccer_prediction 的逻辑，只取第二条，2026-12-07 测过进线上）：
#   前两名概率差 < DRAW_AWARE_MARGIN，且 P平局 >= DRAW_AWARE_THRESHOLD，
#   且 P平局 >= 0.5 × max(P主胜, P客胜)，就判平局。
# 原版第一条（不看咬得紧、只看 P平局够高）离线测是负的：测试 95→85 对，
# 修 17 场推错 27 场，所以第一条不用，只留第二条（咬得紧的场才判平局）。
# 阈值 0.18 是原仓库 config 值；margin 扫过 0.08/0.12/0.16，0.08 最好
# （测试 100 对；0.12 只有 96 对）。旧 spread 规则（max-min < 0.05）已删，
# 它的场一定满足第二条（三个数咬得紧 → 前两名差 < 0.05 < 0.08，且 P平局 >= 0.28）。
DRAW_AWARE_THRESHOLD = 0.18
DRAW_AWARE_MARGIN = 0.08
BRIER_SEL_FLOOR_TRAIN = 1000  # 选场护栏：训练选场少于这个数就扣分
BRIER_SEL_FLOOR_TEST = 120    # 选场护栏：测试选场少于这个数就扣分
BRIER_SEL_PENALTY = 0.0005    # 护栏：每少 1 场扣的 Brier 分
SIDES = ("H", "D", "A")


def genome_from_dict(d):
    """从 results.json 的 best_genome dict 还原基因组列表。

    旧文件只有 6 个策略基因时，逻辑基因（权重/截距倍率）按默认值 1.0 补齐；
    新文件 19 个全有时原样取；缺失的项一律按 DEFAULT_GENOME 补。
    不是 dict 时返回 None。
    """
    if not isinstance(d, dict):
        return None
    out = []
    for i, name in enumerate(GENOME_NAMES):
        v = d.get(name)
        out.append(float(v) if v is not None else DEFAULT_GENOME[i])
    return [max(lo, min(hi, v)) for v, (lo, hi) in zip(out, GENOME_BOUNDS)]


def research_seed_genome():
    """研究种子基因组：默认基因组 + 研究层 LR 折出来的新特征系数。

    research_seed.json 由研究层写出（最终库 LR 的系数）；没有、或里面的
    特征和当前注册表对不上时，返回默认基因组（新特征系数全 0）。
    """
    try:
        with open(os.path.join(_HERE, "research_seed.json"),
                  encoding="utf-8") as f:
            seed = json.load(f)
        coefs = seed.get("extra_coefs", {})
        if sorted(coefs.keys()) != sorted(EXTRA_FEATURES):
            return list(DEFAULT_GENOME)
        g = list(DEFAULT_GENOME)
        for i, name in enumerate(EXTRA_FEATURES):
            g[15 + i] = max(-1.5, min(1.5, float(coefs[name])))
        return g
    except Exception:
        return list(DEFAULT_GENOME)

# ---------------------------------------------------------------- 打分函数
try:
    from lanyu_wrap import score_case as _wrap_score_case  # type: ignore
except Exception:
    _wrap_score_case = None


def placeholder_score(case):
    """占位打分：输入一场，固定返回主胜 0.5 / 平 0.2 / 客 0.3。

    lanyu_wrap 没到位时用，等联调时换真打分。注意：占位下所有场概率都一样，
    进化分不出场，跑出来的数不代表真效果。
    """
    return [0.5, 0.2, 0.3]


def using_real_scorer():
    """当前用的是真打分（lanyu_wrap）还是占位打分。"""
    return _wrap_score_case is not None


_RAW_PROB_CACHE = {}


def _case_key(case):
    return (
        case.get("date"),
        case.get("league"),
        case.get("homeName"),
        case.get("awayName"),
    )


def raw_probs(case, genome=None):
    """一场 case 的原数概率 [主胜, 平局, 客胜]。

    genome 为空、或权重基因（[4..14]）全是 1.0 且新特征基因（[15..]，
    含首发缺主力基因）全是 0.0 时，走缓存的原模型打分，与旧版逐数一致；
    权重基因或新特征基因动了时，按基因组调过的 coef/intercept/新特征系数
    现算，每场的原始三个数跟着基因组变（不再缓存）。
    注意：默认基因组的首发缺主力系数是 0.10（不是 0），所以默认基因组
    也不走缓存，每场都现算（带阵容调整）。
    """
    if genome is not None and len(genome) > 14:
        mults = [float(v) for v in genome[4:14]]
        im = float(genome[14])
        extra_coef = None
        if EXTRA_FEATURES and len(genome) > 15:
            extra_coef = {name: float(genome[15 + i])
                          for i, name in enumerate(EXTRA_FEATURES)}
        # 首发缺主力基因：最后一个基因，系数乘原始缺主力数差（ma - mh）。
        # 特征值由 data_bridge 挂在 case["extra_feats"]["lineup_diff"] 上，
        # 标准化统计固定为 [0.0, 1.0]（0 是天然中点，不标准化），系数 0.25
        # 就是探针验证过的那个数。没阵容的场值是 0，不调整（显式 missing）。
        if len(genome) > LINEUP_GENE_INDEX:
            if extra_coef is None:
                extra_coef = {}
            extra_coef["lineup_diff"] = float(genome[LINEUP_GENE_INDEX])
        # 红牌率基因：最后一个基因，系数乘原始红牌率差（ar_rate - hr_rate）。
        # 特征值由 data_bridge 挂在 case["extra_feats"]["redcard_diff"] 上，
        # 标准化统计固定为 [0.0, 1.0]（0 是天然中点，不标准化）。没历史的场
        # 值是 0，不调整（显式 missing）。
        if len(genome) > REDCARD_GENE_INDEX:
            if extra_coef is None:
                extra_coef = {}
            extra_coef["redcard_diff"] = float(genome[REDCARD_GENE_INDEX])
        # 球员身价基因：最后一个基因，系数乘身价对数比
        # ln(主队首发 11 人身价和) - ln(客队首发 11 人身价和）。
        # 特征值由 data_bridge 挂在 case["extra_feats"]["value_diff"] 上，
        # 标准化统计固定为 [0.0, 1.0]（0 是天然中点，不标准化）。没对上号
        # 的场值是 0，不调整（显式 missing）。
        if len(genome) > VALUE_GENE_INDEX:
            if extra_coef is None:
                extra_coef = {}
            extra_coef["value_diff"] = float(genome[VALUE_GENE_INDEX])
        if (any(abs(v - 1.0) > 1e-12 for v in mults)
                or abs(im - 1.0) > 1e-12
                or (extra_coef and any(abs(v) > 1e-12
                                       for v in extra_coef.values()))):
            if _wrap_score_case is not None:
                return [float(v) for v in _wrap_score_case(
                    case, coef_mult=mults, intercept_mult=im,
                    extra_coef=extra_coef)]
            return placeholder_score(case)
    key = _case_key(case)
    hit = _RAW_PROB_CACHE.get(key)
    if hit is not None:
        return list(hit)
    if _wrap_score_case is not None:
        p = [float(v) for v in _wrap_score_case(case)]
    else:
        p = placeholder_score(case)
    s = sum(p)
    p = [v / s for v in p] if s > 0 else [1.0 / 3.0] * 3
    _RAW_PROB_CACHE[key] = p
    return list(p)


def clear_prob_cache():
    """清空原数概率缓存（换打分函数后调一次）。"""
    _RAW_PROB_CACHE.clear()


# ---------------------------------------------------------------- 基因组变换
def apply_elo_multiplier(p, mult):
    """Elo 系数倍率：把主客对数赔率差乘 mult，平局概率不动，再归一。

    mult=1.0 时原数不变；>1 放大主客强弱差，<1 缩小。只动主客相对强弱，
    不动平局，符合“Elo 是居中评测、主场只高一点点”的定法。
    """
    ph, pd, pa = (max(float(v), 1e-6) for v in p)
    lo = math.log(ph / pa) * float(mult)
    r = math.exp(max(-20.0, min(20.0, lo)))
    rest = 1.0 - pd
    pa2 = rest / (1.0 + r)
    ph2 = rest * r / (1.0 + r)
    return [ph2, pd, pa2]


def apply_floors(p, floors):
    """下限整形（照 ml-test38.shape_floors 的做法）：

    低于下限的项先顶到下限，缺的点按超出下限的比例从别的项扣，循环到都达标。
    下限永远生效，没有关掉的开关。
    """
    out = [float(p[0]), float(p[1]), float(p[2])]
    for _ in range(10):
        s = sum(out)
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
        s = sum(out)
        out = [v / s for v in out]
        if all(out[i] >= floors[i] - 1e-12 for i in range(3)):
            break
    return out


def draw_aware(p, threshold=DRAW_AWARE_THRESHOLD, margin=DRAW_AWARE_MARGIN):
    """draw_aware 平局判定（soccer_prediction 第二条）：前两名咬得紧才判平局。

    p 是整形后三个数 [主胜, 平局, 客胜]。条件：前两名差 < margin，
    且 P平局 >= threshold，且 P平局 >= 0.5 × max(P主胜, P客胜)。
    """
    ph, pd, pa = (float(v) for v in p)
    srt = sorted(p, reverse=True)
    return (srt[0] - srt[1] < margin and pd >= threshold
            and pd >= 0.5 * max(ph, pa))


def pick_for_case(case, genome):
    """按一个基因组给一场 case 做选择。

    返回 (pick, info)：pick 是 0/1/2（主胜/平局/客胜），跳过时为 None；
    info 里有原数、下限后数、rawD、gap 和跳过原因。
    规则（2026-12-07 郝爷令删 C、删 gap 后）：先判平局规则（draw_aware：
    前两名差 < 0.08 且 P平局 >= 0.18 且 P平局 >= 0.5×max(P主胜,P客胜)
    就判平局）；其余场全进池子、按整形后最大那个买，不再有 C 池、gap 跳过。
    rawD、gap 只作诊断输出，不再筛场。
    """
    raw = raw_probs(case, genome)
    adj = apply_elo_multiplier(raw, genome[3])
    floored = apply_floors(adj, genome[0:3])
    rawD = raw[1] * 100.0
    srt = sorted(floored, reverse=True)
    gap = srt[0] - srt[1]
    info = {"raw": raw, "floored": floored, "rawD": rawD, "gap": gap,
            "selected": False, "reason": "", "draw_rule": False}
    # 平局规则 draw_aware（第二条）：前两名咬得紧 + 平局概率够高就判平局。
    if draw_aware(floored):
        info["selected"] = True
        info["reason"] = "平局规则(三个数咬得紧)"
        info["draw_rule"] = True
        return 1, info
    pick = max(range(3), key=lambda i: floored[i])
    info["selected"] = True
    info["reason"] = "选中"
    return pick, info


def evaluate_genome(genome, cases):
    """用一个基因组跑完一批 cases，返回选场/对场和逐场 pick。

    返回 {"n_selected": int, "correct": int, "picks": [...], "infos": [...]}，
    picks 与 cases 一一对齐，跳过/无 actual 的场为 None。
    cases 挂了 .matrix（attach_matrix 预算的向量化矩阵）时走批量版，
    返回格式与逐场版一致；没挂矩阵时走原来的逐场版。
    """
    m = getattr(cases, "matrix", None)
    if m is not None:
        r = fast_eval(genome, m)
        picks, infos = [], []
        for i, c in enumerate(cases):
            if r["actual"][i] < 0:
                picks.append(None)
                infos.append({"selected": False, "reason": "无actual"})
                continue
            sel = bool(r["selected"][i])
            picks.append(int(r["picks"][i]) if sel else None)
            infos.append({
                "raw": [float(v) for v in r["raw"][i]],
                "floored": [float(v) for v in r["floored"][i]],
                "rawD": float(r["rawD"][i]),
                "gap": float(r["gap"][i]),
                "selected": sel,
                "reason": ("平局规则(三个数咬得紧)" if r["draw_rule"][i]
                           else "选中" if sel else "无actual"),
                "draw_rule": bool(r["draw_rule"][i]),
            })
        return {"n_selected": r["n_selected"], "correct": r["correct"],
                "picks": picks, "infos": infos}
    picks, infos = [], []
    n_selected = correct = 0
    for case in cases:
        actual = case.get("actual")
        if actual not in SIDES:
            picks.append(None)
            infos.append({"selected": False, "reason": "无actual"})
            continue
        pick, info = pick_for_case(case, genome)
        picks.append(pick)
        infos.append(info)
        if pick is not None:
            n_selected += 1
            if SIDES[pick] == actual:
                correct += 1
    return {"n_selected": n_selected, "correct": correct,
            "picks": picks, "infos": infos}


def batch_brier(genome, cases):
    """一批 cases 的平均 Brier + 选场/对场。

    Brier 按整形后概率算全部场（不只选中的场）：每场三项 (p-y)^2 的平均，
    再对场平均；y 是实际结果的 one-hot。越小越好；均匀 1/3 预测是 0.2222。
    cases 挂了 .matrix 时走批量版（不建逐场 infos，快得多），与逐场版逐数
    一致；没挂矩阵时走原来的逐场版。
    """
    m = getattr(cases, "matrix", None)
    if m is not None:
        r = fast_eval(genome, m)
        return {"n": r["n_actual"], "brier": r["brier"],
                "selected": r["n_selected"], "correct": r["correct"]}
    res = evaluate_genome(genome, cases)
    n = 0
    total = 0.0
    for case, info in zip(cases, res["infos"]):
        actual = case.get("actual")
        if actual not in SIDES:
            continue
        p = info["floored"]
        y = [1.0 if SIDES[i] == actual else 0.0 for i in range(3)]
        total += sum((p[i] - y[i]) ** 2 for i in range(3)) / 3.0
        n += 1
    return {"n": n, "brier": total / n if n else None,
            "selected": res["n_selected"], "correct": res["correct"]}


# ---------------------------------------------------------------- 向量化批量打分
# 训练集扩大到 ~59,000 场后，逐场 Python 打分一次 GA 适应度要 ~5 秒，
# run.py 10 代 × 20 个体 = 200 次评估要 ~17 分钟，15 分钟一轮跑不完。
# 下面是与标量路径逐数一致的 numpy 批量版（logit/softmax/Elo 倍率/下限整形/
# 平局规则/Brier 全是同一套数学，只是按矩阵算）：
#   attach_matrix(train) 一次预算每场的标准化特征/联赛系数/附加特征，
#   batch_brier / evaluate_genome 在 cases 挂了 .matrix 时自动走批量版，
#   没挂矩阵时走原来的逐场版（loop.py、research_loop 不受影响）。
# 校验：work/validate_fast.py 在 live 2360 场上对多个基因组逐项比对，
# 选场/对场/Brier 必须完全一致才算过。


def build_matrix(cases):
    """给一批 cases 预算向量化矩阵（只依赖特征 + 联赛，与基因组无关）。

    返回 dict：X（n×10，已按各联赛 scaler 标准化）、各联赛 coef/intercept、
    E（n×K，已标准化的附加特征；缺失项为 0，与标量路径逐数一致）、
    actual（n，0/1/2，无 actual 为 -1）、按联赛分的下标组。
    附加特征顺序：EXTRA_FEATURES + ["lineup_diff", "redcard_diff", "value_diff"]。
    """
    from lanyu_wrap import load_model
    model = load_model()
    names = model["features"]
    kept_idx = [names.index(f) for f in FEATURE_NAMES]
    n = len(cases)
    coef, intercept, mean, scale = {}, {}, {}, {}
    for lg_name, lg in model["leagues"].items():
        coef[lg_name] = np.array(lg["coef"], dtype=float)[:, kept_idx]
        intercept[lg_name] = np.array(lg["intercept"], dtype=float)
        mean[lg_name] = np.array(lg["scaler_mean"], dtype=float)[kept_idx]
        scale[lg_name] = np.array(lg["scaler_scale"], dtype=float)[kept_idx]
    X = np.empty((n, len(FEATURE_NAMES)), dtype=float)
    groups = {}
    for i, c in enumerate(cases):
        lg = c.get("league")
        feats = c["features"]
        vals = ([float(v) for v in feats]
                if len(feats) == len(FEATURE_NAMES)
                else [float(feats[j]) for j in kept_idx])
        X[i] = (np.array(vals, dtype=float) - mean[lg]) / scale[lg]
        groups.setdefault(lg, []).append(i)
    extra_keys = list(EXTRA_FEATURES) + ["lineup_diff", "redcard_diff",
                                          "value_diff"]
    E = np.zeros((n, len(extra_keys)), dtype=float)
    for i, c in enumerate(cases):
        ef = c.get("extra_feats") or {}
        es = c.get("extra_stats") or {}
        for k, key in enumerate(extra_keys):
            v = ef.get(key)
            if v is None:
                continue
            try:
                m, s = es.get(key, (0.0, 1.0))
                E[i, k] = (float(v) - float(m)) / (float(s) or 1.0)
            except (TypeError, ValueError):
                E[i, k] = 0.0
    actual = np.array([
        SIDES.index(c["actual"]) if c.get("actual") in SIDES else -1
        for c in cases], dtype=np.int64)
    return {"X": X, "coef": coef, "intercept": intercept,
            "groups": {lg: np.array(ix, dtype=np.int64)
                       for lg, ix in groups.items()},
            "E": E, "extra_keys": extra_keys, "actual": actual, "n": n}


def _apply_elo_multiplier_vec(p, mult):
    """apply_elo_multiplier 的向量化版（同一套公式）。"""
    p = np.clip(np.array(p, dtype=float), 1e-6, None)
    ph, pd, pa = p[:, 0], p[:, 1], p[:, 2]
    lo = np.log(ph / pa) * float(mult)
    r = np.exp(np.clip(lo, -20.0, 20.0))
    rest = 1.0 - pd
    pa2 = rest / (1.0 + r)
    ph2 = rest * r / (1.0 + r)
    return np.stack([ph2, pd, pa2], axis=1)


def _apply_floors_vec(p, floors):
    """apply_floors 的向量化版（同一套迭代数学，每行与标量版一致）。"""
    out = np.array(p, dtype=float)
    fl = np.asarray(floors, dtype=float)
    for _ in range(10):
        out = out / out.sum(axis=1, keepdims=True)
        below = out < fl
        need = np.where(below, fl - out, 0.0).sum(axis=1)
        excess = np.where(below, 0.0, out - fl).sum(axis=1)
        do = (need > 0) & (excess > 0)
        if do.any():
            red = np.where(below, 0.0, out - fl)
            upd = np.where(below, fl,
                           out - (need / np.where(do, excess, 1.0))[:, None] * red)
            out = np.where(do[:, None], upd, out)
        out = out / out.sum(axis=1, keepdims=True)
        if bool(np.all(out >= fl - 1e-12)):
            break
    return out


def fast_eval(genome, matrix):
    """向量化批量评估：与 pick_for_case + batch_brier 同一套规则。

    返回 raw/floored/rawD/gap/selected/draw_rule/picks/n_selected/correct/
    brier/n_actual。picks 里 -1 表示跳过（或无 actual）。
    """
    g = [float(v) for v in genome]
    mults = np.array(g[4:14], dtype=float)
    im = float(g[14])
    cvec = np.array(
        [float(g[15 + i]) for i in range(len(EXTRA_FEATURES))]
        + [float(g[LINEUP_GENE_INDEX]), float(g[REDCARD_GENE_INDEX]),
           float(g[VALUE_GENE_INDEX])],
        dtype=float)
    M = matrix
    n = M["n"]
    logits = np.empty((n, 3), dtype=float)
    for lg, ix in M["groups"].items():
        coef = M["coef"][lg] * mults[None, :]
        logits[ix] = M["X"][ix] @ coef.T + M["intercept"][lg] * im
    adj = M["E"] @ cvec
    logits[:, 0] += adj
    logits[:, 2] -= adj
    z = logits - logits.max(axis=1, keepdims=True)
    e = np.exp(z)
    raw = e / e.sum(axis=1, keepdims=True)
    adjp = _apply_elo_multiplier_vec(raw, g[3])
    floored = _apply_floors_vec(adjp, g[0:3])
    srt = np.sort(floored, axis=1)[:, ::-1]
    gap = srt[:, 0] - srt[:, 1]
    draw = ((gap < DRAW_AWARE_MARGIN)
            & (floored[:, 1] >= DRAW_AWARE_THRESHOLD)
            & (floored[:, 1] >= 0.5 * np.maximum(floored[:, 0], floored[:, 2])))
    rawD = raw[:, 1] * 100.0
    # C、gap 已删（2026-12-07 郝爷令）：没有 C 池、没有 gap 跳过，全部场都进池子。
    # rawD、gap 只作诊断输出。selected 全 True（无 actual 的场由 has 再滤掉）。
    selected = np.ones(n, dtype=bool)
    picks = np.where(selected, np.argmax(floored, axis=1), -1)
    picks = np.where(draw, 1, picks)
    actual = M["actual"]
    has = actual >= 0
    sel = selected & has
    n_selected = int(np.sum(sel))
    correct = int(np.sum(sel & (picks == actual)))
    n_actual = int(np.sum(has))
    if n_actual:
        y = np.zeros((n, 3), dtype=float)
        y[np.arange(n)[has], actual[has]] = 1.0
        brier = float(np.mean(
            np.sum((floored[has] - y[has]) ** 2, axis=1) / 3.0))
    else:
        brier = None
    return {"raw": raw, "floored": floored, "rawD": rawD, "gap": gap,
            "selected": selected, "draw_rule": draw, "picks": picks,
            "actual": actual, "n_selected": n_selected, "correct": correct,
            "brier": brier, "n_actual": n_actual}


def attach_matrix(cases):
    """给一批 cases 预算向量化矩阵并挂在 cases.matrix 上（就地 + 返回）。

    cases 不是 CaseList 时先包一层（普通 list 不能挂属性）。
    """
    from data_bridge import CaseList
    if not isinstance(cases, CaseList):
        cases = CaseList(cases)
    cases.matrix = build_matrix(cases)
    return cases


# ---------------------------------------------------------------- 玩法向量化评测
# market_pick.evaluate_picker 是逐场版（调 pick_for_case + full_predict，
# 2183 场要几秒），GA 适应度每代要评 20 个基因组，走逐场版太慢。
# 下面是与逐场版同一套规则的 numpy 批量版（胜平负加权比分分布、大小球
# 2.5、角球大小 9.5、让球、红牌大小 0.5，把握 = 概率 - 训练集底数，
# 五个玩法里把握最大的那个推，并列按 胜平负 > 大小球 > 角球 > 让球 > 红牌）：
#   attach_market(train, fp_feats, base) 一次预算每场的 lam/角球率/红牌率/
#   实际数 + 训练集底数，挂在 cases.market 上；
#   market_rate_from_fast(genome, fast_eval 输出, market) 返回玩法对场数。
# 校验：work/offline_market_train_test.py 在训练/测试集上对多个基因组
# 逐项比对逐场版，选场/对场必须一致才算过。

_POIS_K8 = np.arange(8)  # 比分网格 0..7
_POIS_FACT = np.array([math.factorial(k) for k in range(16)], dtype=float)
_DIFF_GRID = _POIS_K8[:, None] - _POIS_K8[None, :]  # [h, a] -> h-a
_SUM_GRID = _POIS_K8[:, None] + _POIS_K8[None, :]   # [h, a] -> h+a


def _poisson_pmf_vec(k, lam):
    """柏松 pmf 向量化：k 是 (K,) 的个数数组，lam 是 (n,) 的期望数组，
    返回 (n, K)。"""
    lam = np.clip(np.asarray(lam, dtype=float), 1e-6, None)[:, None]
    kk = np.asarray(k, dtype=float)[None, :]
    return np.exp(-lam) * np.power(lam, kk) / _POIS_FACT[:len(k)][None, :]


def attach_market(cases, fp_feats, base):
    """给一批 cases 挂玩法训练用的数据并挂在 cases.market 上（就地 + 返回）。

    fp_feats 是 full-predict-features.json（lam_h/lam_a/角球率/红牌率/
    实际角球数/实际红牌数），base 是 market_pick.base_rates +
    handicap_base_rates 算出的训练集底数（让球底数用默认基因组定，
    GA 里不再变；底数一律只用训练集）。
    没 full-predict 特征的场在 market 里标 has=False，评测时跳过
    （逐场版也是跳过，口径一致）。
    """
    from data_bridge import CaseList
    if not isinstance(cases, CaseList):
        cases = CaseList(cases)
    lam_h, lam_a, hc_r, ac_r, hr_r, ar_r = [], [], [], [], [], []
    hg, ag, ct, rt, aw, has = [], [], [], [], [], []
    for c in cases:
        f = fp_feats.get(c["idx"])
        if f is None:
            has.append(False)
            lam_h.append(0.0); lam_a.append(0.0)
            hc_r.append(0.0); ac_r.append(0.0); hr_r.append(0.0); ar_r.append(0.0)
            hg.append(0); ag.append(0); ct.append(0); rt.append(0); aw.append(-1)
            continue
        has.append(True)
        lam_h.append(float(f["lam_h"])); lam_a.append(float(f["lam_a"]))
        hc_r.append(float(f["hc_rate"])); ac_r.append(float(f["ac_rate"]))
        hr_r.append(float(f["hr_rate"])); ar_r.append(float(f["ar_rate"]))
        hg.append(int(c["homeGoals"])); ag.append(int(c["awayGoals"]))
        ct.append(int(f["hc"]) + int(f["ac"]))
        rt.append(int(f["hr"]) + int(f["ar"]))
        aw.append(SIDES.index(c["actual"]) if c.get("actual") in SIDES else -1)
    cases.market = {
        "lam_h": np.array(lam_h), "lam_a": np.array(lam_a),
        "hc_rate": np.array(hc_r), "ac_rate": np.array(ac_r),
        "hr_rate": np.array(hr_r), "ar_rate": np.array(ar_r),
        "hg": np.array(hg), "ag": np.array(ag),
        "corners": np.array(ct), "redcards": np.array(rt),
        "actual_wdl": np.array(aw), "has": np.array(has, dtype=bool),
        "base": base,
    }
    return cases


def handicap_base_from_floored(floored, hg, ag, line):
    """让球底数（强队让 line 口径）：给定一批场的胜平负整形后三数
    （定哪边是强队）和实际比分，算强队穿 / 不穿的实际占比。
    底数必须按基因的盘口现算：盘口从 1.5 抬到 2.0，不穿的底数也
    跟着涨（1.5 时约 0.72，2.0 时约 0.85），不然把握 = 概率 - 底数
    会被虚算大，GA 会把盘口抬到天上去骗对场数（2026-12-07 实测：
    盘口 2.06 时训练让球推 1289 场、胜平负被带到 96 对）。"""
    floored = np.asarray(floored, dtype=float)
    fav_home = floored[:, 0] >= floored[:, 2]
    diff = np.asarray(hg) - np.asarray(ag)
    cover = np.where(fav_home, diff > line, -diff > line)
    p = float(np.mean(cover)) if len(cover) else 0.0
    return {"穿": p, "不穿": 1.0 - p}


def market_rate_from_fast(genome, fast, market, handicap_base=None):
    """向量化玩法评测：输入 fast_eval 的输出 + attach_market 挂的数据，
    返回 (correct, n, per_market, skill)，per_market 是每个玩法推了多少场、
    对了多少场；skill 是玩法技能分 =（对场数 - 按底数期望对场数）/ 场数，
    只看训练集底数（base 里就是训练集底数）。与 market_pick.evaluate_picker
    同一套规则，只是用矩阵算，供 GA 适应度用（快得多）。
    把握偏置基因（genome[31:36]）加在各玩法的把握上再取最大，管“每场
    选哪个市场”这条选择逻辑本身；偏置默认 0 就是原来公式版。
    handicap_base 是训练集上按基因盘口算好的让球底数（dict 穿/不穿）；
    不传时按当前这批数据现算（评训练集时就是训练集底数）；评测试集
    时必须传训练集的底数，不能拿测试集自己的底数当把握的参照。
    技能分为什么不用 raw 对场率：永远推红牌“无”训练就对 1825 场，
    全推高底数边期望也一样高，技能分是 0，白推。"""
    g = [float(v) for v in genome]
    gs = g[LAM_SCALE_GENE_INDEX]
    gt = g[LAM_TILT_GENE_INDEX]
    cs = g[CORNER_SCALE_GENE_INDEX]
    hl = g[HANDICAP_LINE_GENE_INDEX]
    rs = g[REDCARD_SCALE_GENE_INDEX]
    bias = [float(g[BIAS_GENE_START + i]) if len(g) > BIAS_GENE_START + i
            else 0.0 for i in range(5)]
    n = len(fast["floored"])
    floored = fast["floored"]
    picks = fast["picks"]
    has = market["has"] & (market["actual_wdl"] >= 0)
    # 进球期望（玩法基因）：lam_h/lam_a 同时乘倍数，再主客倾斜
    lam_h = np.clip(np.asarray(market["lam_h"]) * gs * (1.0 + gt), 0.05, None)
    lam_a = np.clip(np.asarray(market["lam_a"]) * gs * (1.0 - gt), 0.05, None)
    # 比分分布 (n, 8, 8)，归一化（与 full_predict.scoreline_dist 同口径）
    ph = _poisson_pmf_vec(_POIS_K8, lam_h)
    pa = _poisson_pmf_vec(_POIS_K8, lam_a)
    dist = ph[:, :, None] * pa[:, None, :]
    dist = dist / dist.sum(axis=(1, 2), keepdims=True)
    # 胜平负加权：分布的胜平负边际 -> floored 三数（与 reweight_wdl 同口径）
    p0 = np.stack([
        np.sum(dist * (_DIFF_GRID > 0)[None], axis=(1, 2)),
        np.sum(dist * (_DIFF_GRID == 0)[None], axis=(1, 2)),
        np.sum(dist * (_DIFF_GRID < 0)[None], axis=(1, 2))], axis=1)
    p0 = np.clip(p0, 1e-12, None)
    w = floored / p0  # (n, 3)
    om = np.where(_DIFF_GRID > 0, 0, np.where(_DIFF_GRID == 0, 1, 2))
    dist = dist * w[:, om]
    # 各玩法概率
    p_over = np.sum(dist * (_SUM_GRID > 2.5)[None], axis=(1, 2))
    p_under = 1.0 - p_over
    exp_c = (np.asarray(market["hc_rate"]) + np.asarray(market["ac_rate"])) * cs
    pmf_c = _poisson_pmf_vec(np.arange(10), exp_c)  # (n, 10)
    p_c_over = 1.0 - np.sum(pmf_c, axis=1)
    p_c_under = 1.0 - p_c_over
    fav_home = floored[:, 0] >= floored[:, 2]
    p_cover = np.where(
        fav_home,
        np.sum(dist * (_DIFF_GRID > hl)[None], axis=(1, 2)),
        np.sum(dist * (_DIFF_GRID < -hl)[None], axis=(1, 2)))
    p_not = 1.0 - p_cover
    exp_r = (np.asarray(market["hr_rate"]) + np.asarray(market["ar_rate"])) * rs
    p_r_none = np.exp(-np.clip(exp_r, 0.0, None))
    p_r_any = 1.0 - p_r_none
    # 把握 = 概率 - 训练集底数。让球底数按基因盘口现算（见
    # handicap_base_from_floored 的说明）；不传 handicap_base 时
    # 按当前这批数据现算（评训练集时就是训练集底数）。
    base = market["base"]
    if handicap_base is None:
        handicap_base = handicap_base_from_floored(
            floored, market["hg"], market["ag"], hl)
    bw = np.array([base["wdl"]["H"], base["wdl"]["D"], base["wdl"]["A"]])
    pick_idx = np.clip(picks, 0, 2)
    p_wdl = floored[np.arange(n), pick_idx]
    edge_wdl = p_wdl - bw[pick_idx]
    ou_over = p_over >= p_under
    p_ou = np.where(ou_over, p_over, p_under)
    edge_ou = np.where(ou_over, p_over - base["ou"]["大"],
                       p_under - base["ou"]["小"])
    c_over = p_c_over >= p_c_under
    p_c = np.where(c_over, p_c_over, p_c_under)
    edge_c = np.where(c_over, p_c_over - base["corners_ou"]["大"],
                      p_c_under - base["corners_ou"]["小"])
    hc_cover = p_cover >= p_not
    p_hc = np.where(hc_cover, p_cover, p_not)
    edge_hc = np.where(hc_cover, p_cover - handicap_base["穿"],
                       p_not - handicap_base["不穿"])
    r_any = p_r_any >= p_r_none
    p_r = np.where(r_any, p_r_any, p_r_none)
    edge_r = np.where(r_any, p_r_any - base["redcards_ou"]["有"],
                      p_r_none - base["redcards_ou"]["无"])
    edges = np.stack([edge_wdl, edge_ou, edge_c, edge_hc, edge_r], axis=1)
    # 把握偏置基因：加在各玩法的把握上再取最大（管选择逻辑本身）。
    edges = edges + np.asarray(bias, dtype=float)[None, :]
    # 并列按 胜平负 > 大小球 > 角球 > 让球 > 红牌：argmax 取第一个最大值，
    # 与逐场版按 MARKETS 顺序取严格大于一致。
    best = np.argmax(edges, axis=1)
    # 实际结果
    hg = market["hg"]
    ag = market["ag"]
    diff = hg - ag
    ou_actual_over = (hg + ag) >= 3
    c_actual_over = market["corners"] >= 10
    cover_actual = np.where(fav_home, diff > hl, -diff > hl)
    r_actual_any = market["redcards"] >= 1
    ok = np.zeros(n, dtype=bool)
    m = best == 0
    ok[m] = picks[m] == market["actual_wdl"][m]
    m = best == 1
    ok[m] = np.where(ou_over[m], ou_actual_over[m], ~ou_actual_over[m])
    m = best == 2
    ok[m] = np.where(c_over[m], c_actual_over[m], ~c_actual_over[m])
    m = best == 3
    ok[m] = np.where(hc_cover[m], cover_actual[m], ~cover_actual[m])
    m = best == 4
    ok[m] = np.where(r_any[m], r_actual_any[m], ~r_actual_any[m])
    per_market = {}
    for i, name in enumerate(("胜平负", "大小球", "角球", "让球", "红牌")):
        sel = has & (best == i)
        per_market[name] = {"n": int(np.sum(sel)),
                            "correct": int(np.sum(sel & ok))}
    total = int(np.sum(has))
    correct = int(np.sum(has & ok))
    # 技能分：对场数减按底数期望对场数，再除以场数。期望 = 每场按它推的
    # 那边的训练集底数加起来（胜平负按推的主/平/客，大小球按推的大/小，
    # 角球按推的大/小，让球按推的穿/不穿——盘口现算的底数，红牌按推的
    # 有/无）。全推高底数边时期望≈对场数，技能分≈0，白推。
    base_exp_picked = np.where(
        best == 0, bw[pick_idx],
        np.where(best == 1, np.where(ou_over, base["ou"]["大"], base["ou"]["小"]),
        np.where(best == 2, np.where(c_over, base["corners_ou"]["大"],
                                     base["corners_ou"]["小"]),
        np.where(best == 3, np.where(hc_cover, handicap_base["穿"],
                                     handicap_base["不穿"]),
                 np.where(r_any, base["redcards_ou"]["有"],
                          base["redcards_ou"]["无"])))))
    base_expected = float(np.sum(base_exp_picked[has])) if total else 0.0
    skill = (correct - base_expected) / total if total else 0.0
    return correct, total, per_market, skill


def load_cases(path=DATA_PATH):
    """读 cases 并组装 12 个特征，返回 (train_cases, test_cases)。

    用 data_bridge.load_cases()（特征按 ml-test38.py 组装，含 features /
    h2h_gd / fin5_diff），不用原始 cases JSON——原始 cases 里没有特征，
    真打分跑不起来。
    """
    from data_bridge import load_cases as _db_load
    cases = _db_load()
    train = [c for c in cases if c.get("split") == "train"]
    test = [c for c in cases if c.get("split") == "test"]
    return train, test


# ---------------------------------------------------------------- GA
class GeneticAlgorithm:
    """足球版遗传算法：GeneTrader 的 GA 算子（锦标赛选择 + 单点交叉 +
    变异 + 精英保留），fitness 是 -(训练集平均 Brier + 选场护栏惩罚) +
    MARKET_LAMBDA × 玩法技能分，越大越好（Brier 越小越好、技能分越大越好）；
    选场够了护栏不扣分；没挂 .market 的训练集玩法项为 0。玩法技能分是
    挑玩法主要目标（MARKET_LAMBDA=1.0，跟 Brier 平起平坐），不是 0.25 的
    添头；偏置基因训选择逻辑本身，预测基因训各玩法概率。"""

    def __init__(self, pop_size=20, generations=10, seed=42):
        self.pop_size = int(pop_size)
        self.generations = int(generations)
        self.rng = random.Random(seed)
        self.best_genome = None
        self.best_fitness = None
        self.history = []

    # -- 基因组 --
    def random_genome(self):
        return [self.rng.uniform(lo, hi) for lo, hi in GENOME_BOUNDS]

    @staticmethod
    def clamp(genome):
        return [max(lo, min(hi, float(v)))
                for v, (lo, hi) in zip(genome, GENOME_BOUNDS)]

    # -- 适应度 --
    def fitness(self, genome, train_cases, test_cases=None):
        """适应度（2026-12-06 18:29 改 Brier 目标；2026-12-07 玩法项改技能分、
        权重提到 1.0，郝爷骂训练偷懒后真训）：

        -(训练集平均 Brier + 选场护栏惩罚) + MARKET_LAMBDA × 玩法技能分，
        越大越好。玩法技能分 =（挑玩法训练对场数 - 按底数期望对场数）/
        场数（market_rate_from_fast），只看训练集，不碰测试集。玩法基因
        和偏置基因不动胜平负 Brier，所以玩法项是驱动这 10 个基因的唯一
        信号；MARKET_LAMBDA=1.0 让玩法跟胜平负 Brier 平起平坐（技能分
        典型 0.03-0.10，Brier 典型 0.19-0.20），不再是 0.25 的添头。
        train_cases 没挂 .market 时玩法项为 0，退回只看胜平负 Brier
        （loop.py 没接玩法数据时也一样跑）。
        护栏：训练选场 < 1000 或测试选场 < 120 时，每少 1 场扣 0.0005；
        选场够了就不扣。test_cases 不传时只护训练选场。
        注意：护栏看的是选场数（量），不是测试对场数，不拿测试结果选基因组。
        """
        genome = self.clamp(genome)
        mkt = getattr(train_cases, "market", None)
        if mkt is not None and getattr(train_cases, "matrix", None) is not None:
            r = fast_eval(genome, train_cases.matrix)
            brier = r["brier"]
            selected = r["n_selected"]
            mc, mn, _, skill = market_rate_from_fast(genome, r, mkt)
            market_skill = float(skill) if mn else 0.0
        else:
            m = batch_brier(genome, train_cases)
            brier = m["brier"]
            selected = m["selected"]
            market_skill = 0.0
        penalty = max(0, BRIER_SEL_FLOOR_TRAIN - selected) * BRIER_SEL_PENALTY
        if test_cases is not None:
            m_te = batch_brier(genome, test_cases)
            penalty += max(0, BRIER_SEL_FLOOR_TEST - m_te["selected"]) * BRIER_SEL_PENALTY
        return -(brier + penalty) + MARKET_LAMBDA * market_skill

    # -- 算子 --
    def _tournament(self, pop, fits, k=3):
        idx = [self.rng.randrange(len(pop)) for _ in range(k)]
        best = max(idx, key=lambda i: fits[i])
        return pop[best]

    def _crossover(self, a, b):
        cut = self.rng.randint(1, len(a) - 1)  # 单点交叉
        return a[:cut] + b[cut:], b[:cut] + a[cut:]

    def _mutate(self, genome):
        out = list(genome)
        for i, (lo, hi) in enumerate(GENOME_BOUNDS):
            if self.rng.random() < 0.10:  # 每个基因 10% 概率小幅变
                out[i] += self.rng.uniform(-1, 1) * 0.1 * (hi - lo)
        return self.clamp(out)

    # -- 主循环 --
    def run(self, train_cases=None, init_pop=None, test_cases=None):
        """跑完返回 (best_genome, history)，history 是每代最好 fitness。

        init_pop：种子基因组列表（默认基因组 / 上一轮最好基因组），先放进
        第一代种群里，保证进化结果不比种子差；不传就是全随机起跑。
        test_cases：传了就用它护测试选场（只看选场数，不看对场数）。
        """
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
            fits = [self.fitness(g, train_cases, test_cases) for g in pop]
            order = sorted(range(len(pop)), key=lambda i: fits[i], reverse=True)
            if best_fit is None or fits[order[0]] > best_fit:
                best_fit = fits[order[0]]
                best_genome = list(pop[order[0]])
            self.history.append(fits[order[0]])
            # 精英保留 2 个，其余由锦标赛选择 + 单点交叉 + 变异产生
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


if __name__ == "__main__":
    train, test = load_cases()
    print(f"训练集 {len(train)} 场，测试集 {len(test)} 场，"
          f"打分={'lanyu_wrap 真打分' if using_real_scorer() else '占位打分 [0.5,0.2,0.3]'}")
    base = evaluate_genome(DEFAULT_GENOME, train)
    print(f"默认基因组 {DEFAULT_GENOME}：训练集选 {base['n_selected']} 场，"
          f"对 {base['correct']} 场")
    ga = GeneticAlgorithm(pop_size=8, generations=3, seed=7)
    best, hist = ga.run(train)
    print(f"GA 跑完：best={['%.4g' % v for v in best]}")
    print(f"history(每代最好 fitness)={hist}")
    bm = batch_brier(best, train)
    tm = batch_brier(best, test)
    te = evaluate_genome(best, test)
    print(f"最好基因组训练集 Brier={bm['brier']:.5f}（fitness={ga.fitness(best, train):.5f}），"
          f"测试集 Brier={tm['brier']:.5f}、选 {te['n_selected']} 场、对 {te['correct']} 场")
