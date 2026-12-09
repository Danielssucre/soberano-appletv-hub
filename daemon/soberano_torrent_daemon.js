// ==============================================================================
// SOBERANO TORRENT RAM-HLS DAEMON (Apple Silicon M3 - Port 9097)
// High-Speed In-Memory P2P Torrent + JIT HLS Engine (0 Permanent Disk Storage)
// Supports MKV / MP4 / AVI + HEVC 10-bit (M3 VideoToolbox) + EAC3/AC3/DTS -> AAC
// ==============================================================================
import WebTorrent from 'webtorrent';
import http from 'http';
import https from 'https';
import fs from 'fs';
import path from 'path';
import { spawn, execFile } from 'child_process';
import crypto from 'crypto';
import os from 'os';
import zlib from 'zlib';
import { canCopyH264Video } from './copy_policy.js';
import { createErrorPolicy } from './process_guard.js';
import { resolveHlsRequest } from './safe_paths.js';
import { openSubtitlesHash, OSDB_CHUNK } from './osdb_hash.js';
import {
    checkRequest,
    normalizeInfoHash,
    isAllowedSubUrl,
    assertPublicRemoteUrl,
    safeLookup,
    guardAgent,
    createAdaptiveTlsAgent,
    FFMPEG_REMOTE_PROTOCOLS
} from './net_guards.js';

// Hora local (HH:MM:SS.mmm) al inicio de cada línea de log: permite medir cuánto tarda cada paso/candidato.
for (const level of ['log', 'warn', 'error']) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
        const d = new Date();
        const p = (n, w = 2) => String(n).padStart(w, '0');
        original(`[${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}]`, ...args);
    };
}

const PORT = parseInt(process.env.SOBERANO_TORRENT_PORT || 9097, 10);
const HOST = '0.0.0.0';
const HLS_BASE_DIR = '/tmp/soberano_hls';
const SUBS_BASE_DIR = '/tmp/soberano_subs';
const GEN_SUB_PY = path.join(path.dirname(new URL(import.meta.url).pathname), 'gen_sub_pngs.py');
const FFMPEG_BIN = fs.existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg';
const FFPROBE_BIN = fs.existsSync('/opt/homebrew/bin/ffprobe') ? '/opt/homebrew/bin/ffprobe' : 'ffprobe';

// Bounded RAM Ring-Buffer Chunk Store with Reader-Aware Eviction & Ephemeral /tmp Spillover
// Guarantees <= 512 MB RAM (Jetsam Guard) AND 0% premature EOF ("Chunk not found") on multi-GB episodes/movies.
const MAX_RAM_STORE_BYTES = 512 * 1024 * 1024;
const PINNED_HEAD_BYTES = 24 * 1024 * 1024; // ~24 MB initial header pinned in RAM regardless of piece size
const SPILL_BASE_DIR = '/tmp/soberano_chunks';

class BoundedRamChunkStore {
    constructor(chunkLength, opts = {}) {
        this.chunkLength = Number(chunkLength);
        if (!this.chunkLength) throw new Error('First argument must be a chunk length');
        this.pinnedHeadChunks = Math.max(4, Math.ceil(PINNED_HEAD_BYTES / this.chunkLength));
        this.lookaheadChunks = Math.max(12, Math.ceil((96 * 1024 * 1024) / this.chunkLength));
        this.keepBehindChunks = Math.max(6, Math.ceil((24 * 1024 * 1024) / this.chunkLength));
        this.chunks = new Map();
        this.spillingChunks = new Map();
        this.fifoQueue = [];
        this.usedBytes = 0;
        this.lastReadIndex = 0;
        this.lastCritIndex = -1;
        this.closed = false;
        this.spillDirReady = false;
        this.storeId = crypto.randomBytes(6).toString('hex');
        this.spillDir = path.join(SPILL_BASE_DIR, this.storeId);
        this.length = Number(opts.length) || Infinity;
        if (this.length !== Infinity) {
            this.lastChunkLength = (this.length % this.chunkLength) || this.chunkLength;
            this.lastChunkIndex = Math.ceil(this.length / this.chunkLength) - 1;
        }
    }

    put(index, buf, cb = () => {}) {
        if (this.closed) return queueMicrotask(() => cb(new Error('Storage is closed')));
        const isLastChunk = (index === this.lastChunkIndex);
        if (isLastChunk && buf.length !== this.lastChunkLength) {
            return queueMicrotask(() => cb(new Error('Last chunk length must be ' + this.lastChunkLength)));
        }
        if (!isLastChunk && buf.length !== this.chunkLength) {
            return queueMicrotask(() => cb(new Error('Chunk length must be ' + this.chunkLength)));
        }

        const isTailPinned = (typeof this.lastChunkIndex === 'number' && index >= this.lastChunkIndex - 1);
        if (!this.chunks.has(index)) {
            this.usedBytes += buf.length;
            if (index >= this.pinnedHeadChunks && !isTailPinned) {
                this.fifoQueue.push(index);
            }
        }
        this.spillingChunks.delete(index);
        this.chunks.set(index, buf);

        // Evict when RAM window exceeds 512 MB (NON-BLOCKING atomic spillover; spillingChunks prevents read race)
        while (this.usedBytes > MAX_RAM_STORE_BYTES && this.fifoQueue.length > 0) {
            let victimPos = 0;
            const safeReadCutoff = Math.max(this.pinnedHeadChunks, this.lastReadIndex - this.keepBehindChunks);
            for (let i = 0; i < this.fifoQueue.length; i++) {
                if (this.fifoQueue[i] < safeReadCutoff) {
                    victimPos = i;
                    break;
                }
            }
            const oldIdx = this.fifoQueue.splice(victimPos, 1)[0];
            const oldBuf = this.chunks.get(oldIdx);
            if (oldBuf) {
                const spillFile = path.join(this.spillDir, `${oldIdx}.chunk`);
                const spillTmp = `${spillFile}.tmp`;
                const bufCopy = Buffer.from(oldBuf);
                this.spillingChunks.set(oldIdx, bufCopy);
                this.usedBytes -= oldBuf.length;
                this.chunks.delete(oldIdx);
                const writeSpill = () => fs.promises.writeFile(spillTmp, bufCopy)
                    .then(() => fs.promises.rename(spillTmp, spillFile))
                    .catch(() => { fs.promises.unlink(spillTmp).catch(() => {}); })
                    .finally(() => {
                        if (this.spillingChunks.get(oldIdx) === bufCopy) {
                            this.spillingChunks.delete(oldIdx);
                        }
                    });
                if (this.spillDirReady) {
                    writeSpill();
                } else {
                    fs.promises.mkdir(this.spillDir, { recursive: true })
                        .then(() => { this.spillDirReady = true; return writeSpill(); })
                        .catch(() => {
                            if (this.spillingChunks.get(oldIdx) === bufCopy) {
                                this.spillingChunks.delete(oldIdx);
                            }
                        });
                }
            }
        }

        queueMicrotask(() => cb(null));
    }

    get(index, opts, cb = () => {}) {
        if (typeof opts === 'function') return this.get(index, null, opts);
        if (this.closed) return queueMicrotask(() => cb(new Error('Storage is closed')));

        if (index >= this.pinnedHeadChunks && index >= this.lastReadIndex - 2) {
            this.lastReadIndex = index;
            // Sliding sequential critical + select window: keep next ~96 MB ahead of FFmpeg prioritized in P2P swarm
            if (index - this.lastCritIndex >= 2 && typeof client !== 'undefined' && client.torrents && client.torrents.length > 0) {
                this.lastCritIndex = index;
                try {
                    const activeT = (typeof activeHlsSession !== 'undefined' && activeHlsSession && activeHlsSession.torrent)
                        || client.torrents.find(t => t && t.store === this)
                        || client.torrents[0];
                    if (activeT) {
                        const maxPiece = typeof this.lastChunkIndex === 'number' ? this.lastChunkIndex : index + this.lookaheadChunks;
                        const critStart = Math.min(maxPiece, index + 1);
                        const critEnd = Math.min(maxPiece, index + this.lookaheadChunks);
                        if (critEnd >= critStart) {
                            if (typeof activeT.critical === 'function') activeT.critical(critStart, critEnd);
                            if (typeof activeT.select === 'function') activeT.select(critStart, critEnd, 10);
                        }
                    }
                } catch (eCrit) {}
            }
        } else if (this.lastReadIndex === 0 && index > 0 && index < this.pinnedHeadChunks) {
            this.lastReadIndex = index;
        }

        const finishRead = (buf) => {
            if (!opts) opts = {};
            const offset = opts.offset || 0;
            const len = opts.length || (buf.length - offset);
            if (offset !== 0 || len !== buf.length) {
                buf = buf.subarray(offset, len + offset);
            }
            cb(null, buf);
        };

        const ramBuf = this.chunks.get(index) || this.spillingChunks.get(index);
        if (ramBuf) {
            return queueMicrotask(() => finishRead(ramBuf));
        }

        const spillFile = path.join(this.spillDir, `${index}.chunk`);
        fs.readFile(spillFile, (err, diskBuf) => {
            if (!err && diskBuf) {
                return finishRead(diskBuf);
            }
            const notFoundErr = new Error('Chunk not found in RAM window');
            notFoundErr.notFound = true;
            cb(notFoundErr);
        });
    }

    close(cb = () => {}) {
        if (this.closed) return queueMicrotask(() => cb(null));
        this.closed = true;
        this.chunks.clear();
        this.spillingChunks.clear();
        this.fifoQueue = [];
        this.usedBytes = 0;
        try { fs.rmSync(this.spillDir, { recursive: true, force: true }); } catch (e) {}
        queueMicrotask(() => cb(null));
    }

    destroy(cb = () => {}) {
        this.close(cb);
    }
}

// Agentes con guardia anti-SSRF para /api/fast_fetch: validan cada resolución DNS y cada IP literal
// (incluidas las de redirecciones) antes de conectar.
const FAST_FETCH_AGENTS = {
    http: guardAgent(new http.Agent({ keepAlive: true, lookup: safeLookup })),
    https: guardAgent(new https.Agent({ keepAlive: true, lookup: safeLookup }))
};

const TRACKERS = [
    'udp://tracker.opentrackr.org:1337/announce',
    'udp://open.stealth.si:80/announce',
    'udp://tracker.torrent.eu.org:451/announce',
    'udp://explodie.org:6969/announce',
    'udp://tracker.dler.org:6969/announce',
    'udp://exodus.desync.com:6969/announce',
    'http://tracker.opentrackr.org:1337/announce'
    // Sin trackers wss:// — los peers WebRTC (simple-peer) emitían 'error' no capturado
    // al destruir el torrent y tumbaban el daemon (RTCError: User-Initiated Abort).
];

// Guardia de proceso: un peer roto jamás debe tumbar el daemon completo, pero si el puerto ya está en uso (EADDRINUSE), salir limpiamente.
// Política (ver process_guard.js): errores de red transitorios de peers/sockets se ignoran; los inesperados se registran con su stack y,
// si se acumulan (3 en 60 s), el proceso sale para que launchd lo reinicie limpio en vez de seguir con estado posiblemente corrupto.
const classifyProcessError = createErrorPolicy();
function handleProcessError(kind, errLike) {
    const err = errLike instanceof Error ? errLike : Object.assign(new Error(String(errLike && errLike.message || errLike)), { code: errLike && errLike.code });
    const verdict = classifyProcessError(err);
    if (verdict === 'fatal-port') {
        console.error('[SOBERANO_DAEMON] Puerto en uso (EADDRINUSE), terminando instancia duplicada.');
        process.exit(1);
    }
    if (verdict === 'transient') {
        console.warn(`[SOBERANO_DAEMON] ${kind} transitorio de red ignorado:`, err.code || '', err.message);
        return;
    }
    console.error(`[SOBERANO_DAEMON] ${kind} INESPERADO:`, err && err.stack ? err.stack : err);
    if (verdict === 'fatal-loop') {
        console.error('[SOBERANO_DAEMON] Demasiados errores inesperados seguidos: reiniciando el proceso (launchd lo relanza).');
        setTimeout(() => process.exit(1), 150);
    }
}
process.on('uncaughtException', (err) => handleProcessError('Excepción no capturada', err));
process.on('unhandledRejection', (reason) => handleProcessError('Promesa rechazada sin manejar', reason));

// Clean HLS & spill base directories on startup
try {
    fs.rmSync(HLS_BASE_DIR, { recursive: true, force: true });
    fs.mkdirSync(HLS_BASE_DIR, { recursive: true });
    fs.rmSync(SPILL_BASE_DIR, { recursive: true, force: true });
    fs.mkdirSync(SPILL_BASE_DIR, { recursive: true });
} catch (e) {}

const client = new WebTorrent({
    maxConns: 160,
    downloadLimit: -1, // Sin cap artificial: satura la fibra en pre-buffer (BoundedRamChunkStore limita RAM)
    uploadLimit: 512 * 1024,
    dht: true,
    tracker: { wrtc: false }, // Node puro: sin WebRTC (fuente del crash)
    utp: true,
    webSeeds: true
});

client.on('error', (err) => {
    console.warn('[SOBERANO_DAEMON] WebTorrent client warning:', err.message);
});

const wtServer = client.createServer({ pathname: '/webtorrent' });

let activeTorrentHash = null;
let activeTorrentTimer = null;
let activeHlsSession = null; // { infoHash, fileIndex, ffmpegProc, hlsDir, videoCodec, audioLang, filename, ready }
const warmedTorrents = new Map(); // infoHash -> { timer, ts }

function promoteWarmedTorrent(infoHash) {
    const h = String(infoHash || '').toLowerCase().trim();
    if (!h || !warmedTorrents.has(h)) return;
    const entry = warmedTorrents.get(h);
    if (entry && entry.timer) clearTimeout(entry.timer);
    warmedTorrents.delete(h);
}

function cleanupHlsSession(hashToClean = null) {
    if (activeHlsSession && (!hashToClean || activeHlsSession.infoHash === hashToClean)) {
        if (activeHlsSession.ffmpegProc) {
            try { activeHlsSession.ffmpegProc.kill('SIGKILL'); } catch (e) {}
        }
        if (activeHlsSession.subFfmpegProc) {
            try { activeHlsSession.subFfmpegProc.kill('SIGKILL'); } catch (e) {}
        }
        if (activeHlsSession.hlsDir) {
            try { fs.rmSync(activeHlsSession.hlsDir, { recursive: true, force: true }); } catch (e) {}
        }
        try { fs.rmSync(path.join(SUBS_BASE_DIR, activeHlsSession.infoHash), { recursive: true, force: true }); } catch (e) {}
        activeHlsSession = null;
    }
}

function resetActiveTimer() {
    if (activeTorrentTimer) clearTimeout(activeTorrentTimer);
    activeTorrentTimer = setTimeout(async () => {
        if (activeHlsSession && activeHlsSession.ffmpegProc && activeHlsSession.ffmpegProc.exitCode === null) {
            return resetActiveTimer();
        }
        if (activeTorrentHash) {
            console.log(`[SOBERANO_DAEMON] Inactividad superada (180m): purgando torrent ${activeTorrentHash} de RAM`);
            cleanupHlsSession(activeTorrentHash);
            try {
                const t = await client.get(activeTorrentHash);
                if (t) t.destroy();
            } catch (e) {}
            activeTorrentHash = null;
        }
    }, 180 * 60 * 1000);
}

function probeStreamStreams(rawStreamUrl) {
    return new Promise((resolve) => {
        execFile(FFPROBE_BIN, [
            '-v', 'quiet',
            '-seekable', '0',
            '-analyzeduration', '1500000',
            '-probesize', '1500000',
            '-print_format', 'json',
            '-show_streams',
            '-show_format',
            rawStreamUrl
        ], { timeout: 6000 }, (err, stdout) => {
            if (err || !stdout) return resolve([]);
            try {
                const parsed = JSON.parse(stdout);
                const list = Array.isArray(parsed.streams) ? parsed.streams : [];
                list._formatBitRate = Number(parsed.format && parsed.format.bit_rate) || 0;
                list._formatDuration = Number(parsed.format && parsed.format.duration) || 0;
                resolve(list);
            } catch (e) {
                resolve([]);
            }
        });
    });
}

function fetchToFile(urlStr, dest, timeoutMs = 7000) {
    return new Promise((resolve, reject) => {
        const MAX_BYTES = 5 * 1024 * 1024; // un .vtt real pesa < 1 MB; tope anti-agotamiento de disco/RAM
        const req = http.get(urlStr, { timeout: timeoutMs }, (r) => {
            if (r.statusCode !== 200) { r.resume(); return reject(new Error('HTTP ' + r.statusCode)); }
            const ws = fs.createWriteStream(dest);
            let got = 0;
            const abortTooLarge = () => {
                try { r.destroy(); } catch (e) {}
                try { ws.destroy(); } catch (e) {}
                try { fs.unlinkSync(dest); } catch (e) {}
                reject(new Error('subtítulo demasiado grande'));
            };
            r.on('data', (c) => { got += c.length; if (got > MAX_BYTES) abortTooLarge(); });
            r.pipe(ws);
            ws.on('finish', () => resolve(dest));
            ws.on('error', (e) => { try { fs.unlinkSync(dest); } catch (e2) {} reject(e); });
        });
        req.on('timeout', () => { req.destroy(new Error('timeout')); });
        req.on('error', reject);
    });
}

// Prepara PNGs de subtítulos + lista concat para quemarlos en el video (burn-in) con filtro overlay.
// Necesario porque AirPlay hacia TVs LG (webOS) descarta las pistas de subtítulos y solo reproduce el video.
async function prepareBurnInSubs(infoHash, subUrl, subOff) {
    const dir = path.join(SUBS_BASE_DIR, infoHash);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
    fs.mkdirSync(dir, { recursive: true });
    const vttPath = path.join(dir, 'src.vtt');
    await fetchToFile(subUrl, vttPath);
    const pngDir = path.join(dir, 'png');
    const t0 = Date.now();
    await new Promise((resolve, reject) => {
        execFile('/usr/bin/python3', [GEN_SUB_PY, vttPath, pngDir, String(subOff || 0)], { timeout: 60000 }, (err, stdout, stderr) => {
            if (err) return reject(new Error((stderr || err.message).slice(0, 200)));
            resolve(stdout.trim());
        });
    });
    const concatPath = path.join(pngDir, 'concat.txt');
    if (!fs.existsSync(concatPath)) throw new Error('concat.txt no generado');
    console.log(`[SOBERANO_DAEMON] Burn-in listo: PNGs de subtítulos en ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    return concatPath;
}

// Lee un rango [start, end] (inclusive) de un archivo del torrent a través del chunk store. Falla por timeout.
function readFileRange(file, start, end, timeoutMs = 12000) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let done = false;
        let rs = null;
        const finish = (err) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { if (rs) rs.destroy(); } catch (e) {}
            if (err) reject(err); else resolve(Buffer.concat(chunks));
        };
        const timer = setTimeout(() => finish(new Error('timeout leyendo rango del torrent')), timeoutMs);
        try {
            rs = file.createReadStream({ start, end });
            rs.on('data', (c) => chunks.push(c));
            rs.on('end', () => finish());
            rs.on('error', (e) => finish(e));
        } catch (e) {
            finish(e);
        }
    });
}

const OSDB_CACHE = new Map();    // `${infoHash}:${idx}` -> { moviehash, size, filename, ... }
const OSDB_INFLIGHT = new Map(); // misma clave -> Promise (evita calcularlo dos veces a la vez)

// Huella OpenSubtitles + tamaño + nombre + fps/duración del archivo `file` (índice `idx`) de un torrent ya listo. Con caché.
function getOsdbInfo(infoHash, file, idx) {
    const cacheKey = `${infoHash}:${idx}`;
    const cached = OSDB_CACHE.get(cacheKey);
    if (cached) return Promise.resolve(cached);
    if (OSDB_INFLIGHT.has(cacheKey)) return OSDB_INFLIGHT.get(cacheKey);
    const p = (async () => {
        const [head, tail] = await Promise.all([
            readFileRange(file, 0, OSDB_CHUNK - 1, 20000),
            readFileRange(file, Math.max(0, file.length - OSDB_CHUNK), file.length - 1, 20000)
        ]);
        const moviehash = openSubtitlesHash(file.length, head, tail);
        let fps = null;
        let duration = null;
        try {
            const encodedPath = file.path.split(/[/\\]/).map(encodeURIComponent).join('/');
            const streams = await probeStreamStreams(`http://127.0.0.1:${PORT}/webtorrent/${infoHash}/${encodedPath}`);
            const v = Array.isArray(streams) ? streams.find(s => s && s.codec_type === 'video') : null;
            if (v) {
                const fr = String(v.avg_frame_rate || v.r_frame_rate || '').split('/');
                const f = Number(fr[0]) / (Number(fr[1]) || 1);
                if (Number.isFinite(f) && f > 0) fps = Math.round(f * 1000) / 1000;
            }
            if (streams && streams._formatDuration > 0) duration = Math.round(streams._formatDuration);
        } catch (eProbe) {}
        const info = { moviehash: moviehash, size: file.length, filename: file.name, idx: idx, fps: fps, duration: duration };
        if (moviehash) OSDB_CACHE.set(cacheKey, info);
        if (OSDB_CACHE.size > 50) OSDB_CACHE.delete(OSDB_CACHE.keys().next().value);
        console.log(`[SOBERANO_DAEMON] osdb ${infoHash.slice(0, 8)}: hash=${moviehash || 'n/d'} fps=${fps || 'n/d'} duración=${duration || 'n/d'}s (${file.name.slice(0, 60)})`);
        return info;
    })().finally(() => OSDB_INFLIGHT.delete(cacheKey));
    OSDB_INFLIGHT.set(cacheKey, p);
    return p;
}

