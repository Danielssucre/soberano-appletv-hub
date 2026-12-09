# Interfaces de Panteón Streaming

Una sola base de código produce dos interfaces:

| Build | Salida | Dónde se usa | Rutas |
|---|---|---|---|
| **TV** | `tv_webos/app/index.html` | App LG webOS (control remoto) | TV: `/tvapp` (y `/` con navegador webOS) · Mac: `/tvapp` |
| **iPad / móvil** | `clients/dist/mobile.html` | iPad, iPhone y navegadores | TV y Mac: `/ipad`, `/tablet`, `/mobile`, `/movil` (y `/` desde un navegador que no sea webOS) |

## Carpetas

- `shared/`: lo común. `head.html`, `styles.css`, `body.html` y el JS dividido por secciones en `shared/js/NNN-*.js`.
- `tv/js/`: solo TV. Por ahora contiene funciones vacías para las llamadas compartidas a AirPlay y al modo táctil.
- `mobile/js/`: solo iPad/móvil. Incluye AirPlay, subtítulos por AirPlay, gestos táctiles, el scrubber táctil, la pantalla completa nativa de iOS y PiP.
- Bloques condicionales dentro de las fuentes compartidas:
  - En `head.html` y `body.html`: `<!-- @only tv -->` / `<!-- @only mobile -->` … `<!-- @end-only -->`.
  - En CSS y JS: `/* @only mobile */` … `/* @end-only */`.

  Hoy se usan para:
  - el SDK de webOS (solo TV);
  - los metadatos PWA de Apple y los botones de AirPlay y pantalla completa (solo móvil);
  - los `@media` de pantallas de hasta 1200 px (solo móvil).
- Los módulos JS de `shared/`, `tv/` y `mobile/` se intercalan por su prefijo numérico y se concatenan en un único `<script>`. Así las funciones siguen visibles entre módulos, igual que antes.

## Flujo

```sh
python3 clients/build.py          # regenera las dos salidas (se versionan)
python3 clients/build.py --check  # falla si alguna salida no coincide con las fuentes
python3 -m unittest discover -s clients -p "test_*.py"
node scripts/smoke_ui.mjs http://127.0.0.1:9099/ipad mobile   # prueba en Chrome headless (errores JS + módulos)
node scripts/smoke_ui.mjs http://127.0.0.1:9099/tvapp tv
```

`tv_webos/deploy_to_tv.sh` ejecuta el build antes de desplegar. Instala `tv_ui.html` (TV) e `ipad_vault.html` (iPad/móvil) en la TV.

Edita siempre las fuentes de `clients/`, nunca las salidas generadas.
