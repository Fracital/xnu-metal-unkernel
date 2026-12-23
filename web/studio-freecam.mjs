// Studio Freecam controller for XNU-WASM macOS Roblox Studio.
//
// Two explicit, honest modes:
// 1. 'guest-hid' (default): drives the REAL Roblox Studio viewport camera
//    inside the macOS guest using real HID input events (Pointer Lock +
//    virtual Right-Mouse-Button hold + WASD/Q/E/Shift + center-warp cursor
//    sweeps so XNUWasmHIDDevice's absolute 0..dispW-1 pointer never stalls
//    at screen edges).
// 2. 'host-surface' (clearly labeled host-side override): transforms the host
//    display surface (#studio-viewport) with a 3D/2D camera override (pan,
//    zoom, yaw, pitch) when the guest has no Luau Camera IPC hook exposed.
//
// Pure ES module (works in browser and Node unit tests).
import { HID } from './keymap.mjs';

const MOVE_CODES = new Set([
  'KeyW',
  'KeyA',
  'KeyS',
  'KeyD',
  'KeyQ',
  'KeyE',
  'ShiftLeft',
  'ShiftRight',
]);

const RMB_CODE = 1; // XNUWasmHIDDevice button bit 1 = right mouse button

export function createStudioFreecam({
  sendEvent,
  getDisplaySize,
  viewportEl = null,
  screenEl = null,
  onChange = null,
  sensitivity = 0.85,
  edgeMargin = 64,
} = {}) {
  const state = {
    active: false,
    mode: 'guest-hid', // 'guest-hid' | 'host-surface'
    pointerLocked: false,
    rmbHeld: false,
    // Guest virtual cursor in display pixels
    cursorX: 512,
    cursorY: 384,
    warps: 0,
    // Host-side surface camera override state (identity when 0,0,1,0,0)
    panX: 0,
    panY: 0,
    zoom: 1,
    yawDeg: 0,
    pitchDeg: 0,
    speed: 1,
    heldKeys: new Set(),
  };

  let rafId = 0;
  let lastTickMs = 0;

  const emitChange = () => {
    onChange?.(getState());
  };

  const getSize = () => {
    const s = getDisplaySize?.() || { width: 1024, height: 768 };
    return {
      width: Math.max(64, Math.round(s.width || 1024)),
      height: Math.max(64, Math.round(s.height || 768)),
    };
  };

  const applyHostSurfaceTransform = () => {
    if (!viewportEl) return;
    const isIdentity =
      Math.abs(state.panX) < 0.01 &&
      Math.abs(state.panY) < 0.01 &&
      Math.abs(state.zoom - 1) < 0.001 &&
      Math.abs(state.yawDeg) < 0.01 &&
      Math.abs(state.pitchDeg) < 0.01;
    if (isIdentity) {
      viewportEl.style.transform = '';
      viewportEl.style.transformOrigin = '';
    } else {
      viewportEl.style.transformOrigin = '50% 50%';
      viewportEl.style.transform =
        `perspective(1200px) translate3d(${state.panX.toFixed(1)}px, ${state.panY.toFixed(1)}px, 0px) ` +
        `scale(${state.zoom.toFixed(4)}) rotateX(${state.pitchDeg.toFixed(2)}deg) rotateY(${state.yawDeg.toFixed(2)}deg)`;
    }
  };

  const releaseAllGuestInputs = () => {
    for (const code of state.heldKeys) {
      const usage = HID[code];
      if (usage !== undefined) sendEvent?.(2, 0, usage, 0, 0);
    }
    state.heldKeys.clear();
    if (state.rmbHeld) {
      sendEvent?.(5, 0, RMB_CODE, 0, 0);
      state.rmbHeld = false;
    }
  };

  const centerGuestCursor = () => {
    const { width, height } = getSize();
    state.cursorX = Math.round(width * 0.5);
    state.cursorY = Math.round(height * 0.5);
    sendEvent?.(3, 0, 0, state.cursorX, state.cursorY);
  };

  const engageGuestRmb = () => {
    centerGuestCursor();
    if (!state.rmbHeld) {
      sendEvent?.(4, 0, RMB_CODE, 0, 0);
      state.rmbHeld = true;
    }
  };

  const stepHostSurface = (dtSec) => {
    if (!state.active || state.mode !== 'host-surface') return;
    const slow = state.heldKeys.has('ShiftLeft') || state.heldKeys.has('ShiftRight') ? 0.3 : 1.0;
    const panStep = 420 * state.speed * slow * dtSec;
    const zoomStep = 0.9 * state.speed * slow * dtSec;
    let dirty = false;
    if (state.heldKeys.has('KeyA')) { state.panX += panStep; dirty = true; }
    if (state.heldKeys.has('KeyD')) { state.panX -= panStep; dirty = true; }
    if (state.heldKeys.has('KeyW')) { state.panY += panStep; dirty = true; }
    if (state.heldKeys.has('KeyS')) { state.panY -= panStep; dirty = true; }
    if (state.heldKeys.has('KeyE')) { state.zoom = Math.min(4, state.zoom * (1 + zoomStep)); dirty = true; }
    if (state.heldKeys.has('KeyQ')) { state.zoom = Math.max(0.25, state.zoom / (1 + zoomStep)); dirty = true; }
    if (dirty) {
      applyHostSurfaceTransform();
      emitChange();
    }
  };

  const tick = (now) => {
    if (!state.active || state.mode !== 'host-surface') {
      rafId = 0;
      return;
    }
    const dt = lastTickMs ? Math.min(0.1, (now - lastTickMs) / 1000) : 0.016;
    lastTickMs = now;
    stepHostSurface(dt);
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(tick);
    }
  };

  const startHostLoop = () => {
    if (rafId || typeof requestAnimationFrame !== 'function') return;
    lastTickMs = 0;
    rafId = requestAnimationFrame(tick);
  };

  const stopHostLoop = () => {
    if (rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    rafId = 0;
    lastTickMs = 0;
  };

  function handleMouseDelta(dx, dy) {
    if (!state.active) return false;
    const sdx = dx * sensitivity;
    const sdy = dy * sensitivity;
    if (state.mode === 'guest-hid') {
      const { width, height } = getSize();
      const margin = Math.min(edgeMargin, Math.floor(Math.min(width, height) * 0.25));
      let nx = state.cursorX + sdx;
      let ny = state.cursorY + sdy;
      if (nx < margin || nx > width - margin || ny < margin || ny > height - margin) {
        // Re-center without stalling at XNUWasmHIDDevice's absolute bounds.
        if (state.rmbHeld) {
          sendEvent?.(5, 0, RMB_CODE, 0, 0);
          state.rmbHeld = false;
        }
        centerGuestCursor();
        sendEvent?.(4, 0, RMB_CODE, 0, 0);
        state.rmbHeld = true;
        state.warps++;
        nx = state.cursorX + sdx;
        ny = state.cursorY + sdy;
      }
      state.cursorX = Math.max(0, Math.min(width - 1, Math.round(nx)));
      state.cursorY = Math.max(0, Math.min(height - 1, Math.round(ny)));
      sendEvent?.(3, 0, 0, state.cursorX, state.cursorY);
      emitChange();
      return true;
    }

    // Host-side surface camera override
    state.yawDeg = Math.max(-45, Math.min(45, state.yawDeg + sdx * 0.12));
    state.pitchDeg = Math.max(-35, Math.min(35, state.pitchDeg - sdy * 0.12));
    applyHostSurfaceTransform();
    emitChange();
    return true;
  }

  function handleKeyDown(code, mods = 0, repeat = false) {
    if (!state.active) return false;
    if (code === 'Escape') {
      deactivate();
      return true;
    }
    if (state.mode === 'host-surface' && code === 'KeyR') {
      resetHostSurface();
      return true;
    }
    if (!MOVE_CODES.has(code)) return false;
    state.heldKeys.add(code);
    if (state.mode === 'guest-hid' && !repeat) {
      const usage = HID[code];
      if (usage !== undefined) sendEvent?.(1, mods, usage, 0, 0);
    }
    return true;
  }

  function handleKeyUp(code, mods = 0) {
    if (!state.active) return false;
    if (!MOVE_CODES.has(code)) return false;
    state.heldKeys.delete(code);
    if (state.mode === 'guest-hid') {
      const usage = HID[code];
      if (usage !== undefined) sendEvent?.(2, mods, usage, 0, 0);
    }
    return true;
  }

  function handleWheel(deltaY) {
    if (!state.active) return false;
    const factor = deltaY < 0 ? 1.12 : 1 / 1.12;
    if (state.mode === 'host-surface') {
      state.zoom = Math.max(0.25, Math.min(4, state.zoom * factor));
      applyHostSurfaceTransform();
      emitChange();
      return true;
    }
    state.speed = Math.max(0.2, Math.min(5, state.speed * factor));
    const wheelVal = deltaY < 0 ? -100 : 100;
    sendEvent?.(6, 0, 0, 0, wheelVal);
    emitChange();
    return true;
  }

  function activate(mode = state.mode) {
    if (state.active && state.mode === mode) return;
    if (state.active) deactivate();
    state.mode = mode === 'host-surface' ? 'host-surface' : 'guest-hid';
    state.active = true;
    if (state.mode === 'guest-hid') {
      engageGuestRmb();
      try { screenEl?.focus?.({ preventScroll: true }); } catch {}
      try { screenEl?.requestPointerLock?.(); } catch {}
    } else {
      startHostLoop();
      applyHostSurfaceTransform();
    }
    emitChange();
  }

  function deactivate() {
    if (!state.active) return;
    state.active = false;
    stopHostLoop();
    releaseAllGuestInputs();
    if (typeof document !== 'undefined' && document.pointerLockElement === screenEl) {
      try { document.exitPointerLock?.(); } catch {}
    }
    state.pointerLocked = false;
    emitChange();
  }

  function toggle(mode = state.mode) {
    if (state.active && state.mode === mode) deactivate();
    else activate(mode);
    return state.active;
  }

  function setMode(mode) {
    const next = mode === 'host-surface' ? 'host-surface' : 'guest-hid';
    if (state.mode === next) return;
    const wasActive = state.active;
    if (wasActive) deactivate();
    state.mode = next;
    if (next === 'guest-hid') resetHostSurface();
    if (wasActive) activate(next);
    else emitChange();
  }

  function resetHostSurface() {
    state.panX = 0;
    state.panY = 0;
    state.zoom = 1;
    state.yawDeg = 0;
    state.pitchDeg = 0;
    applyHostSurfaceTransform();
    emitChange();
  }

  function onPointerLockChange(locked) {
    state.pointerLocked = Boolean(locked);
    if (!locked && state.active && state.mode === 'guest-hid') {
      deactivate();
      return;
    }
    emitChange();
  }

  function getState() {
    return {
      active: state.active,
      mode: state.mode,
      pointerLocked: state.pointerLocked,
      rmbHeld: state.rmbHeld,
      cursorX: state.cursorX,
      cursorY: state.cursorY,
      warps: state.warps,
      panX: state.panX,
      panY: state.panY,
      zoom: state.zoom,
      yawDeg: state.yawDeg,
      pitchDeg: state.pitchDeg,
      speed: state.speed,
      heldKeys: [...state.heldKeys],
    };
  }

  return {
    activate,
    deactivate,
    toggle,
    setMode,
    resetHostSurface,
    handleMouseDelta,
    handleKeyDown,
    handleKeyUp,
    handleWheel,
    stepHostSurface,
    onPointerLockChange,
    getState,
  };
}
