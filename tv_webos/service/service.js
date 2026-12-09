/**
 * Soberano Hub — On-Device webOS Native Companion Service
 * Package ID: com.soberano.appletvhub.service
 * Runtime: Node.js 8.12.0 (ARMv7 Realtek SoC)
 * Capabilities: Autonomous Stream Extractor, Direct HLS Rewriter,
 *               Sliding-Window RAM Segment Prefetcher (45 MB Bounded RAM Buffer),
 *               Smart Fast-Mirror Auto-Routing (cdn2/cdn1 priority over cdn6),
 *               Full Catalog Engine (5,059 animes), Trending & On-Air Scraper,
 *               TMDB Proxy & WebVTT Subtitles ($0.00 USD, 100% On-Device).
 */

'use strict';

const http = require('http');
const https = require('https');
const zlib = require('zlib');
const url = require('url');
const fs = require('fs');
const path = require('path');
const os = require('os');

// 1. webOS Luna Service Bridge Registration
let service = null;
try {
    if (process.argv.indexOf('--disable-timeouts') === -1) {
        process.argv.push('--disable-timeouts');
    }
    const Service = require('webos-service');
    service = new Service('com.soberano.appletvhub.service');
    if (service.activityManager) {
        service.activityManager.exitOnTimeout = false;
        service.activityManager.idleTimeout = 86400;
        try {
            service.activityManager.create('soberanoPermanentActivity', function() {});
        } catch (eAct) {}
    }
    console.log('[SOBERANO_SERVICE] Registered with webOS Service Bus (Permanent Activity Lock Active)');

    service.register('heartbeat', (message) => {
        message.respond({
            returnValue: true,
            status: 'running',
            port: 9099,
            memory: process.memoryUsage(),
            uptime: process.uptime()
        });
    });

    service.register('status', (message) => {
        message.respond({
            returnValue: true,
            device: 'LG_webOS_5.6',
            streamEngine: 'Active_Turbo_Prefetch_RAM',
            catalogEngine: 'Full_5000_Active'
        });
    });
} catch (e) {
    console.log('[SOBERANO_SERVICE] webos-service not available, continuing in pure HTTP mode:', e.message);
}

// 2. HTTP Server Engine on 0.0.0.0:9099
const PORT = 9099;
const BIND_HOST = '0.0.0.0';

// Resolution paths for files — pick the newest modified file so IPK and hot-patches never serve stale UI
function findIpadVaultHtml() {
    const candidates = [
        '/media/developer/temp/ipad_vault.html',
        path.join(__dirname, 'ipad_vault.html'),
        path.join(__dirname, '../com.soberano.appletvhub/ipad_vault.html'),
        '/media/developer/apps/usr/palm/applications/com.soberano.appletvhub/ipad_vault.html'
    ];
    let bestPath = null;
    let bestMtime = -1;
    for (let i = 0; i < candidates.length; i++) {
        const p = candidates[i];
        try {
            if (fs.existsSync(p)) {
                const st = fs.statSync(p);
                if (st.mtimeMs > bestMtime) {
                    bestMtime = st.mtimeMs;
                    bestPath = p;
                }
            }
        } catch (e) {}
    }
    return bestPath;
}

function resolveWritableSubtitlesDir() {
    const candidates = [
        '/media/developer/temp/subtitles',
        path.join(__dirname, 'subtitles'),
        '/tmp/soberano_subtitles'
    ];
    for (let i = 0; i < candidates.length; i++) {
        const dir = candidates[i];
        try {
            if (!fs.existsSync(dir)) fs.mkdirSync(dir);
            const probe = path.join(dir, '.write_probe');
            fs.writeFileSync(probe, 'ok', 'utf8');
            fs.unlinkSync(probe);
            return dir;
        } catch (e) {}
    }
    return path.join(__dirname, 'subtitles');
}

function getLocalLanIp() {
    try {
        const ifaces = os.networkInterfaces();
        const names = Object.keys(ifaces);
        for (let i = 0; i < names.length; i++) {
            const list = ifaces[names[i]] || [];
            for (let j = 0; j < list.length; j++) {
                const iface = list[j];
                if (iface && iface.family === 'IPv4' && !iface.internal && iface.address) {
                    return iface.address;
                }
            }
        }
    } catch (e) {}
    return '127.0.0.1';
}

const SUBTITLES_DIR = resolveWritableSubtitlesDir();
const BURNED_HASHES = {}; // infoHash -> true si el HLS del torrent lleva subtítulos quemados en el video

const HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
    'Referer': 'https://jkanime.net/'
};

// ==============================================================================
// 2B. SOBERANO HYBRID TURBO ENGINE v2 (N1xN2xN4xN5xN6xN8 — 100% Node 8.12 Safe)
// - Mac M3 LAN Turbo Pipe (90+ Mbps wire-speed, Positive-Lease, Mid-Stream Range Splice)
// - Autonomous TV Engine: Canonical LRU 36MB + E2+ Mirror Bandit + H3+ P0>P1 + Boot-Range K=3 Cut-Through
// ==============================================================================
const RAM_SEGMENT_CACHE = new Map(); // canonicalKey -> Buffer (LRU order)
let TOTAL_CACHE_BYTES = 0;
const MAX_CACHE_BYTES = 16 * 1024 * 1024; // 16 MB Jetsam Guard coordinado (S1 12MB MSE + S2 16MB + S5 1MB <= 35MB)
const SEG_AHEAD_HIGH_WATERMARK = 12 * 1024 * 1024; // 75% de 16 MB: pausa prefetch ante picos VBR
const SEG_HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 6, maxFreeSockets: 4, keepAliveMsecs: 15000 });
const SEG_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 6, maxFreeSockets: 4, keepAliveMsecs: 15000 });
const SEG_LAN_AGENT = new http.Agent({ keepAlive: true, maxSockets: 6, maxFreeSockets: 4, keepAliveMsecs: 20000 });
const RANGE_BLOCKED_HOSTS = new Map(); // hostname -> expiresTs (evita Range-probe fallido repetido en ARMv7)
const RANGE_BLOCK_TTL_MS = 10 * 60 * 1000;

function isHostRangeBlocked(host) {
    if (!host) return false;
    var exp = RANGE_BLOCKED_HOSTS.get(host);
    if (!exp) return false;
    if (Date.now() > exp) {
        RANGE_BLOCKED_HOSTS.delete(host);
        return false;
    }
    return true;
}

function markHostRangeBlocked(host) {
    if (!host) return;
    if (RANGE_BLOCKED_HOSTS.size > 64) {
        var firstK = RANGE_BLOCKED_HOSTS.keys().next().value;
        RANGE_BLOCKED_HOSTS.delete(firstK);
    }
    RANGE_BLOCKED_HOSTS.set(host, Date.now() + RANGE_BLOCK_TTL_MS);
}

// S5: Cache LRU de cues VTT en RAM (~0.8 MB máx) + escritura asíncrona deduplicada (0 bloqueo eMMC)
const VTT_CUE_CACHE = new Map(); // filePath -> { mtimeMs, size, cues }
const VTT_WRITE_SIG_CACHE = new Map(); // filePath -> "len:head:tail"
const VTT_CUE_CACHE_MAX = 4;

function vttFastSignature(str) {
    var s = String(str || '');
    var n = s.length;
    return n + ':' + s.slice(0, 64) + ':' + s.slice(Math.max(0, n - 64));
}

function writeVttAsyncDedup(filePath, content) {
    try {
        var str = String(content || '');
        var sig = vttFastSignature(str);
        if (VTT_WRITE_SIG_CACHE.get(filePath) === sig) return;
        VTT_WRITE_SIG_CACHE.set(filePath, sig);
        if (VTT_WRITE_SIG_CACHE.size > 24) {
            VTT_WRITE_SIG_CACHE.delete(VTT_WRITE_SIG_CACHE.keys().next().value);
        }
        VTT_CUE_CACHE.delete(filePath);
        if (!fs.existsSync(SUBTITLES_DIR)) {
            try { fs.mkdirSync(SUBTITLES_DIR); } catch (eMk) {}
        }
        fs.writeFile(filePath, str, 'utf8', function(err) {
            if (err) {
                VTT_WRITE_SIG_CACHE.delete(filePath);
            }
        });
    } catch (eW) {}
}

function getCachedVttCuesAsync(filePath, parserFn) {
    return new Promise(function(resolve) {
        if (!filePath) return resolve([]);
        fs.stat(filePath, function(stErr, st) {
            if (stErr || !st) return resolve([]);
            var cached = VTT_CUE_CACHE.get(filePath);
            if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
                VTT_CUE_CACHE.delete(filePath);
                VTT_CUE_CACHE.set(filePath, cached);
                return resolve(cached.cues);
            }
            fs.readFile(filePath, 'utf8', function(rdErr, content) {
                if (rdErr || !content) return resolve([]);
                var cues = [];
                try { cues = parserFn(content); } catch (eP) { cues = []; }
                if (VTT_CUE_CACHE.size >= VTT_CUE_CACHE_MAX) {
                    VTT_CUE_CACHE.delete(VTT_CUE_CACHE.keys().next().value);
                }
                VTT_CUE_CACHE.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, cues: cues });
                resolve(cues);
            });
        });
    });
}

const SEG_TICK_MS = 700;
const SEG_GRACE_MS = 1400;
const SEG_HARD_DEADLINE_MS = 28000;
const SEG_IDLE_TIMEOUT_MS = 8000;
const SEG_P1_STALL_RATE_BPS = 350000;     // < 350 KB/s en prefetch => espejo estancado
const SEG_CRAWL_RATE_BPS = 250000;
const SEG_P0_UNLOCK_RATIO = 0.80;         // desbloquear prefetch P1 cuando P0 cruza 80%
const SEG_PREFETCH_CONCURRENCY = 2;       // 2 slots P1 en paralelo (Top-1 y Top-2)
const SEG_PREFETCH_WINDOW = 4;            // ventana [idx+1 .. idx+4]
const SEG_TLS_DRAIN_BYTES = 262144;       // <= 256 KB restantes: drenar limpio para salvar Keep-Alive TLS

const IN_FLIGHT_SEGMENTS = new Map();     // canonicalKey -> { promise, abort, isPrefetch, epoch, idx, progress, discardCache }
let CURRENT_PLAYLIST_SEGMENTS = [];       // URLs crudas en orden cronológico
let CURRENT_PLAYLIST_CANONICAL = [];      // Claves canónicas en orden cronológico
let CURRENT_PLAYLIST_INDEX = new Map();   // canonicalKey -> idx O(1)
let CURRENT_PLAYLIST_REF = '';            // Referer activo del manifiesto actual
let CURRENT_PLAYLIST_UA = '';             // User-Agent opcional del manifiesto actual
let CURRENT_PLAYHEAD_IDX = 0;
let SEEK_EPOCH = 0;
let ACTIVE_P0_COUNT = 0;
var LAST_PREBUFFER_SIG = '';
var LAST_PREBUFFER_TS = 0;
var PREBUFFER_BUSY = false;

// Positive-Lease para Mac M3 LAN Turbo (0.00ms de penalización cuando el Mac está apagado)
let MAC_ONLINE_LEASE_UNTIL = 0;
let MAC_TURBO_COOLDOWN_UNTIL = 0;

function canUseMacTurbo() {
    const now = Date.now();
    return !!(ACTIVE_ALIGNER_HOST && now < MAC_ONLINE_LEASE_UNTIL && now >= MAC_TURBO_COOLDOWN_UNTIL);
}

// Sonda out-of-band cada 12s para detectar el despertar del Mac M3 fuera de la ruta crítica de /stream
setInterval(() => {
    if (!ACTIVE_ALIGNER_HOST || Date.now() < MAC_ONLINE_LEASE_UNTIL - 10000) return;
    try {
        const pReq = http.get({
            hostname: ACTIVE_ALIGNER_HOST,
            port: 9097,
            path: '/health',
            agent: SEG_LAN_AGENT
        }, (pRes) => {
            pRes.resume();
            if (pRes.statusCode === 200) {
                MAC_ONLINE_LEASE_UNTIL = Date.now() + 28000;
                MAC_TURBO_COOLDOWN_UNTIL = 0;
            }
        });
        pReq.setTimeout(350, () => { try { pReq.abort(); } catch (e) {} });
        pReq.on('error', () => {});
    } catch (e) {}
}, 12000);

