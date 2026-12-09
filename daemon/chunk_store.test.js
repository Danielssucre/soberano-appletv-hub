import test from 'node:test';
import assert from 'node:assert/strict';
import { BoundedRamChunkStore, setStoreClient, MAX_RAM_STORE_BYTES } from './chunk_store.js';

test('chunk store: put/get devuelve los mismos bytes y respeta offset/length', async () => {
    setStoreClient(null);
    const store = new BoundedRamChunkStore(16, { length: 64 });
    const buf = Buffer.from('0123456789abcdef');
    await new Promise((res, rej) => store.put(0, buf, (e) => (e ? rej(e) : res())));
    const full = await new Promise((res, rej) => store.get(0, null, (e, b) => (e ? rej(e) : res(b))));
    assert.equal(full.toString(), '0123456789abcdef');
    const part = await new Promise((res, rej) => store.get(0, { offset: 4, length: 4 }, (e, b) => (e ? rej(e) : res(b))));
    assert.equal(part.toString(), '4567');
    await new Promise((res) => store.destroy(res));
});

test('chunk store: límite de RAM exportado y get tras close devuelve error', async () => {
    assert.equal(MAX_RAM_STORE_BYTES, 512 * 1024 * 1024);
    const store = new BoundedRamChunkStore(16, { length: 16 });
    await new Promise((res) => store.close(res));
    const err = await new Promise((res) => store.get(0, null, (e) => res(e)));
    assert.ok(err instanceof Error);
});
