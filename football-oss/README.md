# 足球自动预测 · JS 版

浏览器里直接跑的足球预测程序：打开页面就自己进化、自己出预测，
关了页面暂停，再打开从 `localStorage` 续跑。Python 版在
`~/workspace/football-oss/`（只读参考，不改它）。

## 怎么跑

**不能直接双击 `index.html` 用 `file://` 打开**：`file://` 下浏览器会拦
`fetch('data/results.json')`，内置数据读不到，页面只能显示 localStorage
里上次存的数据（第一次打开则什么都没有）。

正确做法（二选一）：

```bash
cd ~/workspace/football-oss-js
python3 -m http.server 8000
# 浏览器打开 http://localhost:8000/
```

或推上 GitHub Pages 后打开线上地址。

## 文件

| 文件 | 谁写 | 说明 |
| --- | --- | --- |
| `index.html` | C 组 | 页面 + 六个板块（外观抄 Python 版 `web/index.html`：深色底 `#101418`、金色标题 `#d4a94e`） |
| `app.js` | C 组 | 页面主逻辑：读存档 → 读内置数据 → 拉最新 → 合并 → 默认基因预测 → 后台进化 → 策略实验室 |
| `collect.js` | C 组 | 数据收集器，挂 `FB.collectFreshData` |
| `README.md` | C 组 | 本文件 |
| `data/results.json` | A/B 组写、C 组读 | 内置比赛数据：2016-01-01 至 2026-11-17，共 10652 场；紧凑数组格式，每行 `[date, home, away, home_goals, away_goals, tournament, neutral]`（A/B 组生成的文件，C 组不改它；`app.js` 里 `normalizeMatches` 同时兼容数组行、对象行和 `{matches:[...]}` 包装） |
| `js/` | A、B 组 | 引擎模块（普通 `<script>`，挂全局 `FB`）：已有 `genome.js`、`elo.js`、`features.js`、`dixon_coles.js`、`names.js`、`leagues.js`；待 B 组补 `model.js`、`evolution.js`、`slots.js`，`index.html` 已留好引用，文件没生成时浏览器 404 一下不影响（`app.js` 降级显示） |

## 引擎接口约定（A、B 组按这个提供，app.js 按这个调用）

全局 `FB` 命名空间：

- `FB.loadMatches()` 返回比赛行数组，每行 `{date:'YYYY-MM-DD', home, away, home_goals, away_goals, tournament, neutral}`（app.js 内置数据读不到时用它兜底；正常走 `data/results.json`）。
- `FB.FootballModel`：`new FB.FootballModel(genome)`、`fit(trainMatches)`、`predict(home, away, tournament, neutral, date)`（返回 `{p_home, p_draw, p_away, pick, score:[h,a], confidence}`）、`observe(...)`、`evaluate(testMatches)`（返回 `{tested, correct, picked_home, picked_draw, picked_away, correct_home, correct_draw, correct_away, rps_mean}`）。
- `FB.Evolution`：`new FB.Evolution(evaluator, pop, elite, seed)`、`step()`（返回 `{gen, best, mean, diversity, immigrants, leader_changed}`）、`snapshot()`、`restore(snap)`、`leader`、`gen`、`history`。
- `FB.LiveSlots`：`new FB.LiveSlots(genomes)`、`scoreBatch(results)`、`refresh()`（返回日志行）。
- `FB.defaultGenome()`、`FB.blendWeights(g)`；`FB.teamCN(name)`、`FB.tournamentCN(name)`、`FB.LEAGUE_PARAMS`；`FB.GENES`。

## ML 替代说明

ML 部分是 **JS 原生模型，不是原来的 XGBoost / LightGBM**：浏览器里没有
XGBoost/LightGBM，A、B 组的 `js/model.js` 用纯 JS 实现 Elo → Dixon-Coles
泊松 → 原生 ML → 混合 → 校准的同一条管线。页脚已写明这一点。

## 数据收集渠道状态（2026-12-02 Node fetch 实测）

`FB.collectFreshData(onStatus, builtInLatest)` 返回 Promise，resolve
`{newMatches, clubMatches, channels:[{key, name, ok, detail, ...}]}`。
每个渠道独立 try/catch，一个挂了不影响其他；超时 20 秒；失败如实显示。

| 渠道 | 状态 | 实测结果 |
| --- | --- | --- |
| s1 Kaggle 国际比赛 `results.csv` | 通 | 上游最新也是 **2026-11-17**，没更新（上游本身没更新，不是我们没拉）；拉到 50093 场，新场次 0 场 |
| s4 ESPN 记分板 | 通 | 最近 14 天、3 个联赛探针（eng.1/esp.1/ger.1），42/42 次请求成功，拉到 59 场已完赛比赛，最新 2026-12-01 |
| s4 OpenFootball（备用探针） | 通 | `2025-26/en.1.json` 拉到 380 场 |
| s2 football-data.co.uk | 不通 | 浏览器拉不到（没开跨域）：HTTP 302 且没 CORS 头，要服务器端拉 |
| s4 FotMob | 不通 | 接口不可用：HTTP 404 |
| s3 ClubElo | 不通 | http 会被拦：`http://api.clubelo.com/` 是 http，https 页面混合内容会被浏览器拦 |
| s3 football-data.org | 不通 | 需要密钥，没接（代码里不放密钥） |
| s3 API-Football | 不通 | 需要密钥，没接（代码里不放密钥） |

注意：

- ESPN / OpenFootball 拉到的是**俱乐部比赛**，跟国家队模型不是一个队名体系，
  **不混进国家队 Elo / DC 训练**，只单独存着（`clubMatches`，也存 localStorage），
  页面上显示拉到多少场，留给以后接五大联赛用。
- Kaggle CSV 解析是手写的最小解析器，能处理引号里的逗号和 `""` 转义；
  只取前 6 列 + `neutral`；去重 key = `日期|主队|客队`。

## localStorage

key：`football-oss-js-v1`，存：

- `evoSnapshot`：进化快照（代数、history、种群基因组），再打开时 `restore` 续跑，
  fitness 按 Python `restore` 规则重测（只存基因组，不存 fitness）。
- `slotGenomes`：5 个槽位基因组。
- `matches`：合并后的比赛数据（内置 + Kaggle 新场次），下次打开直接用。
- `latest`：合并后最新日期；`channels`：上次各渠道状态；`clubMatches`：ESPN 俱乐部比赛。

## 跟 Python 版的差异

- 训练/测试切分一致：train 是 2024-01-01 之前，test 是 2024-01-01 起；
  test 里的最新 30 场做预测展示，带实际比分和对/错。
- 进化循环一致：每代跑完存快照再跑下一代（Python 是 `--loop` 循环里每代导一次
  网页数据；JS 版是每代跑完存一次 localStorage，页面关了即停）。
- 种群 16、精英 8、种子 2026（Python runner 默认 pop 16；evolution.py 默认 pop 48，
  runner 用 16，这里跟 runner 走）。
- 策略实验室 6 个策略照抄 `engine/lab.py`（`blend_default`、`elo_only`、
  `dc_only`、`ml_only`、`elo_dc`、`draw_aware`），不含 `evolved_best`
  （Python 版要读 `engine/state.json`，浏览器里没有这个文件）。
- 大模型分析板块是占位：JS 版暂无大模型分析，不假装有。
- 只报场数，不报准度百分比（概率条上的百分比是单场胜平负概率，不是准度）。
