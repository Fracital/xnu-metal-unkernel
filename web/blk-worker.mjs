// Multiplexed binary WebSocket block-stream worker for macOS XNU-WASM bundles.
// Receives block requests via SharedArrayBuffer + Atomics, fetches in parallel
// over 8 binary WebSockets (`wss://<host>/macos-studio/blk`), decompresses with
// native DecompressionStream('deflate-raw'), maintains a 512 MiB LRU cache
// (256 x 2 MiB blocks, protecting hotBlocks from eviction before non-hot blocks),
// and continuously prefetches across all 8 WebSockets.

const BLK_FLAG_RAW = 0;
const BLK_FLAG_DEFLATE = 1;
const BLK_FLAG_ZERO = 2;
const BLK_WANT_DEFLATE = 0x80000000;

const STATE_IDLE = 0;
const STATE_PENDING = 1;
const STATE_READY = 2;
const STATE_ERROR = 3;

const NUM_SOCKETS = 4;
const DEFAULT_CACHE_BYTES = 2 * 1024 * 1024 * 1024;
const BLK_CACHE_NAME = 'rbx-studio-blk-v1';
const DATA_OFFSET = 64;
const PREFETCH_BATCH = 8;
const LOOKAHEAD_COUNT = 4;
const TELEMETRY_MS = 400;

let manifestGen = '';
const cachedHashes = new Set();
const blkCachePromise = typeof caches !== 'undefined'
  ? caches.open(BLK_CACHE_NAME).catch(() => null)
  : Promise.resolve(null);
let diskCacheHits = 0;

function indexCachedHashesForGen(gen) {
  cachedHashes.clear();
  if (!gen) return;
  const marker = `/macos-studio/blk-cache/${gen}/`;
  blkCachePromise.then((c) => {
    if (!c) return;
    c.keys().then((reqs) => {
      for (const req of reqs) {
        const pos = req.url.indexOf(marker);
        if (pos >= 0) cachedHashes.add(req.url.slice(pos + marker.length));
      }
    }).catch(() => {});
  });
}

function blkCacheKey(idx) {
  const h = blocks[idx];
  if (!h || !manifestGen) return null;
  return new URL(`/macos-studio/blk-cache/${manifestGen}/${h}`, self.location?.href).href;
}

async function sha256Hex(bytes) {
  if (typeof crypto === 'undefined' || !crypto.subtle) return null;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const view = new Uint8Array(digest);
  let out = '';
  for (let i = 0; i < view.length; i++) out += view[i].toString(16).padStart(2, '0');
  return out;
}

function reportGenerationMismatch(idx, expected, got) {
  const err = new Error(`blk-worker: block ${idx} sha256 mismatch (manifest ${manifestGen} expects ${expected}, got ${got})`);
  dead = true;
  for (const ws of sockets) {
    try { ws?.close(); } catch {}
  }
  self.postMessage({ type: 'blkMismatch', idx, expected, got, manifestGen });
  failAllPending(err);
  return err;
}

function persistBlock(idx, block) {
  const h = blocks[idx];
  const key = blkCacheKey(idx);
  if (!h || !key || !block) return;
  cachedHashes.add(h);
  setTimeout(() => {
    blkCachePromise.then((c) => {
      if (!c) return;
      c.put(key, new Response(block.slice(), {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      })).catch(() => {});
    });
  }, 0);
}

let ctrl = null;
let dataBuf = null;
let chunkSize = 0;
let wsUrl = '';
let maxCacheBytes = DEFAULT_CACHE_BYTES;

let blocks = [];
let totalNonZero = 0;
const hotSet = new Set();
let hotList = [];
let scanSeen = null;
let scanCursor = 0;
let lastDemandIdx = -1;
const lookaheadQueue = [];
let hotCursor = 0;
let prefetchInFlight = 0;
let prefetchScheduled = false;

const sockets = [];
const socketReady = [];
const reconnectTimers = [];
let nextSock = 0;
let dead = false;

