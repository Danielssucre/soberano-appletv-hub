# Arquitectura — Panteón Streaming

| Componente | Ruta | Runtime | Puerto | Rol |
|---|---|---|---|---|
| Daemon torrent→HLS | `daemon/` | Node (ESM) | 9097 | WebTorrent en RAM, ffmpeg/VideoToolbox, motor IPTV, hash OpenSubtitles |
| Proxy HTTP/HLS/DLNA | `proxy/` | Python 3 | 9099 | Scrapers, proxy HLS, DLNA, guardas SSRF |
| Aligner | `aligner/` | Python (MLX Whisper) | — | Sincronía de subtítulos |
| Web | `web/` | HTML/JS | — | Cliente de navegador |
| App + servicio TV | `tv_webos/` | webOS 5 (Node 8.12, CommonJS) | — | UI (`app/`), servicio (`service/`), deploy (`deploy_to_tv.sh`) |
| Scripts | `scripts/` | Python/shell | — | Rotación de logs, LaunchAgents |

## Módulos puros (ya extraídos y con tests)
- `daemon/`: `net_guards.js`, `copy_policy.js`, `osdb_hash.js`, `process_guard.js`, `safe_paths.js`
- `proxy/net_guards.py`
- `tv_webos/service/service.js` contiene bloques puros delimitados por `// BEGIN … / END` (torrent-quality, subtitle-rank, request-guard) que los tests extraen.

## Monolitos pendientes de dividir
| Archivo | Líneas | Plan |
|---|---|---|
| `tv_webos/service/service.js` | ~6.1k | Mover los bloques BEGIN/END a `service/lib/*.js` (el deploy debe copiar `service/lib`). Restricción: Node 8.12, sin `?.`, `??`, `new URL()`. |
| `daemon/soberano_torrent_daemon.js` | ~3.4k | Extraer motor IPTV y chunk store a `daemon/lib/`. |
| `proxy/anime_stream_proxy.py` | ~3.5k | Separar scrapers, HLS y DLNA en módulos. |
| `tv_webos/app/index.html` | 1.3 MB | Mover scripts y CSS inline a archivos externos. |

Regla: cada extracción va en su propio commit, con tests y una prueba en vivo antes del deploy.

## Seguridad
Secretos en `tv_webos/service/secrets.json` (ignorado por git). Guardas de LAN, Host/Origin, SSRF con IP fijada, límites de tamaño y rutas `/hls/` estrictas. Detalle en el README.
