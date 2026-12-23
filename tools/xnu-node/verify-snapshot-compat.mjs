#!/usr/bin/env node
// Verify binary format compatibility between a natively captured XNUWSNP2 snapshot
// and the browser loader (web/snapshot.mjs openUrlSnapshot + host/snapfile.mjs checkSnapshot).
// Also performs a real native re-restore through createKernel().restore() to prove
// the snapshot bytes are restorable by the actual xnu.wasm kernel.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createKernel } from '../../host/kernel.mjs';
import { fastHash } from '../../host/fasthash.mjs';
import * as sf from '../../host/snapfile.mjs';

const ROOT = '/home/dev/src/xnu-metal-unkernel';
const snapPath = path.resolve(process.argv[2] || path.join(ROOT, 'work/steer-snapshot.bin'));
const doRestore = !process.argv.includes('--no-restore');

if (!fs.existsSync(snapPath)) {
  console.error(`[verify] missing snapshot: ${snapPath}`);
  process.exit(1);
}

const sha16 = (u8) => crypto.createHash('sha256').update(u8).digest('hex').slice(0, 16);
const buf = new Uint8Array(fs.readFileSync(snapPath));
const size = buf.byteLength;
const src = { size, read: (len, pos) => buf.subarray(pos, pos + len) };

console.log(`=== Snapshot file ===`);
console.log(`path: ${snapPath}`);
console.log(`size: ${size} bytes (${(size / 1048576).toFixed(2)} MiB)`);

// 1. Exact byte-offset layout inspection matching host/snapfile.mjs + web/snapshot.mjs
const magicBytes = buf.subarray(0, 8);
const magicStr = new TextDecoder().decode(magicBytes);
const tailOff = size - sf.TAIL;
const tailBytes = buf.subarray(tailOff, size);
const hlen = new DataView(tailBytes.buffer, tailBytes.byteOffset, 4).getUint32(0, true);
const headerOff = size - sf.TAIL - hlen;
const headerBytes = buf.subarray(headerOff, tailOff);
const checksumOff = size - sf.SUM;
const storedSum = buf.subarray(checksumOff, size);

const fastH = fastHash();
fastH.update(buf.subarray(0, checksumOff));
const computedFastSum = fastH.digest();
let fastSumMatch = computedFastSum.length === storedSum.length;
for (let i = 0; i < storedSum.length; i++) {
  if (computedFastSum[i] !== storedSum[i]) fastSumMatch = false;
}

const meta = JSON.parse(new TextDecoder().decode(headerBytes));
const memPartsEnd = sf.MAGIC.length + meta.mem.reduce((a, p) => a + p[0], 0);
const jitLen = meta.jit ? meta.jit.zLen : 0;
const gpuLen = meta.gpu ? meta.gpu.sizes.reduce((a, [, z]) => a + z, 0) : 0;
const fbLen = meta.fb ? meta.fb.zLen : 0;
const fbOffset = memPartsEnd + jitLen + gpuLen;
const partsEnd = fbOffset + fbLen;

const layout = {
  magic: { offset: 0, length: 8, value: magicStr, expected: sf.MAGIC, ok: magicStr === sf.MAGIC },
  memParts: { offset: 8, length: memPartsEnd - 8, partCount: meta.mem.length, savedRawBytes: sf.savedBytes(meta) },
  jitPart: { offset: memPartsEnd, length: jitLen, present: !!meta.jit, count: meta.jit?.count ?? 0 },
  gpuParts: { offset: memPartsEnd + jitLen, length: gpuLen, present: !!meta.gpu, count: meta.gpu?.sizes?.length ?? 0 },
  fbPart: {
    offset: fbOffset,
    headerOffset: meta.fb?.offset ?? null,
    length: fbLen,
    rawLen: meta.fb?.rawLen ?? 0,
    present: !!meta.fb,
    format: meta.fb?.format ?? null,
    width: meta.fb?.width ?? null,
    height: meta.fb?.height ?? null,
    stride: meta.fb?.stride ?? null,
    encoding: meta.fb?.encoding ?? null,
  },
  headerJson: { offset: headerOff, length: hlen, contiguousWithParts: partsEnd === headerOff },
  headerLengthU32LE: { offset: tailOff, length: 4, value: hlen },
  checksum: {
    offset: checksumOff,
    length: sf.SUM,
    algorithm: meta.hash,
    fast256Match: fastSumMatch,
    storedHex: sf.hex(storedSum),
    computedHex: sf.hex(computedFastSum),
  },
};

