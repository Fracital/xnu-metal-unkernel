import { test } from "node:test";
import assert from "node:assert";
import { hotFetchBytes } from "../../web/hotloader.mjs";

test("stale translator ETag revalidation and byte return test", async () => {
  const cacheMap = new Map();
  const oldBody = new Uint8Array([1, 2, 3, 4]);
  const newBody = new Uint8Array([9, 8, 7, 6]);

  const oldResponse = new Response(oldBody, {
    status: 200,
    headers: { "etag": "etag-old", "content-type": "application/wasm" }
  });

  cacheMap.set("http://localhost/macos-studio/gpu/airwgsl_js.wasm", oldResponse);

  global.caches = {
    open: async () => ({
      match: async (url) => cacheMap.get(url),
      put: async (url, resp) => {
        cacheMap.set(url, resp);
      }
    })
  };

  let headCalled = false;
  let getCalled = false;

  global.fetch = async (url, opts) => {
    if (opts && opts.method === "HEAD") {
      headCalled = true;
      return new Response(null, {
        status: 200,
        headers: { "etag": "etag-new", "content-type": "application/wasm" }
      });
    }
    // GET request for reload
    getCalled = true;
    return new Response(newBody, {
      status: 200,
      headers: { "etag": "etag-new", "content-type": "application/wasm" }
    });
  };

  global.self = { location: { href: "http://localhost/" } };

  const result = await hotFetchBytes("/macos-studio/gpu/airwgsl_js.wasm");
  assert.deepStrictEqual(result, newBody, "hotFetchBytes must return new bytes when ETag changes");
  assert(headCalled, "HEAD request should be made to revalidate mutable asset");
  assert(getCalled, "GET request should be made when ETag differs");
});
