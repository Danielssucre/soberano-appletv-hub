'use strict';
// Módulo extraído de service.js (Node 8.12, sin ?. ni ??). Pruebas: tv_webos/test.
// BEGIN torrent-quality (funciones puras, sin I/O; compatibles con Node 8.12; probadas en tv_webos/test/torrent_quality.test.js)
// Analiza un release de torrent a partir de su texto (nombre + título + archivo). Resolución, fuente, códec, HDR y CAM/TS.
function analyzeTorrentRelease(text) {
    var t = String(text || '').toLowerCase();
    var resolution = 'HD'; // desconocida
    if (/\b(2160p|4k|uhd)\b/.test(t)) resolution = '4K';
    else if (/\b1080[pi]\b/.test(t)) resolution = '1080p';
    else if (/\b720p\b/.test(t)) resolution = '720p';
    else if (/\b(480p|576p|dvd-?rip|dvd-?r)\b/.test(t)) resolution = 'SD';

    var source = 'unknown';
    if (/\bremux\b/.test(t)) source = 'remux';
    else if (/\b(blu-?ray|bd-?rip|br-?rip|bdremux)\b/.test(t)) source = 'bluray';
    else if (/\bweb-?dl\b/.test(t)) source = 'webdl';
    else if (/\bweb-?rip\b|\bweb\b/.test(t)) source = 'webrip';
    else if (/\b(hdtv|pdtv|dvb-?rip|tv-?rip)\b/.test(t)) source = 'hdtv';
    else if (/\bdvd(rip)?\b/.test(t)) source = 'dvd';

    var codec = 'unknown';
    if (/\b(x265|h\.?265|hevc)\b/.test(t)) codec = 'hevc';
    else if (/\b(x264|h\.?264|avc)\b/.test(t)) codec = 'h264';
    else if (/\bav1\b/.test(t)) codec = 'av1';

    var isHdr = /\b(hdr10\+?|hdr|dovi|dolby[ .]?vision)\b/.test(t) || /\bdv\b/.test(t);

    // Copias de cine / pantalla: CAM, HDCAM, TS, TELESYNC, SCR, WORKPRINT...
    var isCam = /\b(hd-?cam|cam-?rip|hd-?ts|hd-?tc|tele-?sync|tele-?cine|dvd-?scr|screener|pdvd|workprint)\b/.test(t);
    if (!isCam && /\bcam\b/.test(t) && source === 'unknown') isCam = true; // "cam" suelto solo si no hay fuente legítima

    return { resolution: resolution, label: resolution === 'SD' ? '480p' : resolution, source: source, codec: codec, isHdr: isHdr, isCam: isCam };
}

// Bonus de calidad (se suma a base_bonus; el idioma sigue dominando). Pensado para esta cadena: el Mac copia el H.264 <=1080p sin
// recodificar (mejor fidelidad y arranque más rápido) y recodifica todo lo demás a 1080p/4.2 Mbps SDR (sin tone-mapping de HDR).
function torrentQualityBonus(rel, seeds) {
    if (rel.isCam) return -3000; // última opción: solo si no hay nada mejor
    var resBonus = { '1080p': 450, '4K': 230, '720p': 220, 'HD': 150, 'SD': -200 };
    var srcBonus = { 'webdl': 140, 'bluray': 120, 'webrip': 90, 'remux': 0, 'hdtv': 30, 'dvd': -50, 'unknown': 0 };
    var codecBonus = { 'h264': 120, 'hevc': -30, 'av1': -100, 'unknown': 0 };
    var b = resBonus[rel.resolution] || 0;
    b += srcBonus[rel.source] || 0;
    b += codecBonus[rel.codec] || 0;
    if (rel.isHdr) b -= 150; // el HDR/Dolby Vision se ve apagado al convertirlo a SDR
    var s = Number(seeds) || 0;
    if (s < 3) b -= 250; else if (s < 10) b -= 80; // enjambres débiles = arranque lento o abandono
    return b;
}

// Puntaje para ordenar torrents ya parseados (salud del enjambre + calidad real del release)
function torrentRankScore(st) {
    var rel = analyzeTorrentRelease((st.full_title || '') + ' ' + (st.name || '') + ' ' + (st.filename || ''));
    return torrentQualityBonus(rel, st.seeds) + Math.min((Number(st.seeds) || 0) * 3, 220);
}
// END torrent-quality

module.exports = { analyzeTorrentRelease, torrentQualityBonus, torrentRankScore };
