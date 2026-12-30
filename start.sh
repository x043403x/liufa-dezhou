#!/usr/bin/env sh
set -e
cd "$(dirname "$0")"

PY=".venv/bin/python"
if [ ! -x "$PY" ]; then
  echo "[六发德州] 首次运行：正在创建虚拟环境并安装依赖..."
  python3 -m venv .venv
fi
"$PY" -c "import aiohttp" 2>/dev/null || {
  echo "[六发德州] 正在安装依赖 aiohttp..."
  "$PY" -m pip install -r requirements.txt
}

exec "$PY" server.py "$@"