console.log('\n=== Byte-offset layout ===');
console.log(JSON.stringify(layout, null, 2));

console.log('\n=== Meta header fields ===');
const { mem: _mem, sysregs: _sysregs, planes: _planes, extra, ...metaSummary } = meta;
console.log(JSON.stringify({
  ...metaSummary,
  memPartsCount: _mem?.length ?? 0,
  sysregsKeys: _sysregs ? Object.keys(_sysregs).length : 0,
  hasPlanes: !!_planes,
  extraKeys: extra ? Object.keys(extra) : [],
  tailLen: extra?.tail?.length ?? 0,
  extraFb: extra?.fb ? (Array.isArray(extra.fb) && typeof extra.fb[0] === 'number' ? extra.fb : `[non-numeric fb arg: ${typeof extra.fb[0]}, w=${extra.fb[1]}, h=${extra.fb[2]}, stride=${extra.fb[3]}]`) : null,
}, null, 2));

// 2. Run web/snapshot.mjs openUrlSnapshot() logic directly by mocking globalThis.fetch
//    Wait: web/snapshot.mjs imports hotFetchBytes from ./hotloader.mjs which works in Node
//    when globalThis.fetch returns a Response(buf) and self.location is set!
const useSmp = (meta.stamp?.cpus ?? 0) >= 2;
const kernelPath = path.join(ROOT, useSmp ? 'work/build/shared/xnu.wasm' : 'work/build/xnu.wasm');
const kwemuPath = path.join(ROOT, useSmp ? 'work/build/shared/kwemu.wasm' : 'work/build/kwemu.wasm');
const xnuCpuPath = path.join(ROOT, 'work/build/shared/xnu-cpu.wasm');
const kwemuCpuPath = path.join(ROOT, 'work/build/shared/kwemu-cpu.wasm');

const xnuBytes = fs.readFileSync(kernelPath);
const kwemuBytes = fs.readFileSync(kwemuPath);
const xnuCpuBytes = useSmp ? fs.readFileSync(xnuCpuPath) : null;
const kwemuCpuBytes = useSmp ? fs.readFileSync(kwemuCpuPath) : null;

const webStamp = {
  cpus: useSmp ? meta.stamp.cpus : 0,
  smpBuild: useSmp ? `${sha16(xnuCpuBytes)}+${sha16(kwemuCpuBytes)}` : null,
  kind: 'page',
  kernel: sha16(xnuBytes),
  kwemu: sha16(kwemuBytes),
  code: null,
  env: 'ignored-by-openUrlSnapshot',
  net: true,
  gpu: { adapter: 'test', facts: {} },
  disk: null,
  mode: 'auto', // web/snapshot.mjs allows saved 'multi' with now 'auto'
};

// Feed snapshot directly into web/snapshot.mjs's real openUrlSnapshot()
const prevSelf = globalThis.self;
const prevFetch = globalThis.fetch;
globalThis.self = { location: { href: 'http://localhost/' } };
globalThis.fetch = async () => new Response(buf, { status: 200, headers: { 'content-length': String(size) } });

let webOpenRes;
let webSnapMod;
try {
  webSnapMod = await import('../../web/snapshot.mjs');
  webOpenRes = await webSnapMod.openUrlSnapshot('http://localhost/snapshot.bin', { stamp: webStamp });
} finally {
  globalThis.fetch = prevFetch;
  if (prevSelf === undefined) delete globalThis.self;
  else globalThis.self = prevSelf;
}

console.log('\n=== web/snapshot.mjs openUrlSnapshot() result ===');
if (webOpenRes.refused) {
  console.log(JSON.stringify({ ok: false, refused: webOpenRes.refused }, null, 2));
} else {
  console.log(JSON.stringify({
    ok: true,
    isServer: webOpenRes.isServer,
    version: webOpenRes.meta.version,
    codec: webOpenRes.meta.codec,
    hash: webOpenRes.meta.hash,
    kind: webOpenRes.meta.stamp?.kind,
    mode: webOpenRes.meta.stamp?.mode,
    cpus: webOpenRes.meta.stamp?.cpus,
    savedMiB: Math.round(webSnapMod.savedBytes(webOpenRes.meta) / 1048576),
  }, null, 2));
}

