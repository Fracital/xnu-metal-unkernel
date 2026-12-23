// WebGPU device-loss recovery and non-GPU fallback (host/gpu.mjs):
//   1. recover() swaps in a fresh GPUDevice, rebuilds buffers and textures, and marks backed textures for re-upload.
//   2. When recovery is exhausted (XNU_GPU_MAX_RECOVERY=0), present() returns false for fallback and submit() advances done_seq.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createGpu } from '../../host/gpu.mjs';
import fs from 'node:fs';
import os from 'node:os';
import { encode, root } from './harness.mjs';
import { saveSnapshot, openSnapshot } from '../../tools/xnu-node/snapshot.mjs';
import * as sf from '../../host/snapfile.mjs';
import zlib from 'node:zlib';
const codec = { name: 'zstd', sync: true, compress: (b) => zlib.zstdCompressSync(b), decompress: (b) => zlib.zstdDecompressSync(b) };   // the Node host's (tools/xnu-node/snapshot.mjs)

const { create, globals } = createRequire(path.resolve(root, 'work/gpu-node/node_modules') + '/')('webgpu');
Object.assign(globalThis, globals);

test('recover() replaces lost GPUDevice and re-uploads backed textures', async () => {
  const mem = new ArrayBuffer(1 << 20);
  const u8 = new Uint8Array(mem), dv = new DataView(mem);
  const ARENA = 0x10000, SURF = 0x40000, CMD = 0x11000;
  const W = 4, H = 4, BPR = 16;
  dv.setUint32(ARENA, 0x4757324d, true);
  dv.setUint32(ARENA + 4, 1, true);
  for (let i = 0; i < W * H; i++) {
    u8[SURF + i * 4 + 0] = 0x11;
    u8[SURF + i * 4 + 1] = 0x22;
    u8[SURF + i * 4 + 2] = 0x33;
    u8[SURF + i * 4 + 3] = 0xff;
  }

  const logs = [];
  let lastPx = null;
  const g = await createGpu({
    gpu: create([]),
    memory: () => mem,
    log: (m) => logs.push(m),
    pixelsMs: 0,
    onPixels: (bgra, w, h) => { lastPx = { bgra: bgra.slice(), w, h }; },
  });

  g.submit(BigInt(ARENA), BigInt(0x10000), 0n, 2n);
  g.submit(BigInt(SURF), BigInt(BPR * H), 0n, 1n);

  const batch1 = encode([
    [1, 1, 64, ARENA + 0x400],
    [3, 2, 2, 80, W, H, 1, 1, 1, 1, 5, SURF, BPR],
  ]);
  u8.set(batch1, CMD);
  g.submit(BigInt(CMD), BigInt(batch1.length), BigInt(ARENA), 1n);
  await g.idle();
  assert.equal(dv.getBigUint64(ARENA + 16, true), 1n);
  g.surfaceCpu(SURF, BPR * H, 1);

  const oldDev = g.device;
  assert.equal(g.present(SURF, W, H, BPR, 0x42475241), true);
  await g.idle();
  await g.flushPixels();
  assert.ok(lastPx && lastPx.bgra[0] === 0x11 && lastPx.bgra[2] === 0x33);

  lastPx = null;
  const ok = await g.recover('simulated device loss');
  assert.equal(ok, true);
  assert.notEqual(g.device, oldDev);
  assert.equal(g.stats.deviceRecoveries, 1);

  for (let i = 0; i < W * H; i++) {
    u8[SURF + i * 4 + 0] = 0xaa;
    u8[SURF + i * 4 + 1] = 0xbb;
    u8[SURF + i * 4 + 2] = 0xcc;
    u8[SURF + i * 4 + 3] = 0xff;
  }
  assert.equal(g.present(SURF, W, H, BPR, 0x42475241), true);
  await g.idle();
  await g.flushPixels();
  assert.ok(lastPx && lastPx.bgra[0] === 0xaa && lastPx.bgra[1] === 0xbb && lastPx.bgra[2] === 0xcc);
  oldDev.destroy();
  g.device.destroy();
});

