import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { clientLoader } from "./helpers/client-loader.mjs";
import { Phone } from "../src/client/phone.cjs";
import { setImmediate as flush } from "node:timers/promises";

function phoneWithDevice(device = {}) {
  return clientLoader({ crypto, AbortController, AbortSignal, setTimeout, clearTimeout, performance }, {
    "./audio.cjs": { AudioDevice: class {
      constructor() {
        return { prepare() {}, listen() {}, close() {}, subscribeLevels: () => () => {},
          levels: () => ({ mic: 0, tts: 0 }), ...device };
      }
    } },
    "./api.cjs": { async host(path, { signal }) {
      if (path === "open") return Response.json({ key: "call-1", sessionId: "A" });
      if (path.startsWith("events?")) return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      return Response.json({});
    } },
  })("./phone.cjs").Phone;
}

// Supplying a panel element commits effects after refs are attached, including
// dependency changes and unmount cleanup for the visualViewport tests.
function panelFixture({ controller = Phone, window = new EventTarget(), panelElement, elements = {}, clock = {}, avatarRuntime = {}, api,
  sidebarRight = { mounted: { getSnapshot: () => "test-session" } } } = {}) {
  const slots = new Map(), style = {};
  const document = Object.assign(new EventTarget(), {
    head: { appendChild() {} }, getElementById: () => null, createElement: () => style,
  });
  const panelHooks = { state: [], effects: new Map() };
  const voiceHooks = { state: [], effects: new Map() };
  const overlayHooks = { state: [], effects: new Map() };
  const pending = [];
  let state, effects;
  let cursor = 0, phone;
  const react = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity).filter(v => v != null && v !== false && v !== "") };
    },
    useState(initial) {
      const i = cursor++;
      const cells = state;
      if (!(i in cells)) cells[i] = typeof initial === "function" ? initial() : initial;
      return [cells[i], value => { cells[i] = typeof value === "function" ? value(cells[i]) : value; }];
    },
    useId: () => `fixture-${cursor++}`,
    useCallback: callback => callback,
    useRef(current) {
      const i = cursor++;
      return state[i] ||= { current };
    },
    useEffect(effect, deps) {
      const i = cursor++;
      if (!panelElement) return;
      const previous = effects.get(i);
      if (previous && deps.every((value, j) => Object.is(value, previous.deps[j]))) return;
      pending.push(() => {
        previous?.cleanup?.();
        effects.set(i, { deps, cleanup: effect() });
      });
    },
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  };
  const modules = {
    react,
    "./phone.cjs": { Phone: controller },
    ...(api && { "./api.cjs": api }),
    "./avatar.cjs": {
      Avatar() {},
      createAvatarRuntime(p) {
        phone = p;
        return {
          getState: () => ({ phase: "ready", gestures: [], expressions: [], activeExpressions: [] }),
          notifyVisibility() {}, setHostPaused() {},
          ...avatarRuntime,
        };
      },
    },
  };
  const load = clientLoader({
    document, window, ResizeObserver: window.ResizeObserver, AbortController, ...clock,
  }, modules);
  load("./index.cjs").apply({
    effect: run => run(),
    sidebarRightTabs: { register() {} },
    sidebarRight,
    slots: { inject: (_slot, run) => run(), register: ({ name }, component) => slots.set(name, component) },
  });
  function render(delta = {}, props) {
    phone.update(delta);
    ({ state, effects } = panelHooks);
    cursor = 0;
    const panel = slots.get("sidebar.right.pane.tab")(props);
    if (panelElement) panel.props.ref.current = panelElement;
    for (const [name, element] of Object.entries(elements)) {
      const ref = byClass(panel, name)?.props.ref;
      if (ref) ref.current = element;
    }
    for (const commit of pending.splice(0)) commit();
    return panel;
  }
  function voice() {
    const element = find(render(), node => node.type?.name === "VoiceSettings");
    ({ state, effects } = voiceHooks);
    cursor = 0;
    const result = element.type(element.props);
    for (const commit of pending.splice(0)) commit();
    return result;
  }
  function overlay() {
    ({ state, effects } = overlayHooks);
    cursor = 0;
    const element = slots.get("shell.overlay")();
    const compact = element.type(element.props);
    for (const commit of pending.splice(0)) commit();
    return compact;
  }
  function unmount(hooks = panelHooks) {
    for (const { cleanup } of hooks.effects.values()) cleanup?.();
    hooks.effects.clear();
    hooks.state.length = 0;
  }
  return { render, overlay, voice, unmount, unmountOverlay: () => unmount(overlayHooks), phone, document, window, css: style.textContent };
}

function find(node, matches) {
  if (!node || typeof node !== "object") return;
  if (matches(node)) return node;
  for (const child of node.children) {
    const match = find(child, matches);
    if (match) return match;
  }
}
const byClass = (root, name) => find(root, node => node.props.className?.split(" ").includes(name));
const button = (root, pattern) => find(root, ({ type, props, children }) =>
  type === "button" && [props["aria-label"], props.title, ...children].some(value => typeof value === "string" && pattern.test(value)));

function switchingFixture(controller) {
  const frames = new Map(), opens = [], tabs = new Map();
  let id = 0, selected = "A", ready = true;
  const fixture = panelFixture({
    controller, panelElement: { isConnected: true, clientWidth: 420, clientHeight: 720 },
    elements: { "dvp-meter-mic": { style: {} }, "dvp-meter-tts": { style: {} }, "dvp-aura": { style: {} } },
    sidebarRight: {
      mounted: { getSnapshot: () => selected },
      openTab(kind) {
        assert.equal(kind, "dsh-live2dcall");
        if (!ready) throw Error("session store hasn't mounted yet");
        opens.push(selected);
      },
    },
    clock: {
      requestAnimationFrame(fn) { frames.set(++id, fn); return id; },
      cancelAnimationFrame(key) { frames.delete(key); },
    },
  });
  fixture.phone.preview = async () => ({});
  fixture.overlay();
  return {
    ...fixture, opens, frames,
    panel(visible = true) {
      if (!tabs.has(selected)) tabs.set(selected, new AbortController().signal);
      const tab = { visible, signal: tabs.get(selected) };
      return fixture.render({}, { sessionId: selected, useTabInfo: () => ({ tab }) });
    },
    switchTo(session) {
      selected = session;
      fixture.unmount();
      return fixture.overlay();
    },
    paint(mounted = true) {
      ready = mounted;
      for (const [key, fn] of [...frames]) { frames.delete(key); fn(); }
    },
  };
}

test("standby follows session changes after mount, cancels stale opens and isolates idle drafts", () => {
  const f = switchingFixture();
  f.switchTo("B");
  f.paint();
  assert.deepEqual(f.opens, [], "an unopened panel stays closed");
  button(f.panel(), /当前会话/).props.onClick();
  byClass(f.panel(), "dvp-fab-text").props.onClick();
  byClass(f.panel(), "dvp-text-input").props.onChange({ target: { value: "只给乙" } });
  f.panel();
  f.switchTo(undefined);
  f.paint();
  f.switchTo("C");
  f.paint(false);
  assert.deepEqual(f.opens, []);
  f.switchTo("A");
  f.paint();
  assert.deepEqual(f.opens, ["A"]);
  assert.equal(byClass(f.panel(), "dvp-text-input").props.value, "");
  f.switchTo("B");
  f.paint(false);
  f.paint();
  assert.deepEqual(f.opens, ["A", "B"]);
  assert.equal(byClass(f.panel(), "dvp-text-input").props.value, "只给乙");
  button(f.panel(), /收起文字输入/).props.onClick();
  assert.equal(button(f.panel(), /当前会话/).props["aria-checked"], true);
  f.unmount(); // The user closed the tab while B was still selected.
  f.switchTo("D");
  f.paint();
  assert.deepEqual(f.opens, ["A", "B"]);
  f.unmountOverlay();
});

