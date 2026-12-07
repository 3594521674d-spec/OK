#!/usr/bin/env bash
# FC 部署产物打包（不部署，只产出 dist/，见 s.yaml 与 src/fc/README.md）。
#
# 产物（全部在 dist/，部署时整个目录当代码包上传）：
# - `server.mjs`：Web 函数（自定义运行时，Node 20），`node server.mjs` 起 HTTP 服务器；
# - `timer.js`：定时函数（内置 nodejs20 事件函数，CJS），handler 名 `timer.handler`；
# - `migrate.mjs`：一次性迁移脚本（本地跑，见 src/fc/migrate.ts）；
# - `node_modules/`：`tablestore` 运行时依赖闭包（见下）。
#
# 面板静态资源（.html / .css.txt / .js.txt）用 esbuild text loader 打进 bundle，
# 与 CF 版的 Wrangler Text 规则等价；
# `compileWasm()` 会在冷启动时编译一次、模块级缓存。
#
# ⚠️ `tablestore` 必须 `--external`（不打进 bundle）：
# esbuild 把它的 CJS 代码转成 ESM 后，`lib/util.js` 里 `require('crypto')`
# 会变成运行时抛错的动态 require（`Dynamic require of "crypto" is not supported`），
# 服务起不来。外置后 Node 在运行时从 `dist/node_modules/` 正常加载 CJS 包。
# 故 dist/ 必须**连同 node_modules 一起**上传（s.yaml 的 code 就是 ./dist）。
set -euo pipefail
cd "$(dirname "$0")/.."

rm -rf dist
mkdir -p dist

# ⚠️ dist/ 里必须有一份 `{"type":"commonjs"}`：`timer.js` 是 CJS bundle，
# 靠「目录里没有 type:module 的 package.json」才被当成 CJS 加载。
# 若部署时代码被放进一个 type:module 的包里，FC 的 require 就会把它当 ESM、
# 导出变成空对象（本地已实测踩到）。这份文件把 CJS 意图写死。
printf '%s' '{"type":"commonjs"}' > dist/package.json

ESBUILD=./node_modules/.bin/esbuild
LOADERS="--loader:.html=text --loader:.css.txt=text --loader:.js.txt=text"

# Web 函数（自定义运行时，ESM）
$ESBUILD src/fc/server-entry.ts \
  --bundle --format=esm --platform=node --target=node20 \
  --external:tablestore \
  $LOADERS \
  --outfile=dist/server.mjs --log-level=warning

# 定时函数（内置 nodejs20 事件函数，CJS，handler=timer.handler）
$ESBUILD src/fc/timer-entry.ts \
  --bundle --format=cjs --platform=node --target=node20 \
  --external:tablestore \
  $LOADERS \
  --outfile=dist/timer.js --log-level=warning

# 迁移脚本（本地跑，ESM）
$ESBUILD src/fc/migrate.ts \
  --bundle --format=esm --platform=node --target=node20 \
  --external:tablestore \
  $LOADERS \
  --outfile=dist/migrate.mjs --log-level=warning

# tablestore 运行时依赖闭包（`@types/*` 与 `undici-types` 是纯类型包，运行时不需要）：
# tablestore, buffer, flatbuffers, int64-buffer, protobufjs,
# @protobufjs/{aspromise,base64,codegen,eventemitter,fetch,float,inquire,path,pool,utf8},
# base64-js, ieee754, isarray, long
mkdir -p dist/node_modules/@protobufjs
for pkg in tablestore buffer flatbuffers int64-buffer protobufjs base64-js ieee754 isarray long; do
  cp -r "node_modules/$pkg" "dist/node_modules/$pkg"
done
for pkg in aspromise base64 codegen eventemitter fetch float inquire path pool utf8; do
  cp -r "node_modules/@protobufjs/$pkg" "dist/node_modules/@protobufjs/$pkg"
done

# 剪掉 protobufjs 的 cli/（约 19M，pbjs/pbts 代码生成工具，运行时用不到）：
# tablestore 只 require("protobufjs/minimal")。不剪的话部署包 6.3M，
# 出口代理大文件上传经常被掐断（2026-11-13 11:57 起连续 7 次部署失败）。
# 剪完部署包约 1.5M，小得多。
rm -rf dist/node_modules/protobufjs/cli dist/node_modules/protobufjs/bin dist/node_modules/protobufjs/scripts

echo '--- dist/ ---'
ls -la dist
du -sh dist

# 体积预算门（2026-11-15 巡查，短板 337；对照 openclaw 构建里的 size budget）：
# 上传的是 zip 压缩后的部署包（fc_deploy_sdk.py 用 ZIP_DEFLATED 打包），
# 出口代理掐大文件上传（zip 6.3M 时连续 7 次部署失败）—— 构建时按同样
# 的压缩方式称一下，超 4M 就失败，不进入部署。现在 zip 约 2.5M。
# 注意：量的是 zip 体积，不是 dist/ 原始体积（dist/ 现在约 11M，压缩后约 2.5M）。
python3 -m zipfile -c /tmp/.fc-size-probe.zip dist >/dev/null
ZIP_BYTES=$(stat -c%s /tmp/.fc-size-probe.zip)
rm -f /tmp/.fc-size-probe.zip
BUDGET_BYTES=$((4 * 1024 * 1024))
if [ "$ZIP_BYTES" -gt "$BUDGET_BYTES" ]; then
  echo "部署包体积超预算：${ZIP_BYTES} 字节 > ${BUDGET_BYTES} 字节（4M），构建失败" >&2
  exit 1
fi
echo "部署包体积 ${ZIP_BYTES} 字节（zip，预算 4M），通过"