const cache = new Map(); // idx -> Uint8Array (or null for zero)
let cacheBytes = 0;
let cachedNonZero = 0;
const inFlight = new Map(); // idx -> { promise, resolve, reject, isPrefetch }

let rawBytes = 0;
let wireBytes = 0;
let lastTeleTime = 0;
let lastTeleWireBytes = 0;
let lastMbps = 0;
let teleTimer = 0;

function cacheGet(idx) {
  if (!cache.has(idx)) return undefined;
  const v = cache.get(idx);
  cache.delete(idx);
  cache.set(idx, v);
  return v;
}

function cacheDeleteEntry(k, v) {
  cache.delete(k);
  if (v) {
    cacheBytes -= v.byteLength;
    cachedNonZero--;
  }
}

function cacheSet(idx, val) {
  if (cache.has(idx)) {
    cacheDeleteEntry(idx, cache.get(idx));
  }
  cache.set(idx, val);
  if (val) {
    cacheBytes += val.byteLength;
    cachedNonZero++;
  }
  if (cacheBytes <= maxCacheBytes) return;

  // Pass 1: evict oldest non-hot blocks first.
  for (const [k, v] of cache) {
    if (cacheBytes <= maxCacheBytes) return;
    if (hotSet.has(k)) continue;
    cacheDeleteEntry(k, v);
  }
  // Pass 2: if hot blocks alone exceed the budget, evict oldest hot blocks.
  for (const [k, v] of cache) {
    if (cacheBytes <= maxCacheBytes) return;
    cacheDeleteEntry(k, v);
  }
}

async function inflateRaw(u8) {
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  writer.write(u8);
  writer.close();
  const ab = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(ab);
}

function finishEntry(idx, entry, val, err) {
  if (inFlight.get(idx) !== entry) return;
  inFlight.delete(idx);
  if (entry.isPrefetch) {
    prefetchInFlight = Math.max(0, prefetchInFlight - 1);
    schedulePrefetch();
  }
  if (err) {
    entry.reject(err);
  } else {
    entry.resolve(val);
  }
}

function handleFrame(buf) {
  const u8 = new Uint8Array(buf);
  if (u8.byteLength < 5) return;
  wireBytes += u8.byteLength;
  const dv = new DataView(buf);
  const idx = dv.getUint32(0, true);
  const flags = u8[4];
  const entry = inFlight.get(idx);
  if (!entry) return;

  if (flags === BLK_FLAG_ZERO) {
    cacheSet(idx, null);
    finishEntry(idx, entry, null, null);
    return;
  }
  const payload = u8.subarray(5);
  const expected = blocks[idx];
  const acceptVerified = (bytes) => {
    rawBytes += bytes.byteLength;
    cacheSet(idx, bytes);
    finishEntry(idx, entry, bytes, null);
    persistBlock(idx, bytes);
  };
  const verifyAndAccept = (bytes) => {
    if (!expected) {
      acceptVerified(bytes);
      return;
    }
    sha256Hex(bytes).then(
      (got) => {
        if (got && got !== expected.toLowerCase()) {
          finishEntry(idx, entry, null, reportGenerationMismatch(idx, expected, got));
          return;
        }
        acceptVerified(bytes);
      },
      () => acceptVerified(bytes)
    );
  };
  if (flags === BLK_FLAG_RAW) {
    verifyAndAccept(payload.slice());
    return;
  }
  if (flags === BLK_FLAG_DEFLATE) {
    inflateRaw(payload).then(
      (dec) => verifyAndAccept(dec),
      (err) => {
        finishEntry(idx, entry, null, err);
      }
    );
    return;
  }
  finishEntry(idx, entry, null, new Error(`blk-worker: unknown flag ${flags} for block ${idx}`));
}

function failAllPending(err) {
  for (const [idx, entry] of inFlight) {
    finishEntry(idx, entry, null, err);
  }
}