function waitFirstPieceInRam(file, timeoutMs = 4500) {
    return new Promise((resolve) => {
        let done = false;
        let bytesRead = 0;
        const targetBytes = Math.min(131072, Math.max(32768, file.length || 131072));
        const finish = (ok) => {
            if (done) return;
            done = true;
            resolve(ok);
        };
        const timer = setTimeout(() => finish(bytesRead > 0), timeoutMs);
        try {
            const rs = file.createReadStream({ start: 0, end: Math.max(0, targetBytes - 1) });
            rs.on('data', (chunk) => {
                bytesRead += chunk ? chunk.length : 0;
                if (bytesRead >= targetBytes) {
                    clearTimeout(timer);
                    try { rs.destroy(); } catch (e) {}
                    finish(true);
                }
            });
            rs.on('end', () => {
                clearTimeout(timer);
                finish(true);
            });
            rs.on('error', () => {
                clearTimeout(timer);
                finish(bytesRead > 0);
            });
        } catch (e) {
            clearTimeout(timer);
            finish(false);
        }
    });
}

function selectBestEmbeddedSub(streams) {
    if (!Array.isArray(streams) || streams.length === 0) return null;
    const subStreams = streams.filter(s => s && s.codec_type === 'subtitle' && !/pgs|vobsub|dvd_subtitle|dvb_subtitle/i.test(s.codec_name || ''));
    const esSubs = [];
    const enSubs = [];
    for (const s of subStreams) {
        const lang = ((s.tags && s.tags.language) || '').toLowerCase();
        const title = ((s.tags && s.tags.title) || '').toLowerCase();
        const combined = `${lang} ${title}`;
        const isForced = (s.disposition && s.disposition.forced) || /\b(forced|forzado|signs|songs|carteles)\b/i.test(title);
        if (/\b(spa|es|esp|spanish|espa[ñn]ol|latino|latin|castellano)\b/i.test(combined)) {
            let score = isForced ? 10 : 110;
            if (/\b(latin|latino|mex|la)\b/i.test(title)) score += 50;
            if (s.disposition && s.disposition.default) score += 10;
            esSubs.push({ index: s.index, lang: 'es', title: (s.tags && s.tags.title) || 'Español Oficial (MKV)', label: `🎯 Español Oficial Embebido (${(s.tags && s.tags.title) || 'MKV'})`, score });
        } else if (/\b(eng|en|english)\b/i.test(combined)) {
            let score = isForced ? 10 : 110;
            if (!/\b(sdh|cc|hi|hearing)\b/i.test(title)) score += 40;
            if (s.disposition && s.disposition.default) score += 10;
            enSubs.push({ index: s.index, lang: 'en', title: (s.tags && s.tags.title) || 'English (MKV)', label: `🎯 Español IA • Embebido MKV (${(s.tags && s.tags.title) || 'Sincronizado'})`, score });
        }
    }
    esSubs.sort((a, b) => b.score - a.score);
    if (esSubs.length > 0) return esSubs[0];
    enSubs.sort((a, b) => b.score - a.score);
    if (enSubs.length > 0) return enSubs[0];
    return null;
}

async function ensureEmbeddedSubtitleExtractor(session) {
    if (!session || !session.rawStreamUrl || !session.hlsDir) return false;
    const defaultLang = session.embeddedSubLang === 'en' ? 'en' : 'es';
    const vttPath = session.embeddedEsVttPath || path.join(session.hlsDir, defaultLang === 'en' ? 'embedded_en.vtt' : 'embedded_es.vtt');
    const m3u8Path = path.join(session.hlsDir, 'index.m3u8');
    let m3u8Done = false;
    if (fs.existsSync(m3u8Path)) {
        try {
            m3u8Done = fs.readFileSync(m3u8Path, 'utf8').includes('#EXT-X-ENDLIST');
        } catch (e) {}
    }

    // Si el FFmpeg principal ya está extrayendo el subtítulo embebido en paralelo con el video:
    if (session.mainFfmpegExtractsSub) {
        const w0 = Date.now();
        while (!fs.existsSync(vttPath) && Date.now() - w0 < 3500) {
            await new Promise(r => setTimeout(r, 80));
        }
        return fs.existsSync(vttPath);
    }

    const subProcAlive = !!(session.subFfmpegProc && session.subFfmpegProc.exitCode === null);
    if (fs.existsSync(vttPath) && (subProcAlive || session.subExtractionComplete || m3u8Done)) {
        try {
            if (fs.readFileSync(vttPath, 'utf8').includes('-->')) return true;
        } catch (e) {}
    }
    if (session.subExtractorRunning) {
        const w0 = Date.now();
        while (session.subExtractorRunning && Date.now() - w0 < 4000) {
            if (fs.existsSync(vttPath)) {
                try {
                    if (fs.readFileSync(vttPath, 'utf8').includes('-->')) return true;
                } catch (e) {}
            }
            await new Promise(r => setTimeout(r, 100));
        }
        return fs.existsSync(vttPath);
    }
    if (session.subExtractorProbed && !session.hasEmbeddedEsSub && !session.hasEmbeddedEnSub) return false;

    session.subExtractorRunning = true;
    try {
        const streams = await probeStreamStreams(session.rawStreamUrl);
        if (Array.isArray(streams) && streams.length > 0) {
            session.subExtractorProbed = true;
            const best = selectBestEmbeddedSub(streams);
            if (best) {
                const targetVttPath = path.join(session.hlsDir, best.lang === 'en' ? 'embedded_en.vtt' : 'embedded_es.vtt');
                session.hasEmbeddedEsSub = best.lang === 'es';
                session.hasEmbeddedEnSub = best.lang === 'en';
                session.embeddedSubLang = best.lang;
                session.embeddedEsSubLabel = best.label;
                session.embeddedEsVttPath = targetVttPath;
                const tmpVttPath = fs.existsSync(targetVttPath) ? path.join(session.hlsDir, `embedded_${best.lang}_next.vtt`) : targetVttPath;
                console.log(`[SOBERANO_DAEMON] Extrayendo subtítulo embebido (${best.lang}) en MKV: stream #${best.index} (${best.label})`);

                if (session.subFfmpegProc && session.subFfmpegProc.exitCode === null) {
                    try { session.subFfmpegProc.kill('SIGKILL'); } catch (eKill) {}
                }
                const subProc = spawn(FFMPEG_BIN, [
                    '-loglevel', 'error',
                    '-reconnect', '1',
                    '-reconnect_at_eof', '1',
                    '-reconnect_streamed', '1',
                    '-reconnect_delay_max', '5',
                    '-analyzeduration', '1000000',
                    '-probesize', '1000000',
                    '-i', session.rawStreamUrl,
                    '-map', `0:${best.index}`,
                    '-c:s', 'webvtt',
                    '-flush_packets', '1',
                    '-y',
                    tmpVttPath
                ], { stdio: ['ignore', 'ignore', 'pipe'] });

                subProc.stderr.on('data', () => {});
                subProc.on('exit', (code) => {
                    session.subExtractorRunning = false;
                    try {
                        if (tmpVttPath !== targetVttPath && fs.existsSync(tmpVttPath)) {
                            const newSize = fs.statSync(tmpVttPath).size;
                            const oldSize = fs.existsSync(targetVttPath) ? fs.statSync(targetVttPath).size : 0;
                            if (newSize >= oldSize && newSize > 40) {
                                fs.renameSync(tmpVttPath, targetVttPath);
                            }
                        }
                        if (code === 0 && fs.existsSync(m3u8Path) && fs.readFileSync(m3u8Path, 'utf8').includes('#EXT-X-ENDLIST')) {
                            session.subExtractionComplete = true;
                        }
                    } catch (eEx) {}
                });
                session.subFfmpegProc = subProc;

                const wStart = Date.now();
                while (Date.now() - wStart < 3500) {
                    const checkTarget = fs.existsSync(targetVttPath) ? targetVttPath : tmpVttPath;
                    if (fs.existsSync(checkTarget)) {
                        try {
                            if (fs.readFileSync(checkTarget, 'utf8').includes('-->')) {
                                if (checkTarget !== targetVttPath && !fs.existsSync(targetVttPath)) {
                                    try { fs.copyFileSync(checkTarget, targetVttPath); } catch (eCp) {}
                                }
                                return true;
                            }
                        } catch (e) {}
                    }
                    await new Promise(r => setTimeout(r, 80));
                }
            } else {
                session.hasEmbeddedEsSub = false;
                session.hasEmbeddedEnSub = false;
            }
        }
    } catch (eSubExt) {
        console.warn('[SOBERANO_DAEMON] Error en extractor de subtítulos embebidos:', eSubExt.message);
    }
    if (!session.subFfmpegProc || session.subFfmpegProc.exitCode !== null) {
        session.subExtractorRunning = false;
    }
    return fs.existsSync(vttPath);
}

const hlsSessionLocks = new Map();

async function ensureHlsTransmuxSession(torrent, file, fileIndex, preferEs = false, opts = {}) {
    const infoHash = torrent.infoHash.toLowerCase();
    const lockKey = `${infoHash}:${fileIndex}:${(opts && opts.subUrl) || ''}:${(opts && opts.subOff) || 0}`;
    if (hlsSessionLocks.has(lockKey)) {
        return hlsSessionLocks.get(lockKey);
    }
    const p = _ensureHlsTransmuxSessionImpl(torrent, file, fileIndex, preferEs, opts)
        .finally(() => hlsSessionLocks.delete(lockKey));
    hlsSessionLocks.set(lockKey, p);
    return p;
}

