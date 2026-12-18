#!/usr/bin/env sh
# 启动 MC 服务器管理面板；首次安装端口被占会自动试下一个端口
cd "$(dirname "$0")" || exit 1
command -v node >/dev/null 2>&1 || { echo "没找到 node，请先安装 Node.js 18+"; exit 1; }
NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)
if [ "$NODE_MAJOR" -lt 18 ] 2>/dev/null; then echo "当前 Node 版本太旧，面板需要 Node.js 18 以上：$(node -v 2>/dev/null)"; exit 1; fi
if [ -n "$1" ]; then exec node server-panel.js --server "$1" --auto-port; fi
exec node server-panel.js --auto-port