test("switching panels keeps the same active call, and a folded full-size tab yields to the compact controls", async t => {
  const f = switchingFixture(phoneWithDevice());
  t.after(() => f.phone.end());
  void f.phone.dial("A", "current", false);
  const scope = f.phone.draftScope;
  assert.ok(scope && Object.isFrozen(scope));
  await flush();
  byClass(f.panel(), "dvp-fab-text").props.onClick();
  byClass(f.panel(), "dvp-text-input").props.onChange({ target: { value: "还没说完" } });
  f.panel();
  f.switchTo("B");
  f.paint();
  assert.deepEqual(f.opens, ["B"]);
  assert.equal(byClass(f.panel(), "dvp-text-input").props.value, "还没说完");
  assert.equal(f.phone.snapshot().sessionId, "A");
  assert.equal(f.phone.draftScope, scope);
  assert.equal(f.phone.callKey, "call-1");
  assert.equal(f.overlay(), null);
  const folded = f.panel(false);
  assert.equal(find(folded, node => node.type?.name === "Avatar"), undefined);
  assert.equal(Object.hasOwn(f.phone.snapshot(), "panelVisible"), false);
  assert.ok(byClass(f.overlay(), "dvp-compact"));
  f.switchTo("C");
  f.paint();
  assert.deepEqual(f.opens, ["B"], "manual collapse stops following");
  button(f.overlay(), /展开/).props.onClick();
  assert.deepEqual(f.opens, ["B", "C"]);
  f.panel();
  f.switchTo("D");
  f.unmountOverlay();
  assert.equal(f.frames.size, 0);
});

function meterFixture() {
  const panelElement = { isConnected: true, clientWidth: 360, clientHeight: 720 };
  const frames = new Map(), timers = new Map(), listeners = new Set();
  let id = 0, now = 10250, resize, reads = 0;
  const window = new EventTarget();
  window.ResizeObserver = class {
    constructor(fn) { resize = fn; }
    observe() {}
    disconnect() {}
  };
  const clock = {
    Date: { now: () => now },
    requestAnimationFrame(fn) { frames.set(++id, fn); return id; },
    cancelAnimationFrame(key) { frames.delete(key); },
    setTimeout(fn, delay) { timers.set(++id, { fn, delay }); return id; },
    clearTimeout(key) { timers.delete(key); },
  };
  const writes = [];
  const bar = name => ({ style: {
    set transform(value) { writes.push([name, value]); },
    set width(_) { assert.fail("meter should not change layout"); },
  } });
  const timer = {};
  const elements = {
    "dvp-meter-mic": bar("mic"), "dvp-meter-tts": bar("tts"),
    "dvp-aura": bar("aura"), "dvp-timer": timer,
  };
  const fixture = panelFixture({ window, panelElement, elements, clock });
  const device = {
    mic: 0, tts: 0, needsLevelPolling: false,
    subscribeLevels(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    levels() { reads++; return { mic: this.mic, tts: this.tts }; },
  };
  Object.defineProperty(fixture.phone, "meterDevice", { value: device });
  fixture.render({ phase: "active", media: true, startedAt: 1000 });
  fixture.render(); // Commit the visibility measurement for this specific panel.
  return {
    ...fixture, frames, timers, timer, listeners, writes, device,
    reads: () => reads,
    change(patch) {
      Object.assign(device, patch);
      for (const fn of listeners) fn();
    },
    frame(time) {
      for (const [key, run] of [...frames]) { frames.delete(key); run(time); }
    },
    tick(time) {
      now = time;
      for (const [key, task] of [...timers]) { timers.delete(key); task.fn(); }
    },
    show(visible) {
      panelElement.clientWidth = visible ? 360 : 0;
      resize();
      fixture.render();
    },
  };
}

test("mic and native updates coalesce by frame, skipping unchanged bars and sub-precision glow", () => {
  const { frame, frames, css, reads, writes, change, unmount, listeners, phone } = meterFixture();
  assert.match(css, /\.dvp-meter-fill\s*\{[^}]*transform-origin:\s*left center;[^}]*transition:\s*transform 60ms linear;/);
  assert.equal(frames.size, 0);
  assert.equal(listeners.size, 1);
  const off = phone.subscribe(() => assert.fail("meter activity should not render the phone or resync the avatar"));
  const initial = reads();
  change({ mic: 0.05 });
  change({ mic: 0.1 });
  change({ tts: 0 });
  assert.equal(frames.size, 1);
  frame(16);
  assert.equal(reads(), initial + 1);
  assert.deepEqual(writes.splice(0), [
    ["mic", "scaleX(0.42)"], ["aura", "translate(-50%, -50%) scale(1.140)"],
  ]);
  change({ mic: 0.10001 });
  frame(32);
  assert.equal(writes.length, 0);
  change({ tts: 0.2 });
  frame(48);
  assert.deepEqual(writes.splice(0), [
    ["tts", "scaleX(0.72)"], ["aura", "translate(-50%, -50%) scale(1.360)"],
  ]);
  change({ mic: 0.2 });
  frame(64);
  assert.deepEqual(writes.splice(0), [["mic", "scaleX(0.84)"]]);
  change({ tts: 0.9 });
  frame(80);
  assert.deepEqual(writes.splice(0), [
    ["tts", "scaleX(1)"], ["aura", "translate(-50%, -50%) scale(1.450)"],
  ]);
  assert.equal(frames.size, 0);
  off();
  unmount();
  assert.equal(listeners.size, 0);
});

test("Web Audio samples only during playback, even at a silent onset, and stops on duck or hangup", () => {
  for (const hz of [60, 120]) {
    const { change, frames, writes, reads, device, frame, render, unmount, listeners } = meterFixture();
    const before = reads();
    change({ needsLevelPolling: true });
    assert.equal(frames.size, 1);
    frame(0);
    assert.equal(reads(), before + 1);
    assert.equal(frames.size, 1);
    device.tts = 0.1;
    for (let i = 1; i <= hz; i++) {
      change({ mic: 0 });
      frame(i * 1000 / hz);
      assert.equal(frames.size, 1);
      if (i * 60 === hz) assert.equal(writes[0][1], "scaleX(0.36)");
    }
    assert.ok(reads() - before >= 61 && reads() - before <= 62, "one onset sample plus about 60 reads");
    assert.equal(writes.length, 2, "constant playback does not keep writing to the DOM");
    change({ needsLevelPolling: false, tts: 0 });
    frame(1017);
    assert.equal(frames.size, 0);
    assert.equal(writes.at(-2)[1], "scaleX(0)");
    change({ needsLevelPolling: true });
    render({ phase: "idle", media: false });
    assert.equal(frames.size, 0);
    assert.equal(listeners.size, 0);
    assert.ok(writes.slice(-3).every(([, value]) => value === ""));
    unmount();
  }
});

test("hiding the sidebar disconnects camera presentation and suspends session previews", () => {
  const { phone, show, render, unmount } = meterFixture();
  const attached = [], requests = [];
  Object.defineProperty(phone, "cameraDevice", { value: { setPreview: node => attached.push(node) } });
  const camera = () => byClass(render({ cameraEnabled: true }), "dvp-camera-preview").props.ref;
  const holder = {}, visibleRef = camera();
  visibleRef(holder);
  show(false);
  visibleRef(null); // React detaches the old ref before invoking the hidden one.
  camera()(holder);
  assert.deepEqual(attached, [holder, null]);
  show(true);
  camera()(holder);
  assert.deepEqual(attached, [holder, null, holder]);
  show(false);
  phone.preview = async (selected, mode, signal) => { requests.push(signal); return {}; };
  render({ phase: "idle", cameraEnabled: false });
  assert.equal(requests.length, 0);
  show(true);
  assert.equal(requests.length, 1);
  show(false);
  assert.equal(requests[0].aborted, true);
  unmount();
});

test("the native pause hook returns a boolean even when the renderer is unavailable", () => {
  const f = panelFixture({ avatarRuntime: { setHostPaused(paused) {
    if (paused) throw Error("renderer disposed");
  } } });
  assert.equal(f.window.__LIVE2DCALL_SET_PAUSED__(true), false);
  assert.equal(f.window.__LIVE2DCALL_SET_PAUSED__(false), true);
});

