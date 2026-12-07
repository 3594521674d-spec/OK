# free-llm-router · 阿里云 FC 版

Cloudflare Worker 版的移植：同一份网关逻辑（providers / 选号 / 记账 / 任务动作 / QQ 桥协议全部原样复用），只把 Cloudflare 专属面换成了阿里云 FC 的等价物。

## 改了什么（与 CF 版的差别）

| CF 版 | FC 版 |
|---|---|
| Durable Objects（`AccountPoolDO` / `TaskRunnerDO`） | `AccountPool` / `TaskRunner`（普通类）+ Table Store 行级 CAS（`mutateAccount` / `casKv`，最多重试 3 次） |
| DO SQLite 存储 | 阿里云表格存储 Table Store，6 张表（见下） |
| Cron Trigger（每小时 1 次） | 定时触发器每 5 分钟 + `runScheduledJobs`（续期 + QQ 主动说话 + 任务扇出）+ watchdog（`runDueTasks`，到期的任务运行在本次调用内 sleep 循环跑完，900 秒超时，留 60 秒余量） |
| `ctx.waitUntil` | `FcContext.waitUntil`（响应前排空）/ `background`（QQ 回复 fire-and-forget） |
| Wrangler Text 规则 | esbuild text loader（面板静态资源） |
| `wrangler.jsonc` + `wrangler deploy` | `s.yaml`（Serverless Devs fc3）+ `s deploy` |

**没改的**：网关逻辑、QQ 桥协议、面板、子密钥模型、豆包限流防护（pacing / soft 冷却 / breaker）、任务动作。

## 架构：两个函数，同一份代码包（FC 3.0 已无“服务”层，函数直接挂在地域下）

```
地域 cn-hangzhou
├── free-llm-router-gateway（Web 函数，自定义运行时 Node 20）
│   └── node server.mjs —— HTTP 服务器，请求桥成 WHATWG Request 调 handle()
│       超时 600 秒，HTTP 触发器匿名访问
└── free-llm-router-scheduler（定时函数，内置 nodejs20）
    └── handler timer.handler —— 每 5 分钟：runScheduledJobs + runDueTasks
        超时 900 秒
```

两个函数共用 `dist/` 代码包（含 `dist/node_modules/` 里的 tablestore 依赖闭包——
`tablestore` 必须外置，见 `scripts/build.sh` 的注释）。

## 存储：Table Store 6 张表

`accounts`（PK realm+uid）、`credentials`（PK uid）、`login_sessions`（PK state）、
`sessions`（PK key）、`task_runs`（PK uid）、`kv`（PK key）。
每行是整行 JSON + `version` 整数列（乐观锁 CAS 用；整数必须用 `Long.fromNumber` 写，
普通 JS 数字会被存成 DOUBLE、比对不上）。

表由服务**冷启动时自动建**（`migrate(store)`，幂等，已存在就跳过），部署前只需建好
Table Store **实例**，不用手动建表。

## 部署步骤（需要 AccessKey）

```bash
# 0. 装工具（已装好就不用）：npm install -g @serverless-devs/s
#    注意：s 的可执行文件在 ~/.npm-global/bin/s，若不在 PATH 上用全路径。

# 1. 配阿里云账号（只做一次）
s config add --AccessKeyID <AK> --AccessKeySecret <SK> -a default

# 2. 配环境变量（见 .env.example；密钥不要写进 s.yaml）
export API_KEY=... CREDENTIAL_KEY=... \
       TABLESTORE_ENDPOINT=https://<实例名>.cn-hangzhou.ots.aliyuncs.com \
       TABLESTORE_INSTANCE=<实例名> TABLESTORE_AK=... TABLESTORE_SK=...

# 3. 打包
bash scripts/build.sh        # 产出 dist/（server.mjs、timer.js、migrate.mjs、node_modules/）

# 4. 校验配置（不部署）
s verify -t s.yaml

# 5. 部署
s deploy -t s.yaml
```

