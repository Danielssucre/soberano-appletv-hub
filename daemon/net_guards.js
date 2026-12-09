// ==============================================================================
// SOBERANO NET GUARDS — defensas de red del daemon (anti-SSRF / anti-CSRF / validación)
//
//  - checkRequest():   solo acepta clientes de la LAN/loopback, con Host y Origin confiables
//                      (frena páginas web externas y DNS rebinding contra el daemon).
//  - safeLookup / guardAgent / assertPublicRemoteUrl: las salidas HTTP hacia URLs
//                      controladas por el cliente nunca pueden apuntar a direcciones no públicas.
//  - normalizeInfoHash: solo 40 hex.
//  - isAllowedSubUrl:  la URL de subtítulos para burn-in solo puede ser el proxy local.
//
// Variables de entorno:
//   SOBERANO_GUARD=off            desactiva checkRequest() (kill-switch de emergencia)
//   SOBERANO_ALLOWED_HOSTS=a,b    nombres DNS extra confiables para Host/Origin (ej. mac.lan)
// ==============================================================================
import net from 'net';
import dns from 'dns';
import https from 'https';

export const GUARD_ENABLED = process.env.SOBERANO_GUARD !== 'off';

const EXTRA_HOSTS = new Set(
    (process.env.SOBERANO_ALLOWED_HOSTS || '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
);

const INFOHASH_RE = /^[a-f0-9]{40}$/;

// Devuelve el infoHash en minúsculas si es válido (40 hex) o '' si no.
export function normalizeInfoHash(value) {
    const h = String(value || '').toLowerCase().trim();
    return INFOHASH_RE.test(h) ? h : '';
}

function stripBrackets(h) {
    const s = String(h || '').trim();
    return s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s;
}

function isNonPublicV4(a) {
    const [o1, o2, o3] = a.split('.').map(Number);
    return (
        o1 === 0 ||
        o1 === 10 ||
        o1 === 127 ||
        (o1 === 100 && o2 >= 64 && o2 <= 127) || // CGNAT / Tailscale
        (o1 === 169 && o2 === 254) ||            // link-local / metadata cloud
        (o1 === 172 && o2 >= 16 && o2 <= 31) ||
        (o1 === 192 && o2 === 168) ||
        (o1 === 192 && o2 === 0 && o3 === 0) ||
        o1 >= 224                                 // multicast / reservado
    );
}

// true si la IP es loopback, privada, link-local, CGNAT, multicast o reservada.
// false si es pública o si el texto no es una IP.
export function isNonPublicIp(addr) {
    let a = stripBrackets(addr).toLowerCase();
    const zone = a.indexOf('%');
    if (zone !== -1) a = a.slice(0, zone);
    const fam = net.isIP(a);
    if (fam === 4) return isNonPublicV4(a);
    if (fam !== 6) return false;
    try {
        a = stripBrackets(new URL(`http://[${a}]/`).hostname); // forma canónica compacta
    } catch (e) {
        return true;
    }
    const mDot = a.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (mDot) return isNonPublicV4(mDot[1]);
    const mHex = a.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mHex) {
        const hi = parseInt(mHex[1], 16);
        const lo = parseInt(mHex[2], 16);
        return isNonPublicV4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    if (a.startsWith('::')) return true; // ::, ::1 y direcciones IPv4-compatibles
    const first = parseInt(a.split(':')[0] || '0', 16);
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 (ULA)
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)
    return false;
}

function isTrustedHostname(hostname) {
    const h = stripBrackets(hostname).toLowerCase();
    if (!h) return false;
    if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
    if (net.isIP(h)) return true; // un literal IP no puede ser DNS rebinding
    return EXTRA_HOSTS.has(h);
}

// Decide si una petición entrante puede atender el daemon.
export function checkRequest(req) {
    if (!GUARD_ENABLED) return { ok: true };

    // 1. Solo clientes de la LAN / loopback (el daemon escucha en 0.0.0.0).
    const remote = stripBrackets(req.socket && req.socket.remoteAddress);
    if (!(net.isIP(remote.split('%')[0]) && isNonPublicIp(remote))) {
        return { ok: false, reason: 'client-ip' };
    }

    // 2. Host: bloquea DNS rebinding (nombres DNS desconocidos apuntando a la LAN).
    const hostHdr = req.headers.host;
    if (hostHdr) {
        let hostname = '';
        try { hostname = new URL(`http://${hostHdr}`).hostname; } catch (e) { return { ok: false, reason: 'host' }; }
        if (!isTrustedHostname(hostname)) return { ok: false, reason: 'host' };
    }

    // 3. Origin: un sitio web externo no puede leer ni disparar acciones vía navegador.
    const origin = req.headers.origin;
    let originTrusted = false;
    if (origin !== undefined && origin !== 'null') {
        let ou;
        try { ou = new URL(origin); } catch (e) { return { ok: false, reason: 'origin' }; }
        if (ou.protocol === 'http:' || ou.protocol === 'https:') {
            if (!isTrustedHostname(ou.hostname)) return { ok: false, reason: 'origin' };
        }
        // esquemas no web (file://, app://, capacitor://) no los puede falsificar una página
        originTrusted = true;
    }

    // 4. Sec-Fetch-Site: <img>, navegación y fetch entre sitios sin Origin de confianza.
    //    (Origin 'null' = webOS file:// o iframe sandbox: solo se admite si el navegador
    //    no declara la petición como cross-site; webOS Chrome 68 no envía este header.)
    const sfs = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (sfs === 'cross-site' && !originTrusted) return { ok: false, reason: 'cross-site' };

    return { ok: true };
}

