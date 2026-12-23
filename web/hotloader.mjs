// Hot loader for macOS XNU-WASM Studio: persistent CacheStorage for WASM/JS/manifest
// assets with background ETag revalidation, bounded parallel warming, and Wisp TLS/route
// pre-warming. Usable from both window and Worker contexts.

export const HOT_CACHE_NAME = 'rbx-studio-hot-v1';

export const STUDIO_HOT_ASSETS = [
  '/macos-studio/os-bundle/manifest.json',
  '/macos-studio/web/main.mjs',
  '/macos-studio/web/worker.mjs',
  '/macos-studio/web/lazydisk.mjs',
  '/macos-studio/web/blk-worker.mjs',
  '/macos-studio/gpu/airwgsl_js.wasm',
  '/macos-studio/build/shared/xnu.wasm',
  '/macos-studio/build/shared/kwemu.wasm',
  '/macos-studio/build/shared/xnu-cpu.wasm',
  '/macos-studio/build/shared/kwemu-cpu.wasm',
  '/macos-studio/snapshot.bin',
];

function absUrlOf(url) {
  return new URL(url, self.location?.href).href;
}

function buildStorableHeaders(resp) {
  const headers = new Headers();
  const ct = resp.headers.get('content-type');
  const etag = resp.headers.get('etag');
  const lm = resp.headers.get('last-modified');
  if (ct) headers.set('content-type', ct);
  if (etag) headers.set('etag', etag);
  if (lm) headers.set('last-modified', lm);
  return headers;
}

function revalidateInBackground(cache, absUrl, cachedResp) {
  const oldEtag = cachedResp.headers.get('etag');
  const oldLm = cachedResp.headers.get('last-modified');
  fetch(absUrl, { method: 'HEAD', credentials: 'same-origin', cache: 'no-cache' })
    .then(async (hr) => {
      if (!hr.ok) return;
      const newEtag = hr.headers.get('etag');
      const newLm = hr.headers.get('last-modified');
      const changed = (newEtag && oldEtag && newEtag !== oldEtag)
        || (newLm && oldLm && newLm !== oldLm)
        || (!oldEtag && !oldLm && (newEtag || newLm));
      if (!changed) return;
      const fr = await fetch(absUrl, { credentials: 'same-origin', cache: 'reload' });
      if (fr.ok) await cache.put(absUrl, fr);
    })
    .catch(() => {});
}

function isMutableAsset(absUrl) {
  return /\/manifest\.json(?:\?|$)|\/snapshot(?:-manifest)?\.(?:bin|json)(?:\?|$)|\/airwgsl_js\.wasm(?:\?|$)/.test(absUrl);
}

export async function hotFetchBytes(url, onProgress = null) {
  const absUrl = absUrlOf(url);
  const mutable = isMutableAsset(absUrl);
  let cache = null;
  if (typeof caches !== 'undefined') {
    try {
      cache = await caches.open(HOT_CACHE_NAME);
      const hit = await cache.match(absUrl);
      if (hit) {
        if (!mutable) {
          const buf = new Uint8Array(await hit.arrayBuffer());
          if (onProgress) onProgress(buf.byteLength, buf.byteLength);
          revalidateInBackground(cache, absUrl, hit);
          return buf;
        }
        // Mutable manifests/snapshots must revalidate before reuse so a stale
        // CacheStorage entry is never paired with a newer disk or kernel build.
        try {
          const hr = await fetch(absUrl, { method: 'HEAD', credentials: 'same-origin', cache: 'no-cache' });
          if (hr.ok) {
            const oldEtag = hit.headers.get('etag');
            const oldLm = hit.headers.get('last-modified');
            const newEtag = hr.headers.get('etag');
            const newLm = hr.headers.get('last-modified');
            const same = (oldEtag && newEtag && oldEtag === newEtag)
              || (!oldEtag && !newEtag && oldLm && newLm && oldLm === newLm);
            if (same) {
              const buf = new Uint8Array(await hit.arrayBuffer());
              if (onProgress) onProgress(buf.byteLength, buf.byteLength);
              return buf;
            }
          }
        } catch {
          const buf = new Uint8Array(await hit.arrayBuffer());
          if (onProgress) onProgress(buf.byteLength, buf.byteLength);
          return buf;
        }
      }
    } catch {
      cache = null;
    }
  }

  const r = await fetch(absUrl, { credentials: 'same-origin' });
  if (!r.ok) throw new Error(`${absUrl}: HTTP ${r.status}`);
  const total = Number(r.headers.get('content-length')) || 0;
  let out;
  if (!onProgress || !r.body) {
    out = new Uint8Array(await r.arrayBuffer());
    if (onProgress) onProgress(out.byteLength, out.byteLength);
  } else {
    const reader = r.body.getReader();
    const chunks = [];
    let at = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      at += value.length;
      onProgress(at, total > at ? total : at);
    }
    out = new Uint8Array(at);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.length;
    }
  }

  if (cache) {
    try {
      const copy = new Response(out, { status: 200, headers: buildStorableHeaders(r) });
      cache.put(absUrl, copy).catch(() => {});
    } catch {}
  }
  return out;
}

