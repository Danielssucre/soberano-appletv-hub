#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/daemon"
if [ ! -d "node_modules" ]; then
    echo "[Soberano Daemon] Instalando dependencias npm..."
    npm ci
fi
export SOBERANO_TORRENT_PORT="${SOBERANO_TORRENT_PORT:-9097}"
echo "[Soberano Daemon] Iniciando WebTorrent RAM-HLS en puerto ${SOBERANO_TORRENT_PORT}..."
exec /opt/homebrew/bin/node "$ROOT/daemon/soberano_torrent_daemon.js"