test('exhausted recovery falls back cleanly and still advances done_seq', async () => {
  const mem = new ArrayBuffer(1 << 20);
  const u8 = new Uint8Array(mem), dv = new DataView(mem);
  const ARENA = 0x10000, SURF = 0x40000, CMD = 0x11000;
  const W = 4, H = 4, BPR = 16;
  dv.setUint32(ARENA, 0x4757324d, true);
  dv.setUint32(ARENA + 4, 1, true);

  const g = await createGpu({
    gpu: create([]),
    memory: () => mem,
    env: { XNU_GPU_MAX_RECOVERY: '0' },
  });
  g.submit(BigInt(ARENA), BigInt(0x10000), 0n, 2n);
  const batch1 = encode([
    [1, 1, 64, ARENA + 0x400],
    [3, 2, 2, 80, W, H, 1, 1, 1, 1, 5, SURF, BPR],
  ]);
  u8.set(batch1, CMD);

  const ok = await g.recover('exhausted');
  assert.equal(ok, false);
  assert.equal(g.stats.gpuUnavailable, true);
  assert.equal(g.present(SURF, W, H, BPR, 0x42475241), false);
  dv.setBigUint64(ARENA + 16, 0n, true);
  g.submit(BigInt(CMD), BigInt(batch1.length), BigInt(ARENA), 9n);
  assert.equal(dv.getBigUint64(ARENA + 16, true), 9n);
  g.device.destroy();
});

test('exhausted recovery stops surface read-back spam and logs at most once', async () => {
  const mem = new ArrayBuffer(1 << 20);
  const u8 = new Uint8Array(mem), dv = new DataView(mem);
  const ARENA = 0x10000, SURF = 0x40000, CMD = 0x11000;
  const W = 4, H = 4, BPR = 16;
  dv.setUint32(ARENA, 0x4757324d, true);
  dv.setUint32(ARENA + 4, 1, true);
  for (let i = 0; i < W * H; i++) {
    u8[SURF + i * 4 + 0] = 0x22;
    u8[SURF + i * 4 + 1] = 0x44;
    u8[SURF + i * 4 + 2] = 0x66;
    u8[SURF + i * 4 + 3] = 0xff;
  }

  const logs = [];
  const g = await createGpu({
    gpu: create([]),
    memory: () => mem,
    log: (m) => logs.push(m),
    env: { XNU_GPU_MAX_RECOVERY: '0', XNU_GPU_SCANOUT_READBACK: '' },
    pixelsMs: 0,
    onPixels: () => {},
  });
  g.submit(BigInt(ARENA), BigInt(0x10000), 0n, 2n);
  g.submit(BigInt(SURF), BigInt(BPR * H), 0n, 1n);

  // Create a texture backed by SURF and mark it as scanout mirror via TEXTURE_READ (op 7)
  const batch1 = encode([
    [3, 1, 2, 80, W, H, 1, 1, 1, 1, 5, SURF, BPR],
    [7, 1, 0, 0, 0, W, H, 1, 0, 0, BPR, 0, SURF],
  ]);
  u8.set(batch1, CMD);
  g.submit(BigInt(CMD), BigInt(batch1.length), BigInt(ARENA), 1n);
  await g.idle();
  assert.equal(g.present(SURF, W, H, BPR, 0x42475241), true);
  await g.idle();
  // Trigger a second TEXTURE_READ so t.gpuNewer becomes true (scanout skip)
  const batch2 = encode([
    [7, 1, 0, 0, 0, W, H, 1, 0, 0, BPR, 0, SURF],
  ]);
  u8.set(batch2, CMD);
  g.submit(BigInt(CMD), BigInt(batch2.length), BigInt(ARENA), 2n);
  await g.idle();

  // Exhaust recovery
  const ok = await g.recover('simulated exhaustion');
  assert.equal(ok, false);
  assert.equal(g.stats.gpuUnavailable, true);

  // Call surfaceCpu read-lock (op 0) 20 times on the dead device
  const abortsBefore = g.stats.abortErrors;
  const failuresBefore = g.stats.readbackFailures;
  for (let i = 0; i < 20; i++) {
    const busy = g.surfaceCpu(SURF, BPR * H, 0);
    assert.equal(busy, false);
  }
  await g.idle();
  assert.equal(g.stats.abortErrors, abortsBefore);
  assert.equal(g.stats.readbackFailures, failuresBefore);
  const stoppedLogs = logs.filter((m) => m.includes('surface read-back'));
  assert.equal(stoppedLogs.length, 1, `expected 1 surface read-back log, got ${stoppedLogs.length}: ${JSON.stringify(stoppedLogs)}`);
  assert.match(stoppedLogs[0], /stopped/);
  g.device.destroy();
});