export async function hotWarmAssets(urls = STUDIO_HOT_ASSETS, { concurrency = 4 } = {}) {
  const result = { warmed: 0, cached: 0, failed: 0 };
  if (typeof caches === 'undefined' || !Array.isArray(urls) || !urls.length) {
    return result;
  }
  let cache;
  try {
    cache = await caches.open(HOT_CACHE_NAME);
  } catch {
    return result;
  }
  const queue = urls.map((u) => absUrlOf(u));
  const limit = Math.max(1, Math.min(concurrency, queue.length));
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const i = cursor++;
      if (i >= queue.length) return;
      const absUrl = queue[i];
      try {
        const hit = await cache.match(absUrl);
        if (hit) {
          if (isMutableAsset(absUrl)) {
            const hr = await fetch(absUrl, { method: 'HEAD', credentials: 'same-origin', cache: 'no-cache' });
            if (hr.ok) {
              const oldEtag = hit.headers.get('etag');
              const oldLm = hit.headers.get('last-modified');
              const newEtag = hr.headers.get('etag');
              const newLm = hr.headers.get('last-modified');
              const same = (oldEtag && newEtag && oldEtag === newEtag)
                || (!oldEtag && !newEtag && oldLm && newLm && oldLm === newLm);
              if (same) {
                result.cached++;
                continue;
              }
            }
          } else {
            result.cached++;
            continue;
          }
        }
        const r = await fetch(absUrl, { credentials: 'same-origin', cache: isMutableAsset(absUrl) ? 'reload' : 'default' });
        if (!r.ok) {
          result.failed++;
          continue;
        }
        await cache.put(absUrl, r);
        result.warmed++;
      } catch {
        result.failed++;
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return result;
}

const warmedWisp = new Set();

export function warmWisp(wispUrl) {
  if (!wispUrl || typeof WebSocket !== 'function') return Promise.resolve(false);
  if (warmedWisp.has(wispUrl)) return Promise.resolve(true);
  warmedWisp.add(wispUrl);
  return new Promise((resolve) => {
    let done = false;
    let timer = 0;
    let ws = null;
    const finish = (ok) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { ws?.close(); } catch {}
      if (!ok) warmedWisp.delete(wispUrl);
      resolve(ok);
    };
    timer = setTimeout(() => finish(false), 3000);
    try {
      ws = new WebSocket(wispUrl);
      ws.binaryType = 'arraybuffer';
      ws.onmessage = (ev) => {
        const u8 = new Uint8Array(ev.data);
        if (u8.length >= 5 && u8[0] === 0x03) finish(true);
      };
      ws.onopen = () => {
        // Fallback close shortly after open if server doesn't emit CONTINUE immediately.
        setTimeout(() => finish(true), 250);
      };
      ws.onerror = () => finish(false);
      ws.onclose = () => finish(false);
    } catch {
      finish(false);
    }
  });
}