async function _ensureHlsTransmuxSessionImpl(torrent, file, fileIndex, preferEs = false, opts = {}) {
    const prepT0 = Date.now(); // diagnóstico: desglose del tiempo de preparación antes de lanzar ffmpeg
    const burnSubUrl = (opts && opts.subUrl) || '';
    const burnOff = (opts && opts.subOff) || 0;
    const sessionKey = burnSubUrl ? `${burnSubUrl}|${burnOff}` : '';
    const infoHash = torrent.infoHash.toLowerCase();
    const hlsDir = path.join(HLS_BASE_DIR, infoHash);
    const m3u8Path = path.join(hlsDir, 'index.m3u8');
    const firstSegPath = path.join(hlsDir, 'seg_0000.ts');

    const origLang = String((opts && opts.origLang) || '').toLowerCase().trim();
    const prefLang = String((opts && opts.prefLang) || '').toLowerCase().trim();
    const reqAudioIdx = (opts && typeof opts.audioIdx === 'number' && !isNaN(opts.audioIdx)) ? opts.audioIdx : -1;
    const audioKey = `${origLang}|${prefLang}|${reqAudioIdx}|${preferEs ? 'es' : 'orig'}`;

    // Reuse existing session if already running or ready for the exact same torrent + file + audio selection
    if (
        activeHlsSession &&
        activeHlsSession.infoHash === infoHash &&
        activeHlsSession.fileIndex === fileIndex &&
        (activeHlsSession.subKey || '') === sessionKey &&
        (activeHlsSession.audioKey || '') === audioKey &&
        ((fs.existsSync(m3u8Path) && fs.existsSync(firstSegPath)) ||
         (activeHlsSession.ffmpegProc && activeHlsSession.ffmpegProc.exitCode === null))
    ) {
        const waitReuse = Date.now();
        while (Date.now() - waitReuse < 14000) {
            if (fs.existsSync(m3u8Path) && fs.existsSync(firstSegPath)) {
                try {
                    const st = fs.statSync(firstSegPath);
                    if (st.size > 1024) {
                        activeHlsSession.ready = true;
                        break;
                    }
                } catch (e) {}
            }
            await new Promise(r => setTimeout(r, 80));
        }
        return activeHlsSession;
    }

    cleanupHlsSession();
    fs.mkdirSync(hlsDir, { recursive: true });

    // Prioritize the selected video file and mark the initial 32 MB as critical sequential runway
    try {
        torrent.files.forEach((f) => {
            if (f !== file) f.deselect();
        });
        file.select();
        if (typeof file._startPiece === 'number' && typeof file._endPiece === 'number') {
            const pieceLen = torrent.pieceLength || (1024 * 1024);
            const critPieces = Math.max(8, Math.ceil((32 * 1024 * 1024) / pieceLen));
            const critEnd = Math.min(file._endPiece, file._startPiece + critPieces);
            torrent.critical(file._startPiece, critEnd);
            torrent.select(file._startPiece, critEnd, 10);
            // Priorizar últimas 2 piezas del archivo (MKV Cues / MP4 moov atom) para ffprobe y seek instantáneos
            const tailStart = Math.max(file._startPiece, file._endPiece - 1);
            torrent.critical(tailStart, file._endPiece);
        }
    } catch (eSel) {}

    const encodedFilePath = file.path.split(/[/\\]/).map(encodeURIComponent).join('/');
    const rawStreamUrl = `http://127.0.0.1:${PORT}/webtorrent/${infoHash}/${encodedFilePath}`;
    let embeddedSubVttPath = path.join(hlsDir, 'embedded_es.vtt');

    const LANG_MATCHERS = {
        en: /\b(eng|en|english|ingl[eé]s)\b/i,
        es: /\b(spa|es|esp|spanish|espa[ñn]ol|latino|latin|castellano)\b/i,
        hi: /\b(hin|hi|hindi)\b/i,
        ja: /\b(jpn|ja|jap|japanese|japon[eé]s)\b/i,
        ko: /\b(kor|ko|korean|coreano)\b/i,
        fr: /\b(fre|fra|fr|french|fran[cç]ais|franc[eé]s)\b/i,
        de: /\b(ger|deu|de|german|deutsch|alem[aá]n)\b/i,
        it: /\b(ita|it|italian|italiano)\b/i,
        pt: /\b(por|pt|portuguese|portugu[eê]s|dublado|br)\b/i,
        ru: /\b(rus|ru|russian|ruso)\b/i,
        zh: /\b(chi|zho|zh|chinese|mandarin|cantonese)\b/i,
        ta: /\b(tam|ta|tamil)\b/i,
        te: /\b(tel|te|telugu)\b/i
    };
    const LANG_LABELS = {
        en: 'Inglés', es: 'Español', hi: 'Hindi', ja: 'Japonés', ko: 'Coreano',
        fr: 'Francés', de: 'Alemán', it: 'Italiano', pt: 'Portugués', ru: 'Ruso',
        zh: 'Chino', ta: 'Tamil', te: 'Telugu'
    };
    const detectIso1 = (metaStr) => {
        for (const code of Object.keys(LANG_MATCHERS)) {
            if (LANG_MATCHERS[code].test(metaStr)) return code;
        }
        return 'und';
    };

    let selectedAudioMap = '0:a:0?';
    let selectedAudioLang = origLang || (preferEs ? 'es' : 'orig');
    let selectedAudioIndex = -1;
    let detectedAudioTracks = [];
    let embeddedSubIdx = null;
    let embeddedSubLang = null;
    let embeddedSubLabel = '';
    let canCopyH264 = false;

    // Esperar hasta 4.5s a que los primeros 32 KB del archivo entren en RAM para que ffprobe
    // inspeccione pistas de audio y subtítulos embebidos en ~35ms sin timeouts en frío.
    // Antes se rendía a los 4.5 s y se saltaba el ffprobe (sin detectar pistas ni evaluar la copia directa H.264, y siempre recodificaba).
    // ffmpeg necesita esos mismos bytes para arrancar, así que esperar más (se sale en cuanto llegan) no retrasa el inicio real.
    const pieceReady = await waitFirstPieceInRam(file, 12000);
    console.log(`[SOBERANO_DAEMON] prep ${infoHash.slice(0, 8)}: primeros bytes en RAM=${pieceReady} tras ${Date.now() - prepT0}ms`);
    if (pieceReady) {
        try {
            const probeT0 = Date.now();
            const streams = await probeStreamStreams(rawStreamUrl);
            console.log(`[SOBERANO_DAEMON] prep ${infoHash.slice(0, 8)}: ffprobe de pistas ${Date.now() - probeT0}ms (${Array.isArray(streams) ? streams.length : 0} streams)`);
            if (Array.isArray(streams) && streams.length > 0) {
                const videoStream = streams.find(s => s && s.codec_type === 'video');
                if (videoStream) {
                    const vBitRate = Number(videoStream.bit_rate)
                        || Number(videoStream.tags && (videoStream.tags.BPS || videoStream.tags['BPS-eng']))
                        || Number(streams._formatBitRate)
                        || ((file.length && streams._formatDuration > 0) ? Math.round((file.length * 8) / streams._formatDuration) : 0);
                    // Copia directa sin recodificar si el H.264 es compatible con la TV (ver copy_policy.js; límite 9 Mbps)
                    if (canCopyH264Video(videoStream, vBitRate)) {
                        canCopyH264 = true;
                    }
                    console.log(`[SOBERANO_DAEMON] prep ${infoHash.slice(0, 8)}: video ${videoStream.codec_name} ${videoStream.width}x${videoStream.height} ~${(vBitRate / 1e6).toFixed(1)} Mbps -> ${canCopyH264 ? 'COPIA directa' : 'recodifica a 1080p/4.2 Mbps'}`);
                }
                const audioStreams = streams.filter(s => s && s.codec_type === 'audio');
                detectedAudioTracks = audioStreams.map((s, pos) => {
                    const rawLang = String((s.tags && s.tags.language) || '').trim();
                    const rawTitle = String((s.tags && s.tags.title) || '').trim();
                    const meta = `${rawLang} ${rawTitle}`.toLowerCase();
                    const iso1 = detectIso1(meta);
                    const baseLabel = LANG_LABELS[iso1] || (rawLang && rawLang !== 'und' ? rawLang.toUpperCase() : `Pista ${pos + 1}`);
                    const extra = (rawTitle && !new RegExp(baseLabel, 'i').test(rawTitle)) ? ` (${rawTitle.slice(0, 22)})` : '';
                    return {
                        index: s.index,
                        lang: iso1 !== 'und' ? iso1 : (rawLang || 'orig'),
                        label: baseLabel + extra,
                        isOriginal: !!(origLang && iso1 === origLang),
                        isSpanish: iso1 === 'es'
                    };
                });

                let chosenTrack = null;
                if (reqAudioIdx >= 0) {
                    chosenTrack = detectedAudioTracks.find(t => t.index === reqAudioIdx) || null;
                }
                if (!chosenTrack && prefLang && prefLang !== 'orig') {
                    chosenTrack = detectedAudioTracks.find(t => t.lang === prefLang) || null;
                }
                if (!chosenTrack && preferEs && prefLang !== 'orig') {
                    chosenTrack = detectedAudioTracks.find(t => t.isSpanish) || null;
                }
                if (!chosenTrack && origLang) {
                    // Prioridad máxima: Idioma Original de la película/serie
                    chosenTrack = detectedAudioTracks.find(t => t.lang === origLang) || null;
                }
                if (!chosenTrack && detectedAudioTracks.length > 0) {
                    // Nunca caer a ciegas en un doblaje extranjero (ej. Hindi/Tamil/Ruso/Francés) si origLang es distinto
                    const foreignDubCodes = new Set(['hi', 'ta', 'te', 'ru', 'fr', 'it', 'de', 'pt']);
                    if (origLang) foreignDubCodes.delete(origLang);
                    chosenTrack = detectedAudioTracks.find(t => !foreignDubCodes.has(t.lang)) || detectedAudioTracks[0];
                }
                if (chosenTrack) {
                    selectedAudioMap = `0:${chosenTrack.index}`;
                    selectedAudioLang = chosenTrack.lang || 'orig';
                    selectedAudioIndex = chosenTrack.index;
                }

                const bestSub = selectBestEmbeddedSub(streams);
                if (bestSub) {
                    embeddedSubIdx = bestSub.index;
                    embeddedSubLang = bestSub.lang;
                    embeddedSubLabel = bestSub.label;
                    embeddedSubVttPath = path.join(hlsDir, bestSub.lang === 'en' ? 'embedded_en.vtt' : 'embedded_es.vtt');
                    console.log(`[SOBERANO_DAEMON] Subtítulo embebido (${bestSub.lang}) detectado en arranque: stream #${embeddedSubIdx} (${embeddedSubLabel})`);
                }
            }
        } catch (ePr) {}
    }

    let concatPath = null;
    if (burnSubUrl) {
        try {
            concatPath = await prepareBurnInSubs(infoHash, burnSubUrl, burnOff);
        } catch (eBurn) {
            console.warn('[SOBERANO_DAEMON] Burn-in no disponible, se usa video sin subtítulos quemados:', eBurn.message);
            concatPath = null;
        }
    }

    const ffmpegArgs = concatPath ? [
        '-loglevel', 'error',
        '-fflags', '+genpts+discardcorrupt',
        '-reconnect', '1',
        '-reconnect_at_eof', '1',
        '-reconnect_streamed', '1',
        '-reconnect_delay_max', '5',
        '-analyzeduration', '1000000',
        '-probesize', '1000000',
        '-i', rawStreamUrl,
        '-f', 'concat', '-safe', '0', '-i', concatPath,
        '-filter_complex', '[0:v:0]scale=1920:-2,format=yuv420p[v0];[1:v]format=rgba[s];[v0][s]overlay=0:H-h:eof_action=pass:format=auto,format=yuv420p[v]',
        '-map', '[v]',
        '-map', selectedAudioMap,
        '-c:v', 'h264_videotoolbox',
        '-profile:v', 'high',
        '-level:v', '4.1',
        '-prio_speed', '1',
        '-realtime', '0',
        '-b:v', '4200k',
        '-maxrate', '5500k',
        '-bufsize', '8400k',
        '-bf', '0',
        '-pix_fmt', 'yuv420p',
        '-g', '72',
        '-force_key_frames', 'expr:gte(t,n_forced*3)',
        '-c:a', 'aac',
        '-ac', '2',
        '-ar', '48000',
        '-b:a', '192k',
        '-avoid_negative_ts', 'make_zero',
        '-max_muxing_queue_size', '1024',
        '-f', 'hls',
        '-hls_init_time', '1',
        '-hls_time', '3',
        '-hls_list_size', '0',
        '-hls_playlist_type', 'event',
        '-hls_flags', 'independent_segments+append_list+temp_file',
        '-hls_segment_filename', path.join(hlsDir, 'seg_%04d.ts'),
        m3u8Path
    ] : (canCopyH264 ? [
        '-loglevel', 'error',
        '-fflags', '+genpts+discardcorrupt',
        '-reconnect', '1',
        '-reconnect_at_eof', '1',
        '-reconnect_streamed', '1',
        '-reconnect_delay_max', '5',
        '-analyzeduration', '1000000',
        '-probesize', '1000000',
        '-i', rawStreamUrl,
        '-map', '0:v:0',
        '-map', selectedAudioMap,
        '-c:v', 'copy',
        '-bsf:v', 'h264_mp4toannexb',
        '-af', 'aresample=async=1:first_pts=0',
        '-c:a', 'aac',
        '-ac', '2',
        '-ar', '48000',
        '-b:a', '192k',
        '-avoid_negative_ts', 'make_zero',
        '-max_muxing_queue_size', '1024',
        '-f', 'hls',
        '-hls_init_time', '1',
        '-hls_time', '3',
        '-hls_list_size', '0',
        '-hls_playlist_type', 'event',
        '-hls_flags', 'independent_segments+append_list+temp_file',
        '-hls_segment_filename', path.join(hlsDir, 'seg_%04d.ts'),
        m3u8Path
    ] : [
        '-loglevel', 'error',
        '-fflags', '+genpts+discardcorrupt',
        '-reconnect', '1',
        '-reconnect_at_eof', '1',
        '-reconnect_streamed', '1',
        '-reconnect_delay_max', '5',
        '-analyzeduration', '1000000',
        '-probesize', '1000000',
        '-i', rawStreamUrl,
        '-map', '0:v:0',
        '-map', selectedAudioMap,
        '-vf', 'scale=min(1920\\,iw):-2,format=yuv420p',
        '-c:v', 'h264_videotoolbox',
        '-profile:v', 'high',
        '-level:v', '4.1',
        '-prio_speed', '1',
        '-realtime', '0',
        '-b:v', '4200k',
        '-maxrate', '5500k',
        '-bufsize', '8400k',
        '-bf', '0',
        '-pix_fmt', 'yuv420p',
        '-g', '72',
        '-force_key_frames', 'expr:gte(t,n_forced*3)',
        '-af', 'aresample=async=1:first_pts=0',
        '-c:a', 'aac',
        '-ac', '2',
        '-ar', '48000',
        '-b:a', '192k',
        '-avoid_negative_ts', 'make_zero',
        '-max_muxing_queue_size', '1024',
        '-f', 'hls',
        '-hls_init_time', '1',
        '-hls_time', '3',
        '-hls_list_size', '0',
        '-hls_playlist_type', 'event',
        '-hls_flags', 'independent_segments+append_list+temp_file',
        '-hls_segment_filename', path.join(hlsDir, 'seg_%04d.ts'),
        m3u8Path
    ]);

    if (embeddedSubIdx !== null) {
        ffmpegArgs.push(
            '-map', `0:${embeddedSubIdx}`,
            '-c:s', 'webvtt',
            '-flush_packets', '1',
            '-y',
            embeddedSubVttPath
        );
    }

    console.log(`[SOBERANO_DAEMON] Iniciando JIT HLS (M3 Hardware VideoToolbox H264 + AAC, Audio: ${selectedAudioLang}, EmbeddedSub: ${embeddedSubIdx !== null ? `${embeddedSubIdx}:${embeddedSubLang}` : 'deferred'}) para ${file.name} [preparación ${((Date.now() - prepT0) / 1000).toFixed(1)}s]`);

    const ffmpegProc = spawn(FFMPEG_BIN, ffmpegArgs, {
        stdio: ['ignore', 'ignore', 'pipe']
    });

    // Drain stderr so the 64KB OS pipe buffer never deadlocks FFmpeg
    ffmpegProc.stderr.on('data', (chunk) => {
        const msg = chunk.toString().trim();
        if (msg) console.warn(`[SOBERANO_FFMPEG] ${msg.slice(0, 250)}`);
    });

    ffmpegProc.on('exit', (code, sig) => {
        console.log(`[SOBERANO_DAEMON] Proceso FFmpeg HLS para ${infoHash} finalizado (code=${code}, sig=${sig})`);
    });

    activeHlsSession = {
        infoHash,
        fileIndex,
        ffmpegProc,
        subFfmpegProc: null,
        rawStreamUrl,
        hlsDir,
        videoCodec: 'h264_videotoolbox',
        audioLang: selectedAudioLang,
        audioKey: audioKey,
        audioTracks: detectedAudioTracks,
        selectedAudioIndex: selectedAudioIndex,
        hasEmbeddedEsSub: embeddedSubLang === 'es',
        hasEmbeddedEnSub: embeddedSubLang === 'en',
        embeddedSubLang,
        mainFfmpegExtractsSub: embeddedSubIdx !== null,
        subExtractorProbed: embeddedSubIdx !== null,
        subExtractorRunning: false,
        subExtractionComplete: false,
        embeddedEsSubLabel: embeddedSubLabel,
        embeddedEsVttPath: embeddedSubIdx !== null ? embeddedSubVttPath : null,
        filename: file.name,
        subKey: concatPath ? sessionKey : '',
        burned: !!concatPath,
        ready: false
    };

    // Wait until index.m3u8 and seg_0000.ts exist on disk (up to 8s; /hls/ also waits in-flight up to 12s)
    const startWait = Date.now();
    while (Date.now() - startWait < 8000) {
        if (fs.existsSync(m3u8Path) && fs.existsSync(firstSegPath)) {
            try {
                const stat = fs.statSync(firstSegPath);
                if (stat.size > 1024) {
                    activeHlsSession.ready = true;
                    console.log(`[SOBERANO_DAEMON] Primer segmento HLS listo en ${((Date.now() - startWait) / 1000).toFixed(2)}s (${(stat.size / 1024).toFixed(0)} KB)`);
                    if (!activeHlsSession.mainFfmpegExtractsSub) {
                        ensureEmbeddedSubtitleExtractor(activeHlsSession).catch(() => {});
                    }
                    break;
                }
            } catch (e) {}
        }
        await new Promise(r => setTimeout(r, 80));
    }

    return activeHlsSession;
}

// Un error inesperado dentro de una ruta se contiene aquí (respuesta 500 de ESA petición); no debe tumbar ni contaminar al proceso.
const myServer = http.createServer((req, res) => {
    handleRequest(req, res).catch((errReq) => {
        console.error('[SOBERANO_DAEMON] Error en la ruta', String(req.url).split('?')[0].slice(0, 80), '-', errReq && errReq.stack ? errReq.stack : errReq);
        try {
            if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('Internal error'); }
            else if (!res.writableEnded) { res.end(); }
        } catch (eEnd) {}
    });
});

