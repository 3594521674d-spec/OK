# 足球数据更新（data-update/）

Codex + 预测系统全自动化的缺的那块：每次跑先把数据更新到最新，
再让 Codex 改模型。只用公开数据、不用 key、不用本地路径。

## 跑法

Actions 里（Ubuntu，Node 20，Python 3.11）：

```yaml
- name: Update football data
  working-directory: unified-system/data-update
  run: |
    pip install numpy scipy
    python3 update-data.py
```

本地测试：`python3 update-data.py --force --keep-work`（强制重建并保留中间文件）。

退出码：0 = 更新完成 / 0 场新赛果跳过 / CSV 拉取失败跳过；
1 = 有新赛果但重建或验证失败（这时 unified-system/ 一个字都没改，
workflow 应该失败、下一轮重试）。

## 链路（9 步 + 第 10 步合并）

1. 拉 FD CSV：football-data.co.uk 公开 CSV，2526+2627 × E0/SP1/D1/I1/F1，
   urllib 拉（curl 不跟 302 会拿到空文件），不用 key。
2. `build-matches.py`：CSV -> 最小 matches.js（只五大联赛；队名用
   team_names / team_cn_full 跟 football-refresh.py 同一套 canon，
   110 个 FD 队名全对得上现有 cases）。**顺序是关键**：cases 的 idx
   是静态 per-idx 文件（首发/红牌/身价/ratings-cache）的 join 键，
   idx 错位会让那些特征全张冠李戴（实测错 1536 场、测试掉 9 场）。
   旧版 matches.js 的天内顺序没法从排序键反推（同一天里既不是按英文名、
   也不是按中文名、也不是按开球时间），所以驱动传 `--order-from`
   现有 cases 文件：已有的比赛按它原来的相对顺序排，新比赛追加到最后，
   idx 跨轮次完全稳定。leagues 表用 football-refresh.py 的全表 22 个，
   leagueId 跟旧版对上（德甲 1、意甲 3、法甲 5、英超 6、西甲 10）。
3. `build-five-leagues-2season.js`：matches.js -> cases（2360 场旧口径，
   现在 2408 场；test = 2026-27 赛季 11 月 1 日之后）。
4. `match-xg2.js`：FD CSV 的 HxG/AxG/射门/赔率对到 cases（2526 没有 HxG 列，
   记 null，后面用射门代理）。
5. `dump-ly-probs2.js`：蓝鱼每场 raw/shaped/rawNoOdds 概率（要 chain/lanyu/
   里 11 个 LY 模型 JS 文件；仓库里没有 football-oss-js，所以拷进来了）。
6. `build-features3.py`：基础特征 + Dixon-Coles MLE（要 numpy/scipy）。
7. `build-shot-features.py`：定位球/npxG/大机会/门将（读 data/shotagg*.json）。
8. `build-xpts.py`：预期积分差（2025/26 用 data/xg2025/*-fixtures.csv 的
   Understat 概率；2026/27 用 FD HxG/AxG 泊松算）。
9. `build-tm-features.py`：德转身价对数比（读 data/tm-values.json）。
10. `build-matchup-venue.py`：对赛主客场分开 + 同类对手 + 风格克制。
11. `build-last5xg.py`：近 5 场 finishing / xG。
12. 第 10 步（驱动里合并）：all-new-features.json = shot + xpts + tm 按 idx
    合并（三个源 key 互不重叠；旧文件是 2360 场的 stale 版，重建后写全）。

输出进 unified-system/ 的 10 个文件：five-leagues-cases-2season.json、
cases-xg-2season.json、ly-probs-2season.json、features3.json、
shot-features.json、xpts-features.json、tm-features.json、
matchup-venue-features.json、last5xg-features.json、all-new-features.json。
其中 data_bridge.py 直接读 5 个 + all-new-features.json。

## 目录

- `update-data.py`：驱动（触发判断、拉 CSV、跑链路、合并、写出、只读验证）
- `build-matches.py`：FD CSV -> 最小 matches.js
- `team_names.py`、`team_cn_full.py`：队名归一化表（football-refresh.py 同款）
- `chain/`：9 个链路脚本 + backtest.js / raw-probs.js / load-ly.js /
  build-shot2025.py（norm()），全部改成包内相对路径
- `chain/lanyu/`：蓝鱼模型 11 个 JS 文件（genome/season/scores/weights/
  explain/model/evolve/data/adapter/index/ml）
- `data/`：链路要的静态输入（shotagg2025.json、shotagg2627.json、
  tm-values.json、xg2025/*-fixtures.csv，共约 1.1MB）
- `work/`：运行时 scratch（.gitignore 已排除；成功后驱动自己清掉）

## 实测（2026-12-08，本地干净拷贝 /tmp/act-test）

- 全量重建（`--force`）30–43 秒：拉 CSV 约 19 秒，链路约 11–15 秒，
  其中 build-features3.py（Dixon-Coles MLE）占 9–15 秒，其余每步 0–1 秒。
- 0 场新赛果时不重建，安静跳过，约 19 秒（主要是拉 CSV）。
- 重建前后同一基因组分数完全一致：默认基因组测试 128 场、最好基因组
  125 场；run.py 整轮跑完 exit 0，median 测试 127 场，跟旧 results.json
  一致。2408 场里 idx 错位 0 场。
- 新比赛追加验证：伪造一场 2026-12-09 阿森纳 2-1 切尔西，2408 场旧
  idx 全不动，新场进 idx 2408、split test、带状态和赔率。

## 已知缺口（实话）

- **新比赛的射门特征是 0**：shotagg2627.json 是 SofaScore 抓来的静态快照，
  新比赛不在里面，build-shot-features.py 对不上就填 0。刷新它要跑
  build-shotagg2627.py，得先抓 SofaScore 原始数据（sofa2627/raw），
  Actions 里不一定抓得到，没接。xpts 的 2026/27 部分不受影响（用 FD HxG）。
- **赔率源变了，但分数没动**：现有 cases 的赔率是 BSD 的（BSD 已死，410），
  重建后全部改成 FD AvgH/AvgD/AvgA；721 场里只有 8 场的旧赔率跟 FD Avg
  一致，另 1687 场以前根本没有赔率、重建后全有了。实测：同一基因组在
  旧数据和重建数据上测试都是 128 场（默认）/ 125 场（最好），run.py
  整轮跑完 median 也是 127 场——赔率只进 ly/mkt 特征，不进模型的
  9 个特征和留下的研究特征，所以分数不动。放心用 FD Avg。
- **2526 没有 HxG**：跟以前一样，hxg 记 null、用射门代理，不算缺口。
- **ID_ALIAS 安全**：adapter.js 里有按 teams 数组下标做的别名表
  （280 号以上，全是非五大联赛队）；本包 teams 表只有五大联赛约 110 队，
  下标撞不上，别名不会误触发。已实测：重建的 cases 队名跟旧版逐场一致。
- **2026-27 赛季后新升班马**：队名表是静态的；新赛季升班马如果不在
  TN/TCF 表里，canon 会原样留 FD 短名，norm() join 可能对不上
  shotagg/tm-values，特征填 0，不会崩。
