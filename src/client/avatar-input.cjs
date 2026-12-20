"use strict";
const { avatarFrame } = require("../avatar/framing.mjs");

const { FRAMING } = require("../host/avatar-contract.mjs");
const clamp = (x, min, max) => Math.min(max, Math.max(min, x));

// Keep enough of the model in view to recover by dragging. At high zoom the
// shoes can be multiple viewport heights below the head-anchored default.
function boundCamera(camera, layout) {
  const framing = clamp(camera.framing, FRAMING.min, FRAMING.max);
  let maxX = 0.35, minY = -0.35, maxY = 0.35;
  if (layout?.modelAspect && layout.aspect) {
    const { size, y } = avatarFrame(framing, layout);
    const halfWidth = layout.modelAspect / (2 * size);
    const halfHeight = 0.5 / size;
    const usable = Math.max(0.12, 1 - layout.insetTop - layout.insetBottom);
    const margin = Math.min(halfHeight, usable * 0.15);
    maxX = layout.aspect / 2 + halfWidth - Math.min(halfWidth, layout.aspect * 0.15);
    minY = layout.insetTop + margin - 0.5 - halfHeight - y / size;
    maxY = 0.5 - layout.insetBottom - margin + halfHeight - y / size;
  }
  return {
    framing, offsetX: clamp(camera.offsetX, -maxX, maxX),
    offsetY: clamp(camera.offsetY, minY, maxY),
  };
}

