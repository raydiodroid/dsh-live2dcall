import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { clientLoader } from "./helpers/client-loader.mjs";

test("bridge lookup tracks late installs and swaps without changing existing device identities", async () => {
  const window = {};
  const globals = { window, fetch: () => 0, URL, document: { baseURI: "https://fixture.invalid/" } };
  const load = clientLoader(globals);
  const { getTransport, getNativeAudio, getNativeCamera, isNativeKeyboardInset } = load("./bridges.cjs");
  const { AudioDevice } = load("./audio.cjs");
  const { host } = load("./api.cjs");
  assert.equal(getTransport()(), 0);
  assert.equal(getNativeAudio(), null);
  assert.equal(getNativeCamera(), null);
  window.__LIVE2DCALL_NATIVE_CAMERA__ = { start() {} };
  window.__LIVE2DCALL_NATIVE_KEYBOARD_INSET__ = "true";
  assert.equal(getNativeCamera(), null);
  assert.equal(isNativeKeyboardInset(), false);
  let first;
  for (const id of [1, 2]) {
    globals.__DSH_TRANSPORT__ = { id, fetch() { return { ok: true, id: this.id }; } };
    assert.equal((await host("avatar")).id, id);
    const audio = globals.__LIVE2DCALL_NATIVE_AUDIO__ = { id, start() {} };
    const camera = window.__LIVE2DCALL_NATIVE_CAMERA__ = {
      id, start() {}, stop() {}, switchFacing() {}, captureFrame() {},
    };
    assert.equal(getNativeCamera(), camera);
    assert.equal(getNativeAudio(), audio);
    const device = new AudioDevice();
    assert.equal(device.native, audio);
    first ??= device;
    assert.equal(first.native.id, 1);
  }
  window.__LIVE2DCALL_NATIVE_KEYBOARD_INSET__ = true;
  assert.equal(isNativeKeyboardInset(), true);
});

test("disposing stale panel hooks preserves their replacements independently", () => {
  const window = {};
  const { registerPanelHooks } = clientLoader({ window })("./bridges.cjs");
  const old = registerPanelHooks({ openTab() {}, setPaused() {} });
  const hooks = { openTab() {}, setPaused() {} };
  const current = registerPanelHooks(hooks);
  old();
  assert.equal(window.__LIVE2DCALL_OPEN_TAB__, hooks.openTab);
  assert.equal(window.__LIVE2DCALL_SET_PAUSED__, hooks.setPaused);
  const external = window.__LIVE2DCALL_OPEN_TAB__ = () => {};
  current();
  assert.equal(window.__LIVE2DCALL_OPEN_TAB__, external);
  assert.equal("__LIVE2DCALL_SET_PAUSED__" in window, false);
});

test("failed nonessential requests leave calls intact and log only fixed operations", async () => {
  const logs = [];
  const { Phone } = clientLoader({
    crypto, AbortController, AbortSignal, performance, setTimeout, clearTimeout,
    console: { debug: (...args) => logs.push(args) },
  }, { "./api.cjs": { async host(path, { signal }) {
    if (path === "open") return Response.json({ key: "private" });
    if (path.startsWith("events")) return new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    throw Error("private");
  } } })("./phone.cjs");
  const phone = new Phone();
  const call = phone.dial("A", "current", false);
  await flush();
  phone.reportAvatarState({ name: "private" });
  phone.tapAvatar();
  await flush();
  assert.equal(phone.state.phase, "active");
  phone.end();
  await call;
  await flush();
  assert.deepEqual(logs.map(l => l[1]), ["avatar/state", "avatar/interact", "close"]);
  assert.doesNotMatch(JSON.stringify(logs), /private/);
});

test("preference storage tolerates a denied getter, bad JSON, quota failures and late recovery", () => {
  let denied = true, full = true;
  const values = new Map([["broken", "{"]]);
  const storage = {
    getItem: key => values.get(key) ?? null,
    setItem(key, value) {
      if (full) throw Error("quota");
      values.set(key, value);
    },
  };
  const load = clientLoader({
    get localStorage() {
      if (denied) throw Error("access denied");
      return storage;
    },
  });
  const { storageGet, storageSet } = load("./platform.cjs");
  const { Phone } = load("./phone.cjs");
  assert.equal(storageGet("voice"), null);
  const initial = new Phone();
  initial.setTalkMode("ptt");
  assert.equal(initial.snapshot().talkMode, "ptt");
  denied = false;
  assert.equal(storageGet("broken", JSON.parse), null);
  initial.setSpeechMode("full");
  assert.equal(new Phone().snapshot().speechMode, "brief");
  full = false;
  storageSet("prefs", { zoom: 2 }, JSON.stringify);
  assert.deepEqual(storageGet("prefs", JSON.parse), { zoom: 2 });
  const current = new Phone();
  current.setSpeechMode("full");
  current.setTalkMode("ptt");
  assert.equal(storageGet("dvp:talk-mode:v1"), "ptt");
  assert.equal(new Phone().snapshot().speechMode, "full");
});
