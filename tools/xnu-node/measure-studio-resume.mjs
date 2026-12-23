#!/usr/bin/env node
// Measure real macOS XNU-WASM Studio resume performance and assert that:
//   1. Cold Darwin bootstrap is skipped (no launchd/loginwindow/WindowServer cold init lines).
//   2. Invalid/missing/corrupt/mismatched snapshots fail loudly with the exact refusal reason.
//   3. Reports HTTP fetch status, bytes, TTFB, ETag, Cache-Control, Range 206, restore time,
//      and peak RSS MiB. Compares against the recorded cold-boot log when present.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createKernel } from '../../host/kernel.mjs';
import { fastHash } from '../../host/fasthash.mjs';
import * as sf from '../../host/snapfile.mjs';

const ROOT = '/home/dev/src/xnu-metal-unkernel';
const args = process.argv.slice(2);
const getArg = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
};

const snapPath = path.resolve(getArg('--snapshot', path.join(ROOT, 'work/steer-snapshot.bin')));
const url = getArg('--url', 'https://roblox.in.net/macos-studio/snapshot.bin');
const coldLogPath = path.resolve(getArg('--cold-log', path.join(ROOT, 'work/steer-studio-snap.log')));
const skipHttp = args.includes('--skip-http');
const skipRestore = args.includes('--skip-restore');

const sha16 = (u8) => crypto.createHash('sha256').update(u8).digest('hex').slice(0, 16);

const COLD_BOOT_MARKERS = [
  /Darwin Kernel Version/,
  /bsd_init/,
  /com\.apple\.xpc\.launchd.*early boot/i,
  /xpcproxy spawned with pid/,
  /Successfully spawned loginwindow/,
  /Successfully spawned WindowServer/,
];

function scanColdMarkers(text) {
  const hits = [];
  for (const re of COLD_BOOT_MARKERS) {
    if (re.test(text)) hits.push(re.source);
  }
  return hits;
}

async function probeHttp(targetUrl) {
  const out = {};
  for (const [label, headers, range] of [
    ['head_raw', {}, false],
    ['head_br', { 'Accept-Encoding': 'br' }, false],
    ['range_64', { Range: 'bytes=0-63' }, true],
  ]) {
    const t0 = performance.now();
    try {
      const resp = await fetch(targetUrl, {
        method: range ? 'GET' : 'HEAD',
        headers,
      });
      const ttfb = performance.now() - t0;
      const body = range ? new Uint8Array(await resp.arrayBuffer()) : new Uint8Array(0);
      out[label] = {
        status: resp.status,
        ttfbMs: Math.round(ttfb),
        totalMs: Math.round(performance.now() - t0),
        bytes: range ? body.byteLength : Number(resp.headers.get('content-length') || 0),
        contentType: resp.headers.get('content-type'),
        contentEncoding: resp.headers.get('content-encoding'),
        contentRange: resp.headers.get('content-range'),
        acceptRanges: resp.headers.get('accept-ranges'),
        etag: resp.headers.get('etag'),
        cacheControl: resp.headers.get('cache-control'),
        magicOk: range ? new TextDecoder().decode(body.subarray(0, 8)) === 'XNUWSNP2' : null,
      };
    } catch (e) {
      out[label] = { error: String(e?.message || e) };
    }
  }
  return out;
}