test("hidden panels and paused hosts stop the clock and meters, then resume from current values", () => {
  const { change, device, document, frames, listeners, render, show, tick, timer, timers, unmount, window, writes } = meterFixture();
  assert.equal(timer.textContent, "00:09");
  assert.equal([...timers.values()][0].delay, 750);
  tick(11000);
  assert.equal(timer.textContent, "00:10");
  change({ needsLevelPolling: true, tts: 0.1 });
  show(false);
  assert.equal(frames.size + timers.size + listeners.size, 0);
  tick(73000);
  assert.equal(timer.textContent, "00:10");
  device.needsLevelPolling = false;
  show(true);
  assert.equal(timer.textContent, "01:12");
  assert.equal(writes.at(-2)[1], "scaleX(0.36)");
  for (const pause of [
    hidden => { document.hidden = hidden; document.dispatchEvent(new Event("visibilitychange")); },
    hidden => window.__LIVE2DCALL_SET_PAUSED__(hidden),
  ]) {
    change({ needsLevelPolling: true });
    pause(true);
    render();
    assert.equal(frames.size + timers.size + listeners.size, 0);
    pause(false);
    render();
    assert.equal(frames.size, 1);
    assert.equal(timers.size, 1);
    assert.equal(listeners.size, 1);
  }
  unmount();
  assert.equal(frames.size + timers.size + listeners.size, 0);
  assert.equal(getEventListeners(document, "visibilitychange").length, 0);
});

test("dock keeps its meter and one control row across calls, camera use and drawers", () => {
  const { render } = panelFixture();
  function check(delta, showModeCard) {
    const tree = render(delta);
    const dock = byClass(tree, "dvp-dock"), stage = byClass(tree, "dvp-stage");
    assert.equal(dock.children.length, 2);
    assert.equal(dock.children[0], byClass(dock, "dvp-meter-strip"));
    assert.equal(dock.children[1], byClass(dock, "dvp-controls"));
    assert.equal(Boolean(byClass(stage, "dvp-seg")), showModeCard);
    assert.equal(Boolean(byClass(stage, "dvp-scope-line")), showModeCard);
    return tree;
  }
  let panel = check({ phase: "idle" }, true);
  assert.ok(!byClass(panel, "dvp-fab-camera"));
  button(byClass(panel, "dvp-seg"), /当前会话/).props.onClick();
  panel = check({}, true);
  assert.match(byClass(panel, "dvp-scope-line").children[0], /当前打开的对话/);
  byClass(panel, "dvp-fab-text").props.onClick();
  panel = check({}, false);
  const textBar = byClass(panel, "dvp-text-bar");
  assert.ok(panel.children.includes(textBar), "composer floats directly inside the panel");
  button(textBar, /收起文字输入/).props.onClick();
  panel = check({}, true);
  button(panel, /形象与镜头/).props.onClick();
  panel = check({}, false);
  assert.ok(byClass(panel, "dvp-studio"));
  button(panel, /形象与镜头/).props.onClick();
  panel = check({ phase: "dialing" }, false);
  assert.ok(!byClass(panel, "dvp-studio"));
  assert.ok(!byClass(panel, "dvp-fab-camera"));
  for (const media of [false, true]) {
    panel = check({ phase: "active", media }, false);
    assert.ok(byClass(byClass(panel, "dvp-stage-footer"), "dvp-fab-camera"));
    check({ cameraEnabled: true }, false);
    check({ cameraEnabled: false }, false);
  }
  check({ phase: "idle" }, true);
});

function studioFixture(initial = {}) {
  const avatar = {
    phase: "ready", expressions: [], activeExpressions: [], gestures: [], gestureMeta: [],
    autoExp: true, vigor: "normal", gazeMode: "follow", cameraPreset: "custom", ...initial,
  };
  const calls = [];
  const avatarRuntime = { getState: () => avatar };
  for (const name of ["toggleExpression", "clearExpressions", "setAutoExp", "triggerAction",
    "triggerGesture", "clearMotions", "setVigor", "setPreset", "setGazeMode", "setInputMode"]) {
    avatarRuntime[name] = (...args) => calls.push([name, ...args]);
  }
  const { render } = panelFixture({ avatarRuntime });
  button(render(), /形象与镜头/).props.onClick();
  const studio = () => byClass(render(), "dvp-studio");
  const tab = label => find(studio(), n => n.props.role === "tab" && n.children.includes(label));
  const control = label => find(studio(), n => n.type === "button" &&
    (n.props["aria-label"] === label || find(n, el => el.children.includes(label))));
  const click = label => {
    const node = control(label);
    assert.ok(node && !node.props.disabled, label);
    node.props.onClick();
  };
  return { avatar, calls, studio, tab, control, click };
}

function studioText(node) {
  return typeof node === "string" ? node : node.children.map(studioText).join("");
}

function assertPicked(tile, selected) {
  assert.equal(tile.props["aria-pressed"], selected);
  assert.equal(Boolean(byClass(tile, "dvp-pick")), selected);
}

test("studio separates manual expression and outfit selections from automatic expressions", () => {
  const { avatar, calls, studio, tab, control, click } = studioFixture({
    expressions: [
      { category: "expression", id: "blush", label: "脸红" },
      { category: "outfit", group: "glasses", id: "glasses", label: "黑框眼镜" },
      { category: "outfit", group: "bodyType", id: "body", label: "体型1" },
      { category: "outfit", id: "hat", label: "帽子" },
    ],
    activeExpressions: ["glasses"],
  });
  assert.equal(tab("表情").props["aria-selected"], true);
  assert.equal(control("黑框眼镜"), undefined);
  assert.equal(control("点头"), undefined);
  assert.equal(control("清除表情").props.disabled, true);
  assert.equal(control("自动表情").props.role, "switch");
  assert.equal(control("自动表情").props["aria-checked"], true);
  click("自动表情");
  avatar.autoExp = false;
  assert.equal(control("自动表情").props["aria-checked"], false);
  assertPicked(control("脸红"), false);
  click("脸红");
  avatar.activeExpressions = ["glasses", "blush"];
  assertPicked(control("脸红"), true);
  click("清除表情");
  click("装扮");
  assert.equal(control("脸红"), undefined);
  for (const [group, choice] of [["眼镜", "黑框眼镜"], ["体型", "体型1"]]) {
    const row = find(studio(), n => n.props.role === "group" && n.props["aria-label"] === group);
    assert.ok(find(row, n => n.type === "button" && n.children.includes(choice)));
  }
  assert.equal(control("帽子").props["aria-pressed"], false);
  assert.equal(control("黑框眼镜").props["aria-pressed"], true);
  click("黑框眼镜");
  avatar.activeExpressions = ["blush"];
  assert.equal(control("重置装扮").props.disabled, true);
  avatar.activeExpressions = ["glasses"];
  click("重置装扮");
  assert.deepEqual(calls, [
    ["setAutoExp", false], ["toggleExpression", "blush"], ["clearExpressions", "expression"],
    ["toggleExpression", "glasses"], ["clearExpressions", "outfit"],
  ]);
});

