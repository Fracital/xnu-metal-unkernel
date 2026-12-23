#!/usr/bin/env node
// Native Node steering harness for macOS ARM64 + RobloxStudio in work/os-bundle/.
// Boots the real xnu.wasm kernel (1-CPU or 4-CPU SMP) with a 4 KiB COW overlay
// (read-only on disk unless --commit is passed), monitors WindowServer, launchd,
// and RobloxStudio milestones, optionally sends probe commands when a shell prompt
// is available, and captures a web-compatible XNUWSNP2 snapshot via host/snapfile.mjs.
//
// No mocks, no fake Studio, no fake window or menu.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createKernel, hfsVolume } from '../../host/kernel.mjs';
import { fastHash } from '../../host/fasthash.mjs';
import * as sf from '../../host/snapfile.mjs';
import { PromptTail } from './prompt.mjs';

const ROOT = '/home/dev/src/xnu-metal-unkernel';
const argv = process.argv.slice(2);
const hasFlag = (name) => argv.includes(name);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
};

const cpus = Number(opt('--cpus', '4'));
const dramMiB = Number(opt('--dram', process.env.XNU_DRAM_MIB || '2048'));
const timeoutSec = Number(opt('--timeout', '120'));
const bundleDir = path.resolve(opt('--bundle', path.join(ROOT, 'work/os-bundle')));
const snapOut = path.resolve(opt('--snap-out', path.join(ROOT, 'work/steer-snapshot.bin')));
const writeBr = hasFlag('--br');
const codecName = opt('--codec', 'gzip');
const hashName = opt('--hash', 'fast256');
const untilMode = opt('--until', 'studio'); // studio | windowserver | prompt | timeout
const snapOnTimeout = hasFlag('--snap-on-timeout');
const noSnap = hasFlag('--no-snap');
const useNet = hasFlag('--net');
const commitBlocks = hasFlag('--commit');
const singleUser = hasFlag('--single-user');
const probeCmds = hasFlag('--probe-cmds') || argv.includes('--probe-file');
const logPath = opt('--log', '');
const pngDir = opt('--png-dir', '');
const rssLimitMiB = Number(opt('--rss-limit-mib', '7680'));
const quietConsole = hasFlag('--quiet');
const bootArgs = opt('--boot-args', singleUser ? '-s' : (process.env.XNU_BOOTARGS ?? ''));
const studioGraceMs = Number(opt('--studio-grace-ms', '4000'));

if (pngDir) fs.mkdirSync(pngDir, { recursive: true });

function encodePngFromBgra(px, w, h, stride = w * 4) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const rowOut = y * (w * 3 + 1);
    raw[rowOut] = 0;
    for (let x = 0, i = y * stride, o = rowOut + 1; x < w; x++, i += 4, o += 3) {
      raw[o] = px[i + 2];
      raw[o + 1] = px[i + 1];
      raw[o + 2] = px[i];
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(td) >>> 0, 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 3 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
const savedPngs = [];

const manPath = path.join(bundleDir, 'manifest.json');
const chunksDir = path.join(bundleDir, 'chunks');

if (!fs.existsSync(manPath)) {
  console.error(`[steer] missing manifest: ${manPath}`);
  process.exit(1);
}

const useSmp = cpus >= 2;
const kernelPath = path.resolve(opt('--kernel', path.join(ROOT, useSmp ? 'work/build/shared/xnu.wasm' : 'work/build/xnu.wasm')));
const kwemuPath = path.resolve(opt('--kwemu', path.join(ROOT, useSmp ? 'work/build/shared/kwemu.wasm' : 'work/build/kwemu.wasm')));
const xnuCpuPath = path.resolve(opt('--kernel-cpu', path.join(ROOT, 'work/build/shared/xnu-cpu.wasm')));
const kwemuCpuPath = path.resolve(opt('--kwemu-cpu', path.join(ROOT, 'work/build/shared/kwemu-cpu.wasm')));

for (const p of useSmp ? [kernelPath, kwemuPath, xnuCpuPath, kwemuCpuPath] : [kernelPath, kwemuPath]) {
  if (!fs.existsSync(p)) {
    console.error(`[steer] missing wasm binary: ${p}`);
    process.exit(1);
  }
}

const sha16 = (u8) => crypto.createHash('sha256').update(u8).digest('hex').slice(0, 16);
const toU8 = (b) => {
  const u = new Uint8Array(b.byteLength);
  u.set(b);
  return u;
};

const codec = codecName === 'zstd'
  ? {
    name: 'zstd',
    sync: true,
    compress: (b) => toU8(zlib.zstdCompressSync(b, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } })),
    decompress: (b) => toU8(zlib.zstdDecompressSync(b)),
  }
  : {
    name: 'gzip',
    sync: true,
    compress: (b) => toU8(zlib.gzipSync(b, { level: 6 })),
    decompress: (b) => toU8(zlib.gunzipSync(b)),
  };

