// Stage a disk image (raw .img or UDIF .dmg) into the exact vibeOS v1
// content-addressed SHA-256 chunked bundle format consumed by
// /home/dev/src/vibeos/src/dom/chunkedAppBundle.ts:
//   - <out>/manifest.json
//   - <out>/chunks/<sha256>.bin  (each <= 16 MiB, CF Pages safe)
//
// For sparse/UDIF images, all-zero 16 MiB chunks deduplicate to a single
// shared zero chunk SHA-256 in chunks/<zero_sha256>.bin (saves gigabytes of
// disk while remaining 100% compatible with chunkedAppBundle.ts!).
//
// Usage:
//   node tools/xnu-node/stage-vibeos-bundle.mjs IN.(img|dmg) OUT_DIR --id <id> --entry <entry> [--chunk-bytes 16777216]
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const SECTOR = 512;
const CF_PAGES_MAX_FILE_BYTES = 25 * 1024 * 1024;
const DEFAULT_CHUNK_BYTES = 16 * 1024 * 1024;
const T_ZERO = 0x00000000;
const T_RAW = 0x00000001;
const T_FREE = 0x00000002;
const T_ZLIB = 0x80000005;
const T_COMMENT = 0x7ffffffe;
const T_END = 0xffffffff;

function parseArgs(argv) {
  const pos = [];
  let id = 'macos-disk';
  let entryExe = '';
  let chunkBytes = DEFAULT_CHUNK_BYTES;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--id') id = argv[++i];
    else if (a === '--entry') entryExe = argv[++i];
    else if (a === '--chunk-bytes') chunkBytes = Number(argv[++i]);
    else pos.push(a);
  }
  if (pos.length < 2 || chunkBytes <= 0 || chunkBytes >= CF_PAGES_MAX_FILE_BYTES) {
    console.error('usage: stage-vibeos-bundle.mjs IN.(img|dmg) OUT_DIR --id <id> --entry <entry> [--chunk-bytes 16777216]');
    process.exit(2);
  }
  return { inp: path.resolve(pos[0]), outDir: path.resolve(pos[1]), id, entryExe, chunkBytes };
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function parseUdif(fd, size) {
  const koly = Buffer.alloc(512);
  fs.readSync(fd, koly, 0, 512, size - 512);
  if (koly.subarray(0, 4).toString('ascii') !== 'koly') return null;
  const dataFork = Number(koly.readBigUInt64BE(0x18));
  const xmlOff = Number(koly.readBigUInt64BE(0xd8));
  const xmlLen = Number(koly.readBigUInt64BE(0xe0));
  const sectorCount = Number(koly.readBigUInt64BE(0x1ec));
  const xmlBuf = Buffer.alloc(xmlLen);
  fs.readSync(fd, xmlBuf, 0, xmlLen, xmlOff);
  const xml = xmlBuf.toString('utf8');
  const blkx = xml.match(/<key>blkx<\/key>\s*<array>([\s\S]*?)<\/array>/);
  const tables = [...blkx[1].matchAll(/<key>Data<\/key>\s*<data>([\s\S]*?)<\/data>/g)].map((m) =>
    Buffer.from(m[1].replace(/\s+/g, ''), 'base64'),
  );
  const runs = [];
  for (const t of tables) {
    const first = Number(t.readBigUInt64BE(8));
    const dataOff = Number(t.readBigUInt64BE(24));
    const n = t.readUInt32BE(200);
    for (let i = 0; i < n; i++) {
      const o = 204 + i * 40;
      const type = t.readUInt32BE(o);
      if (type === T_END) break;
      if (type === T_COMMENT || type === T_FREE || type === T_ZERO) continue;
      if (type !== T_RAW && type !== T_ZLIB) {
        throw new Error(`unsupported UDIF block type 0x${type.toString(16)}`);
      }
      runs.push({
        type,
        startByte: (first + Number(t.readBigUInt64BE(o + 8))) * SECTOR,
        byteLen: Number(t.readBigUInt64BE(o + 16)) * SECTOR,
        off: dataFork + dataOff + Number(t.readBigUInt64BE(o + 24)),
        len: Number(t.readBigUInt64BE(o + 32)),
      });
    }
  }
  runs.sort((a, b) => a.startByte - b.startByte);
  return { rawBytes: sectorCount * SECTOR, runs };
}