test("studio groups all exclusive eye shapes and keeps compatible expression tiles separate", () => {
  const { avatar, control, studio, click, calls } = studioFixture({ expressions: [
    { category: "expression", id: "teeth", label: "兔牙", excludes: ["smug", "missing"] },
    { category: "expression", id: "spiral", group: "eyeOverride", label: "圈圈眼", excludes: ["tears"] },
    { category: "expression", id: "smug", group: "eyeOverride", label: "屑", excludes: ["teeth", "tears"] },
    { category: "expression", id: "tears", label: "流泪", excludes: ["spiral", "smug", "squint"] },
    { category: "expression", id: "heart", group: "eyeOverride", label: "爱心眼" },
    { category: "expression", id: "squint", group: "eyeOverride", label: "＞＜", excludes: ["tears"] },
  ] });
  const panel = studio();
  const eyes = find(panel, n => n.props.role === "group" && n.props["aria-label"] === "眼型");
  assert.deepEqual(byClass(eyes, "dvp-segments").children.map(studioText).sort(),
    ["圈圈眼", "屑", "爱心眼", "＞＜"].sort());
  assert.deepEqual(byClass(panel, "dvp-faces").children.map(studioText).sort(), ["兔牙", "流泪"].sort());
  assert.doesNotMatch(studioText(panel), /互斥|只能选/);
  assert.equal(control("兔牙").props.title, "与屑互斥");
  assert.equal(control("屑").props["aria-description"], "与兔牙、流泪互斥");
  assert.equal(control("爱心眼").props.title, undefined);
  click("爱心眼");
  avatar.activeExpressions = ["heart", "tears", "teeth"];
  assert.equal(control("爱心眼").props["aria-pressed"], true);
  assert.equal(control("圈圈眼").props["aria-pressed"], false);
  assertPicked(control("流泪"), true);
  assertPicked(control("兔牙"), true);
  click("爱心眼");
  avatar.activeExpressions = ["tears", "teeth"];
  assert.equal(control("爱心眼").props["aria-pressed"], false);
  assertPicked(control("流泪"), true);
  assert.deepEqual(calls, [["toggleExpression", "heart"], ["toggleExpression", "heart"]]);
  avatar.expressions = avatar.expressions.filter(e => !e.group);
  assert.ok(!find(studio(), n => n.props["aria-label"] === "眼型"));
  assert.equal(control("兔牙").props.title, undefined);
});

test("studio skips empty categories and distinguishes short actions, model clips and vigor", () => {
  const { avatar, calls, tab, control, click, studio } = studioFixture({
    gestures: ["wave"], gestureMeta: [{ id: "wave", label: "挥手致意", kind: "clip" }],
  });
  assert.ok(!tab("表情") && !tab("装扮"));
  assert.equal(tab("动作").props["aria-selected"], true);
  assert.ok(!byClass(studio(), "dvp-runtime"));
  assertPicked(control("点头"), false);
  assert.equal(control("全部收回").props.disabled, true);
  assert.equal(control("自然").props["aria-pressed"], true);
  assert.equal(studioText(control("挥手致意")), "挥手致意");
  assert.ok(find(studio(), n => n.props.role === "group" && n.props["aria-label"] === "短动作"));
  assert.ok(find(studio(), n => n.props.role === "group" && n.props["aria-label"] === "模型动作"));
  click("点头");
  avatar.activeActions = ["nod", "lean_in"];
  assertPicked(control("点头"), true);
  assertPicked(control("凑近"), true);
  assertPicked(control("摇头"), false);
  assert.equal(control("全部收回").props.disabled, false);
  click("点头");
  avatar.activeActions = ["lean_in"];
  assertPicked(control("点头"), false);
  assertPicked(control("凑近"), true);
  for (const label of ["摇头", "歪头", "凑近", "挥手致意", "活泼"]) click(label);
  avatar.gestureMeta = [];
  avatar.gestures = ["explain"];
  assert.ok(!find(studio(), n => n.children.some(text => typeof text === "string" && /左手|右手/.test(text))));
  avatar.gestureMeta = [{ id: "explain", kind: "pair", label: "explain" }];
  click("举手");
  assert.deepEqual(calls, [
    ["triggerAction", "nod"], ["triggerAction", "nod"], ["triggerAction", "shake"],
    ["triggerAction", "tilt"], ["triggerAction", "lean_in"], ["triggerGesture", "wave"],
    ["setVigor", "lively"], ["triggerGesture", "explain"],
  ]);
});

test("studio keeps both hand selections visible during clips and delegates toggles and reset", () => {
  const { avatar, studio, control, click, calls } = studioFixture({
    gestures: ["raise", "point", "wave", "spin"],
    gestureMeta: [
      { id: "raise", label: "举手", kind: "pair", group: "leftHand" },
      { id: "point", label: "竖指", kind: "pair", group: "rightHand" },
      { id: "wave", label: "摇手", kind: "pair", group: "rightHand" },
      { id: "spin", label: "转身", kind: "clip" },
    ],
  });
  assert.doesNotMatch(studioText(studio()), /互斥|可叠加|保持|单次播放|再点/);
  for (const label of ["举手", "竖指", "摇手", "转身"]) {
    assert.equal(studioText(control(label)), label);
    assertPicked(control(label), false);
  }
  click("举手");
  click("摇手");
  avatar.activeGestures = ["raise", "wave"];
  assertPicked(control("举手"), true);
  assertPicked(control("摇手"), true);
  assertPicked(control("竖指"), false);
  assert.equal(studioText(control("举手")), "举手");
  click("转身");
  avatar.activeGestures = ["raise", "wave", "spin"];
  for (const label of ["举手", "摇手", "转身"]) assertPicked(control(label), true);
  assert.doesNotMatch(studioText(studio()), /暂挂|再点|恢复手势/);
  click("摇手");
  avatar.activeGestures = ["raise"];
  assertPicked(control("转身"), false);
  assertPicked(control("摇手"), false);
  assertPicked(control("举手"), true);
  click("全部收回");
  avatar.activeGestures = [];
  assertPicked(control("举手"), false);
  assert.equal(control("全部收回").props.disabled, true);
  assert.deepEqual(calls, [
    ["triggerGesture", "raise"], ["triggerGesture", "wave"], ["triggerGesture", "spin"],
    ["triggerGesture", "wave"], ["clearMotions"],
  ]);
});

test("studio camera controls keep framing, reset and gaze without technical or gesture notes", () => {
  const { avatar, calls, studio, tab, control, click } = studioFixture();
  click("镜头");
  const lens = tab("镜头"), page = find(studio(), n => n.props.role === "tabpanel");
  assert.equal(lens.props["aria-selected"], true);
  assert.ok(page.props.id && page.props.id === lens.props["aria-controls"]);
  assert.ok(lens.props.id && lens.props.id === page.props["aria-labelledby"]);
  assert.doesNotMatch(studioText(page), /Mochi2D|WebGL|滚轮|拖动|双指/);
  assert.ok(!byClass(page, "dvp-studio-note"));
  assert.equal(control("点头"), undefined);
  assert.equal(control("跟随鼠标").props["aria-pressed"], true);
  for (const label of ["近景", "半身", "全身"]) {
    assert.equal(control(label).props["aria-pressed"], false);
    click(label);
  }
  avatar.cameraPreset = "full";
  assert.equal(control("全身").props["aria-pressed"], true);
  click("复位");
  click("直视镜头");
  assert.deepEqual(calls, [
    ["setPreset", "closeup"], ["setPreset", "half"], ["setPreset", "full"],
    ["setPreset", "reset"], ["setGazeMode", "camera"],
  ]);
  avatar.phase = "loading";
  assert.ok(!byClass(studio(), "dvp-runtime"));
  click("关闭形象控制");
  assert.ok(!studio());
});

test("studio lens offers one selected input mode on desktop and omits the row on touch-only devices", () => {
  const { avatar, calls, studio, click } = studioFixture({ inputMode: "auto" });
  const devices = () => find(studio(), n => n.props.role === "group" && n.props["aria-label"] === "鼠标与触控板");
  assert.ok(!devices());
  click("镜头");
  const choices = () => byClass(devices(), "dvp-segments").children;
  assert.deepEqual(choices().map(studioText), ["自动", "鼠标", "触控板"]);
  const selected = () => choices().filter(n => n.props["aria-pressed"]).map(studioText);
  assert.deepEqual(selected(), ["自动"]);
  for (const [label, id] of [["鼠标", "mouse"], ["触控板", "trackpad"], ["自动", "auto"]]) {
    click(label);
    assert.deepEqual(calls.pop(), ["setInputMode", id]);
    avatar.inputMode = id;
    assert.deepEqual(selected(), [label]);
  }
  for (const mode of [null, undefined, "unsupported"]) {
    avatar.inputMode = mode;
    assert.ok(!devices());
    assert.ok(find(studio(), n => n.props["aria-label"] === "眼神模式"));
  }
});