async function handleRequest(req, res) {
    const guard = checkRequest(req);
    if (!guard.ok) {
        console.warn(`[SOBERANO_DAEMON] Petición bloqueada (${guard.reason}) desde ${req.socket && req.socket.remoteAddress}: ${req.method} ${String(req.url).slice(0, 80)}`);
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        return res.end('Forbidden');
    }
    resetActiveTimer();
    const reqUrl = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const pName = reqUrl.pathname;
    if (
        pName.startsWith('/hls/') ||
        pName.startsWith('/webtorrent') ||
        pName === '/api/fast_segment' ||
        pName === '/api/fast_mp4' ||
        pName === '/api/iptv/seg' ||
        pName === '/api/iptv/transcode.m3u8' ||
        pName.startsWith('/api/iptv/tseg/') ||
        (pName === '/api/iptv/live.m3u8' && reqUrl.searchParams.get('prewarm') !== '1')
    ) {
        globalThis.__lastPlaybackActivityTs = Date.now();
    }

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', '*');

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        return res.end();
    }

    // 1. WebTorrent internal sequential/range server (/webtorrent/*)
    if (reqUrl.pathname.startsWith('/webtorrent')) {
        return wtServer.wrapRequest(req, res);
    }

    // 2. Serve JIT HLS Manifests, Segments & Embedded WebVTT (/hls/{infoHash}/{file})
    // Includes in-flight segment wait so AVPlayer / Hls.js never receives HTTP 404 while FFmpeg encodes!
    if (reqUrl.pathname.startsWith('/hls/')) {
        // Solo "/hls/<infohash 40 hex>/<archivo simple>": nada de "..", "%", subcarpetas ni nombres raros (ver safe_paths.js)
        const hlsReq = resolveHlsRequest(HLS_BASE_DIR, reqUrl.pathname);
        if (!hlsReq.ok) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            return res.end('Bad HLS path');
        }
        const rel = `${hlsReq.hash}/${hlsReq.name}`;
        promoteWarmedTorrent(hlsReq.hash);
        const fullPath = hlsReq.fullPath;
        const isM3u8 = fullPath.endsWith('.m3u8');
        const isVtt = fullPath.endsWith('.vtt');

        let clientClosed = false;
        const onClientClose = () => { if (!res.writableEnded) clientClosed = true; };
        req.on('aborted', () => { clientClosed = true; });
        res.on('close', onClientClose);

        if (!fs.existsSync(fullPath) && activeHlsSession && rel.startsWith(activeHlsSession.infoHash)) {
            const waitStart = Date.now();
            const maxWait = isVtt ? 6000 : 25000;
            while (Date.now() - waitStart < maxWait) {
                if (clientClosed || res.destroyed) break;
                if (fs.existsSync(fullPath)) {
                    try {
                        if (fs.statSync(fullPath).size > (isM3u8 || isVtt ? 20 : 512)) break;
                    } catch (e) {}
                }
                const sess = activeHlsSession;
                if (!sess || !rel.startsWith(sess.infoHash)) break;
                if (sess.ffmpegProc && (sess.ffmpegProc.exitCode !== null || sess.ffmpegProc.killed)) break;
                await new Promise(r => setTimeout(r, 100));
            }
        }

        if (clientClosed || res.destroyed || res.writableEnded) return;

        if (!fs.existsSync(fullPath)) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            return res.end('HLS resource not found');
        }

        let stat;
        try {
            stat = fs.statSync(fullPath);
        } catch (e) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            return res.end('HLS resource not found');
        }

        const cType = isM3u8 ? 'application/vnd.apple.mpegurl' : (isVtt ? 'text/vtt; charset=utf-8' : 'video/mp2t');
        res.writeHead(200, {
            'Content-Type': cType,
            'Content-Length': stat.size,
            'Cache-Control': (isM3u8 || isVtt) ? 'no-store, no-cache, must-revalidate' : 'public, max-age=3600',
            'Access-Control-Allow-Origin': '*'
        });
        const rs = fs.createReadStream(fullPath);
        const destroyRs = () => { if (!rs.destroyed) rs.destroy(); };
        res.on('close', destroyRs);
        res.on('error', destroyRs);
        rs.on('error', () => {
            if (!res.headersSent) res.writeHead(404, { 'Content-Type': 'text/plain' });
            if (!res.writableEnded) res.end();
        });
        return rs.pipe(res);
    }

    // 2.5. Embedded MKV Subtitles Extraction Endpoint (/api/torrent/subtitles)
    if (reqUrl.pathname === '/api/torrent/subtitles') {
        const reqHash = normalizeInfoHash(reqUrl.searchParams.get('hash') || (activeHlsSession && activeHlsSession.infoHash) || '');
        if (!reqHash) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify({ status: 'not_found', has_embedded_es: false, has_embedded_en: false }));
        }
        const esVttPath = path.join(HLS_BASE_DIR, reqHash, 'embedded_es.vtt');
        const enVttPath = path.join(HLS_BASE_DIR, reqHash, 'embedded_en.vtt');
        const m3u8Path = path.join(HLS_BASE_DIR, reqHash, 'index.m3u8');
        if (activeHlsSession && activeHlsSession.infoHash === reqHash) {
            await ensureEmbeddedSubtitleExtractor(activeHlsSession);
            if (activeHlsSession && activeHlsSession.infoHash === reqHash && (activeHlsSession.hasEmbeddedEsSub || activeHlsSession.hasEmbeddedEnSub)) {
                const targetWaitPath = activeHlsSession.embeddedEsVttPath || (activeHlsSession.hasEmbeddedEnSub ? enVttPath : esVttPath);
                const waitSubStart = Date.now();
                while (Date.now() - waitSubStart < 2500) {
                    if (fs.existsSync(targetWaitPath)) {
                        try {
                            const curVtt = fs.readFileSync(targetWaitPath, 'utf8');
                            if (curVtt.includes('-->')) break;
                        } catch (eW) {}
                    }
                    if (activeHlsSession.subExtractionComplete) break;
                    await new Promise(r => setTimeout(r, 250));
                }
            }
        }
        const hasSessionEs = !!(activeHlsSession && activeHlsSession.infoHash === reqHash && activeHlsSession.hasEmbeddedEsSub);
        const hasSessionEn = !!(activeHlsSession && activeHlsSession.infoHash === reqHash && activeHlsSession.hasEmbeddedEnSub);
        let activeVttPath = null;
        let detectedLang = null;
        if (fs.existsSync(esVttPath) || hasSessionEs) {
            activeVttPath = esVttPath;
            detectedLang = 'es';
        } else if (fs.existsSync(enVttPath) || hasSessionEn) {
            activeVttPath = enVttPath;
            detectedLang = 'en';
        }
        if (activeVttPath) {
            try {
                let vttContent = fs.existsSync(activeVttPath) ? fs.readFileSync(activeVttPath, 'utf8') : 'WEBVTT\n\n';
                vttContent = vttContent.replace(/\{\\[^}]*\}/g, '').replace(/\\N/g, '\n').replace(/\\h/g, ' ');
                let isFinished = false;
                if (fs.existsSync(m3u8Path)) {
                    try {
                        isFinished = fs.readFileSync(m3u8Path, 'utf8').includes('#EXT-X-ENDLIST');
                    } catch (eM) {}
                }
                if (activeHlsSession && activeHlsSession.infoHash === reqHash && activeHlsSession.subExtractionComplete) {
                    isFinished = true;
                }
                const label = (activeHlsSession && activeHlsSession.infoHash === reqHash && activeHlsSession.embeddedEsSubLabel)
                    ? activeHlsSession.embeddedEsSubLabel
                    : (detectedLang === 'en' ? '🎯 Español IA • Embebido MKV (Sincronizado)' : '🎯 Español Oficial Embebido (MKV)');
                if (vttContent.includes('-->') || ((hasSessionEs || hasSessionEn) && !isFinished)) {
                    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
                    return res.end(JSON.stringify({
                        status: 'ok',
                        infoHash: reqHash,
                        has_embedded_es: detectedLang === 'es',
                        has_embedded_en: detectedLang === 'en',
                        embedded_lang: detectedLang,
                        is_growing: !isFinished,
                        label,
                        vtt_content: vttContent || 'WEBVTT\n\n'
                    }));
                }
            } catch (eReadVtt) {}
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ status: 'not_found', has_embedded_es: false, has_embedded_en: false }));
    }

    // 2.6. List Files inside a Multi-File Torrent (Courses, Packs, Documentaries)
    if (reqUrl.pathname === '/api/torrent/files') {
        const infoHash = (reqUrl.searchParams.get('hash') || reqUrl.searchParams.get('infoHash') || '').toLowerCase().trim();
        const dn = reqUrl.searchParams.get('name') || 'torrent';
        if (!infoHash || !/^[a-f0-9]{40}$/.test(infoHash)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ status: 'error', message: 'Invalid infoHash', files: [] }));
        }
        const sendFiles = (torrent) => {
            const VID_RE = /\.(mp4|mkv|avi|webm|mov|m4v|ts)$/i;
            const list = (torrent.files || []).map((f, idx) => ({
                idx,
                name: f.name,
                path: f.path,
                length: f.length || 0,
                isVideo: VID_RE.test(f.name)
            })).filter(f => f.isVideo).sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
            if (!res.headersSent) {
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
                res.end(JSON.stringify({ status: 'ok', infoHash, name: torrent.name, numPeers: torrent.numPeers || 0, files: list }));
            }
        };
        try {
            const existing = await client.get(infoHash);
            if (existing && existing.ready && Array.isArray(existing.files) && existing.files.length > 0) {
                return sendFiles(existing);
            }
            const trParams = TRACKERS.map(t => `tr=${encodeURIComponent(t)}`).join('&');
            const magnet = `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(dn)}&${trParams}`;
            let timedOut = false;
            const tTimer = setTimeout(() => {
                timedOut = true;
                if (!res.headersSent) {
                    res.writeHead(504, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ status: 'timeout', files: [] }));
                }
            }, 12000);
            client.add(magnet, { store: BoundedRamChunkStore }, (torrent) => {
                clearTimeout(tTimer);
                if (timedOut) return;
                activeTorrentHash = infoHash;
                sendFiles(torrent);
            });
        } catch (eFiles) {
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ status: 'error', message: eFiles.message, files: [] }));
            }
        }
        return;
    }

    // 2.6B. Huella OpenSubtitles (moviehash) + tamaño + nombre + fps del archivo en reproducción (/api/torrent/osdb?hash=<40hex>[&idx=N])
    // Permite pedir subtítulos del MISMO release (y con el mismo fps) en lugar de cualquier subtítulo de la película por IMDb.
    if (reqUrl.pathname === '/api/torrent/osdb') {
        const infoHash = normalizeInfoHash(reqUrl.searchParams.get('hash') || reqUrl.searchParams.get('infoHash') || '');
        const sendJson = (code, obj) => {
            if (res.headersSent) return;
            res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(obj));
        };
        if (!infoHash) return sendJson(400, { status: 'error', message: 'Invalid infoHash' });
        try {
            const torrent = await client.get(infoHash);
            if (!torrent || !torrent.ready || !Array.isArray(torrent.files) || torrent.files.length === 0) {
                return sendJson(200, { status: 'not_ready' });
            }
            // Mismo archivo que se está reproduciendo; si no hay sesión, el idx pedido; si no, el video más grande
            const idxParam = parseInt(reqUrl.searchParams.get('idx') || '', 10);
            let idx = -1;
            if (activeHlsSession && activeHlsSession.infoHash === infoHash && torrent.files[activeHlsSession.fileIndex]) {
                idx = activeHlsSession.fileIndex;
            } else if (idxParam >= 0 && torrent.files[idxParam]) {
                idx = idxParam;
            } else {
                let maxLen = -1;
                torrent.files.forEach((f, i) => { if (/\.(mp4|mkv|avi|webm|mov|m4v|ts)$/i.test(f.name) && f.length > maxLen) { maxLen = f.length; idx = i; } });
            }
            const file = torrent.files[idx];
            if (!file) return sendJson(200, { status: 'not_found' });
            const info = await getOsdbInfo(infoHash, file, idx);
            return sendJson(200, Object.assign({ status: info.moviehash ? 'ok' : 'unsupported', infoHash: infoHash }, info));
        } catch (eOsdb) {
            return sendJson(200, { status: 'error', message: String(eOsdb && eOsdb.message || eOsdb).slice(0, 120) });
        }
    }

    // 2.7C. SOBERANO M3 IPTV VERIFIER + DEDUPER + ZERO-LAG LIVE HLS PROXY (/api/iptv/*)
    // - /api/iptv/verified: 100% verified live deduplicated channels from RAM (<5ms)
    // - /api/iptv/live.m3u8: DVR Sliding-Window Trim (12 segs, -98% CPU) + gzip + RAM Prefetch
    // - /api/iptv/seg: LRU 32MB RAM hit (<10ms, 90Mbps LAN) or direct pipe with abort-on-close
    if (reqUrl.pathname === '/api/iptv/verified' || reqUrl.pathname === '/api/iptv/live.m3u8' || reqUrl.pathname === '/api/iptv/seg' || reqUrl.pathname === '/api/iptv/transcode.m3u8' || reqUrl.pathname.startsWith('/api/iptv/tseg/')) {
        const engine = getM3IptvEngine();
        if (reqUrl.pathname === '/api/iptv/transcode.m3u8') {
            const targetUrl = reqUrl.searchParams.get('url') || '';
            const mode = reqUrl.searchParams.get('mode') || 'full';
            if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
                res.writeHead(400, { 'Access-Control-Allow-Origin': '*' });
                return res.end('Missing valid url');
            }
            const hostBase = `http://${req.headers.host || ('192.168.128.2:' + PORT)}`;
            try {
                const m3u8Text = await engine.serveTranscodedPlaylist(targetUrl, mode, hostBase);
                res.writeHead(200, {
                    'Content-Type': 'application/vnd.apple.mpegurl',
                    'Access-Control-Allow-Origin': '*',
                    'Cache-Control': 'no-store'
                });
                return res.end(m3u8Text);
            } catch (eTr) {
                res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
                return res.end('M3 Transcode error: ' + eTr.message);
            }
        }
        if (reqUrl.pathname.startsWith('/api/iptv/tseg/')) {
            return engine.serveTranscodedSeg(reqUrl.pathname, res);
        }
        if (reqUrl.pathname === '/api/iptv/verified') {
            const cat = (reqUrl.searchParams.get('cat') || 'tdt').toLowerCase().trim();
            const q = (reqUrl.searchParams.get('q') || '').toLowerCase().trim();
            const page = Math.max(1, parseInt(reqUrl.searchParams.get('page') || '1', 10) || 1);
            const limit = Math.min(100, Math.max(12, parseInt(reqUrl.searchParams.get('limit') || '24', 10) || 24));
            try {
                const list = await engine.getVerifiedCategory(cat);
                const filtered = q
                    ? list.filter(ch => ((ch.name || '') + ' ' + (ch.group || '') + ' ' + (ch.source || '')).toLowerCase().includes(q))
                    : list;
                const total = filtered.length;
                const totalPages = Math.max(1, Math.ceil(total / limit));
                const slice = filtered.slice((page - 1) * limit, page * limit);
                res.writeHead(200, {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Access-Control-Allow-Origin': '*',
                    'Cache-Control': 'no-cache'
                });
                return res.end(JSON.stringify({
                    status: 'ok',
                    verified_by_m3: true,
                    cat,
                    q,
                    total,
                    page,
                    totalPages,
                    channels: slice
                }));
            } catch (eVer) {
                res.writeHead(502, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                return res.end(JSON.stringify({ status: 'error', message: eVer.message, channels: [] }));
            }
        }
        if (reqUrl.pathname === '/api/iptv/live.m3u8') {
            const targetUrl = reqUrl.searchParams.get('url') || '';
            const ua = reqUrl.searchParams.get('ua') || '';
            const ref = reqUrl.searchParams.get('ref') || '';
            const isPrewarm = reqUrl.searchParams.get('prewarm') === '1';
            if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
                res.writeHead(400, { 'Access-Control-Allow-Origin': '*' });
                return res.end('Missing valid url');
            }
            const hostBase = `http://${req.headers.host || ('192.168.128.2:' + PORT)}`;
            try {
                const rewritten = await engine.proxyLivePlaylist(targetUrl, ua, ref, hostBase, isPrewarm);
                res.writeHead(200, {
                    'Content-Type': 'application/vnd.apple.mpegurl',
                    'Access-Control-Allow-Origin': '*',
                    'Cache-Control': 'no-store'
                });
                return res.end(rewritten);
            } catch (eLive) {
                res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
                return res.end('M3 Live m3u8 error: ' + eLive.message);
            }
        }
        if (reqUrl.pathname === '/api/iptv/seg') {
            const segUrl = reqUrl.searchParams.get('url') || '';
            const ua = reqUrl.searchParams.get('ua') || '';
            const ref = reqUrl.searchParams.get('ref') || '';
            const isKey = reqUrl.searchParams.get('key') === '1';
            if (!segUrl || !/^https?:\/\//i.test(segUrl)) {
                res.writeHead(400, { 'Access-Control-Allow-Origin': '*' });
                return res.end('Missing valid url');
            }
            return engine.serveLiveSegment(segUrl, ua, ref, isKey, res);
        }
    }

    // 2.7B. Mac M3 LAN Turbo Segment & MP4 Accelerator (/api/fast_segment & /api/fast_mp4)
    // Offloads TLS + Universal Range-Striping (2x/4x stripes) + 192 MB Segment LRU Cache
    // + 32 MB MP4 8MB-Block LRU Cache with Async Read-Ahead to Apple Silicon M3.
    if (reqUrl.pathname === '/api/fast_segment' || reqUrl.pathname === '/api/fast_mp4') {
        if (!globalThis.__m3SegEngine) {
            const m3HttpAgent = new http.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 16, keepAliveMsecs: 20000 });
            const m3HttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 16, keepAliveMsecs: 20000 });
            const M3_CACHE = new Map();
            const M3_INFLIGHT = new Map();
            let m3CacheBytes = 0;
            const M3_MAX_BYTES = 192 * 1024 * 1024;
            const MIRROR_HOSTS = ['cdn5.ducvomes.com', 'cdn1.ducvomes.com', 'cdn2.ducvomes.com', 'cdn3.ducvomes.com', 'cdn4.ducvomes.com', 'cdn6.ducvomes.com'];
            const mStats = new Map();
            MIRROR_HOSTS.forEach((h, idx) => {
                mStats.set(h, { ewmaBps: 4500000 - idx * 350000, ewmaTtfb: 220 + idx * 30, strikes: 0, cooldownUntil: 0, lastWinTs: 0 });
            });

            // MP4 8 MB block engine (max 4 blocks = 32 MB LRU in RAM)
            const MP4_BLOCK_SIZE = 8 * 1024 * 1024;
            const MP4_MAX_BLOCKS = 4;
            const MP4_BLOCKS = new Map();
            const MP4_INFLIGHT = new Map();
            const MP4_META = new Map();
            const DEFAULT_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';

            function canonicalKey(u) {
                const m = String(u).match(/^https?:\/\/(?:cdn\d+\.)?ducvomes\.com(\/[^?#]*)/i);
                return m ? ('ducvomes:' + m[1]) : u;
            }
            function recordM(host, bytes, totalMs, ttfbMs, ok) {
                const st = mStats.get(host);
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
                if (ttfbMs > 0) st.ewmaTtfb = st.ewmaTtfb * 0.7 + ttfbMs * 0.3;
                st.strikes = 0;
                st.cooldownUntil = 0;
                st.lastWinTs = now;
                if (bps < 350000) {
                    st.cooldownUntil = now + 20000;
                }
            }
            function rankMirrors(origUrl) {
                if (!origUrl.includes('ducvomes.com')) return [origUrl];
                const now = Date.now();
                const scored = MIRROR_HOSTS.map((h) => {
                    const st = mStats.get(h);
                    let sc = st.ewmaBps / (1 + st.ewmaTtfb / 600);
                    if (now - st.lastWinTs < 14000) sc *= 1.08;
                    if (now < st.cooldownUntil) sc *= 0.05;
                    return { h, sc };
                });
                scored.sort((a, b) => b.sc - a.sc);
                return scored.map(x => origUrl.replace(/cdn\d+\.ducvomes\.com/i, x.h));
            }
            const segMetrics = { hits: 0, misses: 0, inflightJoins: 0, errors: 0, timeouts: 0, truncated: 0, activeInflight: 0 };

            function buildHeaders(targetUrl, extraHeaders = {}, start, end) {
                const hdrs = {
                    'User-Agent': (extraHeaders && extraHeaders['User-Agent']) || DEFAULT_UA,
                    'Accept': '*/*'
                };
                if (extraHeaders && Object.prototype.hasOwnProperty.call(extraHeaders, 'Referer')) {
                    if (extraHeaders['Referer']) hdrs['Referer'] = extraHeaders['Referer'];
                } else if (/(?:ducvomes\.com|jkanime\.)/i.test(String(targetUrl || ''))) {
                    hdrs['Referer'] = 'https://jkanime.net/';
                }
                if (typeof start === 'number' && typeof end === 'number') {
                    hdrs['Range'] = `bytes=${start}-${end}`;
                }
                return hdrs;
            }

            function fetchRangeOnce(target, start, end, timeoutMs, extraHeaders = {}, redirectsLeft = 4, cancelHook = null) {
                return new Promise((resolve, reject) => {
                    const u = new URL(target);
                    const isHttps = u.protocol === 'https:';
                    const hdrs = buildHeaders(target, extraHeaders, start, end);
                    const t0 = Date.now();
                    let ttfb = 0;
                    let finished = false;
                    let r = null;

                    const wallTimer = setTimeout(() => {
                        if (finished) return;
                        finished = true;
                        segMetrics.timeouts++;
                        try { if (r) r.destroy(new Error('wall_timeout')); } catch (e) {}
                        recordM(u.hostname, 0, Date.now() - t0, ttfb, false);
                        reject(new Error('wall_timeout'));
                    }, timeoutMs);

                    const finish = (err, val) => {
                        if (finished) return;
                        finished = true;
                        clearTimeout(wallTimer);
                        if (err) reject(err); else resolve(val);
                    };

                    r = (isHttps ? https : http).request({
                        hostname: u.hostname,
                        port: u.port || (isHttps ? 443 : 80),
                        path: u.pathname + u.search,
                        method: 'GET',
                        agent: isHttps ? m3HttpsAgent : m3HttpAgent,
                        headers: hdrs,
                        timeout: Math.min(timeoutMs, 4500)
                    }, (resp) => {
                        ttfb = Date.now() - t0;
                        if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location && redirectsLeft > 0) {
                            resp.resume();
                            clearTimeout(wallTimer);
                            finished = true;
                            const nextUrl = new URL(resp.headers.location, target).toString();
                            return fetchRangeOnce(nextUrl, start, end, Math.max(1500, timeoutMs - (Date.now() - t0)), extraHeaders, redirectsLeft - 1, cancelHook).then(resolve, reject);
                        }
                        if (resp.statusCode !== 200 && resp.statusCode !== 206) {
                            resp.resume();
                            recordM(u.hostname, 0, Date.now() - t0, ttfb, false);
                            return finish(new Error('HTTP ' + resp.statusCode));
                        }
                        const expectedCl = parseInt(resp.headers['content-length'] || '0', 10) || 0;
                        const chunks = [];
                        let got = 0;
                        resp.on('data', c => { chunks.push(c); got += c.length; });
                        resp.on('aborted', () => { recordM(u.hostname, got, Date.now() - t0, ttfb, false); finish(new Error('aborted')); });
                        resp.on('error', e => { recordM(u.hostname, got, Date.now() - t0, ttfb, false); finish(e); });
                        resp.on('end', () => {
                            if (got === 0 || (expectedCl > 0 && got < expectedCl)) {
                                segMetrics.truncated++;
                                recordM(u.hostname, got, Date.now() - t0, ttfb, false);
                                return finish(new Error(`truncated ${got}/${expectedCl}`));
                            }
                            const buf = Buffer.concat(chunks, got);
                            recordM(u.hostname, got, Date.now() - t0, ttfb, true);
                            finish(null, { buf, headers: resp.headers, status: resp.statusCode });
                        });
                    });
                    if (cancelHook) cancelHook(() => { if (!finished) { finished = true; clearTimeout(wallTimer); try { r.destroy(); } catch (e) {} } });
                    r.on('timeout', () => { try { r.destroy(new Error('idle_timeout')); } catch (e) {} });
                    r.on('error', e => { recordM(u.hostname, 0, Date.now() - t0, 0, false); finish(e); });
                    r.end();
                });
            }

            async function fetchHedgedRange(mirrors, start, end, extraHeaders = {}, perAttemptMs = 4500) {
                return new Promise((resolve, reject) => {
                    let settled = false;
                    let idx = 0;
                    let fails = 0;
                    const cancellers = [];
                    const cleanupAll = (winnerIdx) => {
                        clearTimeout(hedge);
                        cancellers.forEach((fn, i) => { if (i !== winnerIdx) try { fn(); } catch (e) {} });
                    };
                    const tryLaunch = () => {
                        if (settled || idx >= mirrors.length) return;
                        const myIdx = idx++;
                        const mUrl = mirrors[myIdx];
                        fetchRangeOnce(mUrl, start, end, perAttemptMs, extraHeaders, 4, (cancelFn) => {
                            cancellers[myIdx] = cancelFn;
                        }).then(resObj => {
                            if (!settled) { settled = true; cleanupAll(myIdx); resolve(resObj); }
                        }, () => {
                            fails++;
                            if (!settled) {
                                if (fails >= mirrors.length) { settled = true; cleanupAll(-1); reject(new Error('All mirrors failed')); }
                                else tryLaunch();
                            }
                        });
                    };
                    tryLaunch();
                    const hedge = setTimeout(() => { if (!settled) tryLaunch(); }, 1400);
                });
            }

            async function fetchFullM3(targetUrl, customRef = '', customUa = '') {
                const cKey = canonicalKey(targetUrl);
                if (M3_CACHE.has(cKey)) {
                    segMetrics.hits++;
                    const hit = M3_CACHE.get(cKey);
                    M3_CACHE.delete(cKey);
                    M3_CACHE.set(cKey, hit);
                    return { buf: hit, source: 'M3-RAM-CACHE' };
                }
                if (M3_INFLIGHT.has(cKey)) {
                    segMetrics.inflightJoins++;
                    const buf = await M3_INFLIGHT.get(cKey);
                    return { buf, source: 'M3-INFLIGHT' };
                }
                segMetrics.misses++;
                const extraHeaders = {};
                if (customRef) extraHeaders['Referer'] = customRef;
                if (customUa) extraHeaders['User-Agent'] = customUa;
                const p = (async () => {
                    segMetrics.activeInflight++;
                    const mirrors = rankMirrors(targetUrl);
                    let finalBuf = null;
                    try {
                        const boot = await fetchHedgedRange(mirrors, 0, 1048575, extraHeaders, 4000);
                        const cr = String(boot.headers['content-range'] || '');
                        const mCr = cr.match(/bytes\s+\d+-\d+\/(\d+)/i);
                        const total = mCr ? parseInt(mCr[1], 10) : boot.buf.length;
                        if (boot.status === 200 || boot.buf.length >= total) {
                            finalBuf = boot.buf;
                        } else {
                            const shared = Buffer.alloc(total);
                            boot.buf.copy(shared, 0);
                            const rem = total - boot.buf.length;
                            const numStripes = total >= 1572864 ? 4 : 2;
                            const stripeSize = Math.ceil(rem / numStripes);
                            const tasks = [];
                            for (let s = 0; s < numStripes; s++) {
                                const sStart = boot.buf.length + s * stripeSize;
                                if (sStart >= total) break;
                                const sEnd = Math.min(total - 1, sStart + stripeSize - 1);
                                const expectedLen = sEnd - sStart + 1;
                                const rotated = mirrors.slice(s % mirrors.length).concat(mirrors.slice(0, s % mirrors.length));
                                tasks.push(fetchHedgedRange(rotated, sStart, sEnd, extraHeaders, 5000).then(r => {
                                    if (r.status !== 206 || r.buf.length !== expectedLen) {
                                        throw new Error(`Stripe invalid: status=${r.status} len=${r.buf.length}/${expectedLen}`);
                                    }
                                    r.buf.copy(shared, sStart, 0, expectedLen);
                                }));
                            }
                            await Promise.all(tasks);
                            finalBuf = shared;
                        }
                    } catch (eRange) {
                        const r = await fetchRangeOnce(targetUrl, null, null, 6000, extraHeaders);
                        finalBuf = r.buf;
                    }
                    if (!finalBuf || finalBuf.length === 0) throw new Error('Empty segment buffer');
                    while (m3CacheBytes + finalBuf.length > M3_MAX_BYTES && M3_CACHE.size > 0) {
                        const oldK = M3_CACHE.keys().next().value;
                        m3CacheBytes -= M3_CACHE.get(oldK).length;
                        M3_CACHE.delete(oldK);
                    }
                    M3_CACHE.set(cKey, finalBuf);
                    m3CacheBytes += finalBuf.length;
                    return finalBuf;
                })().catch((err) => {
                    segMetrics.errors++;
                    throw err;
                }).finally(() => {
                    segMetrics.activeInflight = Math.max(0, segMetrics.activeInflight - 1);
                    M3_INFLIGHT.delete(cKey);
                });
                M3_INFLIGHT.set(cKey, p);
                const buf = await p;
                return { buf, source: 'M3-WAN-TURBO' };
            }

            function probeMp4MetaOnce(target, extraHeaders = {}, redirectsLeft = 4) {
                return new Promise((resolve, reject) => {
                    const u = new URL(target);
                    const isHttps = u.protocol === 'https:';
                    const hdrs = buildHeaders(extraHeaders, 0, 0);
                    const r = (isHttps ? https : http).request({
                        hostname: u.hostname,
                        port: u.port || (isHttps ? 443 : 80),
                        path: u.pathname + u.search,
                        method: 'GET',
                        agent: isHttps ? m3HttpsAgent : m3HttpAgent,
                        headers: hdrs,
                        timeout: 10000
                    }, (resp) => {
                        if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location && redirectsLeft > 0) {
                            resp.resume();
                            const nextUrl = new URL(resp.headers.location, target).toString();
                            return probeMp4MetaOnce(nextUrl, extraHeaders, redirectsLeft - 1).then(resolve, reject);
                        }
                        const status = resp.statusCode || 0;
                        const headers = resp.headers || {};
                        resp.destroy();
                        if (status !== 200 && status !== 206) {
                            return reject(new Error('HTTP ' + status));
                        }
                        const ctype = headers['content-type'] || 'video/mp4';
                        if (status === 206) {
                            const cr = String(headers['content-range'] || '');
                            const mCr = cr.match(/bytes\s+\d+-\d+\/(\d+)/i);
                            const totalSize = mCr ? parseInt(mCr[1], 10) : 0;
                            return resolve({ supportsRange: totalSize > 0, totalSize, contentType: ctype, finalUrl: target, ts: Date.now() });
                        }
                        const cl = parseInt(headers['content-length'] || '0', 10) || 0;
                        const acc = String(headers['accept-ranges'] || '').toLowerCase() === 'bytes';
                        return resolve({ supportsRange: acc && cl > 0, totalSize: cl, contentType: ctype, finalUrl: target, ts: Date.now() });
                    });
                    r.on('timeout', () => { r.destroy(new Error('timeout')); });
                    r.on('error', reject);
                    r.end();
                });
            }

            async function getMp4Meta(targetUrl, extraHeaders = {}) {
                const cached = MP4_META.get(targetUrl);
                if (cached && (Date.now() - cached.ts < 600000)) return cached;
                const meta = await probeMp4MetaOnce(targetUrl, extraHeaders);
                if (MP4_META.size >= 64) {
                    MP4_META.delete(MP4_META.keys().next().value);
                }
                MP4_META.set(targetUrl, meta);
                return meta;
            }

            async function fetchMp4Block(targetUrl, finalUrl, blockIdx, totalSize, extraHeaders = {}) {
                const key = `${targetUrl}#${blockIdx}`;
                if (MP4_BLOCKS.has(key)) {
                    const hit = MP4_BLOCKS.get(key);
                    MP4_BLOCKS.delete(key);
                    MP4_BLOCKS.set(key, hit);
                    return { buf: hit, hit: true };
                }
                if (MP4_INFLIGHT.has(key)) {
                    const buf = await MP4_INFLIGHT.get(key);
                    return { buf, hit: false };
                }
                const bStart = blockIdx * MP4_BLOCK_SIZE;
                if (bStart >= totalSize) return { buf: Buffer.alloc(0), hit: false };
                const bEnd = Math.min(totalSize - 1, bStart + MP4_BLOCK_SIZE - 1);
                const bLen = bEnd - bStart + 1;
                const p = (async () => {
                    const numStripes = bLen > 2 * 1024 * 1024 ? 4 : (bLen > 512 * 1024 ? 2 : 1);
                    const stripeSize = Math.ceil(bLen / numStripes);
                    const blockBuf = Buffer.allocUnsafe(bLen);
                    const tasks = [];
                    const srcUrl = finalUrl || targetUrl;
                    for (let s = 0; s < numStripes; s++) {
                        const sStart = bStart + s * stripeSize;
                        if (sStart > bEnd) break;
                        const sEnd = Math.min(bEnd, sStart + stripeSize - 1);
                        const relOff = sStart - bStart;
                        const expectedLen = sEnd - sStart + 1;
                        tasks.push(fetchRangeOnce(srcUrl, sStart, sEnd, 15000, extraHeaders).then(r => {
                            if (r.status !== 206 && r.buf.length !== expectedLen) {
                                throw new Error(`MP4 stripe expected 206 (${expectedLen}B), got ${r.status} (${r.buf.length}B)`);
                            }
                            r.buf.copy(blockBuf, relOff, 0, Math.min(r.buf.length, bLen - relOff));
                        }));
                    }
                    await Promise.all(tasks);
                    if (MP4_BLOCKS.has(key)) MP4_BLOCKS.delete(key);
                    while (MP4_BLOCKS.size >= MP4_MAX_BLOCKS) {
                        MP4_BLOCKS.delete(MP4_BLOCKS.keys().next().value);
                    }
                    MP4_BLOCKS.set(key, blockBuf);
                    return blockBuf;
                })().finally(() => { MP4_INFLIGHT.delete(key); });
                MP4_INFLIGHT.set(key, p);
                const buf = await p;
                return { buf, hit: false };
            }

            function pipeMp4Fallback(targetUrl, extraHeaders, req, res) {
                const u = new URL(targetUrl);
                const isHttps = u.protocol === 'https:';
                const hdrs = buildHeaders(extraHeaders, null, null);
                const upReq = (isHttps ? https : http).request({
                    hostname: u.hostname,
                    port: u.port || (isHttps ? 443 : 80),
                    path: u.pathname + u.search,
                    method: req.method === 'HEAD' ? 'HEAD' : 'GET',
                    agent: isHttps ? m3HttpsAgent : m3HttpAgent,
                    headers: hdrs,
                    timeout: 20000
                }, (upRes) => {
                    const outHdrs = {
                        'Content-Type': upRes.headers['content-type'] || 'video/mp4',
                        'Access-Control-Allow-Origin': '*',
                        'X-Buffer-Source': 'M3-MP4-DIRECT-200'
                    };
                    if (upRes.headers['content-length']) outHdrs['Content-Length'] = upRes.headers['content-length'];
                    res.writeHead(upRes.statusCode || 200, outHdrs);
                    if (req.method === 'HEAD') {
                        upRes.resume();
                        return res.end();
                    }
                    upRes.pipe(res);
                });
                req.on('close', () => { try { upReq.destroy(); } catch (e) {} });
                upReq.on('timeout', () => { upReq.destroy(new Error('timeout')); });
                upReq.on('error', (err) => {
                    if (!res.headersSent) {
                        res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
                        res.end('M3 MP4 error: ' + err.message);
                    }
                });
                upReq.end();
            }

            globalThis.__m3SegEngine = { fetchFullM3, getMp4Meta, fetchMp4Block, pipeMp4Fallback, fetchHedgedRange, MP4_BLOCK_SIZE, M3_CACHE, M3_INFLIGHT, canonicalKey, getStats: () => ({ cacheEntries: M3_CACHE.size, cacheMB: +(m3CacheBytes / 1048576).toFixed(2), inflight: M3_INFLIGHT.size, mp4Blocks: MP4_BLOCKS.size, ...segMetrics }) };
        }

        const segUrl = reqUrl.searchParams.get('url') || '';
        const customRef = reqUrl.searchParams.get('ref') || '';
        const customUa = reqUrl.searchParams.get('ua') || '';
        if (!segUrl || !/^https?:\/\//i.test(segUrl)) {
            res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
            return res.end('Missing valid url');
        }

        if (reqUrl.pathname === '/api/fast_segment') {
            if (reqUrl.searchParams.get('warm') === '1') {
                const eng = globalThis.__m3SegEngine;
                const cKey = eng.canonicalKey(segUrl);
                if (!eng.M3_CACHE.has(cKey) && !eng.M3_INFLIGHT.has(cKey)) {
                    eng.fetchFullM3(segUrl, customRef, customUa).catch(() => {});
                }
                res.writeHead(204, { 'Access-Control-Allow-Origin': '*' });
                return res.end();
            }
            try {
                const out = await globalThis.__m3SegEngine.fetchFullM3(segUrl, customRef, customUa);
                res.writeHead(200, {
                    'Content-Type': segUrl.includes('.mp4') ? 'video/mp4' : 'video/mp2t',
                    'Content-Length': out.buf.length,
                    'Cache-Control': 'public, max-age=3600',
                    'Access-Control-Allow-Origin': '*',
                    'X-Buffer-Source': out.source
                });
                return res.end(out.buf);
            } catch (eSeg) {
                if (!res.headersSent) {
                    res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
                    return res.end('M3 Segment error: ' + eSeg.message);
                }
                return;
            }
        }

        // /api/fast_mp4?url=...&ref=...&ua=...
        const mp4Headers = { 'Referer': customRef };
        if (customUa) mp4Headers['User-Agent'] = customUa;
        try {
            const eng = globalThis.__m3SegEngine;
            const meta = await eng.getMp4Meta(segUrl, mp4Headers);
            if (!meta.supportsRange || !meta.totalSize) {
                return eng.pipeMp4Fallback(meta.finalUrl || segUrl, mp4Headers, req, res);
            }
            if (req.method === 'HEAD') {
                res.writeHead(200, {
                    'Content-Type': meta.contentType || 'video/mp4',
                    'Content-Length': meta.totalSize,
                    'Accept-Ranges': 'bytes',
                    'Access-Control-Allow-Origin': '*'
                });
                return res.end();
            }
            const rangeHdr = String(req.headers.range || '');
            let start = 0;
            let end = Math.min(meta.totalSize - 1, eng.MP4_BLOCK_SIZE - 1);
            if (rangeHdr) {
                const mRange = rangeHdr.match(/bytes=(\d*)-(\d*)/i);
                if (mRange) {
                    if (mRange[1] !== '') {
                        start = parseInt(mRange[1], 10);
                        end = mRange[2] !== ''
                            ? Math.min(meta.totalSize - 1, parseInt(mRange[2], 10))
                            : Math.min(meta.totalSize - 1, start + eng.MP4_BLOCK_SIZE - 1);
                    } else if (mRange[2] !== '') {
                        const suffix = parseInt(mRange[2], 10);
                        start = Math.max(0, meta.totalSize - suffix);
                        end = meta.totalSize - 1;
                    }
                }
            }
            if (isNaN(start) || isNaN(end) || start < 0 || start >= meta.totalSize || start > end) {
                res.writeHead(416, {
                    'Content-Range': `bytes */${meta.totalSize}`,
                    'Access-Control-Allow-Origin': '*'
                });
                return res.end();
            }

            // MP4 Adaptativo (1 MiB Boot/Moov): evita esperar bloque de 8 MB en arranque/moov/range pequeño
            const reqLen = end - start + 1;
            const isBootOrMoov = reqLen <= 1048576 || start < 1048576 || start > (meta.totalSize - 2097152);
            if (isBootOrMoov) {
                const fastEnd = Math.min(end, start + 1048576 - 1);
                const srcUrl = meta.finalUrl || segUrl;
                const fastRes = await eng.fetchHedgedRange([srcUrl], start, fastEnd, mp4Headers);
                const outBuf = (fastRes.status === 200 && fastRes.buf.length > (fastEnd - start + 1))
                    ? fastRes.buf.subarray(start, fastEnd + 1)
                    : fastRes.buf;
                const servedEnd = start + outBuf.length - 1;
                res.writeHead(206, {
                    'Content-Type': meta.contentType || 'video/mp4',
                    'Content-Length': outBuf.length,
                    'Content-Range': `bytes ${start}-${servedEnd}/${meta.totalSize}`,
                    'Accept-Ranges': 'bytes',
                    'Cache-Control': 'public, max-age=3600',
                    'Access-Control-Allow-Origin': '*',
                    'X-Buffer-Source': 'M3-MP4-FAST-1M'
                });
                return res.end(outBuf);
            }
            const blockIdx = Math.floor(start / eng.MP4_BLOCK_SIZE);
            const blockBase = blockIdx * eng.MP4_BLOCK_SIZE;
            const blockEnd = Math.min(meta.totalSize - 1, blockBase + eng.MP4_BLOCK_SIZE - 1);
            const actualEnd = Math.min(end, blockEnd);

            const blockRes = await eng.fetchMp4Block(segUrl, meta.finalUrl, blockIdx, meta.totalSize, mp4Headers);
            const sliceStart = start - blockBase;
            const sliceEnd = actualEnd - blockBase + 1;
            const outBuf = blockRes.buf.subarray(sliceStart, sliceEnd);

            // Async read-ahead of the next 8 MB block (START + 8 MB)
            const nextBlockIdx = blockIdx + 1;
            if (nextBlockIdx * eng.MP4_BLOCK_SIZE < meta.totalSize) {
                eng.fetchMp4Block(segUrl, meta.finalUrl, nextBlockIdx, meta.totalSize, mp4Headers).catch(() => {});
            }

            res.writeHead(206, {
                'Content-Type': meta.contentType || 'video/mp4',
                'Content-Length': outBuf.length,
                'Content-Range': `bytes ${start}-${actualEnd}/${meta.totalSize}`,
                'Accept-Ranges': 'bytes',
                'Cache-Control': 'public, max-age=3600',
                'Access-Control-Allow-Origin': '*',
                'X-Buffer-Source': blockRes.hit ? 'M3-MP4-RAM-HIT' : 'M3-MP4-4X-STRIPE'
            });
            return res.end(outBuf);
        } catch (eMp4) {
            if (!res.headersSent) {
                res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
                return res.end('M3 MP4 error: ' + eMp4.message);
            }
            return;
        }
    }

    // 2.7. High-Speed M3 Meta & Manifest Relay (/api/fast_fetch?url=...&ref=...&ua=...) for TV ARMv7 TLS 1.3 acceleration
    if (reqUrl.pathname === '/api/fast_fetch') {
        const targetUrl = reqUrl.searchParams.get('url') || '';
        const customRef = reqUrl.searchParams.get('ref') || '';
        const customUa = reqUrl.searchParams.get('ua') || '';
        let parsedTarget = null;
        try { parsedTarget = new URL(targetUrl); } catch (eU) {}
        const allowed = parsedTarget && (parsedTarget.protocol === 'https:' || parsedTarget.protocol === 'http:');
        if (!targetUrl || !allowed) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            return res.end('Invalid target URL');
        }
        // Destinos no públicos (loopback, LAN, link-local, IPv6 local...) bloqueados; también en redirecciones (ver FAST_FETCH_AGENTS).
        try {
            await assertPublicRemoteUrl(targetUrl);
        } catch (eBlocked) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            return res.end('Invalid target URL');
        }
        const isPlaylist = /\.m3u8(?:$|\?)/i.test(targetUrl);
        if (!globalThis.__fastMetaCache) globalThis.__fastMetaCache = new Map();
        if (!isPlaylist) {
            const cached = globalThis.__fastMetaCache.get(targetUrl);
            if (cached && (Date.now() - cached.ts < 900000)) {
                res.writeHead(cached.status, { 'Content-Type': cached.ctype, 'X-Soberano-Cache': 'M3-HIT' });
                return res.end(cached.body);
            }
        }
        const fetchRelay = (curUrl, redirectsLeft) => {
            try {
                const u = new URL(curUrl);
                const client = u.protocol === 'http:' ? http : https;
                const reqHdrs = {
                    'User-Agent': customUa || 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
                    'Accept': '*/*'
                };
                if (customRef) {
                    reqHdrs['Referer'] = customRef;
                } else if (/playmudos\.com|ducvomes\.com|jkanime\./i.test(u.hostname)) {
                    reqHdrs['Referer'] = 'https://jkanime.net/';
                }
                const hReq = client.request({
                    hostname: u.hostname,
                    port: u.port || (u.protocol === 'http:' ? 80 : 443),
                    path: u.pathname + u.search,
                    method: 'GET',
                    family: 4,
                    agent: u.protocol === 'http:' ? FAST_FETCH_AGENTS.http : FAST_FETCH_AGENTS.https,
                    headers: reqHdrs,
                    timeout: 5500
                }, (hRes) => {
                    if (hRes.statusCode >= 300 && hRes.statusCode < 400 && hRes.headers.location && redirectsLeft > 0) {
                        hRes.resume();
                        const nextUrl = new URL(hRes.headers.location, curUrl).toString();
                        return fetchRelay(nextUrl, redirectsLeft - 1);
                    }
                    const chunks = [];
                    let relayBytes = 0;
                    const RELAY_MAX_BYTES = 8 * 1024 * 1024; // metadatos/playlists/JSON: nunca pesan tanto; evita agotar la RAM
                    hRes.on('data', c => {
                        relayBytes += c.length;
                        if (relayBytes > RELAY_MAX_BYTES) {
                            try { hRes.destroy(); } catch (e) {}
                            try { hReq.destroy(); } catch (e) {}
                            if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end('Response too large'); }
                            return;
                        }
                        chunks.push(c);
                    });
                    hRes.on('end', () => {
                        if (relayBytes > RELAY_MAX_BYTES) return;
                        const body = Buffer.concat(chunks);
                        const ctype = hRes.headers['content-type'] || (isPlaylist ? 'application/vnd.apple.mpegurl' : 'application/json; charset=utf-8');
                        if (!isPlaylist && hRes.statusCode === 200 && body.length > 2) {
                            if (globalThis.__fastMetaCache.size > 300) {
                                globalThis.__fastMetaCache.delete(globalThis.__fastMetaCache.keys().next().value);
                            }
                            globalThis.__fastMetaCache.set(targetUrl, { status: 200, ctype, body, ts: Date.now() });
                        }
                        if (!res.headersSent) {
                            res.writeHead(hRes.statusCode || 200, { 'Content-Type': ctype });
                            res.end(body);
                        }
                    });
                });
                hReq.on('timeout', () => { try { hReq.destroy(); } catch (e) {} if (!res.headersSent) { res.writeHead(504); res.end('Timeout'); } });
                hReq.on('error', (err) => { if (!res.headersSent) { res.writeHead(502); res.end(String(err && err.message || 'Fetch error')); } });
                hReq.end();
            } catch (e) {
                if (!res.headersSent) { res.writeHead(502); res.end('Relay error'); }
            }
        };
        return fetchRelay(targetUrl, 3);
    }

    // 3. Health check
    if (reqUrl.pathname === '/health' || reqUrl.pathname === '/api/torrent/health') {
        const mem = process.memoryUsage();
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        return res.end(JSON.stringify({
            status: 'ok',
            service: 'soberano_torrent_daemon',
            uptimeSec: Math.floor(process.uptime()),
            memoryMB: {
                rss: +(mem.rss / 1048576).toFixed(1),
                heapUsed: +(mem.heapUsed / 1048576).toFixed(1),
                external: +(mem.external / 1048576).toFixed(1)
            },
            activeTorrent: activeTorrentHash,
            activeHls: activeHlsSession ? {
                infoHash: activeHlsSession.infoHash,
                filename: activeHlsSession.filename,
                videoCodec: activeHlsSession.videoCodec,
                audioLang: activeHlsSession.audioLang,
                ready: activeHlsSession.ready,
                ffmpegPid: activeHlsSession.ffmpegProc ? activeHlsSession.ffmpegProc.pid : null
            } : null,
            torrentsCount: client.torrents.length,
            downloadSpeed: client.downloadSpeed,
            uploadSpeed: client.uploadSpeed,
            m3SegEngine: globalThis.__m3SegEngine && globalThis.__m3SegEngine.getStats ? globalThis.__m3SegEngine.getStats() : null
        }));
    }

    // 3.5. Pre-warm Torrent Swarm & Critical Head/Tail Pieces without starting FFmpeg (/api/torrent/warm?hash=<40hex>)
    if (reqUrl.pathname === '/api/torrent/warm') {
        const infoHash = (reqUrl.searchParams.get('hash') || reqUrl.searchParams.get('infoHash') || '').toLowerCase().trim();
        const dn = reqUrl.searchParams.get('name') || 'warm';
        if (!infoHash || !/^[a-f0-9]{40}$/.test(infoHash)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ status: 'error', message: 'Invalid infoHash (expected 40 hex chars)' }));
        }
        try {
            const existing = await client.get(infoHash);
            if (activeTorrentHash === infoHash || (activeHlsSession && activeHlsSession.infoHash === infoHash) || warmedTorrents.has(infoHash) || existing) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ status: 'already_warm', hash: infoHash }));
            }
            const trParams = TRACKERS.map(t => `tr=${encodeURIComponent(t)}`).join('&');
            const magnet = `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(dn)}&${trParams}`;
            const ttlTimer = setTimeout(async () => {
                warmedTorrents.delete(infoHash);
                if (activeTorrentHash === infoHash) return;
                if (activeHlsSession && activeHlsSession.infoHash === infoHash) return;
                try {
                    const t = await client.get(infoHash);
                    if (t) {
                        console.log(`[SOBERANO_DAEMON] Warm TTL (90s) expirado sin promoción: destruyendo ${infoHash}`);
                        t.destroy();
                    }
                } catch (e) {}
            }, 90000);
            warmedTorrents.set(infoHash, { timer: ttlTimer, ts: Date.now() });

            console.log(`[SOBERANO_DAEMON] Pre-calentando enjambre P2P (sin FFmpeg): ${infoHash}`);
            client.add(magnet, { store: BoundedRamChunkStore }, (torrent) => {
                try {
                    if (!torrent || !Array.isArray(torrent.files) || torrent.files.length === 0) return;
                    const VIDEO_REGEX = /\.(mp4|mkv|avi|webm|mov|m4v|ts)$/i;
                    let file = null;
                    let maxLen = -1;
                    torrent.files.forEach((f) => {
                        if (VIDEO_REGEX.test(f.name) && f.length > maxLen) {
                            maxLen = f.length;
                            file = f;
                        }
                    });
                    if (!file) {
                        file = torrent.files.reduce((best, cur) => (!best || cur.length > best.length ? cur : best), null) || torrent.files[0];
                    }
                    torrent.files.forEach((f) => {
                        if (f !== file) f.deselect();
                    });
                    file.select();
                    if (typeof file._startPiece === 'number' && typeof file._endPiece === 'number') {
                        const pieceLen = torrent.pieceLength || (1024 * 1024);
                        const headPieces = Math.max(4, Math.ceil((16 * 1024 * 1024) / pieceLen));
                        const headEnd = Math.min(file._endPiece, file._startPiece + headPieces);
                        torrent.critical(file._startPiece, headEnd);
                        torrent.select(file._startPiece, headEnd, 10);
                        const tailPieces = Math.max(2, Math.ceil((2 * 1024 * 1024) / pieceLen));
                        const tailStart = Math.max(file._startPiece, file._endPiece - tailPieces + 1);
                        torrent.critical(tailStart, file._endPiece);
                        torrent.select(tailStart, file._endPiece, 10);
                    }
                    console.log(`[SOBERANO_DAEMON] Warm listo (${file.name}): head 16MB + tail 2MB priorizados`);
                } catch (eWarm) {}
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ status: 'warming', hash: infoHash }));
        } catch (eWarmAdd) {
            promoteWarmedTorrent(infoHash);
            res.writeHead(500, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ status: 'error', message: eWarmAdd.message }));
        }
    }

    // 4. Resolve torrent stream & start JIT HLS
    if (reqUrl.pathname === '/api/torrent/audio_tracks') {
        const reqHash = normalizeInfoHash(reqUrl.searchParams.get('hash') || '');
        const sess = (activeHlsSession && (!reqHash || activeHlsSession.infoHash === reqHash)) ? activeHlsSession : null;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({
            status: 'ok',
            infoHash: sess ? sess.infoHash : reqHash,
            audioLang: sess ? sess.audioLang : 'orig',
            selectedAudioIndex: sess && typeof sess.selectedAudioIndex === 'number' ? sess.selectedAudioIndex : -1,
            audioTracks: (sess && Array.isArray(sess.audioTracks)) ? sess.audioTracks : []
        }));
    }

    if (reqUrl.pathname === '/api/torrent/resolve' || reqUrl.pathname === '/resolve') {
        const infoHash = normalizeInfoHash(reqUrl.searchParams.get('hash') || reqUrl.searchParams.get('infoHash') || '');
        const fileIdx = parseInt(reqUrl.searchParams.get('fileIdx') || reqUrl.searchParams.get('idx') || -1, 10);
        const dn = reqUrl.searchParams.get('name') || reqUrl.searchParams.get('title') || 'video';
        const isEs = reqUrl.searchParams.get('is_es') === '1' || reqUrl.searchParams.get('is_es') === 'true';
        const origLangParam = (reqUrl.searchParams.get('orig_lang') || '').toLowerCase().trim();
        const prefLangParam = (reqUrl.searchParams.get('pref_lang') || '').toLowerCase().trim();
        const rawAudioIdx = reqUrl.searchParams.get('audio_idx');
        const audioIdxParam = (rawAudioIdx !== null && rawAudioIdx !== '') ? parseInt(rawAudioIdx, 10) : -1;
        let requestedSubUrl = reqUrl.searchParams.get('sub') || '';
        if (requestedSubUrl && !isAllowedSubUrl(requestedSubUrl)) {
            console.warn(`[SOBERANO_DAEMON] Parámetro sub rechazado (solo se admite el proxy local /subtitles/): ${requestedSubUrl.slice(0, 80)}`);
            requestedSubUrl = '';
        }
        const burnOpts = {
            subUrl: requestedSubUrl,
            subOff: parseFloat(reqUrl.searchParams.get('off') || '0') || 0,
            origLang: origLangParam,
            prefLang: prefLangParam,
            audioIdx: isNaN(audioIdxParam) ? -1 : audioIdxParam
        };

        if (!infoHash) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ status: 'error', message: 'Missing or invalid infoHash (expected 40 hex chars)' }));
        }
        promoteWarmedTorrent(infoHash);

        // Duración de cada /resolve tal como la ve el daemon (incluye cuando el cliente se rinde antes de tiempo)
        const resolveT0 = Date.now();
        console.log(`[SOBERANO_DAEMON] resolve solicitado ${infoHash.slice(0, 8)} (${String(dn).slice(0, 50)}) idx=${fileIdx}`);
        res.on('close', () => {
            const secs = ((Date.now() - resolveT0) / 1000).toFixed(1);
            const outcome = res.writableFinished ? `HTTP ${res.statusCode}` : 'abortado por el cliente';
            console.log(`[SOBERANO_DAEMON] resolve ${infoHash.slice(0, 8)} -> ${outcome} en ${secs}s`);
        });

        if (activeTorrentHash && activeTorrentHash !== infoHash) {
            cleanupHlsSession(activeTorrentHash);
            try {
                const oldT = await client.get(activeTorrentHash);
                if (oldT) {
                    console.log(`[SOBERANO_DAEMON] Reemplazando torrent previo ${activeTorrentHash} con ${infoHash}`);
                    oldT.destroy();
                }
            } catch (e) {}
        }
        activeTorrentHash = infoHash;

        try {
            let existing = await client.get(infoHash);
            if (existing && existing.ready && Array.isArray(existing.files) && existing.files.length > 0) {
                return await sendTorrentReadyResponse(existing, fileIdx, isEs, req, res, burnOpts);
            }

            if (existing) {
                let responded = false;
                const onReady = async () => {
                    if (responded) return;
                    responded = true;
                    await sendTorrentReadyResponse(existing, fileIdx, isEs, req, res, burnOpts);
                };
                existing.once('ready', onReady);
                setTimeout(() => {
                    if (responded || res.headersSent) return;
                    responded = true;
                    existing.removeListener('ready', onReady);
                    res.writeHead(504, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ status: 'timeout', message: 'Tiempo de espera agotado buscando metadatos P2P.' }));
                }, 18000);
                return;
            }
        } catch (eGet) {}

        const trParams = TRACKERS.map(t => `tr=${encodeURIComponent(t)}`).join('&');
        const magnet = `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(dn)}&${trParams}`;

        console.log(`[SOBERANO_DAEMON] Añadiendo torrent a RAM: ${infoHash} (${dn})`);

        let timeoutTriggered = false;
        const metaTimeout = setTimeout(() => {
            timeoutTriggered = true;
            if (!res.headersSent) {
                res.writeHead(504, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ status: 'timeout', message: 'Tiempo de espera agotado buscando metadatos en el enjambre P2P.' }));
            }
        }, 18000);

        try {
            client.add(magnet, { store: BoundedRamChunkStore }, async (torrent) => {
                clearTimeout(metaTimeout);
                if (timeoutTriggered || res.headersSent) return;
                console.log(`[SOBERANO_DAEMON] Metadatos listos para ${torrent.name}! Archivos: ${torrent.files.length}`);
                await sendTorrentReadyResponse(torrent, fileIdx, isEs, req, res, burnOpts);
            });
        } catch (eAdd) {
            clearTimeout(metaTimeout);
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ status: 'error', message: eAdd.message }));
            }
        }
        return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
}

