#!/usr/bin/env node
// Real native-Node verification of XNU-WASM display framebuffer capture,
// pixel-parity geometry, and HID freecam event delivery against work/os-bundle/.
// Uses a pure in-memory 4 KiB COW overlay so work/os-bundle/ is never modified.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createKernel, hfsVolume } from '../../host/kernel.mjs';
import { Planes } from '../../host/planes.mjs';
import { computePixelParityLayout } from '../../web/display-parity.mjs';
import { createStudioFreecam } from '../../web/studio-freecam.mjs';
import { decodePng } from '../../tests/desktop/pix.mjs';

const ROOT = '/home/dev/src/xnu-metal-unkernel';
const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
};
const hasFlag = (name) => argv.includes(name);

const bundleDir = path.resolve(opt('--bundle', path.join(ROOT, 'work/os-bundle')));
const kernelPath = path.resolve(opt('--kernel', path.join(ROOT, 'work/build/xnu.wasm')));
const kwemuPath = path.resolve(opt('--kwemu', path.join(ROOT, 'work/build/kwemu.wasm')));
const outDir = path.resolve(opt('--out', '/tmp/studio-parity-verify'));
const fbMode = opt('--fb', ''); // e.g. '1280x800'
const multiUser = hasFlag('--multiuser');
const timeoutSec = Number(opt('--timeout', multiUser ? '90' : '35'));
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

const capturedFrames = [];
let guestDisplay = { width: 1024, height: 768 };
const planes = new Planes({ log: () => {} });

// Queue real HID freecam events via createStudioFreecam to verify XNUWasmHIDDevice delivery
const hidQueue = [];
let hidPolls = 0;
let hidDelivered = 0;
const freecam = createStudioFreecam({
  sendEvent: (type, mods, code, x, y) => hidQueue.push([type, mods, code, x, y]),
  getDisplaySize: () => guestDisplay,
});
freecam.activate('guest-hid');
freecam.handleKeyDown('KeyW', 0, false);
freecam.handleMouseDelta(120, -40);
freecam.handleMouseDelta(420, 0); // exercise edge-warp re-center
freecam.handleKeyUp('KeyW', 0);
freecam.deactivate();
const freecamSummary = { queuedRecords: hidQueue.length, stateAfterDeactivate: freecam.getState() };

const events = (u8, max) => {
  hidPolls++;
  if (!hidQueue.length) return 0;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let n = 0;
  for (; n < max && hidQueue.length; n++) {
    const [type, mods, code, x, y] = hidQueue.shift();
    dv.setUint8(n * 16, type);
    dv.setUint8(n * 16 + 1, mods);
    dv.setUint16(n * 16 + 2, code, true);
    dv.setInt32(n * 16 + 4, x | 0, true);
    dv.setInt32(n * 16 + 8, y | 0, true);
    dv.setInt32(n * 16 + 12, 0, true);
    hidDelivered++;
  }
  return n;
};

let peakRssBytes = process.memoryUsage().rss;
const sampleRss = () => {
  const r = process.memoryUsage().rss;
  if (r > peakRssBytes) peakRssBytes = r;
};

let consoleTail = '';
let displayLogLine = '';
let hidLogLine = '';
let stopRequested = false;
let stopReason = '';
let promptSeen = false;

