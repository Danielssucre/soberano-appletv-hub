'use strict';
// Módulo extraído de service.js (Node 8.12, sin ?. ni ??). Pruebas: tv_webos/test.
// BEGIN request-guard (puro; Node 8.12; probado en tv_webos/test/request_guard.test.js)
// Guardia de entrada del servidor de la TV (escucha en 0.0.0.0): solo clientes de la LAN/loopback, con Host y Origin confiables.
// Frena páginas web externas (CSRF vía navegador), DNS rebinding y cualquier acceso desde internet.
function guardStrip(h) {
    var s = String(h || '').trim();
    if (s.charAt(0) === '[' && s.charAt(s.length - 1) === ']') s = s.slice(1, -1);
    var z = s.indexOf('%');
    return z === -1 ? s : s.slice(0, z);
}
function guardIsNonPublicV4(a) {
    var m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
    if (!m) return false;
    var o = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    for (var i = 0; i < 4; i++) { if (o[i] > 255) return false; }
    return o[0] === 10 || o[0] === 127 || (o[0] === 169 && o[1] === 254) || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) ||
        (o[0] === 192 && o[1] === 168) || (o[0] === 100 && o[1] >= 64 && o[1] <= 127);
}
function guardIsLocalOrLanIp(addr) {
    var a = guardStrip(addr).toLowerCase();
    var mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
    if (mapped) a = mapped[1];
    if (a === '::1') return true;
    if (/^f[cd][0-9a-f]{2}:/.test(a) || /^fe[89ab][0-9a-f]:/.test(a)) return true; // ULA / link-local IPv6
    return guardIsNonPublicV4(a);
}
function guardIsTrustedHostname(hostname, extraHosts) {
    var h = guardStrip(hostname).toLowerCase();
    if (!h) return false;
    if (h === 'localhost' || /\.localhost$/.test(h) || /\.local$/.test(h)) return true;
    if (require('net').isIP(h)) return true; // un literal IP no puede ser DNS rebinding
    return (extraHosts || []).indexOf(h) !== -1;
}
function guardHostnameFromHostHeader(hostHeader) {
    var p = require('url').parse('http://' + String(hostHeader || '')); // API legacy url.parse: la API WHATWG de URL no existe en Node 8.12
    return p.hostname || '';
}
// req: objeto tipo http.IncomingMessage. opts: { extraHosts: [..], off: bool }. Devuelve { ok, reason }.
function checkTvRequest(req, opts) {
    opts = opts || {};
    if (opts.off) return { ok: true, reason: '' };
    var remote = req && req.socket ? req.socket.remoteAddress : '';
    if (!guardIsLocalOrLanIp(remote)) return { ok: false, reason: 'client-ip' };
    var headers = (req && req.headers) || {};
    if (headers.host && !guardIsTrustedHostname(guardHostnameFromHostHeader(headers.host), opts.extraHosts)) return { ok: false, reason: 'host' };
    var origin = headers.origin;
    var originTrusted = false;
    if (origin !== undefined && origin !== 'null') {
        var po = require('url').parse(String(origin));
        if (!po.protocol) return { ok: false, reason: 'origin' };
        if (po.protocol === 'http:' || po.protocol === 'https:') {
            if (!guardIsTrustedHostname(po.hostname || '', opts.extraHosts)) return { ok: false, reason: 'origin' };
        }
        originTrusted = true; // esquemas no web (file://, app://) no los puede falsificar una página
    }
    // Origin 'null' (webOS file://) se admite salvo que el navegador declare la petición cross-site (webOS Chrome 68 no envía Sec-Fetch-*)
    var sfs = String(headers['sec-fetch-site'] || '').toLowerCase();
    if (sfs === 'cross-site' && !originTrusted) return { ok: false, reason: 'cross-site' };
    return { ok: true, reason: '' };
}
// END request-guard

module.exports = { guardStrip, guardIsNonPublicV4, guardIsLocalOrLanIp, guardIsTrustedHostname, guardHostnameFromHostHeader, checkTvRequest };
