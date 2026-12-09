import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createAdaptiveTlsAgent, LAX_TLS_HOSTS } from './net_guards.js';

function makeSelfSigned() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soberano-tls-'));
    const key = path.join(dir, 'k.pem');
    const cert = path.join(dir, 'c.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
    return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

let creds = null;
try { creds = makeSelfSigned(); } catch (e) { creds = null; }

const get = (agent, port) => new Promise((resolve) => {
    const r = https.get({ host: '127.0.0.1', port, path: '/', agent, timeout: 4000 }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode })); });
    r.on('error', (e) => resolve({ error: e.code || e.message }));
    r.on('timeout', () => r.destroy(new Error('timeout')));
});

test('TLS: estricto por defecto, aprende el host con certificado roto y deja pasar los siguientes (solo agente adaptativo)', { skip: !creds && 'openssl no disponible' }, async () => {
    const srv = https.createServer(creds, (req, res) => { res.end('ok'); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    LAX_TLS_HOSTS.clear();
    const learned = [];
    const adaptive = createAdaptiveTlsAgent({ keepAlive: false }, { onLearn: (h, code) => learned.push([h, code]) });
    const strict = new https.Agent({ keepAlive: false });
    try {
        const r1 = await get(adaptive, port);
        assert.ok(r1.error && /SELF_SIGNED|UNABLE_TO_VERIFY|CERT/.test(r1.error), `1ª petición debe fallar por certificado: ${JSON.stringify(r1)}`);
        assert.equal(learned.length, 1, 'debe aprender el host');
        assert.equal(LAX_TLS_HOSTS.has('127.0.0.1'), true);
        const r2 = await get(adaptive, port);
        assert.equal(r2.status, 200, `2ª petición pasa en modo laxo: ${JSON.stringify(r2)}`);
        const r3 = await get(strict, port);
        assert.ok(r3.error, 'el agente estricto (claves AES) NUNCA acepta el certificado roto');
    } finally {
        srv.close();
        LAX_TLS_HOSTS.clear();
    }
});

test('TLS: insecureAll restaura el comportamiento anterior (kill-switch)', { skip: !creds && 'openssl no disponible' }, async () => {
    const srv = https.createServer(creds, (req, res) => { res.end('ok'); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
        const agent = createAdaptiveTlsAgent({ keepAlive: false }, { insecureAll: true });
        assert.equal((await get(agent, srv.address().port)).status, 200);
    } finally { srv.close(); }
});
