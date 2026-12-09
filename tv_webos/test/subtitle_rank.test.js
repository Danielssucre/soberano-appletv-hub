// Pruebas del ranking de subtítulos de OpenSubtitles (service.js, bloque BEGIN/END subtitle-rank).
// Los datos de ejemplo son resultados reales del addon de Stremio para The Godfather (tt0068646).
// Ejecutar:  node --test tv_webos/test/subtitle_rank.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'service', 'lib', 'subtitle_rank.js'), 'utf8');
const m = src.match(/\/\/ BEGIN subtitle-rank[\s\S]*?\/\/ END subtitle-rank/);
assert.ok(m, 'no se encontró el bloque subtitle-rank en service.js');
const block = m[0];
const api = new Function(block + '\nreturn { releaseFamily, releaseGroupFromFilename, scoreOpenSubtitleCandidate };')();

const ctx = { filename: 'The.Godfather.1972.1080p.BrRip.x264.BOKUTOX.YIFY.mp4', fps: 23.976 };

// Resultados reales: A = búsqueda solo por IMDb (lo que usaba la TV); B = búsqueda con huella+tamaño+nombre
const A = [
    { id: '23363', m: 'i', movieReleaseName: 'Godfather, The (1972)' },
    { id: '19291', m: 'i', fpsMilli: 23976, releaseGroup: 'HOSTiLE', releaseFormat: 'DVD', movieReleaseName: 'The Godfather part1' },
    { id: '20322', m: 'i', fpsMilli: 23976, movieReleaseName: 'The Godfather part1' },
    { id: '32714', m: 'i', fpsMilli: 23976, releaseGroup: 'Disco 1', movieReleaseName: 'Godfather, The (1972)' }
];
const B = [
    { id: '3372916', m: 'h', fpsMilli: 23976, releaseGroup: 'adhd', releaseFormat: 'BluRay', movieReleaseName: '720p.BluRay.x264-adhd' },
    { id: '5438229', m: 'h', fpsMilli: 23976, releaseGroup: 'Dual', releaseFormat: 'HDTV', movieReleaseName: 'El Padrino (1972) HDrip.Xvid AC3 Dual Esp' },
    { id: '3802431', m: 'h', fpsMilli: 99999, movieReleaseName: 'The Godfather (1972)' }
];

test('el bloque es compatible con Node 8.12', () => {
    const code = block.replace(/\/\/.*$/gm, '');
    assert.ok(!/\?\.[A-Za-z_$\[(]|\?\?|catch\s*\{|\bnew\s+URL\s*\(/.test(code));
});

test('releaseFamily y grupo del archivo', () => {
    assert.equal(api.releaseFamily('The.Godfather.1972.1080p.BrRip.x264.YIFY.mp4'), 'bluray');
    assert.equal(api.releaseFamily('Show.S01E01.1080p.WEB-DL.x264-GRP'), 'web');
    assert.equal(api.releaseFamily('El Padrino HDrip.Xvid'), '');
    assert.equal(api.releaseFamily('Movie.HDCAM.x264'), 'cam');
    assert.equal(api.releaseGroupFromFilename('The.Chosen.S01E01.720p.AMZN.WEBRip.x264-GalaxyTV.mkv'), 'galaxytv');
    assert.equal(api.releaseGroupFromFilename('The.Godfather.1972.1080p.BrRip.x264.BOKUTOX.YIFY.mp4'), 'yify');
    assert.equal(api.releaseGroupFromFilename(''), '');
});

test('los subtítulos de películas partidas en CD (part1 / Disco 1) quedan por debajo de los demás', () => {
    const sa = A.slice(1).map((s) => api.scoreOpenSubtitleCandidate(s, ctx));
    const sb = B.map((s) => api.scoreOpenSubtitleCandidate(s, ctx));
    assert.ok(Math.max.apply(null, sa) < Math.min.apply(null, sb), `A=${sa} B=${sb}`);
    assert.ok(api.scoreOpenSubtitleCandidate(A[1], ctx) < 0, 'part1 + DVD debe puntuar negativo');
});

test('el CD-split se penaliza aunque no se conozca el archivo (sin huella)', () => {
    assert.ok(api.scoreOpenSubtitleCandidate(A[1], null) < 0);
    assert.ok(api.scoreOpenSubtitleCandidate(A[0], null) >= 0);
});

test('fps: igual > 24 vs 23.976 > desvío leve > 25 vs 23.976 (deriva de minutos)', () => {
    const base = { m: 'h', releaseFormat: 'BluRay', movieReleaseName: 'x' };
    const sc = (fpsMilli) => api.scoreOpenSubtitleCandidate(Object.assign({}, base, { fpsMilli: fpsMilli }), ctx);
    assert.ok(sc(23976) > sc(24000));
    assert.ok(sc(24000) > sc(24100), '24 fps (casi igual) > desvío leve');
    assert.ok(sc(24100) > sc(25000), 'desvío leve > 25 fps (deriva de minutos)');
    assert.ok(sc(25000) < sc(99999), 'fps desconocido (99999) no debe castigarse como un desajuste real');
});

test('mismo grupo de release suma (YIFY)', () => {
    const yify = { m: 'h', releaseFormat: 'BluRay', movieReleaseName: 'The Godfather 1972 1080p BrRip x264 YIFY', fpsMilli: 23976 };
    const other = { m: 'h', releaseFormat: 'BluRay', movieReleaseName: 'The Godfather 1972 BluRay x264-adhd', fpsMilli: 23976 };
    assert.ok(api.scoreOpenSubtitleCandidate(yify, ctx) > api.scoreOpenSubtitleCandidate(other, ctx));
});

test('familia distinta (DVD vs BluRay) resta; película en CD partido no se penaliza si el archivo también lo está', () => {
    const dvd = { m: 'h', releaseFormat: 'DVD', movieReleaseName: 'The Godfather DVDRip', fpsMilli: 23976 };
    const blu = { m: 'h', releaseFormat: 'BluRay', movieReleaseName: 'The Godfather BluRay', fpsMilli: 23976 };
    assert.ok(api.scoreOpenSubtitleCandidate(blu, ctx) > api.scoreOpenSubtitleCandidate(dvd, ctx));
    const cd1 = { m: 'h', movieReleaseName: 'The Godfather CD1' };
    assert.ok(api.scoreOpenSubtitleCandidate(cd1, { filename: 'The.Godfather.1972.DVDRip.CD1.avi', fps: 23.976 }) > api.scoreOpenSubtitleCandidate(cd1, ctx));
});