test('device loss with reason=destroyed stops submitting and advances done_seq cleanly', async () => {
  const mem = new ArrayBuffer(1 << 20);
  const u8 = new Uint8Array(mem), dv = new DataView(mem);
  const ARENA = 0x10000, CMD = 0x11000;
  dv.setUint32(ARENA, 0x4757324d, true);
  dv.setUint32(ARENA + 4, 1, true);

  const logs = [];
  const g = await createGpu({
    gpu: create([]),
    memory: () => mem,
    log: (m) => logs.push(m),
    env: { XNU_GPU_MAX_RECOVERY: '3' },
  });
  g.submit(BigInt(ARENA), BigInt(0x10000), 0n, 2n);

  const batch1 = encode([[1, 1, 64, ARENA + 0x400]]);
  u8.set(batch1, CMD);
  g.submit(BigInt(CMD), BigInt(batch1.length), BigInt(ARENA), 1n);
  await g.idle();
  assert.equal(dv.getBigUint64(ARENA + 16, true), 1n);

  g.device.destroy();
  await g.device.lost;
  assert.equal(g.stats.deviceLost, true);

  // Subsequent submits on a destroyed device must not throw or wedge done_seq
  dv.setBigUint64(ARENA + 16, 0n, true);
  g.submit(BigInt(CMD), BigInt(batch1.length), BigInt(ARENA), 5n);
  await g.idle();
  assert.equal(dv.getBigUint64(ARENA + 16, true), 5n);
  assert.equal(g.stats.deviceRecoveries, 0);
  assert.equal(g.present(0x40000, 4, 4, 16, 0x42475241), false);
});

test('transient pool chunks from previous device epoch are destroyed on recover()', async () => {
  const mem = new ArrayBuffer(1 << 20);
  const u8 = new Uint8Array(mem), dv = new DataView(mem);
  const ARENA = 0x10000, CMD = 0x11000;
  dv.setUint32(ARENA, 0x4757324d, true);
  dv.setUint32(ARENA + 4, 1, true);

  const errors = [];
  const g = await createGpu({
    gpu: create([]),
    memory: () => mem,
    log: (m) => { if (/associated with \[Device\]|WebGPU error/.test(m)) errors.push(m); },
  });
  g.submit(BigInt(ARENA), BigInt(0x10000), 0n, 2n);

  // Populate arena object + transient pool via a simple buffer batch
  const batch = encode([[1, 1, 256, ARENA + 0x400]]);
  u8.set(batch, CMD);
  g.submit(BigInt(CMD), BigInt(batch.length), BigInt(ARENA), 1n);
  await g.idle();

  const oldDev = g.device;
  assert.equal(await g.recover('epoch test'), true);
  assert.notEqual(g.device, oldDev);

  g.submit(BigInt(CMD), BigInt(batch.length), BigInt(ARENA), 2n);
  await g.idle();
  assert.equal(dv.getBigUint64(ARENA + 16, true), 2n);
  assert.deepEqual(errors, []);
  oldDev.destroy();
  g.device.destroy();
});

// one buffer batch: the arena's object table has something to rebuild on every new device
function bufferScene(mem, ARENA, CMD) {
  const u8 = new Uint8Array(mem), dv = new DataView(mem);
  dv.setUint32(ARENA, 0x4757324d, true);
  dv.setUint32(ARENA + 4, 1, true);
  const batch = encode([[1, 1, 256, ARENA + 0x400]]);
  u8.set(batch, CMD);
  return { dv, batch, run: (g, seq) => g.submit(BigInt(CMD), BigInt(batch.length), BigInt(ARENA), BigInt(seq)) };
}

