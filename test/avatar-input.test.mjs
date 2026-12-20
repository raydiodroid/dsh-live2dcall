import test from "node:test";
import assert from "node:assert/strict";
import { bindAvatarInput, boundCamera } from "../src/client/avatar-input.cjs";

function fixture(t, mode = "auto") {
  const win = new EventTarget(), doc = new EventTarget(), el = new EventTarget();
  const frames = new Set(), captured = new Set(), updates = [], picks = [], taps = [];
  const layout = { width: 400, height: 800, aspect: 0.5, modelAspect: 0.48, insetTop: 0.1, insetBottom: 0.18 };
  const state = { inputMode: mode };
  let camera = { framing: 0.52, offsetX: 0, offsetY: 0 }, grabbing = false;
  doc.defaultView = win;
  el.ownerDocument = doc;
  el.getBoundingClientRect = () => ({ ...layout, left: 25, top: 50 });
  el.setPointerCapture = id => captured.add(id);
  el.releasePointerCapture = id => captured.delete(id);
  win.requestAnimationFrame = fn => { frames.add(fn); return fn; };
  win.cancelAnimationFrame = fn => frames.delete(fn);
  const runtime = {
    getCamera: () => camera, getLayout: () => layout, getState: () => state,
    setCamera(next) { updates.push(camera = boundCamera(next, mode ? layout : null)); },
    lookAt() {}, cancelPick() {}, pickAt(...args) { picks.push(args); }, tapAt(...args) { taps.push(args); },
  };
  const unbind = bindAvatarInput(el, runtime, value => { grabbing = value; });
  t.after(unbind);
  function event(type, values = {}, target = el) {
    const e = new Event(type, { cancelable: true });
    Object.defineProperty(e, "timeStamp", { value: values.at ?? 0 });
    Object.assign(e, {
      pointerId: 1, pointerType: "mouse", button: 0, clientX: 225, clientY: 450,
      deltaMode: 0, deltaX: 0, deltaY: 0, ...values,
    });
    target.dispatchEvent(e);
    return e.defaultPrevented;
  }
  const move = props => event("pointermove", props, win);
  const up = props => event("pointerup", props, win);
  const wheel = props => event("wheel", props);
  const tick = () => { for (const f of [...frames]) f(); };
  return { win, doc, state, frames, captured, updates, picks, taps, event, move, up, wheel, tick,
    camera: runtime.getCamera, grab: () => grabbing, preset: c => { camera = c; } };
}

test("trackpad inertia pans both axes, with one commit per frame and no permanent animation loop", t => {
  const { wheel, frames, updates, tick, camera, win, event } = fixture(t);
  assert.ok(!event("wheel", { deltaY: 20 }, win), "no global interception");
  assert.ok(wheel({ deltaX: 4, deltaY: -12 }));
  assert.ok(wheel({ deltaY: -80 }), "a fast swipe retains its type");
  for (let i = 0; i < 8; i++) wheel({ deltaX: 0.5, deltaY: -1 });
  assert.equal(frames.size, 1);
  assert.equal(updates.length, 0);
  tick();
  assert.equal(updates.length, 1);
  assert.equal(camera().framing, 0.52);
  assert.ok(Math.abs(camera().offsetX + 8 / 800) < 1e-8);
  assert.ok(Math.abs(camera().offsetY - 100 / 800) < 1e-8);
  assert.equal(frames.size, 0);
});

test("auto detection unlocks after a pause so the user can switch devices", t => {
  const { wheel, tick, camera } = fixture(t);
  wheel({ at: 1, deltaX: 4, deltaY: -10 });
  tick();
  const before = camera();
  wheel({ at: 250, deltaY: -120 });
  tick();
  assert.ok(camera().framing < before.framing);
  const zoomed = camera();
  wheel({ at: 500, deltaY: -12 });
  tick();
  assert.equal(camera().framing, zoomed.framing);
  assert.ok(camera().offsetY > zoomed.offsetY);
});

test("mouse notches zoom around the cursor and manual mode overrides ambiguous hardware", t => {
  const { wheel, tick, camera, state } = fixture(t);
  wheel({ deltaY: -100, clientX: 325, clientY: 250 });
  wheel({ deltaY: -1, clientX: 325, clientY: 250 });
  tick();
  const a = camera();
  assert.ok(a.framing < 0.52 && a.offsetX < 0 && a.offsetY < 0);
  assert.ok(Math.abs(a.framing - 0.52 * Math.exp(-101 * 0.0018)) < 1e-8);
  state.inputMode = "trackpad";
  wheel({ deltaY: 100 });
  tick();
  assert.equal(camera().framing, a.framing);
  assert.equal(camera().offsetY, a.offsetY - 0.125);
  wheel({ ctrlKey: true, deltaY: -6 });
  tick();
  const b = camera();
  assert.ok(b.framing < a.framing);
  state.inputMode = "mouse";
  wheel({ deltaY: 3 });
  tick();
  assert.ok(camera().framing > b.framing);
});