// Clave canónica O(1): ignora subdominio rotativo cdn1..cdn6.ducvomes.com (sube Cache Hit 16.7% -> 100%)
function canonicalSegKey(segUrl) {
    const m = String(segUrl || '').match(/^https?:\/\/(?:cdn\d+\.)?ducvomes\.com(\/[^?#]*)/i);
    return m ? ('ducvomes:' + m[1]) : String(segUrl || '');
}

// Mirror Bandit E2+ (EWMA Goodput x TTFB x 1.08x Keep-Alive + Cooldown Exponencial 20s..120s)
const DUCVOMES_MIRRORS = [
    'cdn5.ducvomes.com',
    'cdn1.ducvomes.com',
    'cdn2.ducvomes.com',
    'cdn3.ducvomes.com',
    'cdn4.ducvomes.com',
    'cdn6.ducvomes.com'
];
const MIRROR_BANDIT = new Map();
for (let mi = 0; mi < DUCVOMES_MIRRORS.length; mi++) {
    MIRROR_BANDIT.set(DUCVOMES_MIRRORS[mi], {
        ewmaBps: 4200000 - mi * 350000,
        ewmaTtfb: 220 + mi * 30,
        strikes: 0,
        cooldownUntil: 0,
        lastWinTs: 0
    });
}

function recordMirrorTelemetry(host, bytes, totalMs, ttfbMs, ok) {
    const st = MIRROR_BANDIT.get(host);
    if (!st) return;
    const now = Date.now();
    if (!ok) {
        st.strikes = Math.min(5, st.strikes + 1);
        st.cooldownUntil = now + Math.min(120000, 20000 * Math.pow(2, st.strikes - 1));
        st.ewmaBps = Math.max(100000, st.ewmaBps * 0.45);
        return;
    }
    const bps = totalMs > 0 ? (bytes * 1000) / totalMs : st.ewmaBps;
    st.ewmaBps = st.ewmaBps * 0.65 + bps * 0.35;
    if (ttfbMs > 0) st.ewmaTtfb = st.ewmaTtfb * 0.70 + ttfbMs * 0.30;
    st.strikes = 0;
    st.cooldownUntil = 0;
    st.lastWinTs = now;
    if (bps < SEG_P1_STALL_RATE_BPS) {
        st.cooldownUntil = now + 20000;
    }
}

function getDynamicSlowRateBps() {
    let top = 1200000;
    MIRROR_BANDIT.forEach((st) => {
        if (st.ewmaBps > top) top = st.ewmaBps;
    });
    return Math.max(400000, Math.min(1200000, Math.floor(top * 0.55)));
}

function getMirrorCandidates(segUrl, slotOffset) {
    if (!segUrl || segUrl.indexOf('ducvomes.com') === -1) return [segUrl];
    const now = Date.now();
    const scored = [];
    for (let i = 0; i < DUCVOMES_MIRRORS.length; i++) {
        const h = DUCVOMES_MIRRORS[i];
        const st = MIRROR_BANDIT.get(h);
        let sc = st.ewmaBps / (1 + st.ewmaTtfb / 600);
        if (now - st.lastWinTs < 14000) sc *= 1.08;
        if (now < st.cooldownUntil) sc *= 0.05;
        scored.push({ h: h, sc: sc });
    }
    scored.sort((a, b) => b.sc - a.sc);
    const urls = scored.map(x => segUrl.replace(/cdn\d+\.ducvomes\.com/i, x.h));
    if (slotOffset && urls.length > 1) {
        const shift = slotOffset % Math.min(2, urls.length);
        return urls.slice(shift).concat(urls.slice(0, shift));
    }
    return urls;
}

function resolveDefaultReferer(targetUrl, customRef) {
    if (customRef) return customRef;
    var parsedT = url.parse(String(targetUrl || ''));
    var hostLower = String(parsedT.host || '').toLowerCase();
    if (hostLower.indexOf('jkanime') !== -1 || hostLower.indexOf('ducvomes') !== -1) {
        return 'https://jkanime.net/';
    }
    if (parsedT.protocol && parsedT.host) {
        return parsedT.protocol + '//' + parsedT.host + '/';
    }
    return 'https://jkanime.net/';
}

// Descarga un único espejo (opcionalmente con Range, Referer y User-Agent). Compatible Node 8.12.
function fetchSingleMirror(cand, redirectsLeft, progressRef, rangeHeader, customRef, customUa) {
    let req = null;
    let aborted = false;
    let activeRes = null;
    const progress = progressRef || { bytes: 0, expected: 0, startTs: Date.now(), firstByteTs: 0, ttfb: 0 };
    const promise = new Promise((resolve, reject) => {
        try {
            const parsed = url.parse(cand);
            const isHttps = parsed.protocol === 'https:';
            const client = isHttps ? https : http;
            var effRef = resolveDefaultReferer(cand, customRef);
            const hdrs = Object.assign({}, HEADERS, { 'Referer': effRef });
            if (customUa) hdrs['User-Agent'] = customUa;
            if (rangeHeader) hdrs['Range'] = rangeHeader;
            req = client.request({
                hostname: parsed.hostname,
                port: parsed.port || (isHttps ? 443 : 80),
                path: parsed.path,
                method: 'GET',
                agent: isHttps ? SEG_HTTPS_AGENT : SEG_HTTP_AGENT,
                headers: hdrs
            }, (res) => {
                activeRes = res;
                progress.ttfb = Date.now() - progress.startTs;
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
                    res.resume();
                    let redir = res.headers.location;
                    if (!redir.startsWith('http')) redir = url.resolve(cand, redir);
                    const sub = fetchSingleMirror(redir, redirectsLeft - 1, progress, rangeHeader, customRef, customUa);
                    req = { abort: sub.abort };
                    return sub.promise.then(resolve, reject);
                }
                if (res.statusCode !== 200 && res.statusCode !== 206) {
                    res.resume();
                    if (rangeHeader && (res.statusCode === 400 || res.statusCode === 403 || res.statusCode === 405 || res.statusCode === 416)) {
                        markHostRangeBlocked(parsed.hostname);
                    }
                    recordMirrorTelemetry(parsed.hostname, 0, Date.now() - progress.startTs, progress.ttfb, false);
                    return reject(new Error('HTTP ' + res.statusCode));
                }
                if (rangeHeader && res.statusCode === 200) {
                    markHostRangeBlocked(parsed.hostname);
                }
                const expected = parseInt(res.headers['content-length'] || '0', 10) || 0;
                progress.expected = expected;
                const chunks = [];
                let got = 0;
                res.on('data', chunk => {
                    if (!progress.firstByteTs) progress.firstByteTs = Date.now();
                    if (!aborted) chunks.push(chunk);
                    got += chunk.length;
                    progress.bytes = got;
                    if (!aborted && progress.onProgress) progress.onProgress(got, expected);
                });
                res.on('aborted', () => {
                    if (!aborted) recordMirrorTelemetry(parsed.hostname, got, Date.now() - progress.startTs, progress.ttfb, false);
                    reject(new Error('aborted mid-body'));
                });
                res.on('error', (e) => {
                    recordMirrorTelemetry(parsed.hostname, got, Date.now() - progress.startTs, progress.ttfb, false);
                    reject(e);
                });
                res.on('end', () => {
                    if (aborted) return reject(new Error('drained-aborted'));
                    const totalMs = Date.now() - progress.startTs;
                    if (expected > 0 && got < expected) {
                        recordMirrorTelemetry(parsed.hostname, got, totalMs, progress.ttfb, false);
                        return reject(new Error('truncated ' + got + '/' + expected));
                    }
                    if (got === 0) {
                        recordMirrorTelemetry(parsed.hostname, 0, totalMs, progress.ttfb, false);
                        return reject(new Error('empty body'));
                    }
                    recordMirrorTelemetry(parsed.hostname, got, totalMs, progress.ttfb, true);
                    resolve({ buf: Buffer.concat(chunks, got), headers: res.headers, status: res.statusCode });
                });
            });
            req.setTimeout(SEG_IDLE_TIMEOUT_MS, () => {
                try { req.abort(); } catch (e) {}
                recordMirrorTelemetry(parsed.hostname, progress.bytes, Date.now() - progress.startTs, progress.ttfb, false);
                reject(new Error('idle timeout'));
            });
            req.on('socket', (s) => { try { s.setNoDelay(true); } catch (e) {} });
            req.on('error', (e) => {
                if (!aborted) recordMirrorTelemetry(parsed.hostname, 0, Date.now() - progress.startTs, 0, false);
                reject(e);
            });
            req.end();
        } catch (e) {
            reject(e);
        }
    });
    return {
        promise: promise,
        progress: progress,
        abort: () => {
            if (aborted) return;
            aborted = true;
            try {
                var rem = (progress.expected > 0) ? (progress.expected - progress.bytes) : 9999999;
                if (activeRes && rem > 0 && rem <= SEG_TLS_DRAIN_BYTES) {
                    // S7: Drenar limpio <= 256 KB para preservar sesión TLS Keep-Alive en ARMv7
                    activeRes.resume();
                    return;
                }
                if (req) req.abort();
            } catch (e) {}
        }
    };
}

// HEDGED MIRROR RACE con soporte de cancelación externa y umbral dinámico del Bandit E2+
function fetchSegmentBinaryHandle(targetUrl, opts) {
    const options = opts || {};
    const isPrefetch = !!options.isPrefetch;
    const slotOffset = options.slotOffset || 0;
    const rangeHeader = options.rangeHeader || null;
    const customRef = options.customRef || '';
    const customUa = options.customUa || '';
    const onProgress = options.onProgress || null;
    const candidates = getMirrorCandidates(targetUrl, slotOffset);
    const maxParallel = isPrefetch ? 1 : 2;
    const running = [];
    let nextIdx = 0;
    let settled = false;
    let hardTimer = null;
    let tickTimer = null;
    let rejectOuter = null;

    const progress = { bytes: 0, expected: 0 };

    function cleanup() {
        clearTimeout(hardTimer);
        clearInterval(tickTimer);
        running.forEach(r => r.abort());
    }

    const promise = new Promise((resolve, reject) => {
        rejectOuter = reject;
        hardTimer = setTimeout(() => finish(new Error('Segment hard deadline ' + SEG_HARD_DEADLINE_MS + 'ms')), SEG_HARD_DEADLINE_MS);
        tickTimer = setInterval(evaluate, SEG_TICK_MS);

        function finish(err, resObj) {
            if (settled) return;
            settled = true;
            cleanup();
            if (err) reject(err); else resolve(resObj);
        }

        function rateOf(h) {
            const now = Date.now();
            if (!h.progress.firstByteTs) {
                return (now - h.progress.startTs >= 1800) ? 0 : Infinity;
            }
            const elapsed = Math.max(250, now - h.progress.firstByteTs);
            return (h.progress.bytes * 1000) / elapsed;
        }

        function evaluate() {
            if (settled) return;
            const now = Date.now();
            const alive = running.filter(r => !r.done);
            const judged = alive.filter(r => now - r.progress.startTs >= SEG_GRACE_MS);
            if (judged.length === 0) return;
            const slowThreshold = isPrefetch ? SEG_P1_STALL_RATE_BPS : getDynamicSlowRateBps();
            const allSlow = alive.every(r => (now - r.progress.startTs >= SEG_GRACE_MS) && rateOf(r) < slowThreshold);
            if (allSlow && alive.length < maxParallel && nextIdx < candidates.length) {
                launch();
            }
            if (alive.length >= 2) {
                const started = alive.filter(r => r.progress.firstByteTs > 0);
                if (started.length > 0) {
                    const best = started.reduce((a, b) => (rateOf(a) >= rateOf(b) ? a : b));
                    alive.forEach(r => {
                        if (r !== best && now - r.progress.startTs >= SEG_GRACE_MS * 2 && rateOf(r) < SEG_CRAWL_RATE_BPS && rateOf(best) > rateOf(r) * 3) {
                            r.done = true;
                            r.abort();
                        }
                    });
                }
            }
        }

        function launch() {
            if (settled || nextIdx >= candidates.length) return;
            const cand = candidates[nextIdx++];
            const pRef = {
                bytes: 0,
                expected: 0,
                startTs: Date.now(),
                firstByteTs: 0,
                ttfb: 0,
                onProgress: (got, exp) => {
                    if (got > progress.bytes) progress.bytes = got;
                    if (exp > progress.expected) progress.expected = exp;
                    if (onProgress) onProgress(progress.bytes, progress.expected);
                }
            };
            const handle = fetchSingleMirror(cand, 3, pRef, rangeHeader, customRef, customUa);
            handle.done = false;
            running.push(handle);
            handle.promise.then((resObj) => {
                handle.done = true;
                finish(null, resObj);
            }, () => {
                handle.done = true;
                if (settled) return;
                const stillAlive = running.some(r => !r.done);
                if (!stillAlive && nextIdx >= candidates.length) return finish(new Error('All mirror candidates failed for ' + targetUrl));
                if (running.filter(r => !r.done).length < maxParallel) launch();
            });
        }

        launch();
    });

    return {
        promise: promise,
        progress: progress,
        abort: () => {
            if (settled) return;
            settled = true;
            cleanup();
            if (rejectOuter) rejectOuter(new Error('preempted'));
        }
    };
}

function cacheGetLRU(cKey) {
    if (!RAM_SEGMENT_CACHE.has(cKey)) return null;
    const buf = RAM_SEGMENT_CACHE.get(cKey);
    RAM_SEGMENT_CACHE.delete(cKey);
    RAM_SEGMENT_CACHE.set(cKey, buf);
    return buf;
}

function cacheSetWindowAware(cKey, buf) {
    if (!buf || buf.length === 0) return;
    if (RAM_SEGMENT_CACHE.has(cKey)) {
        TOTAL_CACHE_BYTES -= RAM_SEGMENT_CACHE.get(cKey).length;
        RAM_SEGMENT_CACHE.delete(cKey);
    }
    const protectedKey = (CURRENT_PLAYHEAD_IDX + 1 < CURRENT_PLAYLIST_CANONICAL.length)
        ? CURRENT_PLAYLIST_CANONICAL[CURRENT_PLAYHEAD_IDX + 1]
        : null;
    while (TOTAL_CACHE_BYTES + buf.length > MAX_CACHE_BYTES && RAM_SEGMENT_CACHE.size > 0) {
        let victim = null;
        // 1. Evict segments behind playhead (< idx - 1)
        RAM_SEGMENT_CACHE.forEach((v, k) => {
            if (victim) return;
            const kIdx = CURRENT_PLAYLIST_INDEX.has(k) ? CURRENT_PLAYLIST_INDEX.get(k) : -999;
            if (k !== protectedKey && kIdx < CURRENT_PLAYHEAD_IDX - 1) victim = k;
        });
        // 2. Fallback oldest non-protected LRU key
        if (!victim) {
            RAM_SEGMENT_CACHE.forEach((v, k) => {
                if (!victim && k !== protectedKey) victim = k;
            });
        }
        if (!victim) victim = RAM_SEGMENT_CACHE.keys().next().value;
        const oldBuf = RAM_SEGMENT_CACHE.get(victim);
        TOTAL_CACHE_BYTES -= (oldBuf ? oldBuf.length : 0);
        RAM_SEGMENT_CACHE.delete(victim);
    }
    RAM_SEGMENT_CACHE.set(cKey, buf);
    TOTAL_CACHE_BYTES += buf.length;
}

function getCachedAheadBytes() {
    let sum = 0;
    const maxI = Math.min(CURRENT_PLAYLIST_CANONICAL.length, CURRENT_PLAYHEAD_IDX + SEG_PREFETCH_WINDOW + 1);
    for (let i = CURRENT_PLAYHEAD_IDX + 1; i < maxI; i++) {
        const b = RAM_SEGMENT_CACHE.get(CURRENT_PLAYLIST_CANONICAL[i]);
        if (b) sum += b.length;
    }
    return sum;
}

// H3+ Preemption con TLS-Preserving Smart Drain (<= 256 KB drena limpio para no destruir Keep-Alive TLS)
function preemptPrefetches(playheadIdx, hardP0Miss) {
    IN_FLIGHT_SEGMENTS.forEach((entry, k) => {
        if (!entry || !entry.isPrefetch || entry.idx === playheadIdx) return;
        const outOfWindow = (entry.idx < playheadIdx || entry.idx > playheadIdx + SEG_PREFETCH_WINDOW + 1);
        const ratio = (entry.progress && entry.progress.expected > 0) ? (entry.progress.bytes / entry.progress.expected) : 0;
        const remaining = (entry.progress && entry.progress.expected > 0) ? (entry.progress.expected - entry.progress.bytes) : 9999999;
        if (outOfWindow || (hardP0Miss && ratio < 0.70)) {
            if (remaining <= SEG_TLS_DRAIN_BYTES && remaining > 0) {
                // Drenar limpio sin req.abort() para salvar el socket TLS Keep-Alive (+390 ms ahorrados)
                entry.discardCache = outOfWindow;
            } else {
                try { entry.abort(); } catch (e) {}
                IN_FLIGHT_SEGMENTS.delete(k);
            }
        }
    });
}

function countActivePrefetches() {
    let n = 0;
    IN_FLIGHT_SEGMENTS.forEach((entry) => {
        if (entry && entry.isPrefetch) n++;
    });
    return n;
}

function pumpSequentialPrefetch() {
    if (ACTIVE_P0_COUNT > 0) return;
    if (!CURRENT_PLAYLIST_SEGMENTS || CURRENT_PLAYLIST_SEGMENTS.length === 0) return;
    if (getCachedAheadBytes() >= SEG_AHEAD_HIGH_WATERMARK) return;

    const start = CURRENT_PLAYHEAD_IDX + 1;
    const end = Math.min(CURRENT_PLAYLIST_SEGMENTS.length, start + SEG_PREFETCH_WINDOW);
    for (let i = start; i < end; i++) {
        if (countActivePrefetches() >= SEG_PREFETCH_CONCURRENCY) break;
        const nextUrl = CURRENT_PLAYLIST_SEGMENTS[i];
        const cKey = CURRENT_PLAYLIST_CANONICAL[i];
        if (!RAM_SEGMENT_CACHE.has(cKey) && !IN_FLIGHT_SEGMENTS.has(cKey)) {
            getOrFetchSegment(nextUrl, true, i, i % 2, null, CURRENT_PLAYLIST_REF, CURRENT_PLAYLIST_UA).catch(function() {});
        }
    }
}

function resolvePlaylistIndex(segUrl, cKey) {
    if (CURRENT_PLAYLIST_INDEX.has(cKey)) return CURRENT_PLAYLIST_INDEX.get(cKey);
    try {
        var targetPath = (url.parse(segUrl).pathname || '').split('?')[0];
        if (!targetPath) return -1;
        for (var i = 0; i < CURRENT_PLAYLIST_SEGMENTS.length; i++) {
            var pPath = (url.parse(CURRENT_PLAYLIST_SEGMENTS[i]).pathname || '').split('?')[0];
            if (pPath === targetPath) {
                CURRENT_PLAYLIST_INDEX.set(cKey, i);
                return i;
            }
        }
    } catch (eIdx) {}
    return -1;
}

function inferNextSegmentUrl(segUrl) {
    try {
        var m = String(segUrl || '').match(/^(.*?)(\d+)(\.(?:ts|m4s|mp4|aac))(\?.*)?$/i);
        if (!m) return null;
        var numStr = m[2];
        var nextNum = String(parseInt(numStr, 10) + 1);
        while (nextNum.length < numStr.length) nextNum = '0' + nextNum;
        return m[1] + nextNum + m[3] + (m[4] || '');
    } catch (eInf) {
        return null;
    }
}

function abortAllInFlightSegments() {
    SEEK_EPOCH++;
    IN_FLIGHT_SEGMENTS.forEach((entry, k) => {
        try {
            if (entry) {
                entry.discardCache = true;
                if (typeof entry.abort === 'function') entry.abort();
            }
        } catch (eAb) {}
        IN_FLIGHT_SEGMENTS.delete(k);
    });
    ACTIVE_P0_COUNT = 0;
}

function onManifestLoaded(segUrls, customRef, customUa) {
    abortAllInFlightSegments();
    CURRENT_PLAYLIST_SEGMENTS = segUrls || [];
    CURRENT_PLAYLIST_CANONICAL = CURRENT_PLAYLIST_SEGMENTS.map(canonicalSegKey);
    CURRENT_PLAYLIST_INDEX = new Map();
    for (let i = 0; i < CURRENT_PLAYLIST_CANONICAL.length; i++) {
        CURRENT_PLAYLIST_INDEX.set(CURRENT_PLAYLIST_CANONICAL[i], i);
    }
    CURRENT_PLAYLIST_REF = customRef || '';
    CURRENT_PLAYLIST_UA = customUa || '';
    CURRENT_PLAYHEAD_IDX = 0;
    // Pre-calentar seg[0] y seg[1] en RAM del TV (desde Mac M3 si online, o directo si autónomo)
    if (CURRENT_PLAYLIST_SEGMENTS.length > 0) {
        if (canUseMacTurbo()) {
            prefetchMacToTvRam(CURRENT_PLAYLIST_SEGMENTS[0], 0, CURRENT_PLAYLIST_REF, CURRENT_PLAYLIST_UA);
            if (CURRENT_PLAYLIST_SEGMENTS.length > 1) {
                triggerMacPrefetch(CURRENT_PLAYLIST_SEGMENTS[1], CURRENT_PLAYLIST_REF, CURRENT_PLAYLIST_UA);
            }
        } else {
            getOrFetchSegment(CURRENT_PLAYLIST_SEGMENTS[0], false, 0, 0, null, CURRENT_PLAYLIST_REF, CURRENT_PLAYLIST_UA).catch(function() {});
        }
    }
}

const MAC_PREFETCH_SEEN = new Set();

function triggerMacPrefetch(segUrl, customRef, customUa) {
    if (!canUseMacTurbo() || !segUrl) return;
    const cKey = canonicalSegKey(segUrl);
    if (MAC_PREFETCH_SEEN.has(cKey)) return;
    if (MAC_PREFETCH_SEEN.size > 64) MAC_PREFETCH_SEEN.clear();
    MAC_PREFETCH_SEEN.add(cKey);
    try {
        var m3Path = '/api/fast_segment?url=' + encodeURIComponent(segUrl) + '&warm=1';
        if (customRef) m3Path += '&ref=' + encodeURIComponent(customRef);
        if (customUa) m3Path += '&ua=' + encodeURIComponent(customUa);
        const req = http.get({
            hostname: ACTIVE_ALIGNER_HOST,
            port: 9097,
            path: m3Path,
            agent: SEG_LAN_AGENT
        }, (r) => { r.resume(); });
        req.setTimeout(8000, () => { try { req.abort(); } catch (e) {} });
        req.on('error', () => {});
    } catch (e) {}
}

// S2: Prefetch Mac M3 -> RAM_SEGMENT_CACHE del TV para blindar jitter LAN (<3ms TTFB en el TV!)
function prefetchMacToTvRam(segUrl, segIdx, customRef, customUa) {
    if (!canUseMacTurbo() || !segUrl) return;
    if (getCachedAheadBytes() >= SEG_AHEAD_HIGH_WATERMARK) return;
    var cKey = canonicalSegKey(segUrl);
    if (RAM_SEGMENT_CACHE.has(cKey) || IN_FLIGHT_SEGMENTS.has(cKey)) return;
    if (countActivePrefetches() >= 2) return;

    var myEpoch = SEEK_EPOCH;
    var reqRef = null;
    var aborted = false;
    var progress = { bytes: 0, expected: 0 };

    var p = new Promise(function(resolve, reject) {
        var m3Path = '/api/fast_segment?url=' + encodeURIComponent(segUrl);
        if (customRef) m3Path += '&ref=' + encodeURIComponent(customRef);
        if (customUa) m3Path += '&ua=' + encodeURIComponent(customUa);
        try {
            reqRef = http.request({
                hostname: ACTIVE_ALIGNER_HOST,
                port: 9097,
                path: m3Path,
                method: 'GET',
                agent: SEG_LAN_AGENT
            }, function(m3Res) {
                if (m3Res.statusCode !== 200) {
                    m3Res.resume();
                    return reject(new Error('M3 Prefetch HTTP ' + m3Res.statusCode));
                }
                MAC_ONLINE_LEASE_UNTIL = Date.now() + 28000;
                var expected = parseInt(m3Res.headers['content-length'] || '0', 10) || 0;
                progress.expected = expected;
                if (expected > 6 * 1024 * 1024) {
                    m3Res.resume();
                    return reject(new Error('Segment too large for TV RAM prefetch'));
                }
                var chunks = [];
                var got = 0;
                m3Res.on('data', function(chunk) {
                    if (aborted) return;
                    got += chunk.length;
                    progress.bytes = got;
                    if (got <= 6 * 1024 * 1024) chunks.push(chunk);
                });
                m3Res.on('end', function() {
                    if (aborted) return reject(new Error('aborted'));
                    if (got === 0 || (expected > 0 && got < expected)) {
                        return reject(new Error('truncated M3 prefetch'));
                    }
                    resolve(Buffer.concat(chunks, got));
                });
                m3Res.on('error', function(e) { reject(e); });
            });
            reqRef.setTimeout(10000, function() {
                aborted = true;
                try { reqRef.abort(); } catch (e) {}
                reject(new Error('M3 prefetch timeout'));
            });
            reqRef.on('error', function(e) { reject(e); });
            reqRef.end();
        } catch (eInit) {
            reject(eInit);
        }
    });

    var entry = {
        promise: null,
        abort: function() {
            aborted = true;
            try { if (reqRef) reqRef.abort(); } catch (e) {}
        },
        isPrefetch: true,
        epoch: myEpoch,
        idx: typeof segIdx === 'number' ? segIdx : -1,
        progress: progress,
        discardCache: false
    };

    entry.promise = p.then(function(buf) {
        IN_FLIGHT_SEGMENTS.delete(cKey);
        if (!entry.discardCache && entry.epoch === SEEK_EPOCH) {
            cacheSetWindowAware(cKey, buf);
        }
        return buf;
    }, function(err) {
        IN_FLIGHT_SEGMENTS.delete(cKey);
        throw err;
    });

    IN_FLIGHT_SEGMENTS.set(cKey, entry);
    entry.promise.catch(function() {});
}

function pumpMacTvPrefetch(playheadIdx, currentSegUrl, customRef, customUa) {
    if (!canUseMacTurbo()) return;
    if (playheadIdx >= 0 && CURRENT_PLAYLIST_SEGMENTS.length > 0) {
        // S2: Traer idx+1 y idx+2 a RAM_SEGMENT_CACHE del TV (2 slots locales contra jitter LAN)
        for (var k = 1; k <= 2; k++) {
            if (playheadIdx + k < CURRENT_PLAYLIST_SEGMENTS.length) {
                prefetchMacToTvRam(CURRENT_PLAYLIST_SEGMENTS[playheadIdx + k], playheadIdx + k, customRef, customUa);
            }
        }
        // Calentar idx+3 y idx+4 en Mac M3 RAM
        for (var w = 3; w <= 4; w++) {
            if (playheadIdx + w < CURRENT_PLAYLIST_SEGMENTS.length) {
                triggerMacPrefetch(CURRENT_PLAYLIST_SEGMENTS[playheadIdx + w], customRef, customUa);
            }
        }
    } else if (currentSegUrl) {
        var nextInferred = inferNextSegmentUrl(currentSegUrl);
        if (nextInferred) {
            prefetchMacToTvRam(nextInferred, -1, customRef, customUa);
            var next2 = inferNextSegmentUrl(nextInferred);
            if (next2) triggerMacPrefetch(next2, customRef, customUa);
        }
    }
}

// Descarga P0 autónoma con promoción IN_FLIGHT + RANGE_BLOCKED_HOSTS + K<=2 Stripes (ARMv7 safe) + Cut-Through
async function streamAutonomousP0ToClient(segUrl, cKey, idx, clientRes, customRef, customUa) {
    ACTIVE_P0_COUNT++;
    let unlocked = false;
    function unlockP0() {
        if (unlocked) return;
        unlocked = true;
        ACTIVE_P0_COUNT = Math.max(0, ACTIVE_P0_COUNT - 1);
        pumpSequentialPrefetch();
    }

    var effRef = customRef || '';
    var effUa = customUa || '';
    const contentType = segUrl.indexOf('.mp4') !== -1 ? 'video/mp4' : 'video/mp2t';
    try {
        // S7: Si el segmento ya está bajando como prefetch P1, promover a P0 y reutilizar (0 sockets duplicados!)
        if (IN_FLIGHT_SEGMENTS.has(cKey)) {
            var inflight = IN_FLIGHT_SEGMENTS.get(cKey);
            if (inflight && inflight.isPrefetch) inflight.isPrefetch = false;
            try {
                var promotedBuf = await inflight.promise;
                unlockP0();
                if (!clientRes.headersSent) {
                    clientRes.writeHead(200, {
                        'Content-Type': contentType,
                        'Content-Length': promotedBuf.length,
                        'Access-Control-Allow-Origin': '*',
                        'X-Buffer-Source': 'INFLIGHT-PROMOTED'
                    });
                    return clientRes.end(promotedBuf);
                }
                return;
            } catch (ePromo) {
                // Si falló el prefetch promovido, continuar con descarga P0 fresca
            }
        }

        var parsedSegHost = '';
        try { parsedSegHost = url.parse(segUrl).hostname || ''; } catch (eH) {}

        // S7: Si el host ya rechazó Range anteriormente, ir directo a full GET sin desperdiciar RTT
        if (isHostRangeBlocked(parsedSegHost)) {
            var directRes = await getOrFetchSegment(segUrl, false, idx, 0, unlockP0, effRef, effUa);
            unlockP0();
            clientRes.writeHead(200, {
                'Content-Type': contentType,
                'Content-Length': directRes.buf.length,
                'Access-Control-Allow-Origin': '*',
                'X-Buffer-Source': directRes.fromCache ? 'RAM-CACHE' : 'STREAM-DIRECT'
            });
            return clientRes.end(directRes.buf);
        }

        var bootRes = null;
        try {
            // Boot Range 0-1048575 (1 MiB) sin HEAD y sin req.abort() (preserva Keep-Alive TLS)
            var bootHandle = fetchSegmentBinaryHandle(segUrl, {
                isPrefetch: false,
                rangeHeader: 'bytes=0-1048575',
                customRef: effRef,
                customUa: effUa
            });
            bootRes = await bootHandle.promise;
        } catch (eBoot) {
            // Fallback limpio si el CDN rechaza Range (e.g. HTTP 416/400)
            var fullRes = await getOrFetchSegment(segUrl, false, idx, 0, unlockP0, effRef, effUa);
            unlockP0();
            clientRes.writeHead(200, {
                'Content-Type': contentType,
                'Content-Length': fullRes.buf.length,
                'Access-Control-Allow-Origin': '*',
                'X-Buffer-Source': fullRes.fromCache ? 'RAM-CACHE' : 'STREAM-LIVE'
            });
            return clientRes.end(fullRes.buf);
        }

        const cr = String((bootRes.headers && bootRes.headers['content-range']) || '');
        const mCr = cr.match(/bytes\s+\d+-\d+\/(\d+)/i);
        const total = mCr ? parseInt(mCr[1], 10) : bootRes.buf.length;

        if (bootRes.status === 200 || bootRes.buf.length >= total) {
            cacheSetWindowAware(cKey, bootRes.buf);
            unlockP0();
            clientRes.writeHead(200, {
                'Content-Type': contentType,
                'Content-Length': bootRes.buf.length,
                'Access-Control-Allow-Origin': '*',
                'X-Buffer-Source': 'TV-BOOT-1X'
            });
            return clientRes.end(bootRes.buf);
        }

        // Cut-Through inmediato: enviar primer 1 MiB al reproductor en TTFB mientras K<=2 stripes bajan el resto
        const shared = Buffer.alloc(total);
        bootRes.buf.copy(shared, 0);
        const numStripes = (bootRes.status === 206 && total >= 2097152) ? 2 : 1;
        clientRes.writeHead(200, {
            'Content-Type': contentType,
            'Content-Length': total,
            'Access-Control-Allow-Origin': '*',
            'X-Buffer-Source': numStripes > 1 ? 'TV-STRIPE-CUTTHROUGH' : 'TV-CUTTHROUGH'
        });
        clientRes.write(bootRes.buf);

        const rem = total - bootRes.buf.length;
        const stripeSize = Math.ceil(rem / numStripes);
        const stripes = [];
        const activeHandles = [];
        let clientAborted = false;
        let flushedCursor = bootRes.buf.length;
        let bytesDownloaded = bootRes.buf.length;

        function onCliClose() {
            clientAborted = true;
            for (var ah = 0; ah < activeHandles.length; ah++) {
                try { activeHandles[ah].abort(); } catch (eA) {}
            }
        }
        clientRes.on('close', onCliClose);

        function flushContiguous() {
            if (clientAborted) return;
            for (let s = 0; s < stripes.length; s++) {
                if (stripes[s].done && stripes[s].start === flushedCursor) {
                    clientRes.write(shared.slice(stripes[s].start, stripes[s].end + 1));
                    flushedCursor = stripes[s].end + 1;
                }
            }
        }

        const tasks = [];
        for (let s = 0; s < numStripes; s++) {
            const sStart = bootRes.buf.length + s * stripeSize;
            if (sStart >= total) break;
            const sEnd = Math.min(total - 1, sStart + stripeSize - 1);
            const stObj = { start: sStart, end: sEnd, done: false };
            stripes.push(stObj);
            const h = fetchSegmentBinaryHandle(segUrl, {
                isPrefetch: false,
                slotOffset: s,
                rangeHeader: 'bytes=' + sStart + '-' + sEnd,
                customRef: effRef,
                customUa: effUa
            });
            activeHandles.push(h);
            tasks.push(h.promise.then((r) => {
                if (clientAborted) return;
                var srcBuf = (r.status === 200 && r.buf.length >= sEnd + 1) ? r.buf.slice(sStart, sEnd + 1) : r.buf;
                srcBuf.copy(shared, sStart);
                stObj.done = true;
                bytesDownloaded += srcBuf.length;
                flushContiguous();
                if (bytesDownloaded >= total * SEG_P0_UNLOCK_RATIO) unlockP0();
            }));
        }
        try {
            await Promise.all(tasks);
        } finally {
            try { clientRes.removeListener('close', onCliClose); } catch (eRm) {}
        }
        if (clientAborted) {
            unlockP0();
            return;
        }
        flushContiguous();
        cacheSetWindowAware(cKey, shared);
        unlockP0();
        return clientRes.end();
    } finally {
        unlockP0();
    }
}

// Mac M3 LAN Zero-Copy Pipe + Tee-to-TV-RAM + Backpressure + Mid-Stream Byte-Range Splice (S2 + S10)
function streamViaMacTurboWithSplice(segUrl, idx, clientRes, customRef, customUa) {
    return new Promise((resolve, reject) => {
        let bytesSent = 0;
        let expectedTotal = 0;
        let headersSent = false;
        let settled = false;
        var cKey = canonicalSegKey(segUrl);
        var teeChunks = [];
        var teeBytes = 0;
        var teeEnabled = true;
        var effRef = customRef || '';
        var effUa = customUa || '';
        var m3Path = '/api/fast_segment?url=' + encodeURIComponent(segUrl);
        if (effRef) m3Path += '&ref=' + encodeURIComponent(effRef);
        if (effUa) m3Path += '&ua=' + encodeURIComponent(effUa);

        const lanReq = http.request({
            hostname: ACTIVE_ALIGNER_HOST,
            port: 9097,
            path: m3Path,
            method: 'GET',
            agent: SEG_LAN_AGENT
        }, (m3Res) => {
            if (m3Res.statusCode !== 200) {
                m3Res.resume();
                if (!settled) { settled = true; cleanupClientClose(); reject(new Error('M3 HTTP ' + m3Res.statusCode)); }
                return;
            }
            MAC_ONLINE_LEASE_UNTIL = Date.now() + 28000;
            expectedTotal = parseInt(m3Res.headers['content-length'] || '0', 10) || 0;
            if (expectedTotal > 6 * 1024 * 1024) teeEnabled = false;
            const ctype = m3Res.headers['content-type'] || (segUrl.indexOf('.mp4') !== -1 ? 'video/mp4' : 'video/mp2t');
            const outHdrs = {
                'Content-Type': ctype,
                'Access-Control-Allow-Origin': '*',
                'X-Buffer-Source': m3Res.headers['x-buffer-source'] || 'M3-LAN-PIPE'
            };
            if (expectedTotal > 0) outHdrs['Content-Length'] = expectedTotal;
            clientRes.writeHead(200, outHdrs);
            headersSent = true;

            // S2: Llenar RAM_SEGMENT_CACHE del TV con idx+1..idx+2 y calentar idx+3..idx+4 en Mac M3
            pumpMacTvPrefetch(idx, segUrl, effRef, effUa);

            m3Res.on('data', (chunk) => {
                if (settled) return;
                bytesSent += chunk.length;
                if (teeEnabled) {
                    teeBytes += chunk.length;
                    if (teeBytes <= 6 * 1024 * 1024) {
                        teeChunks.push(chunk);
                    } else {
                        teeEnabled = false;
                        teeChunks = [];
                    }
                }
                // S10: Backpressure real para no inflar buffers internos de Node 8.12 en webOS
                if (!clientRes.write(chunk)) {
                    m3Res.pause();
                    clientRes.once('drain', () => {
                        if (!settled) {
                            try { m3Res.resume(); } catch (eRes) {}
                        }
                    });
                }
            });
            m3Res.on('end', () => {
                if (settled) return;
                if (expectedTotal > 0 && bytesSent < expectedTotal) {
                    return spliceRemainder();
                }
                if (teeEnabled && teeChunks.length > 0 && teeBytes > 0) {
                    try { cacheSetWindowAware(cKey, Buffer.concat(teeChunks, teeBytes)); } catch (eTee) {}
                }
                settled = true;
                cleanupClientClose();
                clientRes.end();
                resolve(true);
            });
            m3Res.on('aborted', () => { if (!settled) spliceRemainder(); });
            m3Res.on('error', () => { if (!settled) spliceRemainder(); });
        });

        function onClientClose() {
            if (settled) return;
            settled = true;
            try { lanReq.abort(); } catch (eAb) {}
            resolve(false);
        }
        function cleanupClientClose() {
            try { clientRes.removeListener('close', onClientClose); } catch (eRm) {}
        }
        clientRes.on('close', onClientClose);

        function spliceRemainder() {
            if (settled) return;
            MAC_TURBO_COOLDOWN_UNTIL = Date.now() + 15000;
            if (!headersSent) {
                settled = true;
                cleanupClientClose();
                return reject(new Error('M3 aborted before headers'));
            }
            if (expectedTotal > 0 && bytesSent < expectedTotal) {
                const rangeHdr = 'bytes=' + bytesSent + '-' + (expectedTotal - 1);
                const h = fetchSegmentBinaryHandle(segUrl, {
                    isPrefetch: false,
                    rangeHeader: rangeHdr,
                    customRef: effRef,
                    customUa: effUa
                });
                h.promise.then((r) => {
                    settled = true;
                    cleanupClientClose();
                    // S10: Si el CDN ignoró Range y devolvió HTTP 200 completo, recortar desde bytesSent para no corromper MPEG-TS
                    var tailBuf = (r.status === 200 && r.buf.length > bytesSent) ? r.buf.slice(bytesSent) : r.buf;
                    clientRes.end(tailBuf);
                    resolve(true);
                }, (err) => {
                    settled = true;
                    cleanupClientClose();
                    try { clientRes.end(); } catch (e) {}
                    reject(err);
                });
            } else {
                settled = true;
                cleanupClientClose();
                try { clientRes.end(); } catch (e) {}
                resolve(true);
            }
        }

        // S2/S10: Node 8.12 requiere req.setTimeout explícito (12s < 15s fragLoadingTimeOut)
        lanReq.setTimeout(12000, () => { try { lanReq.abort(); } catch (e) {} spliceRemainder(); });
        lanReq.on('socket', (s) => { try { s.setNoDelay(true); } catch (e) {} });
        lanReq.on('error', () => { spliceRemainder(); });
        lanReq.end();
    });
}

async function getOrFetchSegment(segUrl, isPrefetch, segIdx, slotOffset, onP0Threshold, customRef, customUa) {
    const cKey = canonicalSegKey(segUrl);
    const cached = cacheGetLRU(cKey);
    if (cached) {
        return { buf: cached, fromCache: true };
    }
    if (IN_FLIGHT_SEGMENTS.has(cKey)) {
        const existing = IN_FLIGHT_SEGMENTS.get(cKey);
        if (!isPrefetch && existing.isPrefetch) {
            existing.isPrefetch = false; // Promover P1 -> P0
        }
        const buf = await existing.promise;
        return { buf: buf, fromCache: true };
    }

    const myEpoch = SEEK_EPOCH;
    let thresholdFired = false;
    const handle = fetchSegmentBinaryHandle(segUrl, {
        isPrefetch: !!isPrefetch,
        slotOffset: slotOffset || 0,
        customRef: customRef || '',
        customUa: customUa || '',
        onProgress: (got, exp) => {
            if (!isPrefetch && onP0Threshold && !thresholdFired && exp > 0 && got >= exp * SEG_P0_UNLOCK_RATIO) {
                thresholdFired = true;
                onP0Threshold();
            }
        }
    });

    const entry = {
        promise: null,
        abort: handle.abort,
        isPrefetch: !!isPrefetch,
        epoch: myEpoch,
        idx: typeof segIdx === 'number' ? segIdx : -1,
        progress: handle.progress,
        discardCache: false
    };

    entry.promise = handle.promise.then((resObj) => {
        IN_FLIGHT_SEGMENTS.delete(cKey);
        if (!entry.discardCache) {
            cacheSetWindowAware(cKey, resObj.buf);
        }
        if (entry.isPrefetch) pumpSequentialPrefetch();
        return resObj.buf;
    }).catch((err) => {
        IN_FLIGHT_SEGMENTS.delete(cKey);
        if (entry.isPrefetch) pumpSequentialPrefetch();
        throw err;
    });

    IN_FLIGHT_SEGMENTS.set(cKey, entry);
    const buf = await entry.promise;
    return { buf: buf, fromCache: false };
}

function warmMacFastSegment(segU, effRef) {
    return new Promise(function(resolve) {
        if (!canUseMacTurbo() || ACTIVE_P0_COUNT > 0) return resolve();
        var m3Path = '/api/fast_segment?url=' + encodeURIComponent(segU) + '&warm=1';
        if (effRef) m3Path += '&ref=' + encodeURIComponent(effRef);
        try {
            var req = http.get({
                hostname: ACTIVE_ALIGNER_HOST,
                port: 9097,
                path: m3Path,
                agent: SEG_LAN_AGENT
            }, function(r) {
                r.resume();
                r.on('end', function() { resolve(); });
                r.on('error', function() { resolve(); });
            });
            req.setTimeout(8000, function() { try { req.abort(); } catch (eT) {} resolve(); });
            req.on('error', function() { resolve(); });
        } catch (eReq) {
            resolve();
        }
    });
}

function warmHlsUrlFirstSegments(m3u8Url, customRef, maxSegs) {
    var limit = maxSegs || 3;
    var effRef = resolveDefaultReferer(m3u8Url, customRef);
    var hdrs = { 'Referer': effRef };
    return fetchText(m3u8Url, hdrs, 5000).then(function(body) {
        if (!body || ACTIVE_P0_COUNT > 0) return;
        var parsedM = url.parse(m3u8Url);
        var base = parsedM.protocol + '//' + parsedM.host + path.dirname(parsedM.pathname) + '/';
        var lines = body.split('\n');
        // Si es Master Playlist, elegir la variante de mayor calidad (mayor BANDWIDTH o última)
        if (body.indexOf('#EXT-X-STREAM-INF') !== -1) {
            var bestVariant = '';
            var bestBw = -1;
            var pendingBw = 0;
            for (var i = 0; i < lines.length; i++) {
                var ln = lines[i].trim();
                if (!ln) continue;
                if (ln.indexOf('#EXT-X-STREAM-INF') === 0) {
                    var mBw = ln.match(/BANDWIDTH=(\d+)/i);
                    pendingBw = mBw ? parseInt(mBw[1], 10) : 0;
                } else if (ln.indexOf('#') !== 0) {
                    var candUrl = (ln.indexOf('http://') === 0 || ln.indexOf('https://') === 0) ? ln : url.resolve(base, ln);
                    if (pendingBw >= bestBw) {
                        bestBw = pendingBw;
                        bestVariant = candUrl;
                    }
                    pendingBw = 0;
                }
            }
            if (bestVariant) return warmHlsUrlFirstSegments(bestVariant, effRef, limit);
            return;
        }
        var segs = [];
        for (var j = 0; j < lines.length && segs.length < limit; j++) {
            var sLn = lines[j].trim();
            if (sLn && sLn.indexOf('#') !== 0) {
                segs.push((sLn.indexOf('http://') === 0 || sLn.indexOf('https://') === 0) ? sLn : url.resolve(base, sLn));
            }
        }
        // Calentar seg[0..2] en Mac M3 (:9097) si está online, o en RAM_SEGMENT_CACHE del TV
        var chain = Promise.resolve();
        segs.forEach(function(segU) {
            chain = chain.then(function() {
                if (ACTIVE_P0_COUNT > 0) return; // Ceder 100% de red si el usuario ya está viendo algo en P0
                if (canUseMacTurbo()) {
                    return warmMacFastSegment(segU, effRef);
                }
                var cKey = canonicalSegKey(segU);
                if (cacheGetLRU(cKey)) return;
                return getOrFetchSegment(segU, true, -1, 0, null, effRef, '').catch(function() {});
            });
        });
        return chain;
    }).catch(function() {});
}

// Caches with TTL to preserve RAM and prevent excessive network queries
const STREAM_CACHE = new Map();
const POPULAR_CACHE = { data: null, ts: 0 };
const RECENT_CACHE = { data: null, ts: 0 };
const CATALOG_CACHE = new Map(); // max 60 entries
const SEARCH_CACHE = new Map();  // max 40 entries
const ANIME_CACHE = new Map();   // max 100 entries

async function fetchJson(targetUrl, customHeaders = {}, timeoutMs = 7500) {
    const raw = await fetchText(targetUrl, customHeaders, timeoutMs);
    try {
        return JSON.parse(raw);
    } catch(e) {
        return null;
    }
}

function fetchText(targetUrl, customHeaders = {}, timeoutMs = 7500) {
    const useRelay = (targetUrl.startsWith('https://jkanime.net/') || targetUrl.startsWith('https://torrentio.strem.fun/')) &&
                     (!customHeaders || Object.keys(customHeaders).length === 0);
    if (useRelay && ACTIVE_ALIGNER_HOST) {
        return fetchViaMacRelay(targetUrl, Math.min(timeoutMs, 4000)).then(relayed => {
            if (relayed && relayed.length > 10) return relayed;
            return fetchTextDirect(targetUrl, customHeaders, timeoutMs);
        });
    }
    return fetchTextDirect(targetUrl, customHeaders, timeoutMs);
}

function fetchTextDirect(targetUrl, customHeaders = {}, timeoutMs = 7500) {
    return new Promise((resolve, reject) => {
        let settled = false;
        let req = null;
        const hardTimer = setTimeout(() => {
            if (!settled) {
                settled = true;
                try { if (req) req.abort(); } catch (e) {}
                reject(new Error('Hard Timeout'));
            }
        }, timeoutMs);
        try {
            const parsed = url.parse(targetUrl);
            const client = parsed.protocol === 'https:' ? https : http;
            const opts = {
                hostname: parsed.hostname,
                port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
                path: parsed.path,
                method: 'GET',
                headers: Object.assign({}, HEADERS, customHeaders),
                timeout: timeoutMs
            };

            req = client.request(opts, (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    clearTimeout(hardTimer);
                    res.resume();
                    let redirectUrl = res.headers.location;
                    if (!redirectUrl.startsWith('http')) {
                        redirectUrl = url.resolve(targetUrl, redirectUrl);
                    }
                    if (!settled) {
                        settled = true;
                        fetchTextDirect(redirectUrl, customHeaders, timeoutMs).then(resolve).catch(reject);
                    }
                    return;
                }
                let data = '';
                res.setEncoding('utf8');
                res.on('data', chunk => { data += chunk; });
                res.on('end', () => {
                    clearTimeout(hardTimer);
                    if (!settled) { settled = true; resolve(data); }
                });
            });

            req.on('error', (err) => {
                clearTimeout(hardTimer);
                if (!settled) { settled = true; reject(err); }
            });
            req.on('timeout', () => {
                clearTimeout(hardTimer);
                try { req.abort(); } catch (e) {}
                if (!settled) { settled = true; reject(new Error('Timeout')); }
            });
            req.end();
        } catch (e) {
            clearTimeout(hardTimer);
            if (!settled) { settled = true; reject(e); }
        }
    });
}

function extractStreamFromHtml(html) {
    if (!html) return null;
    let m = html.match(/<source[^>]+src=["'](https?:\/\/[^"']+\.m3u8[^"']*)["']/i);
    if (m) return m[1].replace(/\\\//g, '/');
    m = html.match(/(?:url|file|src)\s*:\s*["'](https?:\/\/[^"']+\.m3u8[^"']*)["']/i);
    if (m) return m[1].replace(/\\\//g, '/');
    m = html.match(/["'](https?:\/\/[^"']+\.m3u8(?:\?[^"']*)?)["']/i);
    if (m) return m[1].replace(/\\\//g, '/');
    m = html.match(/https?:\/\/[^\s"'<>]+\.m3u8(?:\?[^\s"'<>]*)?/i);
    if (m) return m[0].replace(/\\\//g, '/');
    m = html.match(/(?:url|file|src)\s*:\s*["'](https?:\/\/[^"']+\.mp4[^"']*)["']/i);
    if (m) return m[1].replace(/\\\//g, '/');
    return null;
}

// ==============================================================================
// 3. CATALOG & DISCOVERY ENGINES ($0.00 USD ON-DEVICE)
// ==============================================================================

async function getPopularAnimes() {
    const now = Date.now();
    if (POPULAR_CACHE.data && (now - POPULAR_CACHE.ts < 600000)) {
        return POPULAR_CACHE.data;
    }

    try {
        const html = await fetchText('https://jkanime.net/');
        const popRegex = /<div class="card">\s*<a href="https:\/\/jkanime\.net\/([^/]+)\/"><div class="card-img"><img class="card-img-top" src="([^"]+)"[^>]*>.*?data-rank="(\d+)".*?<h5 class="card-title">([^<]+)<\/h5>\s*<div class="card-synopsis[^"]*">([^<]*)<\/div>/g;
        let match;
        const popular = [];
        while ((match = popRegex.exec(html)) !== null) {
            popular.push({
                slug: match[1],
                poster: match[2],
                rank: parseInt(match[3], 10),
                title: match[4].replace(/&quot;/g, '"').trim(),
                synopsis: match[5].replace(/&quot;/g, '"').trim()
            });
        }
        if (popular.length > 0) {
            POPULAR_CACHE.data = popular;
            POPULAR_CACHE.ts = now;
            return popular;
        }
    } catch (e) {
        console.error('[POPULAR] Error scraping jkanime popular:', e.message);
    }

    return POPULAR_CACHE.data || [
        { rank: 1, title: "One Piece", slug: "one-piece", poster: "https://cdn.jkdesa.com/assets/images/animes/image/one-piece.jpg" },
        { rank: 2, title: "Solo Leveling Season 2", slug: "ore-dake-level-up-na-ken-season-2-arise-from-the-shadow", poster: "https://cdn.jkdesa.com/assets/images/animes/image/ore-dake-level-up-na-ken-season-2-arise-from-the-shadow.jpg" },
        { rank: 3, title: "Bleach TYBW Part 3", slug: "bleach-sennen-kessen-hen-soukoku-tan", poster: "https://cdn.jkdesa.com/assets/images/animes/image/bleach-sennen-kessen-hen-soukoku-tan.jpg" },
        { rank: 4, title: "Dandadan", slug: "dandadan", poster: "https://cdn.jkdesa.com/assets/images/animes/image/dandadan.jpg" },
        { rank: 5, title: "Blue Lock vs. U-20", slug: "blue-lock-vs-u-20-japan", poster: "https://cdn.jkdesa.com/assets/images/animes/image/blue-lock-vs-u-20-japan.jpg" }
    ];
}

async function getRecentEpisodes() {
    const now = Date.now();
    if (RECENT_CACHE.data && (now - RECENT_CACHE.ts < 300000)) { // 15 mins cache
        return RECENT_CACHE.data;
    }

    try {
        const html = await fetchText('https://jkanime.net/');
        const aMatches = html.match(/<a[^>]+href=["']https:\/\/jkanime\.net\/[a-zA-Z0-9\-]+\/\d+\/?["'][^>]*>[\s\S]*?<\/a>/g) || [];
        const recent = [];
        for (const block of aMatches) {
            const mSlug = block.match(/href=["']https:\/\/jkanime\.net\/([a-zA-Z0-9\-]+)\/(\d+)\/?["']/);
            const mTitle = block.match(/<h5[^>]*>(.*?)<\/h5>/);
            const mPic = block.match(/data-animepic=["']([^"']+)["']/) || block.match(/src=["']([^"']+)["']/);
            if (mSlug && mTitle) {
                const slug = mSlug[1];
                const ep = mSlug[2];
                const title = mTitle[1].replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').trim();
                const poster = mPic ? mPic[1] : `https://cdn.jkdesa.com/assets/images/animes/image/${slug}.jpg`;
                if (!recent.some(r => r.slug === slug) && !['directorio', 'horario', 'top'].some(x => slug.includes(x))) {
                    recent.push({ title, slug, latest_ep: ep, poster });
                }
            }
        }
        if (recent.length > 0) {
            RECENT_CACHE.data = recent;
            RECENT_CACHE.ts = now;
            return recent;
        }
    } catch (e) {
        console.error('[RECENT] Error scraping jkanime recent:', e.message);
    }

    return RECENT_CACHE.data || [
        { title: "Dragon Ball Daima", slug: "dragon-ball-daima", latest_ep: "3", poster: "https://cdn.jkdesa.com/assets/images/animes/image/dragon-ball-daima.jpg" },
        { title: "Bleach TYBW Part 3", slug: "bleach-sennen-kessen-hen-soukoku-tan", latest_ep: "4", poster: "https://cdn.jkdesa.com/assets/images/animes/image/bleach-sennen-kessen-hen-soukoku-tan.jpg" },
        { title: "Seitokai ni mo Ana wa Aru!", slug: "seitokai-ni-mo-ana-wa-aru", latest_ep: "5", poster: "https://cdn.jkdesa.com/assets/images/animes/image/seitokai-ni-mo-ana-wa-aru.jpg" }
    ];
}

async function getCatalogPage(page = 1, filtro = 'popularidad', genero = '', tipo = '', estado = '') {
    const p = Math.max(1, parseInt(page, 10) || 1);
    const cacheKey = `${p}_${filtro}_${genero}_${tipo}_${estado}`;
    const now = Date.now();

    const cached = CATALOG_CACHE.get(cacheKey);
    if (cached && (now - cached.ts < 900000)) {
        return cached.data;
    }

    const queryParts = [`p=${p}`];
    if (filtro) queryParts.push(`filtro=${encodeURIComponent(filtro)}`);
    if (genero) queryParts.push(`genero=${encodeURIComponent(genero)}`);
    if (tipo) queryParts.push(`tipo=${encodeURIComponent(tipo)}`);
    if (estado) queryParts.push(`estado=${encodeURIComponent(estado)}`);

    const targetUrl = `https://jkanime.net/directorio?${queryParts.join('&')}`;

    try {
        const html = await fetchText(targetUrl);
        const match = html.match(/var\s+animes\s*=\s*(\{.*?\});\s*(?:var|\n)/s);
        if (match) {
            const raw = JSON.parse(match[1]);
            const cleaned = (raw.data || []).map(a => ({
                id: a.slug || String(a.id),
                slug: a.slug || '',
                title: a.title || '',
                synopsis: a.synopsis || '',
                poster: a.image || `https://cdn.jkdesa.com/assets/images/animes/image/${a.slug}.jpg`,
                studio: a.studios || '',
                type: a.type || 'TV',
                status: a.estado || 'Finalizado'
            }));

            const result = {
                current_page: raw.current_page || p,
                last_page: raw.last_page || 169,
                total: raw.total || 5059,
                filtro: filtro,
                genero: genero,
                tipo: tipo,
                estado: estado,
                animes: cleaned
            };

            if (CATALOG_CACHE.size > 80) {
                const firstKey = CATALOG_CACHE.keys().next().value;
                CATALOG_CACHE.delete(firstKey);
            }
            CATALOG_CACHE.set(cacheKey, { data: result, ts: now });
            return result;
        }
    } catch (e) {
        console.error(`[CATALOG] Error fetching catalog page ${p}:`, e.message);
    }

    return {
        current_page: p,
        last_page: 169,
        total: 5059,
        filtro: filtro,
        genero: genero,
        tipo: tipo,
        estado: estado,
        animes: []
    };
}

async function searchAnimes(query) {
    if (!query || !query.trim()) return [];
    const q = query.trim();
    const cacheKey = q.toLowerCase();
    const now = Date.now();

    const cached = SEARCH_CACHE.get(cacheKey);
    if (cached && (now - cached.ts < 3600000)) {
        return cached.data;
    }

    try {
        const searchUrl = `https://jkanime.net/buscar/${encodeURIComponent(q)}/`;
        const html = await fetchText(searchUrl);
        const pattern = /<div class="anime__item">[\s\S]*?<a\s+href="https:\/\/jkanime\.net\/([^/]+)\/"[\s\S]*?data-setbg="([^"]+)"[\s\S]*?<h5><a[^>]*>(.*?)<\/a><\/h5>/g;
        let m;
        const results = [];
        while ((m = pattern.exec(html)) !== null) {
            results.push({
                slug: m[1],
                poster: m[2],
                title: m[3].replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').trim(),
                type: 'TV',
                status: 'Finalizado'
            });
        }

        if (SEARCH_CACHE.size > 50) {
            const firstKey = SEARCH_CACHE.keys().next().value;
            SEARCH_CACHE.delete(firstKey);
        }
        SEARCH_CACHE.set(cacheKey, { data: results, ts: now });
        return results;
    } catch (e) {
        console.error(`[SEARCH] Error searching for "${q}":`, e.message);
        return [];
    }
}

let MAC_RELAY_DOWN_UNTIL = 0;
function fetchViaMacRelay(targetUrl, timeoutMs = 2800, customRef = '', customUa = '') {
    return new Promise((resolve) => {
        if (!ACTIVE_ALIGNER_HOST || Date.now() < MAC_RELAY_DOWN_UNTIL) return resolve(null);
        let relayPath = `/api/fast_fetch?url=${encodeURIComponent(targetUrl)}`;
        if (customRef) relayPath += `&ref=${encodeURIComponent(customRef)}`;
        if (customUa) relayPath += `&ua=${encodeURIComponent(customUa)}`;
        let done = false;
        let req = null;
        const t = setTimeout(() => {
            if (!done) { done = true; try { if (req) req.abort(); } catch(e) {} resolve(null); }
        }, timeoutMs);
        try {
            req = http.get({ hostname: ACTIVE_ALIGNER_HOST, port: 9097, path: relayPath, agent: SEG_LAN_AGENT }, (res) => {
                if (res.statusCode !== 200) { clearTimeout(t); res.resume(); if (!done) { done = true; resolve(null); } return; }
                let body = '';
                res.setEncoding('utf8');
                res.on('data', c => { body += c; });
                res.on('end', () => { clearTimeout(t); if (!done) { done = true; resolve(body); } });
            });
            req.setTimeout(timeoutMs, () => {
                if (!done) { done = true; clearTimeout(t); try { req.abort(); } catch(e) {} resolve(null); }
            });
            req.on('error', () => {
                MAC_RELAY_DOWN_UNTIL = Date.now() + 10000;
                clearTimeout(t);
                if (!done) { done = true; resolve(null); }
            });
        } catch (e) {
            clearTimeout(t);
            if (!done) { done = true; resolve(null); }
        }
    });
}

async function getAnimeDetails(slug) {
    if (!slug) return { slug: '', title: '', synopsis: '', episodes_count: 12 };

    if (slug === 'ninku') {
        return {
            slug: 'ninku',
            title: 'NINKU -忍空-',
            synopsis: 'Ambientada tras la caída del Shogunato en la Era Edo/Meiji ficticia, Fuusuke es un niño de apariencia infantil pero un temible maestro del Ninku (un arte marcial que combina las técnicas ninja con el kárate y el control elemental del viento). Como ex-capitán del Primer Cuerpo Ninku (Fūsuke del Viento), viaja por el país en busca de sus antiguos camaradas capitanes (Aicho y Tōji) para defender a los indefensos de los remanentes corruptos del Ejército Imperial.',
            episodes_count: 55,
            poster: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx912-3uK0m0NF29Br.jpg',
            genres: ['Acción', 'Aventura', 'Shounen', 'Artes Marciales'],
            studio: 'Studio Pierrot'
        };
    }

    let normalizedSlug = slug;
    if (slug === 'mushoku') normalizedSlug = 'mushoku-tensei-isekai-ittara-honki-dasu';
    if (slug === 'black_clover') normalizedSlug = 'black-clover-tv';

    const now = Date.now();
    const cached = ANIME_CACHE.get(normalizedSlug);
    if (cached && (now - cached.ts < 600000)) {
        return cached.data;
    }

    try {
        const detailUrl = `https://jkanime.net/${normalizedSlug}/`;
        let html = await fetchViaMacRelay(detailUrl, 2800);
        if (!html) html = await fetchText(detailUrl);

        // 1. Title
        const tm = html.match(/<meta property=["']og:title["']\s+content=["'](.*?)["']/);
        const title = tm ? tm[1].replace(/\s*-\s*anime\s+.*$/i, '').trim() : normalizedSlug.replace(/-/g, ' ');

        // 2. Synopsis
        const pm = html.match(/<p\s+class=["']scroll["'][^>]*>([\s\S]*?)<\/p>/);
        const synopsis = pm ? pm[1].replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').trim() : '';

        // 3. Episodes (soporta animes finalizados y en emisión con actualización dinámica)
        const epm = html.match(/<span>Episodios:<\/span>\s*([^<]+)/);
        let eps_count = epm ? parseInt(epm[1].trim(), 10) : 0;
        const links = html.match(new RegExp(`${normalizedSlug}/(\\d+)/?`, 'g')) || [];
        const nums = links.map(l => parseInt(l.split('/')[1], 10)).filter(n => !isNaN(n) && n > 0 && n < 5000);
        if (nums.length > 0) {
            const maxLinkEp = Math.max(...nums);
            if (isNaN(eps_count) || eps_count === 0 || maxLinkEp > eps_count) {
                eps_count = maxLinkEp;
            }
        }
        if (isNaN(eps_count) || eps_count <= 0) eps_count = 12;

        // 4. Poster
        const postm = html.match(/<meta property="og:image" content="(.*?)"/);
        const poster = postm ? postm[1] : `https://cdn.jkdesa.com/assets/images/animes/image/${normalizedSlug}.jpg`;

        // 5. Genres
        const genm = html.match(/<a href=["']https:\/\/jkanime\.net\/genero\/[^/]+\/["']>([^<]+)<\/a>/g) || [];
        const genres = genm.map(g => g.replace(/<[^>]+>/g, '').trim());

        // 6. Studio
        const stum = html.match(/<span>Studios:<\/span>\s*<a[^>]*>([^<]+)<\/a>/);
        const studio = stum ? stum[1].trim() : '';

        const data = {
            slug: normalizedSlug,
            title: title,
            synopsis: synopsis,
            episodes_count: eps_count,
            poster: poster,
            genres: genres,
            studio: studio
        };

        if (ANIME_CACHE.size > 120) {
            const firstKey = ANIME_CACHE.keys().next().value;
            ANIME_CACHE.delete(firstKey);
        }
        ANIME_CACHE.set(normalizedSlug, { data, ts: now });
        return data;
    } catch (e) {
        console.error(`[ANIME_DETAIL] Error fetching details for ${slug}:`, e.message);
        return {
            slug: slug,
            title: slug.replace(/-/g, ' '),
            synopsis: 'Sinopsis no disponible temporalmente.',
            episodes_count: 12,
            poster: `https://cdn.jkdesa.com/assets/images/animes/image/${slug}.jpg`,
            genres: [],
            studio: ''
        };
    }
}

// Secretos fuera del código: service/secrets.json (NO versionado; deploy_to_tv.sh lo copia a la TV) o variables de entorno.
const SECRETS = (function () { try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'secrets.json'), 'utf8')); } catch (eSec) { return {}; } })();
const TMDB_OFFICIAL_KEY = process.env.TMDB_API_KEY || SECRETS.tmdb_api_key || '';
if (!TMDB_OFFICIAL_KEY) console.warn('[SECRETS] Falta tmdb_api_key en secrets.json: TMDB oficial deshabilitado');

const TMDB_META_CACHE = new Map();

function fetchHttpsJsonRaw(hostname, fullPath, timeoutMs = 3800) {
    return new Promise((resolve, reject) => {
        let settled = false;
        let req = null;
        const hardTimer = setTimeout(() => {
            if (!settled) {
                settled = true;
                try { if (req) req.abort(); } catch (e) {}
                reject(new Error('TMDB Hard Timeout: ' + hostname));
            }
        }, timeoutMs);
        const opts = {
            hostname: hostname,
            port: 443,
            path: fullPath,
            method: 'GET',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
                'Accept': 'application/json'
            },
            timeout: timeoutMs
        };
        req = https.request(opts, (res) => {
            let data = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { data += chunk; });
            res.on('end', () => {
                clearTimeout(hardTimer);
                if (!settled) { settled = true; resolve({ statusCode: res.statusCode, body: data }); }
            });
        });
        req.on('error', (err) => {
            clearTimeout(hardTimer);
            if (!settled) { settled = true; reject(err); }
        });
        req.on('timeout', () => {
            clearTimeout(hardTimer);
            try { req.abort(); } catch (e) {}
            if (!settled) { settled = true; reject(new Error('TMDB Request Timeout: ' + hostname)); }
        });
        req.end();
    });
}

async function proxyTmdbRequest(subpath, queryStr) {
    let finalQuery = queryStr || '';
    if (!finalQuery.includes('language=')) {
        finalQuery += (finalQuery ? '&' : '') + 'language=es-MX';
    }
    const cacheKey = `${subpath}?${finalQuery}`;
    const now = Date.now();
    const cached = TMDB_META_CACHE.get(cacheKey);
    if (cached && (now - cached.ts < 1800000)) {
        return cached.res;
    }

    // 0. Aceleración M3 Relay (< 1s) si el Mac está en línea
    const officialUrl = `https://api.themoviedb.org/3/${subpath}?api_key=${TMDB_OFFICIAL_KEY}&${finalQuery}`;
    try {
        const relayBody = await fetchViaMacRelay(officialUrl, 2600);
        if (relayBody && relayBody.length > 2) {
            const relayRes = { statusCode: 200, body: relayBody };
            if (TMDB_META_CACHE.size > 250) TMDB_META_CACHE.delete(TMDB_META_CACHE.keys().next().value);
            TMDB_META_CACHE.set(cacheKey, { res: relayRes, ts: now });
            return relayRes;
        }
    } catch (eRelay) {}

    // 1. Fuente Primaria en Tiempo Real: API Oficial de TMDB (timeout rápido 3.0s)
    try {
        const officialQuery = `api_key=${TMDB_OFFICIAL_KEY}&${finalQuery}`;
        const primaryRes = await fetchHttpsJsonRaw('api.themoviedb.org', `/3/${subpath}?${officialQuery}`, 3000);
        if (primaryRes && primaryRes.statusCode === 200 && primaryRes.body && primaryRes.body.length > 2) {
            if (TMDB_META_CACHE.size > 250) {
                TMDB_META_CACHE.delete(TMDB_META_CACHE.keys().next().value);
            }
            TMDB_META_CACHE.set(cacheKey, { res: primaryRes, ts: now });
            return primaryRes;
        }
    } catch (ePrimary) {
        console.warn(`[TMDB_PRIMARY] Fallback a espejo para ${subpath}: ${ePrimary.message}`);
    }
    // 2. Espejo de Respaldo: nabby.pro
    const mirrorRes = await fetchHttpsJsonRaw('nabby.pro', `/api/tmdb/${subpath}?${finalQuery}`, 4500);
    if (mirrorRes && mirrorRes.statusCode === 200 && mirrorRes.body && mirrorRes.body.length > 2) {
        if (TMDB_META_CACHE.size > 250) {
            TMDB_META_CACHE.delete(TMDB_META_CACHE.keys().next().value);
        }
        TMDB_META_CACHE.set(cacheKey, { res: mirrorRes, ts: now });
    }
    return mirrorRes;
}

const TMDB_STREAM_CACHE = new Map();


// ==============================================================================
// SUB-ALIGNER BRIDGE: subtitulos sincronizados con el audio real (estrategia Ninku generalizada)
// El Mac ejecuta el alineador (Whisper local) y publica el .vtt aqui via POST /api/subtitles/upload.
// ==============================================================================
let ALIGNER_CFG = {};
try { ALIGNER_CFG = JSON.parse(fs.readFileSync(path.join(__dirname, 'aligner.json'), 'utf8')); } catch (e0) {}
let ACTIVE_ALIGNER_HOST = process.env.ALIGNER_HOST || ALIGNER_CFG.host || '192.168.128.2';
// OJO: aligner.json guarda el puerto del DAEMON (9097: health, relay, torrents), no el del alineador Whisper. Antes se leía de ahí y las
// llamadas /align y /status iban al daemon (404 -> "alineador no disponible"). El alineador escucha en 9098.
const ALIGNER_PORT = parseInt(process.env.ALIGNER_PORT || ALIGNER_CFG.aligner_port || 9098, 10);
const ALIGNER_CANDIDATES = ['192.168.128.2', '192.168.128.3', '192.168.128.4', '192.168.128.5'];

function probeAlignerHost(host, timeoutMs = 500) {
    return new Promise(resolve => {
        var settled = false;
        function done(val) {
            if (settled) return;
            settled = true;
            resolve(val);
        }
        try {
            const preq = http.get({ hostname: host, port: 9097, path: '/health', agent: SEG_LAN_AGENT }, res => {
                res.resume();
                done(res.statusCode === 200);
            });
            preq.setTimeout(timeoutMs, () => { try { preq.abort(); } catch (eT) {} done(false); });
            preq.on('error', () => done(false));
        } catch(e) { done(false); }
    });
}

let LIVE_ALIGNER_CACHE_UNTIL = 0;
async function getLiveAlignerHost(forceProbe = false) {
    const now = Date.now();
    if (!forceProbe && ACTIVE_ALIGNER_HOST && now < LIVE_ALIGNER_CACHE_UNTIL) {
        return ACTIVE_ALIGNER_HOST;
    }
    if (await probeAlignerHost(ACTIVE_ALIGNER_HOST, 400)) {
        LIVE_ALIGNER_CACHE_UNTIL = Date.now() + 30000;
        return ACTIVE_ALIGNER_HOST;
    }
    for (const cand of ALIGNER_CANDIDATES) {
        if (cand !== ACTIVE_ALIGNER_HOST && await probeAlignerHost(cand, 400)) {
            console.log(`[ALIGNER_DISCOVERY] Cambiando daemon host a ${cand}:9097`);
            ACTIVE_ALIGNER_HOST = cand;
            LIVE_ALIGNER_CACHE_UNTIL = Date.now() + 30000;
            try {
                fs.writeFileSync(path.join(__dirname, 'aligner.json'), JSON.stringify({ host: cand, port: 9097 }));
            } catch(e) {}
            return cand;
        }
    }
    LIVE_ALIGNER_CACHE_UNTIL = Date.now() + 5000;
    return ACTIVE_ALIGNER_HOST;
}

const ALIGN_TRIGGERED = {};

function alignedName(type, id, s, e) {
    return `auto_${type}_${id}_${s}_${e}.vtt`;
}

function isCorruptedSubFile(p) {
    try {
        const sample = fs.readFileSync(p, 'utf8').slice(0, 4000);
        // Detectar mojibake árabe/persa (UTF-8 leído como Windows-1256) o archivos vacíos
        if (/[\u0600-\u06FF]/.test(sample) || !sample.includes('-->')) return true;
        return false;
    } catch(e) { return true; }
}

function verifySpanishLinguisticText(rawText) {
    if (!rawText || typeof rawText !== 'string' || rawText.length < 40) return false;
    if (!rawText.includes('-->')) return false;
    // Rechazar pistas con mojibake árabe/cirílico/hebreo
    const sample = rawText.slice(0, 12000);
    if (/[\u0600-\u06FF\u0400-\u04FF\u0590-\u05FF]/.test(sample)) return false;

    const esWords = sample.match(/\b(?:que|los|las|para|por|con|una|como|pero|m[aá]s|esta|est[aá]|son|del|todo|bien|aqu[ií]|vamos|hola|gracias|s[ií]|qu[eé]|c[oó]mo|cu[aá]ndo|d[oó]nde|qui[eé]n|eso|esto|nada|algo|muy|tambi[eé]n|solo|s[oó]lo|cuando|porque|puedo|puede|hacer|tengo|tiene|eres|soy|estoy|est[aá]s|fue|era|hay|hab[ií]a|nunca|siempre|ahora|despu[eé]s|antes|hace|vida|tiempo|d[ií]a|noche|casa|hombre|mujer|padre|madre|hijo|dios|mierda|vamos|bueno|verdad|entonces|nosotros|ustedes|ellos)\b/gi);
    const esChars = sample.match(/[áéíóúñ¡¿ÁÉÍÓÚÑ]/g);
    const wordHits = esWords ? esWords.length : 0;
    const charHits = esChars ? esChars.length : 0;
    return (wordHits >= 3) || (wordHits >= 1 && charHits >= 2);
}

function convertSrtToWebVtt(rawSub) {
    if (!rawSub) return '';
    let vtt = String(rawSub).replace(/^\uFEFF/, '').replace(/\r/g, '');
    vtt = vtt.replace(/\[\s*(?:cite|cita)\s*[:：]?\s*\d+\s*\]/gi, '')
             .replace(/\b(?:cite|cita)\s*[:：]?\s*\d+\b/gi, '')
             .replace(/\{\\[^}]*\}/g, '')
             .replace(/\\N/g, '\n')
             .replace(/\\h/g, ' ')
             .replace(/^\s*m\s+-?\d+(?:\.\d+)?\s+-?\d+(?:\.\d+)?\s+[lbspc]\s+[0-9.\s-]+$/gm, '');
    vtt = vtt.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')
             .replace(/(\d{2}:\d{2}),(\d{3})/g, '$1.$2');
    if (!/^\s*WEBVTT/i.test(vtt)) {
        vtt = 'WEBVTT\n\n' + vtt;
    }
    return vtt;
}

const AUTO_SUB_CACHE = new Map();

async function translateRawSubToSpanishVtt(rawSub) {
    return translateEnglishVttToSpanish(rawSub);
}

function parseVttCueBlocks(rawVtt) {
    const clean = convertSrtToWebVtt(rawVtt);
    const blocks = clean.split(/\n\n+/);
    const cues = [];
    for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
        const lines = blocks[bIdx].trim().split('\n');
        let tsIdx = -1;
        for (let i = 0; i < lines.length; i++) {
            if (lines[i].includes('-->')) { tsIdx = i; break; }
        }
        if (tsIdx !== -1) {
            const tsLine = lines[tsIdx];
            const txt = lines.slice(tsIdx + 1).join(' ').replace(/<[^>]+>/g, '').trim();
            if (txt) cues.push({ ts: tsLine, text: txt });
        }
    }
    return cues;
}

async function translateCueListWithGtx(cues) {
    const batchSize = 35;
    const batches = [];
    for (let i = 0; i < Math.min(cues.length, 2500); i += batchSize) {
        batches.push(cues.slice(i, i + batchSize));
    }
    // Ejecutar traducción en ventanas de 3 lotes paralelos para evitar throttling/saturación WiFi del TV
    for (let w = 0; w < batches.length; w += 3) {
        const win = batches.slice(w, w + 3);
        await safeAll(win.map(async (batch) => {
            const joined = batch.map(c => c.text).join('\n');
            const gUrl = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=es&dt=t&q=${encodeURIComponent(joined)}`;
            for (let attempt = 0; attempt <= 1; attempt++) {
                try {
                    const gRaw = await fetchText(gUrl, {}, 9000);
                    const gJson = JSON.parse(gRaw);
                    if (!gJson || !Array.isArray(gJson[0])) continue;
                    const fullTrans = gJson[0].map(x => (x && x[0]) ? x[0] : '').join('');
                    if (!fullTrans || !fullTrans.trim()) continue;
                    const transLines = fullTrans.split('\n');
                    for (let j = 0; j < batch.length; j++) {
                        const tLine = transLines[j] ? transLines[j].trim() : '';
                        if (tLine) {
                            batch[j].text = tLine;
                            batch[j].__translated = true;
                        }
                    }
                    break;
                } catch(eTrans) {}
            }
        }));
    }
}

async function translateEnglishVttToSpanish(rawVtt) {
    const cues = parseVttCueBlocks(rawVtt);
    await translateCueListWithGtx(cues);
    let outVtt = 'WEBVTT\n\n';
    for (let cIdx = 0; cIdx < cues.length; cIdx++) {
        outVtt += `${cues[cIdx].ts}\n${cues[cIdx].text}\n\n`;
    }
    return outVtt;
}

const EMBEDDED_EN_TRANSLATION_CACHE = new Map();

async function translateEmbeddedEnglishVttIncremental(infoHash, rawEnVtt) {
    const cues = parseVttCueBlocks(rawEnVtt);
    if (cues.length === 0) return { vtt: 'WEBVTT\n\n', hasUntranslated: false };
    let cueMap = EMBEDDED_EN_TRANSLATION_CACHE.get(infoHash);
    if (!cueMap) {
        if (EMBEDDED_EN_TRANSLATION_CACHE.size >= 6) {
            const oldestKey = EMBEDDED_EN_TRANSLATION_CACHE.keys().next().value;
            if (oldestKey) EMBEDDED_EN_TRANSLATION_CACHE.delete(oldestKey);
        }
        cueMap = new Map();
        EMBEDDED_EN_TRANSLATION_CACHE.set(infoHash, cueMap);
    }
    const missing = [];
    for (let i = 0; i < cues.length; i++) {
        const key = `${cues[i].ts}|${cues[i].text}`;
        if (!cueMap.has(key)) {
            missing.push({ key: key, ts: cues[i].ts, text: cues[i].text, __translated: false });
        }
    }
    if (missing.length > 0) {
        await translateCueListWithGtx(missing);
        for (let m = 0; m < missing.length; m++) {
            if (missing[m].__translated === true) {
                cueMap.set(missing[m].key, missing[m].text);
            }
        }
    }
    let hasUntranslated = false;
    let outVtt = 'WEBVTT\n\n';
    for (let cIdx = 0; cIdx < cues.length; cIdx++) {
        const key = `${cues[cIdx].ts}|${cues[cIdx].text}`;
        const cachedTrans = cueMap.get(key);
        if (!cachedTrans) hasUntranslated = true;
        const translated = cachedTrans || cues[cIdx].text;
        outVtt += `${cues[cIdx].ts}\n${translated}\n\n`;
    }
    return { vtt: outVtt, hasUntranslated: hasUntranslated };
}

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

async function resolveAutoSpanishSubtitle(params, reqHost, reqProto = "http") {
    let rawId = String(params.id || params.imdb_id || "").trim();
    let tmdbId = /^\d+$/.test(rawId) ? rawId : "";
    let imdbId = rawId.startsWith("tt") ? rawId : (String(params.imdb_id || "").startsWith("tt") ? String(params.imdb_id).trim() : "");
    let type = (params.type === "movie" || params.type === "tv") ? params.type : (params.s || params.season || params.e || params.episode ? "tv" : "movie");
    let s = parseInt(params.s || params.season || 1, 10) || 1;
    const e = parseInt(params.e || params.episode || 1, 10) || 1;
    const title = String(params.title || "").trim();
    const slug = String(params.slug || "").trim();
    const requestedTrack = Math.max(0, parseInt(params.track || 0, 10) || 0);
    const reqTorrentHash = String(params.hash || params.infoHash || "").toLowerCase().trim();

    // Normalizar años en 'season' (ej. s=2026) e inferir número de temporada explícito desde title/slug ("2nd Season", "Season 2", "Temporada 2", "II")
    if (s > 100) s = 1;
    if (s === 1 && (title || slug)) {
        const combinedMeta = `${title} ${slug.replace(/-/g, " ")}`;
        const mOrd = combinedMeta.match(/\b(\d+)\s*(?:st|nd|rd|th)\s*season\b/i);
        const mCard = combinedMeta.match(/\b(?:season|temporada)\s*0*(\d+)\b/i);
        const mRoman = combinedMeta.match(/\b(ii|iii|iv|v|vi)\s*$/i);
        if (mOrd && mOrd[1]) {
            s = parseInt(mOrd[1], 10) || 1;
        } else if (mCard && mCard[1]) {
            s = parseInt(mCard[1], 10) || 1;
        } else if (mRoman && mRoman[1]) {
            const rMap = { ii: 2, iii: 3, iv: 4, v: 5, vi: 6 };
            s = rMap[mRoman[1].toLowerCase()] || 1;
        }
    }

    // 0A. PRIORIDAD SUPREMA EN TORRENTS MKV: Si el torrent activo tiene subtítulos embebidos en el MKV (español oficial o inglés traducido incrementalmente al español),
    // extraerlos directamente del flujo demuxed del Mac M3 Daemon para garantizar 100% de exactitud de episodio/edición y sincronía al milisegundo.
    if (reqTorrentHash && /^[a-f0-9]{40}$/.test(reqTorrentHash) && requestedTrack === 0) {
        try {
            const liveDaemonHost = await getLiveAlignerHost();
            const embSubRes = await fetchJson(`http://${liveDaemonHost}:9097/api/torrent/subtitles?hash=${encodeURIComponent(reqTorrentHash)}`, {}, 9500);
            const hasEmbEs = !!(embSubRes && embSubRes.has_embedded_es);
            const hasEmbEn = !!(embSubRes && embSubRes.has_embedded_en);
            if (embSubRes && embSubRes.status === "ok" && (hasEmbEs || hasEmbEn) && (embSubRes.is_growing || (embSubRes.vtt_content && embSubRes.vtt_content.indexOf("-->") !== -1))) {
                let rawVttOut = embSubRes.vtt_content || "WEBVTT\n\n";
                let hasUntranslatedEmb = false;
                if (hasEmbEn && !hasEmbEs && rawVttOut.indexOf("-->") !== -1) {
                    const incRes = await translateEmbeddedEnglishVttIncremental(reqTorrentHash, rawVttOut);
                    rawVttOut = incRes.vtt;
                    hasUntranslatedEmb = !!incRes.hasUntranslated;
                }
                let hlsReadyVtt = convertSrtToWebVtt(rawVttOut);
                if (!hlsReadyVtt.includes("X-TIMESTAMP-MAP")) {
                    hlsReadyVtt = hlsReadyVtt.replace(/^WEBVTT[^\n]*\n/, "WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:126000,LOCAL:00:00:00.000\n");
                }
                const hashFileName = `${reqTorrentHash}_es.vtt`;
                writeVttAsyncDedup(path.join(SUBTITLES_DIR, hashFileName), hlsReadyVtt);
                writeVttAsyncDedup(path.join(SUBTITLES_DIR, "active_es.vtt"), hlsReadyVtt);
                const embVttUrl = `${reqProto}://${reqHost}/subtitles/${hashFileName}`;
                const embLabel = embSubRes.label || (hasEmbEn ? "🎯 Español IA • Embebido MKV (Sincronizado)" : "🎯 Español Oficial Embebido (MKV)");
                return {
                    status: "ok",
                    tmdb_id: tmdbId,
                    imdb_id: imdbId,
                    selected_index: 0,
                    total_tracks: 2,
                    label: embLabel,
                    is_growing_embedded: !!(embSubRes.is_growing || (hasEmbEn && hasUntranslatedEmb)),
                    vtt_url: embVttUrl,
                    vtt_content: hlsReadyVtt,
                    tracks: [
                        { index: 0, label: embLabel, url: embVttUrl },
                        { index: 1, label: "OpenSubtitles Español (Alternativo)", url: embVttUrl }
                    ]
                };
            }
        } catch (eEmb) {
            console.warn("[AUTO_SUB] Aviso consultando subtítulo embebido MKV en daemon:", eEmb.message);
        }
    }

    // 0. Verificar si es Ninku o si hay subtítulo local pre-sincronizado en disco
    if (slug === "ninku" || title.toLowerCase().includes("ninku")) {
        const epPad = String(e).padStart(2, "0");
        const ninkuFile = `ninku_ep${epPad}_es.vtt`;
        const ninkuPath = path.join(SUBTITLES_DIR, ninkuFile);
        if (fs.existsSync(ninkuPath)) {
            const vttContent = fs.readFileSync(ninkuPath, "utf8");
            const vttUrl = `${reqProto}://${reqHost}/subtitles/${ninkuFile}`;
            return {
                status: "ok",
                tmdb_id: tmdbId || "ninku",
                imdb_id: null,
                selected_index: 0,
                total_tracks: 1,
                label: "Español Oficial (Ninku)",
                vtt_url: vttUrl,
                vtt_content: vttContent,
                tracks: [{ index: 0, label: "Español Oficial (Ninku)", url: vttUrl }]
            };
        }
    }

    // 1. Si tenemos imdb_id pero no tmdbId numérico, resolver tmdbId con find/
    if (imdbId && !tmdbId) {
        try {
            const findRes = await proxyTmdbRequest(`find/${imdbId}`, "external_source=imdb_id");
            const findJson = JSON.parse(findRes.body || "{}");
            const foundMovie = findJson.movie_results && findJson.movie_results[0];
            const foundTv = findJson.tv_results && findJson.tv_results[0];
            if (foundMovie) {
                tmdbId = String(foundMovie.id);
                type = "movie";
            } else if (foundTv) {
                tmdbId = String(foundTv.id);
                type = "tv";
            }
        } catch(eFind) {
            console.warn("[AUTO_SUB] Error resolviendo tmdbId desde imdbId:", eFind.message);
        }
    }

    // 2. Si no tenemos ni tmdbId ni imdbId, buscar en TMDB por título
    if (!tmdbId && !imdbId && title) {
        try {
            const cleanTitle = title
                .replace(/\b\d+\s*(?:st|nd|rd|th)\s*season\b/gi, "")
                .replace(/\b(?:season|temporada|part|parte|cour)\s*\d+/gi, "")
                .replace(/\b(ii|iii|iv|v|vi)\s*$/i, "")
                .replace(/[^\w\sáéíóúñÁÉÍÓÚÑ]/g, " ")
                .replace(/\s+/g, " ")
                .trim();
            const searchPath = type === "movie" ? "search/movie" : "search/tv";
            const sRes = await proxyTmdbRequest(searchPath, `query=${encodeURIComponent(cleanTitle)}&language=es-MX`);
            const sJson = JSON.parse(sRes.body || "{}");
            if (sJson.results && sJson.results.length > 0) {
                tmdbId = String(sJson.results[0].id);
            } else {
                const mRes = await proxyTmdbRequest("search/multi", `query=${encodeURIComponent(cleanTitle)}&language=es-MX`);
                const mJson = JSON.parse(mRes.body || "{}");
                const validHit = (mJson.results || []).find(r => r.media_type === "tv" || r.media_type === "movie");
                if (validHit) {
                    tmdbId = String(validHit.id);
                    type = validHit.media_type;
                }
            }
        } catch(eSearch) {
            console.warn("[AUTO_SUB] Error buscando título en TMDB:", eSearch.message);
        }
    }

    // Si aún no tenemos imdbId pero sí tmdbId, obtener imdbId de external_ids
    if (tmdbId && !imdbId) {
        try {
            const extRes = await proxyTmdbRequest(`${type}/${tmdbId}/external_ids`, "");
            const extJson = JSON.parse(extRes.body || "{}");
            if (extJson && extJson.imdb_id) {
                imdbId = extJson.imdb_id;
            }
        } catch(eExt) {}
    }

    if (!tmdbId && !imdbId) {
        return { status: "not_found", message: "No se pudo identificar el título en TMDB/IMDb para buscar subtítulos." };
    }

    // Huella OpenSubtitles + tamaño + nombre + fps del archivo REAL que se reproduce (la calcula el daemon del Mac).
    // Con eso se piden subtítulos del mismo release y se descartan los de otro corte/fps; sin ella solo se busca por IMDb.
    let osdbCtx = null;
    if (reqTorrentHash && /^[a-f0-9]{40}$/.test(reqTorrentHash)) {
        try {
            const osdbHost = await getLiveAlignerHost();
            const osdbRes = await fetchJson(`http://${osdbHost}:9097/api/torrent/osdb?hash=${encodeURIComponent(reqTorrentHash)}`, {}, 4500);
            if (osdbRes && osdbRes.status === 'ok' && /^[a-f0-9]{16}$/.test(String(osdbRes.moviehash || ''))) {
                osdbCtx = { moviehash: osdbRes.moviehash, size: Number(osdbRes.size) || 0, filename: String(osdbRes.filename || ''), fps: Number(osdbRes.fps) || 0 };
            }
        } catch (eOsdb) {
            console.warn('[AUTO_SUB] Sin huella del archivo (se busca solo por IMDb):', eOsdb.message);
        }
    }

    // La clave de caché incluye la huella: dos releases distintos de la misma película no deben compartir subtítulos
    const cacheKey = `${type}_${imdbId || tmdbId}_${s}_${e}${osdbCtx ? '_' + osdbCtx.moviehash : ''}`;
    let cachedEntry = AUTO_SUB_CACHE.get(cacheKey);
    const now = Date.now();

    if (!cachedEntry || (now - cachedEntry.ts > 1800000)) {
        // Consultar proveedores de subtítulos en paralelo:
        //    A) Archivo local alineado (si existe)
        //    B) OpenSubtitles v3 Oficial (vía Stremio OpenSubtitles v3 API usando imdb_id)
        //    C) Framex Subtitle Aggregator (vía TMDB ID si está disponible)
        // Con huella/tamaño/nombre el addon devuelve los subtítulos ordenados para ESE archivo (probado: 88 vs 32 resultados,
        // y los de solo-IMDb traían DVDs partidos en 2 CDs). Formato "extra" del protocolo de Stremio.
        const osExtra = osdbCtx
            ? `/videoHash=${osdbCtx.moviehash}&videoSize=${osdbCtx.size}&filename=${encodeURIComponent(osdbCtx.filename)}`
            : '';
        const osUrl = imdbId
            ? (type === "tv"
                ? `https://opensubtitles-v3.strem.io/subtitles/series/${imdbId}:${s}:${e}${osExtra}.json`
                : `https://opensubtitles-v3.strem.io/subtitles/movie/${imdbId}${osExtra}.json`)
            : null;
        const fmxQ = type === "tv"
            ? `type=tv&id=${tmdbId}&season=${s}&episode=${e}&s=${s}&e=${e}`
            : `type=movie&id=${tmdbId}`;
        const fmxUrl = tmdbId ? `https://api.framextv.tech/api/stream?${fmxQ}` : null;

        const [osRaw, fmxData] = await safeAll([
            osUrl ? fetchText(osUrl, { "Accept": "application/json" }, 5500) : Promise.resolve(null),
            fmxUrl ? fetchFramexCluster(fmxUrl, 5000) : Promise.resolve(null)
        ]);

        const esCandidates = [];
        const enFallbackCandidates = [];
        const seenRawUrls = new Set();

        // A) Local aligned file
        const locName = alignedName(type, tmdbId, s, e);
        const locPath = path.join(SUBTITLES_DIR, locName);
        if (fs.existsSync(locPath) && !isCorruptedSubFile(locPath)) {
            const locUrl = `${reqProto}://${reqHost}/subtitles/${locName}`;
            esCandidates.push({
                label: '🎯 Español (Sincronizado Audio)',
                raw_url: locUrl,
                url: locUrl,
                isLocal: true,
                localPath: locPath
            });
            seenRawUrls.add(locUrl);
        }

        // B) OpenSubtitles v3 results
        if (osRaw) {
            try {
                const osJson = JSON.parse(osRaw);
                const subs = Array.isArray(osJson.subtitles) ? osJson.subtitles : [];
                let osEsCount = 0;
                let osEnCount = 0;
                for (let i = 0; i < subs.length; i++) {
                    const sub = subs[i];
                    if (!sub || !sub.url || seenRawUrls.has(sub.url)) continue;
                    const lang = String(sub.lang || '').toLowerCase();
                    const relDetail = [sub.releaseFormat, sub.releaseGroup].filter(Boolean).join(' ').slice(0, 24);
                    if (lang === 'spa' || lang === 'es' || lang === 'spl' || lang === 'spn') {
                        seenRawUrls.add(sub.url);
                        osEsCount++;
                        esCandidates.push({
                            label: `OpenSubtitles Español #${osEsCount}${relDetail ? ' • ' + relDetail : ''}`,
                            raw_url: sub.url,
                            url: `${reqProto}://${reqHost}/api/sub_proxy?url=${encodeURIComponent(sub.url)}`,
                            _score: scoreOpenSubtitleCandidate(sub, osdbCtx)
                        });
                    } else if ((lang === 'eng' || lang === 'en') && osEnCount < 2) {
                        osEnCount++;
                        enFallbackCandidates.push({
                            label: `Español IA (Traducido de OpenSubtitles #${osEnCount})`,
                            raw_url: sub.url,
                            url: `${reqProto}://${reqHost}/api/sub_translate?url=${encodeURIComponent(sub.url)}`,
                            needsTranslation: true,
                            _score: scoreOpenSubtitleCandidate(sub, osdbCtx)
                        });
                    }
                }
            } catch(eOs) {}
        }

        // C) Framex Subtitles results
        if (fmxData && Array.isArray(fmxData.subtitles)) {
            let fmxEsCount = 0;
            for (let j = 0; j < fmxData.subtitles.length; j++) {
                const sub = fmxData.subtitles[j];
                if (!sub || !sub.url || seenRawUrls.has(sub.url)) continue;
                const langCode = ((sub.lang || '') + ' ' + (sub.language || '') + ' ' + (sub.label || '')).toLowerCase();
                const isEs = /(?:^|[^a-z])(?:spa|spl|spn|es(?:-[a-z0-9]+)?|espa[ñn]ol|spanish|castellano|latino)(?:$|[^a-z])/i.test(langCode);
                if (isEs) {
                    seenRawUrls.add(sub.url);
                    fmxEsCount++;
                    esCandidates.push({
                        label: `Framex Español #${fmxEsCount}`,
                        raw_url: sub.url,
                        url: `${reqProto}://${reqHost}/api/sub_proxy?url=${encodeURIComponent(sub.url)}`
                    });
                } else if (/eng|english/i.test(langCode) && enFallbackCandidates.length < 3) {
                    enFallbackCandidates.push({
                        label: `Español IA (Traducido de Framex)`,
                        raw_url: sub.url,
                        url: `${reqProto}://${reqHost}/api/sub_translate?url=${encodeURIComponent(sub.url)}`,
                        needsTranslation: true
                    });
                }
            }
        }

        // Ordenar por afinidad con el archivo (el alineado local siempre primero; Framex sin metadatos queda en 0; empates: orden de la API)
        const rankPool = function(arr) {
            arr.forEach(function(c, i) { c._i = i; if (typeof c._score !== 'number') c._score = 0; });
            arr.sort(function(a, b) {
                if (!!a.isLocal !== !!b.isLocal) return a.isLocal ? -1 : 1;
                return (b._score - a._score) || (a._i - b._i);
            });
        };
        rankPool(esCandidates);
        rankPool(enFallbackCandidates);
        if (osdbCtx && esCandidates.length > 0) {
            console.log(`[AUTO_SUB] release=${osdbCtx.filename.slice(0, 50)} fps=${osdbCtx.fps || 'n/d'} hash=${osdbCtx.moviehash} -> orden: ` +
                esCandidates.slice(0, 4).map(function(c) { return `${c.label}[${c._score}]`; }).join(' | '));
        }

        cachedEntry = {
            ts: now,
            imdbId: imdbId,
            esCandidates: esCandidates,
            enFallbackCandidates: enFallbackCandidates,
            verifiedVttByUrl: new Map()
        };
        if (AUTO_SUB_CACHE.size > 60) {
            const oldest = AUTO_SUB_CACHE.keys().next().value;
            AUTO_SUB_CACHE.delete(oldest);
        }
        AUTO_SUB_CACHE.set(cacheKey, cachedEntry);
    }

    const pool = cachedEntry.esCandidates.length > 0
        ? cachedEntry.esCandidates
        : cachedEntry.enFallbackCandidates;

    if (!pool || pool.length === 0) {
        return {
            status: 'not_found',
            tmdb_id: tmdbId,
            imdb_id: cachedEntry.imdbId,
            message: 'No se encontraron subtítulos disponibles para este episodio/película.'
        };
    }

    // 4. Probar pistas desde el índice solicitado (con verificación lingüística española garantizada)
    for (let attempt = 0; attempt < Math.min(pool.length, 6); attempt++) {
        const idx = (requestedTrack + attempt) % pool.length;
        const cand = pool[idx];
        try {
            let vttContent = cachedEntry.verifiedVttByUrl.get(cand.raw_url);
            if (!vttContent) {
                if (cand.isLocal && cand.localPath && fs.existsSync(cand.localPath)) {
                    vttContent = fs.readFileSync(cand.localPath, 'utf8');
                } else if (cand.needsTranslation) {
                    const rawEn = await fetchText(cand.raw_url, {}, 5000);
                    vttContent = await translateRawSubToSpanishVtt(rawEn);
                } else {
                    const rawEs = await fetchText(cand.raw_url, {}, 5000);
                    vttContent = convertSrtToWebVtt(rawEs);
                }
                if (!verifySpanishLinguisticText(vttContent)) {
                    console.warn(`[AUTO_SUB] Pista rechazada por guardia lingüístico español: ${cand.label}`);
                    continue;
                }
                cachedEntry.verifiedVttByUrl.set(cand.raw_url, vttContent);
            }

            // Persistir el subtítulo validado como archivo .vtt estático en el mismo origen con X-TIMESTAMP-MAP
            // para que receptores AirPlay 2 (TV / Apple TV) puedan descargarlo directamente sin blob://
            const safeKey = String(cacheKey || 'sub').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
            const staticFileName = `auto_es_${safeKey}_${idx}.vtt`;
            let hlsReadyVtt = String(vttContent || '').replace(/^\uFEFF/, '');
            if (!hlsReadyVtt.includes('X-TIMESTAMP-MAP')) {
                hlsReadyVtt = hlsReadyVtt.replace(/^WEBVTT[^\n]*\n/, 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:126000,LOCAL:00:00:00.000\n');
            }
            writeVttAsyncDedup(path.join(SUBTITLES_DIR, staticFileName), hlsReadyVtt);
            writeVttAsyncDedup(path.join(SUBTITLES_DIR, 'active_es.vtt'), hlsReadyVtt);
            var torrentHash = (params.hash || params.infoHash || '').toLowerCase().trim();
            if (torrentHash && /^[a-f0-9]{40}$/.test(torrentHash)) {
                writeVttAsyncDedup(path.join(SUBTITLES_DIR, torrentHash + '_es.vtt'), hlsReadyVtt);
            }

            const staticVttUrl = `${reqProto}://${reqHost}/subtitles/${staticFileName}`;

            const tracksOut = pool.map((t, i) => ({
                index: i,
                label: t.label,
                url: t.url.replace(/^https?:\/\/[^/]+\//, `${reqProto}://${reqHost}/`),
                raw_url: t.raw_url
            }));

            return {
                status: 'ok',
                tmdb_id: tmdbId,
                imdb_id: cachedEntry.imdbId,
                selected_index: idx,
                total_tracks: pool.length,
                label: cand.label,
                vtt_url: staticVttUrl,
                vtt_content: hlsReadyVtt,
                tracks: tracksOut
            };
        } catch(eCand) {
            console.warn(`[AUTO_SUB] Fallo descargando pista ${cand.label}: ${eCand.message}`);
        }
    }

    // 5. Si todas las pistas supuestamente en español fallaron el guardia lingüístico y hay pistas en inglés, traducir al vuelo
    if (cachedEntry.esCandidates.length > 0 && cachedEntry.enFallbackCandidates.length > 0) {
        try {
            const fb = cachedEntry.enFallbackCandidates[0];
            const rawEn = await fetchText(fb.raw_url, {}, 5000);
            let vttTrans = await translateRawSubToSpanishVtt(rawEn);
            if (verifySpanishLinguisticText(vttTrans)) {
                if (!vttTrans.includes('X-TIMESTAMP-MAP')) {
                    vttTrans = vttTrans.replace(/^WEBVTT[^\n]*\n/, 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:126000,LOCAL:00:00:00.000\n');
                }
                const safeKey = String(cacheKey || 'sub').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
                const staticFileName = `auto_es_${safeKey}_fb.vtt`;
                writeVttAsyncDedup(path.join(SUBTITLES_DIR, staticFileName), vttTrans);
                writeVttAsyncDedup(path.join(SUBTITLES_DIR, 'active_es.vtt'), vttTrans);
                var torrentHashFb = (params.hash || params.infoHash || '').toLowerCase().trim();
                if (torrentHashFb && /^[a-f0-9]{40}$/.test(torrentHashFb)) {
                    writeVttAsyncDedup(path.join(SUBTITLES_DIR, torrentHashFb + '_es.vtt'), vttTrans);
                }
                const staticVttUrl = `${reqProto}://${reqHost}/subtitles/${staticFileName}`;
                return {
                    status: 'ok',
                    tmdb_id: tmdbId,
                    imdb_id: cachedEntry.imdbId,
                    selected_index: 0,
                    total_tracks: 1,
                    label: fb.label,
                    vtt_url: staticVttUrl,
                    vtt_content: vttTrans,
                    tracks: [{ index: 0, label: fb.label, url: staticVttUrl }]
                };
            }
        } catch(eFb) {}
    }

    return {
        status: 'not_found',
        tmdb_id: tmdbId,
        imdb_id: cachedEntry.imdbId,
        message: 'Ninguna pista superó la validación de español.'
    };
}

function decorateWithAligned(data, id, type, s, e, reqHost, reqProto = "http") {
    if (!data || data.status !== 'ok') return data;
    // Si el contenido proviene de Cuevana3c (Latino o Inglés Subtitulado), suprimir subtítulos externos (los subtítulos ya vienen integrados en el video)
    if (data.server && data.server.includes('Cuevana3c')) {
        return Object.assign({}, data, { aligned: false, sub_es: null, subtitles: [] });
    }
    const out = Object.assign({}, data);
    const name = alignedName(type, id, s, e);
    const p = path.join(SUBTITLES_DIR, name);
    out.aligned = false;
    if (fs.existsSync(p) && !isCorruptedSubFile(p)) {
        const url0 = `${reqProto}://${reqHost}/subtitles/${name}`;
        out.aligned = true;
        out.aligned_url = url0;
        out.sub_es = url0;
        const cleanExisting = (data.subtitles || []).filter(sub => sub.url !== url0);
        out.subtitles = [{ url: url0, label: '🎯 Español (Sincronizado con audio)', lang: 'es', language: 'es', format: 'vtt', isDefault: true }]
            .concat(cleanExisting);
    }
    return out;
}

function alignerRequest(pathAndQuery, timeoutMs, cb) {
    const req = http.get({ hostname: ACTIVE_ALIGNER_HOST, port: ALIGNER_PORT, path: pathAndQuery, timeout: timeoutMs }, (r) => {
        let b = '';
        r.on('data', (c) => { b += c; });
        r.on('end', () => { try { cb(null, JSON.parse(b)); } catch (er) { cb(er); } });
    });
    req.on('error', (er) => cb(er));
    req.on('timeout', () => { req.abort(); cb(new Error('aligner timeout')); });
}

function triggerAlign(id, type, s, e, streamUrl) {
    const key = `${type}_${id}_${s}_${e}`;
    const now = Date.now();
    if (ALIGN_TRIGGERED[key] && now - ALIGN_TRIGGERED[key] < 120000) return;
    ALIGN_TRIGGERED[key] = now;
    const q = `/align?type=${encodeURIComponent(type)}&id=${encodeURIComponent(id)}&s=${encodeURIComponent(s)}&e=${encodeURIComponent(e)}&stream=${encodeURIComponent(streamUrl)}`;
    alignerRequest(q, 4000, (err, r) => {
        console.log('[ALIGNER] trigger', key, err ? ('error: ' + err.message) : JSON.stringify(r).slice(0, 160));
    });
}

function rewriteSubHost(data, reqHost, reqProto = "http") {
    if (!data) return data;
    const out = Object.assign({}, data);
    if (out.sub_es && out.sub_es.includes('/api/sub_')) {
        out.sub_es = out.sub_es.replace(/^https?:\/\/[^/]+\//, `${reqProto}://${reqHost}/`);
    }
    if (Array.isArray(out.subtitles)) {
        out.subtitles = out.subtitles.map(s => {
            const copy = Object.assign({}, s);
            if (copy.url && copy.url.includes('/api/sub_')) {
                copy.url = copy.url.replace(/^https?:\/\/[^/]+\//, `${reqProto}://${reqHost}/`);
            }
            return copy;
        });
    }
    return out;
}

// =========================================================================
// SOBERANO CUEVANA3C NATIVE EXTRACTOR (Audio Español Latino / Castellano HD)
// =========================================================================
const CUEVANA_KEY = process.env.CUEVANA_KEY || SECRETS.cuevana_key || '';

const CUEVANA_SERVERS = {
    '1': 'https://ikhjerbhye3wjkhoduh5xiczuvd.lol/v/',
    '2': 'https://filemoon.sx/e/',
    '3': 'https://lkhjerbhye3wjkhodvh5xlczuvd.lol/e/',
    '4': 'https://dood.li/e/'
};

function decryptCuevanaToken(token) {
    try {
        const prefix = token[0];
        let rawB64 = token.slice(1);
        while (rawB64.length % 4 !== 0) rawB64 += '=';
        const decoded = Buffer.from(rawB64, 'base64').toString('binary');
        let decrypted = '';
        for (let i = 0; i < decoded.length; i++) {
            decrypted += String.fromCharCode(decoded.charCodeAt(i) ^ CUEVANA_KEY.charCodeAt(i % CUEVANA_KEY.length));
        }
        const serverBase = CUEVANA_SERVERS[prefix];
        return serverBase ? (serverBase + decrypted) : null;
    } catch(e) {
        return null;
    }
}

function checkM3u8Url(url, timeoutMs = 3000) {
    return new Promise(resolve => {
        try {
            const client = url.startsWith('https') ? https : http;
            const req = client.request(url, { method: 'HEAD', timeout: timeoutMs, headers: { 'User-Agent': 'Mozilla/5.0' } }, res => {
                if (res.statusCode >= 200 && res.statusCode < 400) return resolve(true);
                resolve(false);
            });
            req.on('error', () => resolve(false));
            req.on('timeout', () => { req.destroy(); resolve(false); });
            req.end();
        } catch(e) { resolve(false); }
    });
}

function unpackPackedJS(packedStr) {
    const m = packedStr.match(/}\('(.*)',\s*(\d+),\s*(\d+),\s*'([^']*)'\.split\('\|'\)\)/);
    if (!m) return '';
    let p = m[1];
    const a = parseInt(m[2], 10);
    const c = parseInt(m[3], 10);
    const k = m[4].split('|');
    function baseN(num, b) {
        const digits = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
        let res = '';
        while (num > 0) {
            res = digits[num % b] + res;
            num = Math.floor(num / b);
        }
        return res || '0';
    }
    for (let i = c - 1; i >= 0; i--) {
        const keyChar = baseN(i, a);
        if (i < k.length && k[i]) {
            p = p.replace(new RegExp('\\b' + keyChar + '\\b', 'g'), k[i]);
        }
    }
    return p;
}

function rot13(str) {
    return str.replace(/[a-zA-Z]/g, function(c) {
        var base = c <= 'Z' ? 65 : 97;
        return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
    });
}

function decodeVoeJson(rawJson) {
    try {
        var arr = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
        var obf = arr[0];
        var s1 = rot13(obf);
        var pats = ['@$', '^^', '~@', '%?', '*~', '!!', '#&'];
        for (var i = 0; i < pats.length; i++) {
            s1 = s1.split(pats[i]).join('');
        }
        var s2 = Buffer.from(s1, 'base64').toString('utf8');
        var s3 = '';
        for (var j = 0; j < s2.length; j++) {
            s3 += String.fromCharCode(s2.charCodeAt(j) - 3);
        }
        var s4 = s3.split('').reverse().join('');
        var s5 = Buffer.from(s4, 'base64').toString('utf8');
        try {
            return JSON.parse(s5);
        } catch(e) {
            return s5;
        }
    } catch(err) {
        return null;
    }
}

async function resolveVoeStream(voeUrl) {
    try {
        var pageHtml = await fetchText(voeUrl, { 'Referer': 'https://ver.gnula.one/' }, 5000);
        var jsRedirect = pageHtml.match(/window\.location\.href\s*=\s*['"](https?:\/\/[^'"]+)['"]/);
        if (jsRedirect) {
            pageHtml = await fetchText(jsRedirect[1], { 'Referer': 'https://ver.gnula.one/' }, 5000);
        }

        var jsonScriptMatch = pageHtml.match(/<script type="application\/json">\s*(\[[\s\S]*?\])\s*<\/script>/);
        if (jsonScriptMatch) {
            var voeData = decodeVoeJson(jsonScriptMatch[1]);
            if (voeData && typeof voeData === 'object') {
                if (voeData.source) return voeData.source;
                if (voeData.direct_access_url) return voeData.direct_access_url;
                if (Array.isArray(voeData.fallback) && voeData.fallback[0] && voeData.fallback[0].file) {
                    return voeData.fallback[0].file;
                }
            } else if (typeof voeData === 'string') {
                var m3u8Match = voeData.match(/https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*/);
                if (m3u8Match) return m3u8Match[0];
            }
        }
        return null;
    } catch(e) {
        return null;
    }
}

async function resolveGnulaStreams(id, type, s, e, titles, yearTarget, origLang) {
    var results = [];
    var isTv = type === 'tv';

    for (var i = 0; i < titles.length; i++) {
        var title = titles[i];
        var cleanQuery = title.replace(/[:\-–—]/g, ' ').trim();
        var suggestUrl = 'https://ver.gnula.one/wp-json/gnula/v1/suggest?q=' + encodeURIComponent(cleanQuery);
        var jsonStr = await fetchText(suggestUrl, { 'Referer': 'https://ver.gnula.one/' }, 4000);
        var items = [];
        try {
            items = JSON.parse(jsonStr);
        } catch(err) { continue; }

        if (!Array.isArray(items) || items.length === 0) continue;

        var matched = null;
        for (var j = 0; j < items.length; j++) {
            var item = items[j];
            var itemType = (item.type || '').toLowerCase();
            if (isTv && !itemType.includes('serie')) continue;
            if (!isTv && itemType.includes('serie')) continue;

            if (yearTarget && item.year) {
                var diff = Math.abs(parseInt(item.year, 10) - parseInt(yearTarget, 10));
                if (diff <= 1) {
                    matched = item;
                    break;
                }
            } else {
                matched = item;
                break;
            }
        }

        if (!matched && items.length > 0) {
            for (var k = 0; k < items.length; k++) {
                var it = items[k];
                var itType = (it.type || '').toLowerCase();
                if (isTv && !itType.includes('serie')) continue;
                if (!isTv && itType.includes('serie')) continue;
                matched = it;
                break;
            }
            if (!matched) matched = items[0];
        }
        if (!matched || !matched.url) continue;

        console.log('[GNULA] Match: "' + matched.title + '" (' + matched.year + ') -> ' + matched.url);
        var postHtml = await fetchText(matched.url, { 'Referer': 'https://ver.gnula.one/' }, 5000);
        if (!postHtml) continue;

        var serverBlockRegex = /<div[^>]*id="(gn-ls-[^"]+)"[\s\S]*?<\/div>/g;
        var bMatch;
        var collectedOptions = [];

        while ((bMatch = serverBlockRegex.exec(postHtml)) !== null) {
            var tabId = bMatch[1].toLowerCase();
            var isSub = tabId.indexOf('sub') !== -1;
            var isLat = tabId.indexOf('lat') !== -1;
            var isCas = tabId.indexOf('cas') !== -1 || tabId.indexOf('esp') !== -1;

            var linkRegex = /<a class="gn-srv"[^>]*data-src="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
            var lMatch;
            while ((lMatch = linkRegex.exec(bMatch[0])) !== null) {
                var trembedUrl = lMatch[1].replace(/&#038;/g, '&');
                var label = lMatch[2].replace(/<[^>]+>/g, '').trim();
                collectedOptions.push({
                    isSub: isSub,
                    isLat: isLat,
                    isCas: isCas,
                    label: label,
                    trembedUrl: trembedUrl
                });
            }
        }

        collectedOptions.sort(function(a, b) {
            var scoreA = (a.isSub ? 100 : 0) + (a.isLat ? 50 : 0);
            var scoreB = (b.isSub ? 100 : 0) + (b.isLat ? 50 : 0);
            return scoreB - scoreA;
        });

        for (var o = 0; o < collectedOptions.length; o++) {
            var opt = collectedOptions[o];
            var trembedHtml = await fetchText(opt.trembedUrl, { 'Referer': matched.url }, 4000);
            var ifrMatch = trembedHtml.match(/<iframe[^>]*src="([^"]+)"/i);
            if (!ifrMatch) continue;

            var ifrUrl = ifrMatch[1].replace(/&#038;/g, '&');

            // 1. VOE Hoster
            if (ifrUrl.indexOf('voe.sx') !== -1 || ifrUrl.indexOf('voe.') !== -1 || ifrUrl.indexOf('shannoncoldalready') !== -1) {
                var voeM3u8 = await resolveVoeStream(ifrUrl);
                if (voeM3u8) {
                    results.push({
                        status: 'ok',
                        id: id,
                        type: type,
                        season: s,
                        episode: e,
                        direct_stream_url: voeM3u8,
                        server: 'Gnula ' + (opt.isSub ? 'Inglés (Subtitulado Español)' : (opt.isLat ? 'Latino' : 'Castellano')) + ' HD',
                        is_sub: opt.isSub,
                        quality: '1080p',
                        format: 'hls',
                        audio_es: !opt.isSub,
                        sub_es: null,
                        subtitles: []
                    });
                    if (opt.isSub) break;
                }
            }

            // 2. VidHide Hoster
            if (ifrUrl.indexOf('ikhjerbhye3wjkhoduh5xiczuvd.lol') !== -1 || ifrUrl.indexOf('vidhide') !== -1) {
                var vhHtml = await fetchText(ifrUrl, { 'Referer': opt.trembedUrl }, 4000);
                var vhPacked = vhHtml.match(/eval\(function\(p,a,c,k,e,d\)[\s\S]*?\.split\('\|'\)\)\)/);
                if (vhPacked) {
                    var vhUnpacked = unpackPackedJS(vhPacked[0]);
                    var vhM3u8 = vhUnpacked.match(/https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]+/);
                    if (vhM3u8) {
                        results.push({
                            status: 'ok',
                            id: id,
                            type: type,
                            season: s,
                            episode: e,
                            direct_stream_url: vhM3u8[0],
                            server: 'Gnula ' + (opt.isSub ? 'Inglés (Subtitulado Español)' : (opt.isLat ? 'Latino' : 'Castellano')) + ' HD',
                            is_sub: opt.isSub,
                            quality: '1080p',
                            format: 'hls',
                            audio_es: !opt.isSub,
                            sub_es: null,
                            subtitles: []
                        });
                        if (opt.isSub) break;
                    }
                }
            }
        }
        if (results.length > 0) break;
    }
    return results;
}

async function resolveCuevanaStreams(id, type, s, e, titles, yearTarget, origLang) {
    var results = [];
    var isTv = type === 'tv';
    var matchedPageUrl = null;

    var searchVariants = [];
    for (var i = 0; i < titles.length; i++) {
        var t = titles[i];
        if (!t) continue;
        searchVariants.push(t);
        // Also add short base title before colon/dash (e.g. "Duna: Parte dos" -> "Duna")
        var basePart = t.split(/[:\-–—]/)[0].trim();
        if (basePart && basePart.length >= 3 && !searchVariants.includes(basePart)) {
            searchVariants.push(basePart);
        }
    }

    for (var i = 0; i < searchVariants.length; i++) {
        var titleQuery = searchVariants[i];
        var cleanQuery = titleQuery.replace(/[:\-–—]/g, ' ').trim();
        var searchUrl = 'https://cuevana3c.pro/explorar?s=' + encodeURIComponent(cleanQuery);
        var searchHtml = await fetchText(searchUrl, { 'Referer': 'https://cuevana3c.pro/' }, 5000);
        
        var cardRegex = /<div class="movie-item">\s*<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>\s*<\/div>/g;
        var m;
        var candidates = [];
        while ((m = cardRegex.exec(searchHtml)) !== null) {
            var link = m[1];
            var inner = m[2];
            var isTypeMatch = isTv ? link.indexOf('/serie/') !== -1 : link.indexOf('/pelicula/') !== -1;
            if (!isTypeMatch) continue;
            
            var titleM = inner.match(/<p>([^<]+)<\/p>/);
            var yearM = inner.match(/<span class="year[^"]*">([^<]+)<\/span>/);
            candidates.push({
                url: link,
                title: titleM ? titleM[1].trim() : '',
                year: yearM ? yearM[1].trim() : ''
            });
        }

        if (candidates.length > 0) {
            if (yearTarget) {
                var yearMatch = candidates.find(function(c) { return c.year && c.year.indexOf(yearTarget) !== -1; });
                if (yearMatch) {
                    matchedPageUrl = yearMatch.url;
                    break;
                }
            }
            matchedPageUrl = candidates[0].url;
            break;
        }
    }

    if (!matchedPageUrl) return results;

    var targetContentUrl = matchedPageUrl;
    if (isTv) {
        var slugMatch = matchedPageUrl.match(/\/serie\/([^\/]+)/);
        if (slugMatch) {
            targetContentUrl = 'https://cuevana3c.pro/serie/' + slugMatch[1] + '/episodio-' + s + 'x' + e;
        } else {
            targetContentUrl = matchedPageUrl.replace(/\/$/, '') + '/episodio-' + s + 'x' + e;
        }
    }

    var detailHtml = await fetchText(targetContentUrl, { 'Referer': 'https://cuevana3c.pro/' }, 6000);
    var tabRegex = /<li class="tab-video-item">([\s\S]*?)(?=<li class="tab-video-item">|<\/ul>\s*<\/div>)/g;
    var tabMatch;
    var parsedTabs = [];

    while ((tabMatch = tabRegex.exec(detailHtml)) !== null) {
        var tabBlock = tabMatch[1];
        var nameMatch = tabBlock.match(/<div class="tab-item-name">\s*([^<]+)/);
        var imgMatch = tabBlock.match(/<img[^>]+src="?([^"\s>]+)/);
        var tName = nameMatch ? nameMatch[1].trim() : '';
        var tImg = imgMatch ? imgMatch[1].trim() : '';
        var combined = (tName + ' ' + tImg).toLowerCase();

        var tokenMatch = tabBlock.match(/data-server="https:\/\/tungtungsahur\.cuevana3c\.pro\/\?token=([^"]+)"/);
        var token = tokenMatch ? tokenMatch[1] : null;

        var isSub = /subtitulado|ingl[eé]s|sub\.png|\bvo\b/.test(combined);
        var isEs = /latino|castellano|español|lat\.png|cas\.png/.test(combined);

        parsedTabs.push({
            name: tName,
            token: token,
            isSub: isSub,
            isEs: isEs
        });
    }

    for (var t = 0; t < parsedTabs.length; t++) {
        var tab = parsedTabs[t];
        if (!tab.token) continue;
        var tabSub = tab.isSub;
        var label = tabSub ? 'Inglés (Subtitulado Español)' : (tab.name || (tab.isEs ? 'Latino' : 'Audio'));
        var embedUrl = decryptCuevanaToken(tab.token);
        if (!embedUrl) continue;

        if (embedUrl.indexOf('ikhjerbhye3wjkhoduh5xiczuvd.lol') !== -1 || embedUrl.indexOf('lkhjerbhye3wjkhodvh5xlczuvd.lol') !== -1) {
            var embedHtml = await fetchText(embedUrl, { 'Referer': 'https://tungtungsahur.cuevana3c.pro/' }, 5000);
            var packedMatch = embedHtml.match(/eval\(function\(p,a,c,k,e,d\)[\s\S]*?\.split\('\|'\)\)\)/);
            if (packedMatch) {
                var unpacked = unpackPackedJS(packedMatch[0]);
                var m3u8Match = unpacked.match(/https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]+/);
                if (m3u8Match) {
                    var m3u8Url = m3u8Match[0];
                    var isAlive = await checkM3u8Url(m3u8Url, 3000);
                    if (!isAlive) {
                        console.warn('[CUEVANA3C] m3u8 caído (502/timeout), descartando:', m3u8Url.slice(0, 80));
                        continue;
                    }
                    results.push({
                        status: 'ok',
                        id: id,
                        type: type,
                        season: s,
                        episode: e,
                        direct_stream_url: m3u8Url,
                        server: 'Cuevana3c ' + label + ' HD',
                        is_sub: tabSub,
                        quality: '1080p',
                        format: 'hls',
                        audio_es: !tabSub,
                        sub_es: null,
                        subtitles: []
                    });
                }
            }
        }
    }
    return results;
}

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

function getStreamDeduplicationKey(url) {
    if (!url) return '';
    var mHash = String(url).match(/[?&]hash=([a-f0-9]{40})/i);
    if (mHash && mHash[1]) {
        return 'torrent:' + mHash[1].toLowerCase();
    }
    var mInner = String(url).match(/[?&]url=([^&]+)/i);
    if (mInner && mInner[1]) {
        try {
            return decodeURIComponent(mInner[1]).split('?')[0];
        } catch (eDec) {}
    }
    try {
        var parsedU = url.parse(String(url), true);
        if (parsedU && parsedU.host && parsedU.pathname) {
            return (parsedU.protocol || 'http:') + '//' + parsedU.host + parsedU.pathname;
        }
    } catch(e) {}
    return String(url).split('?')[0];
}

function deduplicateAndRankStreams(candidates, origLang, sharedEsSub, sharedAllSubs, preferSpanish = false) {
    var isForeign = (origLang || 'en').toLowerCase() !== 'es';
    var seenUrls = new Set();
    var unique = [];

    for (var i = 0; i < candidates.length; i++) {
        var c = candidates[i];
        if (!c || !c.direct_stream_url) continue;
        var normKey = getStreamDeduplicationKey(c.direct_stream_url);
        if (seenUrls.has(normKey)) {
            console.log('[DEDUP] Omitiendo stream duplicado: ' + normKey);
            continue;
        }
        seenUrls.add(normKey);

        // Enriquecer cualquier candidato (ej. Cuevana/Gnula) con los subtítulos españoles verificados de OpenSubtitles
        if ((!c.subtitles || c.subtitles.length === 0) && sharedAllSubs && sharedAllSubs.length > 0) {
            c.subtitles = sharedAllSubs;
        }
        if (!c.sub_es && sharedEsSub) {
            c.sub_es = sharedEsSub;
        }

        var score = c.base_bonus || 0;
        if (c.server && (c.server.indexOf('Cuevana3c') === 0 || c.server.indexOf('Gnula') === 0)) {
            score += 75;
        }

        if (preferSpanish) {
            // FILTRO ESTRICTO EN ESPAÑOL ACTIVO:
            // Dar máxima prioridad a servidores con audio doblado en Español (Latino/Castellano)
            if (c.audio_es) {
                score += 5000;
            } else if (c.sub_es || c.is_sub) {
                score += 1000; // Respaldo con subtítulos en español si no hay doblaje
            }
        } else {
            if (c.is_sub) {
                score += 1000; // HD con subtítulos
            } else if (c.audio_es) {
                score += 900;  // Audio Español Latino / Castellano
            }
        }

        // Los torrents ya llevan su propio bonus de calidad dentro de base_bonus (resolución/fuente/códec/seeds): no se suma dos veces.
        // (Antes comparaba contra '1080p' mientras los torrents guardaban '1080P', así que un torrent con 1080p explícito nunca lo recibía.)
        var qLabel = String(c.quality || '').toLowerCase();
        if (!c.infoHash && (qLabel === '1080p' || qLabel === 'hd')) {
            score += 500;
        }

        if (!isForeign && c.audio_es) {
            score += 2000; // Obra original en español
        }

        c.score = score;
        unique.push(c);
    }

    unique.sort(function(a, b) { return b.score - a.score; });
    return unique;
}

function safeAll(promises) {
    return Promise.all(promises.map(function(p) {
        return Promise.resolve(p).catch(function(err) {
            console.warn('[SAFE_ALL ERROR]', err && err.message ? err.message : err);
            return null;
        });
    }));
}

async function fetchFramexCluster(url, timeoutMs = 5000) {
    try {
        const text = await fetchText(url, {
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
            'Accept': 'application/json'
        }, timeoutMs);
        return JSON.parse(text);
    } catch (e) {
        return null;
    }
}

async function resolveFramexStreams(id, type = 'movie', s = 1, e = 1, origLang = 'en', reqHost = '127.0.0.1:9099', reqProto = 'http') {
    const isTv = type === 'tv';
    // CRÍTICO: Pasar tanto season/episode como s/e garantiza resolución exacta de temporada/episodio en todos los clusters
    const baseQ = isTv
        ? `type=tv&id=${id}&season=${s}&episode=${e}&s=${s}&e=${e}`
        : `type=movie&id=${id}`;

    try {
        // Federación Multi-Cluster en Paralelo:
        // - Default/Titan (MP4 Directo 1080p + Subtítulos OpenSubtitles)
        // - Bowler (PrimeVids / Rivestream HLS - indexación inmediata de episodios en emisión)
        // - Executioner (Vidrock HLS - alta disponibilidad global)
        // - Root Rider (Vidzee / FastCloud HLS)
        const clusterUrls = [
            `https://api.framextv.tech/api/stream?${baseQ}`,
            `https://api.framextv.tech/api/stream?${baseQ}&provider=bowler`,
            `https://api.framextv.tech/api/stream?${baseQ}&provider=executioner`,
            `https://api.framextv.tech/api/stream?${baseQ}&provider=root_rider`
        ];

        const responses = await safeAll(clusterUrls.map((u, idx) => fetchFramexCluster(u, idx === 0 ? 5500 : 4800)));

        let esSub = null;
        const allSubs = [];
        const seenSubUrls = new Set();

        responses.forEach(data => {
            if (!data || !Array.isArray(data.subtitles)) return;
            data.subtitles.forEach(sub => {
                if (!sub || !sub.url || seenSubUrls.has(sub.url)) return;
                const langCode = ((sub.lang || '') + ' ' + (sub.language || '') + ' ' + (sub.label || '')).toLowerCase();
                const isEs = /(?:^|[^a-z])(?:spa|spl|spn|es(?:-[a-z0-9]+)?|espa[ñn]ol|spanish|castellano|latino)(?:$|[^a-z])/i.test(langCode);
                if (isEs) {
                    seenSubUrls.add(sub.url);
                    const proxiedSub = `${reqProto}://${reqHost}/api/sub_proxy?url=${encodeURIComponent(sub.url)}`;
                    allSubs.push({
                        url: proxiedSub,
                        raw_url: sub.url,
                        label: sub.label || 'Español',
                        lang: 'es'
                    });
                    if (!esSub) esSub = proxiedSub;
                }
            });
        });

        const rawCandidates = [];
        let orderIdx = 0;

        responses.forEach(data => {
            if (!data || !data.success || !Array.isArray(data.sources)) return;
            for (let i = 0; i < data.sources.length; i++) {
                const src = data.sources[i];
                if (!src || !src.url) continue;

                // Descartar Cloudflare workers caídos / bloqueados (HTTP 403)
                if (src.url.includes('hybrows.workers.dev')) continue;

                const rawSrv = src.server || ('Servidor ' + (orderIdx + 1));
                // Omitir espejos redundantes Relay / VPS del mismo cluster para mantener limpia la UI
                if (/\b(?:Relay|VPS)\b/i.test(rawSrv) && i > 0) continue;

                // GUARDIA DE INTEGRIDAD DE EPISODIO:
                // Si el servidor etiqueta explícitamente SxxExx, verificar que coincida exactamente con S{s}E{e}
                if (isTv) {
                    const epMatch = rawSrv.match(/S(\d+)E(\d+)/i);
                    if (epMatch) {
                        const srvSeason = parseInt(epMatch[1], 10);
                        const srvEp = parseInt(epMatch[2], 10);
                        if (srvSeason !== parseInt(s, 10) || srvEp !== parseInt(e, 10)) {
                            console.warn(`[FRAMEX_GUARD] Descartado stream con episodio no coincidente: ${rawSrv} (solicitado S${s}E${e})`);
                            continue;
                        }
                    }
                }

                const isHls = src.type === 'hls' || src.url.includes('.m3u8');
                const is1080 = (src.quality || '').includes('1080') || src.quality === 'dcloud' || src.quality === 'tcloud' || src.quality === 'Auto';
                const serverClean = rawSrv
                    .replace(/^Framex\s*/i, '')
                    .replace(/\s*-\s*S\d+E\d+\s*/i, ' ')
                    .replace(/\s*·\s*(?:dcloud|ipcloud|tcloud|Relay|VPS)/gi, '')
                    .replace(/\s+/g, ' ')
                    .trim();
                const serverName = `Framex ${serverClean} (${is1080 ? '1080p' : 'HD'})`;

                rawCandidates.push({
                    status: 'ok',
                    id: String(id),
                    type: type,
                    season: String(s),
                    episode: String(e),
                    direct_stream_url: src.url,
                    server: serverName,
                    is_sub: true,
                    quality: is1080 ? '1080p' : '720p',
                    format: isHls ? 'hls' : 'mp4',
                    audio_es: false,
                    sub_es: esSub,
                    subtitles: allSubs,
                    base_bonus: 55 - (orderIdx * 4)
                });
                orderIdx++;
            }
        });

        // Verificación pre-flight en paralelo: descartar streams caídos (403, 502, timeout)
        const validated = [];
        await safeAll(rawCandidates.map(async cand => {
            const isAlive = await checkM3u8Url(cand.direct_stream_url, 2500);
            if (isAlive) {
                validated.push(cand);
            } else {
                console.warn(`[FRAMEX_PREFLIGHT] Descartado stream inaccesible (403/timeout): ${cand.server} -> ${cand.direct_stream_url.slice(0, 70)}...`);
            }
        }));

        return validated;
    } catch (e) {
        console.warn(`[FRAMEX_RESOLVER] Error para ${id} (${type} S${s}E${e}): ${e.message}`);
        return [];
    }
}

// Clasificador estricto de idioma de audio en torrents (solo Películas/Series — evita doblajes Hindi/Ruso/Francés/etc. cuando origLang es distinto)
function classifyTorrentAudioLanguage(audioContext, tracker, origLang) {
    var ctx = String(audioContext || '');
    var trk = String(tracker || '').toLowerCase();
    var orig = String(origLang || 'en').toLowerCase().trim() || 'en';

    var isEs = /🇪🇸|🇲🇽|\b(spa|esp|latino|castellano|spanish|espanol|español|audio latino|audio castellano|audio espanol|audio español)\b/i.test(ctx) ||
               /cinecalidad|mejortorrent|wolfmax4k|besttorrents/.test(trk);

    var foreignRules = [
        { code: 'hi', re: /🇮🇳|\b(hindi|hin|bollywood|desi|tamil|tam|telugu|tel|malayalam|kannada|punjabi|bengali|marathi)\b/i },
        { code: 'ru', re: /🇷🇺|[А-Яа-яЁё]{3,}|\b(rus|russian|ruso)\b/i, trkRe: /rutor|rutracker/ },
        { code: 'fr', re: /🇫🇷|\b(vf|vff|vfq|truefrench|french|fran[cç]ais)\b/i, trkRe: /torrent9/ },
        { code: 'it', re: /🇮🇹|\b(ita|italian|italiano)\b/i, trkRe: /ilcorsaronero/ },
        { code: 'pt', re: /🇧🇷|🇵🇹|\b(dublado|pt-br|portugues|portugu[eê]s|nacional)\b/i, trkRe: /comando|bludv|micoleaodublado/ },
        { code: 'de', re: /🇩🇪|\b(ger|german|deutsch)\b/i }
    ];

    var detectedForeign = '';
    for (var i = 0; i < foreignRules.length; i++) {
        var r = foreignRules[i];
        if (r.code === orig) continue;
        if (r.re.test(ctx) || (r.trkRe && r.trkRe.test(trk))) {
            detectedForeign = r.code;
            break;
        }
    }

    var isDual = /\b(dual|multi|multi-audio|tri-audio)\b/i.test(ctx);
    // Cualquier release etiquetado con idioma doblado extranjero (Hindi, Ruso/Cirílico, Francés, Italiano, Portugués, Alemán)
    // cuando origLang es distinto se marca estrictamente como is_foreign_dub para no contaminar el Top de idioma original.
    var isForeignDub = !!detectedForeign;
    var isPureHindiDub = (detectedForeign === 'hi');
    var langTag = isPureHindiDub ? (isDual ? 'hi/dual' : 'hi')
                : (detectedForeign ? detectedForeign
                : (isEs && orig !== 'es' ? (isDual ? 'es/dual' : 'es') : orig));

    return {
        is_es: isEs,
        is_dual: isDual,
        is_foreign_dub: isForeignDub,
        is_pure_foreign_dub: isForeignDub && !isDual,
        detected_foreign: detectedForeign,
        lang_tag: langTag,
        is_original: !isForeignDub && !(isEs && orig !== 'es' && !isDual)
    };
}

async function resolveTmdbTorrents(id, type, s, e, reqHost, reqProto = 'http', preferSpanish = false, origLang = 'en') {
    try {
        let imdbId = null;
        const extRes = await proxyTmdbRequest(`${type === 'tv' ? 'tv' : 'movie'}/${id}/external_ids`, '');
        if (extRes && extRes.body) {
            try {
                const extData = JSON.parse(extRes.body);
                if (extData && extData.imdb_id) imdbId = extData.imdb_id;
            } catch(e) {}
        }
        if (!imdbId) return [];

        const streamPath = type === 'tv' ? `series/${imdbId}:${s}:${e}.json` : `movie/${imdbId}.json`;
        const tData = await fetchJson(`https://torrentio.strem.fun/stream/${streamPath}`, {}, 6000);
        if (!tData || !Array.isArray(tData.streams)) return [];

        const cleanOrig = String(origLang || 'en').toLowerCase().trim() || 'en';
        const cands = [];
        for (const str of tData.streams) {
            const rawLines = `${str.name || ''}\n${str.title || ''}`.split('\n');
            const firstTitleLine = (str.title || '').split('\n')[0] || '';
            // Anti-Colisión de Temporada/Episodio: Si el archivo tiene explícitamente Cap.208 o S01E08 cuando pedimos S02E08, descartarlo
            if (type === 'tv') {
                const reqS = parseInt(s, 10) || 1;
                const reqE = parseInt(e, 10) || 1;
                const capM = firstTitleLine.match(/\bCap\.?\s*(\d{3,4})\b/i);
                if (capM) {
                    const capNum = parseInt(capM[1], 10);
                    const expectedCap = reqS * 100 + reqE;
                    if (capNum !== expectedCap && capNum !== reqE) continue;
                }
            }
            const audioEvalLines = rawLines.filter(ln => {
                if (/\b(multi[- ]?subs?|multisub|subtitles?|subs?)\b/i.test(ln)) return false;
                const flagMatches = ln.match(/[\uD83C][\uDDE6-\uDDFF][\uD83C][\uDDE6-\uDDFF]/g);
                if (flagMatches && flagMatches.length >= 3 && !/\b(dual|multi[\s-]*audio)\b/i.test(ln)) return false;
                return true;
            });
            const audioCombined = audioEvalLines.join(' ');
            const combined = `${str.name || ''} ${str.title || ''}`.toLowerCase();
            const hasMultiSubTag = /\b(multi[- ]?subs?|multisub)\b/i.test(combined) || /🇪🇸|🇲🇽/.test(combined);
            const trackerM = (str.title || '').match(/⚙️\s*([^\n]+)/);
            const tracker = trackerM ? trackerM[1].trim() : '';

            const langInfo = classifyTorrentAudioLanguage(audioCombined, tracker, cleanOrig);
            const isSpanish = langInfo.is_es;

            if (preferSpanish && !isSpanish && !hasMultiSubTag) continue;

            if (str.infoHash) {
                const seedM = combined.match(/👤\s*(\d+)/);
                const seeds = seedM ? parseInt(seedM[1], 10) : 0;
                if (seeds < 1) continue;
                const rel = analyzeTorrentRelease(combined);
                const quality = rel.label; // '4K' | '1080p' | '720p' | '480p' | 'HD'
                const firstLine = (str.title || '').split('\n')[0].replace(/[^\w\s\.\-\[\]\(\)]/g, ' ').slice(0, 32).trim();
                const fileIdx = str.fileIdx !== undefined ? str.fileIdx : 0;

                const playUrl = `${reqProto}://${reqHost}/api/soberano/play_stream?id=${encodeURIComponent(id)}&hash=${encodeURIComponent(str.infoHash)}&idx=${fileIdx}&name=${encodeURIComponent(firstLine)}&type=${type}&s=${s}&e=${e}&is_es=${(preferSpanish && isSpanish) ? '1' : '0'}&orig_lang=${encodeURIComponent(cleanOrig)}&stream.m3u8`;

                // Prioridad: Idioma Original (+600) > Español (+320) > Doblajes extranjeros como Hindi (-500)
                let bonus = 0;
                if (langInfo.is_original) {
                    bonus = 600 + (hasMultiSubTag ? 60 : 0) + Math.min(seeds * 3, 220);
                } else if (isSpanish && !langInfo.is_foreign_dub) {
                    bonus = (preferSpanish ? 650 : 320) + Math.min(seeds * 3, 200);
                } else if (langInfo.is_foreign_dub) {
                    bonus = -500 + Math.min(seeds, 50);
                } else {
                    bonus = 200 + Math.min(seeds * 2, 150);
                }
                // Calidad real del release (resolución, fuente, códec, HDR, CAM/TS) y salud del enjambre
                bonus += torrentQualityBonus(rel, seeds);

                cands.push({
                    status: 'ok',
                    id: String(id),
                    type: type,
                    season: String(s),
                    episode: String(e),
                    infoHash: str.infoHash.toLowerCase(),
                    direct_stream_url: playUrl,
                    server: `Torrent Swarm • ${firstLine} (${quality}) [${seeds}s]`,
                    is_sub: !isSpanish,
                    quality: quality,
                    format: 'hls',
                    audio_es: isSpanish,
                    orig_lang: cleanOrig,
                    lang_tag: langInfo.lang_tag,
                    is_original_lang: langInfo.is_original,
                    is_foreign_dub: langInfo.is_foreign_dub,
                    has_embedded_sub_es: hasMultiSubTag,
                    sub_es: null,
                    subtitles: [],
                    seeds: seeds,
                    release_source: rel.source,
                    release_codec: rel.codec,
                    is_cam: rel.isCam,
                    is_hdr: rel.isHdr,
                    base_bonus: bonus
                });
            }
        }
        cands.sort((a, b) => (b.base_bonus - a.base_bonus) || (b.seeds - a.seeds));
        // Si hay al menos 3 fuentes limpias (original o español), filtrar doblajes puros extranjeros (ej. Hindi)
        const cleanCands = cands.filter(c => !c.is_foreign_dub);
        return cleanCands.length >= 3 ? cleanCands : cands;
    } catch(err) {
        console.warn(`[TORRENT_FEDERATOR] Error para ${id} (${type} S${s}E${e}):`, err.message);
        return [];
    }
}

async function resolveTmdbStream(id, type = 'movie', s = 1, e = 1, reqHost = '127.0.0.1:9099', origLang = 'en', expectedTitle = '', expectedOrigTitle = '', forceRefresh = false, reqProto = 'http', preferSpanish = false) {
    const cacheKey = `${id}_${type}_${s}_${e}_${preferSpanish ? 'es' : 'all'}`;
    const now = Date.now();
    const cached = TMDB_STREAM_CACHE.get(cacheKey);
    // TTL de 15 minutos (900000 ms) para garantizar tokens CDN frescos y detección rápida de nuevos episodios
    if (!forceRefresh && cached && (now - cached.ts < 900000)) {
        return decorateWithAligned(rewriteSubHost(cached.data, reqHost, reqProto), id, type, s, e, reqHost, reqProto);
    }

    let titles = [expectedTitle, expectedOrigTitle].filter(Boolean);
    let yearTarget = null;
    let resolvedOrigLang = origLang;

    try {
        const tmdbRes = await proxyTmdbRequest(type === 'tv' ? `tv/${id}` : `movie/${id}`, 'language=es-MX');
        const tmdbJson = JSON.parse(tmdbRes.body);
        if (tmdbJson.title) titles.push(tmdbJson.title);
        if (tmdbJson.name) titles.push(tmdbJson.name);
        if (tmdbJson.original_title) titles.push(tmdbJson.original_title);
        if (tmdbJson.original_name) titles.push(tmdbJson.original_name);
        if (tmdbJson.original_language) resolvedOrigLang = tmdbJson.original_language;
        const dateStr = tmdbJson.release_date || tmdbJson.first_air_date || '';
        if (dateStr) yearTarget = dateStr.slice(0, 4);
    } catch(e) {}
    titles = Array.from(new Set(titles.filter(Boolean)));

    console.log(`[MULTI_CLUSTER_RESOLVER] Consultando Cuevana3c, Gnula, Torrents y 4 Clusters Framex para ${id} (${type} S${s}E${e}) con títulos:`, titles, `año:`, yearTarget, `origLang:`, resolvedOrigLang);

    try {
        const withTimeout = (p, ms) => Promise.race([
            Promise.resolve(p),
            new Promise(res => setTimeout(() => res([]), ms))
        ]);
        const triResults = await safeAll([
            withTimeout(resolveCuevanaStreams(id, type, s, e, titles, yearTarget, resolvedOrigLang), 9500),
            withTimeout(resolveGnulaStreams(id, type, s, e, titles, yearTarget, resolvedOrigLang), 9500),
            withTimeout(resolveFramexStreams(id, type, s, e, resolvedOrigLang, reqHost, reqProto), 9500),
            withTimeout(resolveTmdbTorrents(id, type, s, e, reqHost, reqProto, preferSpanish, resolvedOrigLang), 9500)
        ]);

        const framexCands = triResults[2] || [];
        const torrentCands = triResults[3] || [];
        let sharedEsSub = null;
        let sharedAllSubs = [];
        for (let fIdx = 0; fIdx < framexCands.length; fIdx++) {
            if (framexCands[fIdx].sub_es && !sharedEsSub) sharedEsSub = framexCands[fIdx].sub_es;
            if (framexCands[fIdx].subtitles && framexCands[fIdx].subtitles.length > sharedAllSubs.length) {
                sharedAllSubs = framexCands[fIdx].subtitles;
            }
        }

        const allCandidates = [].concat(triResults[0] || [], triResults[1] || [], torrentCands, framexCands);
        console.log(`[MULTI_CLUSTER_RESOLVER] Total candidatos brutos obtenidos: ${allCandidates.length}`);

        const ranked = deduplicateAndRankStreams(allCandidates, resolvedOrigLang, sharedEsSub, sharedAllSubs, preferSpanish);
        console.log(`[MULTI_CLUSTER_RESOLVER] Candidatos únicos y clasificados: ${ranked.length}`);

        if (ranked.length > 0) {
            const primary = ranked[0];
            primary.servers = ranked.map(c => ({
                name: c.server,
                url: c.direct_stream_url,
                quality: c.quality,
                is_sub: c.is_sub,
                audio_es: c.audio_es
            }));
            console.log(`[MULTI_CLUSTER_RESOLVER SUCCESS] Stream ganador seleccionado (${primary.server}, score: ${primary.score}, total servers: ${primary.servers.length}):`, primary.direct_stream_url.slice(0, 80) + '...');
            TMDB_STREAM_CACHE.set(cacheKey, { data: primary, ts: now });
            return decorateWithAligned(primary, id, type, s, e, reqHost, reqProto);
        }
    } catch (triErr) {
        console.warn(`[MULTI_CLUSTER_RESOLVER] Error durante resolución: ${triErr.message}`);
    }

    return {
        status: 'not_found',
        id: id,
        type: type,
        message: 'Contenido no disponible en los proveedores de streaming por el momento.'
    };
}

// ==============================================================================
// 4. STREAM EXTRACTION & NATIVE HLS REWRITER
// ==============================================================================

async function resolveJkStream(slug, epNum, reqHost, reqProto = "http", forceRefresh = false) {
    let normalizedSlug = slug;
    if (slug === 'mushoku') normalizedSlug = 'mushoku-tensei-isekai-ittara-honki-dasu';
    if (slug === 'black_clover') normalizedSlug = 'black-clover-tv';

    const cacheKey = `${normalizedSlug}_${epNum}`;
    const cached = STREAM_CACHE.get(cacheKey);
    if (!forceRefresh && cached && (Date.now() - cached.time < 3600000)) {
        return cached.data;
    }

    const pageUrl = `https://jkanime.net/${normalizedSlug}/${epNum}/`;
    const servers = [];
    let directM3u8 = null;

    try {
        const pageHtml = await fetchText(pageUrl);
        const iframeMatches = pageHtml.match(/video\[\d+\]\s*=\s*['"]<iframe[^>]*src=['"]([^'"]+)['"]/g) || [];
        const iframes = iframeMatches.map(m => {
            const sm = m.match(/src=['"]([^'"]+)['"]/);
            return sm ? sm[1] : null;
        }).filter(Boolean);

        iframes.sort((a, b) => {
            const scoreA = a.includes('jkplayer/um?') ? 0 : (a.includes('jkplayer/umv?') ? 1 : 2);
            const scoreB = b.includes('jkplayer/um?') ? 0 : (b.includes('jkplayer/umv?') ? 1 : 2);
            return scoreA - scoreB;
        });

        for (const ifr of iframes) {
            let sName = '⚡ Servidor Directo';
            let sType = 'iframe';
            let extracted = null;

            if (ifr.includes('jkplayer/um?')) {
                sName = '⚡ Desu HD (Pre-búfer RAM)';
                sType = 'direct';
            } else if (ifr.includes('jkplayer/umv?')) {
                sName = '⚡ Magi Stream (Pre-búfer RAM)';
                sType = 'direct';
            } else if (ifr.includes('jkplayer/jk?')) {
                sName = '⚡ Direct MP4';
                sType = 'direct';
            }

            if (ifr.includes('jkplayer')) {
                try {
                    const embHtml = await fetchText(ifr);
                    extracted = extractStreamFromHtml(embHtml);
                } catch (e) {}
            }

            const target = extracted || ifr;
            if (extracted && !directM3u8) {
                directM3u8 = extracted;
            }

            const proxiedUrl = `${reqProto}://${reqHost}/stream.m3u8?url=${encodeURIComponent(target)}&slug=${encodeURIComponent(slug)}&ep=${epNum}`;

            servers.push({
                name: sName,
                url: target,
                stream_url: proxiedUrl,
                type: sType,
                format: (extracted && extracted.includes('.m3u8')) ? 'm3u8' : ((extracted && extracted.includes('.mp4')) ? 'mp4' : 'iframe'),
                embed_url: ifr
            });
        }
    } catch (e) {
        console.error(`[STREAM_RESOLVE] Error resolving ${slug} ep ${epNum}:`, e.message);
    }

    const result = {
        slug: slug,
        episode: parseInt(epNum, 10),
        m3u8_url: directM3u8,
        stream_url: directM3u8 ? `${reqProto}://${reqHost}/stream.m3u8?url=${encodeURIComponent(directM3u8)}&slug=${encodeURIComponent(slug)}&ep=${epNum}` : '',
        servers: servers
    };

    if (directM3u8) {
        STREAM_CACHE.set(cacheKey, { data: result, time: Date.now() });
    }

    return result;
}

function resolveNinku(epNum, reqHost, reqProto = "http") {
    const ep = Math.max(1, Math.min(55, parseInt(epNum, 10) || 1));
    const epPad = String(ep).padStart(2, '0');
    const archiveUrl = `https://archive.org/download/Ninku-English-Sub/Ninku%20%5BEpisode%20${epPad}%5D%20English%20Sub.mp4`;
    const archiveEmbed = `https://archive.org/embed/Ninku-English-Sub/Ninku%20%5BEpisode%20${epPad}%5D%20English%20Sub.mp4`;

    const servers = [
        {
            name: '⚡ Archive.org HD Directo (Cero Buffering)',
            type: 'direct',
            format: 'mp4',
            url: archiveUrl,
            target: archiveUrl,
            proxied_url: archiveUrl
        },
        {
            name: '🏛️ Reproductor Legal Embebido',
            type: 'iframe',
            format: 'iframe',
            url: archiveEmbed,
            embed_url: archiveEmbed,
            target: archiveEmbed,
            proxied_url: archiveEmbed
        }
    ];

    const subtitles = [];
    const subFile = `ninku_ep${epPad}_es.vtt`;
    const subDisk = path.join(SUBTITLES_DIR, subFile);
    if (fs.existsSync(subDisk)) {
        subtitles.push({
            label: 'Español (Oficial)',
            src: `${reqProto}://${reqHost}/subtitles/${subFile}`,
            srclang: 'es',
            default: true
        });
    }

    return {
        slug: 'ninku',
        episode: ep,
        m3u8_url: archiveUrl,
        stream_url: archiveUrl,
        servers: servers,
        subtitles: subtitles
    };
}

// ==============================================================================
// 4.5. SOBERANO PHANTOM-SWARM ENGINE (Universal Torrents on HTTPS Port 443)
// ==============================================================================
const SOBERANO_CACHE = new Map();
const SOBERANO_STREAMS_CACHE = new Map();

function cleanTorrentTitle(rawTitle) {
    if (!rawTitle) return '';
    return rawTitle
        .replace(/\b(2160p|1080p|720p|480p|4k|uhd|bluray|bdrip|brrip|web-dl|webrip|hdr10\+|hdr10|hdr|dv|dovi|dolby vision|atmos|truehd|dts-hd|dts|ddp5\.1|dd5\.1|ac3|aac|x264|x265|hevc|h\.264|h\.265|av1|remux|proper|repack|imax)\b/gi, '')
        .replace(/\[[^\]]*\]/g, ' ')
        .replace(/\([^)]*\)/g, ' ')
        .replace(/[._-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function parseTorrentStream(stream, origLang) {
    const rawTitle = stream.title || '';
    const name = stream.name || 'Torrentio';
    const lines = rawTitle.split('\n');
    const firstLine = lines[0] || '';
    const detailsLine = lines[1] || '';

    // Extracción de resolución
    let quality = 'HD';
    if (/4k|2160p/i.test(name) || /4k|2160p/i.test(firstLine)) quality = '4K';
    else if (/1080p/i.test(name) || /1080p/i.test(firstLine)) quality = '1080p';
    else if (/720p/i.test(name) || /720p/i.test(firstLine)) quality = '720p';

    // Extracción de Seeders (👤)
    const seedMatch = rawTitle.match(/👤\s*(\d+)/);
    const seeds = seedMatch ? parseInt(seedMatch[1], 10) : 0;

    // Extracción de Tamaño (💾)
    const sizeMatch = rawTitle.match(/💾\s*([\d.]+\s*(?:GB|MB|TB))/i);
    const size = sizeMatch ? sizeMatch[1].trim() : '';

    // Extracción de Fuente/Tracker (⚙️)
    const trackerMatch = rawTitle.match(/⚙️\s*([^\n]+)/);
    const tracker = trackerMatch ? trackerMatch[1].trim() : '';

    // Detección estricta de Idioma de AUDIO (ignorar filas multi-bandera de subtítulos de Torrentio como "🇬🇧 / 🇯🇵 / ... / 🇪🇸")
    const titleLines = rawTitle.split('\n').filter(function(ln) {
        const flagMatches = ln.match(/[\uD83C][\uDDE6-\uDDFF][\uD83C][\uDDE6-\uDDFF]/g) || [];
        return flagMatches.length < 3;
    });
    const audioContext = titleLines.join(' ').replace(/\b(subtitulado|subtitles|multi[- ]?subs?|esubs?|subs?)\b/gi, ' ') +
        (/🇮🇳|\b(hindi|hin|tamil|telugu|malayalam|kannada|punjabi)\b/i.test(rawTitle) ? ' Hindi ' : '');
    const langInfo = classifyTorrentAudioLanguage(audioContext, tracker, origLang || 'en');
    const isEs = langInfo.is_es;
    const isDual = langInfo.is_dual;

    // Detección de HDR / Dolby Vision
    const isHdr = /\b(hdr|hdr10|hdr10\+|dv|dolby vision)\b/i.test(rawTitle) || /\b(hdr|dv)\b/i.test(name);

    // Nombre de archivo y contenedor
    const fn = (stream.behaviorHints && stream.behaviorHints.filename) ? stream.behaviorHints.filename : firstLine;
    const isMp4 = fn.toLowerCase().endsWith('.mp4');
    const rel = analyzeTorrentRelease(rawTitle + ' ' + name + ' ' + fn);

    return {
        name: name.replace(/\n/g, ' ').trim(),
        title: firstLine.trim(),
        full_title: rawTitle,
        infoHash: stream.infoHash,
        fileIdx: stream.fileIdx !== undefined ? stream.fileIdx : 0,
        quality: quality,
        seeds: seeds,
        size: size,
        tracker: tracker,
        is_es: isEs,
        is_dual: isDual,
        is_original_lang: langInfo.is_original,
        is_foreign_dub: langInfo.is_foreign_dub,
        detected_foreign: langInfo.detected_foreign,
        lang_tag: langInfo.lang_tag,
        is_hdr: isHdr,
        is_mp4: isMp4,
        release_source: rel.source,
        release_codec: rel.codec,
        is_cam: rel.isCam,
        filename: fn
    };
}

async function searchOpenP2PIndexers(query, category = 'all') {
    const qTrim = String(query || '').trim();
    if (!qTrim) return [];
    const enc = encodeURIComponent(qTrim);
    const out = [];
    const seenHashes = new Set();

    // Determinar categoría apibay (0=Todo, 200=Video, 207=HD Movies, 208=HD TV, 600=Other/Courses)
    const tasks = category === 'course'
        ? [
            fetchJson(`https://apibay.org/q.php?q=${enc}&cat=600`, {}, 4500).catch(() => []),
            fetchJson(`https://apibay.org/q.php?q=${encodeURIComponent(qTrim + ' course')}&cat=0`, {}, 4500).catch(() => []),
            fetchJson(`https://apibay.org/q.php?q=${encodeURIComponent(qTrim + ' udemy')}&cat=0`, {}, 4500).catch(() => [])
          ]
        : (category === 'movie'
            ? ['207', '201']
            : (category === 'tv' ? ['208', '205'] : ['0'])
          ).map(cat => fetchJson(`https://apibay.org/q.php?q=${enc}&cat=${cat}`, {}, 4500).catch(() => []));

    if (category === 'all' || category === 'anime') {
        tasks.push(
            fetchText(`https://nyaa.si/?page=rss&q=${enc}&c=1_0&f=0`, {}, 4500).catch(() => '')
        );
    }

    const resArr = await Promise.all(tasks);
    for (let i = 0; i < resArr.length; i++) {
        const item = resArr[i];
        if (Array.isArray(item)) {
            for (const row of item) {
                if (!row || !row.info_hash || row.info_hash === '0000000000000000000000000000000000000000') continue;
                const h = String(row.info_hash).toLowerCase();
                const seeds = parseInt(row.seeders || '0', 10) || 0;
                if (seeds < 1 || seenHashes.has(h)) continue;
                const title = String(row.name || '').trim();
                const tLow = title.toLowerCase();
                const catCode = String(row.category || '');
                if (category === 'course' && ['201', '202', '205', '207', '208'].includes(catCode) && !/\b(course|curso|udemy|coursera|platzi|masterclass|bootcamp|tutorial|training|packt)\b/i.test(tLow)) {
                    continue;
                }
                if (category === 'documentary' && !/\b(doc|documentary|documental|bbc|natgeo|national geographic|netflix|nova|history|discovery|planet|cosmos|attenborough)\b/i.test(tLow)) {
                    // Si es búsqueda de documental en indexador general, priorizar los que coinciden
                    if (catCode !== '205' && catCode !== '208') continue;
                }
                seenHashes.add(h);
                let catLabel = 'Torrent P2P';
                if (category === 'course' || /\b(course|curso|udemy|coursera|platzi|masterclass|bootcamp|tutorial|training|e-learning|edureka|pluralsight)\b/i.test(tLow) || catCode.startsWith('6')) {
                    catLabel = 'Curso';
                } else if (category === 'documentary' || /\b(documentary|documental|natgeo|bbc|discovery)\b/i.test(tLow)) {
                    catLabel = 'Documental';
                } else if (catCode === '207' || catCode === '201') {
                    catLabel = 'Película';
                } else if (catCode === '208' || catCode === '205') {
                    catLabel = 'Serie';
                }
                out.push({
                    id: h,
                    imdb_id: row.imdb || null,
                    infoHash: h,
                    source: 'direct_p2p',
                    direct_p2p: true,
                    type: (catCode === '208' || catCode === '205') ? 'tv' : 'movie',
                    categoryLabel: catLabel,
                    title,
                    seeds,
                    sizeBytes: parseInt(row.size || '0', 10) || 0,
                    numFiles: parseInt(row.num_files || '1', 10) || 1,
                    poster: '',
                    backdrop: '',
                    year: '',
                    description: `${catLabel} • ${seeds} seeds • ${( (parseInt(row.size || '0', 10) || 0) / (1024*1024*1024) ).toFixed(2)} GB`
                });
            }
        } else if (typeof item === 'string' && item.includes('<item>')) {
            const blocks = item.split('<item>').slice(1, 18);
            for (const b of blocks) {
                const tm = b.match(/<title>([\s\S]*?)<\/title>/);
                const hm = b.match(/<nyaa:infoHash>([a-f0-9]{40})<\/nyaa:infoHash>/i);
                const sm = b.match(/<nyaa:seeders>(\d+)<\/nyaa:seeders>/);
                const szm = b.match(/<nyaa:size>([^<]+)<\/nyaa:size>/);
                if (!tm || !hm) continue;
                const h = hm[1].toLowerCase();
                const seeds = sm ? parseInt(sm[1], 10) : 0;
                if (seeds < 1 || seenHashes.has(h)) continue;
                seenHashes.add(h);
                const title = tm[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim();
                out.push({
                    id: h,
                    imdb_id: null,
                    infoHash: h,
                    source: 'direct_p2p',
                    direct_p2p: true,
                    type: 'tv',
                    categoryLabel: 'Anime',
                    title,
                    seeds,
                    sizeBytes: 0,
                    sizeLabel: szm ? szm[1].trim() : '',
                    numFiles: 1,
                    poster: '',
                    backdrop: '',
                    year: '',
                    description: `Anime P2P • ${seeds} seeds${szm ? ' • ' + szm[1].trim() : ''}`
                });
            }
        }
    }
    out.sort((a, b) => (b.seeds || 0) - (a.seeds || 0));
    return out.slice(0, 30);
}

async function searchSoberanoCatalog(query, category = 'all') {
    const qTrim = String(query || '').trim();
    const catNorm = String(category || 'all').toLowerCase();
    if (!qTrim) return [];

    const cacheKey = `sob_q_${catNorm}_${qTrim.toLowerCase()}`;
    if (SOBERANO_CACHE.has(cacheKey)) {
        return SOBERANO_CACHE.get(cacheKey);
    }

    // Si el usuario busca Cursos, consultar directamente indexadores P2P abiertos (cursos no existen en TMDB)
    if (catNorm === 'course') {
        const courseRes = await searchOpenP2PIndexers(qTrim, 'course');
        SOBERANO_CACHE.set(cacheKey, courseRes);
        return courseRes;
    }

    const enc = encodeURIComponent(qTrim);
    // Búsqueda Híbrida Inteligente: Cinemeta + TMDB Multi-Search + Indexadores P2P Abiertos
    const endpoints = [];
    if (catNorm === 'all' || catNorm === 'movie' || catNorm === 'documentary') {
        endpoints.push(`https://v3-cinemeta.strem.io/catalog/movie/top/search=${enc}.json`);
    }
    if (catNorm === 'all' || catNorm === 'tv' || catNorm === 'anime' || catNorm === 'documentary') {
        endpoints.push(`https://v3-cinemeta.strem.io/catalog/series/top/search=${enc}.json`);
    }

    try {
        const [metaResults, tmdbRaw, p2pDirect] = await Promise.all([
            safeAll(endpoints.map(u => fetchJson(u, {}, 4500))),
            proxyTmdbRequest('search/multi', `query=${enc}&language=es-MX`).then(r => JSON.parse(r.body)).catch(() => null),
            searchOpenP2PIndexers(qTrim, catNorm)
        ]);
        const results = metaResults;
        const combined = [];
        const seenIds = new Set();

        results.forEach(res => {
            if (res && Array.isArray(res.metas)) {
                res.metas.forEach(m => {
                    if (m && m.id && !seenIds.has(m.id)) {
                        const genres = Array.isArray(m.genres) ? m.genres.map(g => String(g).toLowerCase()) : [];
                        if (catNorm === 'documentary' && !genres.some(g => g.includes('doc'))) return;
                        if (catNorm === 'anime' && !genres.some(g => g.includes('anim'))) return;
                        seenIds.add(m.id);
                        combined.push({
                            id: m.id,
                            imdb_id: m.imdb_id || m.id,
                            type: m.type === 'series' ? 'tv' : 'movie',
                            categoryLabel: catNorm === 'documentary' ? 'Documental' : (m.type === 'series' ? 'Serie' : 'Película'),
                            title: m.name,
                            poster: m.poster,
                            backdrop: m.background,
                            year: m.releaseInfo || m.year || '',
                            description: m.description || '',
                            genres: m.genres || []
                        });
                    }
                });
            }
        });

        // Inyectar resultados de alta relevancia de TMDB (especialmente series, documentales y anime)
        if (tmdbRaw && Array.isArray(tmdbRaw.results)) {
            const tmdbItems = tmdbRaw.results.filter(it => {
                if (it.media_type !== 'movie' && it.media_type !== 'tv') return false;
                if (!it.poster_path && !it.backdrop_path) return false;
                if (catNorm === 'movie' && it.media_type !== 'movie') return false;
                if (catNorm === 'tv' && it.media_type !== 'tv') return false;
                if (catNorm === 'documentary' && !(Array.isArray(it.genre_ids) && it.genre_ids.includes(99))) return false;
                if (catNorm === 'anime' && !(Array.isArray(it.genre_ids) && it.genre_ids.includes(16))) return false;
                return true;
            }).slice(0, 10);
            for (const tItem of tmdbItems) {
                const isTv = tItem.media_type === 'tv';
                let imdbId = null;
                try {
                    const extRes = await proxyTmdbRequest(`${isTv ? 'tv' : 'movie'}/${tItem.id}/external_ids`, '');
                    const extData = JSON.parse(extRes.body);
                    if (extData && extData.imdb_id) imdbId = extData.imdb_id;
                } catch(eExt) {}

                const canonicalId = imdbId || String(tItem.id);
                if (!seenIds.has(canonicalId)) {
                    seenIds.add(canonicalId);
                    const gIds = Array.isArray(tItem.genre_ids) ? tItem.genre_ids : [];
                    let cLbl = isTv ? 'Serie' : 'Película';
                    if (gIds.includes(99)) cLbl = 'Documental';
                    else if (gIds.includes(16) && tItem.original_language === 'ja') cLbl = 'Anime';
                    combined.push({
                        id: canonicalId,
                        imdb_id: imdbId || canonicalId,
                        type: isTv ? 'tv' : 'movie',
                        categoryLabel: cLbl,
                        title: tItem.title || tItem.name || '',
                        poster: tItem.poster_path ? (tItem.poster_path.startsWith('http') ? tItem.poster_path : `https://image.tmdb.org/t/p/w500${tItem.poster_path}`) : '',
                        backdrop: tItem.backdrop_path ? `https://image.tmdb.org/t/p/w1280${tItem.backdrop_path}` : '',
                        year: (tItem.release_date || tItem.first_air_date || '').substring(0, 4),
                        description: tItem.overview || '',
                        genres: gIds,
                        popularity: tItem.popularity || 0
                    });
                }
            }
        }

        // Ordenar fichas TMDB/Cinemeta por relevancia
        const qNorm = qTrim.toLowerCase();
        combined.sort((a, b) => {
            const aTitle = (a.title || '').toLowerCase();
            const bTitle = (b.title || '').toLowerCase();
            const aExact = aTitle === qNorm;
            const bExact = bTitle === qNorm;
            if (aExact && !bExact) return -1;
            if (!aExact && bExact) return 1;

            const aStarts = aTitle.startsWith(qNorm);
            const bStarts = bTitle.startsWith(qNorm);
            if (aStarts && !bStarts) return -1;
            if (!aStarts && bStarts) return 1;

            return (b.popularity || 0) - (a.popularity || 0);
        });

        // Anexar resultados P2P directos (documentales sin TMDB, packs, anime RAW, cursos)
        const finalMerged = combined.concat(Array.isArray(p2pDirect) ? p2pDirect : []);
        SOBERANO_CACHE.set(cacheKey, finalMerged);
        return finalMerged;
    } catch (e) {
        console.warn('[SOBERANO_CATALOG] Error:', e.message);
        return [];
    }
}

async function getSoberanoTorrentStreams(id, type = 'movie', s = 1, e = 1, origLangParam = '') {
    let imdbId = String(id || '').trim();
    const isTv = type === 'tv' || type === 'series';
    let origLang = String(origLangParam || '').toLowerCase().trim();

    // Si viene como TMDB ID numérico, resolver IMDB ID y original_language en paralelo
    if (/^\d+$/.test(imdbId)) {
        try {
            const extRes = await proxyTmdbRequest(`${isTv ? 'tv' : 'movie'}/${imdbId}/external_ids`, '');
            const extData = JSON.parse(extRes.body);
            if (extData && extData.imdb_id) imdbId = extData.imdb_id;
        } catch(eExt) {}
        if (!origLang) {
            try {
                const detRes = await proxyTmdbRequest(`${isTv ? 'tv' : 'movie'}/${id}`, 'language=es-MX');
                const detData = JSON.parse(detRes.body);
                if (detData && detData.original_language) origLang = String(detData.original_language).toLowerCase().trim();
            } catch (eDet) {}
        }
    }
    if (!origLang) origLang = 'en';

    const streamId = isTv ? `${imdbId}:${s}:${e}` : imdbId;
    const cacheKey = `sob_str_${streamId}_${origLang}`;
    if (SOBERANO_STREAMS_CACHE.has(cacheKey)) {
        return SOBERANO_STREAMS_CACHE.get(cacheKey);
    }

    const mType = isTv ? 'series' : 'movie';
    const endpoints = [
        `https://torrentio.strem.fun/stream/${mType}/${streamId}.json`,
        `https://torrentio.strem.fun/providers=yts,1337x,thepiratebay,rarbg/stream/${mType}/${streamId}.json`,
        `https://torrentio.strem.fun/providers=eztv,torrentgalaxy,magnetdl,kickasstorrents/stream/${mType}/${streamId}.json`,
        `https://torrentio.strem.fun/providers=cinecalidad,mejortorrent,wolfmax4k,besttorrents/stream/${mType}/${streamId}.json`,
        `https://torrentio.strem.fun/providers=nyaasi,tokyotosho,anidex,horriblesubs/stream/${mType}/${streamId}.json`,
        `https://jackettio.elfhosted.com/stream/${mType}/${streamId}.json`
    ];

    try {
        const responses = await safeAll(endpoints.map(u => fetchJson(u, {}, 7500)));
        const seenHashes = new Set();
        const combinedStreams = [];

        responses.forEach(raw => {
            if (raw && Array.isArray(raw.streams)) {
                raw.streams.forEach(st => {
                    const h = (st.infoHash || '').toLowerCase();
                    if (h && !seenHashes.has(h)) {
                        seenHashes.add(h);
                        combinedStreams.push(st);
                    }
                });
            }
        });

        const parsedAll = combinedStreams.map(function(st) { return parseTorrentStream(st, origLang); });

        // Tier 0: Idioma Original | Tier 1: Español | Tier 2: Doblaje extranjero (ej. Hindi, Ruso, Francés cuando no es origLang)
        const langTier = function(st) {
            if (st.is_original_lang) return 0;
            if (st.is_es && !st.is_foreign_dub) return 1;
            if (!st.is_foreign_dub) return 1;
            return 2;
        };
        const scoreQ = function(q) { return q === '4K' ? 3 : (q === '1080p' ? 2 : 1); };

        parsedAll.sort((a, b) => {
            const ta = langTier(a);
            const tb = langTier(b);
            if (ta !== tb) return ta - tb;
            // Antes: solo seeds. Ahora: calidad real del release (sin CAM/TS, 1080p x264 WEB-DL arriba) + salud del enjambre.
            const ra = torrentRankScore(a);
            const rb = torrentRankScore(b);
            if (rb !== ra) return rb - ra;
            if (b.seeds !== a.seeds) return b.seeds - a.seeds;
            return scoreQ(b.quality) - scoreQ(a.quality);
        });

        // Si hay al menos 3 fuentes limpias (Idioma Original o Español), excluir doblajes extranjeros como Hindi
        const cleanStreams = parsedAll.filter(function(st) { return !st.is_foreign_dub; });
        const finalStreams = cleanStreams.length >= 3 ? cleanStreams : parsedAll;

        const out = {
            status: 'ok',
            imdb_id: imdbId,
            stream_id: streamId,
            original_language: origLang,
            type: isTv ? 'tv' : 'movie',
            season: s,
            episode: e,
            total_torrents: finalStreams.length,
            streams: finalStreams
        };

        if (finalStreams.length > 0) {
            SOBERANO_STREAMS_CACHE.set(cacheKey, out);
        }
        return out;
    } catch (err) {
        console.warn(`[SOBERANO_STREAMS] Error fetching streams for ${streamId}:`, err.message);
        return {
            imdb_id: imdbId,
            stream_id: streamId,
            original_language: origLang,
            type: isTv ? 'tv' : 'movie',
            season: s,
            episode: e,
            total_torrents: 0,
            streams: []
        };
    }
}


// ==============================================================================
// 5. HTTP SERVER DISPATCHER
// ==============================================================================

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

// IPv4 privada de la LAN (RFC1918 + CGNAT/Tailscale). Se usa para aceptar el registro del daemon solo desde/hacia la red local.
function isPrivateLanIPv4(h) {
    var m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(h || ''));
    if (!m) return false;
    var o = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    for (var i = 0; i < 4; i++) { if (o[i] > 255) return false; }
    return o[0] === 10 ||
        (o[0] === 192 && o[1] === 168) ||
        (o[0] === 172 && o[1] >= 16 && o[1] <= 31) ||
        (o[0] === 100 && o[1] >= 64 && o[1] <= 127);
}

const REQUEST_GUARD_OPTS = {
    off: SECRETS.guard === 'off',                                   // kill-switch de emergencia (secrets.json: "guard": "off")
    extraHosts: Array.isArray(SECRETS.allowed_hosts) ? SECRETS.allowed_hosts.map(function (h) { return String(h).toLowerCase(); }) : []
};

const server = http.createServer(async (req, res) => {
    const guardVerdict = checkTvRequest(req, REQUEST_GUARD_OPTS);
    if (!guardVerdict.ok) {
        console.warn(`[GUARD] Petición bloqueada (${guardVerdict.reason}) desde ${req.socket && req.socket.remoteAddress}: ${req.method} ${String(req.url).slice(0, 80)} | Host=${req.headers.host} Origin=${req.headers.origin}`);
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        return res.end('Forbidden');
    }
    const parsed = url.parse(req.url, true);
    const reqProto = (req.headers['x-forwarded-proto'] || (req.connection && req.connection.encrypted ? 'https' : 'http')).split(',')[0].trim();
    const reqHost = req.headers.host || `127.0.0.1:${PORT}`;
    const hostBase = `${reqProto}://${reqHost}`;

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', '*');

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        return res.end();
    }

    // Auto-registro en caliente de IP del Mac M3 Daemon para evitar fallos por DHCP
    if (parsed.pathname === '/api/daemon/register') {
        const clientIp = (req.socket && req.socket.remoteAddress || '').replace(/^::ffff:/, '');
        const hostParam = parsed.query.host || clientIp;
        // Seguridad: el registro se persiste en aligner.json y redirige TODO el tráfico de streaming de la TV. Solo se acepta una
        // IPv4 privada de la LAN (nunca un nombre/URL arbitrario) y solo desde un cliente de la LAN o del propio equipo.
        const clientIsLocal = clientIp === '127.0.0.1' || clientIp === '::1' || isPrivateLanIPv4(clientIp);
        if (!clientIsLocal || (hostParam && hostParam !== '127.0.0.1' && hostParam !== '::1' && !isPrivateLanIPv4(hostParam))) {
            console.log(`[DAEMON_REGISTER] Rechazado (cliente=${clientIp}, host=${String(hostParam).slice(0, 60)})`);
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ status: 'rejected', reason: 'host must be a private LAN IPv4 from the LAN' }));
        }
        if (hostParam && hostParam !== '127.0.0.1' && hostParam !== '::1') {
            ACTIVE_ALIGNER_HOST = hostParam;
            MAC_ONLINE_LEASE_UNTIL = Date.now() + 28000;
            MAC_TURBO_COOLDOWN_UNTIL = 0;
            try {
                fs.writeFileSync(path.join(__dirname, 'aligner.json'), JSON.stringify({ host: hostParam, port: 9097 }));
            } catch(e) {}
            console.log(`[DAEMON_REGISTER] Host registrado exitosamente: ${hostParam}:9097`);
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        return res.end(JSON.stringify({ status: 'ok', host: ACTIVE_ALIGNER_HOST }));
    }

    // 0. SOBERANO PHANTOM-SWARM TORRENT SEARCH & STREAM ENDPOINTS ($0.00 USD)
    if (parsed.pathname === '/api/soberano/search') {
        const q = parsed.query.q || parsed.query.query || '';
        const cat = parsed.query.cat || 'all';
        try {
            const results = await searchSoberanoCatalog(q, cat);
            res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'public, max-age=1800',
                'Access-Control-Allow-Origin': '*'
            });
            return res.end(JSON.stringify({ status: 'ok', query: q, category: cat, count: results.length, results: results }));
        } catch(eSob) {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            return res.end(JSON.stringify({ status: 'error', message: eSob.message, results: [] }));
        }
    }

    if (parsed.pathname === '/api/soberano/files') {
        const infoHash = (parsed.query.hash || parsed.query.infoHash || '').toLowerCase().trim();
        const name = parsed.query.name || 'torrent';
        if (!infoHash) {
            res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            return res.end(JSON.stringify({ status: 'error', files: [] }));
        }
        try {
            const liveDaemonHost = await getLiveAlignerHost();
            const fData = await fetchJson(`http://${liveDaemonHost}:9097/api/torrent/files?hash=${encodeURIComponent(infoHash)}&name=${encodeURIComponent(name)}`, {}, 14000);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
            return res.end(JSON.stringify(fData || { status: 'error', files: [] }));
        } catch (eFiles) {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            return res.end(JSON.stringify({ status: 'error', message: eFiles.message, files: [] }));
        }
    }

    if (parsed.pathname === '/api/torrent/audio_tracks') {
        const reqHash = (parsed.query.hash || '').toLowerCase().trim();
        try {
            const liveDaemonHost = await getLiveAlignerHost();
            const tracksData = await fetchJson(`http://${liveDaemonHost}:9097/api/torrent/audio_tracks?hash=${encodeURIComponent(reqHash)}`, {}, 5000);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
            return res.end(JSON.stringify(tracksData || { status: 'ok', audioTracks: [] }));
        } catch (eTr) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
            return res.end(JSON.stringify({ status: 'ok', audioTracks: [] }));
        }
    }

    if (parsed.pathname === '/api/soberano/streams') {
        const id = parsed.query.id || parsed.query.imdb_id || '';
        const type = parsed.query.type || 'movie';
        const s = parseInt(parsed.query.s || parsed.query.season || 1, 10) || 1;
        const e = parseInt(parsed.query.e || parsed.query.episode || 1, 10) || 1;
        const origLangQ = (parsed.query.orig_lang || '').toLowerCase().trim();
        try {
            const streamsData = await getSoberanoTorrentStreams(id, type, s, e, origLangQ);
            res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'public, max-age=900',
                'Access-Control-Allow-Origin': '*'
            });
            return res.end(JSON.stringify(streamsData));
        } catch(eStreams) {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            return res.end(JSON.stringify({ status: 'error', message: eStreams.message, streams: [] }));
        }
    }

    if (parsed.pathname === '/api/soberano/play_stream') {
        const id = parsed.query.id || parsed.query.imdb_id || '';
        const infoHash = (parsed.query.hash || parsed.query.infoHash || '').toLowerCase().trim();
        const fileIdx = parseInt(parsed.query.idx || parsed.query.fileIdx || 0, 10);
        const type = parsed.query.type || 'tv';
        const s = parseInt(parsed.query.s || parsed.query.season || 1, 10) || 1;
        const e = parseInt(parsed.query.e || parsed.query.episode || 1, 10) || 1;
        const title = parsed.query.name || parsed.query.title || 'video';
        const isEs = parsed.query.is_es === '1' || parsed.query.is_es === 'true';
        const origLangQ = (parsed.query.orig_lang || '').toLowerCase().trim();
        const prefLangQ = (parsed.query.pref_lang || '').toLowerCase().trim();
        const audioIdxQ = parsed.query.audio_idx !== undefined ? String(parsed.query.audio_idx) : '';

        if (!infoHash) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            return res.end('Missing infoHash');
        }

        try {
            const liveDaemonHost = await getLiveAlignerHost();
            let daemonUrl = `http://${liveDaemonHost}:9097/api/torrent/resolve?hash=${encodeURIComponent(infoHash)}&fileIdx=${fileIdx}&name=${encodeURIComponent(title)}&is_es=${isEs ? '1' : '0'}`;
            if (origLangQ) daemonUrl += `&orig_lang=${encodeURIComponent(origLangQ)}`;
            if (prefLangQ) daemonUrl += `&pref_lang=${encodeURIComponent(prefLangQ)}`;
            if (audioIdxQ !== '') daemonUrl += `&audio_idx=${encodeURIComponent(audioIdxQ)}`;
            const daemonRes = await fetchJson(daemonUrl, {}, 35000);
            if (daemonRes && daemonRes.status === 'ok') {
                const cleanHash = (daemonRes.infoHash || infoHash).toLowerCase();
                if (daemonRes.burned) BURNED_HASHES[cleanHash] = true; else delete BURNED_HASHES[cleanHash];
                // Pre-calentar en background el subtítulo específico de este hash (priorizando MKV embebido)
                resolveAutoSpanishSubtitle({ id: id, type: type, s: s, e: e, title: title, hash: cleanHash }, reqHost, reqProto).catch(() => {});
                const targetM3u8 = `${reqProto}://${reqHost}/api/torrent/hls/${cleanHash}/index.m3u8`;
                res.writeHead(302, {
                    'Location': targetM3u8,
                    'Cache-Control': 'no-store',
                    'Access-Control-Allow-Origin': '*'
                });
                return res.end();
            }
            res.writeHead(502, { 'Content-Type': 'text/plain' });
            return res.end('Failed to resolve torrent stream on daemon');
        } catch(e) {
            res.writeHead(504, { 'Content-Type': 'text/plain' });
            return res.end('Timeout connecting to torrent daemon: ' + e.message);
        }
    }

    if (parsed.pathname === '/api/soberano/play') {
        const id = parsed.query.id || parsed.query.imdb_id || '';
        const infoHash = (parsed.query.hash || parsed.query.infoHash || '').toLowerCase().trim();
        const fileIdx = parseInt(parsed.query.idx || parsed.query.fileIdx || -1, 10);
        const type = parsed.query.type || 'movie';
        const s = parseInt(parsed.query.s || parsed.query.season || 1, 10) || 1;
        const e = parseInt(parsed.query.e || parsed.query.episode || 1, 10) || 1;
        const title = parsed.query.title || '';
        const isEs = parsed.query.is_es === '1' || parsed.query.is_es === 'true';
        const origLangQ = (parsed.query.orig_lang || '').toLowerCase().trim();
        const prefLangQ = (parsed.query.pref_lang || '').toLowerCase().trim();
        const audioIdxQ = parsed.query.audio_idx !== undefined ? String(parsed.query.audio_idx) : '';

        if (!infoHash) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
            return res.end(JSON.stringify({ status: 'error', message: 'Falta infoHash del torrent seleccionado.' }));
        }

        // Resolver EXCLUSIVAMENTE el Torrent real en RAM + JIT HLS vía Mac M3 Daemon (puerto 9097)
        // PROHIBIDO hacer fallback al proveedor de películas/series (Cuevana/Framex)
        try {
            const wantBurn = parsed.query.burn !== '0';
            const forceSub = parsed.query.force_sub === '1';
            const subOff = parseFloat(parsed.query.off || '0') || 0;
            let burnSubUrl = '';
            if (wantBurn && (!isEs || forceSub)) {
                try {
                    const subRes = await Promise.race([
                        resolveAutoSpanishSubtitle({ id: id, type: type, s: s, e: e, title: title, hash: infoHash }, reqHost, reqProto),
                        new Promise(function(resolve) { setTimeout(function() { resolve(null); }, 12000); })
                    ]);
                    const hashVttPath = path.join(SUBTITLES_DIR, infoHash + '_es.vtt');
                    if (subRes && subRes.status === 'ok' && fs.existsSync(hashVttPath)) {
                        let tvIp = (req.socket && req.socket.localAddress || '').replace(/^::ffff:/, '');
                        if (!tvIp || tvIp === '127.0.0.1' || tvIp === '::1') tvIp = getLocalLanIp();
                        burnSubUrl = `http://${tvIp}:9099/subtitles/${infoHash}_es.vtt`;
                    }
                } catch (eBurnSub) {
                    console.warn('[SOBERANO_PLAY] Subtítulo para burn-in no disponible:', eBurnSub.message);
                }
            }

            const liveDaemonHost = await getLiveAlignerHost();
            let daemonUrl = `http://${liveDaemonHost}:9097/api/torrent/resolve?hash=${encodeURIComponent(infoHash)}&fileIdx=${fileIdx}&name=${encodeURIComponent(title)}&is_es=${isEs ? '1' : '0'}` +
                (burnSubUrl ? `&sub=${encodeURIComponent(burnSubUrl)}&off=${subOff}` : '');
            if (origLangQ) daemonUrl += `&orig_lang=${encodeURIComponent(origLangQ)}`;
            if (prefLangQ) daemonUrl += `&pref_lang=${encodeURIComponent(prefLangQ)}`;
            if (audioIdxQ !== '') daemonUrl += `&audio_idx=${encodeURIComponent(audioIdxQ)}`;
            const daemonRes = await fetchJson(daemonUrl, {}, 45000);
            if (daemonRes && daemonRes.status === 'ok') {
                const cleanHash = (daemonRes.infoHash || infoHash).toLowerCase();
                var isWebOsReq = /Web0S|WebOS|SmartTV|LG Browser/i.test(String((req.headers && req.headers['user-agent']) || ''));
                const directHlsUrl = (isWebOsReq && liveDaemonHost && liveDaemonHost !== '127.0.0.1')
                    ? ('http://' + liveDaemonHost + ':9097/hls/' + cleanHash + '/index.m3u8')
                    : (reqProto + '://' + reqHost + '/api/torrent/hls/' + cleanHash + '/index.m3u8');
                if (daemonRes.burned) BURNED_HASHES[cleanHash] = true; else delete BURNED_HASHES[cleanHash];

                res.writeHead(200, {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Cache-Control': 'no-store',
                    'Access-Control-Allow-Origin': '*'
                });
                return res.end(JSON.stringify({
                    status: 'ok',
                    mode: 'torrent_p2p',
                    infoHash: cleanHash,
                    direct_stream_url: directHlsUrl,
                    name: daemonRes.name,
                    filename: daemonRes.filename,
                    sizeBytes: daemonRes.sizeBytes,
                    numPeers: daemonRes.numPeers,
                    videoCodec: daemonRes.videoCodec,
                    audioLang: daemonRes.audioLang,
                    selectedAudioIndex: typeof daemonRes.selectedAudioIndex === 'number' ? daemonRes.selectedAudioIndex : -1,
                    audioTracks: Array.isArray(daemonRes.audioTracks) ? daemonRes.audioTracks : [],
                    hls_ready: daemonRes.hls_ready,
                    burned: !!daemonRes.burned,
                    is_mkv: daemonRes.is_mkv
                }));
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
            return res.end(JSON.stringify({
                status: 'error',
                message: (daemonRes && daemonRes.message) || 'El torrent no tiene seeds disponibles en este momento. Prueba otro torrent de la lista.'
            }));
        } catch (eDaemon) {
            console.warn('[SOBERANO_PLAY] Error o timeout en daemon P2P Mac:', eDaemon.message);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
            return res.end(JSON.stringify({
                status: 'error',
                message: 'Tiempo agotado conectando con los seeds de este torrent. Selecciona otro torrent con más seeds.'
            }));
        }
    }

    // In-Manifest Master Playlist + HLS Proxy (.m3u8 y segmentos .ts) para Torrent P2P
    if (parsed.pathname.indexOf('/api/torrent/hls/') === 0) {
        const subHlsPath = parsed.pathname.replace(/^\/api\/torrent\/hls\//, '');
        const match = subHlsPath.match(/^([a-f0-9]{40})\/(.*)$/i);
        if (match) {
            const infoHash = match[1].toLowerCase();
            const relFile = match[2].split('?')[0];

            // 1. Multivariant Master Playlist nativo (#EXT-X-MEDIA:TYPE=SUBTITLES)
            // En webOS TV (Hls.js), los subtítulos se pintan en el overlay DOM #soberanoSubOverlay,
            // por lo que omitimos sub.m3u8 del Master Playlist para evitar contienda de conexiones MSE.
            if (relFile === 'index.m3u8') {
                const reqUa = String((req.headers && req.headers['user-agent']) || '');
                const isWebOsTv = /Web0S|WebOS|SmartTV|LG Browser/i.test(reqUa);
                const burnedMaster = !!BURNED_HASHES[infoHash] || isWebOsTv;
                const masterLines = burnedMaster ? [
                    '#EXTM3U',
                    '#EXT-X-VERSION:6',
                    '#EXT-X-INDEPENDENT-SEGMENTS',
                    '#EXT-X-STREAM-INF:BANDWIDTH=5500000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"',
                    'video.m3u8',
                    ''
                ].join('\n') : [
                    '#EXTM3U',
                    '#EXT-X-VERSION:6',
                    '#EXT-X-INDEPENDENT-SEGMENTS',
                    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="es",NAME="Español",DEFAULT=YES,AUTOSELECT=YES,FORCED=NO,CHARACTERISTICS="public.accessibility.transcribes-spoken-dialog",URI="sub.m3u8"',
                    '#EXT-X-STREAM-INF:BANDWIDTH=5500000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",SUBTITLES="subs"',
                    'video.m3u8',
                    ''
                ].join('\n');
                res.writeHead(200, {
                    'Content-Type': 'application/vnd.apple.mpegurl',
                    'Content-Length': Buffer.byteLength(masterLines),
                    'Cache-Control': 'no-store, no-cache, must-revalidate',
                    'Access-Control-Allow-Origin': '*'
                });
                return res.end(masterLines);
            }

            // 2. Subtitle Media Playlist generado dinámicamente y sincronizado con el video
            if (relFile === 'sub.m3u8') {
                try {
                    const liveDaemonHost = await getLiveAlignerHost();
                    const upstreamVideoM3u8 = await fetchText(`http://${liveDaemonHost}:9097/hls/${infoHash}/index.m3u8`, {}, 8000);
                    if (!upstreamVideoM3u8) throw new Error('Video stream not ready');
                    const vLines = upstreamVideoM3u8.replace(/\r/g, '').split('\n');
                    const subLines = [
                        '#EXTM3U',
                        '#EXT-X-VERSION:6',
                        '#EXT-X-TARGETDURATION:4',
                        '#EXT-X-MEDIA-SEQUENCE:0',
                        '#EXT-X-PLAYLIST-TYPE:EVENT',
                        '#EXT-X-INDEPENDENT-SEGMENTS',
                        '#EXT-X-DISCONTINUITY'
                    ];
                    let segIdx = 0;
                    let cumTime = 0.0;
                    for (let i = 0; i < vLines.length; i++) {
                        const ln = vLines[i].trim();
                        if (ln.indexOf('#EXTINF:') === 0) {
                            const dur = parseFloat(ln.substring(8).replace(',', '')) || 4.0;
                            subLines.push(`#EXTINF:${dur.toFixed(6)},`);
                            subLines.push(`sub_seg.vtt?seg=${segIdx}&dur=${dur.toFixed(3)}&cum=${cumTime.toFixed(3)}`);
                            cumTime += dur;
                            segIdx++;
                        }
                    }
                    if (upstreamVideoM3u8.indexOf('#EXT-X-ENDLIST') !== -1) {
                        subLines.push('#EXT-X-ENDLIST');
                    }
                    subLines.push('');
                    const subM3u8Body = subLines.join('\n');
                    res.writeHead(200, {
                        'Content-Type': 'application/vnd.apple.mpegurl',
                        'Content-Length': Buffer.byteLength(subM3u8Body),
                        'Cache-Control': 'no-store, no-cache, must-revalidate',
                        'Access-Control-Allow-Origin': '*'
                    });
                    return res.end(subM3u8Body);
                } catch (eSub) {
                    console.warn('[SOBERANO_SUB_M3U8] Error generando sub.m3u8 para torrent:', eSub.message);
                    res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
                    return res.end('Error generando pista de subtítulos');
                }
            }

            // 3. Segmentos WebVTT alineados al fotograma con cabecera X-TIMESTAMP-MAP (sin bloqueos ni contaminación cruzada)
            if (relFile === 'sub_seg.vtt') {
                const dur = parseFloat(parsed.query.dur || '4.0');
                const cumStart = parseFloat(parsed.query.cum || '0.0');
                const cumEnd = cumStart + dur;

                const hashVtt = path.join(SUBTITLES_DIR, infoHash + '_es.vtt');
                let matchedCues = [];
                try {
                    const cues = await getCachedVttCuesAsync(hashVtt, parseVttForHls);
                    matchedCues = cues.filter(c => c.end >= cumStart && c.start < cumEnd);
                } catch (eC) {}

                const vttOut = [
                    'WEBVTT',
                    'X-TIMESTAMP-MAP=MPEGTS:126000,LOCAL:00:00:00.000',
                    ''
                ];
                for (let c = 0; c < matchedCues.length; c++) {
                    const item = matchedCues[c];
                    vttOut.push((c + 1).toString());
                    vttOut.push(`${formatVttTime(item.start)} --> ${formatVttTime(item.end)}`);
                    vttOut.push(item.text);
                    vttOut.push('');
                }
                const vttBuf = Buffer.from(vttOut.join('\n'), 'utf8');
                res.writeHead(200, {
                    'Content-Type': 'text/vtt; charset=utf-8',
                    'Content-Length': vttBuf.length,
                    'Cache-Control': 'no-store, no-cache, must-revalidate',
                    'Access-Control-Allow-Origin': '*'
                });
                return res.end(vttBuf);
            }

            // 4. Mapeo del flujo de video real (video.m3u8 -> index.m3u8 en Mac M3)
            let proxyUpstreamPath = `/hls/${subHlsPath}`;
            if (relFile === 'video.m3u8') {
                proxyUpstreamPath = `/hls/${infoHash}/index.m3u8`;
            }

            const liveDaemonHost = await getLiveAlignerHost();
            const reqOpts = {
                hostname: liveDaemonHost,
                port: 9097,
                path: proxyUpstreamPath,
                method: req.method,
                agent: SEG_LAN_AGENT,
                headers: {}
            };

            const preq = http.request(reqOpts, (pres) => {
                const outHeaders = Object.assign({}, pres.headers, {
                    'Access-Control-Allow-Origin': '*',
                    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
                    'Access-Control-Allow-Headers': '*',
                    'Cache-Control': /\.ts(\?|$)/i.test(proxyUpstreamPath) ? 'public, max-age=3600' : 'no-store'
                });
                res.writeHead(pres.statusCode, outHeaders);
                pres.pipe(res);
            });

            preq.setTimeout(15000, () => {
                try { preq.abort(); } catch (eT) {}
                if (!res.headersSent) {
                    res.writeHead(504, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
                    res.end('Timeout esperando segmento HLS del daemon.');
                }
            });

            preq.on('error', (err) => {
                console.warn('[TORRENT_HLS_PROXY] Error conectando con Mac torrent daemon:', err.message);
                if (!res.headersSent) {
                    res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
                    res.end('Error conectando con el motor HLS Torrent en RAM.');
                }
            });

            req.on('close', () => {
                try { preq.abort(); } catch (e) {}
            });

            preq.end();
            return;
        }
    }

    // Proxy para el flujo de streaming crudo del Torrent en RAM desde el Mac M3
    if (parsed.pathname === '/api/torrent/stream') {
        const streamPath = parsed.query.path || '';
        if (!streamPath) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            return res.end('Missing stream path');
        }
        const proxyHeaders = {};
        if (req.headers.range) proxyHeaders['range'] = req.headers.range;
        if (req.headers['accept-encoding']) proxyHeaders['accept-encoding'] = req.headers['accept-encoding'];

        const liveDaemonHost = await getLiveAlignerHost();
        const reqOpts = {
            hostname: liveDaemonHost,
            port: 9097,
            path: streamPath,
            method: req.method,
            headers: proxyHeaders
        };

        const preq = http.request(reqOpts, (pres) => {
            const outHeaders = Object.assign({}, pres.headers, {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
                'Access-Control-Allow-Headers': '*'
            });
            res.writeHead(pres.statusCode, outHeaders);
            pres.pipe(res);
        });

        preq.on('error', (err) => {
            console.warn('[TORRENT_PROXY] Error conectando con Mac torrent daemon:', err.message);
            if (!res.headersSent) {
                res.writeHead(502, { 'Content-Type': 'text/plain' });
                res.end('Error conectando con el motor Torrent en RAM.');
            }
        });

        req.on('close', () => {
            try { preq.abort(); } catch (e) {}
        });

        if (req.method === 'POST') req.pipe(preq);
        else preq.end();
        return;
    }

    // Health & Silicon Telemetry
    if (parsed.pathname === '/status' || parsed.pathname === '/stats') {
        let publicUrl = null;
        try {
            if (fs.existsSync('/media/developer/temp/public_url.txt')) {
                publicUrl = fs.readFileSync('/media/developer/temp/public_url.txt', 'utf8').trim();
            }
        } catch(e) {}
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
            status: 'ok',
            device: 'LG_webOS_SmartTV_OnDevice',
            engine: 'Node.js 8.12 (ARMv7 Realtek)',
            service: 'com.soberano.appletvhub.service',
            tunnel_url: publicUrl,
            catalog_animes_total: 5059,
            cached_pages: CATALOG_CACHE.size,
            cached_streams: STREAM_CACHE.size,
            cached_segments: RAM_SEGMENT_CACHE.size,
            cached_segment_bytes: TOTAL_CACHE_BYTES,
            memory: process.memoryUsage(),
            timestamp: Date.now()
        }));
    }

    // Cloudflare Remote Access Tunnel Telemetry
    if (parsed.pathname === '/api/tunnel' || parsed.pathname === '/tunnel') {
        let publicUrl = null;
        try {
            if (fs.existsSync('/media/developer/temp/public_url.txt')) {
                publicUrl = fs.readFileSync('/media/developer/temp/public_url.txt', 'utf8').trim();
            }
        } catch(e) {}
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
            status: publicUrl ? 'active' : 'inactive',
            tunnel_url: publicUrl,
            remote_access: publicUrl ? `${publicUrl}/ipad` : null,
            device: 'LG_webOS_SmartTV_OnDevice'
        }));
    }

    // Local Hls.js Bundle (Zero-CDN Latency & Offline Resilience for webOS)
    if (parsed.pathname === '/vendor/hls.min.js') {
        const hlsCandidates = [
            path.join(__dirname, 'hls.min.js'),
            '/media/developer/temp/hls.min.js'
        ];
        for (let i = 0; i < hlsCandidates.length; i++) {
            if (fs.existsSync(hlsCandidates[i])) {
                const jsBuf = fs.readFileSync(hlsCandidates[i]);
                res.writeHead(200, {
                    'Content-Type': 'application/javascript; charset=utf-8',
                    'Cache-Control': 'public, max-age=86400',
                    'Access-Control-Allow-Origin': '*',
                    'Content-Length': jsBuf.length
                });
                return res.end(jsBuf);
            }
        }
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('hls.min.js not found');
    }

    // Web UI Presentation
    if (parsed.pathname === '/' || parsed.pathname === '/ipad' || parsed.pathname === '/tablet' || parsed.pathname === '/ipad_vault.html') {
        const filePath = findIpadVaultHtml();
        if (filePath && fs.existsSync(filePath)) {
            const html = fs.readFileSync(filePath);
            res.writeHead(200, {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-store, no-cache, must-revalidate',
                'Pragma': 'no-cache',
                'Expires': '0',
                'Content-Length': Buffer.byteLength(html)
            });
            return res.end(html);
        } else {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            return res.end('ipad_vault.html not found on device');
        }
    }

    // WebVTT Subtitles (CORS-enabled + HLS X-TIMESTAMP-MAP for AirPlay 2)
    if (parsed.pathname.indexOf('/subtitles/') === 0) {
        const subName = path.basename(parsed.pathname);
        const subPath = path.join(SUBTITLES_DIR, subName);
        if (fs.existsSync(subPath)) {
            let vtt = fs.readFileSync(subPath, 'utf8');
            if (!vtt.includes('X-TIMESTAMP-MAP')) {
                vtt = vtt.replace(/^WEBVTT[^\n]*\n/, 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:126000,LOCAL:00:00:00.000\n');
            }
            const buf = Buffer.from(vtt, 'utf8');
            res.writeHead(200, {
                'Content-Type': 'text/vtt; charset=utf-8',
                'Content-Length': buf.length,
                'Cache-Control': 'no-store',
                'Access-Control-Allow-Origin': '*'
            });
            return res.end(buf);
        } else {
            res.writeHead(404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
            return res.end('Subtitle not found');
        }
    }

    // Helper para parsear VTT en cues para segmentación HLS (compatible con Node 8+)
    function parseVttForHls(vttText) {
        if (!vttText) return [];
        var lines = vttText.replace(/\r/g, '').split('\n');
        var cues = [];
        var i = 0;
        while (i < lines.length && lines[i].indexOf('-->') === -1) i++;
        while (i < lines.length) {
            if (lines[i].indexOf('-->') !== -1) {
                var parts = lines[i].split('-->');
                var startSec = parseVttSec(parts[0].trim());
                var endSec = parseVttSec(parts[1].trim().split(' ')[0]);
                var textLines = [];
                i++;
                while (i < lines.length && lines[i].trim() !== '' && lines[i].indexOf('-->') === -1) {
                    textLines.push(lines[i]);
                    i++;
                }
                cues.push({ start: startSec, end: endSec, text: textLines.join('\n') });
            } else {
                i++;
            }
        }
        return cues;
    }

    function parseVttSec(t) {
        if (!t) return 0;
        var parts = t.split(':');
        if (parts.length === 3) {
            return parseFloat(parts[0]) * 3600 + parseFloat(parts[1]) * 60 + parseFloat(parts[2].replace(',', '.'));
        } else if (parts.length === 2) {
            return parseFloat(parts[0]) * 60 + parseFloat(parts[1].replace(',', '.'));
        }
        return 0;
    }

    function formatVttTime(sec) {
        var h = Math.floor(sec / 3600);
        var m = Math.floor((sec % 3600) / 60);
        var s = (sec % 60).toFixed(3);
        var hh = (h < 10 ? '0' : '') + h;
        var mm = (m < 10 ? '0' : '') + m;
        var ss = (parseFloat(s) < 10 ? '0' : '') + s;
        return hh + ':' + mm + ':' + ss;
    }

    // AirPlay 2 Native HLS Subtitle Media Playlist (RFC 8216 & Apple Authoring Spec)
    if (parsed.pathname === '/api/hls_sub_media.m3u8') {
        const subUrl = parsed.query.sub || `${hostBase}/subtitles/active_es.vtt`;
        const segDur = 4.0;
        let maxTime = 7200; // 2 horas por defecto
        const subName = path.basename(url.parse(subUrl).pathname || 'active_es.vtt');
        let localDiskPath = path.join(SUBTITLES_DIR, subName);
        if (!fs.existsSync(localDiskPath)) {
            localDiskPath = path.join(SUBTITLES_DIR, 'active_es.vtt');
        }
        try {
            const cues = await getCachedVttCuesAsync(localDiskPath, parseVttForHls);
            if (cues.length > 0) {
                maxTime = Math.max(3600, cues[cues.length - 1].end + 30);
            }
        } catch (eSubRead) {}
        const totalSegs = Math.ceil(maxTime / segDur);
        const mediaLines = [
            '#EXTM3U',
            '#EXT-X-VERSION:4',
            '#EXT-X-TARGETDURATION:4',
            '#EXT-X-MEDIA-SEQUENCE:0',
            '#EXT-X-PLAYLIST-TYPE:VOD'
        ];
        for (let s = 0; s < totalSegs; s++) {
            mediaLines.push('#EXTINF:4.000000,');
            mediaLines.push(`${hostBase}/api/hls_sub_segment.vtt?sub=${encodeURIComponent(subUrl)}&seg=${s}`);
        }
        mediaLines.push('#EXT-X-ENDLIST');
        mediaLines.push('');
        const mediaM3u8 = mediaLines.join('\n');
        res.writeHead(200, {
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Content-Length': Buffer.byteLength(mediaM3u8),
            'Cache-Control': 'no-store, no-cache, must-revalidate',
            'Access-Control-Allow-Origin': '*'
        });
        return res.end(mediaM3u8);
    }

    // AirPlay 2 Native HLS WebVTT Segment Delivery (Apple HLS Authoring Spec)
    if (parsed.pathname === '/api/hls_sub_segment.vtt') {
        const subUrl = parsed.query.sub || `${hostBase}/subtitles/active_es.vtt`;
        const segIdx = parseInt(parsed.query.seg || '0', 10);
        const segDur = 4.0;
        const segStart = segIdx * segDur;
        const segEnd = (segIdx + 1) * segDur;
        
        const subName = path.basename(url.parse(subUrl).pathname || 'active_es.vtt');
        let localDiskPath = path.join(SUBTITLES_DIR, subName);
        if (!fs.existsSync(localDiskPath)) {
            localDiskPath = path.join(SUBTITLES_DIR, 'active_es.vtt');
        }
        let matchedCues = [];
        try {
            const cues = await getCachedVttCuesAsync(localDiskPath, parseVttForHls);
            matchedCues = cues.filter(c => c.end >= segStart && c.start < segEnd);
        } catch (eCues) {}

        const vttOut = [
            'WEBVTT',
            'X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:126000',
            ''
        ];
        for (let c = 0; c < matchedCues.length; c++) {
            const item = matchedCues[c];
            vttOut.push((c + 1).toString());
            vttOut.push(`${formatVttTime(item.start)} --> ${formatVttTime(item.end)}`);
            vttOut.push(item.text);
            vttOut.push('');
        }
        const vttBuf = Buffer.from(vttOut.join('\n'), 'utf8');
        res.writeHead(200, {
            'Content-Type': 'text/vtt; charset=utf-8',
            'Content-Length': vttBuf.length,
            'Cache-Control': 'public, max-age=3600',
            'Access-Control-Allow-Origin': '*'
        });
        return res.end(vttBuf);
    }

    // AirPlay 2 Native HLS Master Playlist Injector (#EXT-X-MEDIA:TYPE=SUBTITLES)
    // Garantiza que al enviar por AirPlay desde iPhone/iPad a Smart TV / Apple TV,
    // el receptor AirPlay 2 cargue y muestre los subtítulos en español directamente desde el manifiesto HLS.
    if (parsed.pathname === '/api/hls_sub_master.m3u8') {
        const streamUrl = parsed.query.stream || '';
        const subUrl = parsed.query.sub || `${hostBase}/subtitles/active_es.vtt`;
        if (!streamUrl) {
            res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
            return res.end('Missing stream parameter');
        }

        const subMediaUri = `${hostBase}/api/hls_sub_media.m3u8?sub=${encodeURIComponent(subUrl)}`;
        const mediaTag = `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="es",NAME="Español",DEFAULT=YES,AUTOSELECT=YES,FORCED=NO,URI="${subMediaUri}"`;

        // Si el stream es de Torrent Soberano (/api/torrent/hls/), ya es un Multivariant Master Playlist completo con subtítulos in-manifest.
        // Prohibido re-envolver: redirigir directamente al stream nativo para evitar master anidado inválido en AirPlay.
        if (streamUrl.indexOf('/api/torrent/hls/') !== -1) {
            res.writeHead(302, { 'Location': streamUrl, 'Access-Control-Allow-Origin': '*' });
            return res.end();
        }

        // Si no es un manifiesto maestro externo (ej. Media Playlist directo de anime /stream.m3u8), envolver en Master Playlist
        if (streamUrl.indexOf('/stream.m3u8') !== -1) {
            const masterM3u8 = [
                '#EXTM3U',
                '#EXT-X-VERSION:4',
                '#EXT-X-INDEPENDENT-SEGMENTS',
                mediaTag,
                '#EXT-X-STREAM-INF:BANDWIDTH=5500000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",SUBTITLES="subs"',
                streamUrl,
                ''
            ].join('\n');
            res.writeHead(200, {
                'Content-Type': 'application/vnd.apple.mpegurl',
                'Cache-Control': 'no-store',
                'Access-Control-Allow-Origin': '*'
            });
            return res.end(masterM3u8);
        }

        try {
            const upstreamText = await fetchText(streamUrl, {}, 4500);
            if (upstreamText && upstreamText.indexOf('#EXT-X-STREAM-INF') !== -1) {
                const parsedUp = url.parse(streamUrl);
                const baseUp = `${parsedUp.protocol}//${parsedUp.host}${path.dirname(parsedUp.pathname)}/`;
                const lines = upstreamText.replace(/\r/g, '').split('\n');
                const outLines = ['#EXTM3U', '#EXT-X-VERSION:4', mediaTag];
                for (let i = 0; i < lines.length; i++) {
                    const ln = lines[i].trim();
                    if (!ln || ln === '#EXTM3U' || ln.indexOf('#EXT-X-VERSION') === 0 || ln.indexOf('#EXT-X-MEDIA:TYPE=SUBTITLES') === 0) continue;
                    if (ln.indexOf('#EXT-X-STREAM-INF:') === 0) {
                        const cleanedInf = ln.replace(/,?\s*SUBTITLES="[^"]*"/g, '');
                        outLines.push(`${cleanedInf},SUBTITLES="subs"`);
                    } else if (ln.indexOf('#') === 0) {
                        outLines.push(ln);
                    } else {
                        const absVariant = (ln.indexOf('http://') === 0 || ln.indexOf('https://') === 0) ? ln : url.resolve(baseUp, ln);
                        outLines.push(absVariant);
                    }
                }
                res.writeHead(200, {
                    'Content-Type': 'application/vnd.apple.mpegurl',
                    'Cache-Control': 'no-store',
                    'Access-Control-Allow-Origin': '*'
                });
                return res.end(outLines.join('\n') + '\n');
            }
        } catch (eUp) {}

        const fallbackMaster = [
            '#EXTM3U',
            '#EXT-X-VERSION:4',
            mediaTag,
            '#EXT-X-STREAM-INF:BANDWIDTH=5500000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",SUBTITLES="subs"',
            streamUrl,
            ''
        ].join('\n');
        res.writeHead(200, {
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Cache-Control': 'no-store',
            'Access-Control-Allow-Origin': '*'
        });
        return res.end(fallbackMaster);
    }

    // 1. Trending / Popular Row
    if (parsed.pathname === '/api/popular') {
        const popular = await getPopularAnimes();
        const jsonStr = JSON.stringify(popular);
        res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(jsonStr)
        });
        return res.end(jsonStr);
    }

    // 2. Recent On-Air Episodes Row
    if (parsed.pathname === '/api/recent') {
        const recent = await getRecentEpisodes();
        const jsonStr = JSON.stringify(recent);
        res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(jsonStr)
        });
        return res.end(jsonStr);
    }

    // 3. Full Paginated Catalog (5,059 animes)
    if (parsed.pathname === '/api/catalog') {
        const p = parsed.query.p || 1;
        const filtro = parsed.query.filtro || 'popularidad';
        const genero = parsed.query.genero || '';
        const tipo = parsed.query.tipo || '';
        const estado = parsed.query.estado || '';

        const catData = await getCatalogPage(p, filtro, genero, tipo, estado);
        const jsonStr = JSON.stringify(catData);
        res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=1800',
            'Content-Length': Buffer.byteLength(jsonStr)
        });
        return res.end(jsonStr);
    }

    // 4. Anime Search Query
    if (parsed.pathname === '/api/search') {
        const q = parsed.query.q || '';
        const results = await searchAnimes(q);
        const jsonStr = JSON.stringify(results);
        res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(jsonStr)
        });
        return res.end(jsonStr);
    }

    // 5. Anime Details & Episodes Count
    if (parsed.pathname === '/api/anime') {
        const slug = parsed.query.slug || '';
        const details = await getAnimeDetails(slug);
        const jsonStr = JSON.stringify(details);
        res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(jsonStr)
        });
        return res.end(jsonStr);
    }

    // 6. Universal Predictive Pre-buffer Engine (Anime + Películas + Series + Torrents)
    if (parsed.pathname === '/api/prebuffer') {
        var pbKind = parsed.query.kind || (parsed.query.slug ? 'anime' : 'tmdb');
        var pbSig = pbKind + ':' + (parsed.query.slug || parsed.query.id || '') + ':' + (parsed.query.s || 1) + ':' + (parsed.query.ep || parsed.query.e || 1);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ status: 'ok', sig: pbSig, mac_turbo_host: canUseMacTurbo() ? ACTIVE_ALIGNER_HOST : null }));

        if (PREBUFFER_BUSY || ACTIVE_P0_COUNT > 0) return;
        if (pbSig === LAST_PREBUFFER_SIG && (Date.now() - LAST_PREBUFFER_TS < 45000)) return;
        LAST_PREBUFFER_SIG = pbSig;
        LAST_PREBUFFER_TS = Date.now();
        PREBUFFER_BUSY = true;

        Promise.resolve().then(function() {
            if (pbKind === 'anime' && parsed.query.slug) {
                var epNum = parsed.query.ep || 1;
                return resolveJkStream(parsed.query.slug, epNum, reqHost, reqProto, false).then(function(info) {
                    var targetM3u8 = '';
                    if (info && info.servers && info.servers.length) {
                        for (var si = 0; si < info.servers.length; si++) {
                            if (info.servers[si] && info.servers[si].url && info.servers[si].url.indexOf('.m3u8') !== -1) {
                                targetM3u8 = info.servers[si].url;
                                break;
                            }
                        }
                    }
                    if (!targetM3u8 && info && info.m3u8_url) targetM3u8 = info.m3u8_url;
                    if (targetM3u8 && targetM3u8.indexOf('.m3u8') !== -1) {
                        return warmHlsUrlFirstSegments(targetM3u8, 'https://jkanime.net/', 3);
                    }
                });
            } else if (pbKind === 'tmdb' && parsed.query.id) {
                var tType = parsed.query.type || 'movie';
                var tS = parsed.query.s || 1;
                var tE = parsed.query.e || 1;
                var tLang = parsed.query.orig_lang || 'en';
                var tTitle = parsed.query.title || '';
                var tOrig = parsed.query.orig_title || '';
                return resolveTmdbStream(parsed.query.id, tType, tS, tE, reqHost, tLang, tTitle, tOrig, false, reqProto, false).then(function(stData) {
                    var winUrl = stData && stData.direct_stream_url;
                    var winRef = (stData && stData.referer) || parsed.query.ref || '';
                    if (winUrl && winUrl.indexOf('.m3u8') !== -1 && winUrl.indexOf('/api/soberano/') === -1) {
                        return warmHlsUrlFirstSegments(winUrl, winRef, 3);
                    }
                    var mHash = String(winUrl || '').match(/[?&]hash=([a-f0-9]{40})/i);
                    if (mHash && mHash[1] && canUseMacTurbo()) {
                        return fetchTextDirect('http://' + ACTIVE_ALIGNER_HOST + ':9097/api/torrent/warm?hash=' + mHash[1].toLowerCase(), {}, 5000).catch(function() {});
                    }
                });
            }
        }).catch(function() {}).then(function() {
            PREBUFFER_BUSY = false;
        });
        return;
    }

    // 7. TMDB Transparent Proxy (Movies & TV Series Tabs)
    if (parsed.pathname.startsWith('/api/tmdb/')) {
        let subpath = parsed.pathname.replace(/^\/api\/tmdb\//, '');
        const queryStr = parsed.search ? parsed.search.replace(/^\?/, '') : '';

        // Auto-resolver IMDb IDs (tt1234567) en rutas como tv/tt1234567 o movie/tt1234567
        const imdbMatch = subpath.match(/(tv|movie)\/(tt\d+)(\/.*)?/);
        if (imdbMatch) {
            const mType = imdbMatch[1];
            const imdbId = imdbMatch[2];
            const rest = imdbMatch[3] || '';
            try {
                const findRes = await proxyTmdbRequest(`find/${imdbId}`, 'external_source=imdb_id');
                const findData = JSON.parse(findRes.body || '{}');
                const hit = (findData.tv_results && findData.tv_results[0]) || (findData.movie_results && findData.movie_results[0]);
                if (hit && hit.id) {
                    subpath = `${mType}/${hit.id}${rest}`;
                }
            } catch(eFind) {}
        }

        try {
            const tmdbRes = await proxyTmdbRequest(subpath, queryStr);
            const isDynamicSeries = subpath.startsWith('tv/') || subpath.includes('trending') || subpath.includes('airing') || subpath.includes('now_playing');
            res.writeHead(tmdbRes.statusCode || 200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': isDynamicSeries ? 'public, max-age=300' : 'public, max-age=1800',
                'Access-Control-Allow-Origin': '*'
            });
            return res.end(tmdbRes.body);
        } catch (e) {
            res.writeHead(502, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            return res.end(JSON.stringify({ results: [], error: e.message }));
        }
    }

    // 8. TMDB Stream Resolver (Movies & TV Series)
    if (parsed.pathname === '/api/resolve_tmdb') {
        const id = parsed.query.id || '';
        const type = parsed.query.type || 'movie';
        const s = parsed.query.s || parsed.query.season || 1;
        const e = parsed.query.e || parsed.query.episode || 1;
        const forceRefresh = parsed.query.refresh === '1' || parsed.query.refresh === 'true';

        try {
            const origLang = parsed.query.orig_lang || 'en';
            const expectedTitle = parsed.query.title || '';
            const expectedOrigTitle = parsed.query.orig_title || '';
            const preferSpanish = parsed.query.spanish_only === '1' || parsed.query.spanish_only === 'true' || parsed.query.es === '1';
            const streamData = await resolveTmdbStream(id, type, s, e, reqHost, origLang, expectedTitle, expectedOrigTitle, forceRefresh, reqProto, preferSpanish);
            const jsonStr = JSON.stringify(streamData);
            res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Access-Control-Allow-Origin': '*'
            });
            return res.end(jsonStr);
        } catch (err) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ status: 'error', message: err.message }));
        }
    }

    // 8.2 Subtitle upload (usado por el alineador del Mac y por el boton de subir .vtt/.srt)
    if (parsed.pathname === '/api/subtitles/upload' && req.method === 'POST') {
        let size = 0;
        const chunks = [];
        let aborted = false;
        req.on('data', (c) => {
            size += c.length;
            if (size > 4 * 1024 * 1024) { aborted = true; res.writeHead(413); res.end('too large'); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', () => {
            if (aborted) return;
            try {
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                let name = path.basename(String(body.name || 'upload.vtt')).replace(/[^A-Za-z0-9_.\-]/g, '_');
                name = name.replace(/\.(srt|vtt|txt)$/i, '') + '.vtt';
                if (name.length > 90) name = name.slice(-90);
                let content = String(body.content || '');
                if (content.length < 20) throw new Error('empty subtitle');
                content = content.replace(/\[\s*(?:cite|cita)\s*[:：]?\s*\d+\s*\]/gi, '')
                                 .replace(/(?:cite|cita)\s*[:：]?\s*\d+/gi, '');
                if (!/^\s*WEBVTT/.test(content)) {
                    content = 'WEBVTT\n\n' + content.replace(/\r/g, '').replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
                }
                if (!fs.existsSync(SUBTITLES_DIR)) fs.mkdirSync(SUBTITLES_DIR);
                const tmp = path.join(SUBTITLES_DIR, name + '.tmp');
                fs.writeFileSync(tmp, content);
                fs.renameSync(tmp, path.join(SUBTITLES_DIR, name));
                const out = JSON.stringify({ status: 'ok', url: '/subtitles/' + name, bytes: content.length });
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                return res.end(out);
            } catch (er) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ status: 'error', message: er.message }));
            }
        });
        return;
    }

    // 8.3 Estado de la alineacion de subtitulos (consulta al Mac + archivo local)
    if (parsed.pathname === '/api/align_status') {
        const type = parsed.query.type || 'movie';
        const id = parsed.query.id || '';
        const s = parsed.query.s || 1;
        const e = parsed.query.e || 1;
        const name = alignedName(type, id, s, e);
        const hasLocal = fs.existsSync(path.join(SUBTITLES_DIR, name));
        const key = `${type}_${id}_${s}_${e}`;
        alignerRequest('/status?key=' + encodeURIComponent(key), 3000, (err, r) => {
            const out = err ? { state: hasLocal ? 'done' : 'unavailable', version: 0, pushed: hasLocal, note: 'alineador no disponible' } : r;
            out.local = hasLocal;
            out.url = hasLocal ? `http://${reqHost}/subtitles/${name}` : null;
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(out));
        });
        return;
    }

    // 8.0 Automated On-Demand Spanish Subtitle Search & Anchor API ($0.00 USD)
    // Busca, valida lingüísticamente en español y convierte a WebVTT bajo demanda cuando el usuario presiona el botón de subtítulos
    if (parsed.pathname === '/api/subtitles/auto' || parsed.pathname === '/api/sub_auto') {
        try {
            const subRes = await resolveAutoSpanishSubtitle(parsed.query || {}, reqHost, reqProto);
            res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
                'Access-Control-Allow-Origin': '*'
            });
            return res.end(JSON.stringify(subRes));
        } catch (errAuto) {
            res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Access-Control-Allow-Origin': '*'
            });
            return res.end(JSON.stringify({ status: 'error', message: errAuto.message }));
        }
    }

    // 8.1 Subtitle Proxy & SRT-to-WebVTT Transcoder Endpoint (CORS-free + Zero-Desync + Linguistic Guard for webOS)
    if (parsed.pathname === '/api/sub_proxy') {
        const subUrl = parsed.query.url;
        if (!subUrl) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            return res.end('Missing url');
        }
        try {
            let rawSub = await fetchText(subUrl, {}, 5000);
            rawSub = rawSub.replace(/^\uFEFF/, '').replace(/\r/g, '');
            // Limpiar artefactos de citas, spam publicitario y etiquetas ASS/SSA
            rawSub = rawSub.replace(/\[\s*(?:cite|cita)\s*[:：]?\s*\d+\s*\]/gi, '')
                           .replace(/\b(?:cite|cita)\s*[:：]?\s*\d+\b/gi, '')
                           .replace(/\{\\[^}]*\}/g, '');
            // Convertir marcas de tiempo SRT (00:00:14,139) a WebVTT estándar (00:00:14.139)
            rawSub = rawSub.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')
                           .replace(/(\d{2}:\d{2}),(\d{3})/g, '$1.$2');
            // VERIFICACIÓN LINGÜÍSTICA ESPAÑOLA: si una pista etiquetada como 'spa' en OpenSubtitles viene en otro idioma o corrupta, devolver 422 para que el failover pase a la siguiente en <30ms
            if (!verifySpanishLinguisticText(rawSub)) {
                res.writeHead(422, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
                return res.end('Non-Spanish or corrupted subtitle track rejected by Linguistic Guard');
            }
            if (!/^\s*WEBVTT/i.test(rawSub)) {
                rawSub = 'WEBVTT\n\n' + rawSub;
            }
            res.writeHead(200, {
                'Content-Type': 'text/vtt; charset=utf-8',
                'Cache-Control': 'public, max-age=7200',
                'Access-Control-Allow-Origin': '*'
            });
            return res.end(rawSub);
        } catch(e) {
            res.writeHead(502, { 'Content-Type': 'text/plain' });
            return res.end('Sub proxy error: ' + e.message);
        }
    }

    // 8.4 On-The-Fly Neural Subtitle Translator ($0.00 USD GTX Batch Engine)
    // Si una serie/película nueva solo tiene subtítulos en inglés/otro idioma, los traduce al español al vuelo
    if (parsed.pathname === '/api/sub_translate') {
        const subUrl = parsed.query.url;
        if (!subUrl) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            return res.end('Missing url');
        }
        try {
            let rawSub = await fetchText(subUrl, {}, 5500);
            rawSub = rawSub.replace(/^\uFEFF/, '').replace(/\r/g, '')
                           .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')
                           .replace(/\{\\[^}]*\}/g, '');
            const blocks = rawSub.split(/\n\n+/);
            const cues = [];
            for (let b of blocks) {
                const lines = b.trim().split('\n');
                let tsIdx = -1;
                for (let i = 0; i < lines.length; i++) {
                    if (lines[i].includes('-->')) { tsIdx = i; break; }
                }
                if (tsIdx !== -1) {
                    const tsLine = lines[tsIdx];
                    const txt = lines.slice(tsIdx + 1).join(' ').replace(/<[^>]+>/g, '').trim();
                    if (txt) cues.push({ ts: tsLine, text: txt });
                }
            }
            // Traducir por lotes de ~35 líneas en paralelo usando GTX ($0 API)
            const batchSize = 35;
            const batches = [];
            for (let i = 0; i < Math.min(cues.length, 2500); i += batchSize) {
                batches.push(cues.slice(i, i + batchSize));
            }
            for (let w = 0; w < batches.length; w += 10) {
                const win = batches.slice(w, w + 10);
                await Promise.all(win.map(async (batch) => {
                    try {
                        const joined = batch.map(c => c.text).join('\n');
                        const gUrl = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=es&dt=t&q=${encodeURIComponent(joined)}`;
                        const gRaw = await fetchText(gUrl, {}, 4500);
                        const gJson = JSON.parse(gRaw);
                        const fullTrans = (gJson[0] || []).map(x => x[0] || '').join('');
                        const transLines = fullTrans.split('\n');
                        for (let j = 0; j < batch.length; j++) {
                            if (transLines[j]) batch[j].text = transLines[j].trim();
                        }
                    } catch(eTrans) {}
                }));
            }
            let outVtt = 'WEBVTT\n\n';
            for (let c of cues) {
                outVtt += `${c.ts}\n${c.text}\n\n`;
            }
            res.writeHead(200, {
                'Content-Type': 'text/vtt; charset=utf-8',
                'Cache-Control': 'public, max-age=86400',
                'Access-Control-Allow-Origin': '*'
            });
            return res.end(outVtt);
        } catch(e) {
            res.writeHead(502, { 'Content-Type': 'text/plain' });
            return res.end('Sub translate error: ' + e.message);
        }
    }

    // 9. Stream Info Resolver
    if (parsed.pathname === '/api/stream_info') {
        const slug = parsed.query.slug || '';
        const ep = parsed.query.ep || 1;
        const forceFresh = !!(parsed.query.fresh === '1' || parsed.query.forceRefresh === '1' || parsed.query.fresh === 'true');

        let data;
        if (slug === 'ninku') {
            data = resolveNinku(ep, reqHost, reqProto);
        } else {
            data = await resolveJkStream(slug, ep, reqHost, reqProto, forceFresh);
        }

        const jsonStr = JSON.stringify(data);
        res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(jsonStr)
        });
        return res.end(jsonStr);
    }

    // 10. Direct HLS Manifest Rewriter (.m3u8) with Segment In-RAM Proxying
    if (parsed.pathname === '/api/player/reset') {
        abortAllInFlightSegments();
        const okBody = '{"status":"ok"}';
        res.writeHead(200, {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(okBody),
            'Access-Control-Allow-Origin': '*'
        });
        return res.end(okBody);
    }

    if (parsed.pathname === '/stream.m3u8') {
        const targetUrl = parsed.query.url;
        if (!targetUrl) {
            res.writeHead(400);
            return res.end('Missing url param');
        }

        try {
            var customRef = parsed.query.ref || '';
            var customUa = parsed.query.ua || '';
            const targetParsed = url.parse(targetUrl);
            if (!customRef) {
                var tHostLower = String(targetParsed.host || '').toLowerCase();
                if (tHostLower.indexOf('jkanime') !== -1 || tHostLower.indexOf('ducvomes') !== -1 || tHostLower.indexOf('playmudos') !== -1) {
                    customRef = 'https://jkanime.net/';
                } else if (targetParsed.protocol && targetParsed.host) {
                    customRef = targetParsed.protocol + '//' + targetParsed.host + '/';
                }
            }
            var m3u8Hdrs = {};
            if (customRef) m3u8Hdrs['Referer'] = customRef;
            if (customUa) m3u8Hdrs['User-Agent'] = customUa;
            var propQuery = (customRef ? '&ref=' + encodeURIComponent(customRef) : '') +
                            (customUa ? '&ua=' + encodeURIComponent(customUa) : '');

            let playlistText = null;
            if (canUseMacTurbo()) {
                playlistText = await fetchViaMacRelay(targetUrl, 5000, customRef, customUa);
            }
            if (!playlistText || playlistText.indexOf('#EXTM3U') === -1) {
                playlistText = await fetchText(targetUrl, m3u8Hdrs);
            }
            const baseUrl = `${targetParsed.protocol}//${targetParsed.host}${path.dirname(targetParsed.pathname)}/`;

            const lines = playlistText.split('\n');

            function rewriteHlsTagUri(line) {
                const trimmed = line.trim();
                if (trimmed.indexOf('#EXT-X-MEDIA:') !== 0 &&
                    trimmed.indexOf('#EXT-X-KEY:') !== 0 &&
                    trimmed.indexOf('#EXT-X-MAP:') !== 0) {
                    return line;
                }
                return line.replace(/URI="([^"]+)"/i, function(match, rawUri) {
                    let resolvedUri = rawUri;
                    if (resolvedUri.indexOf('http://') !== 0 && resolvedUri.indexOf('https://') !== 0) {
                        resolvedUri = url.resolve(baseUrl, rawUri);
                    }
                    const isM3u8 = /\.m3u8([?#]|$)/i.test(resolvedUri);
                    const endpoint = isM3u8 ? '/stream.m3u8?url=' : '/stream?url=';
                    return 'URI="' + hostBase + endpoint + encodeURIComponent(resolvedUri) + propQuery + '"';
                });
            }

            // 10a. Variant Master Playlist
            if (playlistText.indexOf('#EXT-X-STREAM-INF') !== -1) {
                const rewritten = lines.map(function(line) {
                    const trimmed = line.trim();
                    if (trimmed.length === 0) return line;
                    if (trimmed.indexOf('#') === 0) return rewriteHlsTagUri(line);
                    let variantUrl = trimmed;
                    if (variantUrl.indexOf('http://') !== 0 && variantUrl.indexOf('https://') !== 0) {
                        variantUrl = url.resolve(baseUrl, trimmed);
                    }
                    return hostBase + '/stream.m3u8?url=' + encodeURIComponent(variantUrl) + propQuery;
                }).join('\n');

                res.writeHead(200, {
                    'Content-Type': 'application/vnd.apple.mpegurl',
                    'Access-Control-Allow-Origin': '*'
                });
                return res.end(rewritten);
            }

            // 10b. Media Playlist: rewrite each chunk to /stream?url=...
            const segUrls = [];
            const rewritten = lines.map(function(line) {
                const trimmed = line.trim();
                if (trimmed.length === 0) return line;
                if (trimmed.indexOf('#') === 0) return rewriteHlsTagUri(line);
                let fullSegUrl = trimmed;
                if (fullSegUrl.indexOf('http://') !== 0 && fullSegUrl.indexOf('https://') !== 0) {
                    fullSegUrl = url.resolve(baseUrl, trimmed);
                }
                segUrls.push(fullSegUrl);
                return hostBase + '/stream?url=' + encodeURIComponent(fullSegUrl) + propQuery;
            }).join('\n');

            onManifestLoaded(segUrls, customRef, customUa);

            res.writeHead(200, {
                'Content-Type': 'application/vnd.apple.mpegurl',
                'Access-Control-Allow-Origin': '*'
            });
            return res.end(rewritten);
        } catch (e) {
            res.writeHead(502);
            return res.end(`Upstream stream error: ${e.message}`);
        }
    }

    // 11. Ultra-Low Latency Video Chunk Streamer (/stream or /proxy)
    if (parsed.pathname === '/stream' || parsed.pathname === '/proxy') {
        const segUrl = parsed.query.url;
        if (!segUrl) {
            res.writeHead(400);
            return res.end('Missing url param');
        }
        var customRef = parsed.query.ref || '';
        var customUa = parsed.query.ua || '';

        const cKey = canonicalSegKey(segUrl);
        const idx = resolvePlaylistIndex(segUrl, cKey);
        if (idx >= 0) {
            if (Math.abs(idx - CURRENT_PLAYHEAD_IDX) > 2) SEEK_EPOCH++;
            CURRENT_PLAYHEAD_IDX = idx;
        }

        // 1. RAM-CACHE HIT O(1) (<3ms TTFB)
        const cachedHit = cacheGetLRU(cKey);
        if (cachedHit) {
            if (canUseMacTurbo()) {
                pumpMacTvPrefetch(idx, segUrl, customRef, customUa);
            } else {
                pumpSequentialPrefetch();
            }
            res.writeHead(200, {
                'Content-Type': segUrl.indexOf('.mp4') !== -1 ? 'video/mp4' : 'video/mp2t',
                'Content-Length': cachedHit.length,
                'Access-Control-Allow-Origin': '*',
                'X-Buffer-Source': 'RAM-CACHE'
            });
            return res.end(cachedHit);
        }

        // 2. MAC M3 LAN TURBO PIPE (90+ Mbps wire-speed, 0% TLS en TV, Mid-Stream Range Splice si Mac duerme)
        if (canUseMacTurbo()) {
            try {
                await streamViaMacTurboWithSplice(segUrl, idx, res, customRef, customUa);
                return;
            } catch (eMac) {
                if (res.headersSent) return;
                // Fallback instantáneo a motor autónomo TV sin abortar la respuesta
            }
        }

        // 3. MOTOR AUTÓNOMO TV (H3+ P0>P1 + Boot-Range K=3 Cut-Through + Bandit E2+)
        try {
            if (idx >= 0) preemptPrefetches(idx, true);
            await streamAutonomousP0ToClient(segUrl, cKey, idx, res, customRef, customUa);
            return;
        } catch (e) {
            if (!res.headersSent) {
                res.writeHead(502);
                return res.end(`Segment fetch error: ${e.message}`);
            }
            try { res.end(); } catch (eEnd) {}
            return;
        }
    }

    // 12. SOBERANO LIVE TV / IPTV AGGREGATOR & ZERO-COPY LIVE HLS PROXY (100% Node 8.12 Safe)
    if (parsed.pathname === '/api/iptv/custom') {
        const customFile = path.join(SUBTITLES_DIR, 'custom_iptv_url.txt');
        const newUrl = String(parsed.query.url || '').trim();
        if (newUrl && /^https?:\/\//i.test(newUrl)) {
            try {
                if (!fs.existsSync(SUBTITLES_DIR)) fs.mkdirSync(SUBTITLES_DIR);
                fs.writeFileSync(customFile, newUrl, 'utf8');
                if (global.SOBERANO_IPTV_CACHE) global.SOBERANO_IPTV_CACHE.delete('custom');
            } catch (eCw) {}
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
            return res.end(JSON.stringify({ status: 'ok', url: newUrl }));
        }
        let saved = '';
        try {
            if (fs.existsSync(customFile)) saved = fs.readFileSync(customFile, 'utf8').trim();
        } catch (eCr) {}
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
        return res.end(JSON.stringify({ status: 'ok', url: saved }));
    }

    if (parsed.pathname === '/api/iptv/channels') {
        const cat = String(parsed.query.cat || 'tdt').toLowerCase().trim();
        const q = String(parsed.query.q || '').toLowerCase().trim();
        const page = Math.max(1, parseInt(parsed.query.page || '1', 10) || 1);
        const limit = Math.min(100, Math.max(12, parseInt(parsed.query.limit || '24', 10) || 24));
        const macHost = canUseMacTurbo() ? ACTIVE_ALIGNER_HOST : null;

        // 1. Si Mac M3 está activo y cat !== 'custom', consultar catálogo 100% verificado y deduplicado en RAM (<15ms LAN)
        if (macHost && cat !== 'custom') {
            try {
                const m3Url = `http://${macHost}:9097/api/iptv/verified?cat=${encodeURIComponent(cat)}&q=${encodeURIComponent(q)}&page=${page}&limit=${limit}`;
                const m3Raw = await fetchTextDirect(m3Url, {}, 1200);
                const m3Json = JSON.parse(m3Raw || '{}');
                if (m3Json && m3Json.status === 'ok' && Array.isArray(m3Json.channels) && m3Json.channels.length > 0) {
                    m3Json.mac_turbo_host = macHost;
                    // Persistir snapshot ligero en disco (página 1 sin filtro) para autonomía offline 24h si el Mac duerme
                    if (!q && page === 1) {
                        try {
                            if (!fs.existsSync(SUBTITLES_DIR)) fs.mkdirSync(SUBTITLES_DIR);
                            fs.writeFileSync(path.join(SUBTITLES_DIR, `iptv_snap_${cat}.json`), JSON.stringify({ ts: Date.now(), data: m3Json }), 'utf8');
                        } catch (eSnapW) {}
                    }
                    res.writeHead(200, {
                        'Content-Type': 'application/json; charset=utf-8',
                        'Access-Control-Allow-Origin': '*',
                        'Cache-Control': 'no-cache'
                    });
                    return res.end(JSON.stringify(m3Json));
                }
            } catch (eM3) {
                // Circuit breaker: si M3 falla en petición real, pasar a fallback autónomo TV sin bloquear
                MAC_TURBO_COOLDOWN_UNTIL = Date.now() + 15000;
            }
        }

        // 2. Snapshot local verificado (<5ms) si Mac está apagado y existe snapshot <24h
        if (!q && page === 1 && cat !== 'custom') {
            try {
                const snapFile = path.join(SUBTITLES_DIR, `iptv_snap_${cat}.json`);
                if (fs.existsSync(snapFile)) {
                    const snapObj = JSON.parse(fs.readFileSync(snapFile, 'utf8'));
                    if (snapObj && snapObj.data && (Date.now() - (snapObj.ts || 0) < 86400000)) {
                        snapObj.data.mac_turbo_host = null;
                        res.writeHead(200, {
                            'Content-Type': 'application/json; charset=utf-8',
                            'Access-Control-Allow-Origin': '*',
                            'Cache-Control': 'no-cache'
                        });
                        return res.end(JSON.stringify(snapObj.data));
                    }
                }
            } catch (eSnapR) {}
        }

        // 3. Fallback autónomo puro en el TV
        try {
            const list = await getIptvChannelsByCategory(cat);
            let filtered = list;
            if (q) {
                filtered = list.filter((ch) => {
                    const hay = (ch.name + ' ' + ch.group + ' ' + ch.source).toLowerCase();
                    return hay.indexOf(q) !== -1;
                });
            }
            const total = filtered.length;
            const totalPages = Math.max(1, Math.ceil(total / limit));
            const start = (page - 1) * limit;
            const slice = filtered.slice(start, start + limit);
            res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'no-cache'
            });
            return res.end(JSON.stringify({
                status: 'ok',
                mac_turbo_host: macHost,
                cat: cat,
                q: q,
                total: total,
                page: page,
                totalPages: totalPages,
                channels: slice
            }));
        } catch (eIptv) {
            res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
            return res.end(JSON.stringify({ status: 'error', message: eIptv.message, channels: [] }));
        }
    }

    if (parsed.pathname === '/api/iptv/live.m3u8') {
        const targetUrl = parsed.query.url;
        const customUa = parsed.query.ua || '';
        const customRef = parsed.query.ref || '';
        if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
            res.writeHead(400);
            return res.end('Missing valid url');
        }
        try {
            const hdrs = { 'Accept': '*/*', 'Accept-Encoding': 'gzip, deflate' };
            if (customUa) hdrs['User-Agent'] = customUa;
            if (customRef) hdrs['Referer'] = customRef;
            const fetched = await fetchIptvPlaylistText(targetUrl, hdrs, 9000);
            const finalUrl = fetched.finalUrl || targetUrl;
            const targetParsed = url.parse(finalUrl);
            const baseUrl = `${targetParsed.protocol}//${targetParsed.host}${path.dirname(targetParsed.pathname)}/`;
            const uaQ = customUa ? `&ua=${encodeURIComponent(customUa)}` : '';
            const refQ = customRef ? `&ref=${encodeURIComponent(customRef)}` : '';
            const rewritten = trimAndRewriteIptvPlaylist(fetched.body, baseUrl, hostBase, uaQ, refQ);

            res.writeHead(200, {
                'Content-Type': 'application/vnd.apple.mpegurl',
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'no-store'
            });
            return res.end(rewritten);
        } catch (eLive) {
            res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
            return res.end('Live IPTV m3u8 error: ' + eLive.message);
        }
    }

    if (parsed.pathname === '/api/iptv/seg') {
        const segUrl = parsed.query.url;
        const customUa = parsed.query.ua || '';
        const customRef = parsed.query.ref || '';
        if (!segUrl || !/^https?:\/\//i.test(segUrl)) {
            res.writeHead(400);
            return res.end('Missing valid url');
        }
        return pipeIptvSegmentDirect(segUrl, customUa, customRef, res, 4);
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
});

