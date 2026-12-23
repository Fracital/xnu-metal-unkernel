#!/usr/bin/env node
// Pre-run web/multiuser-prep.sh headlessly in Node against work/os-bundle/,
// commit the modified 2 MiB brotli chunks back into work/os-bundle/, and
// verify xnu-wasm-prep-v3 with hfsQuick.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createKernel, hfsVolume } from '../../host/kernel.mjs';
import { hfsQuick } from '../../host/hfs-rootown.mjs';

const ROOT = '/home/dev/src/xnu-metal-unkernel';
const bundleDir = process.argv[2] || path.join(ROOT, 'work/os-bundle');
const manPath = path.join(bundleDir, 'manifest.json');
const chunksDir = path.join(bundleDir, 'chunks');
const prepPath = path.join(ROOT, 'web/multiuser-prep.sh');

const man = JSON.parse(fs.readFileSync(manPath, 'utf8'));
const cache = new Map();
function readBlock(b) {
  const h = man.blocks[b];
  if (!h) return null;
  let d = cache.get(h);
  if (!d) {
    d = zlib.brotliDecompressSync(fs.readFileSync(path.join(chunksDir, `${h}.bin.br`)));
    cache.set(h, d);
    if (cache.size > 128) cache.delete(cache.keys().next().value);
  }
  return d;
}

const over = new Map(); // 4 KiB block -> Uint8Array(4096)
const raw = {
  size: man.virtualSize,
  read(u8, pos) {
    u8.fill(0);
    const end = pos + u8.length;
    const cs = man.chunkSize;
    for (let b = Math.floor(pos / cs); b * cs < end && b < man.blocks.length; b++) {
      const d = readBlock(b);
      if (!d) continue;
      const bs = b * cs;
      const s = Math.max(pos, bs), e = Math.min(end, bs + d.length);
      u8.set(d.subarray(s - bs, e - bs), s - pos);
    }
    const b0 = Math.floor(pos / 4096), b1 = Math.floor((end - 1) / 4096);
    for (let blk = b0; blk <= b1; blk++) {
      const o = over.get(blk);
      if (!o) continue;
      const os = blk * 4096;
      const s = Math.max(pos, os), e = Math.min(end, os + 4096);
      u8.set(o.subarray(s - os, e - os), s - pos);
    }
    return u8.length;
  },
  write(u8, pos) {
    const end = pos + u8.length;
    const b0 = Math.floor(pos / 4096), b1 = Math.floor((end - 1) / 4096);
    for (let blk = b0; blk <= b1; blk++) {
      let o = over.get(blk);
      if (!o) {
        o = new Uint8Array(4096);
        raw.read(o, blk * 4096);
        over.set(blk, o);
      }
      const os = blk * 4096;
      const s = Math.max(pos, os), e = Math.min(end, os + 4096);
      o.set(u8.subarray(s - pos, e - pos), s - os);
    }
    return u8.length;
  },
};

const prepLines = fs.readFileSync(prepPath, 'utf8').split('\n').filter((l) => l.length);
prepLines.push(
  'sync; ls -la /private/var/db/xnu-wasm-prep-v3 /System/Library/LaunchDaemons/com.apple.WindowServer.plist /Library/GPUBundles/XnuCpuMetal.bundle; /sbin/mount -ur /; sync; echo PREP_ALL_DONE'
);

let out = '';
let since = 0;
let prepStarted = false;
let prepDone = false;
const inQ = [];

const input = () => {
  if (inQ.length) return inQ.shift();
  const tail = out.slice(since);
  if (!prepDone && /(?:(?:root|I have no name!)# |\n> )$/.test(tail)) {
    if (!prepStarted) {
      prepStarted = true;
      console.log(`[prep] single-user shell ready; feeding ${prepLines.length} lines...`);
    }
    if (prepLines.length) {
      const line = prepLines.shift();
      since = out.length;
      for (const ch of Buffer.from(line + '\n', 'utf8')) inQ.push(ch);
      return inQ.shift();
    }
  }
  return -1;
};

const print = (s) => {
  out += s;
  process.stdout.write(s);
  if (!prepDone && out.includes('PREP_ALL_DONE')) {
    prepDone = true;
    console.log('\n[prep] PREP_ALL_DONE detected!');
  }
};

const kernel = fs.readFileSync(path.join(ROOT, 'work/build/xnu.wasm'));
const kwemu = fs.readFileSync(path.join(ROOT, 'work/build/kwemu.wasm'));
const k = await createKernel({
  kernel,
  kwemu,
  disk: hfsVolume(raw, 'os-bundle', print),
  env: { XNU_BOOTARGS: '-s', XNU_DRAM_MIB: '2048', XNU_TIMEOUT: '180' },
  print,
  input,
  sleep: (ms) => {
    if (prepDone) throw new Error('PREP_STOP');
  },
});

try {
  await k.boot();
} catch (e) {
  if (!String(e?.message || e).includes('PREP_STOP')) throw e;
}

if (!prepDone) {
  console.error(`[prep] FAILED: PREP_ALL_DONE not reached (remaining lines=${prepLines.length}, dirty4k=${over.size})`);
  process.exit(1);
}

const cs = man.chunkSize;
const dirtyBlocks = new Set();
for (const blk of over.keys()) {
  dirtyBlocks.add(Math.floor((blk * 4096) / cs));
}
console.log(`[prep] committing ${dirtyBlocks.size} dirty 2 MiB blocks (${over.size} 4 KiB pages)...`);

let updated = 0;
for (const b of [...dirtyBlocks].sort((a, b) => a - b)) {
  const pos = b * cs;
  const len = Math.min(cs, man.virtualSize - pos);
  const buf = new Uint8Array(len);
  raw.read(buf, pos);
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  if (man.blocks[b] === hash) continue;
  const outFile = path.join(chunksDir, `${hash}.bin.br`);
  if (!fs.existsSync(outFile)) {
    const br = zlib.brotliCompressSync(buf, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 6,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
      },
    });
    const tmp = `${outFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, br);
    fs.renameSync(tmp, outFile);
  }
  man.blocks[b] = hash;
  updated++;
}

fs.writeFileSync(`${manPath}.tmp`, JSON.stringify(man));
fs.renameSync(`${manPath}.tmp`, manPath);
console.log(`[prep] updated=${updated} blocks, manifest written to ${manPath}`);

const check = hfsQuick({ size: man.virtualSize, read: (u8, pos) => {
  u8.fill(0);
  const end = pos + u8.length;
  for (let b = Math.floor(pos / cs); b * cs < end && b < man.blocks.length; b++) {
    const d = readBlock(b);
    if (!d) continue;
    const bs = b * cs;
    const s = Math.max(pos, bs), e = Math.min(end, bs + d.length);
    u8.set(d.subarray(s - bs, e - bs), s - pos);
  }
} }, ['private', 'var', 'db', 'xnu-wasm-prep-v3']);
console.log('[prep] hfsQuick prep-v3 =>', JSON.stringify(check));