test("studio falls back to an available tab when the model loses a category", () => {
  const { avatar, studio, tab, click } = studioFixture({
    expressions: [{ category: "outfit", id: "hat", label: "帽子" }],
  });
  assert.ok(!tab("表情"));
  assert.equal(tab("装扮").props["aria-selected"], true);
  click("镜头");
  click("装扮");
  avatar.expressions = [];
  assert.ok(!tab("装扮"));
  assert.equal(tab("动作").props["aria-selected"], true);
  studio().props.onKeyDown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.ok(!studio());
});

test("studio keyboard navigation wraps through available tabs and moves the single tab stop", () => {
  const { studio } = studioFixture({ expressions: [{ category: "expression", id: "blush", label: "脸红" }] });
  const tabs = () => find(studio(), n => n.props.role === "tablist").children;
  for (const [key, label] of [["ArrowLeft", "镜头"], ["ArrowRight", "表情"], ["ArrowRight", "动作"],
    ["End", "镜头"], ["Home", "表情"]]) {
    const items = tabs();
    let focused, prevented = false;
    const parentElement = { children: items.map(n => ({ focus() { focused = n.props.id; } })) };
    items.find(n => n.props["aria-selected"]).props.onKeyDown({
      key, currentTarget: { parentElement }, preventDefault() { prevented = true; }, stopPropagation() {},
    });
    const next = tabs(), active = next.find(n => n.children.includes(label));
    assert.ok(prevented);
    assert.equal(focused, active.props.id);
    assert.equal(active.props["aria-selected"], true);
    assert.deepEqual(next.filter(n => n.props.tabIndex === 0), [active]);
  }
});

test("Space activates studio buttons without starting push-to-talk and Escape restores trigger focus", () => {
  const panelElement = { isConnected: true, clientWidth: 320, clientHeight: 640 };
  const { render, phone, window, unmount } = panelFixture({ panelElement });
  let starts = 0, focused = false;
  phone.pttStart = () => starts++;
  render({ phase: "active", media: true, talkMode: "ptt" });
  const trigger = button(render(), /形象与镜头/);
  const element = { tagName: "BUTTON", focus() { focused = true; } };
  trigger.props.ref.current = element;
  function space(target) {
    let prevented = false;
    const e = { code: "Space", target, preventDefault() { prevented = true; } };
    for (const handler of getEventListeners(window, "keydown")) handler(e);
    return prevented;
  }
  assert.equal(space(element), false);
  trigger.props.onClick();
  const panel = render(), studio = byClass(panel, "dvp-studio");
  assert.equal(button(panel, /形象与镜头/).props["aria-controls"], studio.props.id);
  assert.equal(space({ tagName: "BUTTON", closest: selector => selector === ".dvp-studio" ? studio : null }), false);
  assert.equal(starts, 0);
  studio.props.onKeyDown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.ok(focused);
  assert.equal(button(render(), /形象与镜头/).props["aria-expanded"], false);
  assert.equal(space(panelElement), true);
  assert.equal(starts, 1);
  unmount();
});

test("voice settings bind to the selected session or active call and suspend push-to-talk", () => {
  const panelElement = { isConnected: true, clientWidth: 320, clientHeight: 640 };
  const { render, phone, window, unmount } = panelFixture({ panelElement });
  const settings = panel => find(panel, n => n.type?.name === "VoiceSettings");
  const trigger = button(render(), /语音连接/);
  assert.ok(trigger.children.includes("语音连接"));
  trigger.props.onClick();
  const idle = settings(render());
  assert.equal(byClass(render(), "dvp-btn-dial"), undefined, "avoid starting a call over a device test");
  assert.equal(idle.props.anchor, "test-session");
  assert.equal(idle.props.callKey, undefined);
  Object.defineProperty(phone, "callKey", { value: "call-1" });
  const active = settings(render({ phase: "active", media: true, talkMode: "ptt", sessionId: "another" }));
  assert.equal(active.props.callKey, "call-1");
  assert.equal(getEventListeners(window, "keydown").length, 0);
  active.props.close();
  assert.equal(settings(render()), undefined);
  assert.equal(getEventListeners(window, "keydown").length, 1);
  unmount();
});

test("HUD describes the current activity independently of the bottom talk mode toggle", () => {
  const { render, phone } = panelFixture();
  for (const [delta, label, dot] of [
    [{ phase: "idle" }, "待命"],
    [{ phase: "dialing" }, "拨号中"],
    [{ phase: "active", media: false }, "待命"],
    [{ media: true, talkMode: "free" }, undefined, "is-listening"],
    [{ talkMode: "ptt" }, undefined, "is-standby"],
    [{ listening: true, pttActive: true }, undefined, "is-listening"],
    [{ listening: false, pttActive: false, thinking: true }, "思考中"],
    [{ thinking: false, speaking: true }, "说话中"],
    [{ speaking: false, muted: true }, "已静音"],
  ]) {
    const tree = render(delta);
    const hud = byClass(tree, "dvp-hud-status");
    const phase = byClass(hud, "dvp-phase-text");
    assert.equal(phase?.children[0], label);
    if (dot) {
      assert.equal(phase, undefined, "quiet states omit the phase text element");
      assert.ok(byClass(hud, dot));
      assert.equal(hud.children.length, 2, "only the dot and timer remain");
    }
    assert.equal(Boolean(byClass(hud, "dvp-timer")), phone.state.phase === "active");
  }
});

test("voice calls cycle free mic, push-to-talk and mute through a single control", async t => {
  const deviceMutes = [];
  const controller = phoneWithDevice({ setMode() {}, mute: value => deviceMutes.push(value) });
  const { render, phone } = panelFixture({ controller });
  t.after(() => phone.end());
  void phone.dial("A", "current", true);
  await flush();
  function controls(delta, label) {
    const row = byClass(render(delta), "dvp-controls");
    const mode = byClass(row, "dvp-btn-mode");
    assert.deepEqual(row.children, [mode, byClass(row, "dvp-btn-interrupt"), byClass(row, "dvp-btn-hangup")]);
    assert.ok(mode.children.includes(label));
    assert.equal(Boolean(byClass(mode, "dvp-btn-muted")), label === "闭麦");
    return mode;
  }
  const free = controls({ phase: "active", media: true, talkMode: "free" }, "自由麦");
  free.props.onClick();
  assert.equal(phone.state.talkMode, "ptt");
  controls({}, "按键").props.onClick();
  const muted = controls({}, "闭麦");
  assert.equal(phone.state.muted, true);
  assert.notDeepEqual(find(muted, n => n.type === "svg"), find(free, n => n.type === "svg"));
  muted.props.onClick();
  assert.equal(phone.state.muted, false);
  assert.equal(phone.state.talkMode, "free");
  controls({ muted: true, talkMode: "free" }, "闭麦").props.onClick();
  controls({}, "自由麦");
  assert.deepEqual(deviceMutes, [true, false, false]);
});

test("idle, dialing and text-only calls keep the two talk modes", () => {
  const { render, phone } = panelFixture();
  phone.mute = () => assert.fail("two-state controls must not mute a device");
  for (const phase of ["idle", "dialing", "active"]) {
    const mode = () => byClass(render({ phase, media: false }), "dvp-btn-mode");
    assert.ok(mode().children.includes("自由麦"));
    mode().props.onClick();
    assert.ok(mode().children.includes("按键"));
    mode().props.onClick();
    assert.equal(phone.state.talkMode, "free");
  }
});

test("history keeps the message text intact in separate speaker bubbles", () => {
  const { render, phone } = panelFixture();
  phone.pushHistory("user", "助手：是个消息标题。");
  phone.pushHistory("assistant", "好的。");
  button(render({ phase: "active" }), /通话记录/).props.onClick();
  const log = byClass(render(), "dvp-log");
  assert.deepEqual(byClass(log, "dvp-log-user").children, ["助手：是个消息标题。"]);
  assert.deepEqual(byClass(log, "dvp-log-ai").children, ["好的。"]);
});

