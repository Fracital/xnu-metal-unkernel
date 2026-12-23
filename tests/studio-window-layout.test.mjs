// Tests for host/studio-layout.mjs, host/planes.mjs (studioLayout mode), and web/planes.mjs.
// Run: node --test tests/studio-window-layout.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_STUDIO_CHROME_INSETS,
  computeStudioSafeViewport,
  rectOverlapsStudioChrome,
  constrainPlaneToStudioViewport,
  sortPlanesStudioOrder,
} from '../host/studio-layout.mjs';
import { Planes, PLANE_BYTES } from '../host/planes.mjs';

const BGRA = 0x42475241;

function makeDesc({ layer, flags = 1, surface = 10, seed = 1, w, h, bpr = w * 4, format = BGRA, src = [0, 0, w, h], dst, hot = [0, 0], display = [1024, 768] }) {
  const b = new ArrayBuffer(PLANE_BYTES);
  const v = new DataView(b);
  [layer, flags, surface, seed, w, h, bpr, format, ...src, ...dst, ...hot, ...display].forEach((x, i) => v.setInt32(i * 4, x | 0, true));
  return new Uint8Array(b);
}

function makeSolidBgra(w, h, b, g, r, a = 255) {
  const buf = new Uint8Array(w * h * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = b; buf[i + 1] = g; buf[i + 2] = r; buf[i + 3] = a;
  }
  return buf;
}

test('computeStudioSafeViewport returns exact inset region at 1024x768 and scales for larger displays', () => {
  const sv1024 = computeStudioSafeViewport(1024, 768);
  assert.deepEqual(sv1024, [
    DEFAULT_STUDIO_CHROME_INSETS.left,
    DEFAULT_STUDIO_CHROME_INSETS.top,
    1024 - DEFAULT_STUDIO_CHROME_INSETS.left - DEFAULT_STUDIO_CHROME_INSETS.right,
    768 - DEFAULT_STUDIO_CHROME_INSETS.top - DEFAULT_STUDIO_CHROME_INSETS.bottom,
  ]);
  assert.deepEqual(sv1024, [16, 148, 772, 596]);

  const sv1920 = computeStudioSafeViewport(1920, 1080);
  assert.equal(sv1920[0], 30);
  assert.equal(sv1920[1], 208);
  assert.ok(sv1920[2] > 1000 && sv1920[3] > 700);
});

test('constrainPlaneToStudioViewport clamps full-display game plane but never clamps cursor plane', () => {
  const game = {
    layer: 2,
    src: [0, 0, 1024, 768],
    dst: [0, 0, 1024, 768],
    hot: null,
    display: [1024, 768],
  };
  const res = constrainPlaneToStudioViewport(game);
  assert.equal(res.constrained, true);
  assert.deepEqual(res.safeViewport, [16, 148, 772, 596]);
  assert.equal(rectOverlapsStudioChrome(res.dst, res.safeViewport), false);
  // 1024x768 (4:3) fit into 772x596 -> 772x579 centered vertically at y=148+8=156
  assert.deepEqual(res.dst, [16, 156, 772, 579]);

  // Cursor inside the macOS menu bar (y=6) must remain unconstrained
  const cursor = {
    layer: 1,
    src: [0, 0, 16, 16],
    dst: [12, 6, 16, 16],
    hot: [2, 2],
    display: [1024, 768],
  };
  const curRes = constrainPlaneToStudioViewport(cursor);
  assert.equal(curRes.constrained, false);
  assert.deepEqual(curRes.dst, [12, 6, 16, 16]);

  // A game plane already inside the safe viewport is untouched
  const safeGame = {
    layer: 2,
    src: [0, 0, 640, 480],
    dst: [40, 180, 640, 480],
    hot: null,
    display: [1024, 768],
  };
  const safeRes = constrainPlaneToStudioViewport(safeGame);
  assert.equal(safeRes.constrained, false);
  assert.deepEqual(safeRes.dst, [40, 180, 640, 480]);
});

test('sortPlanesStudioOrder places non-cursor planes below cursor plane', () => {
  const ordered = sortPlanesStudioOrder([
    { layer: 1, hot: [0, 0] },
    { layer: 3, hot: null },
    { layer: 2, hot: null },
  ]);
  assert.deepEqual(ordered.map((p) => p.layer), [2, 3, 1]);
});

test('Planes with studioLayout: true preserves 100% of Studio chrome pixels and keeps cursor on top', () => {
  const W = 1024, H = 768;
  const planes = new Planes({ studioLayout: true });

  // Layer 0 base: distinctive color per chrome region
  const base = makeSolidBgra(W, H, 0x30, 0x30, 0x30, 0xff);
  // Paint menu bar (y 0..23) blue-gray, ribbon (24..147) dark-slate, right dock (x 788..1023) charcoal
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      if (y < 24) { base[o] = 0xdd; base[o + 1] = 0xcc; base[o + 2] = 0xbb; }
      else if (y < 148) { base[o] = 0x55; base[o + 1] = 0x44; base[o + 2] = 0x33; }
      else if (x >= 788) { base[o] = 0x44; base[o + 1] = 0x55; base[o + 2] = 0x66; }
    }
  }

  // Layer 2: full-display bright green game plane trying to cover [0, 0, 1024, 768]
  const gamePx = makeSolidBgra(64, 48, 0x20, 0xe0, 0x10, 0xff);
  const gameDesc = makeDesc({
    layer: 2, flags: 1, surface: 20, seed: 1,
    w: 64, h: 48, src: [0, 0, 64, 48], dst: [0, 0, W, H], display: [W, H],
  });
  planes.set((n) => gameDesc.subarray(0, n), (n) => gamePx.subarray(0, n));

  // Layer 1: red cursor plane placed inside the game area at (200, 300)
  const curPx = makeSolidBgra(16, 16, 0x10, 0x10, 0xf0, 0xff);
  const curDesc = makeDesc({
    layer: 1, flags: 3, surface: 11, seed: 1,
    w: 16, h: 16, src: [0, 0, 16, 16], dst: [200, 300, 16, 16], hot: [2, 2], display: [W, H],
  });
  planes.set((n) => curDesc.subarray(0, n), (n) => curPx.subarray(0, n));

  assert.equal(planes.stats.constrained, 1);
  assert.deepEqual(planes.planes[2].dst, [16, 156, 772, 579]);
  assert.deepEqual(planes.visible().map((p) => p.layer), [2, 1]);

  const out = planes.compose(base.slice(), W, H);

  // Verify 0 pixels changed in menu bar, ribbon, right dock, left gutter, and bottom status bar
  let chromeDiffs = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const inSafe = x >= 16 && x < 788 && y >= 148 && y < 744;
      if (inSafe) continue;
      const o = (y * W + x) * 4;
      if (out[o] !== base[o] || out[o + 1] !== base[o + 1] || out[o + 2] !== base[o + 2]) {
        chromeDiffs++;
      }
    }
  }
  assert.equal(chromeDiffs, 0, 'Studio chrome pixels must remain bit-for-bit untouched');

  // Verify game pixel inside safe viewport (100, 200) is green
  const gOff = (200 * W + 100) * 4;
  assert.deepEqual([out[gOff], out[gOff + 1], out[gOff + 2]], [0x20, 0xe0, 0x10]);

  // Verify cursor pixel at (204, 304) sits ABOVE the game plane (red, not green)
  const cOff = (304 * W + 204) * 4;
  assert.deepEqual([out[cOff], out[cOff + 1], out[cOff + 2]], [0x10, 0x10, 0xf0]);
});
