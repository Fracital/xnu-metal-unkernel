// Pixel-parity layout math for XNU-WASM Studio display surfaces.
// Guarantees exact 1:1 physical-pixel mapping (backing store -> CSS box) with
// zero aspect-ratio stretching, proper devicePixelRatio handling, and
// fullscreen recalculation. Pure ES module (browser + Node).

export const DEFAULT_GUEST_WIDTH = 1024;
export const DEFAULT_GUEST_HEIGHT = 768;

/**
 * Compute a valid XNUWasmDisplay boot-arg resolution (`wasm_fb=WIDTHxHEIGHT`)
 * matching XNUWasmDisplay.cpp constraints: width aligned to 16 px, clamped to
 * [minW..maxW] x [minH..maxH].
 */
export function computeGuestDisplayMode({
  viewportCssW,
  viewportCssH,
  dpr = 1,
  minW = 1024,
  minH = 768,
  maxW = 2560,
  maxH = 1600,
} = {}) {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const rawW = Math.round((Number(viewportCssW) || DEFAULT_GUEST_WIDTH) * safeDpr);
  const rawH = Math.round((Number(viewportCssH) || DEFAULT_GUEST_HEIGHT) * safeDpr);
  const clampedW = Math.max(minW, Math.min(maxW, rawW));
  const clampedH = Math.max(minH, Math.min(maxH, rawH));
  const width = Math.max(320, clampedW & ~15);
  const height = Math.max(200, clampedH);
  return { width, height, bootArg: `wasm_fb=${width}x${height}` };
}

/**
 * Compute exact CSS box dimensions for a guest framebuffer of size
 * `guestW x guestH` inside a browser viewport of `viewportCssW x viewportCssH`
 * at `dpr` (window.devicePixelRatio).
 *
 * Modes:
 * - 'exact-1to1' (default): 1 guest pixel == 1 physical device pixel
 *   (cssW = guestW / dpr, cssH = guestH / dpr) whenever it fits inside the
 *   viewport; if the guest framebuffer exceeds the viewport's physical size,
 *   scales down uniformly while preserving exact aspect ratio (never stretches).
 * - 'integer-fit': largest integer physical scale (>= 1) that fits the viewport;
 *   falls back to uniform aspect-locked downscale if 1x does not fit.
 * - 'fit-aspect': uniform aspect-locked scale to fill as much of the viewport
 *   as possible without stretching or cropping.
 */
export function computePixelParityLayout({
  guestW,
  guestH,
  viewportCssW,
  viewportCssH,
  dpr = 1,
  fullscreen = false,
  mode = 'exact-1to1',
} = {}) {
  const gw = Math.max(1, Math.round(Number(guestW) || DEFAULT_GUEST_WIDTH));
  const gh = Math.max(1, Math.round(Number(guestH) || DEFAULT_GUEST_HEIGHT));
  const vw = Math.max(1, Number(viewportCssW) || gw);
  const vh = Math.max(1, Number(viewportCssH) || gh);
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;

  // CSS size for 1 guest pixel == 1 physical pixel
  const exactCssW = gw / safeDpr;
  const exactCssH = gh / safeDpr;

  let cssW = exactCssW;
  let cssH = exactCssH;
  let resolvedMode = mode;

  if (mode === 'fit-aspect') {
    const s = Math.min(vw / gw, vh / gh);
    cssW = gw * s;
    cssH = gh * s;
  } else if (mode === 'integer-fit') {
    const maxPhysScale = Math.floor(Math.min((vw * safeDpr) / gw, (vh * safeDpr) / gh));
    if (maxPhysScale >= 1) {
      cssW = (gw * maxPhysScale) / safeDpr;
      cssH = (gh * maxPhysScale) / safeDpr;
    } else {
      const s = Math.min(vw / exactCssW, vh / exactCssH);
      cssW = exactCssW * s;
      cssH = exactCssH * s;
      resolvedMode = 'downscaled-aspect';
    }
  } else {
    // 'exact-1to1'
    if (exactCssW <= vw + 0.5 && exactCssH <= vh + 0.5) {
      cssW = exactCssW;
      cssH = exactCssH;
      resolvedMode = 'exact-1to1';
    } else {
      const s = Math.min(vw / exactCssW, vh / exactCssH);
      cssW = exactCssW * s;
      cssH = exactCssH * s;
      resolvedMode = 'downscaled-aspect';
    }
  }

  const scaleX = cssW / gw;
  const scaleY = cssH / gh;
  const physicalScaleX = (cssW * safeDpr) / gw;
  const physicalScaleY = (cssH * safeDpr) / gh;
  const aspectGuest = gw / gh;
  const aspectCss = cssW / cssH;
  const stretched = Math.abs(physicalScaleX - physicalScaleY) > 0.005;
  const exact1to1 =
    !stretched &&
    Math.abs(physicalScaleX - 1) < 0.005 &&
    Math.abs(physicalScaleY - 1) < 0.005;
  const integerScaled =
    !stretched &&
    physicalScaleX >= 1 &&
    Math.abs(physicalScaleX - Math.round(physicalScaleX)) < 0.005;

  return {
    guestW: gw,
    guestH: gh,
    backingW: gw,
    backingH: gh,
    viewportCssW: vw,
    viewportCssH: vh,
    cssW,
    cssH,
    dpr: safeDpr,
    scaleX,
    scaleY,
    physicalScaleX,
    physicalScaleY,
    aspectGuest,
    aspectCss,
    stretched,
    exact1to1,
    integerScaled,
    fullscreen: Boolean(fullscreen),
    mode: resolvedMode,
  };
}

/**
 * Apply a computed PixelParityLayout to the viewport wrapper and canvas
 * elements without mutating transferred OffscreenCanvas dimensions.
 */
export function applyPixelParity(viewportEl, canvases, layout) {
  if (viewportEl && layout) {
    viewportEl.style.width = `${layout.cssW}px`;
    viewportEl.style.height = `${layout.cssH}px`;
  }
  const rendering = layout && (layout.exact1to1 || layout.integerScaled) ? 'pixelated' : 'auto';
  for (const c of canvases || []) {
    if (!c) continue;
    c.style.imageRendering = rendering;
  }
  return layout;
}
