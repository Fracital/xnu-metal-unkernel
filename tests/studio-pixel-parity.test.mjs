// Unit and integration tests for Studio pixel-parity layout and freecam controller.
// Run: node --test tests/studio-pixel-parity.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  computeGuestDisplayMode,
  computePixelParityLayout,
  applyPixelParity,
} from '../web/display-parity.mjs';
import { createStudioFreecam } from '../web/studio-freecam.mjs';
import { decodePng } from './desktop/pix.mjs';

test('computeGuestDisplayMode aligns width to 16 px and clamps bounds', () => {
  const m1 = computeGuestDisplayMode({ viewportCssW: 1285, viewportCssH: 800, dpr: 1 });
  assert.equal(m1.width % 16, 0);
  assert.equal(m1.width, 1280);
  assert.equal(m1.height, 800);
  assert.equal(m1.bootArg, 'wasm_fb=1280x800');

  const m2 = computeGuestDisplayMode({ viewportCssW: 1440, viewportCssH: 900, dpr: 2 });
  assert.equal(m2.width, 2560);
  assert.equal(m2.height, 1600);
  assert.equal(m2.bootArg, 'wasm_fb=2560x1600');
});

test('computePixelParityLayout: exact 1:1 on 1920x1080 @ DPR 1 (no 100vw/100vh stretch)', () => {
  const l = computePixelParityLayout({
    guestW: 1024,
    guestH: 768,
    viewportCssW: 1920,
    viewportCssH: 1080,
    dpr: 1,
    fullscreen: false,
    mode: 'exact-1to1',
  });
  assert.equal(l.backingW, 1024);
  assert.equal(l.backingH, 768);
  assert.equal(l.cssW, 1024);
  assert.equal(l.cssH, 768);
  assert.equal(l.physicalScaleX, 1);
  assert.equal(l.physicalScaleY, 1);
  assert.equal(l.stretched, false);
  assert.equal(l.exact1to1, true);
});

test('computePixelParityLayout: exact 1:1 physical pixels on HiDPI DPR 2', () => {
  const l = computePixelParityLayout({
    guestW: 1280,
    guestH: 800,
    viewportCssW: 1440,
    viewportCssH: 900,
    dpr: 2,
    fullscreen: false,
    mode: 'exact-1to1',
  });
  assert.equal(l.cssW, 640);
  assert.equal(l.cssH, 400);
  assert.equal(l.scaleX, 0.5);
  assert.equal(l.scaleY, 0.5);
  assert.equal(l.physicalScaleX, 1);
  assert.equal(l.physicalScaleY, 1);
  assert.equal(l.stretched, false);
  assert.equal(l.exact1to1, true);
});

test('computePixelParityLayout: downscales uniformly without stretch when guest > viewport', () => {
  const l = computePixelParityLayout({
    guestW: 1024,
    guestH: 768,
    viewportCssW: 1280,
    viewportCssH: 720,
    dpr: 1,
    fullscreen: true,
    mode: 'exact-1to1',
  });
  assert.equal(l.mode, 'downscaled-aspect');
  assert.equal(l.cssH, 720);
  assert.equal(l.cssW, 960);
  assert.equal(l.stretched, false);
  assert.equal(l.fullscreen, true);
  assert.ok(Math.abs(l.aspectCss - l.aspectGuest) < 1e-6);
});

test('applyPixelParity sets exact CSS box and pixelated rendering for 1:1', () => {
  const vp = { style: {} };
  const c1 = { style: {} };
  const c2 = { style: {} };
  const layout = computePixelParityLayout({
    guestW: 1024,
    guestH: 768,
    viewportCssW: 1920,
    viewportCssH: 1080,
    dpr: 1,
  });
  applyPixelParity(vp, [c1, c2], layout);
  assert.equal(vp.style.width, '1024px');
  assert.equal(vp.style.height, '768px');
  assert.equal(c1.style.imageRendering, 'pixelated');
  assert.equal(c2.style.imageRendering, 'pixelated');
});

test('studio-freecam guest-hid emits real HID RMB + WASD + edge-warp re-center', () => {
  const events = [];
  const fc = createStudioFreecam({
    sendEvent: (type, mods, code, x, y) => events.push({ type, mods, code, x, y }),
    getDisplaySize: () => ({ width: 1024, height: 768 }),
    sensitivity: 1.0,
    edgeMargin: 64,
  });

  fc.activate('guest-hid');
  // Expect pointer move to center (512, 384) and RMB down (type=4, code=1)
  assert.equal(events[0].type, 3);
  assert.equal(events[0].x, 512);
  assert.equal(events[0].y, 384);
  assert.equal(events[1].type, 4);
  assert.equal(events[1].code, 1);

  // Move forward with W (HID usage 0x1a)
  assert.equal(fc.handleKeyDown('KeyW', 0, false), true);
  assert.equal(events.at(-1).type, 1);
  assert.equal(events.at(-1).code, 0x1a);

  // Large mouse delta past right edge triggers clean RMB release -> re-center -> RMB re-press -> delta
  fc.handleMouseDelta(480, 0);
  const stAfterWarp = fc.getState();
  assert.equal(stAfterWarp.warps, 1);
  assert.equal(stAfterWarp.rmbHeld, true);

  // Deactivate cleanly releases W and RMB
  fc.deactivate();
  assert.equal(fc.getState().active, false);
  assert.equal(fc.getState().rmbHeld, false);
  assert.ok(events.some((e) => e.type === 2 && e.code === 0x1a));
  assert.equal(events.at(-1).type, 5);
  assert.equal(events.at(-1).code, 1);
});

test('studio-freecam host-surface transforms viewport and resets cleanly to identity', () => {
  const vp = { style: {} };
  const fc = createStudioFreecam({
    sendEvent: () => {},
    getDisplaySize: () => ({ width: 1024, height: 768 }),
    viewportEl: vp,
  });

  fc.activate('host-surface');
  fc.handleMouseDelta(100, -50);
  fc.handleKeyDown('KeyW', 0, false);
  fc.stepHostSurface(0.1);
  assert.ok(vp.style.transform.includes('perspective(1200px)'));
  assert.ok(fc.getState().yawDeg > 0);
  assert.ok(fc.getState().panY > 0);

  fc.resetHostSurface();
  assert.equal(vp.style.transform, '');
  assert.equal(fc.getState().zoom, 1);
  assert.equal(fc.getState().yawDeg, 0);
  fc.deactivate();
});

test('optional captured PNG verification via STUDIO_PARITY_PNG', (t) => {
  const pngPath = process.env.STUDIO_PARITY_PNG;
  if (!pngPath || !fs.existsSync(pngPath)) {
    t.skip('STUDIO_PARITY_PNG not set');
    return;
  }
  const im = decodePng(fs.readFileSync(pngPath));
  assert.ok(im.w >= 320 && im.h >= 200);
  const layout = computePixelParityLayout({
    guestW: im.w,
    guestH: im.h,
    viewportCssW: 1920,
    viewportCssH: 1080,
    dpr: 1,
  });
  assert.equal(layout.backingW, im.w);
  assert.equal(layout.backingH, im.h);
  assert.equal(layout.exact1to1, true);
  assert.equal(layout.stretched, false);
});
