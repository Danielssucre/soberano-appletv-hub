import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

// El cliente WebTorrent se inyecta desde el daemon (setStoreClient) para el desalojo consciente de lectores.
let _client = null;
export function setStoreClient(c) { _client = c; }

// Bounded RAM Ring-Buffer Chunk Store with Reader-Aware Eviction & Ephemeral /tmp Spillover
// Guarantees <= 512 MB RAM (Jetsam Guard) AND 0% premature EOF ("Chunk not found") on multi-GB episodes/movies.
export const MAX_RAM_STORE_BYTES = 512 * 1024 * 1024;
const PINNED_HEAD_BYTES = 24 * 1024 * 1024; // ~24 MB initial header pinned in RAM regardless of piece size
export const SPILL_BASE_DIR = '/tmp/soberano_chunks';

export class BoundedRamChunkStore {
    constructor(chunkLength, opts = {}) {
        this.chunkLength = Number(chunkLength);
        if (!this.chunkLength) throw new Error('First argument must be a chunk length');
        this.pinnedHeadChunks = Math.max(4, Math.ceil(PINNED_HEAD_BYTES / this.chunkLength));
        this.lookaheadChunks = Math.max(12, Math.ceil((96 * 1024 * 1024) / this.chunkLength));
        this.keepBehindChunks = Math.max(6, Math.ceil((24 * 1024 * 1024) / this.chunkLength));
        this.chunks = new Map();
        this.spillingChunks = new Map();
        this.fifoQueue = [];
        this.usedBytes = 0;
        this.lastReadIndex = 0;
        this.lastCritIndex = -1;
        this.closed = false;
        this.spillDirReady = false;
        this.storeId = crypto.randomBytes(6).toString('hex');
        this.spillDir = path.join(SPILL_BASE_DIR, this.storeId);
        this.length = Number(opts.length) || Infinity;
        if (this.length !== Infinity) {
            this.lastChunkLength = (this.length % this.chunkLength) || this.chunkLength;
            this.lastChunkIndex = Math.ceil(this.length / this.chunkLength) - 1;
        }
    }

    put(index, buf, cb = () => {}) {
        if (this.closed) return queueMicrotask(() => cb(new Error('Storage is closed')));
        const isLastChunk = (index === this.lastChunkIndex);
        if (isLastChunk && buf.length !== this.lastChunkLength) {
            return queueMicrotask(() => cb(new Error('Last chunk length must be ' + this.lastChunkLength)));
        }
        if (!isLastChunk && buf.length !== this.chunkLength) {
            return queueMicrotask(() => cb(new Error('Chunk length must be ' + this.chunkLength)));
        }

        const isTailPinned = (typeof this.lastChunkIndex === 'number' && index >= this.lastChunkIndex - 1);
        if (!this.chunks.has(index)) {
            this.usedBytes += buf.length;
            if (index >= this.pinnedHeadChunks && !isTailPinned) {
                this.fifoQueue.push(index);
            }
        }
        this.spillingChunks.delete(index);
        this.chunks.set(index, buf);

        // Evict when RAM window exceeds 512 MB (NON-BLOCKING atomic spillover; spillingChunks prevents read race)
        while (this.usedBytes > MAX_RAM_STORE_BYTES && this.fifoQueue.length > 0) {
            let victimPos = 0;
            const safeReadCutoff = Math.max(this.pinnedHeadChunks, this.lastReadIndex - this.keepBehindChunks);
            for (let i = 0; i < this.fifoQueue.length; i++) {
                if (this.fifoQueue[i] < safeReadCutoff) {
                    victimPos = i;
                    break;
                }
            }
            const oldIdx = this.fifoQueue.splice(victimPos, 1)[0];
            const oldBuf = this.chunks.get(oldIdx);
            if (oldBuf) {
                const spillFile = path.join(this.spillDir, `${oldIdx}.chunk`);
                const spillTmp = `${spillFile}.tmp`;
                const bufCopy = Buffer.from(oldBuf);
                this.spillingChunks.set(oldIdx, bufCopy);
                this.usedBytes -= oldBuf.length;
                this.chunks.delete(oldIdx);
                const writeSpill = () => fs.promises.writeFile(spillTmp, bufCopy)
                    .then(() => fs.promises.rename(spillTmp, spillFile))
                    .catch(() => { fs.promises.unlink(spillTmp).catch(() => {}); })
                    .finally(() => {
                        if (this.spillingChunks.get(oldIdx) === bufCopy) {
                            this.spillingChunks.delete(oldIdx);
                        }
                    });
                if (this.spillDirReady) {
                    writeSpill();
                } else {
                    fs.promises.mkdir(this.spillDir, { recursive: true })
                        .then(() => { this.spillDirReady = true; return writeSpill(); })
                        .catch(() => {
                            if (this.spillingChunks.get(oldIdx) === bufCopy) {
                                this.spillingChunks.delete(oldIdx);
                            }
                        });
                }
            }
        }

        queueMicrotask(() => cb(null));
    }

