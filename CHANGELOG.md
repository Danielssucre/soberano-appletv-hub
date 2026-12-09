# Changelog

## 2026-12-08
- Rebrand a **Panteón Streaming** con símbolo P (título, icono, cabecera, textos visibles). El id de la app (`com.soberano.appletvhub`) no cambia.
- Endurecimiento de seguridad en daemon, proxy y servicio TV (SSRF, guardas LAN/Host/Origin, secretos fuera del código).
- Ranking de calidad de torrents y sincronía de subtítulos por hash OpenSubtitles.
- Rotación de logs con LaunchAgent; datos de ejecución fuera de git.
- Refactor: `service/lib/` (TV), `daemon/chunk_store.js`, `daemon/iptv_engine.js`, `proxy/vtt_utils.py`, con pruebas. Daemon 3364→2242 líneas.
- Interfaces separadas: `clients/` genera la de TV (sin AirPlay, táctil ni metadatos de Apple; 82 KB menos) y la de iPad/móvil (sin SDK webOS). El proxy del Mac deja de servir una copia vieja en `/ipad`.
- Documentación: `docs/ARCHITECTURE.md`, CI en `.github/workflows/tests.yml`.
