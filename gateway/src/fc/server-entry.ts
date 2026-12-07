/**
 * Web 函数入口（自定义运行时，Node 20）：
 * `node dist/server.mjs` —— 起 HTTP 服务器，监听 `0.0.0.0:$PORT`。
 *
 * 打包见 `scripts/build.sh`：esbuild 把全部源码（含面板静态资源）
 * 打成单个 `dist/server.mjs`。
 */
import { startHttpServer } from './handler.js'

await startHttpServer()
