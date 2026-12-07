#!/usr/bin/env bash
# 把 ECS 线上正在用的工作台 + 旧面板文件，拷进 dist/web/（FC 网关函数的静态站）。
#
# 必须在 bash scripts/build.sh 之后跑（build.sh 会 rm -rf dist）。
# 只拷线上 index.html 实际引用的文件（main.60898aab.js 等），
# /var/www/chat 里 140 多个旧 main.*.js（272M  stale bundle）不拷。
#
# 用法：bash scripts/package-web.sh
set -euo pipefail
cd "$(dirname "$0")/.."

SSH_OPTS=(-F /home/hatch/.ssh/config -o BatchMode=yes)
RSYNC=(rsync -avz --bwlimit=500 -e "ssh ${SSH_OPTS[*]}")

mkdir -p dist/web/static/js/async dist/web/static/css/async dist/web/static/media dist/web/skills dist/web/panel

# 工作台：根文件 + 当前 bundle + async chunk + 字体 + 技能（--files-from 按相对路径取）
cat > /tmp/.web-files.txt <<'EOF'
index.html
favicon.ico
favicon-16x16.png
favicon-32x32.png
apple-touch-icon.png
icon-192.png
icon-512.png
manifest.webmanifest
LICENSE
static/js/main.60898aab.js
static/css/main.459bb525.css
static/js/async/132.0bee573d.js
static/js/async/535.e10ba324.js
static/js/async/587.a50cdc9a.js
static/js/async/587.da099fe2.js
static/js/async/694.aa3e64e3.js
static/js/async/806.a39b5783.js
static/css/async/587.67560bd8.css
static/css/async/694.1382f613.css
EOF
# media（KaTeX 字体）与 skills 整个目录拷
"${RSYNC[@]}" --files-from=/tmp/.web-files.txt aliyun-server:/var/www/chat/ dist/web/
"${RSYNC[@]}" aliyun-server:/var/www/chat/static/media/ dist/web/static/media/
"${RSYNC[@]}" aliyun-server:/var/www/chat/skills/ dist/web/skills/
# 旧面板（单页）
"${RSYNC[@]}" aliyun-server:/var/www/panel/index.html dist/web/panel/
rm -f /tmp/.web-files.txt

echo '--- dist/web/ ---'
find dist/web -type f | sort
echo "文件数：$(find dist/web -type f | wc -l)，体积：$(du -sh dist/web | cut -f1)"

# 校验：index.html 引用的两个文件必须存在
grep -q 'static/js/main.60898aab.js' dist/web/index.html || { echo '校验失败：index.html 没引用 main.60898aab.js' >&2; exit 1; }
grep -q 'static/css/main.459bb525.css' dist/web/index.html || { echo '校验失败：index.html 没引用 main.459bb525.css' >&2; exit 1; }
test -f dist/web/static/js/main.60898aab.js || { echo '校验失败：main.60898aab.js 缺失' >&2; exit 1; }
test -f dist/web/static/css/main.459bb525.css || { echo '校验失败：main.459bb525.css 缺失' >&2; exit 1; }
test -f dist/web/panel/index.html || { echo '校验失败：panel/index.html 缺失' >&2; exit 1; }
echo '校验通过：index.html 引用的 bundle 与 CSS 都在，面板也在'

# 整包体积（网关 zip + web，部署走 ECS 直连阿里云，不走出口代理）
python3 -m zipfile -c /tmp/.fc-full-probe.zip dist >/dev/null
echo "部署包体积 $(stat -c%s /tmp/.fc-full-probe.zip) 字节（zip，含 web）"
rm -f /tmp/.fc-full-probe.zip
