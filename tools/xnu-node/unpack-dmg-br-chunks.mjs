#!/usr/bin/env node
// Stream-unpack a UDIF .dmg (koly + blkx) into content-addressed SHA-256
// 2 MiB blocks, brotli-compressed on disk (zero .dmg served over HTTP,
// zero 40 GiB raw image materialized).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';

const brotliCompress = promisify(zlib.brotliCompress);
const SECTOR = 512;
const CHUNK_SIZE = 2 * 1024 * 1024; // 2 MiB aligned blocks
const T_ZERO = 0x00000000;
const T_RAW = 0x00000001;
const T_FREE = 0x00000002;
const T_ZLIB = 0x80000005;
const T_COMMENT = 0x7ffffffe;
const T_END = 0xffffffff;

const dmgPath = process.argv[2] || '/home/dev/src/xnu-metal-unkernel/work/macos-26.6.2-full.dmg';
const outDir = process.argv[3] || '/home/dev/src/xnu-metal-unkernel/work/os-bundle';
const quality = Number(process.env.BR_QUALITY || 5);
const concurrency = Number(process.env.BR_JOBS || 16);

const chunksDir = path.join(outDir, 'chunks');
fs.mkdirSync(chunksDir, { recursive: true });

const fd = fs.openSync(dmgPath, 'r');
const stat = fs.fstatSync(fd);
const koly = Buffer.alloc(512);
fs.readSync(fd, koly, 0, 512, stat.size - 512);
if (koly.subarray(0, 4).toString('ascii') !== 'koly') {
  throw new Error(`Not a UDIF image: ${dmgPath}`);
}
const dataFork = Number(koly.readBigUInt64BE(0x18));
const xmlOff = Number(koly.readBigUInt64BE(0xd8));
const xmlLen = Number(koly.readBigUInt64BE(0xe0));
const totalSectors = Number(koly.readBigUInt64BE(0x1ec));
const virtualSize = totalSectors * SECTOR;
const xmlBuf = Buffer.alloc(xmlLen);
fs.readSync(fd, xmlBuf, 0, xmlLen, xmlOff);
const xml = xmlBuf.toString('utf8');

const blkx = xml.match(/<key>blkx<\/key>\s*<array>([\s\S]*?)<\/array>/);
if (!blkx) throw new Error('UDIF plist without blkx');
const runs = [];
for (const m of blkx[1].matchAll(/<key>Data<\/key>\s*<data>([\s\S]*?)<\/data>/g)) {
  const t = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
  if (t.readUInt32BE(0) !== 0x6d697368) throw new Error('bad mish block table');
  const first = Number(t.readBigUInt64BE(8));
  const dataOff = Number(t.readBigUInt64BE(24));
  const n = t.readUInt32BE(200);
  for (let i = 0; i < n; i++) {
    const o = 204 + i * 40;
    const type = t.readUInt32BE(o);
    if (type === T_END) break;
    if (type === T_COMMENT) continue;
    if (type !== T_ZERO && type !== T_FREE && type !== T_RAW && type !== T_ZLIB) {
      throw new Error(`Unsupported UDIF chunk type 0x${type.toString(16)}`);
    }
    runs.push({
      type,
      sector: first + Number(t.readBigUInt64BE(o + 8)),
      count: Number(t.readBigUInt64BE(o + 16)),
      off: dataFork + dataOff + Number(t.readBigUInt64BE(o + 24)),
      len: Number(t.readBigUInt64BE(o + 32)),
    });
  }
}
runs.sort((a, b) => a.sector - b.sector);

const totalBlocks = Math.ceil(virtualSize / CHUNK_SIZE);
console.log(`Unpacking ${dmgPath}: virtual=${(virtualSize / 2 ** 30).toFixed(2)} GiB, runs=${runs.length}, blocks=${totalBlocks}, q=${quality}, jobs=${concurrency}`);

// LRU of 4 inflated runs so consecutive 2 MiB blocks sharing a run don't re-inflate
const runCache = new Map();
function readRun(r) {
  let d = runCache.get(r);
  if (d) return d;
  if (r.type === T_RAW) {
    d = Buffer.allocUnsafe(r.count * SECTOR);
    fs.readSync(fd, d, 0, d.length, r.off);
  } else {
    const comp = Buffer.allocUnsafe(r.len);
    fs.readSync(fd, comp, 0, r.len, r.off);
    d = zlib.inflateSync(comp);
  }
  runCache.set(r, d);
  if (runCache.size > 4) runCache.delete(runCache.keys().next().value);
  return d;
}

