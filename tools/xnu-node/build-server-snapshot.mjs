#!/usr/bin/env node
// Boot work/os-bundle/ headlessly with 4-CPU SMP in multi-user mode until the
// console prompt (xnu-wasm# ), commit dirty 4 KiB blocks back into os-bundle/,
// and write browser-compatible work/snapshot.bin + work/snapshot.bin.br
// (XNUWSNP2, gzip parts, fast256 checksum, kind='server', gpu=null).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createKernel, hfsVolume } from '../../host/kernel.mjs';
import { fastHash } from '../../host/fasthash.mjs';
import * as sf from '../../host/snapfile.mjs';

const ROOT = '/home/dev/src/xnu-metal-unkernel';
const bundleDir = path.join(ROOT, 'work/os-bundle');
const manPath = path.join(bundleDir, 'manifest.json');
const chunksDir = path.join(bundleDir, 'chunks');
const outSnap = path.join(ROOT, 'work/snapshot.bin');
const outSnapBr = `${outSnap}.br`;

const sha16 = (u8) => crypto.createHash('sha256').update(u8).digest('hex').slice(0, 16);
const toU8 = (b) => {
  const u = new Uint8Array(b.byteLength);
  u.set(b);
  return u;
};
const gzipCodec = {
  name: 'gzip',
  sync: true,
  compress: (b) => toU8(zlib.gzipSync(b, { level: 6 })),
  decompress: (b) => toU8(zlib.gunzipSync(b)),
};
const fastHashObj = { name: 'fast256', create: fastHash };

const man = JSON.parse(fs.readFileSync(manPath, 'utf8'));
const cache = new Map();
function readBlock(b) {
  const h = man.blocks[b];
  if (!h) return null;
  let d = cache.get(h);
  if (!d) {
    d = zlib.brotliDecompressSync(fs.readFileSync(path.join(chunksDir, `${h}.bin.br`)));
    cache.set(h, d);
    if (cache.size > 256) cache.delete(cache.keys().next().value);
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

function commitDirtyBlocks() {
  const cs = man.chunkSize;
  const dirtyBlocks = new Set();
  for (const blk of over.keys()) {
    dirtyBlocks.add(Math.floor((blk * 4096) / cs));
  }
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
  let manifestBytes;
  if (updated > 0) {
    const unique = new Set(man.blocks.filter(Boolean));
    man.uniqueChunks = unique.size;
    manifestBytes = Buffer.from(JSON.stringify(man));
    const tmpMan = `${manPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpMan, manifestBytes);
    fs.renameSync(tmpMan, manPath);
  } else {
    manifestBytes = fs.readFileSync(manPath);
  }
  return { updated, dirtyTotal: dirtyBlocks.size, manifestSha: sha16(manifestBytes) };
}

const xnuBytes = fs.readFileSync(path.join(ROOT, 'work/build/shared/xnu.wasm'));
const kwemuBytes = fs.readFileSync(path.join(ROOT, 'work/build/shared/kwemu.wasm'));
const xnuCpuBytes = fs.readFileSync(path.join(ROOT, 'work/build/shared/xnu-cpu.wasm'));
const kwemuCpuBytes = fs.readFileSync(path.join(ROOT, 'work/build/shared/kwemu-cpu.wasm'));

const env = { XNU_DRAM_MIB: '2048', XNU_YIELD: '1', XNU_TIMEOUT: '240' };
const smp = {
  cpu: 0,
  ncpus: 4,
  others: {
    kernel: xnuCpuBytes,
    kwemu: kwemuCpuBytes,
    env: { ...env },
  },
};

const stamp = {
  kind: 'server',
  cpus: 4,
  smpBuild: `${sha16(xnuCpuBytes)}+${sha16(kwemuCpuBytes)}`,
  kernel: sha16(xnuBytes),
  kwemu: sha16(kwemuBytes),
  dramMib: '2048',
  gpu: null,
  mode: 'multi',
};

const tBoot0 = performance.now();
let out = '';
let promptAt = 0;
let snapRequested = false;
let kRef = null;

function triggerSnapshot() {
  if (snapRequested || !kRef) return;
  snapRequested = true;
  const bootSec = ((performance.now() - tBoot0) / 1000).toFixed(1);
  console.log(`\n[snap] prompt reached in ${bootSec}s; requesting 4-CPU SMP snapshot...`);
  kRef.requestSnapshot((state) => {
    if (state.refused) {
      console.error(`[snap] REFUSED: ${state.refused}`);
      process.exit(2);
    }
    const diskRes = commitDirtyBlocks();
    console.log(`[snap] committed ${diskRes.updated}/${diskRes.dirtyTotal} dirty 2 MiB blocks (manifestSha=${diskRes.manifestSha})`);

    const id = crypto.randomBytes(6).toString('hex');
    const tmp = `${outSnap}.${id}.part`;
    const fd = fs.openSync(tmp, 'w');
    try {
      const r = sf.drive(sf.writeSnapshot(state, {
        codec: gzipCodec,
        hash: fastHashObj,
        out: (b) => {
          for (let at = 0; at < b.length;) {
            at += fs.writeSync(fd, b, at, b.length - at);
          }
        },
        id,
        stamp,
        disk: { mode: 'baked', manifestSha: diskRes.manifestSha },
        extra: { flows: [], tail: out.slice(-4096), fb: null },
      }));
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fs.renameSync(tmp, outSnap);
      const snapBuf = fs.readFileSync(outSnap);
      const brBuf = zlib.brotliCompressSync(snapBuf, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: 6,
          [zlib.constants.BROTLI_PARAM_SIZE_HINT]: snapBuf.length,
        },
      });
      const tmpBr = `${outSnapBr}.${id}.part`;
      fs.writeFileSync(tmpBr, brBuf);
      fs.renameSync(tmpBr, outSnapBr);

      console.log(
        `[snap] OK: boot=${bootSec}s raw=${(r.raw / 1048576).toFixed(1)}MiB `
        + `gzip=${(snapBuf.length / 1048576).toFixed(1)}MiB br=${(brBuf.length / 1048576).toFixed(1)}MiB `
        + `runs=${r.runs} scanMs=${r.scanMs} packMs=${r.packMs}`
      );
      process.exit(0);
    } catch (e) {
      try { fs.closeSync(fd); } catch {}
      fs.rmSync(tmp, { force: true });
      console.error(`[snap] WRITE FAILED: ${e?.stack || e}`);
      process.exit(3);
    }
  });
}

const print = (s) => {
  out += s;
  if (out.length > 65536) out = out.slice(-32768);
  process.stdout.write(s);
  if (!promptAt && /xnu-wasm# |pid\/\d+ \[loginwindow\]|org\.xnu-wasm\.console/.test(out.slice(-512))) {
    promptAt = performance.now();
    console.log(`\n[snap] detected multi-user launchd milestone; snapshotting right away...`);
    setTimeout(triggerSnapshot, 500).unref();
  }
};

const k = await createKernel({
  kernel: xnuBytes,
  kwemu: kwemuBytes,
  smp,
  disk: hfsVolume(raw, 'os-bundle', print),
  env,
  print,
  input: () => -1,
  sleep: (ms) => {
    if (promptAt && !snapRequested && performance.now() - promptAt >= 500) {
      triggerSnapshot();
    }
    return new Promise((r) => setTimeout(r, Math.min(ms || 10, 50)));
  },
});
kRef = k;

console.log('[snap] starting 4-CPU SMP multi-user boot of work/os-bundle/...');
k.selfTest();
const result = await k.boot();
console.log(`\n[snap] k.boot() ended before snapshot: ${result}`);
process.exit(1);