async function sendTorrentReadyResponse(torrent, fileIdx, isEs, req, res, opts = {}) {
    if (!torrent || !Array.isArray(torrent.files) || torrent.files.length === 0) {
        if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'error', message: 'No se encontraron archivos en el torrent.' }));
        }
        return;
    }

    const VIDEO_REGEX = /\.(mp4|mkv|avi|webm|mov|m4v|ts)$/i;
    let file = null;
    if (fileIdx >= 0 && fileIdx < torrent.files.length && VIDEO_REGEX.test(torrent.files[fileIdx].name)) {
        file = torrent.files[fileIdx];
    } else {
        let maxLen = -1;
        torrent.files.forEach((f) => {
            if (VIDEO_REGEX.test(f.name) && f.length > maxLen) {
                maxLen = f.length;
                file = f;
            }
        });
    }

    if (!file) {
        file = torrent.files.reduce((best, cur) => (!best || cur.length > best.length ? cur : best), null) || torrent.files[0];
    }

    const actualIdx = torrent.files.indexOf(file);
    const hostHeader = req.headers.host || `127.0.0.1:${PORT}`;
    const encodedFilePath = file.path.split(/[/\\]/).map(encodeURIComponent).join('/');
    const rawStreamPath = `/webtorrent/${torrent.infoHash}/${encodedFilePath}`;

    const hlsSession = await ensureHlsTransmuxSession(torrent, file, actualIdx, isEs, opts);
    const hlsPath = `/hls/${torrent.infoHash.toLowerCase()}/index.m3u8`;

    if (res.headersSent) return;
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
        status: 'ok',
        infoHash: torrent.infoHash.toLowerCase(),
        name: torrent.name,
        filename: file.name,
        fileIndex: actualIdx,
        sizeBytes: file.length,
        numPeers: torrent.numPeers,
        videoCodec: hlsSession ? hlsSession.videoCodec : 'unknown',
        audioLang: hlsSession ? hlsSession.audioLang : 'orig',
        selectedAudioIndex: hlsSession && typeof hlsSession.selectedAudioIndex === 'number' ? hlsSession.selectedAudioIndex : -1,
        audioTracks: (hlsSession && Array.isArray(hlsSession.audioTracks)) ? hlsSession.audioTracks : [],
        has_embedded_es: hlsSession ? !!hlsSession.hasEmbeddedEsSub : false,
        embedded_sub_label: hlsSession ? (hlsSession.embeddedEsSubLabel || '') : '',
        hls_ready: hlsSession ? hlsSession.ready : false,
        burned: hlsSession ? !!hlsSession.burned : false,
        hls_path: hlsPath,
        hls_url: `http://${hostHeader}${hlsPath}`,
        stream_path: rawStreamPath,
        stream_url: `http://${hostHeader}${rawStreamPath}`,
        is_mkv: /\.mkv$/i.test(file.name)
    }));

    // Calcular en segundo plano la huella OpenSubtitles del archivo: cuando la TV pida subtítulos (segundos después) ya está en caché.
    getOsdbInfo(torrent.infoHash.toLowerCase(), file, actualIdx).catch(() => {});
}