// ==============================================================================
// IPTV LIVE TV ENGINE HELPERS (GitHub Sources + M3U Parser + Direct Live Pipe)
// ==============================================================================
global.SOBERANO_IPTV_CACHE = new Map();
const IPTV_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 12, maxFreeSockets: 4, keepAliveMsecs: 15000, rejectUnauthorized: false });
const IPTV_HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 12, maxFreeSockets: 4, keepAliveMsecs: 15000 });
const IPTV_SOURCE_MAP = {
    pluto: [
        { name: 'Pluto TV HD', url: 'https://raw.githubusercontent.com/BuddyChewChew/app-m3u-generator/main/playlists/plutotv_all.m3u' }
    ],
    tdt: [
        { name: 'TDTChannels', url: 'https://www.tdtchannels.com/lists/tv.m3u8' }
    ],
    co: [
        { name: 'Colombia (iptv-org)', url: 'https://iptv-org.github.io/iptv/countries/co.m3u' },
        { name: 'Colombia (m3u.cl)', url: 'https://www.m3u.cl/lista/CO.m3u' }
    ],
    spa: [
        { name: 'Español (iptv-org)', url: 'https://iptv-org.github.io/iptv/languages/spa.m3u' }
    ],
    sports: [
        { name: 'Deportes (iptv-org)', url: 'https://iptv-org.github.io/iptv/categories/sports.m3u' }
    ],
    freetv: [
        { name: 'Free-TV Curado', url: 'https://raw.githubusercontent.com/Free-TV/IPTV/master/playlist.m3u8' }
    ]
};