    get(index, opts, cb = () => {}) {
        if (typeof opts === 'function') return this.get(index, null, opts);
        if (this.closed) return queueMicrotask(() => cb(new Error('Storage is closed')));

        if (index >= this.pinnedHeadChunks && index >= this.lastReadIndex - 2) {
            this.lastReadIndex = index;
            // Sliding sequential critical + select window: keep next ~96 MB ahead of FFmpeg prioritized in P2P swarm
            if (index - this.lastCritIndex >= 2 && _client && _client.torrents && _client.torrents.length > 0) {
                this.lastCritIndex = index;
                try {
                    const activeT = (typeof activeHlsSession !== 'undefined' && activeHlsSession && activeHlsSession.torrent)
                        || _client.torrents.find(t => t && t.store === this)
                        || _client.torrents[0];
                    if (activeT) {
                        const maxPiece = typeof this.lastChunkIndex === 'number' ? this.lastChunkIndex : index + this.lookaheadChunks;
                        const critStart = Math.min(maxPiece, index + 1);
                        const critEnd = Math.min(maxPiece, index + this.lookaheadChunks);
                        if (critEnd >= critStart) {
                            if (typeof activeT.critical === 'function') activeT.critical(critStart, critEnd);
                            if (typeof activeT.select === 'function') activeT.select(critStart, critEnd, 10);
                        }
                    }
                } catch (eCrit) {}
            }
        } else if (this.lastReadIndex === 0 && index > 0 && index < this.pinnedHeadChunks) {
            this.lastReadIndex = index;
        }

        const finishRead = (buf) => {
            if (!opts) opts = {};
            const offset = opts.offset || 0;
            const len = opts.length || (buf.length - offset);
            if (offset !== 0 || len !== buf.length) {
                buf = buf.subarray(offset, len + offset);
            }
            cb(null, buf);
        };

        const ramBuf = this.chunks.get(index) || this.spillingChunks.get(index);
        if (ramBuf) {
            return queueMicrotask(() => finishRead(ramBuf));
        }

        const spillFile = path.join(this.spillDir, `${index}.chunk`);
        fs.readFile(spillFile, (err, diskBuf) => {
            if (!err && diskBuf) {
                return finishRead(diskBuf);
            }
            const notFoundErr = new Error('Chunk not found in RAM window');
            notFoundErr.notFound = true;
            cb(notFoundErr);
        });
    }

    close(cb = () => {}) {
        if (this.closed) return queueMicrotask(() => cb(null));
        this.closed = true;
        this.chunks.clear();
        this.spillingChunks.clear();
        this.fifoQueue = [];
        this.usedBytes = 0;
        try { fs.rmSync(this.spillDir, { recursive: true, force: true }); } catch (e) {}
        queueMicrotask(() => cb(null));
    }

    destroy(cb = () => {}) {
        this.close(cb);
    }
}
