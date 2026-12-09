import test from 'node:test';
import assert from 'node:assert/strict';
import { isTransientNetworkError, createErrorPolicy } from './process_guard.js';
import { resolveHlsRequest } from './safe_paths.js';

const H = 'a'.repeat(40);

test('errores de red transitorios se reconocen (códigos y mensajes de WebRTC/peers)', () => {
    for (const e of [{ code: 'ECONNRESET' }, { code: 'EPIPE' }, { code: 'ERR_STREAM_DESTROYED' }, { name: 'RTCError', message: 'User-Initiated Abort, reason=Close called' },
        { message: 'Ice connection failed.' }, { message: 'write after end' }, { message: 'This socket has been ended by the other party' }]) {
        assert.equal(isTransientNetworkError(e), true, JSON.stringify(e));
    }
});

test('errores de programación NO son transitorios', () => {
    for (const e of [new TypeError("Cannot read properties of undefined (reading 'x')"), new ReferenceError('foo is not defined'), { message: 'boom' }, null, undefined]) {
        assert.equal(isTransientNetworkError(e), false, String(e));
    }
});

test('política: EADDRINUSE fatal, transitorio ignorado, inesperados con cortacircuito', () => {
    let t = 0;
    const classify = createErrorPolicy({ now: () => t, windowMs: 60000, maxUnknown: 3 });
    assert.equal(classify({ code: 'EADDRINUSE' }), 'fatal-port');
    assert.equal(classify({ code: 'ECONNRESET' }), 'transient');
    assert.equal(classify(new Error('bug 1')), 'unknown');
    t += 1000; assert.equal(classify(new Error('bug 2')), 'unknown');
    t += 1000; assert.equal(classify(new Error('bug 3')), 'fatal-loop');
    // los transitorios no cuentan para el cortacircuito
    for (let i = 0; i < 20; i++) assert.equal(classify({ code: 'EPIPE' }), 'transient');
});

test('política: los errores inesperados espaciados > ventana no acumulan', () => {
    let t = 0;
    const classify = createErrorPolicy({ now: () => t, windowMs: 60000, maxUnknown: 3 });
    for (let i = 0; i < 10; i++) { t += 61000; assert.equal(classify(new Error('x')), 'unknown'); }
});

test('resolveHlsRequest acepta <infohash>/<archivo>', () => {
    for (const n of ['index.m3u8', 'seg_0000.ts', 'embedded_es.vtt', 'embedded_en_next.vtt']) {
        const r = resolveHlsRequest('/tmp/soberano_hls', `/hls/${H}/${n}`);
        assert.equal(r.ok, true, n);
        assert.equal(r.fullPath, `/tmp/soberano_hls/${H}/${n}`);
    }
    assert.equal(resolveHlsRequest('/tmp/soberano_hls', `/hls/${H.toUpperCase()}/index.m3u8`).hash, H, 'normaliza a minúsculas');
});

test('resolveHlsRequest rechaza traversal y formas raras', () => {
    const bad = [`/hls/../etc/passwd`, `/hls/${H}/../../etc/passwd`, `/hls/${H}/..%2f..%2fetc`, `/hls/${H}/%2e%2e/x`, `/hls/${H}//index.m3u8`, `/hls/${H}/a/b`,
        `/hls/${H}/`, `/hls/${H}`, `/hls/zzz/index.m3u8`, `/hls/${H.slice(1)}/index.m3u8`, `/hls/${H}/.hidden`, `/hls/${H}/..`, `/hls/${H}/a..b`,
        `/hls/${H}/index.m3u8\u0000.png`, `/hls/${H}/seg 1.ts`, `/hls/${H}/seg\\1.ts`, `/other/${H}/index.m3u8`, '/hls/', ''];
    for (const p of bad) assert.equal(resolveHlsRequest('/tmp/soberano_hls', p).ok, false, JSON.stringify(p));
    assert.equal(resolveHlsRequest('/tmp/soberano_hls', null).ok, false);
});
