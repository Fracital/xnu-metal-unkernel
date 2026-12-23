#!/usr/bin/env node
// Real native-Node verification of Studio UI chrome protection and game-window
// plane composition against the real xnu.wasm kernel and work/os-bundle/.
// Uses a pure in-memory 4 KiB COW overlay (never modifies work/os-bundle/).
//
// Captures two real PNGs:
//   1. 01-guest-layer0.png         - real Layer 0 framebuffer from XNUWasmDisplay.cpp
//   2. 02-composed-studio-layout.png - Layer 0 + full-display Layer 2 game plane + Layer 1 cursor
//                                      composited through host/planes.mjs (studioLayout: true)
// and proves 0 pixels changed across all Studio chrome bands (menu bar, ribbon, right dock,
// left gutter, bottom status bar) while the game plane renders inside the safe viewport and
// the hardware cursor stays on top.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createKernel, hfsVolume } from '../../host/kernel.mjs';
import { Planes, PLANE_BYTES } from '../../host/planes.mjs';
import { computeStudioSafeViewport } from '../../host/studio-layout.mjs';
import { decodePng } from '../../tests/desktop/pix.mjs';

const ROOT = '/home/dev/src/xnu-metal-unkernel';
const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
};

const bundleDir = path.resolve(opt('--bundle', path.join(ROOT, 'work/os-bundle')));
const kernelPath = path.resolve(opt('--kernel', path.join(ROOT, 'work/build/xnu.wasm')));
const kwemuPath = path.resolve(opt('--kwemu', path.join(ROOT, 'work/build/kwemu.wasm')));
const outDir = path.resolve(opt('--out', '/tmp/studio-layout-verify'));
const timeoutSec = Number(opt('--timeout', '30'));
const dramMiB = Number(opt('--dram', '2048'));

fs.mkdirSync(outDir, { recursive: true });

function encodePngFromBgra(px, w, h, stride) {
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

function makePlaneDesc({ layer, flags, surface, seed, w, h, src, dst, hot, display }) {
  const b = new ArrayBuffer(PLANE_BYTES);
  const v = new DataView(b);
  [layer, flags, surface, seed, w, h, w * 4, 0x42475241, ...src, ...dst, ...hot, ...display].forEach((x, i) => v.setInt32(i * 4, x | 0, true));
  return new Uint8Array(b);
}

const manPath = path.join(bundleDir, 'manifest.json');
const chunksDir = path.join(bundleDir, 'chunks');
const man = JSON.parse(fs.readFileSync(manPath, 'utf8'));
const chunkCache = new Map();
function readChunk(b) {
  const h = man.blocks[b];
  if (!h) return null;
  let d = chunkCache.get(h);
  if (!d) {
    d = zlib.brotliDecompressSync(fs.readFileSync(path.join(chunksDir, `${h}.bin.br`)));
    chunkCache.set(h, d);
    if (chunkCache.size > 128) chunkCache.delete(chunkCache.keys().next().value);
  }
  return d;
}

const over = new Map();
const rawDisk = {
  size: man.virtualSize,
  ro: false,
  read(u8, pos) {
    u8.fill(0);
    const end = pos + u8.length;
    const cs = man.chunkSize;
    for (let b = Math.floor(pos / cs); b * cs < end && b < man.blocks.length; b++) {
      const d = readChunk(b);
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
    const end = pos + u8.length;
    const b0 = Math.floor(pos / 4096);
    const b1 = Math.floor((end - 1) / 4096);
    for (let blk = b0; blk <= b1; blk++) {
      let o = over.get(blk);
      if (!o) {
        o = new Uint8Array(4096);
        rawDisk.read(o, blk * 4096);
        over.set(blk, o);
      }
      const os = blk * 4096;
      const s = Math.max(pos, os);
      const e = Math.min(end, os + 4096);
      o.set(u8.subarray(s - pos, e - pos), s - os);
    }
    return u8.length;
  },
};

let peakRssBytes = process.memoryUsage().rss;
const sampleRss = () => {
  const r = process.memoryUsage().rss;
  if (r > peakRssBytes) peakRssBytes = r;
};

let layer0Frame = null;
let displayLogLine = '';
let stopRequested = false;
const planes = new Planes({ studioLayout: true, log: () => {} });

const print = (s) => {
  sampleRss();
  for (const line of s.split('\n')) {
    if (line.includes('xnu-wasm: display')) displayLogLine = line.trim();
  }
  if (layer0Frame && displayLogLine) stopRequested = true;
};

const fb = (px, w, h, stride) => {
  sampleRss();
  if (!layer0Frame) {
    layer0Frame = { px: px.slice(), w, h, stride };
  }
};

const deadline = Date.now() + timeoutSec * 1000;
const sleepWord = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms) => {
  sampleRss();
  if (stopRequested || Date.now() >= deadline) throw new Error('LAYOUT_VERIFY_STOP');
  if (ms > 0) Atomics.wait(sleepWord, 0, 0, Math.min(ms, 20));
};

const t0 = Date.now();
const k = await createKernel({
  kernel: fs.readFileSync(kernelPath),
  kwemu: fs.readFileSync(kwemuPath),
  disk: hfsVolume(rawDisk, path.basename(bundleDir), print),
  env: {
    XNU_BOOTARGS: '-s',
    XNU_DRAM_MIB: String(dramMiB),
    XNU_TIMEOUT: String(timeoutSec + 10),
  },
  print,
  input: () => -1,
  fb,
  planes,
  sleep,
});

try {
  await k.boot();
} catch (e) {
  if (!String(e?.message || e).includes('LAYOUT_VERIFY_STOP')) throw e;
}
sampleRss();

if (!layer0Frame) {
  console.error('[verify-layout] FAILED: no Layer 0 framebuffer received from XNUWasmDisplay');
  process.exit(1);
}

const { w: W, h: H, stride } = layer0Frame;
const png1Path = path.join(outDir, '01-guest-layer0.png');
const png1 = encodePngFromBgra(layer0Frame.px, W, H, stride);
fs.writeFileSync(png1Path, png1);

// Submit a full-display Layer 2 game surface [0, 0, W, H] and a Layer 1 hardware cursor
// through host/planes.mjs with studioLayout: true.
const gameW = 128, gameH = 96;
const gamePx = new Uint8Array(gameW * gameH * 4);
for (let y = 0; y < gameH; y++) {
  for (let x = 0; x < gameW; x++) {
    const o = (y * gameW + x) * 4;
    gamePx[o] = 0x24;       // B
    gamePx[o + 1] = 0xa8;   // G
    gamePx[o + 2] = 0x18;   // R
    gamePx[o + 3] = 0xff;   // A
  }
}
const gameDesc = makePlaneDesc({
  layer: 2, flags: 1, surface: 42, seed: 1,
  w: gameW, h: gameH, src: [0, 0, gameW, gameH], dst: [0, 0, W, H], hot: [0, 0], display: [W, H],
});
planes.set((n) => gameDesc.subarray(0, n), (n) => gamePx.subarray(0, n));

const curW = 16, curH = 16;
const curPx = new Uint8Array(curW * curH * 4);
for (let i = 0; i < curPx.length; i += 4) {
  curPx[i] = 0x10; curPx[i + 1] = 0x10; curPx[i + 2] = 0xf0; curPx[i + 3] = 0xff;
}
const curDesc = makePlaneDesc({
  layer: 1, flags: 3, surface: 43, seed: 1,
  w: curW, h: curH, src: [0, 0, curW, curH], dst: [240, 320, curW, curH], hot: [2, 2], display: [W, H],
});
planes.set((n) => curDesc.subarray(0, n), (n) => curPx.subarray(0, n));

const composed = planes.compose(layer0Frame.px.slice(), W, H, stride);
const png2Path = path.join(outDir, '02-composed-studio-layout.png');
const png2 = encodePngFromBgra(composed, W, H, stride);
fs.writeFileSync(png2Path, png2);

const d1 = decodePng(png1);
const d2 = decodePng(png2);
const safeViewport = computeStudioSafeViewport(W, H);
const [vx, vy, vw, vh] = safeViewport;

const countDiffs = (x0, y0, x1, y1) => {
  let diff = 0, total = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      total++;
      const o = (y * W + x) * 4;
      if (d1.d[o] !== d2.d[o] || d1.d[o + 1] !== d2.d[o + 1] || d1.d[o + 2] !== d2.d[o + 2]) diff++;
    }
  }
  return { diff, total };
};