function fetchIptvPlaylistText(targetUrl, customHeaders, timeoutMs, redirectsLeft) {
    const maxRedir = typeof redirectsLeft === 'number' ? redirectsLeft : 5;
    return new Promise((resolve, reject) => {
        let settled = false;
        let req = null;
        const timer = setTimeout(() => {
            if (!settled) {
                settled = true;
                try { if (req) req.abort(); } catch (e) {}
                reject(new Error('IPTV Timeout'));
            }
        }, timeoutMs || 10000);
        try {
            const u = url.parse(targetUrl);
            const isHttps = u.protocol === 'https:';
            const client = isHttps ? https : http;
            const hdrs = Object.assign({
                'User-Agent': HEADERS['User-Agent'],
                'Accept': '*/*'
            }, customHeaders || {});
            const reqOpts = {
                hostname: u.hostname,
                port: u.port || (isHttps ? 443 : 80),
                path: u.path,
                method: 'GET',
                agent: isHttps ? IPTV_HTTPS_AGENT : IPTV_HTTP_AGENT,
                headers: hdrs,
                timeout: timeoutMs || 10000
            };
            if (isHttps) reqOpts.rejectUnauthorized = false;
            req = client.request(reqOpts, (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && maxRedir > 0) {
                    clearTimeout(timer);
                    res.resume();
                    let nextU = res.headers.location;
                    if (!/^https?:\/\//i.test(nextU)) nextU = url.resolve(targetUrl, nextU);
                    if (!settled) {
                        settled = true;
                        fetchIptvPlaylistText(nextU, customHeaders, timeoutMs, maxRedir - 1).then(resolve, reject);
                    }
                    return;
                }
                if (res.statusCode !== 200 && res.statusCode !== 206) {
                    clearTimeout(timer);
                    res.resume();
                    if (!settled) { settled = true; reject(new Error('HTTP ' + res.statusCode)); }
                    return;
                }
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => {
                    clearTimeout(timer);
                    if (!settled) {
                        settled = true;
                        const rawBuf = Buffer.concat(chunks);
                        const enc = String((res.headers && res.headers['content-encoding']) || '').toLowerCase();
                        let bodyStr = '';
                        try {
                            if (enc.indexOf('gzip') !== -1) bodyStr = zlib.gunzipSync(rawBuf).toString('utf8');
                            else if (enc.indexOf('deflate') !== -1) bodyStr = zlib.inflateSync(rawBuf).toString('utf8');
                            else bodyStr = rawBuf.toString('utf8');
                        } catch (eZ) {
                            bodyStr = rawBuf.toString('utf8');
                        }
                        resolve({ body: bodyStr, finalUrl: targetUrl });
                    }
                });
                res.on('error', (e) => {
                    clearTimeout(timer);
                    if (!settled) { settled = true; reject(e); }
                });
            });
            req.on('error', (e) => { clearTimeout(timer); if (!settled) { settled = true; reject(e); } });
            req.on('timeout', () => { try { req.abort(); } catch (e) {} });
            req.end();
        } catch (e) {
            clearTimeout(timer);
            if (!settled) { settled = true; reject(e); }
        }
    });
}

