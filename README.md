# Panteón Streaming (proyecto Soberano)

Repositorio independiente y autocontenido del ecosistema de streaming **Soberano** (Zero-Disk RAM HLS Proxy, DLNA, WebTorrent RAM-HLS Daemon, Whisper MLX Subtitle Aligner y LG webOS App), desacoplado de `~/Desktop/mushoko`.

## Estructura

```text
soberano/
├── proxy/        # Servidor HTTP/HLS/DLNA en RAM (:9099, configurable vía SOBERANO_PORT)
├── daemon/       # Demonio P2P WebTorrent + VideoToolbox HLS (:9097)
├── aligner/      # Alineador de subtítulos Whisper MLX (:9098)
├── web/          # Interfaces iPad / Safari / Apple TV / PWA + paquetes iOS (web/ios/)
├── tv_webos/     # App nativa LG Smart TV webOS + deploy_to_tv.sh
├── data/         # Catálogo SQLite (anime_catalog.sqlite) y subtítulos (.vtt)
├── config/       # Claves locales de emparejamiento LG TV (ignorado en git)
└── scripts/      # Lanzadores locales y migración opcional de LaunchAgents
```

## Uso rápido

```bash
# Probar el proxy en un puerto alterno sin interferir con el servicio actual (:9099)
SOBERANO_PORT=9199 ./scripts/start_proxy.sh

# Arrancar el proxy en el puerto principal (:9099)
./scripts/start_proxy.sh

# Arrancar el demonio torrent (:9097)
./scripts/start_daemon.sh
```

## Seguridad del demonio (puerto 9097)

El demonio escucha en `0.0.0.0` para que la TV y el iPad lo alcancen, así que `daemon/net_guards.js` aplica estas reglas:

- Solo atiende clientes de la LAN / loopback; el `Host` debe ser una IP, `localhost` o `*.local`, y el `Origin` (si existe) debe venir de la LAN. Esto bloquea páginas web externas y DNS rebinding.
- Las URLs que el cliente pide descargar (`/api/iptv/*`, `/api/fast_fetch`) no pueden apuntar a loopback, LAN ni link-local, tampoco en redirecciones. ffmpeg/ffprobe sobre URLs remotas solo usan `http,https,tcp,tls,crypto`.
- `hash` debe ser un infoHash de 40 hex y `sub` solo puede ser `http://<IP LAN>:9099/subtitles/...`.

Variables de entorno (opcionales):

```bash
SOBERANO_ALLOWED_HOSTS=mac.lan,mi-mac.tail1234.ts.net   # nombres DNS extra confiables
SOBERANO_GUARD=off                                      # desactiva el control de clientes/Origin (solo para diagnosticar)
SOBERANO_MAX_COPY_BITRATE=6500000                       # límite de copia directa del H.264 (por defecto 9 Mbps; antes 6,5)
```

El proxy (puerto 9099) usa las mismas reglas de cliente (`proxy/net_guards.py`) y además:

- Toda salida HTTP del proceso (`urllib` y `urllib3`) queda limitada a `http`/`https` (sin `file://`, `ftp://`, `data:`) y no puede conectar a loopback, link-local, multicast ni reservados, tampoco en redirecciones. Las IPs privadas de la LAN siguen permitidas; `SOBERANO_BLOCK_LAN_FETCH=1` también las bloquea.
- `POST` con tope de tamaño (4 MB para subir subtítulos, 256 KB el resto) y los `CALLBACK` de UPnP solo pueden ser `http://<IP de la LAN>`.
- Si expones el proxy con un túnel (Cloudflare, Tailscale Funnel, etc.), el `Host` del túnel será rechazado a propósito: agrégalo con `SOBERANO_ALLOWED_HOSTS` o `SOBERANO_ALLOWED_HOST_SUFFIXES=.trycloudflare.com`. Esto deja el proxy accesible desde internet, así que hazlo solo si lo necesitas.

Las variables van en el entorno del servicio (por ejemplo en `EnvironmentVariables` del plist de `com.soberano.animevault`).

Endurecimiento adicional del demonio (puerto 9097):

- Errores: los de red transitorios de peers se ignoran; los inesperados se registran con stack y, si hay 3 en 60 s, el proceso sale y launchd lo relanza. Un error dentro de una ruta devuelve 500 solo para esa petición.
- `/hls/` solo acepta `/<infohash 40 hex>/<archivo simple>`; tope de tamaño en descargas (subtítulos 5 MB, respuestas 8 MB, segmentos 32 MB).
- TLS de IPTV verificado por defecto: un host con certificado roto se acepta sin verificar solo para playlists y segmentos, nunca para claves AES. `SOBERANO_IPTV_INSECURE_TLS=1` restaura el comportamiento anterior.
- El proxy conecta únicamente a las IPs que validó (sin DNS rebinding).

Servidor de la TV (puerto 9099 en la TV): misma guardia de cliente/Host/Origin. Los secretos (clave TMDB, clave de Cuevana) viven en `tv_webos/service/secrets.json`, que **no se versiona**; `deploy_to_tv.sh` se niega a desplegar sin él. Formato:

```json
{ "tmdb_api_key": "...", "cuevana_key": "...", "allowed_hosts": ["mi-tv.casa"], "guard": "on" }
```

Logs: `scripts/rotate_logs.py` (LaunchAgent `com.soberano.logrotate`, cada hora) rota a 3 generaciones comprimidas los logs de más de 20 MB. Instalación: `sed "s#__REPO__#$PWD#" scripts/com.soberano.logrotate.plist.template > ~/Library/LaunchAgents/com.soberano.logrotate.plist && launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.soberano.logrotate.plist`.

Datos no versionados: `data/subtitles/` (caché) y `data/anime_catalog.sqlite` (se regenera con la sincronización del proxy).

Pruebas: `cd daemon && npm test`, `cd proxy && python3 -m unittest -v test_net_guards`, `cd scripts && python3 -m unittest -v test_rotate_logs` y `cd tv_webos && node --test test/*.test.js` (en Node recientes, lista los archivos uno a uno si el patrón no se expande).

## Migrar los servicios en segundo plano (LaunchAgents)

Los servicios actuales en `~/Desktop/mushoko` y `~/.soberano-daemon` **no fueron detenidos ni modificados**. Cuando quieras que macOS arranque todo definitivamente desde esta carpeta:

```bash
./scripts/migrate_launchagents.sh
```