function main() {
  const { inp, outDir, id, entryExe, chunkBytes } = parseArgs(process.argv.slice(2));
  const chunksDir = path.join(outDir, 'chunks');
  fs.mkdirSync(chunksDir, { recursive: true });

  const fd = fs.openSync(inp, 'r');
  const sourceBytes = fs.fstatSync(fd).size;
  const udif = sourceBytes >= 512 ? parseUdif(fd, sourceBytes) : null;
  const rawBytes = udif ? udif.rawBytes : sourceBytes;
  const logicalName = path.basename(inp).replace(/\.dmg$/i, '.img');

  const knownChunks = new Map();
  const fileHasher = createHash('sha256');
  const chunkRefs = [];
  const totalSlots = Math.ceil(rawBytes / chunkBytes);
  const fullZeroBuf = Buffer.alloc(chunkBytes);
  const fullZeroHash = sha256(fullZeroBuf);

  const emitChunk = (ci, buf, validLen) => {
    const slice = validLen === buf.length ? buf : buf.subarray(0, validLen);
    const offset = ci * chunkBytes;
    const hash = validLen === chunkBytes && buf === fullZeroBuf ? fullZeroHash : sha256(slice);
    fileHasher.update(slice);
    if (!knownChunks.has(hash)) {
      knownChunks.set(hash, validLen);
      fs.writeFileSync(path.join(chunksDir, `${hash}.bin`), slice);
    }
    chunkRefs.push({ hash, offset, size: validLen });
  };

  const t0 = performance.now();
  if (udif) {
    // Stream UDIF runs directly into sequential 16 MiB chunks (zero raw .img written).
    const chunkBuf = Buffer.alloc(chunkBytes);
    let nextChunk = 0;
    let activeChunk = -1;
    let activeDirty = false;

    const flushActive = () => {
      if (activeChunk < 0) return;
      while (nextChunk < activeChunk) {
        emitChunk(nextChunk, fullZeroBuf, chunkBytes);
        nextChunk++;
      }
      const validLen = Math.min(chunkBytes, rawBytes - activeChunk * chunkBytes);
      emitChunk(activeChunk, activeDirty ? chunkBuf : fullZeroBuf, validLen);
      nextChunk = activeChunk + 1;
      activeChunk = -1;
      activeDirty = false;
    };

    for (let i = 0; i < udif.runs.length; i++) {
      const r = udif.runs[i];
      const packed = Buffer.allocUnsafe(r.len);
      fs.readSync(fd, packed, 0, r.len, r.off);
      const data = r.type === T_RAW ? packed : zlib.inflateSync(packed);
      let off = 0;
      while (off < data.length) {
        const bytePos = r.startByte + off;
        const ci = Math.floor(bytePos / chunkBytes);
        const inChunk = bytePos - ci * chunkBytes;
        const take = Math.min(chunkBytes - inChunk, data.length - off);
        if (ci !== activeChunk) {
          flushActive();
          activeChunk = ci;
          chunkBuf.fill(0);
          activeDirty = false;
        }
        data.copy(chunkBuf, inChunk, off, off + take);
        activeDirty = true;
        off += take;
      }
    }
    flushActive();
    while (nextChunk < totalSlots) {
      const validLen = Math.min(chunkBytes, rawBytes - nextChunk * chunkBytes);
      emitChunk(nextChunk, validLen === chunkBytes ? fullZeroBuf : Buffer.alloc(validLen), validLen);
      nextChunk++;
    }
  } else {
    const chunkBuf = Buffer.allocUnsafe(chunkBytes);
    for (let ci = 0; ci < totalSlots; ci++) {
      const validLen = Math.min(chunkBytes, rawBytes - ci * chunkBytes);
      let n = 0;
      while (n < validLen) {
        const r = fs.readSync(fd, chunkBuf, n, validLen - n, ci * chunkBytes + n);
        if (r === 0) break;
        n += r;
      }
      emitChunk(ci, chunkBuf, n);
    }
  }
  fs.closeSync(fd);

  let uniqueChunkBytes = 0;
  let maxChunkBytes = 0;
  for (const sz of knownChunks.values()) {
    uniqueChunkBytes += sz;
    if (sz > maxChunkBytes) maxChunkBytes = sz;
  }

  const manifest = {
    version: 1,
    id,
    entryExe: entryExe || logicalName,
    chunkDir: 'chunks',
    chunkMaxBytes: chunkBytes,
    cfPagesMaxFileBytes: CF_PAGES_MAX_FILE_BYTES,
    totalSourceFiles: 1,
    totalSourceBytes: rawBytes,
    uniqueChunks: knownChunks.size,
    uniqueChunkBytes,
    maxChunkBytes,
    files: [
      {
        path: logicalName,
        size: rawBytes,
        sha256: fileHasher.digest('hex'),
        chunks: chunkRefs,
      },
    ],
  };

  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, '\t'), 'utf8');
  const dt = (performance.now() - t0) / 1000;
  console.log(JSON.stringify({
    id,
    outDir,
    logicalName,
    rawBytes,
    uniqueChunks: knownChunks.size,
    uniqueChunkBytes,
    dedupSavedBytes: rawBytes - uniqueChunkBytes,
    maxChunkBytes,
    elapsedS: Number(dt.toFixed(1)),
  }, null, 2));
}

main();