function viewportFixture() {
  const viewport = Object.assign(new EventTarget(), { height: 500, offsetTop: 20 });
  const window = Object.assign(new EventTarget(), { innerHeight: 800, visualViewport: viewport });
  const styles = new Map();
  const classes = new Set();
  const observers = new Set();
  let panelBottom;
  const panelElement = {
    style: { setProperty: (key, value) => styles.set(key, value), removeProperty: key => styles.delete(key) },
    classList: { add: name => classes.add(name), remove: name => classes.delete(name) },
    getBoundingClientRect: () => ({ bottom: panelBottom ?? window.innerHeight }),
  };
  window.ResizeObserver = class {
    constructor(callback) { this.callback = callback; }
    observe(element) {
      assert.equal(element, panelElement);
      observers.add(this);
    }
    disconnect() { observers.delete(this); }
  };
  function resizePanel(bottom) {
    panelBottom = bottom;
    for (const observer of observers) observer.callback([{ target: panelElement }], observer);
  }
  return { viewport, window, styles, classes, observers, resizePanel, ...panelFixture({ window, panelElement }) };
}

test("visualViewport positions the composer while open and releases its inset on close or unmount", () => {
  const property = "--dvp-viewport-inset";
  const { viewport, window, styles, classes, render, unmount } = viewportFixture();
  let panel = render({ phase: "active", media: false, transcript: "字幕" });
  const open = () => {
    byClass(panel, "dvp-fab-text").props.onClick();
    panel = render();
  };
  const close = () => {
    button(panel, /收起文字输入/).props.onClick();
    panel = render();
  };
  assert.equal(styles.get(property), undefined);
  open();
  const bar = byClass(panel, "dvp-text-bar");
  assert.ok(byClass(byClass(bar, "dvp-captions"), "is-text-open"));
  assert.ok(!byClass(byClass(panel, "dvp-stage"), "dvp-captions"));
  assert.ok(classes.has("has-viewport-inset"));
  assert.equal(styles.get(property), "280px");
  let preventScroll;
  byClass(panel, "dvp-text-input").props.ref({ focus: options => { preventScroll = options.preventScroll; } });
  assert.equal(preventScroll, true);
  viewport.height = 440;
  viewport.dispatchEvent(new Event("resize"));
  assert.equal(styles.get(property), "340px");
  viewport.offsetTop = 35;
  viewport.dispatchEvent(new Event("scroll"));
  assert.equal(styles.get(property), "325px");
  window.innerHeight = 460;
  window.dispatchEvent(new Event("resize"));
  assert.equal(styles.get(property), "0px");
  close();
  assert.equal(styles.has(property), false);
  assert.equal(classes.has("has-viewport-inset"), false);
  assert.ok(!byClass(render(), "is-text-open"));
  assert.ok(byClass(byClass(panel, "dvp-stage"), "dvp-captions"));
  assert.equal(getEventListeners(viewport, "resize").length, 0);
  assert.equal(getEventListeners(viewport, "scroll").length, 0);
  window.innerHeight = 800;
  open();
  assert.equal(styles.get(property), "325px");
  unmount();
  assert.equal(styles.has(property), false);
  assert.equal(classes.has("has-viewport-inset"), false);
  assert.equal(getEventListeners(viewport, "resize").length, 0);
  assert.equal(getEventListeners(viewport, "scroll").length, 0);
  assert.equal(getEventListeners(window, "resize").length, 0);
});

test("keyboard fallback compensates only for the part of the panel the host still leaves obscured", () => {
  const { styles, observers, resizePanel, render, unmount } = viewportFixture();
  const property = "--dvp-viewport-inset";
  const initial = render({ phase: "active", media: false });
  const baselineObservers = observers.size;
  byClass(initial, "dvp-fab-text").props.onClick();
  const open = render();
  assert.equal(styles.get(property), "280px");
  // visualViewport still ends at 520. Only the host panel changes height.
  resizePanel(650);
  assert.equal(styles.get(property), "130px");
  resizePanel(520);
  assert.equal(styles.get(property), "0px");
  resizePanel(480);
  assert.equal(styles.get(property), "0px");
  resizePanel(800);
  assert.equal(styles.get(property), "280px");
  button(open, /收起文字输入/).props.onClick();
  render();
  assert.equal(observers.size, baselineObservers);
  resizePanel(630);
  assert.equal(styles.has(property), false);
  unmount();
  assert.equal(observers.size, 0);
});

test("native keyboard taking over an open composer keeps its inline inset after cleanup", () => {
  const { viewport, window, styles, classes, render, unmount } = viewportFixture();
  byClass(render({ phase: "active", media: false }), "dvp-fab-text").props.onClick();
  const panel = render();
  assert.equal(styles.get("--dvp-viewport-inset"), "280px");
  assert.equal(styles.has("--live2dcall-keyboard-inset"), false);
  window.__LIVE2DCALL_NATIVE_KEYBOARD_INSET__ = true;
  styles.set("--live2dcall-keyboard-inset", "280px");
  viewport.height = 390;
  viewport.dispatchEvent(new Event("resize"));
  assert.equal(styles.has("--dvp-viewport-inset"), false);
  assert.equal(classes.has("has-viewport-inset"), false);
  assert.equal(styles.get("--live2dcall-keyboard-inset"), "280px");
  button(panel, /收起文字输入/).props.onClick();
  render();
  unmount();
  assert.equal(styles.get("--live2dcall-keyboard-inset"), "280px");
});

test("native keyboard inset is left under host control across open, viewport events and unmount", () => {
  const viewport = Object.assign(new EventTarget(), { height: 400, offsetTop: 0 });
  const window = Object.assign(new EventTarget(), {
    innerHeight: 800, visualViewport: viewport, __LIVE2DCALL_NATIVE_KEYBOARD_INSET__: true,
  });
  const panelElement = { style: {
    setProperty: () => assert.fail("an inline inset would shadow the native value"),
    removeProperty: () => assert.fail("native inset must survive cleanup"),
  } };
  const { render, unmount } = panelFixture({ window, panelElement });
  byClass(render({ phase: "active", media: false }), "dvp-fab-text").props.onClick();
  assert.ok(byClass(render(), "dvp-text-bar"));
  viewport.dispatchEvent(new Event("resize"));
  viewport.dispatchEvent(new Event("scroll"));
  assert.equal(getEventListeners(viewport, "resize").length, 0);
  assert.equal(getEventListeners(viewport, "scroll").length, 0);
  unmount();
});

test("camera FAB cancels opening and stage preview supports flip, collapse, reattach and errors", () => {
  const panelElement = { isConnected: true, clientWidth: 360, clientHeight: 720 };
  const { render, phone, unmount } = panelFixture({ panelElement }), actions = [];
  phone.toggleCamera = () => actions.push("toggle");
  phone.flipCamera = () => actions.push("flip");
  Object.defineProperty(phone, "cameraDevice", { value: { setPreview: node => actions.push(node) } });
  let stage = byClass(render({ phase: "active", cameraBusy: true }), "dvp-stage");
  const cancel = byClass(stage, "dvp-fab-camera");
  assert.ok(!cancel.props.disabled);
  assert.match(cancel.props.title, /取消/);
  cancel.props.onClick();

  stage = byClass(render({ cameraBusy: false, cameraEnabled: true }), "dvp-stage");
  const pip = byClass(stage, "dvp-camera-pip");
  assert.equal(byClass(stage, "dvp-fab-camera").props["aria-pressed"], true);
  let stopped = false;
  pip.props.onPointerDown({ stopPropagation() { stopped = true; } });
  assert.ok(stopped);
  const holder = {}, ref = find(pip, n => typeof n.props.ref === "function").props.ref;
  ref(holder);
  button(pip, /后置/).props.onClick();
  button(pip, /收起/).props.onClick();
  stage = byClass(render({ cameraFacing: "environment", cameraIssue: "画面未送达，将重试" }), "dvp-stage");
  assert.equal(byClass(byClass(stage, "dvp-camera-pip"), "dvp-camera-issue").children[0], "画面未送达，将重试");
  assert.ok(!find(stage, n => typeof n.props.ref === "function"));
  ref(null); // React calls the previous ref with null when its element unmounts.
  button(stage, /展开预览/).props.onClick();
  stage = byClass(render(), "dvp-stage");
  const expanded = byClass(stage, "dvp-camera-pip");
  assert.ok(button(expanded, /前置/));
  const newHolder = {};
  find(expanded, n => typeof n.props.ref === "function").props.ref(newHolder);
  assert.deepEqual(actions, ["toggle", holder, "flip", null, newHolder]);

  stage = byClass(render({ cameraEnabled: false, cameraIssue: "设备断开" }), "dvp-stage");
  assert.ok(find(stage, n => n.children.includes("设备断开")));
  assert.ok(!find(stage, n => typeof n.props.ref === "function"));
  unmount();
  assert.equal(byClass(stage, "dvp-fab-camera").props["aria-pressed"], false);
});