// 3. Also test host/snapfile.mjs checkSnapshot() against webStamp (shows why openMachine differs from openUrlSnapshot)
const hashObj = { name: 'fast256', create: fastHash };
const gzipCodec = {
  name: 'gzip',
  sync: true,
  compress: (b) => new Uint8Array(zlib.gzipSync(b)),
  decompress: (b) => new Uint8Array(zlib.gunzipSync(b)),
};
const strictCheck = sf.checkSnapshot(src, {
  codec: gzipCodec,
  hash: hashObj,
  stamp: webStamp,
  disk: (m) => (m.disk ? null : 'no disk'),
});
console.log('\n=== host/snapfile.mjs checkSnapshot() against browser page stamp (expected strict mismatch) ===');
console.log(JSON.stringify(strictCheck, null, 2));

// 4. Test Node tools/xnu-node/snapshot.mjs codec/hash mismatch check
const nodeCheck = sf.checkSnapshot(src, {
  codec: { name: 'zstd', sync: true, compress: (b) => b, decompress: (b) => b },
  hash: { name: 'sha256', create: () => crypto.createHash('sha256') },
  stamp: meta.stamp,
  disk: () => null,
});
console.log('\n=== host/snapfile.mjs checkSnapshot() with Node default zstd/sha256 ===');
console.log(JSON.stringify(nodeCheck, null, 2));

// 5. Real web-side memoryWriter + readJit + native createKernel().restore()
if (doRestore && !webOpenRes.refused) {
  console.log('\n=== Native re-restore using web/snapshot.mjs memoryWriter + readJit ===');
  const t0 = performance.now();
  // Use web/snapshot.mjs's real memoryWriter and readJit with web's async DecompressionStream codec!
  const asyncCodec = webSnapMod.codec;
  const asyncHash = webSnapMod.hash;
  const jit = await webSnapMod.readJit(webOpenRes.src, webOpenRes.meta, { codec: asyncCodec });
  const savedFb = await webSnapMod.readFb(webOpenRes.src, webOpenRes.meta, { codec: asyncCodec });
  const env = { XNU_DRAM_MIB: String(meta.stamp?.dramMib || '2048'), XNU_YIELD: '1', XNU_TIMEOUT: '30' };
  const smp = useSmp
    ? {
      cpu: 0,
      ncpus: meta.stamp.cpus,
      others: { kernel: xnuCpuBytes, kwemu: kwemuCpuBytes, env: { ...env } },
    }
    : null;
  const k = await createKernel({
    kernel: xnuBytes,
    kwemu: kwemuBytes,
    smp,
    env,
    print: () => {},
    input: () => -1,
    sleep: () => {},
  });
  await k.restore(webOpenRes.meta, webSnapMod.memoryWriter(webOpenRes.src, webOpenRes.meta, { codec: asyncCodec, hash: asyncHash }), jit);
  const ms = Math.round(performance.now() - t0);
  const peakRssMiB = Number((process.memoryUsage().rss / 1048576).toFixed(1));
  let fbInfo = null;
  if (savedFb) {
    const rgba = webSnapMod.fbToRgba(savedFb);
    fbInfo = {
      format: savedFb.format,
      width: savedFb.width,
      height: savedFb.height,
      stride: savedFb.stride,
      rawBytes: savedFb.pixels.byteLength,
      pixelsSha256: crypto.createHash('sha256').update(savedFb.pixels).digest('hex'),
      rgbaSha256: crypto.createHash('sha256').update(new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength)).digest('hex'),
    };
  }
  console.log(JSON.stringify({
    ok: true,
    restoreMs: ms,
    restoredMemBytes: k.memory.buffer.byteLength,
    savedMemBytes: meta.memBytes,
    jitModulesRestored: jit ? jit.length : 0,
    hasSavedFramebuffer: !!savedFb || (Array.isArray(webOpenRes.meta.extra?.fb) && webOpenRes.meta.extra.fb.length === 4 && typeof webOpenRes.meta.extra.fb[0] === 'number'),
    savedFramebuffer: fbInfo,
    peakRssMiB,
    codecUsed: 'web/snapshot.mjs DecompressionStream(gzip)',
    hashUsed: 'web/snapshot.mjs fast256',
  }, null, 2));
}
