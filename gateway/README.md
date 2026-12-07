# 网关 free-llm-router（已从阿里云 FC 搬到这里）

原来跑在阿里云 FC（函数 `free-llm-router-gateway`，TableStore 存数据）。
2026-12-07 郝爷令：不用阿里云了，整个搬到 OK 库、在 GitHub Actions 里跑。
搬法：代码、数据、配置原样搬，密文不解密、不动；跑起来时网关自己用
环境变量里的 `CREDENTIAL_KEY` 解密，跟在 FC 上一样。

## 目录

- `src/`：网关源码（TypeScript）。入口 `src/fc/server-entry.ts`，`node dist/server.mjs` 起 HTTP 服务，默认端口 9000。
- `data/store.json`：从阿里云 TableStore 原样导出的全部数据（accounts 7 行、credentials 8 行、login_sessions 3 行、sessions 0 行、task_runs 8 行、kv 83 行）。密文原样，未解密。
- `scripts/build.sh`：构建（esbuild 打成 `dist/server.mjs` + `dist/timer.js` + `dist/migrate.mjs`）。
- `scripts/export-tablestore.mjs`：从 TableStore 再导一份种子数据的工具（见下）。
- `s.yaml`：原来 FC 的部署配置（留作参考，Actions 不用它）。
- `src/fc/file-store.ts`：新增的文件行存储（`RowStore` 的 JSON 文件实现），Actions 里就用它，不连阿里云。

## 存储：文件，不连 TableStore

网关的状态读写走 `RowStore` 接口（`src/fc/store.ts`）。FC 上用 TableStore，
这里用文件：

- `FC_STORE=file` + `FC_STORE_FILE=./data/store.json`（默认就是这个路径）。
- `src/fc/file-store.ts` 实现与 TableStore/内存版完全相同的 `version` CAS 语义。
- `data/store.json` 是种子数据，随仓库走；每次跑从它读起。
  跑的过程中网关会改它（用量、账号状态），但 Actions 里跑完就丢了，
  不会写回仓库——每轮都从提交的种子数据开始。

## 配置（Secrets，不写进仓库）

在仓库 Settings → Secrets and variables → Actions 里加两个 Secrets：

| Secret 名 | 是什么 |
|---|---|
| `GATEWAY_CREDENTIAL_KEY` | 凭据 AES-GCM 解密密钥（原来 FC 函数环境变量里的 `CREDENTIAL_KEY`） |
| `GATEWAY_API_KEY` | 面板主密钥 / 调接口的 key（原来 FC 的 `API_KEY`，与上面是同一个值） |

本地跑时直接 `export CREDENTIAL_KEY=... API_KEY=...` 即可。
`TABLESTORE_*` 在这里用不到了（只有再导出数据时才用，见下）。

## 在 Actions 里跑

工作流文件是 `.github/workflows/gateway.yml`（内容见 `github-workflow.yml`，
因 GitHub App 不能直接推 workflow 文件，需在网页上建这一个文件、把内容贴进去）。
触发：手动（Actions → Run workflow）或推 `gateway/**` 时自动跑。
它做：`npm ci` → `bash scripts/build.sh` → 起网关（文件存储）→ 调
`buddy/deepseek-v4.1-flash` 回一句话 → 验证通过。

本地验（不用 Actions 也能跑）：

```bash
npm ci && bash scripts/build.sh
CREDENTIAL_KEY=... API_KEY=... FC_STORE=file FC_STORE_FILE=./data/store.json PORT=9000 node dist/server.mjs
curl http://127.0.0.1:9000/v1/models -H "Authorization: Bearer $API_KEY"
```

## 再导出数据（TableStore → 种子文件）

阿里云那边数据变了（账号重登、用量涨了）想同步过来时：

```bash
TABLESTORE_ENDPOINT=... TABLESTORE_INSTANCE=... \
TABLESTORE_AK=... TABLESTORE_SK=... \
node scripts/export-tablestore.mjs data/store.json
```

注意：本机直连 TableStore 会被出口代理拦，脚本里已带 CONNECT 隧道代理
（走 `https_proxy` 环境变量），不用改。
导完把 `data/store.json` 提交即可。密文原样导出，不解密。

## 没搬的东西

- `docs/`：参考文档（1M），为了一次推完（push 限 5M）这次没放进来，网关跑起来不需要它；要的话以后再补。
- 定时函数（原来 FC 上每 5 分钟的 scheduler，续期 + 任务 watchdog）：
  这次只搬了 Web 网关；定时任务要另配一个 Actions 定时工作流才跑得起来，
  不在本次范围。