test("panel and caption layout follow the keyboard, and PiP geometry follows touch orientation", () => {
  const { css } = panelFixture();
  const declarations = selector => css.match(new RegExp("\\." + selector + "\\s*\\{([^}]+)\\}"))?.[1] || "";
  assert.match(declarations("dvp-panel"), /position:\s*relative/);
  assert.match(declarations("dvp-panel"), /min-height:\s*0;/);
  assert.match(css, /\.dvp-panel\.has-viewport-inset\s*\{[^}]*--live2dcall-keyboard-inset:\s*var\(--dvp-viewport-inset\)/);
  assert.match(declarations("dvp-stage"), /min-height:\s*180px/);
  const bar = declarations("dvp-text-bar");
  assert.match(bar, /position:\s*absolute/);
  assert.match(bar, /bottom:\s*max\(72px,\s*calc\(8px \+ var\(--live2dcall-keyboard-inset, 0px\)\)\)/);
  assert.match(bar, /z-index:\s*12\b/);
  assert.match(bar, /transition:\s*bottom /);
  assert.match(css, /\.dvp-captions\.is-text-open\s*\{[^}]*bottom:\s*calc\(100% \+ 8px\)/);
  assert.doesNotMatch(declarations("dvp-timer"), /border-left:/);
  assert.match(css, /\.dvp-phase-text\s*\+\s*\.dvp-timer\s*\{[^}]*border-left:/);
  assert.match(declarations("dvp-stage"), /--dvp-pip-width:\s*clamp\(104px,\s*26%,\s*138px\)/);
  assert.match(declarations("dvp-hud"), /left:\s*calc\(18px \+ var\(--dvp-pip-width\)\)/);
  assert.match(declarations("dvp-camera-frame"), /aspect-ratio:\s*4\s*\/\s*3/);
  const portrait = css.match(/@media\s*\(pointer:\s*coarse\) and \(orientation:\s*portrait\)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/)?.[1] || "";
  assert.match(portrait, /\.dvp-stage\s*\{[^}]*--dvp-pip-width:\s*clamp\(98px,\s*29%,\s*126px\)/);
  assert.match(portrait, /\.dvp-camera-frame\s*\{[^}]*aspect-ratio:\s*9\s*\/\s*16/);
  assert.match(declarations("dvp-dock"), /(?:height|flex-basis):\s*\d+px/);
  assert.match(css, /\.dvp-text-bar\s*\+\s*\.dvp-dock\s*\{[^}]*position:\s*sticky;[^}]*bottom:\s*0;/);
  assert.match(declarations("dvp-meter-strip"), /height:\s*3px/);
  assert.match(declarations("dvp-mode-card"), /position:\s*absolute/);
  const pip = declarations("dvp-camera-pip");
  assert.match(pip, /position:\s*absolute/);
  assert.match(pip, /top:\s*10px/);
  assert.match(pip, /left:\s*10px/);
  assert.match(pip, /z-index:\s*5\b/);
  assert.doesNotMatch(declarations("dvp-aura"), /filter:\s*blur/);
  assert.match(declarations("dvp-aura"), /radial-gradient/);
  const coarse = css.match(/@media\s*\(pointer:\s*coarse\)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/)?.[1] || "";
  assert.match(coarse, /\.dvp-text-input\s*\{[^}]*font-size:\s*16px/);
});