for (const deltaMode of [1, 2]) {
  test("auto mode treats " + (deltaMode === 1 ? "line" : "page") + " deltas as wheel zoom", t => {
    const { wheel, tick, camera } = fixture(t);
    wheel({ deltaMode, deltaY: -1 });
    tick();
    assert.ok(camera().framing < 0.52);
  });
}

test("Safari cumulative pinch scales are applied once even if wheel also fires", t => {
  const { event, wheel, tick, camera } = fixture(t);
  assert.ok(event("gesturestart"));
  event("gesturechange", { scale: 1.2 });
  wheel({ ctrlKey: true, deltaY: -50 });
  event("gesturechange", { scale: 1.3 });
  event("gestureend");
  tick();
  assert.ok(Math.abs(camera().framing - 0.4) < 1e-8);
});

test("middle-drag captures, follows motion outside, and never generates a tap or autoscroll", t => {
  const { captured, event, grab, move, up, camera, picks, taps, frames } = fixture(t);
  assert.ok(event("pointerdown", { button: 1, buttons: 4, clientX: 413 }));
  assert.ok(event("mousedown", { button: 1 }));
  assert.ok(grab() && captured.has(1));
  move({ buttons: 4, clientX: 493, clientY: 410 });
  move({ buttons: 4, clientX: 533, clientY: 390 });
  up({ button: 1, clientX: 533, clientY: 390 });
  assert.equal(frames.size, 0, "last delta is committed on release");
  assert.equal(camera().framing, 0.52);
  assert.ok(Math.abs(camera().offsetX * 800 - 120) < 1e-8);
  assert.ok(Math.abs(camera().offsetY * 800 + 60) < 1e-8);
  assert.ok(event("auxclick", { button: 1 }));
  assert.ok(!grab() && captured.size === 0);
  event("pointerdown", { button: 1 });
  up({ button: 1 });
  assert.equal(picks.length + taps.length, 0);
});

test("left click picks once, left drag and secondary click neither tap nor move the camera", t => {
  const { event, move, up, picks, updates, grab } = fixture(t);
  event("pointerdown");
  assert.ok(!grab());
  up();
  event("pointerdown");
  move({ clientX: 260 });
  move({ clientX: 225 });
  up();
  event("pointerdown", { button: 2 });
  up({ button: 2 });
  assert.deepEqual(picks, [[0, 0, 225, 450]]);
  assert.equal(updates.length, 0);
});

test("cancellation, focus loss, lost capture and missing mouse buttons end the drag", t => {
  const { event, win, captured, updates, move, grab, picks } = fixture(t);
  for (const type of ["pointercancel", "blur", "lostpointercapture", "pointermove"]) {
    event("pointerdown", { button: 1 });
    if (type === "lostpointercapture") event(type);
    else event(type, { buttons: 0 }, win);
    assert.ok(!grab() && !captured.size);
    move({ buttons: 4, clientX: 270 });
  }
  assert.equal(updates.length + picks.length, 0);
});

test("a later preset wins over a queued wheel update", t => {
  const { wheel, preset, tick, updates } = fixture(t);
  wheel({ deltaY: 100 });
  preset({ framing: 1, offsetX: 0, offsetY: 0 });
  tick();
  assert.equal(updates.length, 0);
});

test("touch uses one finger for taps and two for simultaneous pan and pinch", t => {
  const { wheel, event, move, up, taps, picks, camera, captured } = fixture(t, null);
  assert.ok(!wheel({ deltaY: 50 }));
  assert.ok(!event("gesturestart"));
  const a = { pointerType: "touch", pointerId: 1, clientX: 125 };
  const b = { pointerType: "touch", pointerId: 2, clientX: 325 };
  event("pointerdown", a);
  up(a);
  event("pointerdown", a);
  move({ ...a, clientX: 175 });
  up(a);
  assert.deepEqual(taps, [[-0.5, 0]]);
  assert.equal(camera().framing, 0.52);
  event("pointerdown", a);
  event("pointerdown", b);
  move({ ...b, clientX: 375, clientY: 490 });
  assert.ok(camera().framing < 0.52);
  assert.equal(camera().offsetX, 25 / 800);
  assert.equal(camera().offsetY, 20 / 800);
  up(a);
  up(b);
  assert.equal(captured.size, 0);
  assert.equal(taps.length, 1);
  assert.equal(picks.length, 0);
});

test("touch pinch delegates camera bounds solely to runtime.setCamera", t => {
  const { event, move, up, camera, preset } = fixture(t, null);
  preset({ framing: 1.6, offsetX: 0, offsetY: 0 });
  const a = { pointerType: "touch", pointerId: 1, clientX: 100, clientY: 400 };
  const b = { pointerType: "touch", pointerId: 2, clientX: 200, clientY: 400 };
  event("pointerdown", a);
  event("pointerdown", b);
  move({ ...a, clientX: 420 });
  move({ ...b, clientX: 520 });
  // Mobile (mode=null) clamps offsetX to ±0.35; premature desktop layout clamping would cap it ~0.26.
  assert.equal(camera().offsetX, 0.35);
  up(a);
  up(b);
});