async function testFailureAssertions(webSnapMod, webStamp, validBuf) {
  const cases = [];
  const runCase = async (name, fetchImpl) => {
    const prevSelf = globalThis.self;
    const prevFetch = globalThis.fetch;
    globalThis.self = { location: { href: 'http://localhost/' } };
    globalThis.fetch = fetchImpl;
    try {
      const r = await webSnapMod.openUrlSnapshot('http://localhost/snapshot.bin', { stamp: webStamp });
      cases.push({ name, refused: r.refused || null, ok: Boolean(r.refused) });
    } finally {
      globalThis.fetch = prevFetch;
      if (prevSelf === undefined) delete globalThis.self;
      else globalThis.self = prevSelf;
    }
  };

  await runCase('missing_404', async () => new Response('not found', { status: 404 }));

  const tooShort = new Uint8Array([1, 2, 3, 4]);
  await runCase('truncated_file', async () => new Response(tooShort, { status: 200 }));

  const corrupt = validBuf.slice();
  corrupt[Math.min(100, corrupt.length - 40)] ^= 0xff;
  await runCase('corrupt_checksum', async () => new Response(corrupt, { status: 200 }));

  const prevSelf = globalThis.self;
  const prevFetch = globalThis.fetch;
  globalThis.self = { location: { href: 'http://localhost/' } };
  globalThis.fetch = async () => new Response(validBuf, { status: 200 });
  try {
    const r = await webSnapMod.openUrlSnapshot('http://localhost/snapshot.bin', {
      stamp: { ...webStamp, kernel: '0000000000000000' },
    });
    cases.push({ name: 'kernel_mismatch', refused: r.refused || null, ok: Boolean(r.refused) });
  } finally {
    globalThis.fetch = prevFetch;
    if (prevSelf === undefined) delete globalThis.self;
    else globalThis.self = prevSelf;
  }

  return cases;
}

function summarizeColdLog(p) {
  if (!fs.existsSync(p)) return { present: false, path: p };
  const text = fs.readFileSync(p, 'utf8');
  const lines = text.split('\n');
  const markers = scanColdMarkers(text);
  const tsMatches = [...text.matchAll(/20\d\d-\d\d-\d\d (\d\d:\d\d:\d\d\.\d+)/g)].map((m) => m[1]);
  return {
    present: true,
    path: p,
    bytes: Buffer.byteLength(text),
    lines: lines.length,
    coldBootMarkersFound: markers,
    firstLaunchdTimestamp: tsMatches[0] || null,
    lastLaunchdTimestamp: tsMatches[tsMatches.length - 1] || null,
  };
}

const report = {
  timestamp: new Date().toISOString(),
  snapshotPath: snapPath,
  snapshotUrl: url,
  http: null,
  resume: null,
  failureAssertions: null,
  coldBootReference: summarizeColdLog(coldLogPath),
  peakRssMiB: null,
};

if (!skipHttp) {
  report.http = await probeHttp(url);
}

