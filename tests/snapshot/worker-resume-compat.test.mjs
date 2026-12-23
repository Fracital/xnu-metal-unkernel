import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { readGpuFacts, readFb, codec, hash } from '../../web/snapshot.mjs';

function makeSnapshot({ memPart = null, jitPart = null, gpuJson = null, fbPart = null, extra = {} } = {}) {
  const chunks = [Buffer.from('XNUWSNP2')];
  const mem = [];
  if (memPart) {
    const z = zlib.gzipSync(memPart);
    chunks.push(z);
    mem.push([z.length, 0, memPart.length]);
  }
  let jit = null;
  if (jitPart) {
    const z = zlib.gzipSync(jitPart);
    chunks.push(z);
    jit = { count: 1, zLen: z.length };
  }
  let gpu = null;
  if (gpuJson !== null) {
    const raw = Buffer.from(JSON.stringify(gpuJson));
    const z = zlib.gzipSync(raw);
    chunks.push(z);
    gpu = { sizes: [[raw.length, z.length]], ms: 1 };
  }
  let fb = null;
  if (fbPart) {
    const offset = chunks.reduce((a, b) => a + b.length, 0);
    const z = zlib.gzipSync(fbPart.pixels);
    chunks.push(z);
    fb = { part: 'fb', format: fbPart.format || 'bgra8', width: fbPart.width, height: fbPart.height, stride: fbPart.width * 4, encoding: 'gzip', offset, rawLen: fbPart.pixels.length, zLen: z.length };
  }
  const meta = { version: 2, codec: 'gzip', hash: 'fast256', utcNs: '0', mem, jit, gpu, fb, planes: null, extra };
  const hbuf = Buffer.from(JSON.stringify(meta));
  const len = Buffer.alloc(4);
  len.writeUInt32LE(hbuf.length, 0);
  chunks.push(hbuf, len);
  const body = Buffer.concat(chunks);
  const s = hash.create();
  s.update(body);
  const buf = Buffer.concat([body, s.digest()]);
  return {
    meta,
    src: { size: buf.length, read: (n, pos) => new Uint8Array(buf.subarray(pos, pos + n)) },
  };
}

test('readGpuFacts reads blob 0 facts for server snapshot', async () => {
  const facts = {
    features: ['bgra8unorm-storage', 'shader-f16', 'texture-formats-tier1', 'texture-formats-tier2'],
    wgsl_language_features: ['subgroup_id'],
    limits: { maxBindGroups: 4 },
  };
  const { src, meta } = makeSnapshot({
    memPart: Buffer.alloc(16384, 1),
    jitPart: Buffer.from('jit-payload'),
    gpuJson: { graph: {}, graphBlobs: 0, textures: [], facts },
  });
  const got = await readGpuFacts(src, meta, { codec });
  assert.deepEqual(got, facts);
});

test('readGpuFacts returns null when snapshot has no gpu section', async () => {
  const { src, meta } = makeSnapshot({ memPart: Buffer.alloc(16384, 0), gpuJson: null });
  const got = await readGpuFacts(src, meta, { codec });
  assert.equal(got, null);
});

test('readFb returns null for old snapshot with no fb part', async () => {
  const { src, meta } = makeSnapshot({ memPart: Buffer.alloc(16384, 0), fbPart: null });
  const got = await readFb(src, meta, { codec });
  assert.equal(got, null);
});

test('readFb restores real framebuffer when fb part exists', async () => {
  const px = new Uint8Array(2 * 2 * 4);
  px.set([0x11, 0x22, 0x33, 0xff, 0x44, 0x55, 0x66, 0xff], 0);
  const { src, meta } = makeSnapshot({ memPart: Buffer.alloc(16384, 0), fbPart: { format: 'bgra8', width: 2, height: 2, pixels: Buffer.from(px) } });
  const got = await readFb(src, meta, { codec });
  assert.ok(got);
  assert.equal(got.width, 2);
  assert.equal(got.height, 2);
  assert.equal(got.format, 'bgra8');
  assert.deepEqual(got.pixels, px);
});

test('worker.mjs has formatError, diffGpuFacts, safe extra guards, and GPU facts pre-check', () => {
  const src = fs.readFileSync(new URL('../../web/worker.mjs', import.meta.url), 'utf8');
  assert.match(src, /function formatError\(e\)/);
  assert.match(src, /function diffGpuFacts\(saved, here\)/);
  assert.match(src, /snap\.readGpuFacts\(/);
  assert.match(src, /const extra = o\.meta\?\.extra \?\? \{\};/);
  assert.match(src, /Array\.isArray\(f\) && typeof f\[0\] === 'number'/);
  assert.match(src, /if \(g && gpu\) gpu\.showAgain\(\);/);
  assert.match(src, /post\(\{ type: 'error', message: formatError\(e\) \}\);/);
  assert.match(src, /hasSavedFramebuffer: !!savedFb/);
});

test('snapshot.mjs degrades safely when snapfile lacks readFb', () => {
  const src = fs.readFileSync(new URL('../../web/snapshot.mjs', import.meta.url), 'utf8');
  assert.match(src, /import \* as snapfile from '\.\.\/host\/snapfile\.mjs';/);
  assert.match(src, /export const readFb = typeof snapfile\.readFb === 'function'/);
  assert.match(src, /export const fbToRgba = typeof snapfile\.fbToRgba === 'function'/);
});
