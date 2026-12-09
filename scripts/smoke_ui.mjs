#!/usr/bin/env node
// Prueba de humo de las interfaces (TV e iPad/móvil) con Google Chrome headless vía CDP, sin dependencias.
// Carga la página emulando el dispositivo, recoge errores de JS y verifica qué módulos de plataforma existen.
// Uso: node scripts/smoke_ui.mjs <url> <tv|mobile> [segundos=10]
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [url, mode = 'mobile', secsArg = '10'] = process.argv.slice(2);
if (!url) { console.error('uso: node scripts/smoke_ui.mjs <url> <tv|mobile> [segundos]'); process.exit(2); }
const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 9300 + Math.floor(Math.random() * 600);
const PROFILE = mkdtempSync(join(tmpdir(), 'panteon-smoke-'));
const DEVICES = {
    tv: { ua: 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/68.0.3440.106 Safari/537.36 WebAppManager',
          width: 1920, height: 1080, mobile: false, touch: false },
    mobile: { ua: 'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
              width: 1024, height: 1366, mobile: true, touch: true }
};
const dev = DEVICES[mode];
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + PROFILE,
    '--no-first-run', '--no-default-browser-check', '--mute-audio', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function target() {
    for (let i = 0; i < 50; i++) {
        try {
            const list = await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json();
            const page = list.find((t) => t.type === 'page');
            if (page) return page.webSocketDebuggerUrl;
        } catch (e) { /* aún arrancando */ }
        await sleep(200);
    }
    throw new Error('Chrome no expuso el puerto de depuración');
}

const result = { url, mode, exceptions: [], consoleErrors: [], checks: null };
let ws;
try {
    ws = new WebSocket(await target());
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    let id = 0;
    const pending = new Map();
    const send = (method, params = {}) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params })); });
    ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg.result || msg.error); pending.delete(msg.id); return; }
        if (msg.method === 'Runtime.exceptionThrown') {
            const d = msg.params.exceptionDetails;
            result.exceptions.push(((d.exception && d.exception.description) || d.text || '').split('\n')[0] + ' @' + d.lineNumber);
        } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
            result.consoleErrors.push(msg.params.args.map((a) => a.value || a.description || '').join(' ').slice(0, 160));
        }
    };
    await send('Runtime.enable');
    await send('Page.enable');
    await send('Emulation.setUserAgentOverride', { userAgent: dev.ua });
    await send('Emulation.setDeviceMetricsOverride', { width: dev.width, height: dev.height, deviceScaleFactor: 1, mobile: dev.mobile });
    if (dev.touch) await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await send('Page.navigate', { url });
    await sleep(Number(secsArg) * 1000);
    // Interacción mínima: flechas del control remoto / teclado y Escape (no debe lanzar errores)
    for (const key of ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'Escape']) {
        const code = { ArrowRight: 39, ArrowDown: 40, ArrowLeft: 37, Escape: 27 }[key];
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode: code });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: code });
        await sleep(250);
    }
    await sleep(800);
    const ev = await send('Runtime.evaluate', { returnByValue: true, expression: `({
        title: document.title,
        airplayButton: !!document.getElementById('btnAirPlay'),
        iosFullscreenButton: !!document.getElementById('btnFullscreenIos'),
        webosSdkTag: !!document.querySelector('script[src*="webOSTV"]'),
        appleTouchIcon: !!document.querySelector('link[rel="apple-touch-icon"]'),
        airplayRealImpl: typeof initAirPlay === 'function' && initAirPlay.toString().length > 40,
        spatialNav: typeof SpatialNav !== 'undefined',
        cards: document.querySelectorAll('.tv-card, .catalog-card, .tv-poster-card').length,
        bodyClass: document.body.className
    })` });
    result.checks = ev && ev.result ? ev.result.value : ev;
} catch (e) {
    result.error = String(e && e.message || e);
} finally {
    try { ws && ws.close(); } catch (e) { /* nada */ }
    chrome.kill('SIGKILL');
    await sleep(300);
    try { rmSync(PROFILE, { recursive: true, force: true }); } catch (e) { /* nada */ }
}
console.log(JSON.stringify(result, null, 2));
process.exit(result.error ? 1 : 0);