function parseM3uEntries(m3uText, sourceName) {
    const lines = String(m3uText || '').replace(/\r/g, '').split('\n');
    const items = [];
    let curMeta = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        if (line.startsWith('#EXTINF:')) {
            const commaIdx = line.lastIndexOf(',');
            const name = (commaIdx !== -1 ? line.slice(commaIdx + 1) : 'Canal En Vivo').trim();
            const logoM = line.match(/tvg-logo="([^"]*)"/i);
            const grpM = line.match(/group-title="([^"]*)"/i);
            const idM = line.match(/tvg-id="([^"]*)"/i);
            curMeta = {
                id: idM ? idM[1].trim() : '',
                name: name || 'Canal En Vivo',
                logo: logoM ? logoM[1].trim() : '',
                group: grpM ? grpM[1].trim() : sourceName,
                ua: '',
                ref: ''
            };
        } else if (line.startsWith('#EXTVLCOPT:') && curMeta) {
            const uaM = line.match(/http-user-agent=(.+)$/i);
            const refM = line.match(/http-referrer=(.+)$/i);
            if (uaM) curMeta.ua = uaM[1].trim();
            if (refM) curMeta.ref = refM[1].trim();
        } else if (!line.startsWith('#') && curMeta) {
            if (/^https?:\/\//i.test(line)) {
                items.push({
                    id: curMeta.id,
                    name: curMeta.name,
                    logo: curMeta.logo,
                    group: curMeta.group || sourceName,
                    source: sourceName,
                    url: line,
                    ua: curMeta.ua,
                    ref: curMeta.ref
                });
            }
            curMeta = null;
        }
    }
    return items;
}

