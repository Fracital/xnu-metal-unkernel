// Disks read where they are, on demand (Worker only: everything here is
// synchronous, like the kernel's disk calls):
//   - a picked file (FileReaderSync), or a URL (synchronous XHR with Range
//     requests; the server must allow them, and CORS if it is another origin);
//   - raw images as they are, and Apple disk images (UDIF .dmg: make-disk.sh's
//     UDZO) by their block table: a read inflates only the chunks it touches
//     (fflate, synchronous; ~1 MiB chunks, kept in an LRU cache).
// Writes go to an overlay of 4 KiB blocks: in memory, or (persist) in OPFS
// (overlay-NAME: block data appended, plus an index file), so a device never
// imports the whole 4-24 GB image before booting and keeps its changes.
//
// A read cache (web/diskcache.mjs, `cache`: an OPFS data/index pair) sits between the guest and the source:
// granules are fetched once (with read-ahead), then read locally, also on the next boot.
//
//   const dev = lazyDisk(source, { name, ro, persist, cache })   // source: File | URL string
//   dev.read(u8, pos) / dev.write(u8, pos) / dev.size / dev.stats() / dev.close()
import { unzlibSync } from './lib/fflate.mjs';
import { diskCache, sampleHash } from './diskcache.mjs';

const SECTOR = 512, BLOCK = 4096;
const T_ZERO = 0x00000000, T_RAW = 0x00000001, T_FREE = 0x00000002, T_ZLIB = 0x80000005, T_COMMENT = 0x7ffffffe, T_END = 0xffffffff;

// synchronous byte sources: at(pos, len) -> Uint8Array
function fileSource(file) {
  const fr = new FileReaderSync();
  return { size: file.size, name: file.name, at: (pos, len) => new Uint8Array(fr.readAsArrayBuffer(file.slice(pos, pos + len))) };
}
function urlSource(url) {
  const req = (method, headers = {}) => {
    const x = new XMLHttpRequest();
    x.open(method, url, false);
    if (method === 'GET') x.responseType = 'arraybuffer';
    for (const [k, v] of Object.entries(headers)) x.setRequestHeader(k, v);
    x.send();
    return x;
  };
  const h = req('HEAD');
  const size = Number(h.getResponseHeader('Content-Length'));
  if (h.status !== 200 || !size) throw new Error(`${url}: HTTP ${h.status}, no size`);
  let fetched = 0, requests = 0, ms = 0, slow = 0, longest = 0;
  return {
    size, name: decodeURIComponent(new URL(url).pathname.split('/').pop() || 'disk'),
    at(pos, len) {
      const t0 = performance.now();
      const x = req('GET', { Range: `bytes=${pos}-${pos + len - 1}` });
      const dt = performance.now() - t0; requests++; ms += dt; if (dt > 10) slow++; if (dt > longest) longest = dt;
      if (x.status !== 206) throw new Error(`${url}: HTTP ${x.status} for a range request (the server must send 206)`);
      fetched += len;
      return new Uint8Array(x.response);
    },
    fetched: () => fetched,
    timing: () => ({ requests, ms: Math.round(ms), over10ms: slow, longestMs: Math.round(longest) }),
  };
}