test('exhausting the recovery budget asks for FRESH devices (bounded), each with a new epoch and no stale-batch errors', async () => {
  const mem = new ArrayBuffer(1 << 20), ARENA = 0x10000, CMD = 0x11000;
  const sc = bufferScene(mem, ARENA, CMD);
  const logs = [], errors = [];
  const g = await createGpu({
    gpu: create([]),
    memory: () => mem,
    log: (m) => { logs.push(m); if (/associated with \[Device\]|WebGPU error/.test(m)) errors.push(m); },
    env: { XNU_GPU_MAX_RECOVERY: '1', XNU_GPU_MAX_FRESH: '2', XNU_GPU_FRESH_DELAY_MS: '0' },
  });
  g.submit(BigInt(ARENA), BigInt(0x10000), 0n, 2n);
  sc.run(g, 1);
  await g.idle();
  const devices = [g.device], epochs = [g.epoch];
  for (let n = 1; n <= 3; n++) {   // attempt 1 is the ordinary budget; 2 and 3 are fresh devices
    assert.equal(await g.recover(`round ${n}`), true, `round ${n}`);
    devices.push(g.device); epochs.push(g.epoch);
    sc.run(g, 1 + n);
    await g.idle();
    assert.equal(sc.dv.getBigUint64(ARENA + 16, true), BigInt(1 + n), `done_seq after round ${n}`);
  }
  assert.equal(new Set(devices).size, 4, 'every round is a different GPUDevice');
  for (let i = 1; i < epochs.length; i++) assert.ok(epochs[i] > epochs[i - 1], `epoch rose: ${epochs}`);
  assert.ok(logs.some((m) => /fresh device 1\/2/.test(m)) && logs.some((m) => /fresh device 2\/2/.test(m)), JSON.stringify(logs));
  assert.equal(g.stats.deviceRecoveries, 3);
  // the budget is bounded: a fourth round is refused, and submits still advance done_seq
  assert.equal(await g.recover('past the budget'), false);
  assert.equal(g.stats.gpuUnavailable, true);
  sc.run(g, 9);
  await g.idle();
  assert.equal(sc.dv.getBigUint64(ARENA + 16, true), 9n);
  assert.match(logs.find((m) => /exhausted/.test(m)), /exhausted \(3 attempts\)/);
  assert.deepEqual(errors, []);
  for (const d of devices) d.destroy();
});

test('a device that stayed up refunds the recovery budget: a later loss gets a fresh device instead of the fallback', async () => {
  const mem = new ArrayBuffer(1 << 20), ARENA = 0x10000, CMD = 0x11000;
  const sc = bufferScene(mem, ARENA, CMD);
  const g = await createGpu({
    gpu: create([]), memory: () => mem, log: () => {},
    env: { XNU_GPU_MAX_RECOVERY: '1', XNU_GPU_MAX_FRESH: '0', XNU_GPU_FRESH_DELAY_MS: '0', XNU_GPU_STABLE_MS: '0' },
  });
  g.submit(BigInt(ARENA), BigInt(0x10000), 0n, 2n);
  assert.equal(await g.recover('first'), true);   // the whole budget (1) is spent
  const e1 = g.epoch, d1 = g.device;
  d1.destroy();
  await d1.lost;   // a loss after a stable device: the budget starts again
  assert.ok(g.epoch > e1);
  assert.equal(await g.recover('after refund'), true);
  assert.notEqual(g.device, d1);
  assert.equal(g.stats.gpuUnavailable, false);
  sc.run(g, 3);
  await g.idle();
  assert.equal(sc.dv.getBigUint64(ARENA + 16, true), 3n);
  g.device.destroy();
});

