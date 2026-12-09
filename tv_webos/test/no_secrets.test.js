// Guardia contra secretos en el repositorio.   node --test tv_webos/test/no_secrets.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });

test('secrets.json está ignorado por git y no versionado', () => {
    execFileSync('git', ['check-ignore', '-q', 'tv_webos/service/secrets.json'], { cwd: root });
    assert.ok(!git('ls-files').split('\n').some((f) => /(^|\/)secrets\.json$/.test(f)), 'secrets.json está versionado');
});

test('los archivos versionados no contienen claves/tokens literales', () => {
    const files = git('ls-files').split('\n').filter((f) => f && !/\.(min\.js|sqlite|vtt|png|jpg|zip|ipk)$/i.test(f));
    const patterns = [
        { name: 'api_key literal', re: /api[_-]?key['"]?\s*[:=]\s*['"][A-Za-z0-9_-]{24,}['"]/i },
        { name: 'api_key= en URL con valor', re: /[?&]api_key=[A-Za-z0-9]{24,}/i },
        { name: 'constante KEY/TOKEN/SECRET con literal largo', re: /\b(?:const|let|var)\s+[A-Za-z_]*(?:KEY|TOKEN|SECRET|PASSW)[A-Za-z_]*\s*=\s*['"][A-Za-z0-9_-]{24,}['"]/ },
        { name: 'clave privada', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
        { name: 'token de GitHub/Slack/Google', re: /\b(?:ghp_[A-Za-z0-9]{20,}|xox[bap]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})\b/ }
    ];
    const hits = [];
    for (const f of files) {
        if (f === 'tv_webos/test/no_secrets.test.js') continue;
        let txt;
        try { txt = fs.readFileSync(path.join(root, f), 'utf8'); } catch (e) { continue; }
        for (const p of patterns) if (p.re.test(txt)) hits.push(`${f}: ${p.name}`);
    }
    assert.deepEqual(hits, [], 'posibles secretos versionados:\n' + hits.join('\n'));
});
