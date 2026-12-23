// The two SecurityAgent shaders macOS Studio once dropped (docs/shader-translation.md), translated now, and what must still be refused.
// They are the guest's shaders, so they are read from a translation cache's refused/ (host/gpu.mjs keepRefused) and the test skips without it:
//   XNU_DROPS=work/gpu-cache node --test tests/gpu/refused-shaders.test.mjs        (XNU_DROPS defaults to work/gpu-cache if there)
// The broken shader is the real one with one instruction added (llvm-dis and llvm-as, LLVM 18 or newer, on PATH).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { airwgsl, root } from './harness.mjs';

const dir = process.env.XNU_DROPS ?? path.join(root, 'work/gpu-cache');
const refused = path.join(dir, 'refused');
const have = (fn) => { try { return fs.readdirSync(refused).filter((f) => f.endsWith('.json')).map((f) => path.join(refused, f)).filter((f) => fn(JSON.parse(fs.readFileSync(f)))); } catch { return []; } };
const names = (r) => r.modules.map((m) => m.function).join('+');
const [effect] = have((r) => names(r).startsWith('custom_effect_vertex+custom_effect_fragment')), [mask] = have((r) => names(r) === 'mask__vertex+mask_color_fragment');
const tool = (n) => { for (const c of [n, `${n}-19`, `${n}-18`, `${n}-20`]) { try { execFileSync(c, ['--version'], { stdio: 'ignore' }); return c; } catch {} } return null; };
const skip = effect && mask ? false : `no refused custom_effect/mask_color shaders under ${refused}`;

let aw;
const compile = (req, air) => {
  if (!aw) throw new Error('module not made');
  const ps = [Buffer.from(JSON.stringify(req)), air].map((b) => { const p = aw.m2w_alloc(b.length); new Uint8Array(aw.memory.buffer, p, b.length).set(b); return [p, b.length]; });
  aw.m2w_compile(...ps.flat());
  return JSON.parse(new TextDecoder().decode(new Uint8Array(aw.memory.buffer, aw.m2w_result_ptr(), aw.m2w_result_len())));
};
const load = (f) => ({ req: JSON.parse(fs.readFileSync(f)), air: fs.readFileSync(f.replace(/json$/, 'air')) });

test.before(async () => { if (!skip) aw = (await WebAssembly.instantiate(airwgsl(), {})).instance.exports; });

test('custom_effect_fragment (a texture handle stored in a local object nothing reads back) translates', { skip }, () => {
  const { req, air } = load(effect), r = compile(req, air);
  assert.ok(r.ok, r.refusal ?? r.error);
  assert.deepEqual(r.wgsl.map((w) => w.stage).sort(), ['fragment', 'vertex']);
  const fs_ = r.wgsl.find((w) => w.stage === 'fragment').source;
  assert.match(fs_, /@fragment/); assert.match(fs_, /discard/);
});

test('custom_effect_fragment is refused again when the stored pointer is read back', { skip: skip || (tool('llvm-dis') && tool('llvm-as') ? false : 'no llvm-dis/llvm-as') }, () => {
  const { req, air } = load(effect), t = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-'));
  try {
    const linked = req.modules.findIndex((m) => m.function === 'distanceGradient_v1'), m = req.modules[linked];
    fs.writeFileSync(path.join(t, 'f.bc'), air.subarray(m.off, m.off + m.len));
    execFileSync(tool('llvm-dis'), [path.join(t, 'f.bc'), '-o', path.join(t, 'f.ll')]);
    let ll = fs.readFileSync(path.join(t, 'f.ll'), 'utf8');
    const store = /^(\s*)store ptr addrspace\(1\) %4, ptr (%\d+), align 8\n/m.exec(ll);
    assert.ok(store, 'the pointer store is in the module');
    // the 8 bytes just stored are read as an integer that decides the discard (an unused load would be dropped before the emitter)
    ll = ll.replace(store[0], `${store[0]}${store[1]}%readback = load i64, ptr ${store[2]}, align 8\n${store[1]}%rb32 = trunc i64 %readback to i32\n${store[1]}%rbh = uitofp i32 %rb32 to half\n`);
    assert.match(ll, /oeq half %48, 0xH0000/); ll = ll.replace('oeq half %48, 0xH0000', 'oeq half %rbh, 0xH0000');
    fs.writeFileSync(path.join(t, 'g.ll'), ll);
    execFileSync(tool('llvm-as'), [path.join(t, 'g.ll'), '-o', path.join(t, 'g.bc')]);
    const bc = fs.readFileSync(path.join(t, 'g.bc')), mods = req.modules.map((x) => ({ ...x })), parts = [];
    let off = 0;
    req.modules.forEach((x, i) => { const b = i === linked ? bc : air.subarray(x.off, x.off + x.len); mods[i].off = off; mods[i].len = b.length; parts.push(b); off += b.length; });
    const r = compile({ ...req, modules: mods }, Buffer.concat(parts));
    assert.equal(r.ok, false);
    assert.match(r.refusal, /NotImplemented: store ptr: \[compiler:pointer-in-memory\] a pointer stored to memory/);
  } finally { fs.rmSync(t, { recursive: true, force: true }); }
});

test('mask_color_fragment (early fragment tests and a discard) is exact only where depth and stencil cannot show the order', { skip }, () => {
  const { req, air } = load(mask);
  assert.equal(req.stencil_format, 253, 'the pass has a stencil attachment');
  for (const v of [undefined, true]) {   // not known, or the draw can write depth or stencil: refused, as before
    const r = compile({ ...req, ...(v === undefined ? {} : { depth_stencil_writes: v }) }, air);
    assert.equal(r.ok, false, `depth_stencil_writes ${v}`);
    assert.match(r.refusal, /\[compiler:early-fragment-tests\] early fragment tests with a call of air\.discard_fragment/);
  }
  const r = compile({ ...req, depth_stencil_writes: false }, air);
  assert.ok(r.ok, r.refusal ?? r.error);
  assert.match(r.wgsl.find((w) => w.stage === 'fragment').source, /discard/);
  const none = compile({ ...req, depth_format: 0, stencil_format: 0 }, air);   // no depth or stencil attachment: nothing to show it
  assert.ok(none.ok, none.refusal ?? none.error);
});

test('the host says whether a draw can write depth or stencil', { skip: false }, async () => {
  const { depthStencilWrites } = await import('../../host/gpu.mjs');
  const keep = { compare: 'always', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep', rmask: 255, wmask: 255 };
  assert.equal(depthStencilWrites(null), false);
  assert.equal(depthStencilWrites({ format: 'stencil8', ds: null }), false);
  assert.equal(depthStencilWrites({ format: 'stencil8', ds: { write: true, front: keep, back: keep } }), false);   // (no depth in stencil8)
  assert.equal(depthStencilWrites({ format: 'depth32float', ds: { write: true } }), true);
  assert.equal(depthStencilWrites({ format: 'depth32float', ds: { write: false } }), false);
  assert.equal(depthStencilWrites({ format: 'stencil8', ds: { front: { ...keep, passOp: 'replace' }, back: keep } }), true);
  assert.equal(depthStencilWrites({ format: 'stencil8', ds: { front: { ...keep, passOp: 'replace', wmask: 0 }, back: null } }), false);
});