// Between half and full body the renderer eases into the unobstructed area.
// Invert this monotone interval so a 10% pinch changes *displayed* scale by
// 10% even with the studio open. The two outer intervals are linear.
function framingForSize(size, layout) {
  if (size <= 0.6) return Math.max(FRAMING.min, size);
  const full = avatarFrame(FRAMING.full, layout).size;
  if (size >= full) return Math.min(FRAMING.max, size / full);
  let lo = 0.6, hi = FRAMING.full;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (avatarFrame(mid, layout).size < size) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

// x and y are pointer distances from canvas center, in viewport heights.
function zoomAt(cam, layout, factor, x, y) {
  const before = avatarFrame(cam.framing, layout);
  const framing = framingForSize(before.size * factor, layout);
  if (framing === cam.framing) return cam;
  const after = avatarFrame(framing, layout);
  const scale = before.size / after.size;
  return boundCamera({
    framing,
    offsetX: x + (cam.offsetX - x) * scale,
    offsetY: y + (cam.offsetY - y) * scale + (before.y - after.y) / after.size,
  }, layout);
}

function wheelDevice(ev) {
  // Both devices emit wheel. Detect discrete notches and keep this decision
  // for a whole burst, including the small deltas at the end of inertia.
  if (ev.deltaMode !== 0) return "mouse";
  if (ev.deltaX) return "trackpad";
  const dy = Math.abs(ev.deltaY);
  if (dy >= 48 && Number.isInteger(dy)) return "mouse";
  if (ev.wheelDeltaY && ev.wheelDeltaY % 120 === 0 && dy >= 16) return "mouse";
  return "trackpad";
}

function bindAvatarInput(el, runtime, setGrabbing) {
  const doc = el.ownerDocument, win = doc.defaultView;
  const points = new Map();
  let drag, pinch, wheelMode, wheelTime = -Infinity, gestureScale = 0;
  let raf = null, base, pending, rect;

  // Only schedule work while input is arriving. Accumulate all deltas, and
  // never replace a newer preset (including one set by voice) with a stale move.
  function flush() {
    if (raf === null) return;
    win.cancelAnimationFrame(raf);
    raf = null;
    rect = null;
    if (base === runtime.getCamera()) runtime.setCamera(pending);
  }
  function update(transform) {
    const layout = runtime.getLayout(el);
    if (!layout?.modelAspect || !layout.aspect) return;
    if (raf === null || base !== runtime.getCamera()) {
      base = pending = runtime.getCamera();
      runtime.cancelPick();
    }
    pending = transform(pending, layout);
    if (raf === null) raf = win.requestAnimationFrame(flush);
  }
  function pan(dx, dy) {
    update((cam, layout) => boundCamera({
      framing: cam.framing,
      offsetX: cam.offsetX + dx / layout.height,
      offsetY: cam.offsetY + dy / layout.height,
    }, layout));
  }
  function zoom(ev, factor) {
    update((cam, layout) => {
      rect ??= el.getBoundingClientRect();
      if (!rect.width || !rect.height) return cam;
      const x = Number.isFinite(ev.clientX) ? ((ev.clientX - rect.left) / rect.width - 0.5) * layout.aspect : 0;
      const y = Number.isFinite(ev.clientY) ? (ev.clientY - rect.top) / rect.height - 0.5 : 0;
      return zoomAt(cam, layout, factor, x, y);
    });
  }
  function consume(ev) {
    if (ev.cancelable) ev.preventDefault();
    ev.stopPropagation();
  }
  function wheel(ev) {
    const mode = runtime.getState().inputMode;
    if (!mode || (!ev.deltaX && !ev.deltaY)) return;
    consume(ev);
    if (gestureScale || drag?.pan || pinch) return;
    if (drag) drag.moved = true;
    const unit = ev.deltaMode === 1 ? 32 : ev.deltaMode === 2 ? 120 : 1;
    const dy = ev.deltaY * unit;
    if (ev.ctrlKey) {
      // Chromium / Firefox report a trackpad pinch as a control-wheel.
      zoom(ev, Math.exp(clamp(dy * 0.01, -0.5, 0.5)));
      return;
    }
    if (ev.timeStamp - wheelTime > 160 || ev.timeStamp < wheelTime) wheelMode = wheelDevice(ev);
    wheelTime = ev.timeStamp;
    if ((mode === "auto" ? wheelMode : mode) === "trackpad") {
      pan(-ev.deltaX * unit, -dy);
    } else if (dy) {
      zoom(ev, Math.exp(clamp(dy * 0.0018, -0.35, 0.35)));
    }
  }
  function gesture(ev) {
    // Safari on macOS supplies a cumulative scale instead of control-wheel.
    if (!runtime.getState().inputMode) return;
    consume(ev);
    if (ev.type === "gesturestart") {
      if (drag) drag.moved = true;
      gestureScale = 1;
    } else if (ev.type === "gestureend") gestureScale = 0;
    else if (gestureScale && ev.scale > 0) {
      if (ev.scale !== gestureScale) zoom(ev, gestureScale / ev.scale);
      gestureScale = ev.scale;
    }
  }

  function coordinates(ev) {
    const box = el.getBoundingClientRect();
    if (!(box.width && box.height)) return;
    return {
      x: 2 * (ev.clientX - box.left) / box.width - 1,
      y: 1 - 2 * (ev.clientY - box.top) / box.height,
    };
  }
  function down(ev) {
    const touch = ev.pointerType === "touch";
    const middle = ev.pointerType === "mouse" && ev.button === 1;
    if (!touch && ev.button !== 0 && !middle) return;
    if (middle) consume(ev);
    if (points.size && (!touch || !drag?.touch || points.size >= 2)) return;
    flush();
    const p = coordinates(ev);
    if (!p) return;
    const x = ev.clientX, y = ev.clientY;
    if (!middle) runtime.lookAt(p.x, p.y);
    points.set(ev.pointerId, { x, y });
    if (points.size === 2) {
      const a = points.values().next().value;
      pinch = {
        dist: Math.hypot(a.x - x, a.y - y), x: (a.x + x) / 2, y: (a.y + y) / 2,
        camera: runtime.getCamera(),
      };
      drag.moved = true;
      setGrabbing(true);
    } else {
      drag = { id: ev.pointerId, touch, pan: middle, x, y, moved: false };
      if (middle) setGrabbing(true);
    }
    if (middle || touch) runtime.cancelPick();
    try { el.setPointerCapture(ev.pointerId); } catch {}
  }
  function move(ev) {
    const p = points.get(ev.pointerId);
    if (!p) return;
    if (drag?.pan && !(ev.buttons & 4)) return end(ev, true);
    const dx = ev.clientX - p.x, dy = ev.clientY - p.y;
    p.x = ev.clientX;
    p.y = ev.clientY;
    if (pinch) {
      // Retain touchscreens' simultaneous two-finger pan and zoom.
      const layout = runtime.getLayout(el);
      if (!layout?.width || !layout.height) return;
      const [a, b] = points.values();
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const cam = pinch.camera;
      runtime.setCamera({
        framing: dist > 8 && pinch.dist > 8 ? cam.framing * pinch.dist / dist : cam.framing,
        offsetX: cam.offsetX + ((a.x + b.x) / 2 - pinch.x) / layout.height,
        offsetY: cam.offsetY + ((a.y + b.y) / 2 - pinch.y) / layout.height,
      });
    } else if (drag?.pan) {
      if (dx || dy) pan(dx, dy);
    } else if (drag && !drag.moved && Math.hypot(p.x - drag.x, p.y - drag.y) > (drag.touch ? 14 : 6)) {
      drag.moved = true;
      runtime.cancelPick();
    }
  }
  function release(id) {
    try { el.releasePointerCapture(id); } catch {}
  }
  function end(ev, cancelled = false) {
    if (!points.delete(ev.pointerId)) return;
    const tap = !cancelled && !pinch && !drag.pan && !drag.moved && drag.id === ev.pointerId &&
      Math.hypot(ev.clientX - drag.x, ev.clientY - drag.y) <= (drag.touch ? 14 : 6);
    release(ev.pointerId);
    pinch = null;
    if (!points.size) drag = null;
    setGrabbing(false);
    flush();
    if (!tap) return;
    const p = coordinates(ev);
    if (!p || Math.abs(p.x) > 1 || Math.abs(p.y) > 1) return;
    if (ev.pointerType === "mouse") runtime.pickAt(p.x, p.y, ev.clientX, ev.clientY);
    else runtime.tapAt(p.x, p.y);
  }
  function resetInput() {
    flush();
    runtime.cancelPick();
    for (const id of points.keys()) release(id);
    points.clear();
    drag = pinch = null;
    wheelTime = -Infinity;
    gestureScale = 0;
    setGrabbing(false);
  }
  function middleClick(ev) {
    if (ev.button === 1) consume(ev);
  }
  const cleanups = [];
  function listen(target, type, fn, options) {
    target.addEventListener(type, fn, options);
    cleanups.push(() => target.removeEventListener(type, fn, options));
  }
  const active = { passive: false };
  listen(el, "wheel", wheel, active);
  for (const name of ["gesturestart", "gesturechange", "gestureend"]) listen(el, name, gesture, active);
  // Keep WKWebView scrolling and callouts off the touch surface only.
  for (const name of ["touchstart", "touchmove"]) listen(el, name, ev => {
    if (ev.cancelable) ev.preventDefault();
  }, active);
  listen(el, "pointerdown", down);
  listen(el, "mousedown", middleClick);
  listen(el, "auxclick", middleClick);
  listen(el, "lostpointercapture", ev => end(ev, true));
  listen(win, "pointermove", move, { capture: true, passive: true });
  listen(win, "pointerup", ev => end(ev), true);
  listen(win, "pointercancel", ev => end(ev, true), true);
  listen(win, "blur", resetInput);
  listen(win, "pagehide", resetInput, true);
  listen(doc, "visibilitychange", () => { if (doc.hidden) resetInput(); }, true);
  return () => {
    for (const remove of cleanups) remove();
    resetInput();
  };
}

module.exports = { bindAvatarInput, boundCamera, zoomAt };
