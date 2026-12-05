#!/bin/sh
# 鸿汇影 · 开发端中枢启动器（KaihongOS / Linux / macOS）
# 用法：sh scripts/start-dev-kaihong.sh   停止：Ctrl+C
# 说明：开发端运维面板不是 HAP 页面，是中枢吐出来的网页；本脚本只负责把中枢拉起来。
set -e

# 定位项目根：脚本固定放在 <root>/scripts/ 下，拷到任何目录都能跑
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(dirname -- "$SCRIPT_DIR")
cd "$ROOT"

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] 未检测到 Node.js。请先装 Node.js 18+（应用中心搜 nodejs，或下载 OpenHarmony x86_64 版放进 PATH）。" >&2
  exit 1
fi
NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "[ERROR] Node.js 版本过低（当前 $(node -v)），需要 >= 18。" >&2
  exit 1
fi

# 加载开鸿环境变量（存在才加载；模板只 export 真实存在的路径）
if [ -f "$ROOT/env.kaihong.sh" ]; then
  . "$ROOT/env.kaihong.sh"
fi

# 开发端模式：暴露 /admin 与运维接口
export KH_DEV_MODE=1
export KH_CLIENT_ONLY=0
export KH_HOST=${KH_HOST:-127.0.0.1}
export PORT=${PORT:-8787}

echo "============================================================"
echo " 鸿汇影 · 开发端中枢"
echo " Node : $(node -v)"
echo " Root : $ROOT"
echo " 地址 : http://$KH_HOST:$PORT/admin"
if [ "$KH_HOST" != "127.0.0.1" ] && [ "$KH_HOST" != "::1" ] && [ "$KH_HOST" != "localhost" ]; then
  echo " [注意] 局域网模式：请确认已设 KH_ACCESS_TOKEN，否则中枢会拒绝启动。"
fi
echo " 停止 : Ctrl+C"
echo "============================================================"

exec node server/server.js
