import test from 'node:test';
import assert from 'node:assert/strict';
import { canCopyH264Video, MAX_COPY_VIDEO_BITRATE } from './copy_policy.js';

const ok = { codec_name: 'h264', pix_fmt: 'yuv420p', width: 1920, height: 1080, level: 41, refs: 4 };

test('el límite por defecto es 9 Mbps', () => {
    assert.equal(MAX_COPY_VIDEO_BITRATE, 9000000);
});

test('copia directa: H.264 1080p compatible hasta 9 Mbps (antes cortaba en 6,5)', () => {
    assert.equal(canCopyH264Video(ok, 4_000_000), true);
    assert.equal(canCopyH264Video(ok, 6_500_000), true);
    assert.equal(canCopyH264Video(ok, 8_000_000), true, 'antes se recodificaba a 4,2 Mbps');
    assert.equal(canCopyH264Video(ok, 9_000_000), true);
    assert.equal(canCopyH264Video(ok, 9_000_001), false);
    assert.equal(canCopyH264Video(ok, 25_000_000), false);
});

test('se recodifica lo que la TV no soporta bien', () => {
    assert.equal(canCopyH264Video({ ...ok, codec_name: 'hevc' }, 5_000_000), false);
    assert.equal(canCopyH264Video({ ...ok, pix_fmt: 'yuv420p10le' }, 5_000_000), false, '10 bits');
    assert.equal(canCopyH264Video({ ...ok, width: 3840 }, 5_000_000), false, '4K');
    assert.equal(canCopyH264Video({ ...ok, level: 51 }, 5_000_000), false, 'nivel > 4.1');
    assert.equal(canCopyH264Video({ ...ok, refs: 8 }, 5_000_000), false, 'más de 4 refs');
    assert.equal(canCopyH264Video({ ...ok, level: 0 }, 5_000_000), false, 'nivel desconocido');
});

test('entradas inválidas', () => {
    assert.equal(canCopyH264Video(null, 5_000_000), false);
    assert.equal(canCopyH264Video(ok, 0), false);
    assert.equal(canCopyH264Video(ok, NaN), false);
    assert.equal(canCopyH264Video(ok, undefined), false);
});

test('el límite se puede forzar por parámetro (equivale a SOBERANO_MAX_COPY_BITRATE)', () => {
    assert.equal(canCopyH264Video(ok, 8_000_000, 6_500_000), false);
    assert.equal(canCopyH264Video(ok, 6_000_000, 6_500_000), true);
});