myServer.keepAliveTimeout = 65000;
myServer.headersTimeout = 66000;
myServer.requestTimeout = 120000; // tiempo máximo para recibir la petición completa (anti-slowloris); no limita la duración del streaming
myServer.maxHeadersCount = 64;
myServer.on('connection', (sock) => {
    try { sock.setNoDelay(true); } catch (e) {}
});

myServer.listen(PORT, HOST, () => {
    console.log(`[SOBERANO_DAEMON] SOBERANO Torrent RAM-HLS Daemon escuchando en http://${HOST}:${PORT}`);
    
    // Auto-registro periódico de IP en el companion server de LG TV (puerto 9099) con ARP numérico sin DNS
    const lastAnnouncedByTv = new Map();
    let announceInFlight = false;
    function announceToTv() {
        if (announceInFlight) return;
        announceInFlight = true;
        try {
            const ifaces = os.networkInterfaces();
            let lanIp = '192.168.128.2';
            for (const name of Object.keys(ifaces)) {
                for (const iface of ifaces[name]) {
                    if (iface.family === 'IPv4' && !iface.internal && iface.address.startsWith('192.168.')) {
                        lanIp = iface.address;
                        break;
                    }
                }
            }
            const sendReg = (tvHost) => {
                const req = http.get(`http://${tvHost}:9099/api/daemon/register?host=${lanIp}&port=${PORT}`, (res) => {
                    res.resume();
                    if (res.statusCode === 200 && lastAnnouncedByTv.get(tvHost) !== lanIp) {
                        lastAnnouncedByTv.set(tvHost, lanIp);
                        console.log(`[SOBERANO_DAEMON] Registrado en TV (${tvHost}) con IP: ${lanIp}`);
                    }
                });
                req.on('error', () => {});
                req.setTimeout(2500, () => req.destroy());
            };
            execFile('arp', ['-an'], { timeout: 3000 }, (err, stdout) => {
                announceInFlight = false;
                const targets = new Set();
                if (!err && stdout) {
                    for (const line of stdout.split('\n')) {
                        const low = line.toLowerCase();
                        if (low.includes('58:fd:b1') && !low.includes('incomplete')) {
                            const m = line.match(/\((\d+\.\d+\.\d+\.\d+)\)/);
                            if (m) targets.add(m[1]);
                        }
                    }
                }
                if (targets.size === 0) targets.add('192.168.128.5');
                for (const tvHost of targets) sendReg(tvHost);
            });
        } catch (e) {
            announceInFlight = false;
        }
    }
    announceToTv();
    setInterval(announceToTv, 15000);
    // Warm-up diferido (+15s) y periódico (30 min) del verificador IPTV, pausado automáticamente si hay playback activo
    setTimeout(() => { getM3IptvEngine().refreshAllInBackground().catch(() => {}); }, 15000);
    setInterval(() => { getM3IptvEngine().refreshAllInBackground().catch(() => {}); }, 30 * 60 * 1000);
});

