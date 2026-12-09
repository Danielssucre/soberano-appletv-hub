'use strict';
// Módulo extraído de service.js (Node 8.12, sin ?. ni ??). Pruebas: tv_webos/test.
// BEGIN subtitle-rank (funciones puras, sin I/O; compatibles con Node 8.12; probadas en tv_webos/test/subtitle_rank.test.js)
// Familia de release a partir de un texto (nombre de archivo o del subtítulo): bluray | web | hdtv | dvd | cam | ''
function releaseFamily(text) {
    var t = String(text || '').toLowerCase();
    if (/\b(hd-?cam|cam-?rip|hd-?ts|tele-?sync)\b/.test(t)) return 'cam';
    if (/\b(blu-?ray|bd-?rip|br-?rip|bdremux|remux)\b/.test(t)) return 'bluray';
    if (/\bweb-?dl\b|\bweb-?rip\b|\bweb\b|\bamzn\b|\bnf\b|\bdsnp\b/.test(t)) return 'web';
    if (/\b(hdtv|pdtv|tv-?rip|dvb-?rip)\b/.test(t)) return 'hdtv';
    if (/\bdvd-?rip\b|\bdvd\b/.test(t)) return 'dvd';
    return '';
}

// Grupo de release de un nombre de archivo: lo que sigue al último guion antes de la extensión ("...x264-GalaxyTV.mkv" -> "galaxytv").
// YIFY/YTS no usan guion de grupo, se detectan por nombre.
function releaseGroupFromFilename(filename) {
    var f = String(filename || '').toLowerCase().replace(/\.(mkv|mp4|avi|m4v|mov|webm|ts)$/, '');
    if (/\b(yify|yts)\b/.test(f)) return 'yify';
    var m = /-([a-z0-9]{3,})(?:\[[^\]]*\])?$/.exec(f);
    return m ? m[1] : '';
}

// Puntaje de un subtítulo de OpenSubtitles (formato del addon de Stremio) frente al archivo que se reproduce.
// sub: { movieReleaseName, subtitleFileName, releaseGroup, releaseFormat, fpsMilli, m }   ctx: { filename, fps }
// Mayor = mejor. Un subtítulo para otro corte, otro fps o una película partida en CDs se desfasa minutos.
function scoreOpenSubtitleCandidate(sub, ctx) {
    sub = sub || {};
    ctx = ctx || {};
    var score = 0;
    var rel = String((sub.movieReleaseName || '') + ' ' + (sub.subtitleFileName || '') + ' ' + (sub.releaseGroup || '') + ' ' + (sub.releaseFormat || '')).toLowerCase();
    var fn = String(ctx.filename || '').toLowerCase();

    // 1) Películas partidas en CD/disco/parte: no sirven para un archivo único (a menos que el archivo también lo esté)
    var splitRe = /\b(cd|disc|disco|disk)[\s._-]?[12]\b|\bpart[e]?[\s._-]?[12]\b/;
    if (splitRe.test(rel) && !splitRe.test(fn)) score -= 600;

    // 2) fps: 25 vs 23.976 fps desfasa ~4% (varios minutos en una película); 24 vs 23.976 ~0.1% (segundos)
    var subFps = Number(sub.fpsMilli) / 1000;
    var vidFps = Number(ctx.fps);
    if (subFps > 0 && subFps < 90 && vidFps > 0) {
        var d = Math.abs(subFps - vidFps);
        if (d < 0.01) score += 250;
        else if (d < 0.05) score += 150;
        else if (d < 0.5) score -= 150;
        else score -= 500;
    }

    // 3) Mismo release: misma familia (BluRay/WEB/HDTV/DVD) y, sobre todo, mismo grupo
    var famFile = releaseFamily(fn);
    var famSub = releaseFamily(rel);
    if (famFile && famSub) score += (famFile === famSub) ? 120 : -40;
    var grp = releaseGroupFromFilename(ctx.filename);
    if (grp && grp.length >= 3 && rel.indexOf(grp) !== -1) score += 200;

    // 4) Encontrado por huella del archivo (vs. solo por IMDb)
    if (sub.m === 'h') score += 100;
    return score;
}
// END subtitle-rank

module.exports = { releaseFamily, releaseGroupFromFilename, scoreOpenSubtitleCandidate };
