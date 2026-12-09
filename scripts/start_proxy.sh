#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PYTHONUNBUFFERED=1
export SOBERANO_PORT="${SOBERANO_PORT:-9099}"
echo "[Soberano Proxy] Iniciando en puerto ${SOBERANO_PORT} desde ${ROOT}..."
exec /opt/homebrew/bin/python3 "$ROOT/proxy/anime_stream_proxy.py"