function isAllZero(buf) {
  const u64 = new BigUint64Array(buf.buffer, buf.byteOffset, buf.byteLength >> 3);
  for (let i = 0; i < u64.length; i++) {
    if (u64[i] !== 0n) return false;
  }
  for (let i = u64.length * 8; i < buf.byteLength; i++) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

const blocks = new Array(totalBlocks).fill(null);
const seen = new Set();
let uniqueChunks = 0;
let dedupedBlocks = 0;
let zeroBlocks = 0;
let compressedBytes = 0;
let runIdx = 0;
const inFlight = new Set();
const t0 = Date.now();

async function flushOne() {
  if (inFlight.size === 0) return;
  await Promise.race(inFlight);
}

for (let b = 0; b < totalBlocks; b++) {
  const pos = b * CHUNK_SIZE;
  const len = Math.min(CHUNK_SIZE, virtualSize - pos);
  const end = pos + len;
  while (runIdx < runs.length && (runs[runIdx].sector + runs[runIdx].count) * SECTOR <= pos) {
    runIdx++;
  }
  let hasData = false;
  for (let i = runIdx; i < runs.length; i++) {
    const r = runs[i];
    const rs = r.sector * SECTOR;
    if (rs >= end) break;
    if (r.type === T_RAW || r.type === T_ZLIB) {
      hasData = true;
      break;
    }
  }
  if (!hasData) {
    zeroBlocks++;
    continue;
  }

  const buf = Buffer.alloc(len);
  for (let i = runIdx; i < runs.length; i++) {
    const r = runs[i];
    const rs = r.sector * SECTOR;
    const re = rs + r.count * SECTOR;
    if (rs >= end) break;
    if (r.type === T_ZERO || r.type === T_FREE) continue;
    const s = Math.max(pos, rs);
    const e = Math.min(end, re);
    const data = readRun(r);
    data.copy(buf, s - pos, s - rs, e - rs);
  }

  if (isAllZero(buf)) {
    zeroBlocks++;
    continue;
  }

  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  blocks[b] = hash;
  if (seen.has(hash)) {
    dedupedBlocks++;
    continue;
  }
  seen.add(hash);
  uniqueChunks++;

  const chunkPath = path.join(chunksDir, `${hash}.bin`);
  if (fs.existsSync(chunkPath)) {
    compressedBytes += fs.statSync(chunkPath).size;
    continue;
  }

  while (inFlight.size >= concurrency) {
    await flushOne();
  }
  const task = (async () => {
    const br = await brotliCompress(buf, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: quality,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
      },
    });
    const tmp = `${chunkPath}.tmp.${process.pid}`;
    await fs.promises.writeFile(tmp, br);
    await fs.promises.rename(tmp, chunkPath);
    compressedBytes += br.length;
  })();
  inFlight.add(task);
  task.finally(() => inFlight.delete(task));

  if ((b + 1) % 2048 === 0) {
    const dt = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`[${b + 1}/${totalBlocks}] unique=${uniqueChunks} dedup=${dedupedBlocks} zero=${zeroBlocks} br=${(compressedBytes / 2 ** 30).toFixed(2)} GiB (${dt}s)`);
  }
}

await Promise.all(inFlight);
fs.closeSync(fd);

const manifest = {
  version: 1,
  id: 'macos-26.6.2-arm64',
  kind: 'vibeos-block-bundle',
  encoding: 'br',
  chunkDir: 'chunks',
  virtualSize,
  chunkSize: CHUNK_SIZE,
  totalBlocks,
  uniqueChunks,
  dedupedBlocks,
  zeroBlocks,
  compressedBytes,
  blocks,
};
const manPath = path.join(outDir, 'manifest.json');
fs.writeFileSync(`${manPath}.tmp`, JSON.stringify(manifest));
fs.renameSync(`${manPath}.tmp`, manPath);

const dt = ((Date.now() - t0) / 1000).toFixed(1);
console.log(`DONE in ${dt}s: unique=${uniqueChunks} dedup=${dedupedBlocks} zero=${zeroBlocks} compressed=${(compressedBytes / 2 ** 30).toFixed(2)} GiB manifest=${manPath}`);
