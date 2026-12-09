// Pruebas del ranking de calidad de torrents (service.js). Se extrae el bloque marcado BEGIN/END torrent-quality
// (funciones puras) y se evalúa aquí; no arranca el servidor de la TV.
// Ejecutar:  node --test tv_webos/test/torrent_quality.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'service', 'lib', 'torrent_quality.js'), 'utf8');
const m = src.match(/\/\/ BEGIN torrent-quality[\s\S]*?\/\/ END torrent-quality/);
assert.ok(m, 'no se encontró el bloque torrent-quality en service.js');
const block = m[0];
const api = new Function(block + '\nreturn { analyzeTorrentRelease, torrentQualityBonus, torrentRankScore };')();

test('el bloque es compatible con Node 8.12 (sin ?. ni ?? ni catch sin binding)', () => {
    const code = block.replace(/\/\/.*$/gm, ''); // sin comentarios
    assert.ok(!/\?\.[A-Za-z_$\[(]/.test(code), 'usa optional chaining');
    assert.ok(!/\?\?/.test(code), 'usa nullish coalescing');
    assert.ok(!/catch\s*\{/.test(code), 'usa catch sin binding');
    assert.ok(!/\bnew\s+URL\s*\(/.test(code), 'usa new URL()');
});

test('analyzeTorrentRelease: resolución, fuente y códec', () => {
    const a = api.analyzeTorrentRelease('The.Chosen.S01E01.1080p.WEB-DL.DD5.1.H264-GROUP');
    assert.deepEqual([a.resolution, a.source, a.codec, a.isHdr, a.isCam], ['1080p', 'webdl', 'h264', false, false]);
    const b = api.analyzeTorrentRelease('The.Chosen.S01E01.2160p.AMZN.WEB-DL.DD+5.1.H.265-playWEB');
    assert.deepEqual([b.resolution, b.source, b.codec], ['4K', 'webdl', 'hevc']);
    const c = api.analyzeTorrentRelease('Movie.2018.UHD.BluRay.2160p.x265.HDR10');
    assert.deepEqual([c.resolution, c.source, c.codec, c.isHdr], ['4K', 'bluray', 'hevc', true]);
    assert.equal(api.analyzeTorrentRelease('Show.S01.480p.DVDRip').label, '480p');
    assert.equal(api.analyzeTorrentRelease('Algo sin etiquetas').resolution, 'HD');
});

test('detecta copias de cine pero no falsos positivos', () => {
    for (const t of ['Demon.Slayer.Infinity.Castle.Movie.HDCAM.x264.ENG.SUB-RW.mkv', 'Movie.2025.CAMRip.XviD', 'Movie.HDTS.x264', 'Movie.2025.TELESYNC.720p', 'Movie.2025.SCREENER']) {
        assert.equal(api.analyzeTorrentRelease(t).isCam, true, t);
    }
    assert.equal(api.analyzeTorrentRelease('Cam.2018.1080p.WEB-DL.x264').isCam, false, 'película llamada "Cam" con fuente real');
    assert.equal(api.analyzeTorrentRelease('Show.S01E01.720p.HDTV.x264.ts').isCam, false, 'extensión .ts no es TS (telesync)');
    assert.equal(api.analyzeTorrentRelease('Cameron.Diaz.Documentary.1080p.WEBRip').isCam, false);
});

test('ranking: un 1080p explícito supera al sin etiqueta y la CAM queda última', () => {
    const mk = (title, seeds) => ({ full_title: title, name: '', filename: '', seeds });
    const A = mk('Show.S01E01.1080p.WEB-DL.x264', 40);
    const B = mk('Show.S01E01.1080p.WEBRip.x265', 60);
    const C = mk('Show.S01E01.2160p.WEB-DL.HEVC.HDR', 100);
    const D = mk('Show.S01E01.720p.WEBRip.x264', 200);
    const E = mk('Show.S01E01.HDCAM.x264', 500);
    const F = mk('Show.S01E01.1080p.WEB-DL.x264', 1);
    const G = mk('Show.S01E01', 40); // sin etiquetas
    const ranked = [A, B, C, D, E, F, G].sort((x, y) => api.torrentRankScore(y) - api.torrentRankScore(x));
    assert.equal(ranked[0], A, 'el mejor: 1080p WEB-DL x264 con seeds sanos');
    assert.equal(ranked[ranked.length - 1], E, 'la CAM, aunque tenga 500 seeds, queda última');
    assert.ok(api.torrentRankScore(A) > api.torrentRankScore(G), '1080p explícito > sin etiqueta');
    assert.ok(api.torrentRankScore(D) > api.torrentRankScore(F), 'un 720p con 200 seeds supera a un 1080p con 1 seed');
    assert.ok(api.torrentRankScore(A) > api.torrentRankScore(C), 'x264 1080p (se copia sin recodificar) > 4K HDR HEVC (se recodifica y se ve apagado)');
});

test('bonus: enjambre débil penaliza', () => {
    const rel = api.analyzeTorrentRelease('Show.1080p.WEB-DL.x264');
    assert.ok(api.torrentQualityBonus(rel, 50) > api.torrentQualityBonus(rel, 5));
    assert.ok(api.torrentQualityBonus(rel, 5) > api.torrentQualityBonus(rel, 1));
});
