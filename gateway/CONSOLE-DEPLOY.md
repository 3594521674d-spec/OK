# 控制台部署手册（`s deploy` 被出口代理挡住时的备用路线）

> 背景：`s` CLI 的组件注册表（api.devsapp.cn）走 Node.js HTTP 客户端时被本机出口代理挡住
> （`s verify` / `s deploy` 先报 Host 报错、配了 `s set proxy` 后报 socket hang up；
> 但 curl 走同一代理能正常连通 api.devsapp.cn，说明是 `s` 自身的 HTTP 客户端问题，不是网络不通）。
> 所以改走 FC 控制台手动建函数 + 上传代码 zip。`s` CLI 已配好账号（`s config add` 已完成），
> 但本机上 `s deploy` 无法使用。

## 已完成的前置工作（不用重做）

- Table Store 实例已建好：`free-llm-router`（SSD 型，状态正常/Status 1，华东1杭州）。
  Endpoint：`https://free-llm-router.cn-hangzhou.ots.aliyuncs.com`。表由服务冷启动自动建。
- RAM 用户 `gateway-deploy` 已建好（AliyunFCFullAccess + AliyunOTSFullAccess，未开通控制台登录）。
  AccessKey 已配进 `s`（`s config add -a default` 完成），AccessKey ID 以 `LTAI5t6d` 开头。
- 代码已构建好：`dist/`（server.mjs、timer.js、migrate.mjs、node_modules/，共约 30 MB）。
- 部署 zip 已打好：`/tmp/fc-deploy-code.zip`（6.3 MB，2840 个文件，server.mjs 等在 zip 根目录）。
- 密钥都已收进 `/tmp/fc-deploy-secrets.env`（chmod 600，含 API_KEY、CREDENTIAL_KEY、ALIYUN_AK_ID、ALIYUN_AK_SECRET）。
  **密钥值不要写进任何文件、日志、汇报、聊天记录；用完（部署完成后）删掉该文件和 zip。**
  原始下载的 AccessKey CSV 文件和 /tmp/panel-keys.txt 已删除。

## 环境变量（两个函数都要配，一共 6 个）

| 变量名 | 值（去哪里取） |
|---|---|
| `API_KEY` | `/tmp/fc-deploy-secrets.env` 里的 `API_KEY`（即面板密码，沿用 CF 版） |
| `CREDENTIAL_KEY` | `/tmp/fc-deploy-secrets.env` 里的 `CREDENTIAL_KEY`（与 API_KEY 相同值） |
| `TABLESTORE_ENDPOINT` | `https://free-llm-router.cn-hangzhou.ots.aliyuncs.com` |
| `TABLESTORE_INSTANCE` | `free-llm-router` |
| `TABLESTORE_AK` | `/tmp/fc-deploy-secrets.env` 里的 `ALIYUN_AK_ID` |
| `TABLESTORE_SK` | `/tmp/fc-deploy-secrets.env` 里的 `ALIYUN_AK_SECRET` |

## 函数 1：free-llm-router-gateway（Web 函数，网关入口）

在 FC 控制台（华东1杭州）新建函数：

- 函数名称：`free-llm-router-gateway`
- 运行环境：自定义运行时（Custom Runtime）
- 启动命令：`node server.mjs`
- 监听端口：`9000`
- 内存：512 MB；CPU：0.5 核；超时：600 秒（SSE 长流需要，默认 3 秒会断流）
- 代码：上传 `/tmp/fc-deploy-code.zip`（上传后确认 server.mjs 在根目录）
- 环境变量：上面 6 个
- 触发器：HTTP 触发器，认证方式匿名（anonymous），方法全选
  （GET、POST、PUT、DELETE、PATCH、HEAD、OPTIONS）
- 建好后记下 HTTP 触发器地址，形如 `https://free-llm-router-gateway-xxx.cn-hangzhou.fcapp.run`——
  这就是新的网关地址。

## 函数 2：free-llm-router-scheduler（定时函数）

在同一地域再建一个函数：

- 函数名称：`free-llm-router-scheduler`
- 运行环境：Node.js 20（内置运行时）
- 处理程序（Handler）：`timer.handler`
- 内存：512 MB；CPU：0.5 核；超时：900 秒
- 代码：上传同一个 `/tmp/fc-deploy-code.zip`
- 环境变量：上面同样的 6 个
- 触发器：定时触发器（Timer），Cron 表达式 `0 */5 * * * *`，启用。
  （每 5 分钟跑续期 + QQ 主动说话 + 任务 watchdog；代码里用 `Date.now()` 自己算 UTC+8 时间，不用配时区。）

## 部署后验证（按顺序）

1. `curl https://<网关地址>/healthz` 应返回 `{"ok":true,...}`。
2. 打开 `https://<网关地址>/panel/`（注意：FC 内置域名会强制 `Content-Disposition: attachment`，
   浏览器打开面板可能变成下载——这是已知限制，API 调用不受影响；面板要在浏览器里正常用
   得配已备案的自定义域名，用户有没有备案域名未知，不要自己去买域名或备案。先确认 API 通。）
3. `curl https://<网关地址>/v1/models`（带面板主密钥）应返回模型列表。
4. `GET /v1/credits` 应返回积分总额。
5. 看 FC 控制台日志：冷启动应自动建好 6 张 Table Store 表
   （accounts、credentials、login_sessions、sessions、task_runs、kv）。
6. 确认定时触发器是启用状态；等一个 5 分钟周期，看 scheduler 有没有正常跑（日志里应有 runScheduledJobs）。
7. 发一条聊天测试；QQ 群里 @ 机器人回一条（QQ 回调地址要先改成新的 FC 地址，见下）。

## 部署后要做的事（见 MIGRATION.md）

1. 跑迁移脚本搬 A 类数据（账号状态、豆包当日额度、用量按天聚合）：
   `CF_BASE=https://free-llm-router.muse-wbpool.workers.dev ADMIN_KEY=<面板主密钥> TABLESTORE_ENDPOINT=... TABLESTORE_INSTANCE=free-llm-router TABLESTORE_AK=... TABLESTORE_SK=... node dist/migrate.mjs`
2. 全部上游账号必须重登（WorkBuddy 设备码、豆包手机短信），因为凭据密文读不出来。
3. 全部子密钥必须重发（只存了 SHA-256，明文已丢），每个客户端改新地址 + 新密钥。
4. QQ 机器人：面板里重填 AppSecret；QQ 开放平台把回调地址改成新的 FC 地址 + `/qq/webhook`
   （旧的 pages.dev 转发地址不再用）。**QQ 回调是否接受 `fcapp.run` 域名尚未核实，上线前要单独确认。**
5. Cloudflare 那边的网关先别动、别关，至少留一周；确认 FC 稳定后再考虑停 CF。

## 费用（部署前已核实）

- 本次部署前一分钱没花（什么都没部署、没在阿里云上创建收费资源；Table Store 实例本身不收费，按用量计费）。
- 新用户每月 15 万 CU 免费（连续 3 个月）；网关估算每月约 4–8 万 CU，在免费额度内。
- Table Store 费用预计几毛到两三块/月，但人民币单价未核实，上线前要在控制台定价页核对一次。
- 部署完成后还要做一次阿里云防扣费设置检查（清单在 `~/workspace/aliyun-billing-checklist.md`，
  最危险的三项：最小实例数/预留实例、VPC + NAT 网关、试用额度过期后自动转按量）。

## 回滚

出问题就把客户端地址改回 `https://free-llm-router.muse-wbpool.workers.dev`，
把 QQ 回调地址改回原来的 pages.dev 转发地址——CF 那边一直没动。