部署后在 FC 控制台看两个函数的地址：

- Web 函数地址形如 `https://free-llm-router-fc-gateway-xxx.cn-hangzhou.fcapp.run` —— 这就是新的网关地址。
- 定时函数没有 HTTP 地址，在控制台确认触发器是启用状态。

## 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `API_KEY` | 是 | 面板主密钥（建议沿用 CF 版的值） |
| `CREDENTIAL_KEY` | 是 | 凭据加密密钥（建议沿用 CF 版的值） |
| `TABLESTORE_ENDPOINT` | 是 | 如 `https://xxx.cn-hangzhou.ots.aliyuncs.com` |
| `TABLESTORE_INSTANCE` | 是 | Table Store 实例名 |
| `TABLESTORE_AK` / `TABLESTORE_SK` | 是 | 建议用 RAM 子账号（只给 Table Store 权限） |
| `UPSTREAM_CHAT_BASE` / `UPSTREAM_BILLING_BASE` / `UPSTREAM_WEB_BASE` | 否 | 上游地址，不填用代码默认值 |

本地开发 / 冒烟可以用 `FC_STORE=memory`（内存存储，不连 Table Store）：

```bash
FC_STORE=memory API_KEY=testkey CREDENTIAL_KEY=testcred PORT=9000 node dist/server.mjs
curl http://127.0.0.1:9000/healthz   # {"ok":true,"service":"free-llm-router"}
```

## 部署后要做的事

1. **迁移数据**：见 `MIGRATION.md`（先跑 `node dist/migrate.mjs` 搬 A 类数据，再重登账号、重发子密钥）。
2. **QQ 回调地址**：QQ 开放平台 → 应用 → 回调地址，改成新的 FC 地址 + `/qq/webhook`
   （形如 `https://<fc地址>/qq/webhook`；旧的 pages.dev 转发地址不再用——
   它存在就是因为 workers.dev 在国内被 DNS 污染，FC 地址没有这个问题）。
   再在面板里重填 AppSecret。
3. **客户端改地址**：每个客户端把网关地址改成新的 FC 地址 + 新签发的子密钥。
4. **验证**：`/healthz` 200、面板能打开、发一条聊天、面板用量在涨、QQ 群里 @ 机器人回一条。
5. **费用检查**：新用户每月 15 万 CU 免费（连续 3 个月），之后按量 0.00011 元/CU；
   部署完检查一次 FC 控制台，把可能乱扣钱的项确认一遍（见部署后检查清单，部署人填）。

## 回滚

出问题就把客户端地址改回 CF 地址 `https://free-llm-router.muse-wbpool.workers.dev`，
把 QQ 回调改回 pages.dev 转发地址——CF 那边一直没动。FC 这边慢慢修。

## 本地开发

```bash
npm run typecheck   # tsc --noEmit
npm test            # 全量单测（目标 863/863）
npm run build       # bash scripts/build.sh
npm start           # node dist/server.mjs（需 TABLESTORE_* 或 FC_STORE=memory）
```

## 已知限制（移植时留下的）

- **定时函数每 5 分钟才扫一次**：面板上点的“立即执行任务”最晚 5 分钟后才开始跑
  （原来 DO alarm 是立即的；FC 版没有异步调用快路径，见 plan §4.2 的简化说明）。
- **QQ 事件去重行不清理**：`qq:event:<msgId>` 行 10 分钟过期后仍留在表里，
  量很小（每天几十条），暂不处理。
- **定时函数在 CJS 下加载**：`dist/` 里有一份 `{"type":"commonjs"}` 的 package.json，
  保证 `timer.js` 被当成 CJS 加载（否则在 type:module 的包里 require 会返回空导出——本地已踩到）。
- **豆包无续期接口**：与 CF 版一样，豆包凭据过期只能重登；WorkBuddy 自动续期已保留。
