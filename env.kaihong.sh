# 鸿汇影 · 开鸿侧环境变量模板
# 用法：`. ./env.kaihong.sh`（启动脚本会自动加载本文件）
# 原则：只 export 真实存在的路径；不存在的留空，脚本会 SKIP，绝不硬编码假路径。

setkh_path() { k="$1"; v="$2"; if [ -n "$v" ] && [ -e "$v" ]; then export "$k=$v"; else unset "$k"; fi; }
setkh_dir()  { k="$1"; v="$2"; if [ -n "$v" ] && [ -d "$v" ]; then export "$k=$v"; else unset "$k"; fi; }

KH_ROOT=/data/honghub
PY="$(command -v python3 || true)"
HDC="$(command -v hdc || true)"
CFD="$(command -v cloudflared || true)"
JAVA="$(command -v java || true)"
HVIGORW="$(command -v hvigorw || true)"

setkh_path KH_PYTHON           "$PY"
setkh_path KH_HDC              "$HDC"
setkh_path KH_CLOUDFLARED      "$CFD"
setkh_path KH_ENV_FILE         "$KH_ROOT/.env"
setkh_dir  KH_PROJECT_ROOT     "$KH_ROOT"
setkh_dir  KH_MIRROR_DIR       "$KH_ROOT/server/site"
setkh_dir  KH_DESKTOP_DIR      "$KH_ROOT/delivery"
setkh_dir  KH_DOC_DIR          "$KH_ROOT/docs"
setkh_path KH_CURRENT_URL_FILE "$KH_ROOT/server/current-url.txt"
# 开鸿设备端工程根：release-deliver / oneclick-release 用它替代写死会话路径；不设则相关步骤 SKIP
setkh_dir  KH_KAIHONG_PROJECT  "${KH_KAIHONG_PROJECT:-}"

# 只有设备端也要重签 HAP / 编译原生壳时才设下面几项；否则留空，脚本会 SKIP
setkh_dir  JAVA_HOME    "${JAVA_HOME:-}"
setkh_path KH_JAVA      "${KH_JAVA:-$JAVA}"
setkh_dir  OH_SDK_HOME  "${OH_SDK_HOME:-}"
setkh_path OH_TOOLCHAIN "${OH_TOOLCHAIN:-}"
setkh_path KH_HVIGORW   "${KH_HVIGORW:-$HVIGORW}"

# KH_TUNNEL_URL 只有隧道确实起来并拿到 URL 后再 export；留空时 publish-free.js 只 SKIP
# KH_ACCESS_TOKEN 只有在 KH_HOST=0.0.0.0（局域网访问）时才需要设置