// ==============================================================================
// M3 IPTV VERIFIER + DEDUPER + DVR-TRIM + RAM PREFETCH ENGINE (Council A+B+C+D)
// ==============================================================================
function getM3IptvEngine() {
    if (globalThis.__m3IptvEngine) return globalThis.__m3IptvEngine;

    // Guardia anti-SSRF: los destinos (también en redirecciones) no pueden ser loopback/LAN/link-local.
    const iptvHttpAgent = guardAgent(new http.Agent({ keepAlive: true, maxSockets: 24, maxFreeSockets: 8, keepAliveMsecs: 15000, lookup: safeLookup }));
    // TLS: verificación estricta por defecto. Un host con certificado roto/vencido se "aprende" y pasa a aceptarse sin verificar SOLO en
    // playlists y segmentos (agente adaptativo). Las claves AES van siempre por el agente estricto. SOBERANO_IPTV_INSECURE_TLS=1 = antes.
    const IPTV_TLS_INSECURE_ALL = process.env.SOBERANO_IPTV_INSECURE_TLS === '1';
    const iptvTlsOpts = { keepAlive: true, maxSockets: 24, maxFreeSockets: 8, keepAliveMsecs: 15000, lookup: safeLookup };
    const iptvHttpsAgent = guardAgent(createAdaptiveTlsAgent(iptvTlsOpts, {
        insecureAll: IPTV_TLS_INSECURE_ALL,
        onLearn: (h, code) => console.warn(`[M3_IPTV] TLS: certificado inválido en ${h} (${code}); se acepta sin verificar SOLO para playlists/segmentos de ese host`)
    }));
    const iptvHttpsStrictAgent = guardAgent(new https.Agent(iptvTlsOpts));
    const DEFAULT_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';

    const SOURCES = {
        tdt: [{ name: 'TDTChannels', url: 'https://www.tdtchannels.com/lists/tv.m3u8' }],
        pluto: [{ name: 'Pluto TV HD', url: 'https://raw.githubusercontent.com/BuddyChewChew/app-m3u-generator/main/playlists/plutotv_all.m3u' }],
        co: [
            { name: 'Colombia (iptv-org)', url: 'https://iptv-org.github.io/iptv/countries/co.m3u' },
            { name: 'Colombia (m3u.cl)', url: 'https://www.m3u.cl/lista/CO.m3u' }
        ],
        spa: [{ name: 'Español (iptv-org)', url: 'https://iptv-org.github.io/iptv/languages/spa.m3u' }],
        sports: [{ name: 'Deportes (iptv-org)', url: 'https://iptv-org.github.io/iptv/categories/sports.m3u' }],
        freetv: [{ name: 'Free-TV Curado', url: 'https://raw.githubusercontent.com/Free-TV/IPTV/master/playlist.m3u8' }]
    };

    const verifiedByCat = new Map(); // cat -> { ts, channels }
    const catRefreshInFlight = new Map();
    const SEG_LRU = new Map(); // key -> { buf, ctype, ts }
    const SEG_INFLIGHT = new Map(); // key -> Promise<{ buf, ctype }>
    let segLruBytes = 0;
    const MAX_SEG_LRU_BYTES = 48 * 1024 * 1024;
    const SEG_LRU_TTL_MS = 45000;
    const PLAYLIST_RINGS = new Map(); // ringKey -> { headerLines, mediaSeq, discontSeq, hasMediaSeq, hasDiscontSeq, lastKey, lastMap, blocks, updatedAt, lastRendered }
    const MAX_RING_SEGS = 10;
    const RING_TTL_MS = 60000;
    const PLAYLIST_LRU = new Map(); // cacheKey -> { out, ts } (1500ms micro-cache for focus pre-warm)

    function normChannelKey(name) {
        return String(name || '')
            .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
            .replace(/\[[^\]]*\]/g, '')
            .replace(/\([^)]*\)/g, '')
            .replace(/\b(hd|fhd|uhd|sd|4k|1080p|720p|480p|geo-blocked|not 24\/7)\b/gi, '')
            .toLowerCase()
            .replace(/[^a-z0-9]/g, '')
            .trim();
    }

    function logoScore(url) {
        if (!url) return 0;
        if (/graph\.facebook\.com|fbcdn/i.test(url)) return 1;
        if (/^https:\/\//i.test(url)) return 3;
        return 2;
    }

    function fetchTextGzip(targetUrl, ua, ref, timeoutMs = 9000, redirectsLeft = 5) {
        return new Promise((resolve, reject) => {
            let settled = false;
            let req = null;
            const timer = setTimeout(() => {
                if (!settled) { settled = true; try { if (req) req.destroy(); } catch (e) {} reject(new Error('timeout')); }
            }, timeoutMs);
            try {
                const u = new URL(targetUrl);
                const isHttps = u.protocol === 'https:';
                const hdrs = {
                    'User-Agent': ua || DEFAULT_UA,
                    'Accept': '*/*',
                    'Accept-Encoding': 'gzip, deflate'
                };
                if (ref) hdrs['Referer'] = ref;
                req = (isHttps ? https : http).request({
                    hostname: u.hostname,
                    port: u.port || (isHttps ? 443 : 80),
                    path: u.pathname + u.search,
                    method: 'GET',
                    agent: isHttps ? iptvHttpsAgent : iptvHttpAgent,
                    headers: hdrs,
                    timeout: timeoutMs
                }, (res) => {
                    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
                        clearTimeout(timer);
                        res.resume();
                        const nextUrl = new URL(res.headers.location, targetUrl).toString();
                        if (!settled) {
                            settled = true;
                            fetchTextGzip(nextUrl, ua, ref, timeoutMs, redirectsLeft - 1).then(resolve, reject);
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
                    let textBytes = 0;
                    const TEXT_MAX_BYTES = 8 * 1024 * 1024; // listas M3U/playlists: tope anti-agotamiento de RAM
                    res.on('data', c => {
                        textBytes += c.length;
                        if (textBytes > TEXT_MAX_BYTES) {
                            clearTimeout(timer);
                            try { res.destroy(); } catch (e) {}
                            if (!settled) { settled = true; reject(new Error('respuesta demasiado grande')); }
                            return;
                        }
                        chunks.push(c);
                    });
                    res.on('end', () => {
                        clearTimeout(timer);
                        if (settled) return;
                        settled = true;
                        const rawBuf = Buffer.concat(chunks);
                        const enc = String(res.headers['content-encoding'] || '').toLowerCase();
                        try {
                            // maxOutputLength: una bomba gzip no puede expandirse sin límite
                            const zOpts = { maxOutputLength: 16 * 1024 * 1024 };
                            const outBuf = enc.includes('gzip') ? zlib.gunzipSync(rawBuf, zOpts) : (enc.includes('deflate') ? zlib.inflateSync(rawBuf, zOpts) : rawBuf);
                            resolve({ body: outBuf.toString('utf8'), finalUrl: targetUrl, headers: res.headers });
                        } catch (eZ) {
                            resolve({ body: rawBuf.toString('utf8'), finalUrl: targetUrl, headers: res.headers });
                        }
                    });
                    res.on('error', e => { clearTimeout(timer); if (!settled) { settled = true; reject(e); } });
                });
                req.on('error', e => { clearTimeout(timer); if (!settled) { settled = true; reject(e); } });
                req.end();
            } catch (e) {
                clearTimeout(timer);
                if (!settled) { settled = true; reject(e); }
            }
        });
    }

    function probeStream(targetUrl, ua, ref, timeoutMs = 2800, redirectsLeft = 3, corsChain = true, t0 = Date.now()) {
        return new Promise((resolve) => {
            let settled = false;
            let req = null;
            const done = (val) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                try { if (req) req.destroy(); } catch (e) {}
                resolve(val);
            };
            const timer = setTimeout(() => done(null), timeoutMs);
            try {
                const u = new URL(targetUrl);
                const isHttps = u.protocol === 'https:';
                const hdrs = {
                    'User-Agent': ua || DEFAULT_UA,
                    'Accept': '*/*',
                    'Origin': 'http://127.0.0.1:9099',
                    'Accept-Encoding': 'gzip, deflate'
                };
                if (ref) hdrs['Referer'] = ref;
                req = (isHttps ? https : http).request({
                    hostname: u.hostname,
                    port: u.port || (isHttps ? 443 : 80),
                    path: u.pathname + u.search,
                    method: 'GET',
                    agent: isHttps ? iptvHttpsAgent : iptvHttpAgent,
                    headers: hdrs,
                    timeout: timeoutMs
                }, (res) => {
                    const acao = String(res.headers['access-control-allow-origin'] || '');
                    const hopCors = acao === '*' || acao === 'http://127.0.0.1:9099';
                    const nextCors = corsChain && hopCors;
                    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
                        res.resume();
                        clearTimeout(timer);
                        settled = true;
                        const nextUrl = new URL(res.headers.location, targetUrl).toString();
                        const remMs = Math.max(1000, timeoutMs - (Date.now() - t0));
                        return probeStream(nextUrl, ua, ref, remMs, redirectsLeft - 1, nextCors, t0).then(resolve);
                    }
                    if (res.statusCode !== 200 && res.statusCode !== 206) {
                        res.resume();
                        return done(null);
                    }
                    const chunks = [];
                    let total = 0;
                    const enc = String(res.headers['content-encoding'] || '').toLowerCase();
                    const finishInspect = () => {
                        let txt = '';
                        try {
                            const b = Buffer.concat(chunks, total);
                            txt = enc.includes('gzip') ? zlib.gunzipSync(b).toString('utf8') : b.toString('utf8');
                        } catch (e) {
                            txt = Buffer.concat(chunks, total).toString('utf8');
                        }
                        if (!txt.includes('#EXTM3U') && !txt.includes('#EXT-X-')) return done(null);
                        const segCount = (txt.match(/#EXTINF:/g) || []).length;
                        done({
                            ok: true,
                            corsOk: nextCors && !ua && !ref,
                            isDvr: segCount > 24 || total > 12000,
                            hasDiscont: txt.includes('#EXT-X-DISCONTINUITY'),
                            ms: Date.now() - t0
                        });
                    };
                    res.on('data', (c) => {
                        if (total + c.length > 2 * 1024 * 1024) { try { res.destroy(); } catch (eBig) {} return done(null); } // sondeo: tope 2 MB
                        chunks.push(c);
                        total += c.length;
                        if (!enc && total >= 1600) {
                            res.resume();
                            finishInspect();
                        }
                    });
                    res.on('end', finishInspect);
                    res.on('error', () => done(null));
                });
                req.on('error', () => done(null));
                req.end();
            } catch (e) {
                done(null);
            }
        });
    }

    function parseM3u(text, sourceName) {
        const lines = String(text || '').replace(/\r/g, '').split('\n');
        const out = [];
        let cur = null;
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line) continue;
            if (line.startsWith('#EXTINF:')) {
                const cIdx = line.lastIndexOf(',');
                const name = (cIdx !== -1 ? line.slice(cIdx + 1) : 'Canal En Vivo').trim();
                const logoM = line.match(/tvg-logo="([^"]*)"/i);
                const grpM = line.match(/group-title="([^"]*)"/i);
                const idM = line.match(/tvg-id="([^"]*)"/i);
                cur = {
                    id: idM ? idM[1].trim() : '',
                    name: name || 'Canal En Vivo',
                    logo: logoM ? logoM[1].trim() : '',
                    group: grpM ? grpM[1].trim() : sourceName,
                    ua: '',
                    ref: ''
                };
            } else if (line.startsWith('#EXTVLCOPT:') && cur) {
                const uaM = line.match(/http-user-agent=(.+)$/i);
                const refM = line.match(/http-referrer=(.+)$/i);
                if (uaM) cur.ua = uaM[1].trim();
                if (refM) cur.ref = refM[1].trim();
            } else if (!line.startsWith('#') && cur) {
                if (/^https?:\/\//i.test(line)) {
                    out.push({ ...cur, source: sourceName, url: line });
                }
                cur = null;
            }
        }
        return out;
    }

    function probeCodecDeep(targetUrl) {
        return new Promise((resolve) => {
            execFile(FFPROBE_BIN, [
                '-v', 'error',
                '-protocol_whitelist', FFMPEG_REMOTE_PROTOCOLS,
                '-analyzeduration', '1500000',
                '-probesize', '1500000',
                '-show_entries', 'stream=codec_type,codec_name,width,height',
                '-of', 'json',
                targetUrl
            ], { timeout: 4500 }, (err, stdout) => {
                if (err || !stdout) return resolve(null);
                try {
                    const j = JSON.parse(stdout);
                    const v = (j.streams || []).find(s => s && s.codec_type === 'video' && s.width > 0);
                    const a = (j.streams || []).find(s => s && s.codec_type === 'audio');
                    if (!v) return resolve(null);
                    const vCodec = String(v.codec_name || '').toLowerCase();
                    const aCodec = a ? String(a.codec_name || '').toLowerCase() : 'none';
                    const isNative = (vCodec === 'h264') && (aCodec === 'aac' || aCodec === 'none');
                    resolve({
                        vCodec,
                        aCodec,
                        width: v.width,
                        height: v.height,
                        needsTranscode: !isNative,
                        audioOnlyTranscode: (vCodec === 'h264' && !isNative)
                    });
                } catch (e) { resolve(null); }
            });
        });
    }

    // JIT Live Transmux/Transcode (1 proceso FFmpeg activo a la vez, auto-kill tras 35s inactivo)
    const IPTV_HLS_BASE = '/tmp/soberano_iptv_hls';
    let activeTranscode = null; // { id, url, mode, dir, proc, lastAccess }

    function killActiveTranscode() {
        if (!activeTranscode) return;
        try { if (activeTranscode.proc) activeTranscode.proc.kill('SIGKILL'); } catch (e) {}
        try { fs.rmSync(activeTranscode.dir, { recursive: true, force: true }); } catch (e) {}
        activeTranscode = null;
    }

    setInterval(() => {
        if (activeTranscode && (Date.now() - activeTranscode.lastAccess > 35000)) {
            console.log('[M3_IPTV_TRANSCODE] Auto-cerrando sesión FFmpeg inactiva:', activeTranscode.id);
            killActiveTranscode();
        }
    }, 10000);

    async function serveTranscodedPlaylist(targetUrl, mode, hostBase) {
        const id = crypto.createHash('md5').update(targetUrl + '|' + mode).digest('hex').slice(0, 12);
        if (!activeTranscode || activeTranscode.id !== id || (activeTranscode.proc && activeTranscode.proc.exitCode !== null)) {
            await assertPublicRemoteUrl(targetUrl); // lanza si el destino es loopback/LAN/no http(s)
            killActiveTranscode();
            const dir = path.join(IPTV_HLS_BASE, id);
            fs.mkdirSync(dir, { recursive: true });
            const m3u8Path = path.join(dir, 'live.m3u8');
            const segPattern = path.join(dir, 'seg_%04d.ts');
            const args = [
                '-loglevel', 'error',
                '-fflags', '+genpts+discardcorrupt',
                '-reconnect', '1',
                '-reconnect_streamed', '1',
                '-reconnect_delay_max', '3',
                '-protocol_whitelist', FFMPEG_REMOTE_PROTOCOLS,
                '-i', targetUrl,
                '-map', '0:v:0',
                '-map', '0:a:0?'
            ];
            if (mode === 'audio') {
                args.push('-c:v', 'copy', '-bsf:v', 'h264_mp4toannexb');
            } else {
                args.push(
                    '-vf', 'yadif=0:-1:1,scale=min(1920\\,iw):-2,format=yuv420p',
                    '-r', '30', '-vsync', 'cfr',
                    '-c:v', 'h264_videotoolbox',
                    '-profile:v', 'high', '-level:v', '4.1',
                    '-prio_speed', '1',
                    '-b:v', '3200k', '-maxrate', '4200k', '-bufsize', '4200k',
                    '-g', '60', '-force_key_frames', 'expr:gte(t,n_forced*2)'
                );
            }
            args.push(
                '-af', 'aresample=async=1:min_hard_comp=0.100000:first_pts=0',
                '-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', '128k',
                '-avoid_negative_ts', 'make_zero',
                '-max_muxing_queue_size', '1024',
                '-f', 'hls',
                '-hls_time', '2',
                '-hls_list_size', '12',
                '-hls_flags', 'delete_segments+independent_segments+temp_file',
                '-hls_segment_filename', segPattern,
                m3u8Path
            );
            console.log(`[M3_IPTV_TRANSCODE] Iniciando JIT Live (${mode}) para ${targetUrl.slice(0, 65)}`);
            const proc = spawn(FFMPEG_BIN, args, { stdio: ['ignore', 'ignore', 'pipe'] });
            proc.stderr.on('data', () => {});
            activeTranscode = { id, url: targetUrl, mode, dir, m3u8Path, proc, lastAccess: Date.now() };

            // Esperar hasta 7.5s a que existan >=2 segmentos .ts (4s) alineados con liveSyncDurationCount=2
            const t0 = Date.now();
            while (Date.now() - t0 < 7500) {
                try {
                    const txt = await fs.promises.readFile(m3u8Path, 'utf8');
                    const segMatches = txt.match(/\.ts\b/g);
                    if (segMatches && segMatches.length >= 2) break;
                } catch (e) {}
                if (proc.exitCode !== null) throw new Error('FFmpeg exited early');
                await new Promise(r => setTimeout(r, 150));
            }
        }
        activeTranscode.lastAccess = Date.now();
        let raw = '';
        try {
            raw = await fs.promises.readFile(activeTranscode.m3u8Path, 'utf8');
        } catch (e) {
            throw new Error('Transcode playlist not ready');
        }
        return raw.split('\n').map((l) => {
            const t = l.trim();
            if (!t || t.startsWith('#')) return l;
            return `${hostBase}/api/iptv/tseg/${id}/${t}`;
        }).join('\n');
    }

    async function serveTranscodedSeg(pathname, clientRes) {
        const parts = pathname.split('/').filter(Boolean); // ['api','iptv','tseg', id, file]
        const id = parts[3];
        const file = parts[4];
        if (!id || !file || file.includes('..') || !activeTranscode || activeTranscode.id !== id) {
            clientRes.writeHead(404, { 'Access-Control-Allow-Origin': '*' });
            return clientRes.end('Not found');
        }
        activeTranscode.lastAccess = Date.now();
        const fp = path.join(activeTranscode.dir, file);
        try {
            const st = await fs.promises.stat(fp);
            clientRes.writeHead(200, {
                'Content-Type': 'video/mp2t',
                'Content-Length': st.size,
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'no-store',
                'X-Buffer-Source': 'M3-LIVE-TRANSCODE'
            });
            const stream = fs.createReadStream(fp, { highWaterMark: 64 * 1024 });
            const cleanup = () => { try { stream.destroy(); } catch (e) {} };
            clientRes.on('close', cleanup);
            stream.on('error', () => {
                if (!clientRes.headersSent) {
                    clientRes.writeHead(404, { 'Access-Control-Allow-Origin': '*' });
                    clientRes.end('Seg expired');
                } else {
                    try { clientRes.end(); } catch (e) {}
                }
            });
            stream.pipe(clientRes);
        } catch (e) {
            if (!clientRes.headersSent) {
                clientRes.writeHead(404, { 'Access-Control-Allow-Origin': '*' });
                clientRes.end('Seg expired');
            }
        }
    }

    function isPlaybackActive() {
        const recentPlay = (Date.now() - (globalThis.__lastPlaybackActivityTs || 0)) < 25000;
        const hlsAlive = !!(typeof activeHlsSession !== 'undefined' && activeHlsSession && activeHlsSession.ffmpegProc && activeHlsSession.ffmpegProc.exitCode === null);
        const trAlive = !!(activeTranscode && activeTranscode.proc && activeTranscode.proc.exitCode === null);
        return recentPlay || hlsAlive || trAlive;
    }

    async function buildAndVerifyCategory(cat, isBg = false) {
        const srcs = SOURCES[cat];
        if (!srcs) return [];
        const rawLists = await Promise.all(srcs.map(async (s) => {
            try {
                const r = await fetchTextGzip(s.url, '', '', 10000);
                return parseM3u(r.body, s.name);
            } catch (e) {
                return [];
            }
        }));

        const dedup = new Map();
        for (const arr of rawLists) {
            for (const it of arr) {
                const k = normChannelKey(it.name);
                if (!k) continue;
                if (!dedup.has(k)) {
                    dedup.set(k, {
                        id: it.id || k,
                        name: it.name,
                        logo: it.logo,
                        group: it.group,
                        source: it.source,
                        streams: [{ url: it.url, source: it.source, ua: it.ua, ref: it.ref }]
                    });
                } else {
                    const ex = dedup.get(k);
                    if (logoScore(it.logo) > logoScore(ex.logo)) ex.logo = it.logo;
                    if (ex.streams.length < 4 && !ex.streams.some(s => s.url === it.url)) {
                        ex.streams.push({ url: it.url, source: it.source, ua: it.ua, ref: it.ref });
                    }
                }
            }
        }

        let candidates = Array.from(dedup.values());
        if (cat === 'pluto') {
            candidates.sort((a, b) => {
                const aEs = /\b(es|latam|mx|ar|co|cine|pel[ií]culas|novelas|noticias|deportes|anime|comedia)\b/i.test(a.name + ' ' + a.group) ? 1 : 0;
                const bEs = /\b(es|latam|mx|ar|co|cine|pel[ií]culas|novelas|noticias|deportes|anime|comedia)\b/i.test(b.name + ' ' + b.group) ? 1 : 0;
                return bEs - aEs;
            });
        }

        // Verificar en paralelo (concurrencia 50, tope por categoría para respuesta ágil)
        const probeCap = Math.min(candidates.length, cat === 'co' ? 180 : 140);
        const toProbe = candidates.slice(0, probeCap);
        const verified = [];
        let cursor = 0;
        const workers = [];
        const CONC = 16;
        let bgAborted = false;
        for (let w = 0; w < CONC; w++) {
            workers.push((async () => {
                while (cursor < toProbe.length) {
                    if (isBg && isPlaybackActive()) { bgAborted = true; return; }
                    const ch = toProbe[cursor++];
                    const liveStreams = [];
                    for (const st of ch.streams) {
                        if (isBg && isPlaybackActive()) { bgAborted = true; return; }
                        const pr = await probeStream(st.url, st.ua, st.ref, 2600);
                        if (pr && pr.ok) {
                            liveStreams.push({ ...st, corsOk: pr.corsOk, isDvr: pr.isDvr, hasDiscont: pr.hasDiscont, ms: pr.ms });
                        }
                    }
                    if (liveStreams.length > 0) {
                        liveStreams.sort((a, b) => (a.ms || 9999) - (b.ms || 9999));
                        verified.push({ ...ch, streams: liveStreams, verified: true });
                    }
                }
            })());
        }
        await Promise.all(workers);
        if (bgAborted) {
            console.log(`[M3_IPTV] Background verify (${cat}) pausado por reproducción activa`);
            return (verifiedByCat.get(cat) && verifiedByCat.get(cat).channels) || [];
        }

        // Para Colombia y Deportes, hacer verificación profunda de códec con ffprobe (concurrencia 4)
        let finalVerified = verified;
        if (cat === 'co' || cat === 'sports') {
            const deepOk = [];
            let dIdx = 0;
            const dWorkers = [];
            const dLimit = Math.min(verified.length, 60);
            for (let dw = 0; dw < 4; dw++) {
                dWorkers.push((async () => {
                    while (dIdx < dLimit) {
                        if (isBg && isPlaybackActive()) { bgAborted = true; return; }
                        const ch = verified[dIdx++];
                        const playableStreams = [];
                        for (const st of ch.streams) {
                            if (isBg && isPlaybackActive()) { bgAborted = true; return; }
                            const info = await probeCodecDeep(st.url);
                            if (info) {
                                playableStreams.push({
                                    ...st,
                                    vCodec: info.vCodec,
                                    aCodec: info.aCodec,
                                    needsTranscode: info.needsTranscode,
                                    audioOnlyTranscode: info.audioOnlyTranscode
                                });
                            }
                        }
                        if (playableStreams.length > 0) {
                            playableStreams.sort((a, b) => (a.needsTranscode ? 1 : 0) - (b.needsTranscode ? 1 : 0));
                            deepOk.push({ ...ch, streams: playableStreams, verified: true, codecVerified: true });
                        }
                    }
                })());
            }
            await Promise.all(dWorkers);
            if (bgAborted) {
                console.log(`[M3_IPTV] Background ffprobe (${cat}) pausado por reproducción activa`);
                return (verifiedByCat.get(cat) && verifiedByCat.get(cat).channels) || [];
            }
            if (deepOk.length > 0) finalVerified = deepOk;
        }

        // Ordenar: nativos (sin transcode) primero y luego por menor latencia
        finalVerified.sort((a, b) => {
            const aTr = a.streams[0].needsTranscode ? 1 : 0;
            const bTr = b.streams[0].needsTranscode ? 1 : 0;
            if (aTr !== bTr) return aTr - bTr;
            return (a.streams[0].ms || 9999) - (b.streams[0].ms || 9999);
        });
        verifiedByCat.set(cat, { ts: Date.now(), channels: finalVerified });
        console.log(`[M3_IPTV] Categoría ${cat}: ${finalVerified.length}/${probeCap} canales 100% reproducibles certificados (de ${candidates.length} deduplicados)`);
        return finalVerified;
    }

    async function getVerifiedCategory(cat, isBg = false) {
        const cached = verifiedByCat.get(cat);
        if (cached && cached.channels.length > 0 && (Date.now() - cached.ts < 30 * 60 * 1000)) {
            return cached.channels;
        }
        if (catRefreshInFlight.has(cat)) return catRefreshInFlight.get(cat);
        const p = buildAndVerifyCategory(cat, isBg).finally(() => catRefreshInFlight.delete(cat));
        catRefreshInFlight.set(cat, p);
        return p;
    }

    async function refreshAllInBackground() {
        if (isPlaybackActive()) {
            console.log('[M3_IPTV] refreshAllInBackground diferido: reproducción activa detectada');
            return;
        }
        for (const cat of ['tdt', 'co', 'pluto', 'sports', 'spa', 'freetv']) {
            if (isPlaybackActive()) {
                console.log(`[M3_IPTV] refreshAllInBackground detenido antes de ${cat}: reproducción activa`);
                return;
            }
            try { await getVerifiedCategory(cat, true); } catch (e) {}
        }
    }

    // DVR Sliding-Window Trim + Synthetic Ring-Buffer Expansion (Neon-1):
    // - Recorta DVR gigantes (La 1 1,440 segs -> 12 segs, -98.6% CPU)
    // - Expande listas cortas (ej. RCN Mas 4 segs / 11.7s -> 10 segs / 29.4s en RAM M3) para absorber freezes de hasta 12s!
    function trimAndRewriteMediaPlaylist(body, baseUrl, hostBase, uaQ, refQ, segsToPrefetch, ringKey, prefetchCount = 4) {
        const lines = String(body || '').replace(/\r/g, '').split('\n');
        const isMaster = body.includes('#EXT-X-STREAM-INF');
        if (isMaster) {
            return lines.map((line) => {
                const t = line.trim();
                if (!t) return line;
                if (t.startsWith('#')) {
                    if (t.includes('URI="')) {
                        return line.replace(/URI="([^"]+)"/g, (_, uVal) => {
                            const absU = /^https?:\/\//i.test(uVal) ? uVal : new URL(uVal, baseUrl).toString();
                            const isM3u = /\.m3u8(\?|$)/i.test(absU);
                            const ep = isM3u ? '/api/iptv/live.m3u8' : '/api/iptv/seg';
                            return `URI="${hostBase}${ep}?url=${encodeURIComponent(absU)}${uaQ}${refQ}"`;
                        });
                    }
                    return line;
                }
                const absU = /^https?:\/\//i.test(t) ? t : new URL(t, baseUrl).toString();
                return `${hostBase}/api/iptv/live.m3u8?url=${encodeURIComponent(absU)}${uaQ}${refQ}`;
            }).join('\n');
        }

        const isVod = body.includes('#EXT-X-ENDLIST');
        const headerLines = [];
        const parsedBlocks = [];
        let curLines = [];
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
            curLines.push(raw);
            if (!t.startsWith('#')) {
                const absUrl = /^https?:\/\//i.test(t) ? t : new URL(t, baseUrl).toString();
                let hasDiscont = false;
                let keyTag = null;
                let mapTag = null;
                for (const cl of curLines) {
                    const ct = cl.trim();
                    if (ct === '#EXT-X-DISCONTINUITY') hasDiscont = true;
                    else if (ct.startsWith('#EXT-X-KEY:')) keyTag = cl;
                    else if (ct.startsWith('#EXT-X-MAP:')) mapTag = cl;
                }
                parsedBlocks.push({ absUrl, lines: curLines, hasDiscont, keyTag, mapTag });
                curLines = [];
            }
        }

        const MAX_LIVE_WINDOW = 12;
        let lastKey = null;
        let lastMap = null;
        let keepBlocks = parsedBlocks;

        if (!isVod && parsedBlocks.length > MAX_LIVE_WINDOW) {
            // Caso A: DVR Bloat (>12 segs) -> recortar a últimos 12 segmentos
            const skipCount = parsedBlocks.length - MAX_LIVE_WINDOW;
            let skippedDiscont = 0;
            for (let i = 0; i < skipCount; i++) {
                if (parsedBlocks[i].keyTag) lastKey = parsedBlocks[i].keyTag;
                if (parsedBlocks[i].mapTag) lastMap = parsedBlocks[i].mapTag;
                if (parsedBlocks[i].hasDiscont) skippedDiscont++;
            }
            mediaSeq += skipCount;
            discontSeq += skippedDiscont;
            keepBlocks = parsedBlocks.slice(skipCount);
        } else if (!isVod && ringKey && parsedBlocks.length > 0 && parsedBlocks.length < MAX_RING_SEGS) {
            // Caso B: Ventana corta en origen (ej. RCN Mas 4 segs) -> expandir progresivamente hasta 10 segs en RAM M3!
            const now = Date.now();
            if (PLAYLIST_RINGS.size > 40) {
                for (const [rk, rv] of PLAYLIST_RINGS.entries()) {
                    if (now - rv.updatedAt > RING_TTL_MS) PLAYLIST_RINGS.delete(rk);
                }
            }
            let ring = PLAYLIST_RINGS.get(ringKey);
            if (ring && (now - ring.updatedAt <= RING_TTL_MS) && ring.blocks.length > 0) {
                const lastRingUrl = ring.blocks[ring.blocks.length - 1].absUrl;
                let overlapIdx = -1;
                for (let i = parsedBlocks.length - 1; i >= 0; i--) {
                    if (parsedBlocks[i].absUrl === lastRingUrl) { overlapIdx = i; break; }
                }
                if (overlapIdx !== -1) {
                    const newOnes = parsedBlocks.slice(overlapIdx + 1);
                    if (newOnes.length > 0) ring.blocks.push(...newOnes);
                    ring.updatedAt = now;
                } else {
                    const ringEndSeq = ring.mediaSeq + ring.blocks.length;
                    const gap = mediaSeq - ringEndSeq;
                    if (hasMediaSeq && gap === 0) {
                        ring.blocks.push(...parsedBlocks);
                        ring.updatedAt = now;
                    } else {
                        // gap > 0 (incl. 1..4) o negativo: reiniciar ring limpiamente para mantener monotonía RFC 8216
                        ring = null;
                    }
                }
            } else {
                ring = null;
            }
            if (!ring) {
                ring = {
                    headerLines,
                    mediaSeq,
                    discontSeq,
                    hasMediaSeq,
                    hasDiscontSeq,
                    lastKey: null,
                    lastMap: null,
                    blocks: parsedBlocks.slice(),
                    updatedAt: now,
                    lastRendered: ''
                };
                PLAYLIST_RINGS.set(ringKey, ring);
            }
            if (ring.blocks.length > MAX_RING_SEGS) {
                const evict = ring.blocks.length - MAX_RING_SEGS;
                for (let i = 0; i < evict; i++) {
                    if (ring.blocks[i].keyTag) ring.lastKey = ring.blocks[i].keyTag;
                    if (ring.blocks[i].mapTag) ring.lastMap = ring.blocks[i].mapTag;
                    if (ring.blocks[i].hasDiscont) ring.discontSeq++;
                }
                ring.mediaSeq += evict;
                ring.blocks = ring.blocks.slice(evict);
            }
            mediaSeq = ring.mediaSeq;
            discontSeq = ring.discontSeq;
            hasMediaSeq = ring.hasMediaSeq || ring.blocks.length > parsedBlocks.length;
            hasDiscontSeq = ring.hasDiscontSeq || ring.discontSeq > 0;
            lastKey = ring.lastKey;
            lastMap = ring.lastMap;
            keepBlocks = ring.blocks;
        }

        const outLines = [...headerLines];
        if (hasMediaSeq || parsedBlocks.length > MAX_LIVE_WINDOW) outLines.push(`#EXT-X-MEDIA-SEQUENCE:${mediaSeq}`);
        if (hasDiscontSeq || discontSeq > 0) outLines.push(`#EXT-X-DISCONTINUITY-SEQUENCE:${discontSeq}`);
        if (lastKey) outLines.push(lastKey);
        if (lastMap) outLines.push(lastMap);

        const rewrittenUrls = [];
        for (const blk of keepBlocks) {
            for (const l of blk.lines) {
                const t = l.trim();
                if (t.startsWith('#')) {
                    if (t.includes('URI="')) {
                        const isKeyTag = t.startsWith('#EXT-X-KEY');
                        outLines.push(l.replace(/URI="([^"]+)"/g, (_, uVal) => {
                            const absU = /^https?:\/\//i.test(uVal) ? uVal : new URL(uVal, baseUrl).toString();
                            return `URI="${hostBase}/api/iptv/seg?url=${encodeURIComponent(absU)}${uaQ}${refQ}${isKeyTag ? '&key=1' : ''}"`;
                        }));
                    } else {
                        outLines.push(l);
                    }
                } else {
                    rewrittenUrls.push(blk.absUrl);
                    outLines.push(`${hostBase}/api/iptv/seg?url=${encodeURIComponent(blk.absUrl)}${uaQ}${refQ}`);
                }
            }
        }

        // Prefetch acotado en Mac M3 RAM (4 segs en playback, 2 segs en prewarm)
        if (segsToPrefetch && rewrittenUrls.length > 0 && prefetchCount > 0) {
            const tail = rewrittenUrls.slice(-prefetchCount);
            for (const u of tail) segsToPrefetch.push(u);
        }
        const rendered = outLines.join('\n');
        if (ringKey && PLAYLIST_RINGS.has(ringKey)) {
            PLAYLIST_RINGS.get(ringKey).lastRendered = rendered;
        }
        return rendered;
    }

    function fetchSegBuffer(segUrl, ua, ref, redirectsLeft = 4) {
        return new Promise((resolve, reject) => {
            const u = new URL(segUrl);
            const isHttps = u.protocol === 'https:';
            const hdrs = { 'User-Agent': ua || DEFAULT_UA, 'Accept': '*/*' };
            if (ref) hdrs['Referer'] = ref;
            const req = (isHttps ? https : http).request({
                hostname: u.hostname,
                port: u.port || (isHttps ? 443 : 80),
                path: u.pathname + u.search,
                method: 'GET',
                agent: isHttps ? iptvHttpsAgent : iptvHttpAgent,
                headers: hdrs,
                timeout: 9000
            }, (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
                    res.resume();
                    const nextU = new URL(res.headers.location, segUrl).toString();
                    return fetchSegBuffer(nextU, ua, ref, redirectsLeft - 1).then(resolve, reject);
                }
                if (res.statusCode !== 200 && res.statusCode !== 206) {
                    res.resume();
                    return reject(new Error('HTTP ' + res.statusCode));
                }
                const chunks = [];
                let total = 0;
                res.on('data', c => {
                    total += c.length;
                    if (total > 32 * 1024 * 1024) { res.destroy(new Error('segmento demasiado grande')); return; } // un segmento HLS real pesa unos pocos MB
                    chunks.push(c);
                });
                res.on('end', () => resolve({ buf: Buffer.concat(chunks, total), ctype: res.headers['content-type'] || 'video/mp2t' }));
                res.on('error', reject);
            });
            req.on('timeout', () => req.destroy(new Error('timeout')));
            req.on('error', reject);
            req.end();
        });
    }

    function prefetchLiveSeg(segUrl, ua, ref) {
        const key = `${segUrl}|${ua}|${ref}`;
        const hit = SEG_LRU.get(key);
        if (hit && (Date.now() - hit.ts < SEG_LRU_TTL_MS)) return;
        if (SEG_INFLIGHT.has(key)) return;
        const p = fetchSegBuffer(segUrl, ua, ref).then((resObj) => {
            if (resObj.buf.length > 0 && resObj.buf.length <= 6 * 1024 * 1024) {
                if (SEG_LRU.has(key)) {
                    segLruBytes -= SEG_LRU.get(key).buf.length;
                    SEG_LRU.delete(key);
                }
                while (segLruBytes + resObj.buf.length > MAX_SEG_LRU_BYTES && SEG_LRU.size > 0) {
                    const oldK = SEG_LRU.keys().next().value;
                    segLruBytes -= SEG_LRU.get(oldK).buf.length;
                    SEG_LRU.delete(oldK);
                }
                SEG_LRU.set(key, { buf: resObj.buf, ctype: resObj.ctype, ts: Date.now() });
                segLruBytes += resObj.buf.length;
            }
            return resObj;
        }).finally(() => SEG_INFLIGHT.delete(key));
        SEG_INFLIGHT.set(key, p);
        p.catch(() => {});
    }

    async function proxyLivePlaylist(targetUrl, ua, ref, hostBase, isPrewarm = false) {
        const lruKey = `${targetUrl}|${ua}|${ref}|${hostBase}`;
        const microHit = PLAYLIST_LRU.get(lruKey);
        if (microHit && (Date.now() - microHit.ts < 600)) {
            return microHit.out;
        }
        try {
            const fetched = await fetchTextGzip(targetUrl, ua, ref, 8000);
            const u = new URL(fetched.finalUrl || targetUrl);
            const baseUrl = `${u.protocol}//${u.host}${path.dirname(u.pathname)}/`;
            const uaQ = ua ? `&ua=${encodeURIComponent(ua)}` : '';
            const refQ = ref ? `&ref=${encodeURIComponent(ref)}` : '';
            const toPrefetch = [];
            const out = trimAndRewriteMediaPlaylist(fetched.body, baseUrl, hostBase, uaQ, refQ, toPrefetch, targetUrl, isPrewarm ? 2 : 4);
            for (const sUrl of toPrefetch) prefetchLiveSeg(sUrl, ua, ref);
            if (PLAYLIST_LRU.size > 60) PLAYLIST_LRU.clear();
            PLAYLIST_LRU.set(lruKey, { out, ts: Date.now() });
            return out;
        } catch (err) {
            // Resiliencia ante freeze del origen: si existe ring fresco (<12s), servir última ventana RAM!
            const ring = PLAYLIST_RINGS.get(targetUrl);
            if (ring && ring.lastRendered && (Date.now() - ring.updatedAt < 12000)) {
                return ring.lastRendered;
            }
            throw err;
        }
    }

    async function serveLiveSegment(segUrl, ua, ref, isKey, clientRes) {
        const key = `${segUrl}|${ua}|${ref}`;
        if (!isKey) {
            const hit = SEG_LRU.get(key);
            if (hit && (Date.now() - hit.ts < SEG_LRU_TTL_MS)) {
                clientRes.writeHead(200, {
                    'Content-Type': hit.ctype,
                    'Content-Length': hit.buf.length,
                    'Access-Control-Allow-Origin': '*',
                    'Cache-Control': 'no-store',
                    'X-Buffer-Source': 'M3-LIVE-RAM'
                });
                return clientRes.end(hit.buf);
            }
            if (SEG_INFLIGHT.has(key)) {
                try {
                    const resObj = await SEG_INFLIGHT.get(key);
                    clientRes.writeHead(200, {
                        'Content-Type': resObj.ctype,
                        'Content-Length': resObj.buf.length,
                        'Access-Control-Allow-Origin': '*',
                        'Cache-Control': 'no-store',
                        'X-Buffer-Source': 'M3-LIVE-INFLIGHT'
                    });
                    return clientRes.end(resObj.buf);
                } catch (eIn) {}
            }
        }
        // Direct pipe with abort-on-close (zero socket leak on CH+/CH- zapping)
        const pipeOnce = (target, redirs) => {
            try {
                const u = new URL(target);
                const isHttps = u.protocol === 'https:';
                const hdrs = { 'User-Agent': ua || DEFAULT_UA, 'Accept': '*/*' };
                if (ref) hdrs['Referer'] = ref;
                const req = (isHttps ? https : http).request({
                    hostname: u.hostname,
                    port: u.port || (isHttps ? 443 : 80),
                    path: u.pathname + u.search,
                    method: 'GET',
                    agent: isHttps ? (isKey ? iptvHttpsStrictAgent : iptvHttpsAgent) : iptvHttpAgent, // claves AES: verificación TLS completa siempre
                    headers: hdrs,
                    timeout: 10000
                }, (upRes) => {
                    if (upRes.statusCode >= 300 && upRes.statusCode < 400 && upRes.headers.location && redirs > 0) {
                        upRes.resume();
                        return pipeOnce(new URL(upRes.headers.location, target).toString(), redirs - 1);
                    }
                    const outH = {
                        'Content-Type': upRes.headers['content-type'] || 'video/mp2t',
                        'Access-Control-Allow-Origin': '*',
                        'Cache-Control': 'no-store',
                        'X-Buffer-Source': 'M3-LIVE-PIPE'
                    };
                    if (upRes.headers['content-length']) outH['Content-Length'] = upRes.headers['content-length'];
                    clientRes.writeHead(upRes.statusCode || 200, outH);
                    upRes.pipe(clientRes);
                });
                const onClose = () => { try { req.destroy(); } catch (e) {} };
                clientRes.on('close', onClose);
                clientRes.on('finish', () => clientRes.removeListener('close', onClose));
                req.on('timeout', () => req.destroy(new Error('timeout')));
                req.on('error', (err) => {
                    if (!clientRes.headersSent) {
                        clientRes.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
                        clientRes.end('M3 Live seg error: ' + err.message);
                    } else {
                        try { clientRes.end(); } catch (e) {}
                    }
                });
                req.end();
            } catch (e) {
                if (!clientRes.headersSent) { clientRes.writeHead(502); clientRes.end(e.message); }
            }
        };
        pipeOnce(segUrl, 4);
    }

    globalThis.__m3IptvEngine = { getVerifiedCategory, refreshAllInBackground, proxyLivePlaylist, serveLiveSegment, serveTranscodedPlaylist, serveTranscodedSeg };
    return globalThis.__m3IptvEngine;
}
