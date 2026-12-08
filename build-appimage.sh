#!/usr/bin/env bash
# 打包 quant-desktop 为 AppImage（Linux 通用可执行格式）。
#
# 使用：
#   ./build-appimage.sh                # 正常构建
#   APPIMAGE_PROXY=http://127.0.0.1:8118 ./build-appimage.sh
#
# 前置依赖（Tauri 首次构建需要装）：
#   sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file \
#                    libxdo-dev libssl-dev libayatana-appindicator3-dev \
#                    librsvg2-dev pkg-config

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

# --- Node ---
if ! command -v node >/dev/null 2>&1; then
  # 兼容 TRAE 内置的 node 路径
  TRAE_NODE_DIR="$HOME/.trae-cn/binaries/node/versions/current/bin"
  if [ -x "$TRAE_NODE_DIR/node" ]; then
    export PATH="$TRAE_NODE_DIR:$PATH"
  fi
fi
if ! command -v node >/dev/null 2>&1; then
  echo "找不到 node，请先安装 Node.js 18+ 或在 PATH 里能找到它" >&2
  exit 1
fi
echo "[1/4] node: $(node --version)"

# --- 代理（可选，用来下载 AppRun / linuxdeploy / appimagetool） ---
PROXY="${APPIMAGE_PROXY:-${http_proxy:-${https_proxy:-}}}"
if [ -n "$PROXY" ]; then
  export http_proxy="$PROXY"
  export https_proxy="$PROXY"
  export HTTP_PROXY="$PROXY"
  export HTTPS_PROXY="$PROXY"
  echo "[2/4] 使用代理: $PROXY"
else
  echo "[2/4] 未设置代理（若下载失败请重试 APPIMAGE_PROXY=http://host:port）"
fi

# --- AppImage 工具（缓存到 /tmp，失败时手动下载） ---
TOOL_DIR="/tmp/appimage-src"
mkdir -p "$TOOL_DIR"
download() {
  local url="$1" dest="$2"
  if [ -s "$dest" ] && [ "$(stat -c%s "$dest")" -gt 10000 ]; then
    return 0
  fi
  echo "  下载 $(basename "$dest") ..."
  curl -L --connect-timeout 15 --max-time 600 \
    ${PROXY:+-x "$PROXY"} \
    -o "$dest" "$url" || return 1
}

echo "[3/4] 准备 AppImage 打包工具 ..."
download "https://github.com/tauri-apps/binary-releases/releases/download/apprun-old/AppRun-x86_64" \
         "$TOOL_DIR/AppRun-x86_64" || { echo "下载 AppRun 失败，请用代理重试"; exit 1; }
download "https://github.com/tauri-apps/binary-releases/releases/download/linuxdeploy/linuxdeploy-x86_64.AppImage" \
         "$TOOL_DIR/linuxdeploy-x86_64.AppImage" || { echo "下载 linuxdeploy 失败，请用代理重试"; exit 1; }
chmod +x "$TOOL_DIR"/*

export APPIMAGE_APP_RUN_PATH="$TOOL_DIR/AppRun-x86_64"
export APPIMAGE_LINUXDEPLOY_PATH="$TOOL_DIR/linuxdeploy-x86_64.AppImage"

# --- 构建 ---
echo "[4/4] 执行 tauri build --bundles appimage ..."
cd "$ROOT"
npm run tauri -- build --bundles appimage 2>&1 | tail -20

# --- 结果 ---
OUT_DIR="$ROOT/src-tauri/target/release/bundle/appimage"
echo ""
echo "✅  完成："
ls -lh "$OUT_DIR"/*.AppImage 2>/dev/null || { echo "没找到产物，查看上方输出排查"; exit 1; }
