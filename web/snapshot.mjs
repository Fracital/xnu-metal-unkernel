// Machine snapshots in the page's Worker: save the whole running machine into OPFS, resume it after a reload (web/worker.mjs).
// The container is host/snapfile.mjs (shared with Node); here: gzip parts (CompressionStream), the fast checksum (host/fasthash.mjs),
// the file in OPFS (FileSystemSyncAccessHandle), and the stamp that says which machine a file belongs to.
//
// Memory: every 16 KiB page that is not zero (no kernel-side list of the pages in use: the whole memory is looked at).
// The disk: web/lazydisk.mjs's OPFS overlay is sealed at the save (a block written after it goes to a new slot), and the stamp names the
// seal; a resume cuts the overlay back to it. A snapshot is refused when its disk, the kernel build, the host code, the browser's GPU
// or the boot options are not the saved ones; nothing is changed before every check has passed.
import { fastHash } from '../host/fasthash.mjs';
import * as snapfile from '../host/snapfile.mjs';
import { hotFetchBytes } from './hotloader.mjs';

const { writeSnapshot, checkSnapshot, memoryWriter, readJit, readGpu, savedBytes, planesFromJson, drive, MAGIC, SUM, TAIL } = snapfile;
export const readFb = typeof snapfile.readFb === 'function' ? snapfile.readFb : () => null;
export const fbToRgba = typeof snapfile.fbToRgba === 'function' ? snapfile.fbToRgba : null;

export const FILE = 'machine.snap';
export { savedBytes, planesFromJson, memoryWriter, readJit, readGpu };

// Read only GPU blob 0 (JSON header) to compare facts before mutating guest memory with k.restore().
export async function readGpuFacts(src, meta, { codec: c = codec } = {}) {
  const sizes = meta?.gpu?.sizes;
  if (!Array.isArray(sizes) || !sizes.length || !Array.isArray(meta?.mem)) return null;
  const [rawLen, zLen] = sizes[0];
  if (!rawLen || !zLen) return null;
  let pos = MAGIC.length;
  for (const part of meta.mem) pos += part[0];
  pos += meta.jit?.zLen ?? 0;
  const d = await c.decompress(src.read(zLen, pos), rawLen);
  if (d.length !== rawLen) throw new Error('the GPU state header is damaged');
  const parsed = JSON.parse(new TextDecoder().decode(d));
  return parsed?.facts ?? null;
}

async function through(u8, Stream) {
  const s = new Stream('gzip'), w = s.writable.getWriter();
  const fed = (async () => { await w.write(u8); await w.close(); })();
  const out = new Uint8Array(await new Response(s.readable).arrayBuffer());
  await fed;
  return out;
}
export const codec = { name: 'gzip', sync: false, compress: (u8) => through(u8, CompressionStream), decompress: (u8) => through(u8, DecompressionStream) };
export const hash = { name: 'fast256', create: fastHash };

const sha = async (u8) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', u8)), (x) => x.toString(16).padStart(2, '0')).join('').slice(0, 16);

// the host code a saved fiber's state and the header depend on (what the Worker imports), by content
const CODE = ['host/kernel.mjs', 'host/sysregs.mjs', 'host/wasmsig.mjs', 'host/gpu.mjs', 'host/gpustate.mjs', 'host/formats.mjs', 'host/planes.mjs', 'host/snapshot.mjs', 'host/snapfile.mjs', 'host/fasthash.mjs',
  'web/worker.mjs', 'web/snapshot.mjs', 'web/lazydisk.mjs', 'web/gpu-worker.mjs',
  // several CPUs: what the other CPUs' Workers and the stop/park protocol are made of
  'host/smp/smp.mjs', 'host/smp/layout.mjs', 'host/smp/clock.mjs', 'host/smp/rpc.mjs', 'host/smp/kernel-cpu.mjs', 'host/smp/gpu-channel.mjs'];
export async function codeHash() {
  const parts = await Promise.all(CODE.map(async (f) => sha(new Uint8Array(await (await fetch(new URL('../' + f, import.meta.url))).arrayBuffer()))));
  return sha(new TextEncoder().encode(parts.join()));
}

const IGNORED_ENV = new Set(['XNU_TIMEOUT', 'XNU_STATS_MS', 'XNU_YIELD']);
// what a saved machine belongs to
async function hasLocalSnapshot() {
  try {
    const dir = await navigator.storage.getDirectory();
    await dir.getFileHandle(FILE);
    return true;
  } catch {
    return false;
  }
}
export async function machineStamp({ kernel, kwemu, env, wisp, gpu, adapter, disk, mode, smp = null }) {
  const needCode = await hasLocalSnapshot();
  return {
    // several CPUs: how many, and the build of the other CPUs' modules (a machine saved with another count or build is not resumed)
    cpus: smp?.ncpus ?? 0, smpBuild: smp?.others ? `${await sha(smp.others.kernel)}+${await sha(smp.others.kwemu)}` : null,
    kind: 'page', kernel: await sha(kernel), kwemu: kwemu ? await sha(kwemu) : null, code: needCode ? await codeHash() : null,
    env: await sha(new TextEncoder().encode(JSON.stringify(Object.entries(env).filter(([k]) => !IGNORED_ENV.has(k)).sort()))),
    net: !!wisp, gpu: gpu ? { adapter, facts: gpu.facts } : null, disk, mode,
  };
}

