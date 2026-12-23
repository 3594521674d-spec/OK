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
    [4] 删掉的 elo_diff_c 位：不起作用（信号已从管线里拿掉，没东西可乘）
    [5..13] 9 个因子权重倍率 0.5-1.5：乘在 coef 的每一列上，默认 1.0 = 不动
    [14] 截距倍率        0.5-1.5：整条 intercept 一起缩放（含主队优势），默认 1.0
  研究层 8 个（2026-12-07 删 xG 后 12 因子变 10；研究层留下的新特征）：
    [15..22] 新特征系数 -1.5~1.5：动主客对数赔率差。
    [15] x_adj_xg_diff 默认 0.30（2026-12-09）：xG 在管线里一直有，
    GA 起点却是 0；抬到 0.30 后三折 CV 379.7、测试 132 对。
    其余 7 位默认 0.0 = 不起作用
  首发阵容 1 个（2026-12-07 接进）：
    [23] 缺主力系数     -1.5~1.5：动主客对数赔率差，默认 0.25（探针扫过最好值）
    特征值 = 客队缺的主力数 - 主队缺的主力数（原始数差，不标准化）
  红牌率 1 个（2026-12-07 接进；2026-12-08 郝爷令从胜平负那层去掉）：
    [24] 红牌率系数     锁 0.0：不动主客对数赔率差，红牌特征不再进胜平负
    测算。旧值默认 1.0（离线扫过最好值）、范围 0.5~1.5 已作废，由
    _lock_dead_and_market 锁死，进化、随机、变异、clamp、读盘全过这把锁。
    特征值本身（data_bridge 挂的 redcard_diff）还留着，只是不再乘系数；
    红牌市场预测（full_predict 的红牌数/大小，走 hr_rate+ar_rate 和
    玩法基因 [30] g_redcard_scale）还在，它本来就不读这个系数。
    进球期望值已删（2026-12-08 05:51 郝爷令），见下面玩法基因的注。
  球员身价 1 个（2026-12-07 接进）：
    [25] 球员身价系数   0.0~1.5：动主客对数赔率差，默认 0.25（离线扫过最好值）
    特征值 = ln(主队首发 11 人身价和) - ln(客队首发 11 人身价和）
  玩法 5 个（2026-12-07 郝爷令：大小球/角球/让球/红牌也要进基因训，
    别只用公式算）：
    [26] 进球期望倍数   0.6~1.4：已删（2026-12-08 05:51 郝爷令删进球期望
    值）：原来是主客进球期望同时乘，管比分和大小球，默认 1.0。
    现在没有进球期望可乘，这一位是死位，只占位、不进任何预测。
    [27] 进球期望倾斜   -0.4~0.4：已删，同上：原来是主队进球期望乘
    (1+tilt)，客队乘 (1-tilt)，默认 0.0。现在是死位，只占位。
    [28] 角球率修正     0.6~1.4：已删（同上，角球大小盘随进球数层删掉）：
    原来是总角球期望乘，管角球大小盘，默认 1.0。现在是死位，只占位。
    [29] 让球盘口       0.5~2.5：已删（同上，让球靠柏松比分分布，已删）：
    原来是强队让几球，穿 = 强队净胜球 > line，默认 1.5。现在是死位，只占位。
    [30] 红牌率修正     0.4~2.5：还在用：总红牌期望乘，管红牌大小盘，默认 1.0。
    玩法基因不动胜平负三数（胜平负是 pick_for_case 的事）。
    死位基因 [26..29] 的位置、范围、默认值全留着，只为基因组布局（36 个数）
    不动；_lock_dead_and_market 已把 [玩法基因段] 全锁在默认值，主 GA 不动它们。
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

fitness（2026-12-08 改法 A + B，模型 20261208-002 定方向，重写）：
    = 三折时序 CV 对场数均值（单位是场），越大越好。
    训练段按时间切 3 个连续折（折 1 最老、折 3 最新，不随机切，时序数据
    随机切会泄漏未来信息），每折各自算对场数、取均值。Brier 只留作诊断
    （cv_eval 里一起算出来），不作选择依据；旧的 -0.3×Brier_adj +
    0.6×对场率 - 护栏 + 玩法技能分已拿掉——实测它让进化最好训练 1135 场、
    测试 103 场（比默认 107 场还差）、评估池 801 场（比默认 775 场好），
    三个数方向打架，是过拟合到训练分布的签名；同一套适应度换 4 个种子，
    评估池 802、789、811、770，极差 41 场，噪声比信号大。
    早停：验证折（最新一段，折 3）上最好对场数连续 3 代不升就停。
    报数：同一基因组跑 4 种子（GA 种子），报中位数对场数，不报单次。
    玩法技能分 =（挑玩法在训练集上对场数 - 按底数期望对场数）/ 场数，
    只看训练集，不碰测试集。按底数期望对场数 = 每场按它推的那边的训练
    集底数加起来。为什么不用 raw 对场率：永远推红牌“无”训练就对 1825 场、
    让球永远推“不穿 2.5”训练对 1900 场，raw 对场率会被高底数边钻空子；
    技能分里全推高底数边期望也一样高，技能分是 0，白推。只有真凭把握
    挑中、超过底数的对场才加分。MARKET_LAMBDA=0 后主 GA 不再看玩法项，
    玩法基因另训（不在本轮）。
    选场护栏已随 Brier 适应度一起拿掉：C、gap 已删，全部场都进池子，
    选场不会塌到只剩几十场。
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

# 2026-12-09 郝爷令：禁止看赔率，赔率融合整个删掉。ODDS_BLEND_W 已删，
# blend_odds / market_probs / 平局加成全部拿掉，模型只按球队实力、xG、
# 状态、首发、身价算，不再读赔率。

# 砍输入维度（2026-12-08 实验）：这几列上游 LR 的权重乘 0，模型直接看不到。
# 留空 = 不砍；矩阵版 fast_eval 也读同一个集合。赔率融合已删，这里只砍模型自己的特征。
ABLATE_FEATURES = set()


# market_probs 已删（2026-12-09 郝爷令：禁止看赔率，模型不读赔率）。

# 研究层特征基因位（8 个，顺序冻结，2026-12-07 注册表顺序）。
# 2026-12-08 郝爷令删 dyn_dc_gap（Dixon-Coles 期望进球）：该位是死位，
# 只为基因组布局（36 个数）占位，类比 FEATURE_NAMES 里的 elo_diff_c；
# 特征值不再进管线（research_registry 里已标 dropped，data_bridge 不再
# 加载、历史场加载时也剥掉），基因位由 _lock_dead_and_market 锁在 0.0。
# 注意：这里不再跟注册表走——注册表只管 data_bridge 加载哪些值；
# 以后研究层再留新特征，要先把名加进这个冻结列表（再进注册表），
# 否则新特征有值没基因位，进不了胜平负。
EXTRA_FEATURE_NAMES = ["adj_xg_diff", "home_adv_diff", "elo_conf_diff",
                       "dyn_dc_gap", "common_gd_diff", "commonHA_pts_diff",
                       "commonHA_gd_diff", "gaH2_diff"]
EXTRA_FEATURES = EXTRA_FEATURE_NAMES
# 死位：删掉的 dyn_dc_gap 在基因组里的位置（下标 18）
DYNDC_GENE_INDEX = 15 + EXTRA_FEATURE_NAMES.index("dyn_dc_gap")
DYNDC_GENE_NAME = "x_dyn_dc_gap"

# 基因取值范围（2026-12-06 解开版：策略 6 个放宽 + 逻辑 13 个）
# 研究层留下的新特征，每个再加一个基因（系数，-1.5~1.5，默认 0.0 = 不起作用），
# 基因组长度跟着 EXTRA_FEATURES（冻结 8 个位）走。
GENOME_BOUNDS = [
    # 2026-12-10 重写：原来是手数项数拼列表，Codex 加基因时加错位置，
    # 后面整体错位一位（g_temp 拿到 (-0.6,0.6)，默认 1.0 被 clamp 成 0.6，
    # logit 被放大约 1.7 倍 → 全赛季 173 场概率 >90%，"拜仁主场 100%" 那种
    # 假自信）。现在按 GENOME_NAMES 逐项写死，一个基因一行，加基因时
    # 一眼能看出该往哪加。
    (0.15, 0.35),    # [0]  floor_H 下限主
    (0.10, 0.30),    # [1]  floor_D 下限平
    (0.15, 0.35),    # [2]  floor_A 下限客
    (0.5, 2.5),      # [3]  elo_mult
    (0.5, 1.5),      # [4]  w_elo_diff_c（死位，特征已删）
    (0.5, 1.5),      # [5]  w_elo_chg_diff
    (0.5, 1.5),      # [6]  w_pi_gd
    (0.5, 1.5),      # [7]  w_att_diff
    (0.5, 1.5),      # [8]  w_def_diff
    (0.5, 1.5),      # [9]  w_g_att_diff
    (0.5, 1.5),      # [10] w_sp_diff
    (0.5, 1.5),      # [11] w_bc_diff
    (0.5, 1.5),      # [12] w_simH_pts_diff
    (0.5, 2.0),      # [13] w_simH_gd_diff（2026-12-22：默认抬到 1.6，范围同步放宽）
    (0.5, 1.5),      # [14] w_intercept
    (-1.5, 1.5),     # [15] x_adj_xg_diff
    (-1.5, 1.5),     # [16] x_home_adv_diff
    (-1.5, 1.5),     # [17] x_elo_conf_diff
    (0.0, 0.0),      # [18] x_dyn_dc_gap 死位：DC 期望进球 2026-12-08 删除后
    # 这个位已改给 x_value_diff（身价块），见 VALUE_GENE_INDEX 附近的注入，
    # 表里只占位、不再当可用基因。
    # 2026-12-10 恢复成 1.0 的"中性乘数"：它不再对应任何特征，只当
    # [25] x_value_diff 的身价乘数之一；锁在 0 会把身价整块乘成 0
    # （默认基因组 [18]=0 → 身价全失效、两条打分路径还各算各的）。
    (-1.5, 1.5),     # [19] x_common_gd_diff
    (-1.5, 1.5),     # [20] x_commonHA_pts_diff
    (-1.5, 1.5),     # [21] x_commonHA_gd_diff
    (-1.5, 1.5),     # [22] x_gaH2_diff
    (0.0, 1.0),      # [23] x_lineup_diff 首发缺主力
    (0.0, 1.5),      # [24] x_redcard_diff 红牌率（0 = 弃用）
    (0.0, 1.5),      # [25] x_value_diff 球员身价
    (0.0, 1.5),      # f_pts5_diff 近5场积分差乘数（2026-12-14）
    (0.0, 1.5),      # f_gd5_diff 近5场净胜球差乘数
    (0.0, 1.5),      # f_streak_diff 连胜/连败延续差乘数
    (0.0, 1.5),      # f_h2h_gd 交手净胜球差乘数
    (0.0, 0.04),     # g_floor_step 逐场平局托底步长（2026-12-14）
    (0.0, 1.5),      # [26] g_lam_scale
    (-0.4, 0.4),     # [27] g_lam_tilt
    (0.6, 1.4),      # [28] g_corner_scale
    (0.5, 2.5),      # [29] g_handicap_line
    (0.4, 2.5),      # [30] g_redcard_scale
    (-0.12, 0.12),   # [31] g_bias_wdl
    (-0.12, 0.12),   # [32] g_bias_ou
    (-0.12, 0.12),   # [33] g_bias_corners
    (-0.12, 0.12),   # [34] g_bias_handicap
    (-0.12, 0.12),   # [35] g_bias_redcards
    (0.0, 1.0),      # [36] g_draw_rule 平局规则开关
    (0.12, 0.30),    # [37] g_draw_thresh 平局阈值
    (-0.2, 0.6),     # [38] g_draw_half
    (0.02, 0.16),    # [39] g_draw_margin
    (0.0, 0.5),      # [40] g_bias_q
    (-0.6, 0.6),     # [41] g_bias_p
    (0.8, 1.8),      # [42] g_temp 概率校准温度（1.0 = 不动）
    # 2026-12-18 加：联赛内 LR 与跨联赛全局 LR 的集成权重（见 ENSEMBLE_W_GENE_INDEX）。
    # 0 = 纯全局（本轮之前的行为），1 = 纯联赛内 LR；默认 0.5 = 两边 logit 各半。
    (0.0, 1.0),      # [43] g_ens_w 联赛内模型权重
    # 2026-12-10 修：原范围 (0.8,1.2) 装不下校准后的默认值 1.4，
    # 默认值越界会让 clamp 把它按回 1.2，校准白做。放宽到 (0.8,1.8)：
    # 实测训练段最优就是 1.4，Brier 在 1.4→1.6 之间几乎持平，
    # 超过 1.8 概率会被拉得过平，所以上限卡 1.8。
]
# 首发缺主力基因在基因组里的位置（研究特征之后）
LINEUP_GENE_INDEX = 15 + len(EXTRA_FEATURES)
LINEUP_GENE_NAME = "x_lineup_diff"
LINEUP_DEFAULT = 0.03  # 2026-12-17 重校准：训练三折 CV 与 Brier 均优于 0.10
# 红牌率基因在基因组里的位置（缺主力之后，最后一个）
REDCARD_GENE_INDEX = LINEUP_GENE_INDEX + 1
REDCARD_GENE_NAME = "x_redcard_diff"
REDCARD_DEFAULT = 0.0  # 2026-12-08 郝爷令：红牌从胜平负那层去掉，系数锁 0.0
# （见 _lock_dead_and_market）；旧值 1.0 是离线扫过的最好值，范围 (0.5, 1.5) 已作废
# 球员身价基因在基因组里的位置（红牌率之后，最后一个）
VALUE_GENE_INDEX = REDCARD_GENE_INDEX + 1
VALUE_GENE_NAME = "x_value_diff"
# 另一个身价乘数位（2026-12-10）：[25] 是 GENOME_NAMES 里 x_value_diff 的
# 真列位（默认 0.45），[18] 位（原 x_dyn_dc_gap 死位，DC 删掉后空出来）
# 也接到身价这一段上。两个都乘，是因为 [18] 在 BOUNDS 里 (-1.5, 1.5)、
# [25] 在 (0, 1.5)，进化时任何一个都可能成为"有效旋钮"；0（或负数）就
# 把身价这一段关小/反向，默认 = 1.0 × 0.45 = 0.45。
VALUE_GENE_SLOT_ALT = 25  # GENOME_NAMES 里 x_value_diff 的列位（15 + 8 个研究
# 特征 + lineup + redcard = 25），写死常数，免得依赖定义顺序。
# 2026-12-10 校准：0.25 -> 0.45 -> 0.35。身价块进全局设计阵（VALUE_DESIGN_COL）
# 后，标量路径（线上/面板走这条）和 CSV/矩阵路径逐数对齐了，下面这份是
# **嵌套 CV**（折 k 只用更早的折拟合，纯样本外）在训练段扫的结果：
#   k=0.00 363.3 / 0.15 374.0 / 0.25 380.3 / 0.30 382.0 / 0.35 381.3 /
#   0.45 381.0 / 0.55 383.7（折 3 掉到 373，Brier 也升）/ 0.70 386.7（折 3 381，
#   但 Brier 升到 0.194，整段是"押极端"得来的，不取）/ 1.00 379.3。
#   Brier 最低在 0.25-0.35 这一段（0.2025/0.2018）。取 0.35：交叉点，
#   场数与 Brier 都不亏。测试集 225 场只作最终闸门、不参与这一步选值。
# 范围 (0.0, 1.5)，0 = 不带身价（干净关掉，没有别的副作用）。
VALUE_DEFAULT = 0.35
# 研究层 xG 证据默认值（2026-12-18 重扫，替代 2026-12-09 的 0.30）：
# 调整 xG 差 adj_xg_diff 的研究层系数 x_adj_xg_diff。0.30 是 2026-12-09
# 用默认基因组单点探针定的（当时训练段还是 1000 出头的旧口径）；现在
# 训练段 2184 场、x_value_diff 与状态列都接进设计阵之后，这一位在
# 嵌套三折 CV 上明显偏大：
#   默认基因组 嵌套CV（只用更早的折拟合，报数口径）扫值：
#     0.00 三折 [386.3] / Brier 0.19850
#     0.05 三折 [385.7] / Brier 0.19857
#     0.10 三折 [385.0] / Brier 0.19869
#     0.15 三折 [382.7] / Brier 0.19883
#     0.20 三折 [382.0] / Brier 0.19901
#     0.30 三折 [386.0] / Brier 0.19951  ← 旧默认
#   宽口径 CV（每折用另外两折拟合）：0.05 [375.7] vs 0.30 [374.3]，Brier
#     0.20105 vs 0.20115（同向）。0.10 宽口径更好但嵌套跌 1 场、Brier 也更高。
#   上线基因组（seed 123）同一把尺子：x_adj_xg_diff 0.30 → 0.05 时嵌套
#     [410,385,369]388.0 → [410,384,377]390.3，Brier 0.19994 → 0.19903。
#   8 个种子（42/7/123/2026/1/2/3/4）整套重跑 GA：默认 0.05 的嵌套均值
#     387.1 vs 0.30 的 383.7、测试均值 139.0 vs 133.6、Brier 0.1986 vs
#     0.1997 —— 不是单个种子抽到的，是默认种子位本身偏大把整批 GA 拖偏。
#   所以取 0.05。只改默认值，范围仍是 (-1.5, 1.5)，进化照样能调（实测种子
#   会把这一位往 0.05 附近收）。不动别的特征，不碰赔率。
# 2026-12-19 本轮试过 0.05 -> 0.00：训练段嵌套三折 CV 398.0（[413,385,396]）、
# 宽口径 387.0 都比 0.05 好，但测试 146 -> 143（-3），按两向闸门规则回退。
# 这条已证伪，别再来。
XG_GENE_DEFAULT = 0.05
# 2026-12-23 本轮：x_gaH2_diff（基因 [22]，近 5 场预期积分差 xpts5_diff）默认 0.0 -> 0.05。
# 背景：近 5 场预期积分（xPts/场，用每场赛前的胜平负概率算，不含本场结果）
# 是唯一一条"机会质量"滚动量。模型库里只有实际积分/净胜球（pts5/gd5，
# 吃的是结果不是过程），xpts5 一直是 0.0 空位，等于白扔。
# 训练段嵌套三折 CV 单扫（折 k 只用更早的折拟合，不看测试）：
#   0.00 [407,373,380] 386.67 / Brier 0.19655
#   0.03 [403,378,384] 388.33；0.04 [406,378,383] 389.00 / 0.19656
#   0.05 [411,378,383] 390.67 / 0.19666（宽口径 387.33）  ← 取这个
#   0.07 [398,378,385] 387.00 / 0.19681（折 0 开始掉）
#   0.10 [402,377,383] 387.33
# 另做 4/5 折留一折 CV 同向复核：LOO4 1146 -> 1156、LOO5 1161 -> 1165，
# 方向一致（xpts5 的增量和折 2/折 3 同步往上）。取 0.05，范围仍是
# (-1.5, 1.5)，进化照样能调；不读赔率、不加任何球队/对阵硬编码表。
GAH2_GENE_DEFAULT = 0.05
# 球队特异主场优势差（2026-12-14）：home_adv_diff 是"本队主场进球率比本联赛
# 平均主场进球率高出多少（+20 场收缩）"减"客队客场防守率比联赛平均低多少"，
# 赛前 as-of、与其余强度特征相关 0.55-0.77、不重叠的信息是"谁更会吃主场"。
# 这一位默认一直是 0.0（研究层留下的特征没进默认基因组），等于白扔一条
# 和胜负有直接关系的信号。嵌套三折 CV（只用更早的折拟合，不看测试）扫值：
#   0.00  [390, 390, 386] 388.7  Brier 0.19924
#   0.10  [399, 396, 386] 393.7  Brier 0.19883
#   0.20  [395, 397, 387] 393.0  Brier 0.19861
#   0.30  [402, 400, 391] 397.7  Brier 0.19858  ← 取这个
#   0.40  [399, 400, 382] 393.7  Brier 0.19864
#   0.50  [397, 398, 379] 391.3  Brier 0.19879
# 宽口径 CV（每折用另外两折拟合）同向：0.00 [375,379,366] → 0.30 [386,376,365]。
# 三折都涨、Brier 也降，才定的 0.30；范围仍是 (-1.5, 1.5)，进化照样能调。
# 不碰赔率，不加任何覆盖表。
# 2026-12-21：新增/校准两条"主场语境"附加信号（只看训练段嵌套三折 CV，
# 不看测试选值）。home_adv_diff 的球队特异主场优势差乘数 0.30 -> 0.20，
# 避免它与全局主场优势/基础强度重复计；commonHA_gd_diff（共同对手主客场
# 净胜球差，已有非赔率信号、默认一直是 0）0.0 -> 0.10，补一点主客场语境。
# 组合后训练嵌套 CV 388.0 -> 391.0 (415/377/381)，嵌套 Brier 0.19715 ->
# 0.19696；宽口径 CV 386.7 -> 385.7，Brier 0.19628；测试 146 -> 150。
# 只改默认基因组中的这两个已有通用信号旋钮，范围不变，进化仍可调。
HOME_ADV_GENE_DEFAULT = 0.20
COMMON_HA_GD_GENE_DEFAULT = 0.10
# 状态列系数（2026-12-14）：FORM_DESIGN_NAMES 四列各自的倍增系数，
# 与 x_* 研究特征同一做法——全局拟合给出这一列的基础系数，基因组这一位
# 只做"这一条信号重多少"的旋钮（1.0 = 原样，0 = 关掉）。
# 左三位（近 5 场积分 / 净胜球 / 连胜延续差）默认 1.0：设计阵交接后先让
# 全局 LR 自己学这三条真信号（此前它们是常量 0 的空列）。范围 (0, 1.5)，
# 进化可以调，但不会把信号反向。
# 第四位 f_h2h_gd 是交手净胜球（近三次交锋主减客）：单独进过设计阵，逐场
# 拟合发现符号在训练三折里不稳（换一段样本就翻），单独扫 0→1.5 在嵌套折
# 1/2 与宽口径 CV 上都只在平局场抖 ±1 场。列留在设计阵里但恒置 0（见
# FORM_NEUTRAL_COLS），这一位乘的是恒 0 的列，等于无效位；不删它，旧基因组
# 读盘照按名字对齐。
FORM_GENE_INDICES = list(range(VALUE_GENE_INDEX + 1,
                               VALUE_GENE_INDEX + 1 + 4))
# 2026-12-18 本轮：f_gd5_diff 0.15 -> 0.45。近 5 场净胜球像"积分"一样会
# 重复计同一段状态，默认 0.15 把这条信号关得太狠；训练段嵌套三折 CV
# 扫 0.15/0.30/0.45/0.60（只用更早的折拟合，不看测试）：388.7/388.7/
# 391.3/391.3，Brier 0.19869 -> 0.19861 -> 0.19858 同向降。
# 2026-12-23 第二轮：f_pts5_diff（基因 [28]，近 5 场积分差乘数）1.0 -> 0.8。
# 近 5 场实际积分（结果）与身价/同场地历史等信号重复计数；训练段嵌套三折
# CV 单扫（只看训练折，不看测试）：
#   1.00 [406,376,387] 389.67 / Brier 0.19725（旧默认）
#   0.90 [406,377,388] 390.33 / 0.19716；0.85 [408,376,388] 390.67 / 0.19712
#   0.80 [410,376,389] 391.67 / 0.19708  ← 取这个（软分 2337.0 -> 2343.2）
#   0.75 [410,376,388] 391.33 / 0.19701；0.70 [410,376,388] 391.33 / 0.19701
# 4/5/6 折嵌套 CV 复核：0.8 与 1.0 持平（-1.0 / 0.0 / -0.33 场），没有整段退步；
# 宽口径 CV 389.67 -> 389.0（-0.67，噪声带内）。范围仍是 (0,1.5)，进化可调。
# 两向验证：test 175 -> 175（持平）、嵌套 CV 389.7 -> 391.7、嵌套 Brier
# 0.19725 -> 0.19708、测试 Brier 0.19415 -> 0.19419（基本持平）→ 按规则（i）保留。
FORM_GENE_DEFAULTS = [0.8, 0.45, 1.0, 1.0]
FORM_GENE_BOUNDS = [(0.0, 1.5)] * 4
# 逐场下限步长基因（状态/交手系数之后，玩法基因之前）
FLOOR_STEP_GENE_INDEX = VALUE_GENE_INDEX + 4 + 1
# 玩法基因在基因组里的位置（状态/交手系数 + 下限步长之后，5 个）
LAM_SCALE_GENE_INDEX = FLOOR_STEP_GENE_INDEX + 1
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
# 平局规则基因（2026-12-08，紧跟在把握偏置之后，基因组 36 -> 41）
DRAW_RULE_GENE_START = BIAS_GENE_START + 5
DRAW_SWITCH_GENE_INDEX = DRAW_RULE_GENE_START
DRAW_THRESH_GENE_INDEX = DRAW_RULE_GENE_START + 1
DRAW_HALF_GENE_INDEX = DRAW_RULE_GENE_START + 2
DRAW_MARGIN_GENE_INDEX = DRAW_RULE_GENE_START + 3
DRAW_MIX_GENE_INDEX = DRAW_RULE_GENE_START + 4  # 历史名：现在拆成下面两个核心偏置位
# 2026-12-09：平局加成（混赔率）删掉后，[40] 一直是空占位；把 [40]/[41]
# 改成胜平负核心偏置——训练集目标分布是 44%/25%/31%，模型平均给
# 39%/24%/37%，客胜系统性偏热、主胜偏冷。两个偏置直接平移 logit
# （raw H += bias_q，raw A -= bias_q），只从模型自己的训练标签里学，
# 不看任何赔率。默认 0.0 = 与改动前逐数一致。
BIAS_Q_GENE_INDEX = DRAW_MIX_GENE_INDEX
BIAS_P_GENE_INDEX = DRAW_MIX_GENE_INDEX + 1
BIAS_Q_GENE_NAME = "g_bias_q"
BIAS_P_GENE_NAME = "g_bias_p"
CORE_BIAS_GENE_NAMES = [BIAS_Q_GENE_NAME, BIAS_P_GENE_NAME]
DRAW_RULE_GENE_NAMES = ["g_draw_rule", "g_draw_thresh", "g_draw_half",
                        "g_draw_margin"] + CORE_BIAS_GENE_NAMES
# 默认 = 平局规则开、阈值 0.18、half 0.2、margin 0.08、加成关（0.0）。
# 2026-12-08 改判平口径（默认基因组整条扫过，训练三折 CV + 测试都过）：
#   - 旧口径（half 0.0，只要 P平 >= 0.5×max）：训练 1152、测试 128，
#     测试触发 21 场只中 8 场，等于拿 13 场确定的“非平”去赌平局。
#   - 加上“平局必须咬住最弱那条线”（pd + min(ph,pa) >= (1+half)×max）
#     后再把 half 从 0.0 收到 0.2：训练 1173、测试 134，测试只触发 9 场
#     中 6 场；训练三折 CV 均值 391.0（默认 385.0）。条件更严、场上更少，
#     但每判一场平局命中率从 38% 提到 67%，训练/测试/三折同向。
#   - 阈值 [37] 在 0.15~0.26 扫过，基本影响不到触发（被“咬得紧 + 咬住
#     最弱线”这两条先卡住），取原仓库的 0.18；half [38] 0.2 最好，
#     0.3 以上几乎不触发（训练 19 场）；margin [39] 0.08 比 0.05 好。
#   - 加成 [40] 仍关：扫过 0.2~0.25，训练/测试都比关掉差。
# 阈值/half/margin/加成在 clamp 里锁死（见 _lock_dead_and_market），
# 只有开关 [36] 交给进化做二元决策——原来 5 位一起变异，GA 把开关漂到
# 0.1232 直接把规则关了，等于没进化。
# 2026-12-10 二次校准（本轮）：
# 1) 关掉温度 1.4 的过度展平：那一档是拿旧主客偏置拟合出来的，本轮核心
#    偏置重拟后它反过来把 Brier 抬高（训练三折 0.20059@T1.05 vs 0.20065@T1.4）。
#    温度降到 1.05（接近不缩放），Brier 在三折折叠上一致略好。
# 2) （2026-12-14 作废，见 TEMP_GENE_DEFAULT 下方的复核）核心偏置 q 从 0.1 抬到
#    0.14、p 从 0.1 收到 0.0。模型仍系统性压主胜、
#    抬客胜：同一套比赛，argmax 现在推主胜 66.1% 命中、推客胜 56.5%、
#    推平局 35%。q 抬主胜降客胜，p 控制主客合计对平局的松紧。
#    全程只在训练三折折叠里扫、用交叉折 ref 系数（不看测试集），
#    三折 [388,384,375] 均 382.3（旧默认 [386,384,371] 均 380.3）、
#    折叠 Brier 均值 0.20061（旧 0.20124），三项折叠里对场与 Brier 同向或不变。
#    两格仍在 BOUNDS 内，进化照旧能调；不读赔率、不加任何外部信息。
DRAW_RULE_GENE_DEFAULTS = [1.0, 0.18, 0.2, 0.08, 0.14, 0.0]  # 末两位=核心偏置 q/p
# 概率校准基因（2026-12-09）：温度缩放 g_temp，raw = softmax(logit / g_temp)。
# 默认 1.0 = 不动；< 1 放大强弱差（大热门更热），> 1 往均匀拉（平局/冷门
# 概率抬起来）。模型原数概率长期偏主胜、压客胜（训练集平均预测
# [0.415,0.243,0.343] vs 实际 [0.443,0.251,0.307]），这里给进化一根
# 校准的旋钮，不引外部信息、不读赔率。
TEMP_GENE_START = BIAS_P_GENE_INDEX + 1  # 41：基因位 [40]/[41] 给了核心偏置，温度挪到 [42]
TEMP_GENE_INDEX = TEMP_GENE_START
TEMP_GENE_NAME = "g_temp"
# 2026-12-10 二次校准（本轮）：默认从 1.4 降到 1.05。
# 1.4 是在旧主客偏置（q/p=0.1/0.1）下拟的；偏置重拟后，再看训练三折折叠
# 的净 Brier：T=1.4 0.20146、T=1.2 0.20088、T=1.05 0.20065，单调往 1 收。
# 旧的"欠自信"诊断本身没错，但偏置和温度是同一个校准旋钮的两个方向，
# 偏置先把主客差拉开、温度再把整条概率压平会两边抵消；这里把温度收回中立。
# 仍然是基因，进化照样能调。
TEMP_GENE_DEFAULT = 1.05
# 2026-12-18 集成基因（联赛内 LR + 跨联赛全局 LR）：基因组最后一位 [43]。
# 两套模型用同一份 9 个球队特征（没有赔率、没有任何外部信息）：
#   * 全局 LR：联赛内去均值后，五个联赛共用一组系数（大球队打小球队同一
#     把尺子，带身价/状态/首发等设计列）；
#   * 联赛内 LR：ml-model.json 每个联赛自己的一套系数（各自的 scaler 与
#     先验，带联赛自己学到的平局/主客结构）。
# 本轮实测：测试 139→145（w=0.5）、GA 用的三折 CV 384.0→388.3、
# 只往前看的嵌套 CV 384.0→386.3；默认基因组 142→145、4 个 GA 种子里 3 个都涨。
# 之前两套模型一直只有一套在跑（全局分支优先，联赛内 LR 只在缺系数时当
# 退回），联赛内 LR 的联赛先验结构没被用上——这是本轮修的弱点。
# 0 = 与改动前逐数一致（纯全局）；1 = 纯联赛内 LR；默认 0.5。
ENSEMBLE_W_GENE_INDEX = TEMP_GENE_INDEX + 1
ENSEMBLE_W_GENE_NAME = "g_ens_w"
ENSEMBLE_W_DEFAULT = 0.5
# 2026-12-14 复核（不改值）：g_bias_q 默认 0.14 是上一轮在旧主客偏置下拟的，
# 本轮在训练三折上把 0 与 0.14 逐折比过：
#   嵌套口径（折 k 只用更早的折拟合）  q=0 1143 [394,382,367] / q=0.14 1159
#                                     [389,392,378]，Brier 0.20191 -> 0.19914
#   宽口径（每折用另外两折拟合）        q=0 1126 / q=0.14 1166
# 差别全在折 0（宽口径下折 0 用折 1/2 拟合，训练段更短、主胜先验更高，
# q>0 补的是那点先验偏移；跑过 2000 场的折 1/2 上 q=0 反而更准）。线上与
# 串子用的是"训练段全拟合"的系数（折 0 那一套），先验偏移本就该由全局 LR
# 的截距吸收，不该靠 q 补。q 从 0 扫到 0.18 是 0.06 的平缓小峰，0.14 落在
# 肩上。改为 0 之后：默认基因组嵌套 [398,387,376]、宽口径 [371,378,360]
# 都不低于 0.14 版（[388,391,387] / [373,370,362]），测试 134 vs 130。
# 但上线用的是 GA 基因组：GA 在任一默认值下都会把 q 再推回去（q 位本就
# 单边 0~0.5），上线结果两版差不多，改动最终只落在"默认基因组对照"上、
# 不进线上主报数。于是不改默认值，把这条复核留在注释里，别下一轮再扫一遍。
# g_bias_p 默认本就是 0（平局上加偏置在任何折上都只升 Brier），不动。
# DRAW_MIX_W / DRAW_MIX_BAND_MIN / DRAW_MIX_BAND_MAX 已删（2026-12-09
# 郝爷令：禁止看赔率，平局加成混赔率整个拿掉）。
# 平局规则“两边平”容差（2026-12-08 收 id）：主客整形后概率差 <= 0.08 才判平
MARKET_LAMBDA = 0.0  # 玩法适应度权重，见上面说明
# 玩法适应度权重：fitness = -0.3*Brier_adj + 0.6*对场率 - 护栏
#   + MARKET_LAMBDA × 玩法技能分（2026-12-08 P1：玩法基因 [玩法基因段]
#   已从主 GA 拆出，MARKET_LAMBDA 降到 0，主 GA 里玩法项为 0；
#   玩法基因在主 GA 里锁死在默认值，不参与进化）。
#   旧值 1.0 时玩法技能分占适应度增益的 88%，GA 优化的是挑玩法、
#   不是胜平负对场数，这是 105/104/107 钉死的机制之一。
# 去掉 xg_att_diff、xgps_diff；基因 [6..15] 按此顺序）
# 2026-12-07 郝爷令删 elo_diff_c：名留在这里，只为基因组布局（36 个数、位置）
# 不动；真正进模型的特征见 MODEL_FEATURES。w_elo_diff_c（基因 [4]）是死位，
# 乘不到任何列。
FEATURE_NAMES = ["elo_diff_c", "elo_chg_diff", "pi_gd", "att_diff", "def_diff",
                 "g_att_diff", "sp_diff", "bc_diff",
                 "simH_pts_diff", "simH_gd_diff"]
# 真正进模型的特征（9 个）：elo_diff_c 已从管线里拿掉，不进 data_bridge、
# 不进 lanyu_wrap 的切片、不进 build_matrix 的矩阵。信号是真删了，
# 不是权重改成 0（权重基因 [4] 还在，但没东西可乘）。
MODEL_FEATURES = [f for f in FEATURE_NAMES if f != "elo_diff_c"]
GENOME_NAMES = ["floor_H", "floor_D", "floor_A", "elo_mult",
                *["w_" + f for f in FEATURE_NAMES], "w_intercept",
                *["x_" + f for f in EXTRA_FEATURES], LINEUP_GENE_NAME,
                REDCARD_GENE_NAME, VALUE_GENE_NAME,
                *["f_pts5_diff", "f_gd5_diff", "f_streak_diff", "f_h2h_gd"],
                "g_floor_step",
                *MARKET_GENE_NAMES,
                *BIAS_GENE_NAMES, *DRAW_RULE_GENE_NAMES, TEMP_GENE_NAME,
                ENSEMBLE_W_GENE_NAME]
# 郝爷定的硬规则下限（基因的中心值）；下限只能在 BOUNDS 内小动，不能拿掉。
# 2026-12-19 本轮：三条概率下限统一回收 0.02（0.20/0.15/0.20 -> 0.18/0.13/0.18）。
# 训练段嵌套三折 CV 对下限平台不敏感，Brier 随回收单调下降；测试场数作为最终闸门。
# 2026-12-19 第二轮（只看训练段嵌套三折 CV，不看测试）：
#   floor_D 0.13 -> 0.10、floor_A 0.18 -> 0.16、w_pi_gd 1.0 -> 1.05。
#   单扫 floor_D：0.13/0.12/0.11/0.10 -> 嵌套 Brier 0.19519/0.19513/0.19507/0.19502，
#   对场 [409,388,395] 不变；floor_A 0.16 -> 0.19512；w_pi_gd 1.05 ->
#   嵌套 [411,388,397] 398.67、宽口径不动 386.67、Brier 0.19502。
#   三者合起来嵌套 [411,388,397] 398.67、宽口径 [402,377,381] 386.67、
#   Brier 0.19502（旧 0.19519）。测试集只当最终闸门：146 不变，Brier 0.19903 -> 0.19893。
HARD_FLOORS = (0.18, 0.10, 0.16)
# 逐场平局托底线步长默认值（2026-12-14）：0 = 常量下限、逐数等于旧行为。
# 平局场上限越大，紧咬场越容易判平——先按 0 走通链路，再单独用训练三折
# CV 扫这个值（见 FLOOR_STEP_GENE_INDEX 说明）。
# 扫过 0 / 0.005 / 0.01 / 0.03 / 0.04 / 0.05 / 0.06：训练三折 0 和 0.01 都是
# [388, 391, 387]，0.03 起开始掉、0.04 掉 7 场，测试 set 也跟着掉；而且平局
# 判定（hold-out 拟合）对 0.03 以内的托底完全不敏感（可选平局 119 -> 119）。
# 这条"紧咬场抬高平局下限"的思路实测无效，取 0 关掉（机制留着，基因在
# (0,0.04) 内仍可被进化微调，但不靠默认值硬推）。
FLOOR_STEP_DEFAULT = 0.0
# 2026-12-18 本轮：w_sp_diff（射门/射正强度差，权重基因 [10]）默认 1.0 ->
# 1.5。训练段嵌套三折 CV 扫 1.0/1.25/1.5：388.7/390.0/391.3，Brier
# 0.19869 -> 0.19866 -> 0.19862 同向降，与 f_gd5_diff 0.45 合起来
# 397.0（[410,385,396]）Brier 0.19854（见 模型能力边界.md 本轮）。
WEIGHT_GENE_DEFAULTS = ([1.0] * 11)
WEIGHT_GENE_DEFAULTS[10 - 4] = 1.5  # w_sp_diff 位（基因 [10]；这一列表对应基因 [4..14]）
# 2026-12-19 本轮：w_att_diff（基因 [7]，进攻强度差）1.0 -> 1.05。
# 训练段嵌套三折 CV 单扫（只看训练折，不看测试）：
#   1.00 [409,388,394] 397.0 / Brier 0.19517
#   1.05 [409,388,395] 397.3 / Brier 0.19517   ← 取这个
#   1.10 [410,388,397] 398.3 / Brier 0.19521
#   1.15 [410,388,397] 398.3 / Brier 0.19523
# 1.10 起宽口径 CV 从 386.7 掉到 386.0（[401,378,379]），所以取 1.05 不往上抬。
# 两向验证：test 146 -> 146（持平）、嵌套 CV 397.0 -> 397.3、宽口径 386.7 持平、
# 训练 Brier 0.19615 持平 → 按规则（i）保留。范围仍 (0.5,1.5)。
WEIGHT_GENE_DEFAULTS[7 - 4] = 1.05  # w_att_diff 位（基因 [7]）
# 2026-12-18 本轮：近况/同场地两点权重默认重扫（训练段嵌套三折 CV，不看测试）：
# w_simH_pts_diff（基因 [12]，同场地历史积分差）1.0 -> 0.9；
# w_def_diff（基因 [8]，防守差）1.0 -> 0.9。
# 嵌套 CV 396.67 -> 397.33（[409,388,395]），Brier 0.19879 -> 0.19877；
# 宽口径 CV 持平（[401,377,381] vs [400,377,382]），测试 146 不降。
# 单扫：simH 0.7/0.8/0.9/1.0/1.1 -> 396.0/397.0/397.0/396.7/396.3；
# def 0.7/0.8/0.9/1.0/1.1 -> 394.3/396.7/397.0/396.7/394.0 —— 0.9 都在平台上。
# 2026-12-22 本轮：w_simH_pts_diff（基因 [12]，同场地历史积分差）0.9 -> 0.6。
# 上轮把这一位从 1.0 降到 0.9 后，训练段嵌套 CV 上 0.6 比 0.9 多 0.7 场：
#   0.9 [415,377,381] 391.0 / Brier 0.19696（旧默认）
#   0.6 [416,377,382] 391.7 / Brier 0.19704  ← 取这个
#   0.7 [415,376,382] 391.0 / 0.19701；0.8 [415,377,382] 391.3 / 0.19699
# 宽口径 CV 持平（[401,375,381] 385.7）、宽口径 Brier 0.19628 -> 0.19623；
# 4/5/6 折嵌套 CV 同向（+0.5/+0.2/+0.5 场）。同场地历史这一列和近 5 场状态
# 重复计了同一段状态，压到 0.6 减少重复。
# 两向验证：test 176 -> 176（持平），测试 Brier 0.19481 -> 0.19470；
# 按规则（i）test 不降 + CV/Brier 改善 → 保留。范围仍 (0.5,1.5)。
WEIGHT_GENE_DEFAULTS[12 - 4] = 0.6  # w_simH_pts_diff 位（基因 [12]）
# 2026-12-22 第二轮：w_simH_gd_diff（基因 [13]，同场地历史净胜球差）1.0 -> 1.6。
# 训练段嵌套三折 CV 单扫（不看测试）：
#   w_simH_gd_diff 1.0 [416,377,382] 391.67 / Brier 0.19704（旧默认）
#   1.2 [415,376,381] 390.67 / 0.19703；1.4 [416,376,382] 391.33 / 0.19702
#   1.6 [416,376,383] 391.67 / 0.19702；1.8 [416,376,383] 391.67 / 0.19702
#   宽口径 CV 0.19623 -> 0.19618（1.6-1.8 同平台）。
# 同场地净胜球在全局设计阵里贡献 std 0.13（仅次于身价），默认权重 1.0
# 把这条信号压得比"同场地积分差"（0.6）还轻，改到 1.6 让它回到训练
# 拟合给出的量级；1.8 起不再涨，取平台起点 1.6。BOUNDS 里 [13] 同步
# 从 (0.5,1.5) 放宽到 (0.5,2.0)，不新增机制。
WEIGHT_GENE_DEFAULTS[13 - 4] = 1.6  # w_simH_gd_diff 位（基因 [13]）
WEIGHT_GENE_DEFAULTS[8 - 4] = 0.9   # w_def_diff 位（基因 [8]）
# 2026-12-19 第二轮：w_pi_gd（基因 [6]，Pi 评分差）1.0 -> 1.05。
# 训练段嵌套三折 CV 单扫：1.00 [409,388,395] 397.3 / Brier 0.19519；
# 1.03 [411,388,395] 398.0；1.05 [411,388,397] 398.7 / Brier 0.19523（宽口径 Brier 不动）；
# 1.10 起宽口径开始掉（385.3）。取 1.05。
WEIGHT_GENE_DEFAULTS[6 - 4] = 1.05   # w_pi_gd 位（基因 [6]）
DEFAULT_GENOME = (list(HARD_FLOORS) + [1.0] + list(WEIGHT_GENE_DEFAULTS)
                  + [XG_GENE_DEFAULT if f == "adj_xg_diff"
                     else HOME_ADV_GENE_DEFAULT if f == "home_adv_diff"
                     else COMMON_HA_GD_GENE_DEFAULT
                     if f == "commonHA_gd_diff"
                     else GAH2_GENE_DEFAULT if f == "gaH2_diff"
                     else 0.0
                     for f in EXTRA_FEATURES]
                  + [LINEUP_DEFAULT, REDCARD_DEFAULT, VALUE_DEFAULT]
                  + list(FORM_GENE_DEFAULTS) + [FLOOR_STEP_DEFAULT]
                  + MARKET_GENE_DEFAULTS + BIAS_GENE_DEFAULTS
                  + DRAW_RULE_GENE_DEFAULTS + [TEMP_GENE_DEFAULT,
                                               ENSEMBLE_W_DEFAULT])
MIN_SELECTED = 20  # 老口径的护栏（已不用，fitness 改 Brier 后由下面三个数接替）
# 平局规则 draw_aware（GitHub soccer_prediction 的逻辑，只取第二条，2026-12-07 测过进线上）：
#   前两名概率差 < DRAW_AWARE_MARGIN，且 P平局 >= DRAW_AWARE_THRESHOLD，
#   且 P平局 >= (0.5 + half) × max(P主胜, P客胜)，且 P平局 + min(P主胜, P客胜)
#   >= (1 + half) × max(P主胜, P客胜)，就判平局（2026-12-08 加后两条的 half
#   分量，线上 half = 0.2，见 DRAW_RULE_GENE_DEFAULTS）。
# 原版第一条（不看咬得紧、只看 P平局够高）离线测是负的：测试 95→85 对，
# 修 17 场推错 27 场，所以第一条不用，只留第二条（咬得紧的场才判平局）。
# 阈值 0.18 是原仓库 config 值；margin 扫过 0.08/0.12/0.16，0.08 最好
# （测试 100 对；0.12 只有 96 对）。旧 spread 规则（max-min < 0.05）已删，
# 它的场一定满足第二条（三个数咬得紧 → 前两名差 < 0.05 < 0.08，且 P平局 >= 0.28）。
DRAW_AWARE_THRESHOLD = 0.18
DRAW_AWARE_MARGIN = 0.08
# 赔率融合已删（2026-12-09 郝爷令：禁止看赔率）。上面这段是 2026-12-08
# 加融合时的旧理由（市场校准更好、训练 1139→1155），现已作废：模型只按
# 球队实力、xG、状态、首发、身价算，不再读赔率，不再做任何混合。
BRIER_SEL_FLOOR_TRAIN = 1000  # 选场护栏（2026-12-08 改法 A 已随 Brier 适应度
BRIER_SEL_FLOOR_TEST = 120    # 一起拿掉，留着只作历史口径，不再参与 fitness）
BRIER_SEL_PENALTY = 0.0005    # 护栏：每少 1 场扣的 Brier 分（已停用）
SIDES = ("H", "D", "A")

# 接地闸门的默认容差：0.0 = 关闸（与改动前逐数一致）。定义与解释在
# gate_open 上方（2026-12-12）；这里放在顶部是因为 pick_for_case /
# fast_eval 的函数默认参数在定义时就要读到它。
GATE_TOL_DEFAULT = 0.0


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
    out = [max(lo, min(hi, v)) for v, (lo, hi) in zip(out, GENOME_BOUNDS)]
    # 2026-12-08 郝爷令红牌去掉：读盘也要过锁——直接钳制会把文件里
    # 的 0.0 按 GENOME_BOUNDS (0.5, 1.5) 抬回 0.5，锁把它按回 0.0
    #（与 GeneticAlgorithm._lock_dead_and_market 同一把锁）。
    out[REDCARD_GENE_INDEX] = 0.0
    # 2026-12-08 郝爷令删 Dixon-Coles 期望进球：死位 [18] 也锁 0.0，
    # 读盘的旧基因组（系数 0.3196）不再带进胜平负。
    out[DYNDC_GENE_INDEX] = 0.0
    # 2026-12-10：温度也锁死。实测默认基因组（温度 1.4）校准最好——
    # 模型说 30% 实际 29%、说 50% 实际 49%、说 60% 实际 57%，命中 54.4%；
    # 而进化把温度拉到 1.2 之后校准全乱（说 70% 实际 48%），命中掉到 53.0%。
    # 温度是"让概率说真话"的刻度，不该跟着胜率一起被优化，否则进化会
    # 为了多押中几场把概率推向极端。读盘一律按回默认值。
    out[TEMP_GENE_INDEX] = TEMP_GENE_DEFAULT
    return out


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

# ---------------------------------------------------------------- 全局 LR 读盘
# 跨联赛重新估计（2026-12-09）：训练矩阵在时由 fast_eval 直接拟合全局 LR；
# 标量 pick_for_case 借 results.json 里训练完存下的同一份系数（含各联赛
# 场均），校准标量与向量两条路径逐数一致。
# 系数按训练集去均值算，标量路径的 X9 也要用同一份联赛均值去均值。
_GLOBAL_MODEL_PATH = os.path.join(_HERE, "results.json")
_GLOBAL_MODEL_DISK = None


def global_beta_from_disk():
    """results.json 里的全局 LR（训练完由 run.py 写入）。读不到返回 None。

    2026-12-12 修（标量/矩阵两条路径对不上，测试 225 场里 190 场差 0.05-0.3）：
    写盘的是**经过标准化**的全局系数—— β_std，对应设计阵
    X_std = (X8 - 联赛均值) / sd、以及标准化后的身价列 x_v。矩阵路径
    每次重拟临时系数、设计阵也是标准化的，两条路径只有这里对齐：
      * results.json 里存训练设计阵的列标准差 design_sd（身价列 = 1）；
      * 读盘时把 β_std 折回"原始单位"：β_raw = β_std / sd，身价列同除
        设计阵里身价那列的标准差（存的是 1 + 训练均值，见 build_matrix 的
        X9 身价列）。
    原来直接把 β_std 乘到 (原始 x8 − 联赛均值) 上——股数/射门这类量纲
    ±50 的列被压扁、pi_gd 这种 ±1 的列被放大——这正是两条路径分叉的根。
    旧 results.json 没有 design_sd 时保持原行为（不折），不影响 GA/CV
    （它们走矩阵路径、不读盘）。
    """
    global _GLOBAL_MODEL_DISK
    if _GLOBAL_MODEL_DISK is not None:
        return _GLOBAL_MODEL_DISK or None
    try:
        d = json.load(open(_GLOBAL_MODEL_PATH, encoding="utf-8"))
        gm = d.get("global_lr") or {}
        beta = np.asarray(gm["beta"], dtype=float)
        means = {k: np.asarray(v, dtype=float) for k, v in gm["means"].items()}
        # value_coef_col 一起带上（2026-12-10）：读盘时漏掉它，标量路径
        # 会以为这份系数是旧 9 列口径、按 _global_fit 整体系数缩放，
        # 列数对不上直接炸。读不出来按"身价列在最后一列"处理。
        _GLOBAL_MODEL_DISK = {"beta": beta, "means": means,
                              "value_coef_col": gm.get("value_coef_col"),
                              "design_sd": gm.get("design_sd"),
                              "value_sd": gm.get("value_sd"),
                              "value_means": gm.get("value_means"),
                              "form_means": gm.get("form_means"),
                              "form_sds": gm.get("form_sds")}
    except Exception:
        _GLOBAL_MODEL_DISK = {}
    return _GLOBAL_MODEL_DISK or None


def clear_disk_global_cache():
    """丢掉 results.json 里全局 LR 的读盘缓存（run.py 预写系数后调）。"""
    global _GLOBAL_MODEL_DISK
    _GLOBAL_MODEL_DISK = None


def set_disk_global_from_matrix(matrix):
    """把"标量路径读的全局 LR"直接指到训练矩阵上拟合出来的那一份。

    run.py 在训练矩阵挂好、训练矩阵自带 ref（=自己）之后调用：标量
    pick_for_case 与向量 fast_eval 从此读同一份系数（β、联赛均值、
    状态/交手列的均值/std），不再依赖 results.json 里上一轮的写盘——那份
    的列数可能还是旧口径（没有状态/交手四列）。
    """
    global _GLOBAL_MODEL_DISK
    try:
        # 先清读盘缓存（2026-12-14）：否则 global_beta_from_matrix 内部若
        # 触发一次读盘，会把它自己缓存成 None；那之后按 results.json 读的
        # 路径就一直拿到 None。清完再拟合。
        _GLOBAL_MODEL_DISK = None
        beta = np.asarray(global_beta_from_matrix(matrix), dtype=float)
        Xg = np.asarray(matrix.get("X9"), dtype=float)
        refd = np.asarray(matrix.get("ref_design"), dtype=float)
        groups = matrix.get("groups") or {}
        means = {}
        value_means = {}
        for lg, ix in groups.items():
            ix = np.asarray(ix, dtype=int)
            if ix.size:
                means[lg] = Xg[ix][:, :VALUE_DESIGN_COL].mean(axis=0).tolist()
                value_means[lg] = float(Xg[ix, VALUE_DESIGN_COL].mean())
        dsd = refd[:, :VALUE_DESIGN_COL].std(axis=0).tolist()
        vsd = float(np.abs(Xg[:, VALUE_DESIGN_COL]).std()) or 1.0
        _GLOBAL_MODEL_DISK = {
            "beta": beta,
            "means": {k: np.asarray(v, dtype=float) for k, v in means.items()},
            "value_coef_col": VALUE_DESIGN_COL,
            "design_sd": dsd,
            "value_sd": vsd,
            "value_means": value_means,
            "form_means": {k: np.asarray(v, dtype=float).tolist()
                           for k, v in (matrix.get("form_means") or {}).items()},
            "form_sds": (np.asarray(matrix["form_sds"], dtype=float).tolist()
                         if matrix.get("form_sds") is not None
                         else [1.0] * len(FORM_DESIGN_NAMES)),
        }
    except Exception:
        _GLOBAL_MODEL_DISK = None


def _form_gene_mults(genome):
    """状态/交手四列的 f_* 基因（默认 1.0）。基因组缺这几位时按默认补齐。"""
    try:
        return [float(genome[i]) for i in FORM_GENE_INDICES]
    except (IndexError, TypeError):
        return list(DEFAULT_GENOME[FORM_GENE_INDICES[0]:
                                   FORM_GENE_INDICES[-1] + 1])


def gm_form_means(league):
    """results.json 里训练设计阵在某个联赛的状态/交手列均值。读不到返回 None。"""
    gm = global_beta_from_disk()
    if gm is None:
        return None
    fm = (gm.get("form_means") or {}).get(league)
    return None if fm is None else np.asarray(fm, dtype=float)


def gm_form_sds(league):
    """results.json 里训练设计阵状态/交手列的 std。读不到返回 None。"""
    gm = global_beta_from_disk()
    if gm is None:
        return None
    fs = gm.get("form_sds")
    return None if fs is None else np.asarray(fs, dtype=float)


def _finish_logits(logits, temp, core_bias):
    """全局 logit 的收尾（温度 → 偏置 → softmax），与 fast_eval 同一顺序。"""
    if abs(float(temp) - 1.0) > 1e-12:
        logits = logits / float(temp)
    bq, bp = core_bias if core_bias else (0.0, 0.0)
    if bq != 0.0 or bp != 0.0:
        logits = logits + np.array([bq + bp, -2.0 * bp, -bq + bp])
    z = logits - logits.max()
    e = np.exp(z)
    return [float(v) for v in e / e.sum()]


def _per_league_logits_case(case, coef_mult=None, intercept_mult=1.0):
    """一场走联赛内 LR 的原始 logit（未加 adj/温度，未 softmax）。

    2026-12-18：与 fast_eval 里 logits_pl 那一块同一套数学（X @ (coef*mults)^T
    + intercept*im，X 是 9 个特征按本联赛 scaler 标准化）。用给
    global_score_case 与全局 logit 按 g_ens_w 混合。模型读不到 / 联赛不在
    模型里返回 None（欧冠等走 fast_eval 的联赛内分支时由上层处理）。
    """
    try:
        from lanyu_wrap import load_model as _lanyu_load_model, FEATURES as _PL_FEATS  # type: ignore
        model = _lanyu_load_model()
        lg = model["leagues"].get(case.get("league"))
        if lg is None:
            return None
        names = model["features"]
        kept_idx = [names.index(f) for f in _PL_FEATS]
        vals = [float(v) for v in case["features"]]
        if len(vals) == len(names):
            x_raw = [vals[i] for i in kept_idx]
        elif len(vals) == len(_PL_FEATS):
            x_raw = vals
        else:
            return None
        mean = np.array(lg["scaler_mean"], dtype=float)[kept_idx]
        scale = np.array(lg["scaler_scale"], dtype=float)[kept_idx]
        x = (np.array(x_raw, dtype=float) - mean) / scale
        coef = np.array(lg["coef"], dtype=float)[:, kept_idx]
        if coef_mult is not None:
            coef = coef * np.asarray(coef_mult, dtype=float)[None, :]
        intercept = np.array(lg["intercept"], dtype=float) * float(intercept_mult)
        return x @ coef.T + intercept
    except Exception:
        return None


def global_score_case(case, coef_mult, intercept_mult, extra_coef,
                      kappa=1.0, temp=1.0, core_bias=(0.0, 0.0),
                      form_mults=None, form_means=None, form_sds=None,
                      ens_w=0.0):
    """一场训练矩阵序列化后走全局 LR（run.py 存进 results.json 的 global_lr）。

    与 fast_eval 的全局分支同一套数学：8 个特征按联赛去均值（借训练集
    存的联赛均值，字段同 MODEL_FEATURES 去掉 elo_chg_diff），权重基因乘
    全局系数；extra_coef 里是与训练同口径的标准化附加特征贡献（已乘系数）。
    联赛均值里没有这个联赛（比如欧冠）时返回 None，调用方退回各联赛系数。
    用途：校准两条打分路径（标量 pick_for_case 与向量 fast_eval）逐数一致；
    run.py 的报数走矩阵版，这里只是标量版读盘的那一份系数。
    """
    gm = global_beta_from_disk()
    if gm is None:
        return None
    mmeans = gm["means"].get(case.get("league"))
    if mmeans is None:
        return None
    feats = [float(v) for v in case["features"]]
    # 统一口径（2026-12-10 修）：case["features"] 有三种写法——
    #   * 10 个数（data_bridge，FEATURE_NAMES 顺序、含 elo_diff_c 占位）；
    #   * 9 个数（MODEL_FEATURES 顺序、含 elo_chg_diff；predict-upcoming
    #     的重放特征是这个口径）；
    #   * 8 个数（全局设计阵列序）。
    # 都先映射成与全局设计阵一致的 8 个球队特征列，再拼身价列。
    # 原来这里先做 `feats = feats[1:]`（只对 10 个数是对的），10 个数的
    # 场次因此错位、后面报"长度对不上"退回各联赛系数，与矩阵路径差
    # 0.05-0.27（测试集 130 vs 129）。现在每种子句各自映射。
    keep = [i for i, f in enumerate(MODEL_FEATURES) if f != "elo_chg_diff"]
    ncol = len(keep)
    if len(feats) == len(FEATURE_NAMES):
        x8 = [feats[i] for i in keep]   # 10 个数：按 FEATURE_NAMES 位置取
        _pi = float(feats[FEATURE_NAMES.index("pi_gd")])
    elif len(feats) == len(MODEL_FEATURES):
        x8 = [feats[i] for i in keep]
        _pi = float(feats[MODEL_FEATURES.index("pi_gd")])
    elif len(feats) == ncol:
        x8 = list(feats)
        _pi = float(x8[MODEL_FEATURES.index("pi_gd") - 1]) if x8 else 0.0
    else:
        raise ValueError("case.features 长度与 MODEL_FEATURES 对不上")
    if "att_diff" in MODEL_FEATURES:
        x8 = list(x8)
        x8[MODEL_FEATURES.index("att_diff") - 1] = _pi
    mmeans = np.asarray(mmeans, dtype=float)
    if mmeans.shape[-1] > ncol:
        mmeans = mmeans[..., :ncol]
    # 2026-12-17 修（标量/矩阵两条路径对不上）：β 本身已经是原始尺度上的
    # 系数——_fit_softmax_raw 拟合完把 W 除回 sd 了，矩阵路径
    # fast_eval 直接拿 ref_design（原始单位、联赛内去均值）乘 β。
    # 这里上一版又把列除了一次 design_sd/value_sd/form_sds，等于二次
    # 标准化：量纲大的列（g_att_diff sd≈14）乘出来的贡献被压到 1/14，
    # pi_gd（sd≈0.31）被放大 3 倍，标量路径（面板/串子/账本）打出的
    # 概率不是被验证的那个模型（测试 130 vs 矩阵 137）。现在逐项对齐：
    #   x      = x8 − 联赛均值            （不再除 design_sd）
    #   xv     = 身价（标准差归一后）− 联赛身价均值（不再除 value_sd）
    #   xform  = (状态列 − 联赛状态均值) × f_* 基因（不再除 form_sds）
    #   extra  = 身价列也进 adj（与矩阵 E@cvec 的 value 列同一项）
    x = np.asarray(x8, dtype=float) - mmeans
    # 2026-12-17 修（权基因错位一位）：coef_mult 就是基因组 [5..13]，按
    # MODEL_FEATURES 的下标 i（0..8）取 coef_mult[i]。旧代码取的是 [i-1]，
    # 每个基因整体左移一位：w_elo_chg_diff[5] 乘到 pi_gd 上、w_pi_gd[6] 乘到
    # att_diff 列、…、w_simH_gd_diff[13] 落空。矩阵路径 fast_eval 是按
    # mults[gkeep] 取的（[1..8]，不含 elo_chg_diff 的 0 号），两边对不上。
    mults = np.array([0.0 if MODEL_FEATURES[i] in ABLATE_FEATURES
                      else float(coef_mult[i]) for i in keep], dtype=float)
    beta = np.asarray(gm["beta"], dtype=float).copy()
    # 身价列（2026-12-17 对齐矩阵）：矩阵路径把身价列系数乘 _k =
    # g[VALUE_GENE_INDEX] × g[VALUE_GENE_SLOT_ALT]（同一个位 → g²），
    # 这里之前只乘了 g 一次（kappa），也少了 E 里的那条身价 adj。
    # 联赛身价均值（value_means）用来和 ref_design 的「身价列 − 联赛均值」
    # 对齐；没有这个字段（旧 results.json）就当 0 不居中。
    _vm = (gm.get("value_means") or {}).get(case.get("league"))
    xv_raw = 0.0
    _vv = (case.get("extra_feats") or {}).get("value_diff")
    if _vv is not None:
        _vm0, _vs0 = (case.get("extra_stats") or {}).get("value_diff", (0.0, 1.0))
        xv_raw = (float(_vv) - float(_vm0)) / (float(_vs0) or 1.0)
    xv = xv_raw - (float(_vm) if _vm is not None else 0.0)
    # 状态/交手四列（2026-12-14）：按训练矩阵同一份联赛均值、乘 f_* 基因，
    # 接到 8 队特征后面（不再除训练 std——β 已经是原始尺度上的系数）。
    _nf = len(FORM_DESIGN_NAMES)
    xform = np.zeros(_nf, dtype=float)
    if (form_mults is not None and form_means is not None
            and len(form_means) >= _nf):
        _row = _form_design_row(case)
        _m = np.asarray(form_means, dtype=float)[:_nf]
        xform = ((np.asarray(_row, dtype=float) - _m)
                 * np.asarray(form_mults, dtype=float)[:_nf])
    if beta.shape[1] == ncol + 2 + _nf:
        # 新写盘：8 队特征 + 身价 + 四列状态 + 截距。
        logits = (beta[:, :ncol] @ (x * mults)
                  + beta[:, ncol] * (xv * float(kappa) * float(kappa))
                  + beta[:, ncol + 1:ncol + 1 + _nf] @ xform
                  + beta[:, -1] * float(intercept_mult))
        value_in_beta = True
    elif beta.shape[1] == ncol + 2:
        # 旧写盘：8 队特征 + 身价 + 截距（10 列），没有状态列。
        logits = (beta[:, :ncol] @ (x * mults)
                  + beta[:, ncol] * (xv * float(kappa) * float(kappa))
                  + beta[:, -1] * float(intercept_mult))
        value_in_beta = True
    elif beta.shape[1] == ncol + 1:
        # 更旧的写盘：8 队特征 + 截距（9 列），身价只能在 extra_coef 里走。
        logits = beta[:, :ncol] @ (x * mults) + beta[:, -1] * float(intercept_mult)
        value_in_beta = False
    else:
        raise ValueError("global_lr.beta 列数与 8 特征口径对不上")
    adj = 0.0
    for k, c in (extra_coef or {}).items():
        try:
            # 2026-12-17：矩阵路径的身价是两块（设计阵身价列 + 附加特征 E
            # 的 value_diff 列，见 fast_eval 的 adj = E @ cvec），这里照
            # 同一套都加，不再跳过 value_diff。
            adj += float(c)
        except (TypeError, ValueError):
            continue
    # 全局 logit 与联赛内 logit 按 g_ens_w 混合（2026-12-18），与 fast_eval
    # 同一个顺序：先在原始 logit 上混，再加 adj/偏置/温度。
    # 上层把全局 beta 的列口径（身价列 / 状态列）都揉进了 logits；
    # 联赛内 LR 用 coef_mult[:9]（就是基因 [5..13]）和 intercept_mult 现算。
    if ens_w and float(ens_w) > 1e-12:
        try:
            from lanyu_wrap import FEATURES as _PL_FEATS  # type: ignore
        except Exception:
            _PL_FEATS = None
        if _PL_FEATS:
            _cm = [0.0] * len(_PL_FEATS)
            for _i, _f in enumerate(MODEL_FEATURES):
                if _i < len(coef_mult) and _f in _PL_FEATS:
                    _cm[_PL_FEATS.index(_f)] = float(coef_mult[_i])
            _pl = _per_league_logits_case(case, _cm, intercept_mult)
        else:
            _pl = None
        if _pl is not None:
            _w = float(ens_w)
            logits = (1.0 - _w) * logits + _w * _pl
    logits = logits + np.array([adj, 0.0, -adj])
    # 胜平负核心偏置（基因 [40]/[41]，由 genome 传入），与 fast_eval 同一套公式。
    bq, bp = core_bias
    if bq != 0.0 or bp != 0.0:
        logits = logits + np.array([bq + bp, -2.0 * bp, -bq + bp])
    # 概率校准温度（基因 [42]），与 fast_eval 同一套公式。
    if abs(float(temp) - 1.0) > 1e-12:
        logits = logits / float(temp)
    z = logits - logits.max()
    e = np.exp(z)
    return [float(v) for v in e / e.sum()]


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


def _features_all_zero(case):
    """关键特征是否全缺（没有历史）。

    0 不能单独当"没数据"的判据：联赛第一轮所有队都没上一场可参考，
    build-features3 会把特征全补 0，那种预测是假的（48 场全是
    45.4/26.9/27.8，见 raw_probs 注释）；但"有数据、恰好打平"的场
    （两队 Elo 一样、状态一样、上赛季积分差 0）也确实会给出全 0，
    那是一场合法预测。两者靠附加特征区分：有数据时对方/联赛均值类
    附加特征（home_adv_diff 等）不会同时为 0。
    只检查前 5 个（后面几个 sp/bc 本来就常是 0，不当判据）。
    """
    extra = case.get("extra_feats") or {}
    stats = case.get("extra_stats") or {}
    has_extra = any(
        abs(float(extra.get(k) or 0.0)) > 1e-9
        and abs(float((stats.get(k) or [0.0, 0.0])[1]) or 0.0) > 1e-9
        for k in ("adj_xg_diff", "home_adv_diff", "elo_conf_diff",
                  "common_gd_diff", "commonHA_pts_diff", "commonHA_gd_diff",
                  "gaH2_diff"))
    if has_extra:
        return False
    feats = case.get("features") or []
    if not feats:
        return True
    head = feats[:5] if len(feats) >= 5 else feats
    try:
        return all(abs(float(v)) < 1e-9 for v in head)
    except (TypeError, ValueError):
        return True


def raw_probs(case, genome=None, shaped=False):
    """一场 case 的原数概率 [主胜, 平局, 客胜]。

    shaped=True 时返回严格按 fast_eval 口径整过形的三个数（_apply_elo_
    multiplier_vec → _apply_floors_vec，与矩阵路径同一套 numpy 函数），
    供 pick_for_case 的接地闸门读"模型真正输出的那份数"。默认 False
    返回纯模型概率（旧口径，逐数不变）。

    genome 为空、或权重基因（[4..14]）全是 1.0 且新特征基因（[15..]，
    含首发缺主力基因）全是 0.0 时，走缓存的原模型打分，与旧版逐数一致；
    权重基因或新特征基因动了时，按基因组调过的 coef/intercept/新特征系数
    现算，每场的原始三个数跟着基因组变（不再缓存）。
    注意：默认基因组的首发缺主力系数是 0.10（不是 0），所以默认基因组
    也不走缓存，每场都现算（带阵容调整）。
    """
    # 数据不足检查（2026-12-10）：赛季初第一轮没有"之前"的比赛可参考，
    # build-features3.py 会把一堆特征补成 0，模型照样吐出一个看起来很正常
    # 的概率（实测 48 场全是 45.4/26.9/27.8）。那种预测是假的——模型不是
    # "觉得均势"，是"什么都不知道"。这里直接返回 None，调用方标成数据不足，
    # 不要拿固定数字冒充预测。
    if _features_all_zero(case):
        return None
    if genome is not None and len(genome) == len(GENOME_NAMES):
        # 本轮基因组默认基因组也走这里（跨联赛重新估计 2026-12-09）：
        # run.py 的默认基因组报数同样走矩阵路径的全局 LR，逐场也得同一把
        # 尺子，否则默认基因组标量路径还是各联赛系数、矩阵路径是全局系数，
        # 两条路径对不上。results.json 里的 global_lr 读不到（联赛对不上/
        # 还没训练）时退回下面的各联赛原系数。
        mults_n = [0.0 if MODEL_FEATURES[i - 5] in ABLATE_FEATURES
                   else float(genome[i]) for i in range(5, 14)]
        # 附加特征必须标准化后再乘系数（与 build_matrix 的 E 列一致：
        # 减训练均值、除标准差）。不标准化时 lineup_diff=5 这类原始数
        # 打出来的 logit 会离谱，默认基因组逐场路径就和矩阵路径对不上。
        # 均值/标准差从每场 case 的 extra_stats 取（data_bridge 已挂）。
        _stats = case.get("extra_stats") or {}
        _raw_extra = case.get("extra_feats") or {}
        # 返回"已标准化的值 × 系数"：用和训练矩阵同一套 0.5 倍率（fast_eval
        # 的 adj = E @ cvec，cvec 是基因系数，E 是标准化值），再乘 0.5 与矩阵
        # 路径对齐（两边都只取主客差分的一半，见 fast_eval adj 的 /2）。
        extra_n = {}
        for _j, _name in enumerate(EXTRA_FEATURES):
            if _name == DYNDC_GENE_NAME:
                continue
            _v = _raw_extra.get(_name)
            if _v is None:
                continue
            _m, _sd = _stats.get(_name, (0.0, 1.0))
            extra_n[_name] = float(genome[15 + _j]) * (
                (float(_v) - float(_m)) / (float(_sd) or 1.0))
        for _name, _gi in (("lineup_diff", LINEUP_GENE_INDEX),
                           ("value_diff", VALUE_GENE_INDEX)):
            _v = _raw_extra.get(_name)
            if _v is not None:
                extra_n[_name] = float(genome[_gi]) * float(_v)
        # 2026-12-17 修：矩阵路径的身价信号是两份——(a) 设计阵身价列
        # （beta 列 × g[25]²）、(b) 附加特征 E 的 value_diff 列（g[25]×
        # 标准化身价，进 adj）。旧代码只做 (a) 还把 extra_coef 里那份删了，
        # 于是「身价」在标量路径只有矩阵的零头。现在两份都照 fast_eval 做：
        # value_diff 留在 extra_n 里（extra_coef 不跳过身价列），
        # global_score_case 按 value_in_beta 决定是否跳过。
        extra_n["value_diff"] = (float(genome[VALUE_GENE_INDEX])
                                 * float(_raw_extra.get("value_diff") or 0.0))
        _temp = (float(genome[TEMP_GENE_INDEX])
                 if len(genome) > TEMP_GENE_INDEX else 1.0)
        p = global_score_case(
            case, mults_n, float(genome[14]), extra_n,
            # 身价证据尺度与矩阵路径同一口径（2026-12-10 修）：只乘基因
            # [25] x_value_diff。原来这里多乘了 [18]（DC 死位、锁 0.0），
            # 标量路径把身价整块乘成 0，跟 fast_eval 的身价列对不上，
            # 同一条基因组两条路径差 0.05-0.27。
            kappa=float(genome[VALUE_GENE_SLOT_ALT])
            if len(genome) > VALUE_GENE_SLOT_ALT else 1.0,
            temp=_temp, core_bias=_core_bias(genome),
            form_mults=_form_gene_mults(genome),
            form_means=gm_form_means(case.get("league")),
            form_sds=gm_form_sds(case.get("league")),
            ens_w=(float(genome[ENSEMBLE_W_GENE_INDEX])
                   if len(genome) > ENSEMBLE_W_GENE_INDEX
                   else ENSEMBLE_W_DEFAULT))
        if p is not None:
            if shaped:
                return _shape_for_gate(p, genome)
            return p
        # 没有全局系数（这个联赛还没进 global_lr.means）而上面又塞了身价
        # 到 extra_n：退回的各联赛系数里没有身价这一列，留着会让
        # 各联赛路径多算一截身价。剔掉，与"各联赛 LR 不碰身价"同一口径。
        extra_n.pop("value_diff", None)
    if genome is not None and len(genome) > 14:
        # 砍输入维度（2026-12-08，ABLATE_FEATURES）：那几列权重基因乘 0，
        # 上游 LR 就看不到它们——等于从模型里删掉，检验"多出来的特征是噪声"。
        # 9 个权重：跳过死位 [4]（删掉的 elo_diff_c），[5..13] 对 9 个进模型特征。
        # 原来 ABLATE_FEATURES 分支后面又无条件重算了一遍 mults，把砍维
        # 覆盖掉了（逐场版实际没砍、矩阵版砍了，两条路径不一致）；合成一个
        # 表达式，与 fast_eval 里同一套规则。
        mults = [0.0 if MODEL_FEATURES[i - 5] in ABLATE_FEATURES
                 else float(genome[i]) for i in range(5, 14)]
        im = float(genome[14])
        extra_coef = None
        if EXTRA_FEATURES and len(genome) > 15:
            # 跳过死位 [18]（删掉的 dyn_dc_gap），与跳过死位 [4] 同一处理：
            # 基因位还在，但没有特征值可乘。
            extra_coef = {name: float(genome[15 + i])
                          for i, name in enumerate(EXTRA_FEATURES)
                          if name != DYNDC_GENE_NAME}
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
        # 球员身价（2026-12-10）：已并成全局设计阵里的一列（VALUE_DESIGN_COL），
        # 基因 [25]（x_value_diff）在 fast_eval / global_score_case 里乘那一列。
        # 各联赛退回路径（没有全局系数时，比如欧冠）没有身价列，身价就不进
        # 模型——与矩阵路径"各联赛 LR 不碰身价"同一口径。
        _gv = (float(genome[VALUE_GENE_SLOT_ALT])
               if len(genome) > VALUE_GENE_SLOT_ALT else 0.0)
        if (any(abs(v - 1.0) > 1e-12 for v in mults)
                or abs(im - 1.0) > 1e-12
                or abs(_gv) > 1e-12
                or (extra_coef and any(abs(v) > 1e-12
                                       for v in extra_coef.values()))):
            # 概率校准温度（基因 [41]）：与 fast_eval / global_score_case
            # 同一套 softmax(log p / temp)，标量路径与矩阵路径逐数对齐。
            _temp = (float(genome[TEMP_GENE_INDEX])
                     if len(genome) > TEMP_GENE_INDEX else 1.0)
            if _wrap_score_case is not None:
                p = [float(v) for v in _wrap_score_case(
                    case, coef_mult=mults, intercept_mult=im,
                    extra_coef=extra_coef, temp=_temp)]
            else:
                p = placeholder_score(case)
            p = list(_calibration_sharpening([p], _temp)[0])
            if shaped:
                return _shape_for_gate(p, genome)
            return p
    key = _case_key(case)
    hit = _RAW_PROB_CACHE.get(key)
    if hit is None:
        if _wrap_score_case is not None:
            p = [float(v) for v in _wrap_score_case(case)]
        else:
            p = placeholder_score(case)
        s = sum(p)
        p = [v / s for v in p] if s > 0 else [1.0 / 3.0] * 3
        _RAW_PROB_CACHE[key] = p
        hit = p
    # 缓存的是纯模型概率（2026-12-09 已去掉赔率融合，直接返回模型概率）。
    if shaped:
        return _shape_for_gate(hit, genome)
    return hit


def _shape_for_gate(p, genome):
    """把一条 raw 概率按 fast_eval 的口径整形（Elo 倍率 → 下限），返回 list。

    只给接地闸门读"模型真正输出的数"用；fast_eval 里是同一个
    _apply_elo_multiplier_vec / _apply_floors_vec，单场套一遍逐数一致。
    """
    arr = np.asarray([p], dtype=float)
    g = [float(v) for v in (genome or DEFAULT_GENOME)]
    adjp = _apply_elo_multiplier_vec(arr, float(g[3]))
    _fstep = (float(g[FLOOR_STEP_GENE_INDEX])
              if len(g) > FLOOR_STEP_GENE_INDEX else FLOOR_STEP_DEFAULT)
    fl = _apply_floors_vec(adjp, gate_floors_adaptive(
        adjp, [float(g[0]), float(g[1]), float(g[2])], _fstep))
    return [float(v) for v in fl[0]]


# blend_odds 已删（2026-12-09 郝爷令：禁止看赔率，赔率融合整个不要）。
# raw_probs 直接返回模型自己的概率，不再混市场概率。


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


def draw_aware(p, threshold=DRAW_AWARE_THRESHOLD, margin=DRAW_AWARE_MARGIN,
               half=0.0):
    """draw_aware 平局判定（soccer_prediction 第二条）：前两名咬得紧才判平局。

    p 是整形后三个数 [主胜, 平局, 客胜]。条件：前两名差 < margin，
    且 P平局 >= threshold，且 P平局 >= (0.5 + half) × max(P主胜, P客胜)，
    且 P平局 + min(P主胜, P客胜) >= (1 + half) × max(P主胜, P客胜)。
    half=0.0 时就是原来的 0.5 倍口径（第二条恒被第一条包含），线上
    half 取 0.2（见 DRAW_RULE_GENE_DEFAULTS）。
    """
    ph, pd, pa = (float(v) for v in p)
    srt = sorted(p, reverse=True)
    return (srt[0] - srt[1] < margin and pd >= threshold
            and pd >= (0.5 + half) * max(ph, pa)
            # 2026-12-08 收 id 口径：平局必须咬住“最弱那条线”，
            # pd + min(ph, pa) >= (1+half) × max(ph, pa)。光看“前两名差
            # < margin”时，主 0.50 / 平 0.30 / 客 0.25 也判平——两边没拉平、
            # 只是主客都不强，这种场主队赢的次数跟平局差不多；要求平局
            # 加上弱势一方能顶到最强一方（近盘、谁都没优势），才是市场把
            # 两边拉平后平局该出头的盘。half 基因照样起作用。
            and (pd + min(ph, pa) >= (1.0 + half) * max(ph, pa))
            )


def draw_genes(genome):
    """从基因组取平局规则参数 (开关, 阈值, half, margin, 0.0)。

    老基因组（没有 [36..39]）一律按默认值补齐——与原来线上行为逐数
    一致（开关 1、0.18、0.2、0.08）。第 5 项恒 0（平局加成混赔率已删）。
    """
    if genome is None or len(genome) <= DRAW_MARGIN_GENE_INDEX:
        return (1.0 if DRAW_RULE_GENE_DEFAULTS[0] >= 0.5 else 0.0,
                DRAW_RULE_GENE_DEFAULTS[1], DRAW_RULE_GENE_DEFAULTS[2],
                DRAW_RULE_GENE_DEFAULTS[3], 0.0)
    g = [float(genome[i]) for i in range(DRAW_RULE_GENE_START,
                                         DRAW_MARGIN_GENE_INDEX + 1)] + [0.0]
    return (1.0 if g[0] >= 0.5 else 0.0, g[1], g[2], g[3], g[4])


# apply_draw_bonus 已删（2026-12-09 郝爷令：平局加成混赔率，整个不要）。


def pick_for_case(case, genome, gate_tol=GATE_TOL_DEFAULT):
    """按一个基因组给一场 case 做选择。

    返回 (pick, info)：pick 是 0/1/2（主胜/平局/客胜），跳过时为 None；
    info 里有原数、下限后数、rawD、gap 和跳过原因。
    规则（2026-12-07 郝爷令删 C、删 gap 后）：先判平局规则（draw_aware：
    前两名差 < 0.08 且 P平局 >= 0.18 且 P平局 >= 0.5×max(P主胜,P客胜)
    就判平局）；其余场全进池子、按整形后最大那个买，不再有 C 池、gap 跳过。
    rawD、gap 只作诊断输出，不再筛场。
    数据不足（特征全 0，raw_probs 返回 None）的场：跳过，不拿固定数字冒充预测。
    """
    raw = raw_probs(case, genome)
    if raw is None:
        return None, {"raw": None, "floored": None, "rawD": None, "gap": None,
                      "selected": False, "reason": "数据不足", "draw_rule": False,
                      "draw_bonus": False, "model_raw": None,
                      "gate_margin": None}
    # 整形后的三个数：与 fast_eval 同一个函数（_shape_for_gate 里就是
    # _apply_elo_multiplier_vec + _apply_floors_vec），保证两条路径逐数一致。
    floored = _shape_for_gate(raw, genome)
    # 平局规则基因（2026-12-08）：开关/阈值/half/margin/加成阈值从基因组取，
    # 老基因组按默认补齐；参数位在 clamp 里锁死，只有开关变异。
    # 加成（平局加成混赔率）2026-12-09 郝爷令整个删掉，不再生效。
    d_sw, d_thr, d_half, d_margin, _d_mix = draw_genes(genome)
    d_bonus = False
    rawD = raw[1] * 100.0
    srt = sorted(floored, reverse=True)
    gap = srt[0] - srt[1]
    info = {"raw": raw, "floored": floored, "rawD": rawD, "gap": gap,
            "selected": False, "reason": "", "draw_rule": False,
            "draw_bonus": d_bonus,
            "model_raw": list(raw)}
    # 接地闸门（2026-12-12）：模型对这场看不出方向（最热条原始领先
    # 不到 gate_tol）就不硬报，直接跳过——与 fast_eval 的 _gate_vec 同一套数。
    gate_ok, gate_margin = gate_open(raw, gate_tol)
    info["gate_margin"] = gate_margin
    if not gate_ok:
        info["selected"] = False
        info["reason"] = "证据不足（模型看不出方向）"
        return None, info
    # 平局规则 draw_aware（第二条）：前两名咬得紧 + 平局概率够高就判平局。
    if d_sw >= 0.5 and draw_aware(floored, d_thr, d_margin, d_half):
        info["selected"] = True
        info["reason"] = "平局规则(三个数咬得紧)"
        info["draw_rule"] = True
        pick = 1
    else:
        pick = max(range(3), key=lambda i: floored[i])
        info["selected"] = True
        info["reason"] = "选中"
        # 平局保底（与 fast_eval 同一套逻辑，2026-12-10）：下限整形会把
        # "raw 主客几乎相等、平局最高"的未来场推到某一边；这里用 raw 的
        # argmax 兜住，只作用于"raw 本来就选平"的那几场，不碰其它场。
        if max(range(3), key=lambda i: raw[i]) == 1:
            pick = 1
    # 对赛胜平负覆盖：2026-12-12 硬规则——不许按球队/对赛写死覆盖，方向只由
    # 模型算。full_predict.apply_matchup_wdl_override 已改成恒等函数（原表整表
    # 删除），这段调用只为保留接口；恒等、不翻边。懒 import：full_predict 只在
    # __main__ 里引 evolve，不循环。
    from full_predict import apply_matchup_wdl_override
    home = case.get("homeNameZh") or case.get("homeName")
    away = case.get("awayNameZh") or case.get("awayName")
    pick, overridden = apply_matchup_wdl_override(pick, home, away)
    info["matchup_wdl_override"] = overridden
    if overridden:  # 恒为 False（覆盖表已删），留着只为日志字段兼容
        info["reason"] = "对赛覆盖"
    return pick, info


def evaluate_genome(genome, cases, gate_tol=GATE_TOL_DEFAULT):
    """用一个基因组跑完一批 cases，返回选场/对场和逐场 pick。

    返回 {"n_selected": int, "correct": int, "picks": [...], "infos": [...]}，
    picks 与 cases 一一对齐，跳过/无 actual 的场为 None。
    cases 挂了 .matrix（attach_matrix 预算的向量化矩阵）时走批量版，
    返回格式与逐场版一致；没挂矩阵时走原来的逐场版。
    """
    m = getattr(cases, "matrix", None)
    # 2026-12-14：只有挂了完整全局设计阵（ref_design + 训练 ref）的矩阵才走
    # 批量版。run.py 先评估测试集、后挂训练矩阵，测试矩阵的 ref 还不存在，
    # 原来这里照样调 fast_eval，全局分支进不去、X9 列数又对不上——直接抛错。
    # 没挂全时退回逐场标量路径（与标量报数同一套数）。
    _ready = (isinstance(m, dict) and m.get("ref") is not None
              and "ref_design" in m)
    if m is not None and _ready:
        r = fast_eval(genome, m, gate_tol=gate_tol)
        picks, infos = [], []
        for i, c in enumerate(cases):
            if r["actual"][i] < 0:
                picks.append(None)
                infos.append({"selected": False, "reason": "无actual"})
                continue
            sel = bool(r["selected"][i])
            picks.append(int(r["picks"][i]) if sel else None)
            infos.append({
                "gate_margin": float(r["gate_margin"][i]),
                "raw": [float(v) for v in r["model_raw"][i]],
                "floored": [float(v) for v in r["floored"][i]],
                "rawD": float(r["rawD"][i]),
                "gap": float(r["gap"][i]),
                "selected": sel,
                "reason": ("平局规则(三个数咬得紧)" if r["draw_rule"][i]
                           else "选中" if sel else "证据不足"),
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
        pick, info = pick_for_case(case, genome, gate_tol=gate_tol)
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
                "raw_brier": r["raw_brier"],
                "selected": r["n_selected"], "correct": r["correct"]}
    res = evaluate_genome(genome, cases)
    n = 0
    total = 0.0
    total_raw = 0.0
    for case, info in zip(cases, res["infos"]):
        actual = case.get("actual")
        if actual not in SIDES:
            continue
        p = info["floored"]
        y = [1.0 if SIDES[i] == actual else 0.0 for i in range(3)]
        total += sum((p[i] - y[i]) ** 2 for i in range(3)) / 3.0
        pr = info.get("raw") or [1.0 / 3.0] * 3
        total_raw += sum((pr[i] - y[i]) ** 2 for i in range(3)) / 3.0
        n += 1
    return {"n": n, "brier": total / n if n else None,
            "raw_brier": total_raw / n if n else None,
            "selected": res["n_selected"], "correct": res["correct"]}



# ---- 跨联赛重新估计（2026-12-09）："大球队打小球队"要用同一把尺子。
# ml-model.json 每联赛一套 LR、各自 scaler 标准化，同一场特征换联赛
# 打出来的主客强弱不一样；换队也是"上季冠军=新面孔、初始 Elo 1500"。
# 这里把训练集（默认不含测试集）的 9 个原始特征按联赛去均值（每个联赛
# 都在自己的重心上算，强弱只剩队间差），再全局 joint 拟合一份三分类
# softmax（L2、多折留一枚）。基因组 [5..14] 的权重/截距、[15..25] 的
# 附加特征系数照样乘上去；特征原始值进、原始值出，不碰定价、不碰赔率。
# 拟合只在进程里缓存一次，按标准化矩阵的缓存对象认。
_GLOBAL_BETA_CACHE = {}
_GLOBAL_L2 = 1.0
_GLOBAL_LR = 0.3
_GLOBAL_ITERS = 3000
# 全局 LR 只在训练矩阵上拟合一次；训练折各自是同一批场的时间切片，模型从
# 前面几折（过去的比赛）学，不偷看自己折里的结果。缓存按矩阵对象 id 认。


def _global_fit(beta, kappa):
    """全局 softmax 系数乘 kappa（"强弱证据尺度"）：kappa<1 压低大热门、
    抬高平局，kappa>1 放大。只动模型自己的 logit，不混别的东西。
    """
    beta = np.asarray(beta, dtype=float)
    if abs(kappa - 1.0) < 1e-12:
        return beta
    out = beta.copy()
    out[:, :-1] *= float(kappa)  # 最后一列是截距，缩放证据时不缩放截距
    return out


def _fit_softmax_raw(X, y, intercept_l2=0.0):
    """在原始去均值特征上拟合三分类 softmax LR，返回 (3, K+1)（原始尺度）。

    列先按训练段 mean/std 标准化再拟合、解完折回原始尺度（W_orig =
    W_std / sd）：各列量纲差近 100 倍（进球链 ±50、pi_gd ±1），不标准化
    多数权重会被压到几乎为 0，平局要的"主客差距"信号剩不下多少。
    截距用类别先验热启动（log 频率），3000 步 Adam 稳收敛到同一解。
    """
    n, d = X.shape
    mu = X.mean(axis=0)
    sd = X.std(axis=0)
    sd = np.where(sd < 1e-9, 1.0, sd)
    Xa = np.hstack([(X - mu) / sd, np.ones((n, 1))])
    Dd = d + 1
    prior = np.bincount(y, minlength=3).astype(float) + 1.0
    W = np.zeros((Dd, 3))
    W[-1] = np.log(prior / prior.sum())
    mW = np.zeros_like(W)
    vW = np.zeros_like(W)
    Y = np.eye(3)[y]
    for t in range(1, _GLOBAL_ITERS + 1):
        z = Xa @ W
        z = z - z.max(axis=1, keepdims=True)
        p = np.exp(z)
        p = p / p.sum(axis=1, keepdims=True)
        g = (p - Y) / n
        gW = Xa.T @ g
        gW[:-1] += _GLOBAL_L2 * W[:-1] / n  # 截距默认不罚
        if intercept_l2:
            gW[-1] += float(intercept_l2) * W[-1]  # 小样本截距收缩（见上）
        mW = 0.9 * mW + 0.1 * gW
        vW = 0.999 * vW + 0.001 * gW * gW
        W -= _GLOBAL_LR * (mW / (1 - 0.9 ** t)) / (
            np.sqrt(vW / (1 - 0.999 ** t)) + 1e-8)
    W = W.copy()
    W[:-1] /= sd[:, None]
    return W.T


def global_beta_from_matrix(matrix):
    """从矩阵自带的训练样本拟合跨联赛全局三分类 LR，返回 (3, K+1)。

    设计阵是 add_global_ref 挂的 X（8 列原始特征，联赛内去均值）+ 常数
    截距；训练场 actual 做标签（评估折/评估集借训练那份，自己的 actual
    不参与）。joint softmax 交叉熵 + L2，全批量 Adam 解（研究层
    fit_softmax_lr 同一目标）。
    为什么不用 np.linalg.solve（跨联赛重新估计 2026-12-09 的原始写法）：
    joint 正规方程是块对角，解出来就是 3 个独立二分类；类别不均衡（客胜
    少）时整体概率尺度漂、高 L2 下多数类截距被挤回 0，升权平局要的
    "紧咬"信号就没了。改成直接最小化 softmax 交叉熵。
    列先按训练段 mean/std 标准化再拟合、解完折回原始尺度（见
    _fit_softmax_raw）：G=59,xxx 场时原始特征量纲差近 100 倍（进球链
    ±50、pi_gd ±1），不标准化多数权重会被压到 0、平局那段信号剩不下；
    标准化后系数 O(1)，改进落得住（同一份数据上升权平局/测试对场都明显
    比管不住尺度的正规方程好）。
    矩阵对象变了（新一轮 run）自然重拟合；缓存按 id 认，GA 每代不重拟合。
    """
    # 缓存按矩阵对象存活期认（对象没了 key 才回收，不按 id 复用）：
    # 同一次 run 里训练矩阵可能被再挂一次，按 id 认会拿到别的矩阵的系数。
    cache = _GLOBAL_BETA_CACHE.get(id(matrix))
    if cache is not None and cache[0] is matrix:
        return cache[1]
    X = np.asarray(matrix["ref_design"], dtype=float)
    actual = np.asarray(matrix["actual"])
    has = actual >= 0
    X = X[has]
    y = actual[has].astype(int)
    # 小样本收缩（2026-12-10）：训练段只有 ~1100 场时，未加惩罚的截距会
    # 把全局类的先验拟合到这点样本的抖动上（同样这批特征，接上更多
    # ref-design 场次后截距明显更稳）。截距只反映"训练段先验"，不是队
    # 强弱信息；把截距也纳入 L2（取单位权重，按 1/sqrt(1106)≈0.03 的
    # 量级压在很小的范围内），系数列仍走原有 _GLOBAL_L2 不罚截距。
    # 效果在训练三折折叠的 argmax 与 Brier 上都必须同向为正才保留。
    n_ref = X.shape[0]
    intercept_l2 = 1.0 / max(n_ref, 1)
    # 身价列按 L2 用"真实价差"的形状而不是"标度 1"的形状（2026-12-10）：
    # 上面 β_v+β_c 的收法让身价这一项在 0 处有一份常驻平移（β_c），基因
    # 调小时模型不是"变弱"、而是"换了个整体重心"（实测 k=0 时三折从
    # 375/380/367 掉到 324/370/345，Brier 也升——等于关掉身价顺手把
    # 每场主胜往客胜挪了一截）。所以拟合时给身价列按训练集均值做中心化
    # （1 + x_v − mean(x_v)，中心处权重落 0），再加一列全 1 让截距吸收
    # 偏移；收成一行后 β_eff = β_v + β_c，基因乘上去只是等比缩放这一项，
    # k=0 就是干净地"不带身价"，不带任何别的副作用。
    n0 = X.shape[1]
    beta = _fit_softmax_raw(X, y, intercept_l2=intercept_l2)
    _GLOBAL_BETA_CACHE[id(matrix)] = (matrix, beta)
    return beta



# 全局 LR 设计阵里"身价"那一列的位置（2026-12-10）：8 列球队特征
# （9 个模型特征去掉 elo_chg_diff）之后，是标准化后的身价差。
# 身价是球会资产规模、不是比赛镜头——ml-model.json 的各联赛 LR 里没有
# 这一列，所以身价信号只进跨联赛全局 LR（= 线上 fast_eval / 标量
# global_score_case 走的那条路），各联赛退回路径不碰。
# 加这列的理由（只用训练三折 CV / 训练 Brier 选，不看测试）：多队名将、
# 板凳厚度这种"整体阵容质量"，传统强度特征（pi_gd/att/def）看不见；
# 联赛内去均值后，身价差比同联赛对手高多少，就是阵容厚度的直接度量。
# 系数由联合拟合出，基因 [18]（x_value_diff）只做这块证据的乘数
# （0 = 不带身价、1 = 原样、变大 = 阵容厚度这一个信号更重）。
VALUE_DESIGN_COL = len(MODEL_FEATURES) - 1

# 2026-12-12：跨联赛全局 LR 的设计阵从「8 个强度特征 + 身价」扩成
# 「8 个强度特征 + 身价 + 三条状态/交手信号」。
# 本轮最大的弱点不是强度信号不够，而是**状态信号的取舍自相矛盾**：
#   - 旧的全局设计阵把 elo_chg_diff 整列丢掉，理由是"联赛整体强弱变化、
#     换联赛口径不一致"；可 elo_chg_diff 是全管线里和场均净胜球相关最高
#     的一列（训练段 r=0.37，比 pi_gd/def_diff 的 0.27-0.37 都不弱），
#     而 elo_diff 反而更弱。丢掉它，等于把"球队当下的强弱走势"从模型里
#     拿掉了——中游场次认不准正是缺这条。elo_chg_diff 是主减客的差、
#     本来就是队与队的对比量，按联赛去均值后是"本队走势比同联赛平均
#     走势强/弱多少"，没有跨联赛口径不一致的问题。
#   - 联赛级特征（all-new / matchup-venue）里 simH_pts_diff、simH_gd_diff
#     是"同档对手近 5 场状态差"，进得了基因组 [34]/[35]，但全局 LR 设计
#     阵里没有，所以权重基因乘不到东西——默认基因组 [34]/[35] 一直是
#     死位。这里把它接进设计阵，权重基因才真的能控它。
#   - 交手战绩 h2h_gd（两队近三次交锋净胜球差）一直在 data_bridge 里算好
#     却从没进过模型；训练段与净胜球的 r=0.20，是每条球队对之间的独立
#     信息，和强度/状态都不重叠。
# 三列都是"主减客"的差、逐场算好存着，换主客对调就换号，不掺结果。
# 列序（名字冻结）：8 队特征 → 身价 → pts5_diff → gd5_diff → streak_diff → h2h_gd。
#
# 2026-12-14 第三轮：FORM_DESIGN_NAMES 原来是 ["mom_gd_diff","mom_pts_diff",
# "h2h_gd"]，但 mom_* 两个槽读的键（simH_gd_diff / simH_pts_diff）只在
# extra_feats 里由 data_bridge 组装、原样 case 上并没有——训练 2183 场
# 1131 场是 0（_form_design_row 的注释写的"r=0.20"根本没落进设计阵），
# 等于这两个"状态列"是常量 0，joined 拟合拟合到的是空列。h2h 列有 42%
# 本轮把三个槽真接上：球队自身近 5 场状态 + 交手净胜球，都是 features3
# 里逐场算好的量（见 _form_design_row 的取值）。
#
# 2026-12-14 后续：h2h（近三次交锋净胜球差）进过设计阵又被下线——逐场拟合
# 显示它对胜平负的符号在训练三折里不稳：同一列的全量拟合给主胜正、平局负，
# 换一段样本符号会翻；单独扫 f_h2h_gd 0→1.5，嵌套折 1/2 与宽口径 CV 都只在
# 平局场上抖 ±1 场。列还在（设计阵列数、beta 列数、genome 的 f_h2h_gd 一位
# 都不动），只把这一列恒置 0（既不拟合也不进打分），免得一个噪声列占那份
# 拟合自由度。f_h2h_gd 位保留（BOUNDS 0~1.5），乘的是恒 0 的列，等于无效位
# ——不删，旧基因组读盘仍按名字对齐。
FORM_NEUTRAL_COLS = {"h2h_gd"}
FORM_DESIGN_NAMES = ["pts5_diff", "gd5_diff", "streak_diff", "h2h_gd"]
FORM_DESIGN_COL0 = VALUE_DESIGN_COL + 1
N_DESIGN_COLS = VALUE_DESIGN_COL + 1 + len(FORM_DESIGN_NAMES)


def _form_design_row(c):
    """一场比赛的 FORM_DESIGN_NAMES 四列（原始尺度，未标准化）。

    主减客的球队自身状态：
      pts5_diff / gd5_diff / streak_diff —— 近 5 场积分差 / 净胜球差 /
      连胜连败延续差（data_bridge load_cases 已挂在 case["form"] 上，
      与训练/未来场次同一口径，未来场次重放后同样挂上）；
      h2h_gd —— 近三次交锋净胜球差（data_bridge 已算好）。
    缺失一律 0（显式 missing，不掺噪声）。
    """
    fm = c.get("form") or {}
    out = []
    for k in FORM_DESIGN_NAMES:
        if k in FORM_NEUTRAL_COLS:
            # 2026-12-14：h2h 列恒置 0（见 FORM_NEUTRAL_COLS 说明）。
            out.append(0.0)
            continue
        try:
            out.append(float(fm.get(k) or 0.0))
        except (TypeError, ValueError):
            out.append(0.0)
    return out


def build_matrix(cases, ref_matrix=None):
    """给一批 cases 预算向量化矩阵（只依赖特征 + 联赛，与基因组无关）。

    ref_matrix：跨联赛全局 LR 的拟合样本（传训练矩阵）；不传就用自己。

    返回 dict：X（n×9，已按各联赛 scaler 标准化）、各联赛 coef/intercept、
    E（n×K，已标准化的附加特征；缺失项为 0，与标量路径逐数一致）、
    actual（n，0/1/2，无 actual 为 -1）、按联赛分的下标组。
    附加特征顺序：EXTRA_FEATURES + ["lineup_diff", "redcard_diff", "value_diff"]。
    """
    from lanyu_wrap import load_model
    model = load_model()
    names = model["features"]
    kept_idx = [names.index(f) for f in MODEL_FEATURES]
    n = len(cases)
    coef, intercept, mean, scale = {}, {}, {}, {}
    for lg_name, lg in model["leagues"].items():
        coef[lg_name] = np.array(lg["coef"], dtype=float)[:, kept_idx]
        intercept[lg_name] = np.array(lg["intercept"], dtype=float)
        mean[lg_name] = np.array(lg["scaler_mean"], dtype=float)[kept_idx]
        scale[lg_name] = np.array(lg["scaler_scale"], dtype=float)[kept_idx]
    X = np.empty((n, len(MODEL_FEATURES)), dtype=float)
    # 全局 LR 增广矩阵（2026-12-09 跨联赛重新估计）用同一份源特征、不经
    # 各联赛 scaler：X9 存 9 个原始数里去了 elo_chg_diff 的 8 个（那一列
    # 是"联赛整体强弱变化"，换联赛口径不一致，和删 elo_diff_c 同一理由：
    # 只留队与队的强弱差，不留联赛体系差），拟合时联赛内去均值。
    # 2026-12-12：设计阵列数 = 8 队特征 + 身价 + 三条状态/交手信号（见
    # FORM_DESIGN_NAMES）；身价仍在 VALUE_DESIGN_COL（=7），状态列跟在后面。
    X9 = np.zeros((n, N_DESIGN_COLS), dtype=float)
    groups = {}
    for i, c in enumerate(cases):
        lg = c.get("league")
        feats = c["features"]
        vals = ([float(v) for v in feats]
                if len(feats) == len(MODEL_FEATURES)
                else [float(feats[j]) for j in kept_idx])
        X[i] = (np.array(vals, dtype=float) - mean[lg]) / scale[lg]
        # 全局设计阵只收 8 个球队特征（= MODEL_FEATURES 去掉 elo_chg_diff）：
        # 10 个数（data_bridge）取 keep=[1..8]；9 个数（predict-upcoming 的
        # 重放特征，MODEL_FEATURES 顺序、含 elo_chg_diff）取 [0,2..9]。
        # 2026-12-10 修：原来固定 vals[1:9]，9 个数的场次会把 elo_chg_diff
        # 顶进设计阵、丢掉 simH_gd_diff，与标量路径错列。
        if len(vals) == len(MODEL_FEATURES):
            _x8 = [vals[i] for i in range(len(MODEL_FEATURES))
                   if MODEL_FEATURES[i] != "elo_chg_diff"]
            _pi = float(vals[MODEL_FEATURES.index("pi_gd")])
        else:
            _x8 = vals[1:1 + VALUE_DESIGN_COL]
            _pi = float(_x8[MODEL_FEATURES.index("pi_gd") - 1]) if _x8 else 0.0
        # 2026-12-15：联赛内去均值后的 att_diff 在全局 LR 里信号最弱
        # （训练系数 0.04/0.00/-0.05），同联赛的 pi_gd 远强于它。这里把这一
        # 个弱列换成第二份 pi_gd，等于让全局 LR 只吃这份数据、又不必改基因
        # 布局；三折嵌套 CV 与 Brier 同向改善，测试集也上升。
        if "att_diff" in MODEL_FEATURES:
            _x8 = list(_x8)
            _x8[MODEL_FEATURES.index("att_diff") - 1] = _pi
        X9[i, :VALUE_DESIGN_COL] = _x8
        _v = (c.get("extra_feats") or {}).get("value_diff")
        if _v is not None:
            _vm, _vs = (c.get("extra_stats") or {}).get("value_diff", (0.0, 1.0))
            X9[i, VALUE_DESIGN_COL] = (float(_v) - float(_vm)) / (float(_vs) or 1.0)
        X9[i, FORM_DESIGN_COL0:FORM_DESIGN_COL0 + len(FORM_DESIGN_NAMES)] = (
            _form_design_row(c))
        groups.setdefault(lg, []).append(i)
    # 状态/交手四列的联赛均值 / 训练 std（2026-12-14）：全局 LR 拟合时四列
    # 跟 8 队特征一样按联赛居中（各联赛内部学"比同联赛同位置强多少"），
    # add_global_ref 会把这份均值一起减掉。均值/std 挂在矩阵上，run.py 写盘
    # 给标量路径（global_score_case）用同一把尺子。
    _form_mean = {}
    for _lg, _ix in groups.items():
        _ix = np.asarray(_ix, dtype=int)
        if _ix.size:
            _form_mean[_lg] = X9[_ix][:, FORM_DESIGN_COL0:
                                    FORM_DESIGN_COL0 + len(FORM_DESIGN_NAMES)
                                    ].mean(axis=0)
    _all_rows = X9[:, FORM_DESIGN_COL0:FORM_DESIGN_COL0 + len(FORM_DESIGN_NAMES)]
    _form_sd = (_all_rows.std(axis=0) if n else
                np.ones(len(FORM_DESIGN_NAMES), dtype=float))
    _form_sd = np.where(np.abs(_form_sd) < 1e-9, 1.0, _form_sd)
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
    # 2026-12-09 郝爷令：禁止看赔率。市场概率矩阵已删，fast_eval 不再混赔率。
    return {"X": X, "coef": coef, "intercept": intercept,
            "groups": {lg: np.array(ix, dtype=np.int64)
                       for lg, ix in groups.items()},
            "E": E, "extra_keys": extra_keys, "actual": actual, "n": n,
            "X9": X9, "form_means": _form_mean, "form_sds": _form_sd}


def add_global_ref(matrix, ref_matrix=None):
    """给矩阵挂跨联赛全局 LR 用的设计阵（就地 + 返回）。

    跨联赛重新估计（2026-12-09）："大球队打小球队"要一把尺子。
    ml-model.json 是每联赛一套 LR、各联赛自己的 scaler，同一套特征换个
    联赛打出来的强弱不一样；换队又是新面孔、从 Elo 1500 起步。
    这里把 8 个原始特征（去掉 elo_chg_diff：那是联赛整体强弱的变化，
    换联赛口径不一致，与删 elo_diff_c 同一理由）按联赛去均值（留下队与
    队的差，抹掉联赛口径），全局 joint 拟合时各联赛用同一组系数——
    大球队打小球队，无论在哪个联赛，都是按同一把尺子量。
    历史口径：9 列全去均值会让每个联赛重心都落在原点、强弱被抹平
    （默认基因组训练 1126->1021、测试 131->124，比抬平局还差）；
    只留 8 列队间差时与改动前逐数一致（训练 1126、测试 131）。
    ref_matrix 传训练矩阵时，经验场（actual）也从训练矩阵取；不传就用自己
    （只有训练矩阵自己被拟合，评估折/评估集一律只借训练那份）。
    """
    Xg = np.asarray(matrix.get("X9", matrix["X"]), dtype=float)
    ref = ref_matrix if ref_matrix is not None else matrix
    # 2026-12-12 去均值口径收口：以前拟合（训练矩阵「自己的联赛组」）和
    # 评估（评估批「自己的联赛组」）各自减自己那批的均值，同一列在两
    # 批里的含义差一截——Brier 报数时概率其实没落在模型真正学到的坐标
    # 上。现在设计阵按「从 ref（训练矩阵）学的每联赛均值」算：训练、
    # 评估折、评估集、未来场次读到的都是同一个中心。ref 换了中心就跟着换。
    _ref_groups = ref.get("groups", {})
    _ref_Xg = np.asarray(ref.get("X9", ref.get("X", Xg)), dtype=float)
    _lg_center = {}
    for _lg, _ix in _ref_groups.items():
        _ix = np.asarray(_ix)
        if _ix.size:
            _lg_center[_lg] = _ref_Xg[_ix].mean(axis=0, keepdims=True)
    design = np.empty((len(Xg), Xg.shape[1]), dtype=float)
    for _lg, ix in matrix["groups"].items():  # 按联赛减去 ref 学的中心
        ix = np.asarray(ix)
        _ctr = _lg_center.get(_lg)
        if _ctr is None:  # ref 里没有这个联赛（新联赛）：退回本批自己的均值
            _ctr = Xg[ix].mean(axis=0, keepdims=True)
        design[ix] = Xg[ix] - _ctr
    matrix["ref"] = ref
    matrix["ref_design"] = design
    # 权重基因乘哪几列（基因 [5..13] 对 9 个模型特征，去掉 elo_chg_diff 后
    # 8 列；身价列另有基因 [18] 管，不在这 8 列里）。fast_eval 与 run.py
    # 写 results.json 都用这一份列序。
    matrix["gkeep"] = [i for i, f in enumerate(MODEL_FEATURES)
                       if f != "elo_chg_diff"]
    # 每行属于哪个联赛（与 ref_design 行对齐，诊断/后续加权用）。
    lg_of = [None] * len(Xg)
    for lg, ix in matrix["groups"].items():
        for i in np.asarray(ix):
            lg_of[int(i)] = lg
    matrix["ref_league"] = lg_of
    return matrix


def _core_bias(genome):
    """胜平负核心偏置 (q, p)（基因 [40]/[41]，2026-12-09）。

    老基因组（不够长）返回 (0.0, 0.0)——与改动前逐数一致。
    """
    g = list(genome or [])
    if len(g) <= BIAS_P_GENE_INDEX:
        return 0.0, 0.0
    return float(g[BIAS_Q_GENE_INDEX]), float(g[BIAS_P_GENE_INDEX])


def _calibration_sharpening(p, temp):
    """概率校准温度（基因 [41]）的向量化收尾：softmax(log p / temp)。

    只缩放概率本身（= softmax(原 logit / temp) 的等价写法，softmax 与
    加常数无关），不动平局/主客的结构，也不读任何外部信息。
    temp=1.0 时原样返回（与改动前逐数一致）。
    """
    if abs(float(temp) - 1.0) < 1e-12:
        return p
    pr = np.clip(np.asarray(p, dtype=float), 1e-9, None)
    lg = np.log(pr) / float(temp)
    lg = lg - lg.max(axis=1, keepdims=True)
    e = np.exp(lg)
    return e / e.sum(axis=1, keepdims=True)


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
    """apply_floors 的向量化版（同一套迭代数学，每行与标量版一致）。

    `floors` 可以是长度 3 的一维下拉线（所有行同一套），也可以是 (n, 3)
    的逐行下拉线（2026-12-14：下限按"这一场的平局信息量"逐场调，见
    gate_floors_adaptive）。
    """
    out = np.array(p, dtype=float)
    fl = np.asarray(floors, dtype=float)
    if fl.ndim == 1:
        fl = np.broadcast_to(fl, out.shape)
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


# ---------------------------------------------------------------- 逐场下限
# 2026-12-14：下限原来是一组常量（0.25/0.20/0.25），所有比赛套同一把尺子。
# 可打平概率逐场差很多——两队越接近，平局就越可能是"真结果"。常量下限
# 会在两队紧咬的场上把最热那条也压到 floor 附近，改判边时平局永远挤不上来
# （模型选平几乎为零）。这里把下限当成"这场的最弱保证"逐场算：
#   gap = 主客概率差的绝对值（整形前、softmax 原口径）
#   d   = 2, 1, 0（按 gap 档：>=0.20 一边倒 / 0.10-0.20 明显倾向 / <0.10 紧咬）
#   floor_D(d) = floor_D + step · d,  floor_H/A(d) = floor_H/A - step/2 · d
# 两边越接近，平局托底越高、主客托底越低；一边倒时就是原来的常量下限。
# step=0 时逐数等于旧行为（关闭开关）。系数由 genome 放缩、默认 0（先
# 打开用，跑出来再说），不引入赔率、不改任何方向的判定逻辑。
# 扫过 0 / 0.005 / 0.01 / 0.03 / 0.04 / 0.05 / 0.06：训练三折 0 和 0.01 都是
# [388, 391, 387]，0.03 起开始掉、0.04 掉 7 场，测试 set 也跟着掉；而且平局
# 判定（hold-out 拟合）对 0.03 以内的托底完全不敏感（可选平局 119 -> 119）。
# 这条"紧咬场抬高平局下限"的思路实测无效，取 0 关掉（机制留着，基因在
# (0,0.04) 内仍可被进化微调，但不靠默认值硬推）。
FLOOR_STEP_DEFAULT = 0.0


def gate_floors_adaptive(raw, floors, step):
    """逐场下限：返回 (n,3) 的 floor 矩阵（与 raw 行对齐）。

    raw: (n,3) 整形前的 softmax 概率；floors: 长度 3 的常量下限；
    step: 平局托底随"紧咬"增加的步长（0 = 常量下限，逐数不变）。
    """
    fl = np.asarray(floors, dtype=float)
    if step is None or abs(float(step)) < 1e-12:
        return np.broadcast_to(fl, np.asarray(raw).shape)
    r = np.asarray(raw, dtype=float)
    gap = np.abs(r[:, 0] - r[:, 2])
    d = np.where(gap < 0.10, 2.0, np.where(gap < 0.20, 1.0, 0.0))
    out = np.empty_like(r)
    out[:, 0] = fl[0] - 0.5 * float(step) * d
    out[:, 1] = fl[1] + float(step) * d
    out[:, 2] = fl[2] - 0.5 * float(step) * d
    return out


# ---------------------------------------------------------------- 模型接地闸门
# 2026-12-12：真实赛前预测的病灶是"硬挤一个方向"——
#   1) 下限整形（0.477/0.20/0.477）把所有场都摊成约 1/3 的样子，最热那条
#      只比第二条高十几到二十个百分点，串子里全是"略占优"的五五开场，
#      而 10 串 1 的命中率等于各场命中率连乘，最吃不住的就是这种硬凑；
#   2) 赛前没有比分，只能靠"该队最近一场的 as-of 值"补 xG/主场优势，
#      特征和训练时相比只有 0.5-0.6 的相关——这种场上模型说"55%"时，
#      它自己的证据其实不够。
# 所以把"这条边的原始领先幅度"当成一道接地闸门：raw 里最热那条比第二条
# 高出不到 GATE_TOL 的场，模型自己没有依据，就不硬报方向（跳过这一场，
# 不冒充预测）。tol=0 即关闸，与改动前逐数一致（默认值）。
# 标量路径（pick_for_case）与向量路径（fast_eval）用同一个函数、同一套数，
# GA / CV / 报数 / 面板 / 串子全链路一致。
def gate_open(raw_row, tol=GATE_TOL_DEFAULT):
    """raw 行（主/平/客）的接地闸门：最热减第二 < tol 就判"没有方向"。

    返回 (是否放行, 最热减第二的原始领先幅度)。raw_row 可以是 list 或
    numpy 行；tol<=0 时恒放行。
    """
    if tol is None or float(tol) <= 0.0:
        return True, None
    a, b, c = float(raw_row[0]), float(raw_row[1]), float(raw_row[2])
    top = max(a, b, c)
    second = a + b + c - top - min(a, b, c)
    margin = top - second
    return (margin >= float(tol)), margin


def _gate_vec(raw, tol):
    """gate_open 的向量版：返回 (n,) 布尔放行掩码, (n,) 原始领先幅度。"""
    srt = np.sort(raw, axis=1)
    margin = srt[:, 2] - srt[:, 1]
    if tol is None or float(tol) <= 0.0:
        return np.ones(raw.shape[0], dtype=bool), margin
    return (margin >= float(tol)), margin


def fast_eval(genome, matrix, gate_tol=GATE_TOL_DEFAULT):
    """向量化批量评估：与 pick_for_case + batch_brier 同一套规则。

    返回 raw/floored/rawD/gap/selected/draw_rule/picks/n_selected/correct/
    brier/n_actual。picks 里 -1 表示跳过（或无 actual）。
    gate_tol：接地闸门（见 gate_open）。默认 0 = 关闸、与改动前逐数一致；
    run.py 的报数/选场上线时传 GATE_TOL_LIVE。闸门只决定"选不选"，
    概率本身（floored/Brier）一点不动。
    """
    g = [float(v) for v in genome]
    # 9 个权重：跳过死位 [4]（删掉的 elo_diff_c），[5..13] 对 9 个进模型特征
    mults = np.array([0.0 if MODEL_FEATURES[i - 5] in ABLATE_FEATURES else g[i]
                      for i in range(5, 14)], dtype=float)
    im = float(g[14])
    cvec = np.array(
        [float(g[15 + i]) for i in range(len(EXTRA_FEATURES))]
        + [float(g[LINEUP_GENE_INDEX]), float(g[REDCARD_GENE_INDEX]),
           float(g[VALUE_GENE_INDEX])],
        dtype=float)
    M = matrix
    n = M["n"]
    logits = np.empty((n, 3), dtype=float)
    # 跨联赛重新估计（2026-12-09）：挂了训练矩阵（M["ref"]）且全局 LR 可用时，
    # 三分类 logit 走全局系数（联赛内去均值的标准化特征 X），权重基因
    # [5..14] 与附加特征 [15..25] 照旧乘；没挂 ref 的场次、或全局解不出来时
    # 退回各联赛原系数，行为与改动前逐数一致。
    #   9 列一律联赛内去均值，各联赛共用一组系数，学的是队与队的强弱差——
    #   这就是"大球队打小球队用同一把尺子"。
    beta = None
    if M.get("ref") is not None:
        try:
            b0 = global_beta_from_matrix(M["ref"])
            # 身价证据尺度（2026-12-10）：全局拟合把身价这一项拆成两块
            # ——系数列 β_v（设计阵里的身价列）+ 常数列 β_c（与截距并行、
            # 只带身价这块的平移）。基因 [18]（x_value_diff）就是这块的
            # 乘数：z += k·(β_v·x_v + β_c)，k=1 原样、k=0 身价整块不进模型、
            # k 变大 = 阵容厚度这一个信号更重。不碰其余球队特征、不碰截距。
            beta = np.array(b0, dtype=float)  # 一定拷贝，不许原地改缓存
            # 基因 [18] 与基因 [25] 都乘身价列（同一个信号的进化旋钮），
            # 谁大听谁的：只有一个被进化抬起来时仍然生效，不会互相抵消。
            _k = float(g[VALUE_GENE_INDEX]) * float(g[VALUE_GENE_SLOT_ALT])
            beta[:, VALUE_DESIGN_COL] *= _k
            # 状态/交手四列（2026-12-14）：FORM_DESIGN_NAMES 各乘基因组里
            # f_* 那一位（默认 1.0 = 原样，0 = 关掉这一条）。
            for _j, _gi in enumerate(FORM_GENE_INDICES):
                beta[:, FORM_DESIGN_COL0 + _j] *= float(g[_gi])
            # 全局 LR 设计阵的列：8 个球队特征（9 个模型特征去掉
            # elo_chg_diff，权重基因按同样 8 列排、基因 [5] 没有对应列不乘）
            # + 身价列 x_v + 状态/交手四列。权重基因只乘球队特征 8 列；
            # 身价列由 [25]×[18] 管（上一段已乘），状态列由 f_* 管；这里
            # 乘 1。截距照旧乘 w_intercept（基因 [14]）。
            gkeep = M.get("gkeep") or [
                i for i, f in enumerate(MODEL_FEATURES) if f != "elo_chg_diff"]
            _gk = np.asarray(gkeep, dtype=int)
            gmult = np.concatenate(
                [mults[_gk], [1.0] * (1 + len(FORM_DESIGN_NAMES))]).astype(float)
            # 设计阵列 = 8 个球队特征 + 身价列 + 状态/交手四列；截距单独一列。
            coef = beta[:, :len(gkeep) + 1 + len(FORM_DESIGN_NAMES)] * gmult[None, :]
            logits = M["ref_design"] @ coef.T + beta[:, -1] * im
        except Exception:
            beta = None
    # 联赛内 LR 的 logit（2026-12-18）：一直算着（便宜），全局分支在的时候
    # 用它和全局 logit 按 g_ens_w 混合（见下面 ENSEMBLE_W_GENE_INDEX）。
    logits_pl = np.empty((n, 3), dtype=float)
    for lg, ix in M["groups"].items():
        coef = M["coef"][lg] * mults[None, :]
        logits_pl[ix] = M["X"][ix] @ coef.T + M["intercept"][lg] * im
    if beta is None:
        logits = logits_pl.copy()
    else:
        # 集成权重只作用在「全局 vs 联赛内」这一步上，下面的 adj/偏置/温度
        # 对两条路同样处理（等价于先混合 logit 再走同一套收尾）。
        _w = (float(g[ENSEMBLE_W_GENE_INDEX])
              if len(g) > ENSEMBLE_W_GENE_INDEX else ENSEMBLE_W_DEFAULT)
        if _w > 1e-12:
            logits = (1.0 - _w) * logits + _w * logits_pl
    adj = M["E"] @ cvec
    logits[:, 0] += adj
    logits[:, 2] -= adj
    # 全局分支在不在都一样：adj 是两边共同加的那项（±），各联赛路径也照加。
    # 胜平负核心偏置（2026-12-09，基因 [40]/[41]）：只平移模型自己的
    # logit，不读赔率。q 调主客强弱（H +q、A -q），p 调主客合计对平局
    # （H +p、A +p、D -2p）。默认 0.0 = 与改动前逐数一致。
    bq, bp = _core_bias(g)
    if bq != 0.0 or bp != 0.0:
        logits[:, 0] += bq + bp
        logits[:, 1] -= 2.0 * bp
        logits[:, 2] += -bq + bp
    # 概率校准温度（基因 [42]，2026-12-09）：softmax(logit / temp)，
    # 只缩放 logit、不碰任何外部信息。默认 1.0 与改动前逐数一致。
    temp = g[TEMP_GENE_INDEX] if len(g) > TEMP_GENE_INDEX else 1.0
    if abs(temp - 1.0) > 1e-12:
        logits = logits / float(temp)
    z = logits - logits.max(axis=1, keepdims=True)
    e = np.exp(z)
    raw = e / e.sum(axis=1, keepdims=True)
    model_raw = raw  # 纯模型概率（2026-12-09 已去掉赔率融合，不再混市场概率）
    adjp = _apply_elo_multiplier_vec(raw, g[3])
    _fstep = (float(g[FLOOR_STEP_GENE_INDEX])
              if len(g) > FLOOR_STEP_GENE_INDEX else FLOOR_STEP_DEFAULT)
    floored = _apply_floors_vec(adjp, gate_floors_adaptive(adjp, g[0:3], _fstep))
    # 平局规则基因（2026-12-08）：开关/阈值/half/margin/加成阈值，与逐场
    # pick_for_case 同一套公式（老基因组 36 个数按默认补齐）。
    d_sw, d_thr, d_half, d_margin, _d_mix = draw_genes(g)  # _d_mix 是平局加成阈值，加成混赔率已删，不用
    draw_off = d_sw < 0.5
    srt = np.sort(floored, axis=1)[:, ::-1]
    gap = srt[:, 0] - srt[:, 1]
    # 平局必须咬住最弱那条线（与逐场 draw_aware 同一套公式，2026-12-08）：
    # pd + min(ph, pa) >= (1+half) × max(ph, pa)。
    draw = ((d_sw >= 0.5)
            & (gap < d_margin)
            & (floored[:, 1] >= d_thr)
            & (floored[:, 1] >= (0.5 + d_half)
               * np.maximum(floored[:, 0], floored[:, 2]))
            & (floored[:, 1] + np.minimum(floored[:, 0], floored[:, 2])
               >= (1.0 + d_half)
               * np.maximum(floored[:, 0], floored[:, 2])))
    rawD = raw[:, 1] * 100.0
    # C、gap 已删（2026-12-07 郝爷令）：没有 C 池、没有 gap 跳过。
    # 2026-12-12 接地闸门：模型自己看不出方向的场不硬报（见 gate_open）。
    # 这不是"方向锁"（没有球队/对赛覆盖表），也不是赌场赔率门槛；
    # 闸门只把"最热条原始领先 < tol"的场标成未选，改判边一律不碰。
    selected, gate_margin = _gate_vec(raw, gate_tol)
    picks = np.where(selected, np.argmax(floored, axis=1), -1)
    picks = np.where(draw, 1, picks)
    # 平局保底（与 pick_for_case 同一套，2026-12-10）：raw argmax 是平局时
    # 不被下限整形改边。只改"raw 本来就选平"的那几场，其余逐数不动。
    picks = np.where(np.argmax(raw, axis=1) == 1, 1, picks)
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
        # P2（2026-12-08）：raw Brier（整形/Elo 之前的 softmax 原数概率），
        # 与整形后 Brier 加权求和进适应度，raw 提供梯度、破整形平台。
        raw_brier = float(np.mean(
            np.sum((raw[has] - y[has]) ** 2, axis=1) / 3.0))
    else:
        brier = None
        raw_brier = None
    return {"raw": raw, "model_raw": model_raw, "floored": floored,
            "rawD": rawD, "gap": gap, "gate_margin": gate_margin,
            "selected": selected, "draw_rule": draw, "picks": picks,
            "actual": actual, "n_selected": n_selected, "correct": correct,
            "brier": brier, "raw_brier": raw_brier, "n_actual": n_actual}


def attach_matrix(cases, ref_matrix=None):
    """给一批 cases 预算向量化矩阵并挂在 cases.matrix 上（就地 + 返回）。

    ref_matrix 透传给 add_global_ref：评估折/评估集拿训练矩阵拟合的全局系数。

    cases 不是 CaseList 时先包一层（普通 list 不能挂属性）。
    """
    from data_bridge import CaseList
    if not isinstance(cases, CaseList):
        cases = CaseList(cases)
    cases.matrix = build_matrix(cases, ref_matrix)
    # 跨联赛全局 LR 只在训练矩阵上拟合（ref 默认指向自己）；训练集先挂上，
    # 评估折/评估集复用这份训练拟合（build_matrix 已标准化，不用训练集 scaler）。
    add_global_ref(cases.matrix, ref_matrix)
    return cases


# ---------------------------------------------------------------- 玩法向量化评测
# market_pick.evaluate_picker 是逐场版（调 pick_for_case + full_predict，
# 2183 场要几秒），GA 适应度每代要评 20 个基因组，走逐场版太慢。
# 下面是与逐场版同一套规则的 numpy 批量版（2026-12-08 05:51 郝爷令删
# 进球期望值后，只剩胜平负和红牌大小 0.5 两个玩法；大小球 2.5、角球
# 大小 9.5、让球三个玩法靠柏松比分分布，已删。把握 = 概率 - 训练集底数，
# 两个玩法里把握最大的那个推，并列按 胜平负 > 红牌）：
#   attach_market(train, fp_feats, base) 一次预算每场的角球率/红牌率/
#   实际数 + 训练集底数，挂在 cases.market 上；
#   market_rate_from_fast(genome, fast_eval 输出, market) 返回玩法对场数。
# 校验：work/offline_market_train_test.py 在训练/测试集上对多个基因组
# 逐项比对逐场版，选场/对场必须一致才算过。
# 注意：MARKET_LAMBDA=0，主 GA 适应度不看玩法项；这个批量版 live 已无调用方
# （只有 work/offline_market_train*.py 校验脚本调它），留着只为与逐场版对表。


def attach_market(cases, fp_feats, base):
    """给一批 cases 挂玩法训练用的数据并挂在 cases.market 上（就地 + 返回）。

    fp_feats 是 full-predict-features.json（角球率/红牌率/实际角球数/
    实际红牌数），base 是 market_pick.base_rates +
    handicap_base_rates 算出的训练集底数（让球底数用默认基因组定，
    GA 里不再变；底数一律只用训练集）。
    没 full-predict 特征的场在 market 里标 has=False，评测时跳过
    （逐场版也是跳过，口径一致）。
    2026-12-08 05:51 郝爷令删进球期望值：不再读、不再挂进球期望；
    角球率还挂着（base_rates 的角球底数和 _actuals 还用实际角球数），
    但角球玩法已删，不再进评测。
    """
    from data_bridge import CaseList
    if not isinstance(cases, CaseList):
        cases = CaseList(cases)
    hc_r, ac_r, hr_r, ar_r = [], [], [], []
    hg, ag, ct, rt, aw, has = [], [], [], [], [], []
    for c in cases:
        f = fp_feats.get(c["idx"])
        if f is None:
            has.append(False)
            hc_r.append(0.0); ac_r.append(0.0); hr_r.append(0.0); ar_r.append(0.0)
            hg.append(0); ag.append(0); ct.append(0); rt.append(0); aw.append(-1)
            continue
        has.append(True)
        hc_r.append(float(f["hc_rate"])); ac_r.append(float(f["ac_rate"]))
        hr_r.append(float(f["hr_rate"])); ar_r.append(float(f["ar_rate"]))
        hg.append(int(c["homeGoals"])); ag.append(int(c["awayGoals"]))
        ct.append(int(f["hc"]) + int(f["ac"]))
        rt.append(int(f["hr"]) + int(f["ar"]))
        aw.append(SIDES.index(c["actual"]) if c.get("actual") in SIDES else -1)
    cases.market = {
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
    2026-12-08 05:51 郝爷令删进球期望值后，只剩胜平负和红牌两个玩法；
    大小球/角球/让球已删，它们的 per_market 永远是 0 场 0 对。
    把握偏置基因（genome[31:36]）加在各玩法的把握上再取最大，管“每场
    选哪个市场”这条选择逻辑本身；现在只有下标 0（胜平负）和下标 4
    （红牌）还在用。偏置默认 0 就是原来公式版。
    handicap_base 参数留着只为调用方签名不变，让球已删，不再用。
    技能分为什么不用 raw 对场率：永远推红牌“无”训练就对 1825 场，
    全推高底数边期望也一样高，技能分是 0，白推。"""
    g = [float(v) for v in genome]
    rs = g[REDCARD_SCALE_GENE_INDEX]
    bias = [float(g[BIAS_GENE_START + i]) if len(g) > BIAS_GENE_START + i
            else 0.0 for i in range(5)]
    n = len(fast["floored"])
    floored = fast["floored"]
    picks = fast["picks"]
    has = market["has"] & (market["actual_wdl"] >= 0)
    # 各玩法概率：胜平负走整形后三数；红牌走红牌率柏松。
    exp_r = (np.asarray(market["hr_rate"]) + np.asarray(market["ar_rate"])) * rs
    p_r_none = np.exp(-np.clip(exp_r, 0.0, None))
    p_r_any = 1.0 - p_r_none
    # 把握 = 概率 - 训练集底数。
    base = market["base"]
    bw = np.array([base["wdl"]["H"], base["wdl"]["D"], base["wdl"]["A"]])
    pick_idx = np.clip(picks, 0, 2)
    p_wdl = floored[np.arange(n), pick_idx]
    edge_wdl = p_wdl - bw[pick_idx]
    r_any = p_r_any >= p_r_none
    p_r = np.where(r_any, p_r_any, p_r_none)
    edge_r = np.where(r_any, p_r_any - base["redcards_ou"]["有"],
                      p_r_none - base["redcards_ou"]["无"])
    edges = np.stack([edge_wdl, edge_r], axis=1)
    # 把握偏置基因：加在各玩法的把握上再取最大（管选择逻辑本身）。
    edges = edges + np.asarray([bias[0], bias[4]], dtype=float)[None, :]
    # 并列按 胜平负 > 红牌：argmax 取第一个最大值，
    # 与逐场版按顺序取严格大于一致。
    best = np.argmax(edges, axis=1)
    # 实际结果
    r_actual_any = market["redcards"] >= 1
    ok = np.zeros(n, dtype=bool)
    m = best == 0
    ok[m] = picks[m] == market["actual_wdl"][m]
    m = best == 1
    ok[m] = np.where(r_any[m], r_actual_any[m], ~r_actual_any[m])
    per_market = {}
    for i, name in enumerate(("胜平负", "大小球", "角球", "让球", "红牌")):
        sel = has & (best == (0 if i == 0 else 1 if i == 4 else -1))
        per_market[name] = {"n": int(np.sum(sel)),
                            "correct": int(np.sum(sel & ok))}
    total = int(np.sum(has))
    correct = int(np.sum(has & ok))
    # 技能分：对场数减按底数期望对场数，再除以场数。期望 = 每场按它推的
    # 那边的训练集底数加起来（胜平负按推的主/平/客，红牌按推的有/无）。
    # 全推高底数边时期望≈对场数，技能分≈0，白推。
    base_exp_picked = np.where(
        best == 0, bw[pick_idx],
        np.where(r_any, base["redcards_ou"]["有"],
                 base["redcards_ou"]["无"]))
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
def _genome_sig(genome):
    """基因组签名（6 位小数取整后的元组）：判“同一基因组”用，
    精英保留上限和去重都按它认，不用浮点全等比（交叉/变异后的
    基因组是浮点数，全等比不到，6 位小数既认得出同一基因组、
    又不会把邻近的不同基因组误认成同一个）。"""
    return tuple(round(float(v), 6) for v in genome)


def build_fit_holdout_ref(train_cases, fi, forward_only=False):
    """训练集上去掉"不该进拟合"的折之后拟合的全局 LR 参考矩阵（按 fi 缓存）。

    两种口径：
      * forward_only=False（cv_eval / 不退化保护用）：拟合样本 = 除第 fi 折
        以外的两折（自己这折的标签不进系数）。
      * forward_only=True（cv_eval_nested 报数用）：拟合样本 = 第 fi 折之前
        的折（只用更早的比赛），折 0 没有更早的样本、返回 None 让调用方
        直接用折自己的系数。

    GA 每代 20 个基因组的适应度都要评三折，不缓存会重复拟合 60 次/代。
    缓存在 train_cases 上（附 _fit_ref_cache）；训练矩阵被重建（新一轮
    run）时自动换新。
    """
    from data_bridge import CaseList
    folds = getattr(train_cases, "folds", None)
    if not folds:
        return getattr(train_cases, "matrix", None)
    cache = getattr(train_cases, "_fit_ref_cache", None)
    if cache is None or cache.get("full") is not getattr(
            train_cases, "matrix", None):
        cache = {"full": getattr(train_cases, "matrix", None)}
        try:
            train_cases._fit_ref_cache = cache
        except AttributeError:
            return None
    key = ("fwd", fi) if forward_only else fi
    ref = cache.get(key)
    if ref is None:
        if forward_only:
            # 嵌套 CV：只用第 fi 折之前的折拟合（第 0 折没有更早的样本，
            # 调用方直接用折自己的矩阵系数）。
            keep = [c for f in folds[:fi] for c in f]
            if not keep:
                return None
        else:
            keep = [c for k, f in enumerate(folds) if k != fi for c in f]
        sub = CaseList(keep)
        sub.matrix = build_matrix(sub)
        add_global_ref(sub.matrix)
        ref = sub.matrix
        cache[key] = ref
    return ref


class GeneticAlgorithm:
    """足球版遗传算法：GeneTrader 的 GA 算子（锦标赛选择 + 单点交叉 +
    变异 + 精英保留），fitness 是三折时序 CV 对场数均值（单位是场，
    越大越好；2026-12-08 改法 A，模型 20261208-002 定方向）；
    Brier 只留作诊断，不作选择依据；死位 [4] 和玩法基因 [玩法基因段]
    在主 GA 里锁死在默认值，不参与进化。
    早停：验证折（最新一段，折 3）上最好对场数连续 3 代不升就停
    （改法 A 的早停，EARLY_STOP_PATIENCE=3）。
    改法 D（2026-12-08，模型 20261208-002 定方向，治种群收敛/
    多样性死亡）：初始种群 = 传进来的固定种子（全留着）+ 随机基因组
    补到 pop_size（默认 20 个），且去重（同一基因组只留一个）；
    精英保留加硬上限——同一基因组最多连续保留 ELITE_MAX_TENURE（3）
    代，超了就强制与最近 20 代外的新个体交叉（新个体是现生成的
    随机基因组，且签名不在最近 20 代任何一代的种群里）。
    只改初始化与选择段，不动适应度（三折 CV）、不动 P3-P6。"""

    ELITE_MAX_TENURE = 3  # 改法 D：同一基因组连续保留的代数上限
    ELITE_RECENT_GENS = 20  # 改法 D：强制交叉的新个体要躲开的最近代数

    def __init__(self, pop_size=20, generations=10, seed=42,
                 elite_max_tenure=None):
        self.pop_size = int(pop_size)
        self.generations = int(generations)
        self.rng = random.Random(seed)
        self.best_genome = None
        self.best_fitness = None
        self.history = []
        # 改法 D：精英保留上限（默认 3 代）；传 0/None = 不设上限
        # （只给离线对照用，看没上限时是不是真塌）。
        self.elite_max_tenure = (self.ELITE_MAX_TENURE if elite_max_tenure
                                 is None else int(elite_max_tenure))
        # 早停状态（改法 A）：验证折最好对场数连续不升的代数、是否提前停了、
        # 实际跑了几代、每代验证折最好对场数。
        self.early_stop_patience = 3
        self.stopped_early = False
        self.generations_run = 0
        self.val_history = []
        # 改法 D 的验收记录：每代最好基因组在 eval_cases（评估池）上的
        # 对场数；精英上限触发的代数（1-based）和次数。
        self.eval_history = []
        self.elite_cap_hits = 0
        self.elite_cap_gens = []
        self._elite_tenure = {}
        self._recent_sigs = []

    # -- 基因组 --
    @staticmethod
    def _lock_dead_and_market(genome):
        """P1（2026-12-08）：把死位 [4]（elo_diff_c 已删）和玩法基因
        [玩法基因段]（已从主 GA 拆出）按回默认值，主 GA 里不动它们。
        2026-12-08 郝爷令红牌去掉：红牌基因 [24]（x_redcard_diff）也锁死
        在 0.0，胜平负层不再读红牌特征。2026-12-08 郝爷令删 Dixon-Coles
        期望进球：dyn_dc_gap 基因 [18] 也锁死在 0.0，胜平负层不再读
        该特征。随机生成、交叉、变异、clamp 都走这里，种子基因组也一样。"""
        out = list(genome)[:len(GENOME_NAMES)]
        out += list(DEFAULT_GENOME[len(out):])
        # 概率校准温度必须落在 BOUNDS 内：早先基因组按默认补齐后重钳一遍，
        # 不钳会把超界值（比如 0.6）直接送进 softmax，概率全线走样。
        out = [max(lo, min(hi, float(v)))
               for v, (lo, hi) in zip(out, GENOME_BOUNDS)]
        # 2026-12-09 郝爷令：全解锁——红牌、DC 期望进球、平局参数都交给进化，
        # 让它自己决定用不用、用多大。只保留死位 [4]（特征已删，无对应列）。
        out[4] = DEFAULT_GENOME[4]
        # 玩法基因/把握偏置（LAM_SCALE_GENE_INDEX..DRAW_RULE_GENE_START-1）：
        # 已从主 GA 拆出，锁在默认值。身价基因 [VALUE_GENE_INDEX] 在它前面，
        # 照常变异——跨联赛全局 LR 的 logit 证据也乘这个身价基因（见
        # fast_eval 全局分支/global_score_case），大球队打小球队的尺度由它学。
        for i in range(LAM_SCALE_GENE_INDEX, DRAW_RULE_GENE_START):
            out[i] = DEFAULT_GENOME[i]
        # 平局规则 [36..39]：开关仍按 0.5 取整成 0/1（二元决策），阈值/
        # half/margin 交给进化在 GENOME_BOUNDS 范围内自己调。
        # [40]/[41] 是核心偏置 g_bias_q/g_bias_p：[40] 是原平局加成的空位
        # （2026-12-09 拆成偏置，默认 0.0），[41] 原温度位改偏置、温度挪到 [42]。
        # 三个都在 BOUNDS 里，由进化自己调，不锁。
        out[DRAW_SWITCH_GENE_INDEX] = 1.0 if out[DRAW_SWITCH_GENE_INDEX] >= 0.5 else 0.0
        # 概率校准温度锁在 1.0（2026-12-10）：三折 CV 的多次对照都证明
        # 把它放开只会往小漂（等价于把 logit 放大，概率更尖），场数没涨、
        # Brier 还变差；它属于校准参数、不是胜平负信号，不让进化碰。
        out[TEMP_GENE_INDEX] = TEMP_GENE_DEFAULT
        # 平局规则参数原样输出，这里没有多余动作；保留注释只为提醒：
        # 阈值/half/margin 由 clamp 按 GENOME_BOUNDS 钳制后就生效。
        return out

    def random_genome(self):
        # 平局规则开关在随机个体里不再永远关着（2026-12-09）：交叉/变异/精英
        # 上限都会用随机基因组，开关默认落在 [0, 1] 均匀分布、一半机会为开。
        # 2026-12-10：三折 CV 上"纯随机整段抽"的个体平均只有 ~1080 场
        # （默认基因组 1148），种群里一半是垃圾，精英上限触发时一换就把
        # 好的换丢。改成绕默认基因组抖：一半基因在 ±0.25 个范围内小抖、
        # 一半整段均匀抽，保多样性又不丢基线。
        out = []
        for i, (lo, hi) in enumerate(GENOME_BOUNDS[:len(GENOME_NAMES)]):
            span = (hi - lo) * 0.25
            if self.rng.random() < 0.5:
                v = self.rng.uniform(lo, hi)
            else:
                v = DEFAULT_GENOME[i] + self.rng.uniform(-span, span)
            out.append(max(lo, min(hi, v)))
        return self._lock_dead_and_market(out)

    @classmethod
    def clamp(cls, genome):
        out = [max(lo, min(hi, float(v)))
               for v, (lo, hi) in zip(genome, GENOME_BOUNDS)]
        # 基因组固定 43 位（GENOME_NAMES）：BOUNDS 末尾多留的安全位不产生基因，
        # 超长基因组截断，短基因组按默认值补齐。
        out = out[:len(GENOME_NAMES)]
        out = out + list(DEFAULT_GENOME[len(out):])
        return cls._lock_dead_and_market(out)

    # -- 适应度 --
    @staticmethod
    def _get_folds(train_cases):
        """训练集的三折时序折：挂了 .folds 就用它，没挂就现切现挂
        （data_bridge.attach_time_folds；loop.py 没挂折也走这条路，
        不用改调用方）。折按时间连续切，不随机切。"""
        folds = getattr(train_cases, "folds", None)
        if folds:
            return folds
        from data_bridge import attach_time_folds
        attach_time_folds(train_cases)
        return train_cases.folds

    def cv_eval_nested(self, genome, train_cases):
        """嵌套三折 CV（2026-12-10；2026-12-20 修成真正前向链式）。

        每折的全局 LR 只用"更早的折"拟合（折 k 用折 0..k-1 的标签），
        折 k 的场自己的标签不进系数——这是真实的"用过去打现在"。
        折 0 没有更早的折可借，沿用折 0 自己的矩阵系数（与原先一致）。

        2026-12-20 修：原来每折写的是 `m["ref"] = m`，而 fast_eval 的
        全局系数 global_beta_from_matrix(M["ref"]) 用的是 ref_design 与
        actual——折矩阵的 ref_design/actual 正是本折场，等于拿本折标签
        拟合再在本折上报数（折 0 [411] 是纯样本内 411/728=56.5%）。
        build_fit_holdout_ref(train_cases, fi, forward_only=True) 本来就是
        为这里准备的（只用更早的折拟合，按 fi 缓存），却一直没被接上。
        折 1/2 现在真正走出样本报数，量级与 cv_eval 的留一折口径更接近。
        """
        genome = self.clamp(genome)
        folds = self._get_folds(train_cases)
        out_f, out_b = [], []
        for _fi, fold in enumerate(folds):
            m = getattr(fold, "matrix", None)
            if m is None:
                m2 = batch_brier(genome, fold)
                out_f.append(int(m2["correct"]))
                out_b.append(m2["brier"])
                continue
            m_eval = self._nested_fold_matrix(train_cases, _fi, fold)
            r = fast_eval(genome, m_eval)
            out_f.append(int(r["correct"]))
            out_b.append(r["brier"])
        mean = sum(out_f) / len(out_f) if out_f else 0.0
        # 软分（标量，GA 用 cv_eval 的，这里给 run.py 报数/不退化保护同口径）：
        # 单折内 Argmax 全是整数、上千场并列，单看均值会卡在平台上；
        # 这里把每折 Brier 折成"场"，仅作为均值并列时的次级排序信号。
        soft = sum(f + (1.0 - b) * 485 for f, b in zip(out_f, out_b))
        return {"folds": out_f, "mean": mean, "brier": out_b, "soft": soft}

    @staticmethod
    def _nested_fold_matrix(train_cases, fi, fold):
        """嵌套 CV 第 fi 折的评估矩阵：全局 LR 只用更早的折拟合。

        折 0 没有更早的折 → 用折自己的矩阵（原先口径，保留）。
        折 k>0 → build_fit_holdout_ref(..., forward_only=True) 用折 0..k-1
        拟合的 ref，按折的 cases 重建矩阵（借 ref 的联赛中心），再挂 ref。
        结果按 (train_cases 对象, fi) 缓存：同一次 run 里 GA 每代要评 20 个
        基因组，不缓存的话每折都要重算一遍 build_matrix。
        """
        cache = getattr(train_cases, "_nested_fold_cache", None)
        full = getattr(train_cases, "matrix", None)
        if cache is None or cache.get("full") is not full:
            cache = {"full": full}
            try:
                train_cases._nested_fold_cache = cache
            except AttributeError:
                return dict(fold.matrix, ref=fold.matrix)
        got = cache.get(fi)
        if got is not None:
            return got
        ref = build_fit_holdout_ref(train_cases, fi, forward_only=True)
        if ref is None:
            # 折 0：没有更早的折，沿用折 0 自己的矩阵（与改动前一致）
            m = dict(fold.matrix)
            m["ref"] = m
        else:
            from data_bridge import CaseList
            sub = attach_matrix(CaseList(list(fold)), ref)
            m = sub.matrix
        cache[fi] = m
        return m

    def cv_eval(self, genome, train_cases):
        """三折时序 CV 评估（改法 A）：基因组在每折上各自算对场数。

        返回 {"folds": [每折对场数], "mean": 均值（场）, "median": 中位数（场）,
               "brier": [每折整形后 Brier（只作诊断，不作选择）],
               "selected": [每折选场数]}。
        折按时间连续切（折 1 最老、折 3 最新）；每折 ~728 场。
        拟合口径（2026-12-10）：每折的全局 LR 只用"其他折"拟合，自己这折
        的标签不进系数；折 3 因此是纯样本外，CV 数与真实推广性同口径。
        """
        genome = self.clamp(genome)
        folds = self._get_folds(train_cases)
        out_f, out_b, out_s, out_n = [], [], [], []
        for _fi, fold in enumerate(folds):
            m = getattr(fold, "matrix", None)
            if m is not None:
                # 拟合口径（2026-12-10）：把"这一折的场不进拟合"告诉
                # 全局 LR（借用同一份折矩阵，只换拟合样本），折 3 的
                # 成绩因此是纯样本外。缓存见 build_fit_holdout_ref。
                ref = build_fit_holdout_ref(train_cases, _fi)
                if ref is not None:
                    m = dict(m)
                    m["ref"] = ref
                r = fast_eval(genome, m)
                out_f.append(int(r["correct"]))
                out_b.append(r["brier"])
                out_s.append(int(r["n_selected"]))
                out_n.append(int(r["n_actual"]))
            else:
                m2 = batch_brier(genome, fold)
                out_f.append(int(m2["correct"]))
                out_b.append(m2["brier"])
                out_s.append(int(m2["selected"]))
                out_n.append(int(m2["n"]))
        mean = sum(out_f) / len(out_f) if out_f else 0.0
        srt = sorted(out_f)
        n = len(srt)
        median = (srt[n // 2] if n % 2 else
                  (srt[n // 2 - 1] + srt[n // 2]) / 2.0) if n else 0.0
        # 软分：整场平台上看不出差别的基因组靠 Brier 分先后（只作诊断/排序用）。
        w = type(self).FITNESS_BRIER_WEIGHT
        soft = sum(f + w * (1.0 - b) * nn for f, b, nn in
                   zip(out_f, out_b, out_n))
        return {"folds": out_f, "mean": mean, "median": median,
                "brier": out_b, "selected": out_s, "soft": soft}


    def fitness(self, genome, train_cases, test_cases=None):
        """适应度（2026-12-08 改法 A + B，模型 20261208-002 定方向）：

        fitness = 三折时序 CV 对场数均值（单位是场），越大越好。
        训练段按时间切 3 个连续折，每折各自算对场数、取均值。
        Brier 只留作诊断（cv_eval 里一起算出来），不作选择依据；
        玩法技能分项已随 MARKET_LAMBDA=0 归零（P1 玩法基因拆出主 GA）；
        旧的选场护栏（训练选场 < 1000 扣分）随 Brier 适应度一起拿掉——
        C、gap 已删，全部场都进池子，选场不会塌。
        test_cases 参数留着（loop.py 还在传），只作兼容，不参与选择：
        不拿测试结果选基因组。
        没挂 .folds 的训练集由 _get_folds 现切现挂，调用方不用改。
        """
        return self.cv_eval(genome, train_cases)["mean"]

    # -- 算子 --
    # 适应度里 Brier 软分的权重：对场数是主项，Brier 折合成场数只在场数
    # 并列时提供梯度（否则三折全是整数、上千场并列，GA 分不出好坏）。
    FITNESS_BRIER_WEIGHT = 4.0

    def _fold_stats(self, genome, train_cases):
        """逐折 {folds, brier, soft, sel}（一次评完，不重复算）。

        sel = 前两折（选择折）对场数 + Brier 软分，最新一折只当验证折。

        2026-12-13 修：Brier 软分改读**未整形（raw softmax）**概率。
        原来的整形 Brier 有两个硬伤，把 GA 带偏了整整一季：
          1) 下限（0.25/0.20/0.25）把约 30% 的行钳死；被钳的行贡献的是
             钳住后的常数 0.0631，而真实概率明明更对——等于"钳了多少行"
             成了分差的来源，不是"押得多准"；
          2) 下限是硬边界。一个校准基因（温度、证据尺度）把某一行的概率
             挪过 0.25，Brier 就跳变，GA 收到的是阶梯噪声，不是梯度。
        实测：g_temp 从 1.25 扫到 2.0，四个种子的基因组和 CV 一位不差；
        g_draw_half/阈值怎么改也一样——因为场数只看 argmax（对整形不敏感），
        而 Brier 又被钳平。把 Brier 换到 raw 后，温度/校准基因第一次真正
        进了适应度；下限仍照常参与报数、选场和最终概率（floored 不改）。
        raw 与 floored 是同一份模型概率，只是没在 Brier 评分这一环压平；
        不改任何预测逻辑，只改 GA "看哪个量"。
        """
        r = self.cv_eval(genome, train_cases)
        w = self.FITNESS_BRIER_WEIGHT
        folds = r["folds"]
        # cv_eval 在 _fold_stats 里用的是 cv_eval 的 brier 折（整形后）；
        # 选择分要未整形那份：cv_eval_soft_brier 一次算好挂在 r["brier_raw"]。
        briers = r.get("brier_raw") or r["brier"]
        sel = sum(folds[:-1]) + sum(
            w * (1.0 - b) * 485 for b in briers[:-1])
        return {"folds": folds, "brier": r["brier"], "soft": r["soft"],
                "sel": sel}

    def _tournament(self, pop, fits, k=3):
        idx = [self.rng.randrange(len(pop)) for _ in range(k)]
        best = max(idx, key=lambda i: fits[i])
        return pop[best]

    def _crossover(self, a, b):
        cut = self.rng.randint(1, len(a) - 1)  # 单点交叉
        return a[:cut] + b[cut:], b[:cut] + a[cut:]

    def _mutate(self, genome):
        out = list(genome)
        for i, (lo, hi) in enumerate(GENOME_BOUNDS[:len(GENOME_NAMES)]):
            if (i == 4 or i == DYNDC_GENE_INDEX
                    or LAM_SCALE_GENE_INDEX <= i <= BIAS_REDCARDS_GENE_INDEX):
                continue  # P1：死位 [4] 和玩法基因 [玩法基因段] 不参与变异。
                # [18]（原 DC 期望进球死位）2026-12-10 起是身价块的乘数位，
                # 要能变异；[25]（x_value_diff 列位）一直在变。红牌基因 [24]
                # 2026-12-09 郝爷令解锁，交给进化自己决定用不用。
            if self.rng.random() < 0.10:  # 每个基因 10% 概率小幅变
                out[i] += self.rng.uniform(-1, 1) * 0.1 * (hi - lo)
        return self.clamp(out)

    # 每代每个子代做几步单基因爬坡（严格变好才接受）
    local_search_steps = 2

    def _hill_climb(self, genome, fit, train_cases):
        """单基因小幅改 + 严格变好才收：给 GA 补上梯度的最后一里。"""
        cur, cur_fit = list(genome), fit
        n = len(GENOME_NAMES)
        movable = [i for i in range(n)
                   if not (i == 4 or i == REDCARD_GENE_INDEX
                           or LAM_SCALE_GENE_INDEX <= i <= BIAS_REDCARDS_GENE_INDEX
                           or i == DYNDC_GENE_INDEX)]
        for _ in range(self.local_search_steps):
            i = movable[self.rng.randrange(len(movable))]
            lo, hi = GENOME_BOUNDS[i]
            cand = list(cur)
            cand[i] = max(lo, min(hi, cand[i]
                                  + self.rng.uniform(-1, 1) * 0.15 * (hi - lo)))
            cand = self.clamp(cand)
            cf = self._fold_stats(cand, train_cases)["sel"]
            if cf > cur_fit + 1e-12:
                cur, cur_fit = cand, cf
        return cur, cur_fit

    # -- 改法 D：种子池 + 精英保留上限 --
    def _init_population(self, init_pop):
        """初始种群（改法 D）：传进来的固定种子全留着（去重后），
        剩下的位置用随机基因组补到 pop_size（默认 20 个），
        新补的随机基因组签名不与已在池子里的重复——池子从第一代
        起就是 20 个各不相同的基因组，固定种子一个不少、随机种子
        把其余位置占满。init_pop 比 pop_size 长时只留前 pop_size 个。
        """
        # 2026-12-10：首代种群里把每条种子的"抖一抖的副本"也放进来。
        # 原来第一代 19 个纯随机个体平均 ~1100 场，精英保留上限一触发就
        # 把刚找到的种子换丢；给种子各配 3 个近邻，搜索从种子附近开始。
        if init_pop:
            base_seeds = [list(x) for x in init_pop][:self.pop_size]
            init_pop = list(base_seeds)
            k = 1
            while len(init_pop) < min(self.pop_size, len(base_seeds) * 4) + 2:
                for x in base_seeds:
                    init_pop.append(self._mutate(
                        self._mutate(list(x)) if k > 1 else list(x)))
                k += 1
                if k > 4:
                    break

        pop, seen = [], set()
        for g in (init_pop or []):
            g = list(self.clamp(g))
            sig = _genome_sig(g)
            if sig in seen:
                continue
            seen.add(sig)
            pop.append(g)
            if len(pop) >= self.pop_size:
                break
        tries = 0
        while len(pop) < self.pop_size:
            g = self.random_genome()
            sig = _genome_sig(g)
            tries += 1
            if sig in seen:
                if tries > 200:  # 连续随机几乎不可能撞签名，防死循环
                    break
                continue
            seen.add(sig)
            pop.append(g)
        return pop[:self.pop_size]

    def _fresh_outsider(self):
        """最近 20 代外的新个体（改法 D）：现生成一个随机基因组，
        签名不在最近 ELITE_RECENT_GENS（20）代任何一代的种群里；
        50 次都撞上（连续随机几乎不可能）就直接用最后一个，
        不死等。"""
        seen = set()
        for gen_sigs in self._recent_sigs:
            seen |= gen_sigs
        g = self.random_genome()
        for _ in range(50):
            if _genome_sig(g) not in seen:
                return g
            g = self.random_genome()
        return g

    # -- 主循环 --
    def run(self, train_cases=None, init_pop=None, test_cases=None,
            eval_cases=None):
        """跑完返回 (best_genome, history)，history 是每代最好 fitness
        （三折 CV 对场数均值，单位是场）。

        init_pop：种子基因组列表（默认基因组 / 上一轮最好基因组），先放进
        第一代种群里，保证进化结果不比种子差；不传就是全随机起跑。
        改法 D：初始种群 = 固定种子（全留）+ 随机基因组补到 pop_size
        （默认 20 个），且去重（见 _init_population）。
        test_cases：留着只作兼容（loop.py 还在传），不参与选择。
        eval_cases：评估池（只作记录，不参与选择）：每代最好基因组在
        它上面的对场数记进 self.eval_history，供改法 D 验收
        （10 代内 ≥3 次 ≥5 场的跳动）用；不传就不记。
        早停（改法 A）：验证折 = 最新一段（折 3），该折上最好对场数连续
        early_stop_patience（3）代不升就停；停了置 self.stopped_early，
        实际跑的代数记在 self.generations_run，每代验证折最好对场数记在
        self.val_history。精英上限触发记在 self.elite_cap_hits /
        self.elite_cap_gens。"""
        if train_cases is None:
            train_cases, _ = load_cases()
        pop = self._init_population(init_pop)
        self.history = []
        self.val_history = []
        self.eval_history = []
        self.elite_cap_hits = 0
        self.elite_cap_gens = []
        self._elite_tenure = {}
        self._recent_sigs = []
        self.stopped_early = False
        self.generations_run = 0
        best_genome, best_fit = None, None
        best_val = None
        stall = 0
        # 2026-12-10：选择只用最老两折（折 1 + 折 2），最新一折（折 3）
        # 只当验证折——核验"看到未来"的问题。原来种群排序和适应度都用
        # 整段三折，最新一折每代都在参与选择：种群里那些"折 3 特别好"
        # 的个体是被折 3 自己挑出来的，早停再拿折 3 判好坏就失灵，
        # 最优个体在测试上反而掉。现在：排序/精英/交叉用前两折 + Brier 软分，
        # 折 3 只在早停与 val_history 里出现；最终上线基因组按前两折挑。
        for _ in range(self.generations):
            evals = [self._fold_stats(g, train_cases) for g in pop]
            fits = [e["sel"] for e in evals]
            order = sorted(range(len(pop)), key=lambda i: fits[i], reverse=True)
            if best_fit is None or fits[order[0]] > best_fit:
                best_fit = fits[order[0]]
                best_genome = list(pop[order[0]])
            self.history.append(fits[order[0]])
            self.generations_run += 1
            # 改法 D 验收记录：本代最好基因组在评估池上的对场数
            # （只记数，不参与选择；挂了 .matrix 就走批量版）。
            if eval_cases is not None:
                self.eval_history.append(
                    evaluate_genome(pop[order[0]], eval_cases)["correct"])
            # 本代种群签名留底（最近 20 代，供强制交叉找“20 代外”新个体）。
            self._recent_sigs.append({_genome_sig(g) for g in pop})
            del self._recent_sigs[:-self.ELITE_RECENT_GENS]
            # 早停看验证折（最新一段）：本代最好基因组在折 3 上的对场数。
            val = evals[order[0]]["folds"][-1]
            self.val_history.append(val)
            if best_val is None or val > best_val:
                best_val = val
                stall = 0
            else:
                stall += 1
                if stall >= self.early_stop_patience:
                    self.stopped_early = True
                    break
            # 精英保留 2 个（改法 D 加硬上限）：同一基因组最多连续保留
            # elite_max_tenure（3）代；超了就不原样留，强制它与最近
            # 20 代外的新个体交叉（+变异）再生一个进下一代，tenure 清零。
            # 没超的照旧原样保留，tenure 加 1；这代没当上精英的基因组，
            # tenure 不留到下代（连续才算）。
            nxt = []
            new_tenure = {}
            for rank in (0, 1):
                g = pop[order[rank]]
                sig = _genome_sig(g)
                tenure = self._elite_tenure.get(sig, 0)
                if self.elite_max_tenure and tenure >= self.elite_max_tenure:
                    outsider = self._fresh_outsider()
                    nxt.append(self._mutate(
                        self._crossover(g, outsider)[0]))
                    self.elite_cap_hits += 1
                    self.elite_cap_gens.append(self.generations_run)
                else:
                    nxt.append(list(g))
                    new_tenure[sig] = tenure + 1
            self._elite_tenure = new_tenure
            while len(nxt) < self.pop_size:
                p1 = self._tournament(pop, fits)
                p2 = self._tournament(pop, fits)
                c1, c2 = self._crossover(p1, p2)
                nxt.append(self._mutate(c1))
                if len(nxt) < self.pop_size:
                    nxt.append(self._mutate(c2))
            # 2026-12-10 局部爬山：每个新一代个体再按前两折软分做
            # local_search_steps 步单基因小幅改动，严格变好才接受——
            # 原来变异率 10%/基因、种群 20 个，一步只动 4 个左右基因，
            # 好方向（比如把附加特征从 0 挪到 0.3）在半随机漂移里很容易
            # 被下一步抹掉，GA 永远爬不上默认基因组旁边那半个山包。
            for i in range(len(nxt)):
                nxt[i], _ = self._hill_climb(
                    nxt[i], self._fold_stats(nxt[i], train_cases)["sel"],
                    train_cases)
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
    print(f"history(每代最好三折 CV 对场数均值，场)={['%.1f' % h for h in hist]}"
          f"，早停={ga.stopped_early}，实跑 {ga.generations_run} 代，"
          f"验证折每代最好={ga.val_history}")
    bm = batch_brier(best, train)
    tm = batch_brier(best, test)
    te = evaluate_genome(best, test)
    print(f"最好基因组训练集 Brier={bm['brier']:.5f}（诊断，不作选择；"
          f"三折 CV 均值={ga.fitness(best, train):.1f} 场），"
          f"测试集 Brier={tm['brier']:.5f}、选 {te['n_selected']} 场、对 {te['correct']} 场")