function connectSocket(slot) {
  if (dead) return;
  if (reconnectTimers[slot]) {
    clearTimeout(reconnectTimers[slot]);
    reconnectTimers[slot] = 0;
  }
  const ws = new WebSocket(wsUrl);
  ws.binaryType = 'arraybuffer';
  sockets[slot] = ws;
  socketReady[slot] = new Promise((resolve, reject) => {
    let opened = false;
    ws.onopen = () => {
      opened = true;
      resolve({ ws, slot });
      schedulePrefetch();
    };
    ws.onerror = () => {
      if (!opened) reject(new Error(`blk-worker: WebSocket ${slot} failed to open`));
    };
    ws.onclose = () => {
      socketReady[slot] = null;
      if (sockets[slot] === ws) sockets[slot] = null;
      if (!opened) {
        reject(new Error(`blk-worker: WebSocket ${slot} closed before open`));
      }
      for (const [idx, entry] of Array.from(inFlight.entries())) {
        if (entry.socketSlot !== slot) continue;
        if (!dead && entry.attempts < 3) {
          entry.attempts++;
          entry.socketSlot = -1;
          sendEntry(idx, entry);
        } else {
          finishEntry(idx, entry, null, new Error(`blk-worker: WebSocket ${slot} closed for block ${idx}`));
        }
      }
      if (!dead) {
        reconnectTimers[slot] = setTimeout(() => {
          reconnectTimers[slot] = 0;
          if (!dead && !sockets[slot]) connectSocket(slot);
        }, 500);
      }
    };
  });
  ws.onmessage = (ev) => {
    if (ev.data instanceof ArrayBuffer) handleFrame(ev.data);
  };
}

async function pickSocket() {
  for (let tries = 0; tries < NUM_SOCKETS; tries++) {
    const slot = (nextSock++) % NUM_SOCKETS;
    const ws = sockets[slot];
    if (ws && ws.readyState === WebSocket.OPEN) return { ws, slot };
  }
  const pending = socketReady.filter(Boolean);
  if (!pending.length) throw new Error('blk-worker: no WebSocket available');
  return Promise.any(pending);
}

function sendEntry(idx, entry) {
  pickSocket()
    .then(({ ws, slot }) => {
      if (inFlight.get(idx) !== entry) return;
      entry.socketSlot = slot;
      const req = new Uint32Array([(idx | BLK_WANT_DEFLATE) >>> 0]);
      try {
        ws.send(req.buffer);
      } catch (err) {
        entry.socketSlot = -1;
        if (!dead && entry.attempts < 3) {
          entry.attempts++;
          sendEntry(idx, entry);
        } else {
          finishEntry(idx, entry, null, err);
        }
      }
    })
    .catch((err) => {
      finishEntry(idx, entry, null, err);
    });
}

function requestBlock(idx, isPrefetch = false) {
  const cached = cacheGet(idx);
  if (cached !== undefined) return Promise.resolve(cached);
  const existing = inFlight.get(idx);
  if (existing) {
    // Promote an existing prefetch entry if the guest now demands it.
    if (!isPrefetch && existing.isPrefetch) {
      existing.isPrefetch = false;
      prefetchInFlight = Math.max(0, prefetchInFlight - 1);
    }
    return existing.promise;
  }
  if (dead) return Promise.reject(new Error('blk-worker: disconnected'));

  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const entry = { promise, resolve, reject, isPrefetch, socketSlot: -1, attempts: 0 };
  inFlight.set(idx, entry);
  if (isPrefetch) prefetchInFlight++;

  const h = blocks[idx];
  const key = h && cachedHashes.has(h) ? blkCacheKey(idx) : null;
  if (key) {
    blkCachePromise.then(async (c) => {
      if (inFlight.get(idx) !== entry) return;
      if (c) {
        try {
          const hit = await c.match(key);
          if (hit) {
            const buf = new Uint8Array(await hit.arrayBuffer());
            if (inFlight.get(idx) !== entry) return;
            const got = await sha256Hex(buf).catch(() => null);
            if (got && got !== h.toLowerCase()) {
              cachedHashes.delete(h);
              c.delete(key).catch(() => {});
            } else {
              diskCacheHits++;
              rawBytes += buf.byteLength;
              cacheSet(idx, buf);
              finishEntry(idx, entry, buf, null);
              return;
            }
          }
        } catch {}
      }
      if (inFlight.get(idx) === entry) sendEntry(idx, entry);
    });
  } else {
    sendEntry(idx, entry);
  }
  return promise;
}