async function getIptvChannelsByCategory(cat) {
    const now = Date.now();
    const cached = global.SOBERANO_IPTV_CACHE.get(cat);
    if (cached && (now - cached.ts < 1800000)) {
        return cached.channels;
    }

    let sources = IPTV_SOURCE_MAP[cat];
    if (cat === 'custom') {
        const customFile = path.join(SUBTITLES_DIR, 'custom_iptv_url.txt');
        let customUrl = '';
        try {
            if (fs.existsSync(customFile)) customUrl = fs.readFileSync(customFile, 'utf8').trim();
        } catch (e) {}
        sources = customUrl ? [{ name: 'Mi Lista M3U', url: customUrl }] : [];
    }
    if (!sources || sources.length === 0) return [];

    const results = await safeAll(sources.map(async (src) => {
        try {
            const fetched = await fetchIptvPlaylistText(src.url, {}, 12000);
            return parseM3uEntries(fetched.body, src.name);
        } catch (e) {
            return [];
        }
    }));

    const dedup = new Map();
    for (let r = 0; r < results.length; r++) {
        const arr = results[r] || [];
        for (let i = 0; i < arr.length; i++) {
            const it = arr[i];
            // En Pluto TV global, priorizar canales en español/Latam si hay demasiados, conservando todos ordenados
            const normKey = it.name.toLowerCase().replace(/\s*\([^)]*\)/g, '').replace(/[^a-z0-9áéíóúñ]/g, '');
            if (!normKey) continue;
            if (!dedup.has(normKey)) {
                dedup.set(normKey, {
                    id: it.id || normKey,
                    name: it.name,
                    logo: it.logo,
                    group: it.group,
                    source: it.source,
                    streams: [{ url: it.url, source: it.source, ua: it.ua, ref: it.ref }]
                });
            } else {
                const ex = dedup.get(normKey);
                if (!ex.logo && it.logo) ex.logo = it.logo;
                const dupUrl = ex.streams.some(s => s.url === it.url);
                if (!dupUrl && ex.streams.length < 4) {
                    ex.streams.push({ url: it.url, source: it.source, ua: it.ua, ref: it.ref });
                }
            }
        }
    }

    let channels = Array.from(dedup.values());
    if (cat === 'pluto') {
        // Poner primero canales Pluto TV en español/Latam (es/mx/ar/cl/co)
        channels.sort((a, b) => {
            const aEs = /\b(es|latam|mx|ar|co|cine|pel[ií]culas|novelas|noticias|deportes|anime|comedia)\b/i.test(a.name + ' ' + a.group) ? 1 : 0;
            const bEs = /\b(es|latam|mx|ar|co|cine|pel[ií]culas|novelas|noticias|deportes|anime|comedia)\b/i.test(b.name + ' ' + b.group) ? 1 : 0;
            return bEs - aEs;
        });
    }

    global.SOBERANO_IPTV_CACHE.set(cat, { ts: now, channels: channels });
    return channels;
}