// UDIF: the koly trailer -> the plist's blkx tables -> runs sorted by sector
function udifRuns(src) {
  const koly = src.at(src.size - 512, 512);
  if (String.fromCharCode(...koly.subarray(0, 4)) !== 'koly') return null;
  const k = new DataView(koly.buffer, koly.byteOffset, 512);
  const dataFork = Number(k.getBigUint64(0x18));
  const xmlOff = Number(k.getBigUint64(0xd8)), xmlLen = Number(k.getBigUint64(0xe0));
  const sectors = Number(k.getBigUint64(0x1ec));
  const xml = new TextDecoder().decode(src.at(xmlOff, xmlLen));
  const blkx = xml.match(/<key>blkx<\/key>\s*<array>([\s\S]*?)<\/array>/);
  if (!blkx) throw new Error('UDIF property list without blkx');
  const runs = [];
  for (const m of blkx[1].matchAll(/<key>Data<\/key>\s*<data>([\s\S]*?)<\/data>/g)) {
    const bin = atob(m[1].replace(/\s+/g, ''));
    const t = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) t[i] = bin.charCodeAt(i);
    const d = new DataView(t.buffer);
    if (d.getUint32(0) !== 0x6d697368) throw new Error('bad mish block table');
    const first = Number(d.getBigUint64(8)), dataOff = Number(d.getBigUint64(24)), n = d.getUint32(200);
    for (let i = 0; i < n; i++) {
      const o = 204 + i * 40, type = d.getUint32(o);
      if (type === T_END) break;
      if (type === T_COMMENT) continue;
      if (type !== T_ZERO && type !== T_FREE && type !== T_RAW && type !== T_ZLIB) {
        throw new Error(`UDIF chunk type 0x${type.toString(16)} is not handled (make the image with -format UDZO)`);
      }
      runs.push({ type, sector: first + Number(d.getBigUint64(o + 8)), count: Number(d.getBigUint64(o + 16)),
        off: dataFork + dataOff + Number(d.getBigUint64(o + 24)), len: Number(d.getBigUint64(o + 32)) });
    }
  }
  runs.sort((a, b) => a.sector - b.sector);
  return { runs, sectors };
}

const sleepBuf = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;
const syncSleep = (ms) => {
  if (sleepBuf && typeof Atomics?.wait === 'function') {
    try { Atomics.wait(sleepBuf, 0, 0, ms); return; } catch {}
  }
  const end = performance.now() + ms;
  while (performance.now() < end) {}
};

// Compact synchronous SHA-256 returning lowercase 64-char hex (used for manifest generation ID).
const SHA256_K = new Uint32Array([
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2,
]);
function sha256HexSync(str) {
  const bytes = new TextEncoder().encode(str);
  const len = bytes.length;
  const bitLen = len * 8;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(paddedLen - 4, bitLen >>> 0, false);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, '0')).join('');
}

