#!/usr/bin/env bash
# Migra los LaunchAgents de macOS para que corran desde esta carpeta aislada
# en lugar de ~/Desktop/mushoko y ~/.soberano-daemon.
# Ejecutar manualmente SOLO cuando hayas verificado que todo funciona bien.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
AGENTS="$HOME/Library/LaunchAgents"
BACKUP="$HOME/Library/LaunchAgents/backup_pre_isolation_$(date +%Y%m%d_%H%M%S)"
mkdir -p "$BACKUP"

echo "[1/3] Respaldando LaunchAgents actuales en $BACKUP..."
cp "$AGENTS/com.soberano.animevault.plist" "$BACKUP/" 2>/dev/null || true
cp "$AGENTS/com.soberano.torrentdaemon.plist" "$BACKUP/" 2>/dev/null || true

if [ ! -d "$ROOT/daemon/node_modules" ]; then
    echo "[1.5/3] Instalando dependencias de daemon (npm ci)..."
    (cd "$ROOT/daemon" && npm ci)
fi

echo "[2/3] Actualizando com.soberano.animevault.plist -> $ROOT/proxy/anime_stream_proxy.py"
cat > "$AGENTS/com.soberano.animevault.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.soberano.animevault</string>
    <key>ProgramArguments</key>
    <array>
        <string>/opt/homebrew/bin/python3</string>
        <string>${ROOT}/proxy/anime_stream_proxy.py</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${ROOT}</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
        <key>Crashed</key>
        <true/>
        <key>SuccessfulExit</key>
        <false/>
    </dict>
    <key>ProcessType</key>
    <string>Interactive</string>
    <key>Nice</key>
    <integer>-5</integer>
    <key>ThrottleInterval</key>
    <integer>5</integer>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PYTHONUNBUFFERED</key>
        <string>1</string>
    </dict>
    <key>StandardOutPath</key>
    <string>/tmp/com.soberano.animevault.stdout.log</string>
    <key>StandardErrorPath</key>
    <string>/tmp/com.soberano.animevault.stderr.log</string>
</dict>
</plist>
EOF

echo "[2.5/3] Actualizando com.soberano.torrentdaemon.plist -> $ROOT/daemon/soberano_torrent_daemon.js"
cat > "$AGENTS/com.soberano.torrentdaemon.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.soberano.torrentdaemon</string>
    <key>ProgramArguments</key>
    <array>
        <string>/opt/homebrew/bin/node</string>
        <string>${ROOT}/daemon/soberano_torrent_daemon.js</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${ROOT}/daemon</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    </dict>
    <key>KeepAlive</key>
    <true/>
    <key>RunAtLoad</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>2</integer>
    <key>StandardOutPath</key>
    <string>/tmp/soberano_daemon.log</string>
    <key>StandardErrorPath</key>
    <string>/tmp/soberano_daemon.log</string>
</dict>
</plist>
EOF

echo "[3/3] Recargando LaunchAgents..."
UID_NUM="$(id -u)"
launchctl bootout "gui/${UID_NUM}/com.soberano.animevault" 2>/dev/null || true
launchctl bootout "gui/${UID_NUM}/com.soberano.torrentdaemon" 2>/dev/null || true
sleep 1.5
launchctl bootstrap "gui/${UID_NUM}" "$AGENTS/com.soberano.animevault.plist" 2>/dev/null || launchctl kickstart -k "gui/${UID_NUM}/com.soberano.animevault"
launchctl bootstrap "gui/${UID_NUM}" "$AGENTS/com.soberano.torrentdaemon.plist" 2>/dev/null || launchctl kickstart -k "gui/${UID_NUM}/com.soberano.torrentdaemon"
echo "✅ Migración completa. Ambos servicios corren ahora desde ${ROOT}."