if (!skipRestore) {
  if (!fs.existsSync(snapPath)) {
    report.resume = { ok: false, error: `snapshot missing: ${snapPath}` };
    console.log(JSON.stringify(report, null, 2));
    process.exit(1);
  }

  const tRead0 = performance.now();
  const buf = new Uint8Array(fs.readFileSync(snapPath));
  const readMs = Math.round(performance.now() - tRead0);

  const tailOff = buf.byteLength - sf.TAIL;
  const hlen = new DataView(buf.buffer, buf.byteOffset + tailOff, 4).getUint32(0, true);
  const meta = JSON.parse(new TextDecoder().decode(buf.subarray(tailOff - hlen, tailOff)));
  const useSmp = (meta.stamp?.cpus ?? 0) >= 2;
  const xnuBytes = fs.readFileSync(path.join(ROOT, useSmp ? 'work/build/shared/xnu.wasm' : 'work/build/xnu.wasm'));
  const kwemuBytes = fs.readFileSync(path.join(ROOT, useSmp ? 'work/build/shared/kwemu.wasm' : 'work/kwemu.wasm'));
  const xnuCpuBytes = useSmp ? fs.readFileSync(path.join(ROOT, 'work/build/shared/xnu-cpu.wasm')) : null;
  const kwemuCpuBytes = useSmp ? fs.readFileSync(path.join(ROOT, 'work/build/shared/kwemu-cpu.wasm')) : null;

  const webStamp = {
    cpus: useSmp ? meta.stamp.cpus : 0,
    smpBuild: useSmp ? `${sha16(xnuCpuBytes)}+${sha16(kwemuCpuBytes)}` : null,
    kind: 'page',
    kernel: sha16(xnuBytes),
    kwemu: sha16(kwemuBytes),
    code: null,
    env: 'ignored-by-openUrlSnapshot',
    net: true,
    gpu: null,
    disk: null,
    mode: 'auto',
  };

  const prevSelf = globalThis.self;
  const prevFetch = globalThis.fetch;
  globalThis.self = { location: { href: 'http://localhost/' } };
  globalThis.fetch = async () => new Response(buf, { status: 200, headers: { 'content-length': String(buf.byteLength) } });
  let webSnapMod;
  let openRes;
  const tOpen0 = performance.now();
  try {
    webSnapMod = await import('../../web/snapshot.mjs');
    openRes = await webSnapMod.openUrlSnapshot('http://localhost/snapshot.bin', { stamp: webStamp });
  } finally {
    globalThis.fetch = prevFetch;
    if (prevSelf === undefined) delete globalThis.self;
    else globalThis.self = prevSelf;
  }
  const validateMs = Math.round(performance.now() - tOpen0);

  if (openRes.refused) {
    report.resume = { ok: false, refused: openRes.refused, readMs, validateMs };
    console.log(JSON.stringify(report, null, 2));
    process.exit(1);
  }

  report.failureAssertions = await testFailureAssertions(webSnapMod, webStamp, buf);

  // Restore through real xnu.wasm kernel and collect any console output after resume.
  let guestOutAfterRestore = '';
  const tRestore0 = performance.now();
  const jit = await webSnapMod.readJit(openRes.src, openRes.meta, { codec: webSnapMod.codec });
  const savedFb = await webSnapMod.readFb(openRes.src, openRes.meta, { codec: webSnapMod.codec });
  const savedFbRgba = savedFb ? webSnapMod.fbToRgba(savedFb) : null;
  const env = { XNU_DRAM_MIB: String(meta.stamp?.dramMib || '2048'), XNU_YIELD: '1', XNU_TIMEOUT: '30' };
  const smp = useSmp
    ? { cpu: 0, ncpus: meta.stamp.cpus, others: { kernel: xnuCpuBytes, kwemu: kwemuCpuBytes, env: { ...env } } }
    : null;
  const k = await createKernel({
    kernel: xnuBytes,
    kwemu: kwemuBytes,
    smp,
    env,
    print: (s) => { guestOutAfterRestore += s; },
    input: () => -1,
    sleep: () => {},
  });
  await k.restore(
    openRes.meta,
    webSnapMod.memoryWriter(openRes.src, openRes.meta, { codec: webSnapMod.codec, hash: webSnapMod.hash }),
    jit,
  );
  const restoreMs = Math.round(performance.now() - tRestore0);
  const coldHits = scanColdMarkers(guestOutAfterRestore);

  report.resume = {
    ok: true,
    bytesLoaded: buf.byteLength,
    savedMemMiB: Math.round(webSnapMod.savedBytes(openRes.meta) / 1048576),
    jitModulesRestored: jit ? jit.length : 0,
    readMs,
    validateMs,
    restoreMs,
    totalLocalResumeMs: readMs + validateMs + restoreMs,
    hasSavedFramebuffer: !!savedFb || (Array.isArray(openRes.meta.extra?.fb) && openRes.meta.extra.fb.length === 4 && typeof openRes.meta.extra.fb[0] === 'number'),
    savedFramebufferSize: savedFb
      ? `${savedFb.width}x${savedFb.height}`
      : (Array.isArray(openRes.meta.extra?.fb) && typeof openRes.meta.extra.fb[0] === 'number'
        ? `${openRes.meta.extra.fb[1]}x${openRes.meta.extra.fb[2]}`
        : null),
    savedFramebufferPart: openRes.meta.fb || null,
    savedFramebufferSha256: savedFb ? crypto.createHash('sha256').update(savedFb.pixels).digest('hex') : null,
    savedFramebufferRgbaSha256: savedFbRgba ? crypto.createHash('sha256').update(new Uint8Array(savedFbRgba.buffer, savedFbRgba.byteOffset, savedFbRgba.byteLength)).digest('hex') : null,
    coldBootMarkersAfterRestore: coldHits,
    darwinBootstrapSkipped: coldHits.length === 0,
  };
}

report.peakRssMiB = Number((process.memoryUsage().rss / 1048576).toFixed(1));
console.log(JSON.stringify(report, null, 2));

const allAssertionsOk = !report.failureAssertions || report.failureAssertions.every((c) => c.ok);
const skippedOk = !report.resume || report.resume.darwinBootstrapSkipped;
if (!allAssertionsOk || !skippedOk) {
  process.exit(1);
}