// vibeOS v1 brotli-compressed block bundle source (manifest.json + chunks/<sha256>.bin)
function chunkedBlockSource(url) {
  const x = new XMLHttpRequest();
  x.open('GET', url, false);
  try { x.setRequestHeader('Cache-Control', 'no-cache'); } catch {}
  x.send();
  if (x.status !== 200) throw new Error(`${url}: HTTP ${x.status}`);
  const manifestText = x.responseText;
  const manifestSha = sha256HexSync(manifestText);
  const manifestGen = manifestSha.slice(0, 16);
  const man = JSON.parse(manifestText);
  const baseUrl = new URL('.', new URL(url, self.location?.href)).href;
  const chunkDir = man.chunkDir || 'chunks';
  const chunkSize = Number(man.chunkSize);
  const size = Number(man.virtualSize);
  const blocks = man.blocks;
  if (!(chunkSize > 0) || !(size > 0) || !Array.isArray(blocks)) {
    throw new Error(`${url}: invalid os-bundle manifest (chunkSize=${chunkSize}, virtualSize=${size})`);
  }
  const expectedBlocks = Math.ceil(size / chunkSize);
  if (blocks.length < expectedBlocks) {
    throw new Error(`${url}: incomplete os-bundle manifest (blocks=${blocks.length}, expected>=${expectedBlocks})`);
  }
  const uniqSet = new Set();
  for (let i = 0; i < blocks.length; i++) {
    const h = blocks[i];
    if (h === null || h === undefined) continue;
    if (typeof h !== 'string' || !/^[0-9a-f]{64}$/i.test(h)) {
      throw new Error(`${url}: invalid block hash at index ${i}`);
    }
    uniqSet.add(h);
  }
  if (man.uniqueChunks !== undefined && uniqSet.size !== Number(man.uniqueChunks)) {
    throw new Error(`${url}: manifest inconsistency (uniqueChunks=${man.uniqueChunks}, actual=${uniqSet.size})`);
  }
  const hotBlocks = Array.isArray(man.hotBlocks) ? man.hotBlocks : [];
  let fetched = 0, requests = 0, ms = 0, slow = 0, longest = 0;
  let lastBlkStats = null;
  let wsMismatchError = null;
  let blkBc = null;
  try {
    if (typeof BroadcastChannel === 'function') blkBc = new BroadcastChannel('xnu-blk-stats');
  } catch {}
  const chunkQuery = `?v=${encodeURIComponent(manifestGen)}`;
  const hinted = new Set();
  const hintFrom = (startIdx, count = 16) => {
    if (wsWorker && !wsFailed) return;
    if (typeof self?.postMessage !== 'function') return;
    const urls = [];
    for (let i = startIdx; i < blocks.length && urls.length < count; i++) {
      const h = blocks[i];
      if (!h || hinted.has(h)) continue;
      hinted.add(h);
      urls.push(`${baseUrl}${chunkDir}/${h}.bin${chunkQuery}`);
    }
    if (urls.length) self.postMessage({ type: 'prefetch', urls });
  };
  const fetchBlockXhr = (idx) => {
    const hash = blocks[idx];
    if (!hash) return null;
    hinted.add(hash);
    hintFrom(idx + 1, 8);
    const chunkUrl = `${baseUrl}${chunkDir}/${hash}.bin${chunkQuery}`;
    const backoffs = [100, 250, 500, 1000];
    let lastErr = null;
    const t0 = performance.now();
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const rx = new XMLHttpRequest();
        rx.open('GET', chunkUrl, false);
        rx.responseType = 'arraybuffer';
        rx.send();
        if (rx.status === 200) {
          const dt = performance.now() - t0; requests++; ms += dt; if (dt > 10) slow++; if (dt > longest) longest = dt;
          fetched += rx.response.byteLength;
          return new Uint8Array(rx.response);
        }
        lastErr = new Error(`${chunkDir}/${hash}.bin${chunkQuery}: HTTP ${rx.status}`);
        if (rx.status !== 0 && rx.status !== 429 && rx.status !== 500 && rx.status !== 502 && rx.status !== 503 && rx.status !== 504) {
          throw lastErr;
        }
      } catch (e) {
        lastErr = e;
        if (e && e.message && /HTTP (?!0|429|500|502|503|504)\d+/.test(e.message)) throw e;
      }
      if (attempt < 4) syncSleep(backoffs[attempt]);
    }
    const dt = performance.now() - t0; requests++; ms += dt; if (dt > 10) slow++; if (dt > longest) longest = dt;
    throw lastErr || new Error(`${chunkDir}/${hash}.bin${chunkQuery}: failed after 5 attempts`);
  };
  // Optional multiplexed WebSocket block stream (os-bundle via /macos-studio/blk).
  // Automatically falls back to synchronous XHR if unavailable or disconnected.
  let wsWorker = null;
  let wsCtrl = null;
  let wsData = null;
  let wsFailed = false;
  let wsConsecutiveErrors = 0;
  const canUseBlkWs =
    typeof SharedArrayBuffer === 'function' &&
    typeof Atomics === 'object' &&
    typeof Atomics.wait === 'function' &&
    typeof Worker === 'function' &&
    /\/macos-studio\/os-bundle\/manifest\.json(?:\?|$)/.test(url);
  if (canUseBlkWs) {
    try {
      const abs = new URL(url, self.location?.href);
      const wsProto = abs.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${wsProto}//${abs.host}/macos-studio/blk`;
      const sab = new SharedArrayBuffer(64 + chunkSize);
      wsCtrl = new Int32Array(sab, 0, 8);
      wsData = new Uint8Array(sab, 64, chunkSize);
      wsWorker = new Worker(new URL('./blk-worker.mjs', import.meta.url), { type: 'module' });
      wsWorker.onmessage = (ev) => {
        const m = ev.data;
        if (m?.type === 'blkMismatch') {
          wsMismatchError = new Error(
            `os-bundle generation mismatch at block ${m.idx}: manifest(${manifestGen}) expects ${m.expected}, server returned ${m.got}`
          );
          wsFailed = true;
          try { wsWorker?.postMessage({ type: 'close' }); wsWorker?.terminate(); } catch {}
          wsWorker = null;
          if (typeof self?.postMessage === 'function') self.postMessage(m);
          return;
        }
        if (m?.type === 'blkStats') {
          lastBlkStats = m;
          const payload = {
            type: 'blkStats',
            cachedBlocks: m.cachedBlocks,
            totalNonZero: m.totalNonZero,
            diskCacheHits: m.diskCacheHits,
            rawBytes: m.rawBytes,
            wireBytes: m.wireBytes,
            mbps: m.mbps,
          };
          if (typeof self?.postMessage === 'function') {
            self.postMessage(payload);
          }
          try { blkBc?.postMessage(payload); } catch {}
        }
      };
      wsWorker.postMessage({
        type: 'init',
        wsUrl,
        chunkSize,
        sab,
        cacheBytes: 2 * 1024 * 1024 * 1024,
        manifestSha: manifestGen,
        expectedBlocks: blocks.length,
        blocks,
        hotBlocks,
      });
    } catch {
      wsWorker = null;
      wsFailed = true;
    }
  }
  if (!wsWorker || wsFailed) {
    hintFrom(0, 24);
  }
  const fetchBlock = (idx) => {
    const hash = blocks[idx];
    if (!hash) return null;
    if (wsWorker && !wsFailed) {
      const t0 = performance.now();
      Atomics.store(wsCtrl, 1, idx >>> 0);
      Atomics.store(wsCtrl, 0, 1);
      wsWorker.postMessage({ type: 'fetch' });
      const wr = Atomics.wait(wsCtrl, 0, 1, 15000);
      const st = Atomics.load(wsCtrl, 0);
      const dt = performance.now() - t0;
      if (wr !== 'timed-out' && st === 2) {
        wsConsecutiveErrors = 0;
        requests++; ms += dt; if (dt > 10) slow++; if (dt > longest) longest = dt;
        const flags = Atomics.load(wsCtrl, 2);
        const len = Atomics.load(wsCtrl, 3);
        Atomics.store(wsCtrl, 0, 0);
        if (flags === 2 || len === 0) return null;
        fetched += len;
        return wsData.slice(0, len);
      }
      wsConsecutiveErrors++;
      Atomics.store(wsCtrl, 0, 0);
      if (wsConsecutiveErrors >= 3 || wsMismatchError) {
        // Disable WS path permanently after 3 consecutive timeouts/errors or any hash mismatch.
        wsFailed = true;
        try { wsWorker?.postMessage({ type: 'close' }); wsWorker?.terminate(); } catch {}
        wsWorker = null;
      }
    }
    try {
      return fetchBlockXhr(idx);
    } catch (e) {
      if (wsMismatchError) throw wsMismatchError;
      throw e;
    }
  };
  return {
    isChunked: true,
    size,
    chunkSize,
    blocks,
    manifestSha,
    manifestGen,
    name: man.id || 'disk',
    fetchBlock,
    at(pos, len) {
      const out = new Uint8Array(len);
      const end = pos + len;
      let b = Math.floor(pos / chunkSize);
      while (b * chunkSize < end && b < blocks.length) {
        const bs = b * chunkSize;
        const s = Math.max(pos, bs);
        const e = Math.min(end, bs + chunkSize);
        const data = fetchBlock(b);
        if (data) out.set(data.subarray(s - bs, e - bs), s - pos);
        b++;
      }
      return out;
    },
    fetched: () => Math.max(fetched, lastBlkStats?.rawBytes || 0),
    timing: () => ({ requests, ms: Math.round(ms), over10ms: slow, longestMs: Math.round(longest) }),
  };
}