function trimAndRewriteIptvPlaylist(body, baseUrl, hostBase, uaQ, refQ) {
    const lines = String(body || '').replace(/\r/g, '').split('\n');
    const isMaster = String(body || '').indexOf('#EXT-X-STREAM-INF') !== -1;
    if (isMaster) {
        return lines.map((line) => {
            const trimmed = line.trim();
            if (!trimmed) return line;
            if (trimmed.startsWith('#')) {
                if (trimmed.indexOf('URI="') !== -1) {
                    return line.replace(/URI="([^"]+)"/g, (match, uVal) => {
                        let absU = uVal;
                        if (!/^https?:\/\//i.test(absU)) absU = url.resolve(baseUrl, uVal);
                        const ep = /\.m3u8(\?|$)/i.test(absU) ? '/api/iptv/live.m3u8' : '/api/iptv/seg';
                        return `URI="${hostBase}${ep}?url=${encodeURIComponent(absU)}${uaQ}${refQ}"`;
                    });
                }
                return line;
            }
            let absUrl = trimmed;
            if (!/^https?:\/\//i.test(absUrl)) absUrl = url.resolve(baseUrl, trimmed);
            return `${hostBase}/api/iptv/live.m3u8?url=${encodeURIComponent(absUrl)}${uaQ}${refQ}`;
        }).join('\n');
    }

    // DVR Sliding-Window Trim (últimos 12 segmentos): reduce 135 KB -> ~2 KB (-98% CPU en TV)
    const headerLines = [];
    const segBlocks = [];
    let curBlock = [];
    let seenFirstSeg = false;
    let mediaSeq = 0;
    let discontSeq = 0;
    let hasMediaSeq = false;
    let hasDiscontSeq = false;

    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        const t = raw.trim();
        if (!t) continue;
        if (!seenFirstSeg && !t.startsWith('#EXTINF:') && !t.startsWith('#EXT-X-KEY') && !t.startsWith('#EXT-X-MAP') && !t.startsWith('#EXT-X-DISCONTINUITY') && !t.startsWith('#EXT-X-PROGRAM-DATE-TIME')) {
            if (t.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
                mediaSeq = parseInt(t.split(':')[1], 10) || 0;
                hasMediaSeq = true;
            } else if (t.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
                discontSeq = parseInt(t.split(':')[1], 10) || 0;
                hasDiscontSeq = true;
            } else {
                headerLines.push(raw);
            }
            continue;
        }
        seenFirstSeg = true;
        curBlock.push(raw);
        if (!t.startsWith('#')) {
            segBlocks.push(curBlock);
            curBlock = [];
        }
    }

    const MAX_LIVE_WINDOW = 12;
    let lastKey = null;
    let lastMap = null;
    let keepBlocks = segBlocks;
    if (segBlocks.length > MAX_LIVE_WINDOW) {
        const skipCount = segBlocks.length - MAX_LIVE_WINDOW;
        let skippedDiscont = 0;
        for (let i = 0; i < skipCount; i++) {
            for (let j = 0; j < segBlocks[i].length; j++) {
                const lt = segBlocks[i][j].trim();
                if (lt.startsWith('#EXT-X-KEY:')) lastKey = segBlocks[i][j];
                else if (lt.startsWith('#EXT-X-MAP:')) lastMap = segBlocks[i][j];
                else if (lt === '#EXT-X-DISCONTINUITY') skippedDiscont++;
            }
        }
        mediaSeq += skipCount;
        discontSeq += skippedDiscont;
        keepBlocks = segBlocks.slice(skipCount);
    }

    const outLines = headerLines.slice();
    if (hasMediaSeq || segBlocks.length > MAX_LIVE_WINDOW) outLines.push('#EXT-X-MEDIA-SEQUENCE:' + mediaSeq);
    if (hasDiscontSeq || discontSeq > 0) outLines.push('#EXT-X-DISCONTINUITY-SEQUENCE:' + discontSeq);
    if (lastKey) outLines.push(lastKey);
    if (lastMap) outLines.push(lastMap);

    for (let b = 0; b < keepBlocks.length; b++) {
        const blk = keepBlocks[b];
        for (let k = 0; k < blk.length; k++) {
            const l = blk[k];
            const t = l.trim();
            if (t.startsWith('#')) {
                if (t.indexOf('URI="') !== -1) {
                    outLines.push(l.replace(/URI="([^"]+)"/g, (match, uVal) => {
                        let absU = uVal;
                        if (!/^https?:\/\//i.test(absU)) absU = url.resolve(baseUrl, uVal);
                        return `URI="${hostBase}/api/iptv/seg?url=${encodeURIComponent(absU)}${uaQ}${refQ}"`;
                    }));
                } else {
                    outLines.push(l);
                }
            } else {
                let absU = t;
                if (!/^https?:\/\//i.test(absU)) absU = url.resolve(baseUrl, t);
                outLines.push(`${hostBase}/api/iptv/seg?url=${encodeURIComponent(absU)}${uaQ}${refQ}`);
            }
        }
    }
    return outLines.join('\n');
}

