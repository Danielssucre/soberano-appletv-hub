// Rutas seguras para servir archivos desde un directorio base sin salirse de él.
import path from 'path';

const HLS_REL_RE = /^([a-f0-9]{40})\/([A-Za-z0-9][A-Za-z0-9_.-]{0,100})$/i;

// pathname completo de la petición (p. ej. "/hls/<infohash>/index.m3u8") -> { ok, hash, name, fullPath }
// Solo se aceptan <infohash de 40 hex>/<nombre simple>; nada de "..", "%", barras extra ni caracteres raros.
export function resolveHlsRequest(baseDir, pathname) {
    const prefix = '/hls/';
    if (typeof pathname !== 'string' || !pathname.startsWith(prefix)) return { ok: false };
    const rel = pathname.slice(prefix.length);
    const m = HLS_REL_RE.exec(rel);
    if (!m || m[2].includes('..')) return { ok: false };
    const base = path.resolve(baseDir);
    const full = path.resolve(base, m[1].toLowerCase(), m[2]);
    // defensa en profundidad: aunque la regex ya lo impide, el resultado debe quedar dentro de baseDir
    if (full !== path.join(base, m[1].toLowerCase(), m[2]) || !full.startsWith(base + path.sep)) return { ok: false };
    return { ok: true, hash: m[1].toLowerCase(), name: m[2], fullPath: full };
}