const hashObj = hashName === 'sha256'
  ? { name: 'sha256', create: () => crypto.createHash('sha256') }
  : { name: 'fast256', create: fastHash };

const man = JSON.parse(fs.readFileSync(manPath, 'utf8'));
const cache = new Map();
const diskStats = { reads: 0, writes: 0, chunkLoads: 0, cacheHits: 0, cacheMisses: 0, dirty4k: 0 };

function readBlock(b) {
  const h = man.blocks[b];
  if (!h) return null;
  let d = cache.get(h);
  if (d) {
    diskStats.cacheHits++;
    cache.delete(h);
    cache.set(h, d);
    return d;
  }
  diskStats.cacheMisses++;
  d = zlib.brotliDecompressSync(fs.readFileSync(path.join(chunksDir, `${h}.bin.br`)));
  diskStats.chunkLoads++;
  cache.set(h, d);
  if (cache.size > 256) cache.delete(cache.keys().next().value);
  return d;
}

const over = new Map(); // 4 KiB block index -> Uint8Array(4096)
const raw = {
  size: man.virtualSize,
  ro: false,
  read(u8, pos) {
    diskStats.reads++;
    u8.fill(0);
    const end = pos + u8.length;
    const cs = man.chunkSize;
    for (let b = Math.floor(pos / cs); b * cs < end && b < man.blocks.length; b++) {
      const d = readBlock(b);
      if (!d) continue;
      const bs = b * cs;
      const s = Math.max(pos, bs);
      const e = Math.min(end, bs + d.length);
      u8.set(d.subarray(s - bs, e - bs), s - pos);
    }
    const b0 = Math.floor(pos / 4096);
    const b1 = Math.floor((end - 1) / 4096);
    for (let blk = b0; blk <= b1; blk++) {
      const o = over.get(blk);
      if (!o) continue;
      const os = blk * 4096;
      const s = Math.max(pos, os);
      const e = Math.min(end, os + 4096);
      u8.set(o.subarray(s - os, e - os), s - pos);
    }
    return u8.length;
  },
  write(u8, pos) {
    diskStats.writes++;
    const end = pos + u8.length;
    const b0 = Math.floor(pos / 4096);
    const b1 = Math.floor((end - 1) / 4096);
    for (let blk = b0; blk <= b1; blk++) {
      let o = over.get(blk);
      if (!o) {
        o = new Uint8Array(4096);
        raw.read(o, blk * 4096);
        over.set(blk, o);
        diskStats.dirty4k = over.size;
      }
      const os = blk * 4096;
      const s = Math.max(pos, os);
      const e = Math.min(end, os + 4096);
      o.set(u8.subarray(s - pos, e - pos), s - os);
    }
    return u8.length;
  },
};

