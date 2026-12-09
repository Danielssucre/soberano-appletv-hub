// Valida isPrivateLanIPv4 (service.js) que protege /api/daemon/register.   node --test tv_webos/test/register_guard.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'service', 'service.js'), 'utf8');
const m = src.match(/function isPrivateLanIPv4\(h\) \{[\s\S]*?\n\}\n/);
assert.ok(m, 'no se encontró isPrivateLanIPv4 en service.js');
const isPrivateLanIPv4 = new Function(m[0] + '\nreturn isPrivateLanIPv4;')();

test('acepta IPv4 privadas de la LAN', () => {
    for (const ip of ['192.168.128.2', '192.168.0.10', '10.0.0.7', '172.16.5.5', '172.31.255.254', '100.64.0.9']) {
        assert.equal(isPrivateLanIPv4(ip), true, ip);
    }
});

test('rechaza públicas, nombres, URLs, rangos inválidos y cadenas raras', () => {
    for (const bad of ['8.8.8.8', '172.32.0.1', '192.169.1.1', '1.2.3', '256.1.1.1', '192.168.1.1.5', 'evil.com', 'evil.com/x?', '192.168.1.1:9097',
        '192.168.1.1/path', '', undefined, null, '::1', '127.0.0.1', '0.0.0.0', ' 192.168.1.1', '192.168.1.1\n']) {
        assert.equal(isPrivateLanIPv4(bad), false, String(bad));
    }
});

test('la función es compatible con Node 8.12', () => {
    assert.ok(!/\?\.[A-Za-z_$\[(]|\?\?|catch\s*\{/.test(m[0]));
});