const regions = {
  menuBar: countDiffs(0, 0, W, 24),
  ribbon: countDiffs(0, 24, W, vy),
  rightDock: countDiffs(vx + vw, 0, W, H),
  leftGutter: countDiffs(0, 0, vx, H),
  bottomStatusBar: countDiffs(0, vy + vh, W, H),
  safeViewport: countDiffs(vx, vy, vx + vw, vy + vh),
};

const cursorSampleOff = (324 * W + 244) * 4;
const cursorSampleRgb = [d2.d[cursorSampleOff], d2.d[cursorSampleOff + 1], d2.d[cursorSampleOff + 2]];

sampleRss();
const report = {
  ok: regions.menuBar.diff === 0 && regions.ribbon.diff === 0 && regions.rightDock.diff === 0 &&
    regions.leftGutter.diff === 0 && regions.bottomStatusBar.diff === 0 && regions.safeViewport.diff > 0 &&
    cursorSampleRgb[0] === 0xf0 && cursorSampleRgb[1] === 0x10 && cursorSampleRgb[2] === 0x10,
  elapsedMs: Date.now() - t0,
  peakRssMiB: Number((peakRssBytes / 1048576).toFixed(1)),
  displayLogLine,
  frameDimensions: `${W}x${H}`,
  safeViewport,
  layer2OriginalDst: planes.planes[2].originalDst,
  layer2ConstrainedDst: planes.planes[2].dst,
  visibleLayerOrder: planes.visible().map((p) => p.layer),
  planesStats: planes.stats,
  pngs: {
    layer0: { path: png1Path, bytes: png1.length, dims: `${d1.w}x${d1.h}` },
    composed: { path: png2Path, bytes: png2.length, dims: `${d2.w}x${d2.h}` },
  },
  chromeDiffs: regions,
  cursorSampleRgbAt244x324: cursorSampleRgb,
};

console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);