function enqueueLookahead(fromIdx) {
  if (!blocks.length) return;
  if (cacheBytes >= maxCacheBytes * 0.9) return;
  for (let i = 1; i <= LOOKAHEAD_COUNT; i++) {
    const idx = fromIdx + i;
    if (idx >= blocks.length) break;
    if (!blocks[idx]) continue;
    if (cache.has(idx) || inFlight.has(idx)) continue;
    lookaheadQueue.push(idx);
  }
  if (lookaheadQueue.length > 256) {
    lookaheadQueue.splice(0, lookaheadQueue.length - 256);
  }
}

function nextPrefetchIndex() {
  // Gate all speculative prefetch (including Priority 2 lookahead) once the
  // cache hits 90% capacity so it does not evict hot boot/dyld/WindowServer
  // blocks or waste CPU inflating.
  if (cacheBytes >= maxCacheBytes * 0.9) return -1;
  // Priority 2: lookahead after the most recent demand read.
  while (lookaheadQueue.length > 0) {
    const idx = lookaheadQueue.shift();
    if (idx >= 0 && idx < blocks.length && blocks[idx] && !cache.has(idx) && !inFlight.has(idx)) {
      return idx;
    }
  }
  // Priority 3: manifest.hotBlocks.
  while (hotCursor < hotList.length) {
    const idx = hotList[hotCursor++];
    if (idx >= 0 && idx < blocks.length && blocks[idx] && !cache.has(idx) && !inFlight.has(idx)) {
      return idx;
    }
  }
  // Priority 4: continuous sequential scan of all non-null blocks in blocks[].
  if (scanSeen) {
    while (scanCursor < blocks.length) {
      const idx = scanCursor++;
      if (!blocks[idx] || scanSeen[idx]) continue;
      scanSeen[idx] = 1;
      if (cache.has(idx) || inFlight.has(idx)) continue;
      return idx;
    }
  }
  return -1;
}

function pumpPrefetch() {
  prefetchScheduled = false;
  if (dead || !blocks.length) return;
  // Priority 1: always let pending SAB demand read run first.
  if (ctrl && Atomics.load(ctrl, 0) === STATE_PENDING) {
    servePending();
    return;
  }
  while (prefetchInFlight < PREFETCH_BATCH && inFlight.size < 12 && !dead) {
    if (ctrl && Atomics.load(ctrl, 0) === STATE_PENDING) {
      servePending();
      return;
    }
    const idx = nextPrefetchIndex();
    if (idx < 0) break;
    if (scanSeen) scanSeen[idx] = 1;
    requestBlock(idx, true).catch(() => {});
  }
}

function schedulePrefetch() {
  if (prefetchScheduled || dead) return;
  prefetchScheduled = true;
  queueMicrotask(pumpPrefetch);
}

let serving = false;
async function servePending() {
  if (!ctrl || !dataBuf || serving) return;
  if (Atomics.load(ctrl, 0) !== STATE_PENDING) return;
  serving = true;
  const idx = Atomics.load(ctrl, 1) >>> 0;
  lastDemandIdx = idx;
  enqueueLookahead(idx);
  try {
    const block = await requestBlock(idx, false);
    if (!block) {
      Atomics.store(ctrl, 2, BLK_FLAG_ZERO);
      Atomics.store(ctrl, 3, 0);
    } else {
      const len = Math.min(block.byteLength, dataBuf.byteLength);
      dataBuf.set(block.subarray(0, len), 0);
      Atomics.store(ctrl, 2, BLK_FLAG_RAW);
      Atomics.store(ctrl, 3, len);
    }
    Atomics.store(ctrl, 0, STATE_READY);
  } catch {
    Atomics.store(ctrl, 0, STATE_ERROR);
  }
  Atomics.notify(ctrl, 0, 1);
  serving = false;
  if (Atomics.load(ctrl, 0) === STATE_PENDING) {
    queueMicrotask(servePending);
  } else {
    schedulePrefetch();
  }
}

