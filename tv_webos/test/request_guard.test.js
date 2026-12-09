// Pruebas de la guardia de entrada del servidor de la TV (service.js, bloque BEGIN/END request-guard).
// Ejecutar:  node --test tv_webos/test/request_guard.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'service', 'lib', 'request_guard.js'), 'utf8');
const m = src.match(/\/\/ BEGIN request-guard[\s\S]*?\/\/ END request-guard/);
assert.ok(m, 'no se encontró el bloque request-guard en service.js');
const block = m[0];
const { checkTvRequest, guardIsLocalOrLanIp } = new Function('require', block + '\nreturn { checkTvRequest, guardIsLocalOrLanIp };')(require);

const req = (remote, headers) => ({ socket: { remoteAddress: remote }, headers: headers || {} });

test('el bloque es compatible con Node 8.12 (sin ?. ?? catch{} ni new URL())', () => {
    const code = block.replace(/\/\/.*$/gm, '');
    assert.ok(!/\?\.[A-Za-z_$\[(]|\?\?|catch\s*\{|\bnew\s+URL\s*\(/.test(code));
});

test('IPs de LAN/loopback aceptadas; públicas rechazadas', () => {
    for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '192.168.128.2', '::ffff:192.168.1.9', '10.0.0.5', '172.16.0.1', '172.31.9.9', '100.64.0.1', 'fd00::1', 'fe80::1', '169.254.1.1', 'fe80::1%en0']) {
        assert.equal(guardIsLocalOrLanIp(ip), true, ip);
    }
    for (const ip of ['8.8.8.8', '172.32.0.1', '192.169.0.1', '2606:4700::1', '::ffff:8.8.8.8', '', undefined, 'garbage']) {
        assert.equal(guardIsLocalOrLanIp(ip), false, String(ip));
    }
});

test('clientes legítimos pasan (TV local, iPad, Mac/daemon, DLNA sin Host)', () => {
    assert.equal(checkTvRequest(req('127.0.0.1', { host: '127.0.0.1:9099', origin: 'http://127.0.0.1:9099' })).ok, true);        // la app dentro de la TV
    assert.equal(checkTvRequest(req('::ffff:192.168.128.4', { host: '192.168.128.5:9099', origin: 'http://192.168.128.5:9099' })).ok, true); // iPad
    assert.equal(checkTvRequest(req('192.168.128.2', { host: '192.168.128.5:9099' })).ok, true);                                  // daemon del Mac (sin Origin)
    assert.equal(checkTvRequest(req('192.168.128.2', {})).ok, true);                                                              // HTTP/1.0 sin Host
    assert.equal(checkTvRequest(req('127.0.0.1', { host: 'localhost:9099', origin: 'null' })).ok, true);                          // file:// de webOS
    assert.equal(checkTvRequest(req('192.168.128.2', { host: '192.168.128.5:9099', origin: 'http://192.168.128.2:9099', 'sec-fetch-site': 'cross-site' })).ok, true); // página del proxy del Mac
    assert.equal(checkTvRequest(req('127.0.0.1', { host: 'tv.local:9099' })).ok, true);
});

test('ataques bloqueados: internet, rebinding, web externa, cross-site', () => {
    assert.equal(checkTvRequest(req('8.8.8.8', { host: '192.168.128.5:9099' })).reason, 'client-ip');
    assert.equal(checkTvRequest(req('192.168.128.4', { host: 'evil.example.com:9099' })).reason, 'host');
    assert.equal(checkTvRequest(req('192.168.128.4', { host: '192.168.128.5:9099', origin: 'https://evil.com' })).reason, 'origin');
    assert.equal(checkTvRequest(req('127.0.0.1', { host: '127.0.0.1:9099', 'sec-fetch-site': 'cross-site' })).reason, 'cross-site');
    assert.equal(checkTvRequest(req('192.168.128.4', { host: '192.168.128.5:9099', origin: 'null', 'sec-fetch-site': 'cross-site' })).ok, false);
    assert.equal(checkTvRequest(req('192.168.128.4', { host: '192.168.128.5:9099', origin: 'not a url' })).ok, false);
    assert.equal(checkTvRequest(req('192.168.128.4', { host: 'abc.trycloudflare.com' })).ok, false, 'túnel: requiere allowed_hosts');
});

test('allowed_hosts permite nombres propios; off desactiva la guardia', () => {
    const r = req('127.0.0.1', { host: 'mi-tv.casa:9099', origin: 'http://mi-tv.casa:9099' });
    assert.equal(checkTvRequest(r).ok, false);
    assert.equal(checkTvRequest(r, { extraHosts: ['mi-tv.casa'] }).ok, true);
    assert.equal(checkTvRequest(req('8.8.8.8', { host: 'evil.com' }), { off: true }).ok, true);
});