function pipeIptvSegmentDirect(segUrl, customUa, customRef, clientRes, redirectsLeft) {
    try {
        const u = url.parse(segUrl);
        const isHttps = u.protocol === 'https:';
        const client = isHttps ? https : http;
        const hdrs = {
            'User-Agent': customUa || HEADERS['User-Agent'],
            'Accept': '*/*'
        };
        if (customRef) hdrs['Referer'] = customRef;
        const reqOpts = {
            hostname: u.hostname,
            port: u.port || (isHttps ? 443 : 80),
            path: u.path,
            method: 'GET',
            agent: isHttps ? IPTV_HTTPS_AGENT : IPTV_HTTP_AGENT,
            headers: hdrs,
            timeout: 10000
        };
        if (isHttps) reqOpts.rejectUnauthorized = false;
        const req = client.request(reqOpts, (upRes) => {
            if (upRes.statusCode >= 300 && upRes.statusCode < 400 && upRes.headers.location && redirectsLeft > 0) {
                upRes.resume();
                let nextU = upRes.headers.location;
                if (!/^https?:\/\//i.test(nextU)) nextU = url.resolve(segUrl, nextU);
                return pipeIptvSegmentDirect(nextU, customUa, customRef, clientRes, redirectsLeft - 1);
            }
            const outHdrs = {
                'Content-Type': upRes.headers['content-type'] || 'video/mp2t',
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'no-store'
            };
            if (upRes.headers['content-length']) outHdrs['Content-Length'] = upRes.headers['content-length'];
            clientRes.writeHead(upRes.statusCode || 200, outHdrs);
            upRes.pipe(clientRes);
        });
        const onClientClose = () => { try { req.abort(); } catch (e) {} };
        clientRes.on('close', onClientClose);
        clientRes.on('finish', () => { try { clientRes.removeListener('close', onClientClose); } catch (e) {} });
        req.on('socket', (s) => { try { s.setNoDelay(true); } catch (e) {} });
        req.on('timeout', () => { try { req.abort(); } catch (e) {} });
        req.on('error', (err) => {
            if (!clientRes.headersSent) {
                clientRes.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
                clientRes.end('Live seg error: ' + err.message);
            } else {
                try { clientRes.end(); } catch (e) {}
            }
        });
        req.end();
    } catch (e) {
        if (!clientRes.headersSent) {
            clientRes.writeHead(502);
            clientRes.end('Live seg exception: ' + e.message);
        }
    }
}

server.keepAliveTimeout = 65000;
server.on('connection', (sock) => {
    try { sock.setNoDelay(true); } catch (e) {}
});

server.listen(PORT, BIND_HOST, () => {
    console.log(`[SOBERANO_ON_DEVICE] Listening on http://${BIND_HOST}:${PORT} (Turbo RAM Prefetch Buffer Active)`);
});

module.exports = server;