const print = (s) => {
  sampleRss();
  consoleTail = (consoleTail + s).slice(-32768);
  for (const line of s.split('\n')) {
    if (line.includes('xnu-wasm: display')) displayLogLine = line.trim();
    if (line.includes('xnu-wasm: HID:')) hidLogLine = line.trim();
  }
  if (!multiUser && /(?:(?:root|I have no name!)# |xnu-wasm# )$/.test(consoleTail.slice(-128))) {
    promptSeen = true;
    if (capturedFrames.length >= 1 && hidDelivered === freecamSummary.queuedRecords) {
      stopRequested = true;
      stopReason = 'frame_and_hid_verified';
    }
  }
};

const fb = (px, w, h, stride) => {
  sampleRss();
  guestDisplay = { width: w, height: h };
  const idx = capturedFrames.length + 1;
  const tag = fbMode ? fbMode : 'default';
  const file = path.join(outDir, `frame-${tag}-${String(idx).padStart(3, '0')}.png`);
  const png = encodePngFromBgra(px, w, h, stride);
  fs.writeFileSync(file, png);
  const decoded = decodePng(png);
  capturedFrames.push({
    index: idx,
    file,
    guestW: w,
    guestH: h,
    stride,
    pngBytes: png.length,
    decodedW: decoded.w,
    decodedH: decoded.h,
  });
};

const bootArgsParts = [];
if (!multiUser) bootArgsParts.push('-s');
if (fbMode) bootArgsParts.push(`wasm_fb=${fbMode}`);
const bootArgs = bootArgsParts.join(' ');

const deadline = Date.now() + timeoutSec * 1000;
const sleepWord = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms) => {
  sampleRss();
  if (stopRequested) throw new Error('VERIFY_STOP');
  if (Date.now() >= deadline) {
    stopRequested = true;
    stopReason = `timeout_${timeoutSec}s`;
    throw new Error('VERIFY_STOP');
  }
  if (ms > 0) Atomics.wait(sleepWord, 0, 0, Math.min(ms, 20));
};

const t0 = Date.now();
const k = await createKernel({
  kernel: fs.readFileSync(kernelPath),
  kwemu: fs.readFileSync(kwemuPath),
  disk: hfsVolume(rawDisk, path.basename(bundleDir), print),
  env: {
    XNU_BOOTARGS: bootArgs,
    XNU_DRAM_MIB: String(dramMiB),
    XNU_TIMEOUT: String(timeoutSec + 10),
  },
  print,
  input: () => -1,
  fb,
  planes,
  events,
  sleep,
});

let bootError = null;
try {
  await k.boot();
} catch (e) {
  const msg = String(e?.message || e);
  if (!msg.includes('VERIFY_STOP')) bootError = msg;
}
sampleRss();

const paritySamples = capturedFrames.length
  ? [
      { label: '1920x1080@1x windowed', ...computePixelParityLayout({ guestW: guestDisplay.width, guestH: guestDisplay.height, viewportCssW: 1920, viewportCssH: 1080, dpr: 1, fullscreen: false }) },
      { label: '1440x900@2x Retina', ...computePixelParityLayout({ guestW: guestDisplay.width, guestH: guestDisplay.height, viewportCssW: 1440, viewportCssH: 900, dpr: 2, fullscreen: false }) },
      { label: '1280x720@1x fullscreen', ...computePixelParityLayout({ guestW: guestDisplay.width, guestH: guestDisplay.height, viewportCssW: 1280, viewportCssH: 720, dpr: 1, fullscreen: true }) },
    ]
  : [];

const report = {
  ok: capturedFrames.length >= 1 && !bootError,
  mode: multiUser ? 'multiuser' : 'singleuser',
  bootArgs,
  elapsedMs: Date.now() - t0,
  stopReason: stopReason || (bootError ? 'error' : 'boot_returned'),
  bootError,
  promptSeen,
  displayLogLine,
  hidLogLine,
  peakRssMiB: Number((peakRssBytes / 1048576).toFixed(1)),
  dirty4k: over.size,
  framesCaptured: capturedFrames.length,
  frames: capturedFrames,
  hid: {
    polls: hidPolls,
    queued: freecamSummary.queuedRecords,
    deliveredToKernel: hidDelivered,
    warpsTested: freecamSummary.stateAfterDeactivate.warps,
  },
  paritySamples: paritySamples.map((p) => ({
    label: p.label,
    guestMode: `${p.guestW}x${p.guestH}`,
    backingStore: `${p.backingW}x${p.backingH}`,
    cssBox: `${p.cssW.toFixed(1)}x${p.cssH.toFixed(1)}`,
    dpr: p.dpr,
    cssScale: `${p.scaleX.toFixed(3)}x${p.scaleY.toFixed(3)}`,
    physScale: `${p.physicalScaleX.toFixed(3)}x${p.physicalScaleY.toFixed(3)}`,
    exact1to1: p.exact1to1,
    stretched: p.stretched,
  })),
};

console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);