export function lazyDisk(source, { name = null, ro = false, persist = null, cache: cacheHandles = null, cacheCap = 8 * 2 ** 30, cacheGran = 256 * 1024, cacheMiB = 256 } = {}) {
  const isManifest = typeof source === 'string' && source.split('?')[0].endsWith('/manifest.json');
  const src = isManifest ? chunkedBlockSource(source) : (typeof source === 'string' ? urlSource(source) : fileSource(source));
  const udif = src.isChunked ? null : udifRuns(src);
  const size = udif ? udif.sectors * SECTOR : src.size;
  const st = { reads: 0, inflates: 0, inflatedBytes: 0, cacheHits: 0, overlayBlocks: 0, readMs: 0, readBytes: 0, writes: 0, writeMs: 0, baseReads: 0, baseMs: 0 };

  // inflated chunks, least recently used first (Map keeps insertion order)
  const cache = new Map();
  let cacheBytes = 0;
  const chunk = (r) => {
    let d = cache.get(r);
    if (d) { cache.delete(r); cache.set(r, d); st.cacheHits++; return d; }
    d = r.type === T_RAW ? src.at(r.off, r.count * SECTOR) : unzlibSync(src.at(r.off, r.len));
    if (d.length !== r.count * SECTOR) throw new Error(`UDIF chunk at sector ${r.sector}: ${d.length} bytes, expected ${r.count * SECTOR}`);
    st.inflates++; st.inflatedBytes += d.length;
    cache.set(r, d); cacheBytes += d.length;
    for (const [k, v] of cache) { if (cacheBytes <= cacheMiB * 2 ** 20) break; cache.delete(k); cacheBytes -= v.length; }
    return d;
  };
  const cachedBlock = (idx) => {
    const hash = src.blocks[idx];
    if (!hash) return null;
    let d = cache.get(hash);
    if (d) { cache.delete(hash); cache.set(hash, d); st.cacheHits++; return d; }
    d = src.fetchBlock(idx);
    if (!d) return null;
    st.inflates++; st.inflatedBytes += d.length;
    cache.set(hash, d); cacheBytes += d.length;
    for (const [k, v] of cache) { if (cacheBytes <= cacheMiB * 2 ** 20) break; cache.delete(k); cacheBytes -= v.length; }
    return d;
  };
  // the first run that ends after sector s (binary search)
  const findRun = (s) => {
    const rs = udif.runs;
    let lo = 0, hi = rs.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (rs[mid].sector + rs[mid].count <= s) lo = mid + 1; else hi = mid; }
    return lo;
  };
  function readBase(u8, pos) {
    if (src.isChunked) {
      u8.fill(0);
      const end = pos + u8.length;
      const cs = src.chunkSize;
      for (let b = Math.floor(pos / cs); b * cs < end && b < src.blocks.length; b++) {
        const data = cachedBlock(b);
        if (!data) continue;
        const bs = b * cs;
        const s = Math.max(pos, bs), e = Math.min(end, bs + data.length);
        u8.set(data.subarray(s - bs, e - bs), s - pos);
      }
      return;
    }
    if (!udif) { u8.set(src.at(pos, u8.length)); return; }
    u8.fill(0);   // sectors no run covers read as zeros, like zero-fill runs
    const end = pos + u8.length;
    for (let i = findRun(Math.floor(pos / SECTOR)); i < udif.runs.length; i++) {
      const r = udif.runs[i], rs = r.sector * SECTOR, re = rs + r.count * SECTOR;
      if (rs >= end) break;
      if (r.type === T_ZERO || r.type === T_FREE) continue;
      const s = Math.max(pos, rs), e = Math.min(end, re);
      if (r.type === T_RAW && e - s < r.count * SECTOR) u8.set(src.at(r.off + (s - rs), e - s), s - pos);   // raw: only the bytes asked for
      else u8.set(chunk(r).subarray(s - rs, e - rs), s - pos);
    }
  }

  // the read cache in OPFS (web/diskcache.mjs) over readBase; without handles (or if they fail), readBase itself
  let rc = null;
  if (cacheHandles) {
    try { rc = diskCache(cacheHandles, { size, gran: cacheGran, capBytes: Math.min(cacheCap, cacheHandles.room ?? Infinity), sample: sampleHash(src) }); }
    catch (e) { st.cacheOpenError = String(e); try { cacheHandles.data.close(); cacheHandles.index.close(); } catch {} }
  }
  const fetchBase = (u8, pos) => { const t = performance.now(); st.baseReads++; readBase(u8, pos); st.baseMs += performance.now() - t; };
  const readBaseC = rc ? (u8, pos) => rc.read(u8, pos, fetchBase) : fetchBase;

  // the write overlay: block number -> 4 KiB; persist: an OPFS sync handle triple { data, index, epoch }.
  // Seals (snapshots, web/snapshot.mjs): the data file and the index are append-only up to a seal: a block written again after one gets a
  // new slot (and a new index record, the last record of a block wins), so the overlay as it was at the seal stays intact in the files'
  // first dataBytes / indexBytes. A snapshot names its seal; a resume cuts the files back to it (sealRevert). The seals live in `epoch`.
  const over = new Map();
  let slots = 0, seals = [], sealSlots = 0;
  const loadIndex = (limit = Infinity) => {
    over.clear();
    const n = Math.min(persist.index.getSize(), limit) / 8;
    const idx = new Uint32Array(Math.max(1, n * 2));
    persist.index.read(new Uint8Array(idx.buffer, 0, n * 8), { at: 0 });
    for (let i = 0; i < n; i++) over.set(idx[2 * i], { slot: idx[2 * i + 1] });
    slots = persist.data.getSize() / BLOCK;
  };
  const saveSeals = () => {
    if (!persist.epoch) return;
    const b = new TextEncoder().encode(JSON.stringify({ seals }));
    persist.epoch.truncate(0); persist.epoch.write(b, { at: 0 }); persist.epoch.flush();
    sealSlots = seals.reduce((a, x) => Math.max(a, x.dataBytes / BLOCK), 0);
  };
  if (persist) {
    loadIndex();
    try {
      const n = persist.epoch?.getSize() ?? 0;
      if (n) { const b = new Uint8Array(n); persist.epoch.read(b, { at: 0 }); seals = JSON.parse(new TextDecoder().decode(b)).seals ?? []; }
    } catch { seals = []; }
    sealSlots = seals.reduce((a, x) => Math.max(a, x.dataBytes / BLOCK), 0);
  }
  const overlayGet = (b) => {
    const o = over.get(b);
    if (!o) return null;
    if (!o.data) { o.data = new Uint8Array(BLOCK); persist.data.read(o.data, { at: o.slot * BLOCK }); }
    return o.data;
  };
  const overlayPut = (b, data) => {
    let o = over.get(b);
    if (!o) {
      o = { data };
      if (persist) {
        o.slot = slots++;
        persist.index.write(new Uint8Array(new Uint32Array([b, o.slot]).buffer), { at: persist.index.getSize() });
      }
      over.set(b, o);
    } else if (persist && o.slot < sealSlots) {   // a sealed block: the new contents go to a slot of their own
      o.slot = slots++;
      persist.index.write(new Uint8Array(new Uint32Array([b, o.slot]).buffer), { at: persist.index.getSize() });
    }
    if (persist) persist.data.write(o.data, { at: o.slot * BLOCK });
  };

  const dev = {
    size, ro, name: name || src.name, udif: !!udif,
    manifestSha: src.manifestSha ?? null,
    manifestGen: src.manifestGen ?? null,
    read(u8, pos) {
      st.reads++;
      const t0 = performance.now();
      // blocks all in the overlay need no base read
      let all = over.size > 0;
      if (all) for (let b = Math.floor(pos / BLOCK); b * BLOCK < pos + u8.length; b++) if (!over.has(b)) { all = false; break; }
      if (!all) readBaseC(u8, pos);
      if (over.size) for (let b = Math.floor(pos / BLOCK); b * BLOCK < pos + u8.length; b++) {
        const o = overlayGet(b); if (!o) continue;
        const s = Math.max(pos, b * BLOCK), e = Math.min(pos + u8.length, (b + 1) * BLOCK);
        u8.set(o.subarray(s - b * BLOCK, e - b * BLOCK), s - pos);
      }
      st.readMs += performance.now() - t0; st.readBytes += u8.length;
      return u8.length;
    },
    write(u8, pos) {
      st.writes++;
      const t0 = performance.now();
      for (let b = Math.floor(pos / BLOCK); b * BLOCK < pos + u8.length; b++) {
        let o = overlayGet(b);
        const s = Math.max(pos, b * BLOCK), e = Math.min(pos + u8.length, (b + 1) * BLOCK);
        if (!o) { o = new Uint8Array(BLOCK); if (e - s < BLOCK) readBaseC(o, b * BLOCK); }
        o.set(u8.subarray(s - pos, e - pos), s - b * BLOCK);
        overlayPut(b, o);
      }
      st.writeMs += performance.now() - t0;
      return u8.length;
    },
    flush() { persist?.data.flush(); persist?.index.flush(); rc?.flush(); },
    resetOverlay() {
      over.clear();
      slots = 0;
      seals = [];
      sealSlots = 0;
      if (persist) {
        try { persist.data.truncate(0); persist.data.flush(); } catch {}
        try { persist.index.truncate(0); persist.index.flush(); } catch {}
        try { if (persist.epoch) { persist.epoch.truncate(0); persist.epoch.flush(); } } catch {}
      }
    },
    // the overlay as it is now, sealed for a snapshot: { token, indexBytes, dataBytes } (the guest must stand still); null: nothing persists here
    seal() {
      if (!persist?.epoch) return null;
      persist.data.flush(); persist.index.flush();
      const token = Array.from(crypto.getRandomValues(new Uint8Array(8)), (x) => x.toString(16).padStart(2, '0')).join('');
      const s = { token, indexBytes: persist.index.getSize(), dataBytes: persist.data.getSize() };
      seals.push(s); saveSeals();
      return s;
    },
    sealKeep(token) { seals = seals.filter((x) => x.token === token); saveSeals(); },   // the snapshot that names it is written: older seals go
    sealDrop(token) { seals = seals.filter((x) => x.token !== token); saveSeals(); },   // it was not
    // why a snapshot's disk (its { token, indexBytes, dataBytes }) is not this one's, or null
    sealCheck(d) {
      if (!persist?.epoch) return 'this disk keeps no changes in browser storage';
      const s = seals.find((x) => x.token === d.token);
      if (!s || s.indexBytes !== d.indexBytes || s.dataBytes !== d.dataBytes) return 'the disk of that snapshot is gone (another save replaced it, or the site data was cleared)';
      if (persist.index.getSize() < d.indexBytes || persist.data.getSize() < d.dataBytes) return 'the disk is shorter than it was at the save';
      return null;
    },
    // cut the overlay back to the sealed one (what the guest wrote after the save is dropped): the resumed machine runs on it
    sealRevert(d) {
      persist.index.truncate(d.indexBytes); persist.data.truncate(d.dataBytes);
      persist.index.flush(); persist.data.flush();
      loadIndex(d.indexBytes);
      seals = seals.filter((x) => x.token === d.token); saveSeals();
    },
    stats: () => ({ ...st, ...(rc?.stats() ?? {}), overlayBlocks: over.size, fetchedBytes: src.fetched?.() ?? null, ...(src.timing?.() ?? {}) }),
    close() { persist?.data.close(); persist?.index.close(); persist?.epoch?.close(); rc?.close(); },
  };
  return dev;
}

// The OPFS overlay pair for a disk (Worker: sync access handles); null where OPFS is missing
export async function opfsOverlay(key) {
  try {
    const dir = await navigator.storage.getDirectory();
    const safe = key.replace(/[^A-Za-z0-9._-]/g, '_');
    // a page reloaded a moment ago: its Worker still holds the files until the browser has torn it down (NoModificationAllowedError)
    const open = async (n) => {
      const fh = await dir.getFileHandle(`overlay-${safe}.${n}`, { create: true });
      for (let i = 0; ; i++) {
        try { return await fh.createSyncAccessHandle(); }
        catch (e) { if (e.name !== 'NoModificationAllowedError' || i >= 50) throw e; await new Promise((r) => setTimeout(r, 100)); }
      }
    };
    return { data: await open('data'), index: await open('index'), epoch: await open('epoch') };
  } catch { return null; }
}