function postTelemetry() {
  const now = performance.now();
  const dtSec = lastTeleTime > 0 ? Math.max(0.001, (now - lastTeleTime) / 1000) : 0;
  if (dtSec > 0) {
    const dWire = wireBytes - lastTeleWireBytes;
    const inst = (dWire / 1048576) / dtSec;
    lastMbps = lastMbps > 0 ? lastMbps * 0.4 + inst * 0.6 : inst;
  }
  lastTeleTime = now;
  lastTeleWireBytes = wireBytes;
  self.postMessage({
    type: 'blkStats',
    cachedBlocks: cachedNonZero,
    totalNonZero,
    diskCacheHits,
    rawBytes,
    wireBytes,
    mbps: Number(lastMbps.toFixed(2)),
  });
}

function startTelemetry() {
  if (teleTimer) clearInterval(teleTimer);
  lastTeleTime = performance.now();
  lastTeleWireBytes = wireBytes;
  teleTimer = setInterval(postTelemetry, TELEMETRY_MS);
}

self.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg) return;
  if (msg.type === 'init') {
    wsUrl = msg.wsUrl;
    chunkSize = msg.chunkSize;
    manifestGen = typeof msg.manifestSha === 'string' ? msg.manifestSha : '';
    maxCacheBytes = msg.cacheBytes || DEFAULT_CACHE_BYTES;
    ctrl = new Int32Array(msg.sab, 0, 8);
    dataBuf = new Uint8Array(msg.sab, DATA_OFFSET, chunkSize);
    Atomics.store(ctrl, 0, STATE_IDLE);

    blocks = Array.isArray(msg.blocks) ? msg.blocks : [];
    if (msg.expectedBlocks !== undefined && blocks.length !== Number(msg.expectedBlocks)) {
      self.postMessage({ type: 'blkMismatch', idx: -1, expected: String(msg.expectedBlocks), got: String(blocks.length), manifestGen });
      return;
    }
    indexCachedHashesForGen(manifestGen);
    totalNonZero = 0;
    for (let i = 0; i < blocks.length; i++) {
      if (blocks[i]) totalNonZero++;
    }
    scanSeen = new Uint8Array(blocks.length);
    scanCursor = 0;
    hotSet.clear();
    hotList = [];
    hotCursor = 0;
    if (Array.isArray(msg.hotBlocks)) {
      for (const h of msg.hotBlocks) {
        const idx = h >>> 0;
        if (idx < blocks.length && blocks[idx] && !hotSet.has(idx)) {
          hotSet.add(idx);
          hotList.push(idx);
        }
      }
    }

    for (let i = 0; i < NUM_SOCKETS; i++) connectSocket(i);
    startTelemetry();
    schedulePrefetch();
    self.postMessage({ type: 'ready' });
    return;
  }
  if (msg.type === 'fetch') {
    servePending();
    return;
  }
  if (msg.type === 'prefetch' && Array.isArray(msg.indices)) {
    for (let i = msg.indices.length - 1; i >= 0; i--) {
      const idx = msg.indices[i] >>> 0;
      if (idx < blocks.length && blocks[idx] && !cache.has(idx) && !inFlight.has(idx)) {
        lookaheadQueue.unshift(idx);
      }
    }
    if (lookaheadQueue.length > 256) {
      lookaheadQueue.length = 256;
    }
    schedulePrefetch();
    return;
  }
  if (msg.type === 'close') {
    dead = true;
    for (let i = 0; i < reconnectTimers.length; i++) {
      if (reconnectTimers[i]) {
        clearTimeout(reconnectTimers[i]);
        reconnectTimers[i] = 0;
      }
    }
    if (teleTimer) {
      clearInterval(teleTimer);
      teleTimer = 0;
    }
    postTelemetry();
    for (const ws of sockets) {
      try { ws?.close(); } catch {}
    }
    failAllPending(new Error('blk-worker: closed'));
  }
};
