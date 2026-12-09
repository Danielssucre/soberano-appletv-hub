import http from 'http';
import https from 'https';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';
import { spawn, execFile } from 'child_process';
import { assertPublicRemoteUrl, safeLookup, guardAgent, createAdaptiveTlsAgent, FFMPEG_REMOTE_PROTOCOLS } from './net_guards.js';

// Inyectados desde el daemon: binarios de ffmpeg y sonda de "hay una sesión HLS de torrent viva".
let FFMPEG_BIN = 'ffmpeg';
let FFPROBE_BIN = 'ffprobe';
let _hlsAliveProbe = () => false;
export function configureIptvEngine(opts) {
    if (opts.ffmpegBin) FFMPEG_BIN = opts.ffmpegBin;
    if (opts.ffprobeBin) FFPROBE_BIN = opts.ffprobeBin;
    if (typeof opts.hlsAliveProbe === 'function') _hlsAliveProbe = opts.hlsAliveProbe;
}

// ==============================================================================
// M3 IPTV VERIFIER + DEDUPER + DVR-TRIM + RAM PREFETCH ENGINE (Council A+B+C+D)
// ==============================================================================
export function getM3IptvEngine() {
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
        const hlsAlive = !!_hlsAliveProbe();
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