test('a snapshot after the device is gone completes: no AbortError, the last read-back frame is saved and marked stale', async () => {
  const mem = new ArrayBuffer(1 << 20), u8 = new Uint8Array(mem), dv = new DataView(mem);
  const ARENA = 0x10000, SURF = 0x40000, CMD = 0x11000, W = 4, H = 4, BPR = 16;
  dv.setUint32(ARENA, 0x4757324d, true);
  dv.setUint32(ARENA + 4, 1, true);
  for (let i = 0; i < W * H; i++) { u8[SURF + i * 4] = 0x11; u8[SURF + i * 4 + 1] = 0x22; u8[SURF + i * 4 + 2] = 0x33; u8[SURF + i * 4 + 3] = 0xff; }
  let lastFb = null;
  const g = await createGpu({
    gpu: create([]), memory: () => mem, log: () => {}, pixelsMs: 0,
    env: { XNU_GPU_MAX_RECOVERY: '0' },
    onPixels: (bgra, w, h) => { lastFb = { format: 'bgra8', width: w, height: h, stride: w * 4, pixels: bgra.slice(0, w * h * 4) }; },
  });
  g.submit(BigInt(ARENA), BigInt(0x10000), 0n, 2n);
  g.submit(BigInt(SURF), BigInt(BPR * H), 0n, 1n);
  const batch = encode([[1, 1, 64, ARENA + 0x400], [3, 2, 2, 80, W, H, 1, 1, 1, 1, 5, SURF, BPR]]);
  u8.set(batch, CMD);
  g.submit(BigInt(CMD), BigInt(batch.length), BigInt(ARENA), 1n);
  await g.idle();
  g.surfaceCpu(SURF, BPR * H, 1);
  assert.equal(g.present(SURF, W, H, BPR, 0x42475241), true);
  await g.idle();
  await g.flushPixels();
  assert.ok(lastFb && lastFb.pixels[0] === 0x11, 'a frame was read back while the device was alive');

  // the textures of a save made while the device was alive: the device dies before they are read (the v3 run's AbortError)
  const live = await g.save();
  assert.equal(live.lost, undefined);
  g.device.destroy();
  await g.device.lost;
  assert.ok(live.textureBytes > 0, 'the scene has a texture to read back');
  await assert.rejects(async () => { for await (const _ of live.textures()) { /* drain */ } }, (e) => e.gpuLost === true && /GPU was lost/.test(e.message));

  assert.equal(await g.recover('gone'), false);
  assert.equal(g.stats.gpuUnavailable, true);
  await g.idle();
  const saved = await g.save();   // used to throw AbortError from the texture read-back's mapAsync
  assert.ok(saved.lost, 'save() names the loss instead of reading a dead device');
  assert.equal(saved.json, undefined);

  // what the kernel then hands the writer: memory without GPU state, the stale frame
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recover-snap-'));
  try {
    const file = path.join(dir, 's'), stamp = { kernel: 'k', kwemu: 'e', host: 'h', dramMiB: 1 };
    const memory = new Uint8Array(1 << 20); memory.fill(7, 0, 4096);
    await saveSnapshot(file, { meta: { version: 2, to: '1', memBytes: memory.length }, memory, jit: [], gpu: null, fb: lastFb }, {
      diskFile: null, diskMode: 'none', stamp, extra: { fbSource: 'gpu', fbStale: true, gpuStateLost: saved.lost },
    });
    const s = openSnapshot(file, { stamp, diskFile: null });
    assert.equal(s.refused, undefined);
    assert.equal(s.meta.extra.fbStale, true);
    assert.ok(s.meta.extra.gpuStateLost);
    assert.equal(s.meta.gpu, null);
    const fd = fs.openSync(file, 'r');
    try {
      const fb = sf.readFb({ size: fs.fstatSync(fd).size, read: (n, pos) => { const b = Buffer.alloc(n); fs.readSync(fd, b, 0, n, pos); return new Uint8Array(b); } }, s.meta, { codec });
      assert.equal(fb.width, W);
      assert.equal(fb.height, H);
      assert.ok(fb.pixels.byteLength === W * H * 4 && fb.pixels.some((v) => v !== 0), 'non-empty fb bytes');
      assert.deepEqual([...fb.pixels.subarray(0, 4)], [...lastFb.pixels.subarray(0, 4)]);
    } finally { fs.closeSync(fd); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