function fsyncFileWrite(filePath, data) {
  const fd = fs.openSync(filePath, 'w');
  try {
    let at = 0;
    while (at < data.length) at += fs.writeSync(fd, data, at, data.length - at);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function fsyncDir(dirPath) {
  const fd = fs.openSync(dirPath, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function verifyChunkHash(hash) {
  const p = path.join(chunksDir, `${hash}.bin.br`);
  const br = fs.readFileSync(p);
  const rawBuf = zlib.brotliDecompressSync(br);
  const actual = crypto.createHash('sha256').update(rawBuf).digest('hex');
  if (actual !== hash) {
    throw new Error(`chunk checksum mismatch for ${hash}: got ${actual}`);
  }
}

function commitDirtyBlocks() {
  if (!commitBlocks) {
    const manifestBytes = fs.readFileSync(manPath);
    return { committed: false, updated: 0, dirtyTotal: over.size, manifestSha: sha16(manifestBytes), verifiedChunks: 0, verifiedSample: 0 };
  }
  const cs = man.chunkSize;
  const dirtyBlocks = new Set();
  for (const blk of over.keys()) dirtyBlocks.add(Math.floor((blk * 4096) / cs));
  let updated = 0;
  const updatedHashes = [];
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
      fsyncFileWrite(tmp, br);
      fs.renameSync(tmp, outFile);
    }
    man.blocks[b] = hash;
    updatedHashes.push(hash);
    updated++;
  }
  let manifestBytes;
  if (updated > 0) {
    fsyncDir(chunksDir);
    man.uniqueChunks = new Set(man.blocks.filter(Boolean)).size;
    manifestBytes = Buffer.from(JSON.stringify(man));
    const tmpMan = `${manPath}.tmp.${process.pid}`;
    fsyncFileWrite(tmpMan, manifestBytes);
    fs.renameSync(tmpMan, manPath);
    fsyncDir(bundleDir);
  } else {
    manifestBytes = fs.readFileSync(manPath);
  }
  // Re-read manifest and verify every updated chunk plus a sample of existing chunks.
  const reloadedBytes = fs.readFileSync(manPath);
  const reloaded = JSON.parse(reloadedBytes.toString('utf8'));
  const verifiedSet = new Set();
  for (const h of updatedHashes) {
    if (verifiedSet.has(h)) continue;
    verifyChunkHash(h);
    verifiedSet.add(h);
  }
  const sampleHashes = [];
  const step = Math.max(1, Math.floor(reloaded.blocks.length / 8));
  for (let i = 0; i < reloaded.blocks.length && sampleHashes.length < 8; i += step) {
    const h = reloaded.blocks[i];
    if (h && !verifiedSet.has(h)) {
      verifyChunkHash(h);
      verifiedSet.add(h);
      sampleHashes.push(h);
    }
  }
  return {
    committed: true,
    updated,
    dirtyTotal: dirtyBlocks.size,
    manifestSha: sha16(reloadedBytes),
    verifiedChunks: updatedHashes.length,
    verifiedSample: sampleHashes.length,
  };
}

const xnuBytes = fs.readFileSync(kernelPath);
const kwemuBytes = fs.readFileSync(kwemuPath);
const xnuCpuBytes = useSmp ? fs.readFileSync(xnuCpuPath) : null;
const kwemuCpuBytes = useSmp ? fs.readFileSync(kwemuCpuPath) : null;

const env = {
  XNU_DRAM_MIB: String(dramMiB),
  XNU_YIELD: '1',
  XNU_TIMEOUT: String(timeoutSec + 30),
};
if (bootArgs) env.XNU_BOOTARGS = bootArgs;

const smp = useSmp
  ? {
    cpu: 0,
    ncpus: cpus,
    others: {
      kernel: xnuCpuBytes,
      kwemu: kwemuCpuBytes,
      env: { ...env },
    },
  }
  : null;

const stamp = {
  kind: 'server',
  cpus: useSmp ? cpus : 0,
  smpBuild: useSmp ? `${sha16(xnuCpuBytes)}+${sha16(kwemuCpuBytes)}` : null,
  kernel: sha16(xnuBytes),
  kwemu: sha16(kwemuBytes),
  dramMib: String(dramMiB),
  gpu: null,
  mode: singleUser ? 'single' : 'multi',
};

const t0 = performance.now();
let peakRssBytes = process.memoryUsage().rss;
let rssAborted = false;
const sampleRss = () => {
  const r = process.memoryUsage().rss;
  if (r > peakRssBytes) peakRssBytes = r;
  if (!rssAborted && r > rssLimitMiB * 1048576) {
    rssAborted = true;
    console.error(`\n[steer] RSS LIMIT EXCEEDED: ${(r / 1048576).toFixed(1)} MiB > ${rssLimitMiB} MiB`);
    process.exit(4);
  }
};
const rssTimer = setInterval(sampleRss, 500);
rssTimer.unref();

const logStream = logPath ? fs.createWriteStream(logPath, { flags: 'w' }) : null;
const milestones = {};
const mark = (name, extra = '') => {
  if (!milestones[name]) {
    milestones[name] = { sec: Number(((performance.now() - t0) / 1000).toFixed(2)), extra };
    console.error(`\n[steer] milestone ${name} @ ${milestones[name].sec}s${extra ? ` (${extra})` : ''}`);
  }
};

let out = '';
let studioLines = [];
let scanTail = '';
const pt = new PromptTail();
const inQueue = [];
const probeFile = opt('--probe-file', '');
const probeQueue = probeFile
  ? [...fs.readFileSync(probeFile, 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#')), 'echo __STEER_PROBES_DONE__']
  : probeCmds
  ? [
    'id; uname -a',
    'ls -la /Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio /Library/LaunchAgents/org.xnu-wasm.roblox-studio.plist /usr/local/bin/launch-roblox-studio.sh 2>&1',
    'ps -ax -o pid,ppid,stat,comm 2>&1 | grep -iE "PID|WindowServer|loginwindow|Roblox|launchd" | head -n 40',
    'ls -la /tmp/roblox-studio.log 2>&1 && tail -n 80 /tmp/roblox-studio.log 2>&1',
    'echo __STEER_PROBES_DONE__',
  ]
  : [];
let probesDone = !probeCmds;
let snapRequested = false;
let snapResult = null;
let kRef = null;
let snapReason = '';
let fbArgs = null;
let lastFb = null;
let lastFbSource = null;
let lastFbAt = 0;   // performance.now() of lastFb, to say how stale a snapshot's fb is

function shouldSnapshotNow() {
  if (snapRequested) return false;
  if (untilMode === 'prompt') return Boolean(milestones.prompt) && probesDone;
  if (untilMode === 'windowserver') return Boolean(milestones.windowserver);
  if (untilMode === 'studio') {
    if (milestones.studio_menu) return true;
    if (milestones.studio_launching && performance.now() - milestones.studio_launching.sec * 1000 - t0 >= studioGraceMs) return true;
    if (milestones.studio_exited) return true;
    return false;
  }
  return false;
}

function triggerSnapshot(reason) {
  if (snapRequested || !kRef) return;
  if (noSnap) {
    snapRequested = true;
    snapReason = `${reason}:no-snap`;
    const diskRes = commitDirtyBlocks();
    snapResult = { ok: true, skipped: true, reason, disk: diskRes };
    console.error(`\n[steer] skipping snapshot (--no-snap, ${reason}) @ ${((performance.now() - t0) / 1000).toFixed(2)}s, peakRss=${(peakRssBytes / 1048576).toFixed(1)} MiB`);
    finish(0);
    return;
  }
  snapRequested = true;
  snapReason = reason;
  sampleRss();
  const elapsed = ((performance.now() - t0) / 1000).toFixed(2);
  console.error(`\n[steer] requesting snapshot (${reason}) @ ${elapsed}s, peakRss=${(peakRssBytes / 1048576).toFixed(1)} MiB...`);
  kRef.requestSnapshot(async (state) => {
    sampleRss();
    if (state.refused) {
      console.error(`[steer] snapshot REFUSED: ${state.refused}`);
      snapResult = { ok: false, refused: state.refused };
      finish(2);
      return;
    }
    const diskRes = commitDirtyBlocks();
    const id = crypto.randomBytes(6).toString('hex');
    const tmp = `${snapOut}.${id}.part`;
    const fd = fs.openSync(tmp, 'w');
    try {
      const snapState = lastFb ? { ...state, fb: lastFb } : state;
      // what the fb in this file is, said in its metadata: the host GPU may be gone (its last read-back is then all there is), and an fb that is
      // missing or all black is never left to look like a screen
      const fbNote = (() => {
        const px = snapState.fb?.pixels;
        const black = !px?.byteLength || !px.some((v, i) => (i & 3) !== 3 && v !== 0);
        const gpuLost = state.gpuLost || (gpu?.stats.gpuUnavailable ? 'unavailable' : null) || (gpu?.stats.deviceLost ? 'lost' : null);
        return { fbStale: !!gpuLost && lastFbSource === 'gpu', fbAgeMs: lastFb ? Math.round(performance.now() - lastFbAt) : null,
          fbEmpty: !px?.byteLength, fbBlack: black, gpuStateLost: state.gpuLost ?? null, gpuLostNow: gpuLost };
      })();
      if (fbNote.fbEmpty || fbNote.fbBlack || fbNote.fbStale || fbNote.gpuStateLost) console.error(`[steer] snapshot fb note: ${JSON.stringify(fbNote)}`);
      const r = await sf.drive(sf.writeSnapshot(snapState, {
        codec,
        hash: hashObj,
        out: (b) => {
          for (let at = 0; at < b.length;) at += fs.writeSync(fd, b, at, b.length - at);
        },
        id,
        stamp,
        disk: { mode: 'baked', manifestSha: diskRes.manifestSha },
        extra: { flows: [], tail: out.slice(-4096), fb: fbArgs, fbSource: lastFbSource, ...fbNote, steerReason: reason },
      }));
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fs.renameSync(tmp, snapOut);
      const st = fs.statSync(snapOut);
      let brBytes = null;
      if (writeBr) {
        const snapBuf = fs.readFileSync(snapOut);
        const brBuf = zlib.brotliCompressSync(snapBuf, {
          params: {
            [zlib.constants.BROTLI_PARAM_QUALITY]: 6,
            [zlib.constants.BROTLI_PARAM_SIZE_HINT]: snapBuf.length,
          },
        });
        const tmpBr = `${snapOut}.br.${id}.part`;
        fs.writeFileSync(tmpBr, brBuf);
        fs.renameSync(tmpBr, `${snapOut}.br`);
        brBytes = brBuf.length;
      }
      sampleRss();
      snapResult = {
        ok: true,
        path: snapOut,
        id,
        bytes: st.size,
        brBytes,
        raw: r.raw,
        packed: r.packed,
        runs: r.runs,
        scanMs: r.scanMs,
        packMs: r.packMs,
        codec: codec.name,
        hash: hashObj.name,
        fb: r.fb || null,
        fbSource: lastFbSource,
        fbSha256: lastFb ? crypto.createHash('sha256').update(lastFb.pixels).digest('hex') : null,
        disk: diskRes,
        reason,
        ...fbNote,
      };
      console.error(`[steer] snapshot OK: ${JSON.stringify(snapResult)}`);
      finish(0);
    } catch (e) {
      try { fs.closeSync(fd); } catch {}
      fs.rmSync(tmp, { force: true });
      console.error(`[steer] snapshot WRITE FAILED: ${e?.stack || e}`);
      snapResult = { ok: false, error: String(e?.message || e) };
      finish(3);
    }
  });
}

let finishing = false;
function finish(code) {
  if (finishing) return;
  finishing = true;
  clearInterval(rssTimer);
  sampleRss();
  const summary = {
    exitCode: code,
    elapsedSec: Number(((performance.now() - t0) / 1000).toFixed(2)),
    cpus,
    dramMiB,
    mode: singleUser ? 'single' : 'multi',
    net: useNet ? (net?.stats ?? null) : null,
    peakRssMiB: Number((peakRssBytes / 1048576).toFixed(1)),
    diskStats,
    milestones,
    gpuPixelFrames,
    gpuFrames: gpu ? gpu.frameRate() : null,
    savedPngs,
    studioLines: studioLines.slice(-40),
    snapReason,
    snapshot: snapResult,
  };
  console.log(`\n__STEER_SUMMARY__ ${JSON.stringify(summary)}`);
  if (logStream) logStream.end(() => process.exit(code));
  else process.exit(code);
}

const print = (s) => {
  if (logStream) logStream.write(s);
  if (!quietConsole) process.stdout.write(s);
  out += s;
  if (out.length > 131072) out = out.slice(-65536);
  scanTail = (scanTail + s).slice(-2048);
  pt.push(s);

  for (const line of s.split(/\r?\n/)) {
    if (/roblox|studio|kiosk|windowserver|loginwindow|dyld|abort|segfault|killed|exited/i.test(line)) {
      const trimmed = line.trim();
      if (trimmed) {
        studioLines.push(trimmed.slice(0, 240));
        if (studioLines.length > 200) studioLines.shift();
      }
    }
  }

  if (!milestones.bsd_boot && /BSD root:|mounted root|root filesystem/i.test(scanTail)) mark('bsd_boot');
  if (!milestones.launchd && /launchd\[1\]|org\.xnu-wasm\.console/i.test(scanTail)) mark('launchd');
  if (!milestones.windowserver && /pid\/\d+ \[WindowServer\]|WindowServer\[\d+\]|\[display\]/i.test(scanTail)) mark('windowserver');
  if (!milestones.loginwindow && /pid\/\d+ \[loginwindow\]|loginwindow\[\d+\]/i.test(scanTail)) mark('loginwindow');
  if (!milestones.prompt && /(?:xnu-wasm# |root# |I have no name!# )$/.test(out.slice(-64))) mark('prompt');
  if (!milestones.studio_launching && /\[kiosk\] STUDIO_LAUNCHING/.test(scanTail)) mark('studio_launching');
  if (!milestones.studio_exited && /RobloxStudio.*(?:exited|abort|terminated|killed|dyld:|Library not loaded)/i.test(scanTail)) mark('studio_exited');
  if (!milestones.studio_menu && /StudioMainWindow|WelcomeScreen|QMainWindow.*shown|STUDIO_READY/i.test(scanTail)) mark('studio_menu');
  if (probeCmds && !probesDone && scanTail.includes('__STEER_PROBES_DONE__')) {
    probesDone = true;
    mark('probes_done');
  }
};

const input = () => {
  if (!snapRequested && !finishing) {
    if (shouldSnapshotNow()) {
      triggerSnapshot(`milestone:${untilMode}`);
    } else if (performance.now() >= deadline) {
      if (snapOnTimeout) {
        triggerSnapshot('timeout');
      } else {
        console.error(`\n[steer] timeout reached @ ${timeoutSec}s without milestone=${untilMode}`);
        finish(1);
      }
    }
  }
  if (inQueue.length) return inQueue.shift();
  if (probeQueue.length && pt.has()) {
    const cmd = probeQueue.shift();
    pt.reset();
    for (const ch of Buffer.from(`${cmd}\n`, 'utf8')) inQueue.push(ch);
    return inQueue.shift();
  }
  return -1;
};

const deadline = t0 + timeoutSec * 1000;

// The host GPU for the guest's Metal (port/iokit-wasm/XNUWasmGPU.cpp publishes XNUWasmGPU only when the
// host supplies one, host/kernel.mjs gpu_present). Without it XnuCpuMetal fails with
// "no XNUWasmGPU service (host GPU)" and WindowServer aborts (WSSystemCanCompositeWithMetal), which is the
// WindowServer crash loop. Dawn's `webgpu` package (XNU_WEBGPU_PKG, default work/gpu-node/node_modules) and
// the AIR->WGSL translator (XNU_AIRWGSL) are what tools/xnu-node/run.mjs uses for XNU_GPU=1; --no-gpu skips it.
let gpu = null;
let kMem = null;
let gpuPixelFrames = 0;
if (!hasFlag('--no-gpu')) {
  const { createRequire } = await import('node:module');
  const pkg = process.env.XNU_WEBGPU_PKG ?? path.join(ROOT, 'work/gpu-node/node_modules/');
  const { create, globals } = createRequire(pkg.replace(/\/?$/, '/'))('webgpu');
  Object.assign(globalThis, globals);
  const awPath = process.env.XNU_AIRWGSL ?? path.join(ROOT, 'work/m2w/target-js/wasm32-unknown-unknown/release/airwgsl_js.wasm');
  const { createGpu, nodeShaderCache } = await import('../../host/gpu.mjs');
  const cacheDir = process.env.XNU_GPU_CACHE ?? path.join(ROOT, 'work/gpu-cache');
  gpu = await createGpu({
    gpu: create([]),
    memory: () => kMem.buffer,
    airwgsl: fs.existsSync(awPath) ? fs.readFileSync(awPath) : null,
    log: (m) => print(`${m}\n`),
    env,
    onPixels: (bgra, w, h) => {
      gpuPixelFrames++;
      const stride = w * 4;
      const rawLen = h * stride;
      if (bgra && bgra.byteLength >= rawLen) {
        const copy = new Uint8Array(rawLen);
        copy.set(bgra.subarray(0, rawLen));
        lastFb = { format: 'bgra8', width: w, height: h, stride, pixels: copy };
        lastFbSource = 'gpu';
        lastFbAt = performance.now();
      }
      if (!milestones.gpu_first) mark('gpu_first', `${w}x${h}`);
      if (pngDir && (gpuPixelFrames <= 3 || gpuPixelFrames % 10 === 0)) {
        const fname = `gpu-${String(gpuPixelFrames).padStart(4, '0')}-${w}x${h}.png`;
        const fpath = path.join(pngDir, fname);
        try {
          fs.writeFileSync(fpath, encodePngFromBgra(bgra, w, h, stride));
          savedPngs.push({ path: fpath, w, h, frame: gpuPixelFrames, sec: Number(((performance.now() - t0) / 1000).toFixed(2)) });
        } catch {}
      }
    },
    pixelsMs: Number(process.env.XNU_FB_MS ?? 1000),
    cache: cacheDir !== '0' ? nodeShaderCache(fs, cacheDir) : null,
  });
}
let net = null;
if (useNet) {
  const vendor = new URL('../../work/vendor/', import.meta.url);
  const { NetStack } = await import(new URL('net.mjs', vendor));
  const { directBackend } = await import(new URL('net-node.mjs', vendor));
  net = new NetStack({ backend: directBackend(), hostLoopback: true, log: (m) => print(`${m}\n`) });
  process.on('exit', () => console.error(`[steer] net: ${JSON.stringify(net.stats)}`));
}
const k = await createKernel({
  gpu,
  net,
  kernel: xnuBytes,
  kwemu: kwemuBytes,
  smp,
  disk: hfsVolume(raw, 'os-bundle', print),
  env,
  print,
  input,
  fb: (at, w, h, stride) => {
    // host/kernel.mjs passes a Uint8Array view here, not the numeric linear-memory
    // offset that web/worker.mjs stores in extra.fb ([at, w, h, stride]).
    // Copy the pixels once for the binary fb snapshot part; never serialize a Uint8Array into JSON extra.fb.
    fbArgs = typeof at === 'number' ? [at, w, h, stride] : null;
    if (lastFbSource !== 'gpu' && at instanceof Uint8Array && w > 0 && h > 0 && stride >= w * 4) {
      const rawLen = h * stride;
      if (at.byteLength >= rawLen) {
        const copy = new Uint8Array(rawLen);
        copy.set(at.subarray(0, rawLen));
        lastFb = { format: 'bgra8', width: w, height: h, stride, pixels: copy };
        lastFbSource = 'fb';
        lastFbAt = performance.now();
      }
    }
    if (!milestones.fb_first) mark('fb_first', `${w}x${h}`);
  },
  sleep: (ms) => {
    sampleRss();
    if (shouldSnapshotNow()) {
      triggerSnapshot(`milestone:${untilMode}`);
    } else if (!snapRequested && !finishing && performance.now() >= deadline) {
      if (snapOnTimeout) {
        triggerSnapshot('timeout');
      } else {
        console.error(`\n[steer] timeout reached @ ${timeoutSec}s without milestone=${untilMode}`);
        finish(1);
      }
    }
    return new Promise((r) => setTimeout(r, Math.min(ms || 10, 50)));
  },
});
kRef = k;
kMem = k.memory;

console.error(`[steer] booting cpus=${cpus} dram=${dramMiB}MiB mode=${singleUser ? 'single' : 'multi'} codec=${codec.name} hash=${hashObj.name} until=${untilMode} timeout=${timeoutSec}s`);
k.selfTest();
const result = await k.boot();
if (!snapRequested) {
  console.error(`\n[steer] k.boot() ended before snapshot: ${result}`);
  finish(1);
}