test("overlays above the live canvas use dark translucent backgrounds on desktop and touch", () => {
  const { css } = panelFixture();
  for (const [, selectors, style] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (selectors.trim() !== ".dvp-compact") {
      assert.doesNotMatch(style, /backdrop-filter\s*:\s*[^;]*blur\(/i, selectors);
    }
  }
  const baseRules = css.split("@media")[0].replace(/\/\*[\s\S]*?\*\//g, "");
  const darkOverlays = new Set();
  for (const [, selectors, style] of baseRules.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const color = style.match(/background(?:-color)?:\s*rgba\(([^)]+)\)/)?.[1];
    if (!color) continue;
    const [red, green, blue, alpha] = color.split(",").map(Number);
    if (Math.max(red, green, blue) <= 64 && alpha >= 0.85 && alpha < 1) {
      for (const selector of selectors.split(",")) darkOverlays.add(selector.trim());
    }
  }
  for (const name of ["hud-status", "hud-btn", "ptt-pill", "fab-camera", "fab-text",
    "text-bar", "toast", "cap", "sheet", "mode-card", "avatar-loading"]) {
    assert.ok(darkOverlays.has(".dvp-" + name), name);
  }
});

test("the camera permission notice wraps in full on narrow sidebars", () => {
  const { render, css } = panelFixture();
  const notice = "摄像头未开启：桌面客户端未获系统摄像头权限（macOS 宿主可能未签入摄像头权限，请改用浏览器打开 DSH Web 或在手机端使用）";
  const toast = byClass(render({ phase: "active", notice }), "dvp-toast");
  assert.ok(toast.props.className.includes("is-camera-error"));
  assert.deepEqual(toast.children, [notice]);
  assert.match(css, /\.dvp-toast:not\(\.is-camera-error\)\s*\{[^}]*line-clamp:\s*2/);
  assert.doesNotMatch(css, /\.dvp-toast(?:\.is-camera-error)?\s*\{[^}]*line-clamp:/);
});

test("P2-05 an idle log stays hidden until workspace confirmation and closes on project change", async () => {
  const f = switchingFixture();
  const delay = Promise.withResolvers();
  f.phone.preview = async id => id === "B" ? delay.promise : { workspaceId: "first" };
  f.phone.update({ phase: "active", sessionId: "A", workspaceId: "first" });
  f.phone.pushHistory("user", "项目 A 的记录");
  button(f.panel(), /通话记录/).props.onClick();
  assert.ok(byClass(f.panel(), "dvp-log-user"));
  f.phone.update({ phase: "idle" });
  assert.equal(byClass(f.panel(), "dvp-log-user"), undefined);
  await new Promise(setImmediate);
  assert.ok(byClass(f.panel(), "dvp-log-user"));
  f.switchTo("B");
  f.paint();
  assert.equal(button(f.panel(), /通话记录/), undefined);
  assert.equal(byClass(f.panel(), "dvp-log-user"), undefined);
  delay.resolve({ workspaceId: "second" });
  await new Promise(setImmediate);
  assert.equal(button(f.panel(), /通话记录/), undefined);
  assert.equal(byClass(f.panel(), "dvp-log-user"), undefined);
  f.switchTo("A");
  f.paint();
  f.panel();
  f.panel();
  await new Promise(setImmediate);
  assert.equal(byClass(f.panel(), "dvp-log-user"), undefined);
  button(f.panel(), /通话记录/).props.onClick();
  assert.deepEqual(byClass(f.panel(), "dvp-log-user").children, ["项目 A 的记录"]);
  f.unmount();
  f.unmountOverlay();
});

test("P2-05 reopening a hidden tab waits for a fresh workspace check", async () => {
  const f = switchingFixture();
  const pending = Promise.withResolvers();
  f.phone.preview = async () => ({ workspaceId: "old" });
  f.phone.update({ phase: "idle", sessionId: "A", workspaceId: "old" });
  f.phone.pushHistory("user", "旧项目");
  f.panel();
  f.panel();
  await new Promise(setImmediate);
  button(f.panel(), /通话记录/).props.onClick();
  assert.ok(byClass(f.panel(), "dvp-log-user"));
  f.panel(false);
  f.phone.preview = () => pending.promise;
  f.panel();
  assert.equal(byClass(f.panel(), "dvp-log-user"), undefined);
  pending.resolve({ workspaceId: "new" });
  await new Promise(setImmediate);
  assert.equal(button(f.panel(), /通话记录/), undefined);
  f.unmount();
  f.unmountOverlay();
});

test("panel measures its fixed overlays and releases their resize observers on tab close", () => {
  const window = new EventTarget(), observed = new Map(), changes = [];
  window.ResizeObserver = class {
    constructor(fn) { this.fn = fn; }
    observe(node) { observed.set(node, this.fn); }
    disconnect() {
      for (const [node, fn] of observed) if (fn === this.fn) observed.delete(node);
    }
  };
  const stage = { clientHeight: 800 };
  const hud = { offsetHeight: 64, offsetTop: 16 };
  const card = { offsetTop: 600 };
  const sheet = { offsetTop: 400 };
  const f = panelFixture({
    window, panelElement: { isConnected: true, clientWidth: 420, clientHeight: 800 },
    elements: { "dvp-stage": stage, "dvp-hud": hud, "dvp-mode-card": card, "dvp-studio": sheet },
    avatarRuntime: { setInsets: (...insets) => changes.push(insets) },
  });
  f.phone.preview = async () => ({ workspaceId: "project" });
  f.render();
  button(f.render(), /形象与镜头/).props.onClick();
  assert.deepEqual(changes.at(-1), [0.1, 0.25]);
  f.render();
  assert.deepEqual(changes.at(-1), [0.1, 0.5]);
  assert.ok(!observed.has(card));
  sheet.offsetTop = 300;
  observed.get(sheet)();
  assert.deepEqual(changes.at(-1), [0.1, 0.625]);
  f.unmount();
  assert.equal(observed.size, 0);
});

test("P2-09 V3 voice drawer omits the server-selected model on edit and save, retaining TTS model control", async () => {
  const calls = [];
  const connection = {
    via: "http", address: "http://localhost:8080/speech", baseUrl: "http://localhost:8080",
    path: "/speech", model: "server-internal", supportsModel: false,
  };
  const view = {
    asr: { next: connection, revision: "asr-version" },
    tts: { next: { ...connection, model: "client-model", supportsModel: true }, revision: "tts-version" },
  };
  const f = panelFixture({
    panelElement: { isConnected: true, clientWidth: 420, clientHeight: 720 },
    api: { async host(path, options) {
      calls.push({ path, options });
      return Response.json(view);
    } },
  });
  f.phone.preview = async () => ({ workspaceId: "project" });
  button(f.render(), /语音连接/).props.onClick();
  f.voice();
  await new Promise(setImmediate);
  const cards = f.voice();
  assert.ok(find(cards, n => n.children.includes("服务端选择")));
  assert.ok(!find(cards, n => n.children.includes("server-internal")));
  button(cards, /编辑语音识别/).props.onClick();
  const model = form => find(form, n => n.type === "label" && n.children.includes("模型"));
  assert.equal(model(f.voice()), undefined);
  find(f.voice(), n => n.type === "input" && n.props.value === "/speech")
    .props.onChange({ target: { value: "/other" } });
  byClass(f.voice(), "dvp-voice-body").props.onSubmit({ preventDefault() {} });
  await new Promise(setImmediate);
  const { path, options } = calls.at(-1);
  assert.equal(path, "voice/save?anchor=test-session");
  assert.equal(options.headers["x-dsh-voice-settings"], "1");
  assert.equal(options.body.role, "asr");
  assert.equal(options.body.fields.path, "/other");
  assert.equal(Object.hasOwn(options.body.fields, "model"), false);
  button(f.voice(), /编辑语音合成/).props.onClick();
  assert.equal(find(model(f.voice()), n => n.type === "input").props.value, "client-model");
  f.unmount();
});

test("HUD speech mode button toggles between brief and full modes", () => {
  const modes = [];
  let speechMode = "brief";
  const f = panelFixture({
    panelElement: { isConnected: true, clientWidth: 420, clientHeight: 720 },
  });
  f.phone.state.speechMode = speechMode;
  f.phone.setSpeechMode = next => {
    modes.push(next);
    speechMode = next;
    f.phone.state = { ...f.phone.state, speechMode };
    for (const fn of f.phone.listeners) fn();
  };
  let tree = f.render();
  const briefBtn = byClass(tree, "dvp-speech-btn");
  assert.ok(briefBtn);
  assert.equal(briefBtn.props["aria-pressed"], true);
  assert.deepEqual(briefBtn.children, ["精简"]);
  briefBtn.props.onClick();
  tree = f.render();
  const fullBtn = byClass(tree, "dvp-speech-btn");
  assert.equal(fullBtn.props["aria-pressed"], false);
  assert.deepEqual(fullBtn.children, ["全文"]);
  fullBtn.props.onClick();
  assert.deepEqual(modes, ["full", "brief"]);
  f.unmount();
});

test("HUD indicates pending and failed mode changes independently of transient call notices", () => {
  const f = panelFixture({ panelElement: { isConnected: true, clientWidth: 420, clientHeight: 720 } });
  const clicks = [];
  f.phone.setSpeechMode = mode => clicks.push(mode);
  f.phone.update({ speechMode: "full", speechChange: { mode: "brief", failed: false } });
  const pending = byClass(f.render(), "dvp-speech-btn");
  assert.equal(pending.props["aria-pressed"], "mixed");
  assert.equal(pending.props["aria-busy"], true);
  assert.deepEqual(pending.children, ["同步精简"]);
  pending.props.onClick();
  f.phone.update({ notice: "正在聆听", speechChange: { mode: "brief", failed: true } });
  const failed = byClass(f.render(), "dvp-speech-btn");
  assert.deepEqual(failed.children, ["重试精简"]);
  assert.match(failed.props["aria-label"], /未同步.*全文.*重试/);
  failed.props.onClick();
  assert.deepEqual(clicks, ["full", "brief"]);
  f.unmount();
});

test("read-only phone scopes isolate redials even when the carrier repeats a call key", async t => {
  const f = switchingFixture(phoneWithDevice());
  t.after(() => f.phone.end());
  for (const field of ["draftScope", "meterDevice", "cameraDevice", "callKey"])
    assert.throws(() => { f.phone[field] = "replace"; }, TypeError);
  const first = f.phone.dial("A", "current", true);
  const scope = f.phone.draftScope;
  assert.deepEqual(Object.keys(scope), []);
  await flush();
  assert.ok(f.phone.meterDevice);
  assert.equal(f.phone.cameraDevice, null);
  byClass(f.panel(), "dvp-fab-text").props.onClick();
  byClass(f.panel(), "dvp-text-input").props.onChange({ target: { value: "上一通草稿" } });
  assert.equal(byClass(f.panel(), "dvp-text-input").props.value, "上一通草稿");
  f.phone.end();
  await first;
  assert.equal(f.phone.draftScope, null);
  assert.equal(f.phone.callKey, undefined);
  assert.equal(f.phone.meterDevice, null);
  void f.phone.dial("A", "current", false);
  assert.notEqual(f.phone.draftScope, scope);
  await flush();
  assert.equal(f.phone.callKey, "call-1");
  assert.equal(byClass(f.panel(), "dvp-text-input").props.value, "");
  f.unmount();
  f.unmountOverlay();
});

test("studio group labels follow the manifest and old manifests retain the built-in label", () => {
  const f = studioFixture({ expressions: [
    { id: "left", label: "向左", group: "eyeOverride", category: "expression" },
  ], studio: { groups: { eyeOverride: { label: "视线" } } } });
  const row = () => find(f.studio(), n => n.props.role === "group" &&
    ["视线", "眼型", "eyeOverride"].includes(n.props["aria-label"]));
  assert.equal(row().props["aria-label"], "视线");
  f.avatar.studio = { groups: {} };
  assert.equal(row().props["aria-label"], "eyeOverride");
  delete f.avatar.studio;
  assert.equal(row().props["aria-label"], "眼型");
});