// ---------------------------------------------------------------------------
// Salidas HTTP: bloqueo de destinos no públicos
// ---------------------------------------------------------------------------

// `lookup` para http(s).Agent: valida cada resolución DNS (cubre redirecciones y rebinding).
export function safeLookup(hostname, options, cb) {
    if (typeof options === 'function') { cb = options; options = {}; }
    dns.lookup(hostname, options, (err, address, family) => {
        if (err) return cb(err);
        const list = Array.isArray(address) ? address : [{ address, family }];
        for (const entry of list) {
            if (isNonPublicIp(entry.address)) {
                return cb(Object.assign(new Error('Blocked non-public address'), { code: 'EBLOCKED' }));
            }
        }
        cb(null, address, family);
    });
}

// Los literales IP no pasan por `lookup`; se validan al crear la conexión.
export function guardAgent(agent) {
    const original = agent.createConnection;
    agent.createConnection = function guardedCreateConnection(options, cb) {
        const host = stripBrackets((options && (options.host || options.hostname)) || '');
        if (net.isIP(host) && isNonPublicIp(host)) {
            const sock = new net.Socket();
            process.nextTick(() => sock.destroy(Object.assign(new Error('Blocked non-public address'), { code: 'EBLOCKED' })));
            return sock;
        }
        return original.call(this, options, cb);
    };
    return agent;
}

// ---------------------------------------------------------------------------
// TLS: verificación estricta por defecto; los hosts con certificado roto/vencido (frecuente en listas IPTV) se "aprenden" y pasan a
// aceptarse SIN verificar, pero solo en el agente adaptativo (playlists y segmentos). Las claves AES usan siempre un agente estricto.
// ---------------------------------------------------------------------------
export const LAX_TLS_HOSTS = new Set();
const TLS_CERT_ERRORS = new Set([
    'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED',
    'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_GET_ISSUER_CERT', 'CERT_NOT_YET_VALID'
]);

export function createAdaptiveTlsAgent(baseOptions = {}, { insecureAll = false, onLearn = () => {} } = {}) {
    const agent = new https.Agent(baseOptions);
    const original = agent.createConnection;
    agent.createConnection = function adaptiveCreateConnection(options, cb) {
        const host = stripBrackets((options && (options.host || options.hostname)) || '').toLowerCase();
        const lax = insecureAll || LAX_TLS_HOSTS.has(host);
        const opts = lax ? Object.assign({}, options, { rejectUnauthorized: false }) : options;
        const sock = original.call(this, opts, cb);
        if (!lax && sock && typeof sock.once === 'function') {
            sock.once('error', (e) => {
                if (e && TLS_CERT_ERRORS.has(e.code) && !LAX_TLS_HOSTS.has(host)) {
                    LAX_TLS_HOSTS.add(host);
                    try { onLearn(host, e.code); } catch (eLearn) {}
                }
            });
        }
        return sock;
    };
    return agent;
}

// Validación previa para procesos externos (ffmpeg) que resuelven DNS por su cuenta.
export async function assertPublicRemoteUrl(urlStr) {
    let u;
    try { u = new URL(urlStr); } catch (e) { throw new Error('URL inválida'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Protocolo no permitido');
    const host = stripBrackets(u.hostname).toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.localhost')) throw new Error('Destino no público bloqueado');
    if (net.isIP(host)) {
        if (isNonPublicIp(host)) throw new Error('Destino no público bloqueado');
        return u;
    }
    const addrs = await dns.promises.lookup(host, { all: true });
    if (!addrs.length || addrs.some((a) => isNonPublicIp(a.address))) throw new Error('Destino no público bloqueado');
    return u;
}

// Protocolos que ffmpeg/ffprobe pueden abrir al leer un origen remoto (sin file:, concat:, etc.).
export const FFMPEG_REMOTE_PROTOCOLS = 'http,https,tcp,tls,crypto';

// La URL de subtítulos para burn-in solo puede ser el proxy local: http://<IP LAN|localhost>:<puerto>/subtitles/...
export function isAllowedSubUrl(urlStr, proxyPort = process.env.SOBERANO_PORT || 9099) {
    try {
        const u = new URL(urlStr);
        if (u.protocol !== 'http:') return false;
        const host = stripBrackets(u.hostname).toLowerCase();
        const hostOk = host === 'localhost' || (net.isIP(host) && isNonPublicIp(host));
        const ports = new Set(['9099', String(proxyPort)]);
        const portOk = ports.has(u.port || '80');
        const pathOk = u.pathname.startsWith('/subtitles/') && !u.pathname.includes('..');
        return Boolean(hostOk && portOk && pathOk);
    } catch (e) {
        return false;
    }
}
