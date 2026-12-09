import test from 'node:test';
import assert from 'node:assert/strict';
import { openSubtitlesHash, OSDB_CHUNK } from './osdb_hash.js';

// Implementación de referencia independiente (BigInt, sin atajos) para contrastar
function reference(size, head, tail) {
    let h = BigInt(size);
    for (const b of [head, tail]) {
        for (let i = 0; i < b.length; i += 8) {
            let v = 0n;
            for (let k = 7; k >= 0; k--) v = (v << 8n) | BigInt(b[i + k]);
            h = (h + v) % (1n << 64n);
        }
    }
    return h.toString(16).padStart(16, '0');
}

test('buffers en cero: la huella es el tamaño en hexadecimal (16 dígitos)', () => {
    const z = Buffer.alloc(OSDB_CHUNK);
    assert.equal(openSubtitlesHash(2578092818, z, z), (2578092818).toString(16).padStart(16, '0'));
});

test('coincide con la implementación de referencia con datos pseudoaleatorios', () => {
    let seed = 12345;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) & 0xff;
    for (const size of [131072, 2578092818, 12909756, 40_000_000_000]) {
        const head = Buffer.from(Array.from({ length: OSDB_CHUNK }, rnd));
        const tail = Buffer.from(Array.from({ length: OSDB_CHUNK }, rnd));
        assert.equal(openSubtitlesHash(size, head, tail), reference(size, head, tail), `size=${size}`);
    }
});

test('desborda a 64 bits igual que la referencia (todo 0xFF)', () => {
    const f = Buffer.alloc(OSDB_CHUNK, 0xff);
    assert.equal(openSubtitlesHash(2578092818, f, f), reference(2578092818, f, f));
});

test('devuelve null cuando no se puede calcular', () => {
    const z = Buffer.alloc(OSDB_CHUNK);
    assert.equal(openSubtitlesHash(100000, z, z), null, 'archivo < 128 KB');
    assert.equal(openSubtitlesHash(2578092818, Buffer.alloc(10), z), null, 'cabecera incompleta');
    assert.equal(openSubtitlesHash(NaN, z, z), null);
    assert.equal(openSubtitlesHash(2578092818, null, z), null);
});
