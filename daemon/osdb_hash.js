// Huella de OpenSubtitles ("moviehash"): tamaño del archivo + suma (64 bits, little-endian) de los primeros y los últimos 64 KB.
// Sirve para pedir subtítulos del MISMO release que se está reproduciendo (en vez de cualquier subtítulo de la película por IMDb).
// Especificación: https://trac.opensubtitles.org/projects/opensubtitles/wiki/HashSourceCodes
export const OSDB_CHUNK = 65536;

export function openSubtitlesHash(size, head, tail) {
    const total = Number(size);
    if (!Number.isFinite(total) || total < OSDB_CHUNK * 2) return null; // la fórmula no está definida para archivos tan pequeños
    if (!head || !tail || head.length !== OSDB_CHUNK || tail.length !== OSDB_CHUNK) return null;
    const MASK = (1n << 64n) - 1n;
    let h = BigInt(total);
    for (const buf of [head, tail]) {
        for (let i = 0; i < OSDB_CHUNK; i += 8) h = (h + buf.readBigUInt64LE(i)) & MASK;
    }
    return h.toString(16).padStart(16, '0');
}
