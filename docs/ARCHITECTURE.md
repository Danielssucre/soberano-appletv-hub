# Arquitectura — Panteón Streaming

| Componente | Ruta | Runtime | Puerto | Rol |
|---|---|---|---|---|
| Daemon torrent→HLS | `daemon/` | Node (ESM) | 9097 | WebTorrent en RAM, ffmpeg/VideoToolbox, motor IPTV, hash OpenSubtitles |
| Proxy HTTP/HLS/DLNA | `proxy/` | Python 3 | 9099 | Scrapers, proxy HLS, DLNA, guardas SSRF |
| Aligner | `aligner/` | Python (MLX Whisper) | — | Sincronía de subtítulos |
| Web | `web/` | HTML/JS | — | Cliente de navegador |
| Interfaces | `clients/` | HTML/JS (build Python) | — | Fuentes comunes + TV + iPad/móvil; `build.py` genera ambas (ver `clients/README.md`) |
| App + servicio TV | `tv_webos/` | webOS 5 (Node 8.12, CommonJS) | — | UI TV generada (`app/index.html`), servicio (`service/`), deploy (`deploy_to_tv.sh`) |
| Scripts | `scripts/` | Python/shell | — | Rotación de logs, LaunchAgents |

## Módulos puros (ya extraídos y con tests)
- `daemon/`: `net_guards.js`, `copy_policy.js`, `osdb_hash.js`, `process_guard.js`, `safe_paths.js`
- `daemon/chunk_store.js` (almacén RAM acotado de chunks) y `daemon/iptv_engine.js` (verificador/proxy IPTV); se configuran desde el daemon con `setStoreClient` y `configureIptvEngine`.
- `proxy/net_guards.py`, `proxy/vtt_utils.py` (SRT/VTT puro)
- `tv_webos/service/lib/`: `torrent_quality.js`, `subtitle_rank.js`, `request_guard.js` (extraídos de `service.js`; el deploy los copia a la TV).

## Monolitos pendientes de dividir
| Archivo | Líneas | Plan |
|---|---|---|
| `tv_webos/service/service.js` | ~6.0k | Ya salieron 3 módulos a `service/lib/`. Siguen: TMDB, scrapers y rutas HTTP. Restricción: Node 8.12, sin `?.`, `??`, `new URL()`. |
| `daemon/soberano_torrent_daemon.js` | ~2.2k | Ya salieron chunk_store e iptv_engine. Queda `handleRequest` (~1.2k líneas): separar rutas por dominio. |
| `proxy/anime_stream_proxy.py` | ~3.4k | Salieron las utilidades VTT. Lo demás comparte estado global (cachés, hilos) y la clase del handler (~1.8k líneas): dividirlo exige pasar ese estado a objetos. |
| `tv_webos/app/index.html` | 1.5 MB (generado) | Ya dividido en `clients/` (29 secciones JS, CSS, HTML) con builds separados TV / iPad-móvil. Siguiente paso posible: sacar la bóveda base (`005-boveda-local-base.js`, ~6.3k líneas de datos) a JSON. |

Regla: cada extracción va en su propio commit, con tests y una prueba en vivo antes del deploy.

## Seguridad
Secretos en `tv_webos/service/secrets.json` (ignorado por git). Guardas de LAN, Host/Origin, SSRF con IP fijada, límites de tamaño y rutas `/hls/` estrictas. Detalle en el README.

## Interfaces y rutas
| Ruta | Servicio TV (192.168.128.5:9099) | Proxy Mac (:9099) |
|---|---|---|
| `/tvapp` | build TV | build TV (respaldo del lanzador) |
| `/ipad`, `/tablet`, `/mobile`, `/movil` | build iPad/móvil | build iPad/móvil |
| `/` | según navegador (webOS → TV, resto → móvil) | — |
