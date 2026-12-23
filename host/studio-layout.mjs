// Studio UI chrome protection and game-window plane layout for XNU-WASM.
//
// In Roblox Studio on macOS, the Studio UI (macOS menu bar, window titlebar,
// ribbon toolbar, right-hand Explorer/Properties docks, and bottom status bar)
// lives on Layer 0. If a game/player surface arrives as a hardware plane on
// layers 1-3 (port/iokit-wasm/XNUWasmDisplay.cpp setPlane -> host/planes.mjs)
// with a full-display or chrome-overlapping destination rect, this module
// constrains that non-cursor plane into the central Studio 3D viewport safe
// region while preserving aspect ratio and keeping the cursor plane (hot != null)
// unconstrained and always on top.

export const DEFAULT_STUDIO_CHROME_INSETS = Object.freeze({
  // Base pixel insets at the default 1024x768 guest display:
  //   top:    24 px macOS menu bar + 28 px window titlebar + 96 px Studio ribbon = 148 px
  //   right:  236 px Explorer/Properties right dock column
  //   bottom: 24 px Studio status/output bar
  //   left:   16 px left window gutter/tool strip
  baseWidth: 1024,
  baseHeight: 768,
  top: 148,
  right: 236,
  bottom: 24,
  left: 16,
  minViewportW: 240,
  minViewportH: 160,
});

function resolveInsets(displayW, displayH, opts) {
  const base = DEFAULT_STUDIO_CHROME_INSETS;
  const custom = opts && typeof opts === 'object' ? opts : {};
  const scaleX = custom.fixed ? 1 : displayW / (custom.baseWidth ?? base.baseWidth);
  const scaleY = custom.fixed ? 1 : displayH / (custom.baseHeight ?? base.baseHeight);
  let top = Math.max(0, Math.round((custom.top ?? base.top) * scaleY));
  let right = Math.max(0, Math.round((custom.right ?? base.right) * scaleX));
  let bottom = Math.max(0, Math.round((custom.bottom ?? base.bottom) * scaleY));
  let left = Math.max(0, Math.round((custom.left ?? base.left) * scaleX));

  const minW = Math.min(displayW, custom.minViewportW ?? base.minViewportW);
  const minH = Math.min(displayH, custom.minViewportH ?? base.minViewportH);
  if (displayW - left - right < minW) {
    const avail = Math.max(0, displayW - minW);
    const sum = left + right || 1;
    left = Math.floor((left / sum) * avail);
    right = avail - left;
  }
  if (displayH - top - bottom < minH) {
    const avail = Math.max(0, displayH - minH);
    const sum = top + bottom || 1;
    top = Math.floor((top / sum) * avail);
    bottom = avail - top;
  }
  return { top, right, bottom, left };
}

/**
 * Compute the protected central Studio 3D viewport rectangle [x, y, w, h]
 * inside a guest display of displayW x displayH pixels.
 */
export function computeStudioSafeViewport(displayW, displayH, opts = null) {
  const W = Math.max(1, Math.round(displayW || 1024));
  const H = Math.max(1, Math.round(displayH || 768));
  const { top, right, bottom, left } = resolveInsets(W, H, opts);
  return [left, top, Math.max(1, W - left - right), Math.max(1, H - top - bottom)];
}

/**
 * True if dst [x, y, w, h] intrudes into any protected Studio chrome band
 * outside safeViewport [vx, vy, vw, vh].
 */
export function rectOverlapsStudioChrome(dst, safeViewport) {
  const [dx, dy, dw, dh] = dst;
  const [vx, vy, vw, vh] = safeViewport;
  return dx < vx || dy < vy || dx + dw > vx + vw || dy + dh > vy + vh;
}

/**
 * Constrain a non-cursor plane (hot == null) so it never paints over the
 * Studio UI chrome. Cursor planes (hot != null) are returned unchanged.
 */
export function constrainPlaneToStudioViewport(plane, opts = null) {
  const originalDst = [...plane.dst];
  const displayW = plane.display?.[0] || 1024;
  const displayH = plane.display?.[1] || 768;
  const safeViewport = computeStudioSafeViewport(displayW, displayH, opts);

  // Hardware cursor planes carry a hot spot (PLANE_ORIGIN) and must move freely over menus/docks.
  if (plane.hot) {
    return { dst: originalDst, constrained: false, safeViewport, originalDst };
  }

  const [dx, dy, dw, dh] = originalDst;
  if (dw <= 0 || dh <= 0 || !rectOverlapsStudioChrome(originalDst, safeViewport)) {
    return { dst: originalDst, constrained: false, safeViewport, originalDst };
  }

  const [vx, vy, vw, vh] = safeViewport;
  // Uniform aspect-preserving fit inside [vx, vy, vw, vh], centered in the Studio viewport.
  const srcW = plane.src?.[2] > 0 ? plane.src[2] : dw;
  const srcH = plane.src?.[3] > 0 ? plane.src[3] : dh;
  const scale = Math.min(vw / srcW, vh / srcH);
  const fitW = Math.max(1, Math.min(vw, Math.round(srcW * scale)));
  const fitH = Math.max(1, Math.min(vh, Math.round(srcH * scale)));
  const fitX = vx + Math.floor((vw - fitW) / 2);
  const fitY = vy + Math.floor((vh - fitH) / 2);

  return {
    dst: [fitX, fitY, fitW, fitH],
    constrained: true,
    safeViewport,
    originalDst,
  };
}

/**
 * Order visible planes so non-cursor game/video surfaces (layers 2-3) always
 * composite BELOW the hardware cursor plane (CursorPlane=1, hot != null).
 */
export function sortPlanesStudioOrder(planes) {
  return [...planes].sort((a, b) => {
    const aCur = a.hot ? 1 : 0;
    const bCur = b.hot ? 1 : 0;
    if (aCur !== bCur) return aCur - bCur;
    return a.layer - b.layer;
  });
}
