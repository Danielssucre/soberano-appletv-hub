import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import {
    normalizeInfoHash,
    isNonPublicIp,
    isAllowedSubUrl,
    checkRequest,
    assertPublicRemoteUrl,
    safeLookup,
    guardAgent
} from './net_guards.js';

const fakeReq = (remote, headers = {}) => Object.assign(new EventEmitter(), { socket: { remoteAddress: remote }, headers });

test('normalizeInfoHash acepta solo 40 hex', () => {
    const h = 'a'.repeat(40);
    assert.equal(normalizeInfoHash(h.toUpperCase()), h);
    assert.equal(normalizeInfoHash(`${h}&ws=http://127.0.0.1/`), '');
    assert.equal(normalizeInfoHash('../../etc'), '');
    assert.equal(normalizeInfoHash(''), '');
    assert.equal(normalizeInfoHash(undefined), '');
});

test('isNonPublicIp: privadas y reservadas', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.128.2', '172.16.0.1', '172.31.255.255', '169.254.169.254',
        '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '[::1]']) {
        assert.equal(isNonPublicIp(ip), true, ip);
    }
});

test('isNonPublicIp: públicas y texto no-IP', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '192.169.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8', 'example.com', '']) {
        assert.equal(isNonPublicIp(ip), false, ip);
    }
});

test('isAllowedSubUrl: solo el proxy local /subtitles/', () => {
    assert.equal(isAllowedSubUrl('http://192.168.128.2:9099/subtitles/abc_es.vtt'), true);
    assert.equal(isAllowedSubUrl('http://127.0.0.1:9099/subtitles/abc_es.vtt'), true);
    assert.equal(isAllowedSubUrl('http://localhost:9099/subtitles/x.vtt'), true);
    assert.equal(isAllowedSubUrl('http://evil.com:9099/subtitles/x.vtt'), false);
    assert.equal(isAllowedSubUrl('http://8.8.8.8:9099/subtitles/x.vtt'), false);
    assert.equal(isAllowedSubUrl('http://192.168.1.5:22/subtitles/x.vtt'), false);
    assert.equal(isAllowedSubUrl('http://192.168.1.5:9099/admin'), false);
    assert.equal(isAllowedSubUrl('http://192.168.1.5:9099/subtitles/../x'), false);
    assert.equal(isAllowedSubUrl('file:///etc/passwd'), false);
    assert.equal(isAllowedSubUrl('not a url'), false);
});

test('checkRequest: clientes y cabeceras', () => {
    assert.equal(checkRequest(fakeReq('192.168.1.20', { host: '192.168.1.10:9097' })).ok, true);
    assert.equal(checkRequest(fakeReq('::ffff:192.168.1.20', { host: '192.168.1.10:9097' })).ok, true);
    assert.equal(checkRequest(fakeReq('127.0.0.1', { host: 'localhost:9097' })).ok, true);
    assert.equal(checkRequest(fakeReq('127.0.0.1', {})).ok, true); // sin Host/Origin (clientes nativos)
    assert.equal(checkRequest(fakeReq('127.0.0.1', { host: 'x', origin: 'http://192.168.1.10:9099' })).ok, false); // 'x' no es host confiable
    // IP pública
    assert.equal(checkRequest(fakeReq('8.8.8.8', { host: '192.168.1.10:9097' })).ok, false);
    // DNS rebinding: Host con nombre DNS desconocido
    assert.equal(checkRequest(fakeReq('192.168.1.20', { host: 'evil.example.com:9097' })).ok, false);
    // Sitios web externos
    assert.equal(checkRequest(fakeReq('127.0.0.1', { host: '127.0.0.1:9097', origin: 'https://evil.com' })).ok, false);
    assert.equal(checkRequest(fakeReq('127.0.0.1', { host: '127.0.0.1:9097', 'sec-fetch-site': 'cross-site' })).ok, false); // <img>/navegación
    // Páginas del propio proxy (otra IP/puerto de la LAN)
    assert.equal(checkRequest(fakeReq('192.168.1.20', { host: '192.168.1.10:9097', origin: 'http://192.168.1.10:9099', 'sec-fetch-site': 'cross-site' })).ok, true);
    // webOS (file:// → Origin null, sin Sec-Fetch-*) pasa; un iframe sandbox moderno (cross-site) no
    assert.equal(checkRequest(fakeReq('192.168.1.20', { host: '192.168.1.10:9097', origin: 'null' })).ok, true);
    assert.equal(checkRequest(fakeReq('192.168.1.20', { host: '192.168.1.10:9097', origin: 'null', 'sec-fetch-site': 'cross-site' })).ok, false);
});

test('assertPublicRemoteUrl bloquea destinos locales y protocolos no http(s)', async () => {
    for (const u of ['http://127.0.0.1/x', 'http://localhost/x', 'http://[::1]/x', 'http://192.168.1.1/x', 'http://169.254.169.254/latest',
        'http://0.0.0.0/', 'http://2130706433/', 'file:///etc/passwd', 'ftp://example.com/x', 'garbage']) {
        await assert.rejects(() => assertPublicRemoteUrl(u), u);
    }
    await assert.doesNotReject(() => assertPublicRemoteUrl('http://8.8.8.8/x'));
});

test('guardAgent + safeLookup: no conectan a loopback (literal, localhost ni redirección)', async () => {
    let hits = 0;
    const srv = http.createServer((req, res) => { hits++; res.end('secret'); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const agent = guardAgent(new http.Agent({ lookup: safeLookup }));
    const get = (url) => new Promise((resolve) => {
        const r = http.get(url, { agent, timeout: 3000 }, (res) => { res.resume(); resolve({ status: res.statusCode }); });
        r.on('error', (e) => resolve({ error: e.code || e.message }));
        r.on('timeout', () => r.destroy(new Error('timeout')));
    });
    assert.equal((await get(`http://127.0.0.1:${port}/`)).error, 'EBLOCKED');
    assert.equal((await get(`http://localhost:${port}/`)).error, 'EBLOCKED');
    assert.equal(hits, 0, 'el servidor local nunca debió recibir la petición');
    // control: sin guardia sí conecta (el test es válido)
    const plain = await new Promise((resolve) => http.get(`http://127.0.0.1:${port}/`, (res) => { res.resume(); resolve(res.statusCode); }));
    assert.equal(plain, 200);
    srv.close();
});