async function openFile(name, create) {
  const dir = await navigator.storage.getDirectory();
  const fh = await dir.getFileHandle(name, { create });
  for (let i = 0; ; i++) {
    try { return await fh.createSyncAccessHandle(); }
    catch (e) { if (e.name !== 'NoModificationAllowedError' || i >= 50) throw e; await new Promise((r) => setTimeout(r, 100)); }
  }
}
const asSource = (h) => ({ size: h.getSize(), read(len, pos) { const b = new Uint8Array(len); if (h.read(b, { at: pos }) !== len) throw new Error('the file ends early'); return b; } });

// Write the machine (state from kernel.requestSnapshot) into OPFS: tmp file, then it replaces FILE. -> { ms, raw, packed, runs, bytes, gpuMs }
export async function saveMachine(state, { stamp, extra, disk }) {
  const t0 = performance.now(), id = Array.from(crypto.getRandomValues(new Uint8Array(6)), (x) => x.toString(16).padStart(2, '0')).join('');
  const tmp = `${FILE}.${id}.part`, dir = await navigator.storage.getDirectory(), h = await openFile(tmp, true);
  let at = 0, closed = false;
  try {
    h.truncate(0);
    const out = (b) => { for (let w = 0; w < b.length;) { const n = h.write(b.subarray(w), { at: at + w }); if (!n) throw new Error('OPFS wrote nothing (is the disk full?)'); w += n; } at += b.length; };
    const r = await drive(writeSnapshot(state, { codec, hash, out, id, stamp, extra, disk }));
    h.flush(); h.close(); closed = true;
    await dir.removeEntry(FILE).catch(() => {});
    await (await dir.getFileHandle(tmp)).move(FILE);
    return { ...r, bytes: at, ms: performance.now() - t0, id };
  } catch (e) {
    if (!closed) try { h.close(); } catch {}
    await dir.removeEntry(tmp).catch(() => {});
    throw e;
  }
}

// { meta, src, close } of the saved machine if it may be resumed here and now, or { refused: why }; changes nothing.
export async function openMachine({ stamp, disk }) {
  let h;
  try { h = await openFile(FILE, false); } catch (e) { return { refused: e.name === 'NotFoundError' ? 'no snapshot' : `cannot open it: ${e.message}` }; }
  const src = asSource(h), r = checkSnapshot(src, { codec, hash, stamp, disk: (meta) => (meta.disk ? disk(meta.disk) : 'it was saved without a disk') });
  if (r.refused) { h.close(); return r; }
  return { meta: r.meta, src, close: () => h.close() };
}
// Fetch and validate a pre-booted server snapshot (kind='server', gpu=null, baked disk).
export async function openUrlSnapshot(url, { stamp, diskManifestSha = null, onProgress = null }) {
  try {
    const buf = await hotFetchBytes(url, onProgress);
    const size = buf.byteLength;
    if (size < MAGIC.length + TAIL) return { refused: 'not a snapshot (too short)' };
    if (new TextDecoder().decode(buf.subarray(0, 8)) !== MAGIC) return { refused: 'not a snapshot' };
    const sum = hash.create();
    sum.update(buf.subarray(0, size - SUM));
    const tail = buf.subarray(size - TAIL, size);
    const got = sum.digest();
    for (let i = 0; i < SUM; i++) {
      if (got[i] !== tail[4 + i]) return { refused: 'damaged (its checksum differs)' };
    }
    const hlen = new DataView(tail.buffer, tail.byteOffset, 4).getUint32(0, true);
    const meta = JSON.parse(new TextDecoder().decode(buf.subarray(size - TAIL - hlen, size - TAIL)));
    if (meta.version !== 2) return { refused: `snapshot version ${meta.version}` };
    if (meta.codec !== codec.name || meta.hash !== hash.name) {
      return { refused: `another host's file (${meta.codec}/${meta.hash}, here ${codec.name}/${hash.name})` };
    }
    const ms = meta.stamp || {};
    if (ms.kind !== 'server') return { refused: `not a server snapshot (kind=${ms.kind})` };
    if (ms.cpus !== stamp.cpus) return { refused: `cpus mismatch (saved ${ms.cpus}, now ${stamp.cpus})` };
    if (ms.smpBuild !== stamp.smpBuild) return { refused: `smpBuild mismatch` };
    if (ms.kernel !== stamp.kernel) return { refused: `kernel mismatch` };
    if (ms.kwemu !== stamp.kwemu) return { refused: `kwemu mismatch` };
    const modeOk = ms.mode === stamp.mode || (ms.mode === 'multi' && stamp.mode === 'auto');
    if (!modeOk) return { refused: `mode mismatch (saved ${ms.mode}, now ${stamp.mode})` };
    if (diskManifestSha) {
      const want = String(diskManifestSha).slice(0, 16);
      const got = typeof meta.disk?.manifestSha === 'string' ? meta.disk.manifestSha.slice(0, 16) : null;
      if (got !== want) {
        return { refused: `disk manifest mismatch (snapshot ${got ?? 'none'}, bundle ${want})` };
      }
    }
    const src = { size, read: (len, pos) => buf.subarray(pos, pos + len) };
    return { meta, src, isServer: true, close() {} };
  } catch (e) {
    return { refused: `failed to load url snapshot (${e?.message || e})` };
  }
}

export async function removeMachine() { const dir = await navigator.storage.getDirectory(); await dir.removeEntry(FILE).catch(() => {}); }
