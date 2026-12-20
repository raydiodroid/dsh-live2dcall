import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clientLoader } from "./helpers/client-loader.mjs";
import { Phone } from "../src/client/phone.cjs";
import { Performance, createAvatarContext } from "../src/avatar/performance.mjs";
import { avatarService } from "../src/host/avatar.mjs";
import { resolveSettings } from "../src/host/config.mjs";

test("avatar event scheduling samples active speech and sleeps between idle events", async (t) => {
  for (const [platform, mobile, legacy] of [
    ["desktop", false, false], ["mobile", true, false], ["legacy mobile", true, true],
  ]) {
    await t.test(platform, async (t) => {
      const activeFps = mobile ? 30 : 60;
      let now = 0, timerId = 0, mediaQueries = 0, layoutReads = 0;
      const timers = new Map();
      const advance = (ms) => {
        const until = now + ms;
        while (timers.size) {
          const [id, task] = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
          if (task.at > until) break;
          timers.delete(id);
          now = task.at;
          task.fn();
        }
        now = until;
      };
      const window = new EventTarget(), document = new EventTarget();
      const query = new EventTarget();
      query.matches = false;
      if (legacy) {
        query.addListener = query.addEventListener.bind(query, "change");
        query.removeListener = query.removeEventListener.bind(query, "change");
        query.addEventListener = query.removeEventListener = undefined;
      }
      window.matchMedia = () => { mediaQueries++; return query; };
      window.devicePixelRatio = 3;
      document.createElement = () => ({
        style: {}, setAttribute() {}, transferControlToOffscreen: () => ({}), remove() {},
      });
      let width = 100, left = 10, rectReads = 0, prefWrites = 0, savedPrefs, zoomPrefs;
      const el = {
        isConnected: true,
        get clientWidth() { layoutReads++; return width; },
        get clientHeight() { layoutReads++; return 160; },
        getBoundingClientRect() { rectReads++; return { left, top: 20, width, height: 160 }; },
        append(canvas) { canvas.parentElement = this; this.canvas = canvas; },
      };
      const messages = [], workers = [];
      const info = {
        enabled: true, runtime: "mochi2d", count: 0, style: { fps: 60, gazeHoldMs: 250 }, revision: "1",
        studio: { groups: { eyeOverride: { label: "样式" } } },
        autoGestures: { order: ["raise"], emphasis: null },
        gestures: { wave: [0], raise: [1, 2], point: [3, 4], grass: [5, 6], custom: [7, 8] },
        gestureMeta: [
          { id: "wave", kind: "clip" }, { id: "raise", kind: "pair", group: "leftHand" },
          { id: "point", kind: "pair", group: "rightHand" }, { id: "grass", kind: "pair", group: "rightHand" },
          { id: "custom", kind: "pair", group: "hand" },
        ],
        expressions: [
          { id: "blush", category: "expression" }, { id: "tears", category: "expression", excludes: ["spiral"] },
          { id: "heart", category: "expression", group: "eyeOverride" },
          { id: "spiral", category: "expression", group: "eyeOverride", excludes: ["tears"] },
          { id: "coat", category: "outfit", group: "clothes" }, { id: "shirt", category: "outfit", group: "clothes" },
        ],
      };
      const host = async () => ({ json: () => info, arrayBuffer: () => new ArrayBuffer(1) });
      let resize, disconnected = false;
      const observedBoxes = [];
      const load = clientLoader({
        localStorage: {
          getItem: () => JSON.stringify(savedPrefs ?? {
            outfits: ["coat", "shirt", "shirt", "tears", "unknown"],
            camera: { framing: legacy ? 1 : 0.94, offsetX: mobile && !legacy ? 0.1 : 0, offsetY: 0 },
          }),
          setItem(key, value) { savedPrefs = JSON.parse(value); prefWrites++; },
        },
        window, document, navigator: { userAgent: mobile ? "iPhone" : "Electron" }, URL, URLSearchParams, Blob, AbortController,
        performance: { now: () => now },
        requestAnimationFrame: () => assert.fail("main thread scheduled an animation frame"),
        setTimeout(fn, ms) { timers.set(++timerId, { at: now + ms, fn }); return timerId; },
        clearTimeout(id) { timers.delete(id); },
        Worker: class {
          constructor() { workers.push(this); }
          postMessage(msg) { messages.push(msg); }
          terminate() { this.terminated = true; }
        },
        ResizeObserver: class {
          constructor(fn) { resize = fn; }
          observe(el, options) {
            observedBoxes.push(options?.box);
            if (legacy && options) throw new TypeError("Unsupported box");
          }
          disconnect() { disconnected = true; }
        },
      }, { react: {}, "./api.cjs": { host } });
      const { createAvatarRuntime } = load("./avatar.cjs");
      let levels = {};
      const outputReads = [], micReads = [];
      const phone = new Phone();
      phone.call = {
        avatarId: "a", epoch: 0,
        get listening() { return levels.listening; },
        get thinking() { return levels.thinking; },
        device: {
          get playbackState() {
            if (levels.ducked) return "blocked";
            return levels.playing ? "playing" : "idle";
          },
          playbackFeatures() {
            outputReads.push(now);
            return { rms: levels.rms || 0, form: levels.form ?? null };
          },
          get micLevel() { micReads.push(now); return levels.micRms || 0; },
        },
      };
      const onPhone = () => phone.notifyListeners();
      const runtime = createAvatarRuntime(phone);
      runtime.attach(el);
      await new Promise(setImmediate);
      workers[0].onmessage({ data: { type: "loaded", modelAspect: 0.45 } });
      const last = () => messages.at(-1);
      assert.equal(runtime.getState().studio.groups.eyeOverride.label, "样式");
      const init = messages.find(msg => msg.type === "init");
      assert.equal(Object.hasOwn(init.info, "studio"), false);
      assert.equal(init.info.autoGestures.order[0], "raise");
      assert.deepEqual([...last().state.activeExpressions], ["shirt"]);
      assert.equal(last().camera.framing, mobile && !legacy ? 0.94 : 1);
      assert.equal(runtime.getState().cameraPreset, mobile && !legacy ? "custom" : "full");
      assert.equal(last().fps, 20);
      assert.equal(last().w, 200);
      assert.equal(last().h, 320);
      assert.deepEqual(observedBoxes, legacy ? ["device-pixel-content-box", undefined] : ["device-pixel-content-box"]);
      assert.equal(timers.size, 0);
      const initialReads = layoutReads;

      for (const flag of ["playing", "listening"]) {
        levels = { [flag]: true, rms: 0, micRms: 0 };
        onPhone();
        assert.equal(last().fps, activeFps);
        const before = messages.length;
        levels = { ...levels, rms: 0.2, form: -0.7, micRms: 0.6 };
        advance(31);
        assert.equal(messages.length, before);
        advance(1);
        assert.equal(last().state.rms, flag === "playing" ? 0.2 : 0);
        assert.equal(last().state.mouthForm, flag === "playing" ? -0.7 : null);
        assert.equal(last().state.micRms, 0.6);
        levels = {};
        onPhone();
        assert.equal(timers.size, 0);
      }
      await t.test("thinking animates without polling and wakes on PCM or listening edges", () => {
        levels = { thinking: true, micRms: 0.8 };
        const reads = micReads.length;
        onPhone();
        assert.equal(last().state.thinking, true);
        assert.equal(last().state.micRms, 0);
        assert.equal(last().fps, activeFps);
        assert.equal(timers.size, 0);
        const before = messages.length;
        advance(10000);
        phone.update({ notice: "正在回复" });
        assert.equal(messages.length, before);
        assert.equal(micReads.length, reads);
        for (const flag of ["playing", "listening"]) {
          levels[flag] = true;
          levels.rms = 0.4;
          onPhone(); // PCM boundaries can notify without changing phone.snapshot().
          assert.equal(last().state.thinking, false);
          assert.equal(last().state[flag], true);
          assert.equal(last().state.rms, flag === "playing" ? 0.4 : 0);
          assert.equal(last().state.micRms, 0.8);
          assert.equal(timers.size, 1);
          levels[flag] = false;
          onPhone();
          assert.equal(last().state.thinking, true);
          assert.equal(last().state.micRms, 0, "do not carry the last mic level into thinking");
          assert.equal(timers.size, 0);
          advance(32);
        }
        phone.call.epoch++;
        onPhone();
        assert.equal(last().state.turn, "a/1");
        levels = {};
        onPhone();
        assert.equal(last().fps, 20);
      });
      const move = (clientX, clientY, target = window) => {
        const event = Object.assign(new Event("pointermove"), { clientX, clientY });
        Object.defineProperty(event, "target", { value: target });
        window.dispatchEvent(event);
      };
      await t.test("outside gaze follows at idle fps, extends the hold and coalesces repeated positions", () => {
        const before = messages.length, reads = rectReads, scheduled = timerId;
        for (let i = 0; i < 1200; i++) {
          advance(i % 3 === 0 ? 9 : 8); // 120 Hz with a millisecond clock
          move(-100 - i, -200);
        }
        assert.equal(last().fps, 20);
        assert.equal(last().pointer.x, -1);
        assert.equal(last().pointer.y, 1);
        assert.equal(messages.length - before, 1);
        assert.ok(rectReads - reads <= 51);
        assert.ok(timerId - scheduled < 50);
        advance(249);
        assert.equal(last().pointer.x, -1);
        advance(2);
        assert.equal(last().pointer, null);
        assert.equal(timers.size, 0);

        move(-100, 100);
        assert.equal(last().pointer.y, 0);
        const initial = messages.length;
        for (let i = 1; i <= 40; i++) { advance(1); move(-100, 100 + i); }
        assert.equal(messages.length, initial);
        advance(10);
        assert.equal(last().pointer.y, -0.5, "send the latest position even when movement stops");
        assert.equal(last().fps, 20);
        move(-100, 160);
        window.dispatchEvent(new Event("blur"));
        advance(500);
        assert.equal(last().pointer, null, "a queued position cannot restore gaze after blur");
        assert.equal(timers.size, 0);
      });
      await t.test("non-follow modes ignore outside movement and camera limits avoid duplicate writes", () => {
        for (const mode of ["camera", "free"]) {
          runtime.setGazeMode(mode);
          advance(5000);
          const before = messages.length, reads = rectReads;
          for (let i = 0; i < 1200; i++) move(-100 - i, -200);
          assert.equal(messages.length, before);
          assert.equal(rectReads, reads);
          assert.equal(last().fps, 20);
          assert.equal(timers.size, 0);
          move(60, 20, el.canvas);
          assert.equal(last().pointer, null);
          assert.equal(last().fps, activeFps);
          advance(4500);
          move(65, 30, el.canvas);
          advance(4999);
          assert.equal(last().fps, activeFps);
          assert.equal(messages.length, before + 1);
          assert.equal(rectReads, reads);
          advance(1);
          assert.equal(last().fps, 20);
        }
        runtime.setCamera({ offsetX: 1 });
        advance(5000);
        const writes = prefWrites, before = messages.length;
        for (let i = 0; i < 1200; i++) runtime.setCamera({ offsetX: 1 });
        assert.equal(prefWrites, writes);
        assert.equal(messages.length, before + 1);
        assert.equal(last().fps, activeFps);
        runtime.setGazeMode("follow");
        advance(5000);
      });
      await t.test("camera motion reaches the worker immediately but batches preferences and skips UI renders", () => {
        runtime.setPreset("half");
        let updates = 0;
        const off = runtime.subscribe(() => updates++);
        const before = prefWrites;
        for (let i = 1; i <= 120; i++) {
          const x = i / 500;
          runtime.setCamera({ offsetX: x });
          assert.equal(runtime.getCamera().offsetX, x);
          assert.equal(last().camera.offsetX, x);
          advance(i % 3 === 0 ? 9 : 8);
        }
        assert.equal(updates, 1, "only the switch from preset to custom needs to update the UI");
        assert.equal(prefWrites - before, 5);
        assert.equal(savedPrefs.camera.offsetX, 0.24);
        runtime.setCamera({ framing: 0.44 });
        window.dispatchEvent(new Event("pagehide"));
        assert.equal(savedPrefs.camera.framing, 0.44);
        runtime.setCamera({ framing: 0.46 });
        runtime.setHostPaused(true);
        assert.equal(savedPrefs.camera.framing, 0.46);
        runtime.setHostPaused(false);
        advance(5000);
        assert.equal(prefWrites - before, 7);
        off();
      });
      await t.test("a pending gaze cannot leak through mode switches, pauses or speech sampling", () => {
        move(-10, 90);
        move(-10, 110);
        runtime.setGazeMode("free");
        runtime.applyAgentCommand({ gaze: "follow" });
        advance(100);
        assert.equal(last().pointer, null);
        move(-10, 90);
        move(-10, 110);
        runtime.setHostPaused(true);
        assert.equal(timers.size, 0);
        runtime.setHostPaused(false);
        assert.equal(last().pointer, null);
        levels = { playing: true, rms: 0.1 };
        const start = now;
        outputReads.length = 0;
        onPhone();
        for (let i = 0; i < 65; i++) {
          advance(1);
          move(-10, 90 + i);
          levels.rms += 0.01;
        }
        assert.deepEqual(outputReads, [start, start + 32, start + 64]);
        levels = { thinking: true };
        onPhone();
        advance(251);
        assert.equal(last().pointer, null);
        assert.equal(last().state.thinking, true);
        assert.equal(last().fps, activeFps);
        assert.equal(timers.size, 0);
        levels = {};
        onPhone();
        advance(5000);
      });
      move(60, 20);
      assert.equal(last().pointer.x, 0);
      assert.equal(last().pointer.y, 1);
      assert.equal(last().fps, activeFps);
      left = 35;
      window.dispatchEvent(new Event("scroll"));
      move(60, 20);
      assert.equal(last().pointer.x, -0.5);
      left = 10;
      window.dispatchEvent(new Event("blur"));
      assert.equal(last().pointer, null);
      runtime.lookAt(0, 1);
      advance(100);
      runtime.tapAt(1, 0);
      advance(249);
      assert.equal(last().pointer.x, 1);
      advance(1);
      assert.equal(last().pointer, null);
      assert.equal(last().fps, activeFps);
      const released = messages.length;
      advance(4749);
      assert.equal(messages.length, released);
      advance(1);
      assert.equal(last().fps, 20);
      assert.equal(timers.size, 0);
      assert.equal(layoutReads, initialReads);
      await t.test("the full preset accounts for overlays without persisting their dimensions", () => {
        runtime.setPreset("full");
        assert.equal(runtime.getCamera().framing, 1);
        assert.deepEqual(savedPrefs.camera, { framing: 1, offsetX: 0, offsetY: 0 });
        el.closest = () => assert.fail("the renderer must not inspect its parent panel");
        runtime.setInsets(0.125, 0.25);
        assert.deepEqual([last().insetTop, last().insetBottom], [0.125, 0.25]);
        const count = messages.length;
        runtime.setInsets(0.125, 0.25);
        runtime.notifyVisibility();
        assert.equal(messages.length, count);
        runtime.setInsets(0.125, 0.5);
        assert.equal(last().insetBottom, 0.5);
        runtime.setInsets(0.125, 0.125);
        assert.equal(last().insetBottom, 0.125);
        runtime.setInsets(0, 0);
        assert.equal(last().insetBottom, 0);
        assert.deepEqual(savedPrefs.camera, { framing: 1, offsetX: 0, offsetY: 0 });
        runtime.setCamera({ framing: 1.01 });
        assert.equal(last().camera.framing, 1.01);
        runtime.setPreset("half");
        advance(5000);
      });

      await t.test("desktop input choices persist locally and only two nearby empty clicks reset framing", () => {
        const writes = prefWrites;
        assert.equal(runtime.getState().inputMode, mobile ? null : "auto");
        runtime.setInputMode("unknown");
        runtime.setInputMode("trackpad");
        if (mobile) {
          assert.equal(runtime.getState().inputMode, null);
          assert.equal(prefWrites, writes);
          return;
        }
        assert.equal(prefWrites, writes + 1);
        assert.equal(savedPrefs.inputMode, "trackpad");
        assert.equal(runtime.getState().inputMode, "trackpad");
        runtime.setInputMode("mouse");
        runtime.setCamera({ framing: 0.32, offsetX: 0.07, offsetY: -2 });
        advance(200);
        assert.equal(savedPrefs.inputMode, "mouse");
        assert.equal(savedPrefs.camera.offsetY, -2, "can focus the shoes");
        zoomPrefs = savedPrefs;
        workers[0].onmessage({ data: { type: "ready" } });
        let hits = 0;
        phone.tapAvatar = () => hits++;
        const pick = (hit, x = 15) => {
          runtime.pickAt(-0.9, 0.4, x, 68);
          assert.equal(last().type, "pick");
          workers[0].onmessage({ data: { ...last(), hit } });
        };
        pick(false);
        pick(true);
        pick(true);
        assert.equal(hits, 2);
        pick(false);
        pick(false, 50);
        advance(500);
        pick(false, 51);
        runtime.cancelPick();
        pick(false, 51);
        assert.equal(runtime.getCamera().offsetY, -2);
        advance(244);
        pick(false, 53);
        assert.equal(hits, 2);
        assert.equal(runtime.getState().cameraPreset, "reset");
        assert.equal(runtime.getCamera().offsetY, 0);
        runtime.pickAt(0, 0, 60, 100);
        const stale = last();
        runtime.setPreset("half");
        workers[0].onmessage({ data: { ...stale, hit: true } });
        assert.equal(hits, 2, "ignore late replies after a new preset");
        advance(5000);
      });

      const start = now, beforeTimers = timerId;
      outputReads.length = micReads.length = 0;
      levels = { playing: true, listening: true, rms: 0.1, form: 0.45, micRms: 0.4 };
      onPhone();
      for (let i = 1; i <= 68; i++) {
        levels.rms = i / 100;
        advance(1);
        const before = messages.length;
        onPhone();
        runtime.lookAt(i / 100, 0);
        assert.equal(messages.length, before + 1, "skip the unchanged phone notification, keep the new pointer");
        assert.equal(last().pointer.x, i / 100);
        if (i === 3) {
          phone.update({ muted: true });
          assert.equal(last().state.micRms, 0);
          phone.update({ muted: false });
          assert.equal(last().state.micRms, 0);
        }
        if (i === 10) {
          levels.ducked = true;
          onPhone();
          assert.equal(last().state.blocked, true);
          assert.equal(last().state.rms, 0);
          assert.equal(last().state.mouthForm, null);
          levels.ducked = false;
          onPhone();
          assert.equal(last().state.rms, 0);
        }
        if (i === 32 || i === 64) {
          assert.equal(last().state.rms, i / 100);
          assert.equal(last().state.mouthForm, 0.45);
          assert.equal(last().state.micRms, 0.4);
        }
      }
      assert.deepEqual(outputReads, [start, start + 32, start + 64]);
      assert.deepEqual(micReads, outputReads);
      assert.equal(timerId - beforeTimers, 3);
      levels = {};
      onPhone();
      assert.equal(last().state.rms, 0);
      assert.equal(last().state.mouthForm, null);
      assert.equal(last().state.micRms, 0);
      advance(5000);
      assert.equal(timers.size, 0);

      for (const interact of [
        () => runtime.triggerAction("nod"),
        () => runtime.toggleExpression("blush"), () => runtime.clearExpressions(),
        () => runtime.setCamera({ offsetX: 0.1 }), () => runtime.setCamera({ framing: 0.4 }),
        () => runtime.setPreset("full"),
        () => runtime.applyAgentCommand({ expressions: { mode: "set", ids: ["blush"] } }),
      ]) {
        interact();
        assert.equal(last().fps, activeFps);
        advance(4999);
        assert.equal(last().fps, activeFps);
        advance(1);
        assert.equal(last().fps, 20);
        assert.equal(timers.size, 0);
      }
      assert.equal(last().state.actions[0].name, "nod");
      runtime.triggerGesture("wave");
      const wave = last().state.manualGesture;
      assert.equal(wave.name, "wave");
      advance(6000);
      assert.equal(last().fps, activeFps, "long clips keep the active frame rate without polling");
      assert.equal(timers.size, 0);
      workers[0].onmessage({ data: { type: "motionend", seq: wave.seq } });
      assert.equal(last().state.manualGesture, null);
      assert.equal(last().fps, 20);
      assert.equal(last().state.activeExpressions[0], "blush");

      await t.test("gestures toggle by hand, actions layer, and old completion events are harmless", () => {
        const end = seq => workers[0].onmessage({ data: { type: "motionend", seq } });
        const selected = () => [...runtime.getState().activeGestures];
        const actions = () => [...runtime.getState().activeActions];
        runtime.clearMotions();
        runtime.triggerGesture("raise");
        runtime.triggerGesture("point");
        assert.deepEqual(selected(), ["raise", "point"]);
        advance(10000);
        assert.equal(last().fps, 20, "held poses can idle");
        runtime.applyAgentCommand({ gesture: "grass" });
        assert.deepEqual(selected(), ["raise", "point"]);
        runtime.triggerGesture("grass");
        assert.deepEqual(selected(), ["raise", "grass"]);
        runtime.triggerGesture("raise");
        assert.deepEqual(selected(), ["grass"]);
        runtime.applyAgentCommand({ gesture: "raise" });
        assert.deepEqual(selected(), ["grass", "raise"]);
        end(last().state.manualGesture.seq);
        assert.deepEqual(selected(), ["grass"]);
        runtime.triggerGesture("wave");
        const old = last().state.manualGesture.seq;
        runtime.triggerGesture("wave");
        assert.deepEqual(selected(), ["grass"]);
        runtime.triggerGesture("wave");
        end(old);
        assert.deepEqual(selected(), ["grass", "wave"]);
        end(last().state.manualGesture.seq);
        assert.deepEqual(selected(), ["grass"]);
        runtime.triggerGesture("custom");
        assert.deepEqual(selected(), ["custom"]);
        runtime.triggerGesture("point");
        assert.deepEqual(selected(), ["point"]);
        runtime.triggerAction("nod");
        const nod = last().state.actions[0].seq;
        runtime.triggerAction("lean_in");
        runtime.triggerAction("shake");
        end(nod);
        assert.deepEqual(actions(), ["lean_in", "shake"]);
        runtime.triggerAction("shake");
        assert.deepEqual(actions(), ["lean_in"]);
        end(last().state.actions[0].seq);
        assert.deepEqual(actions(), []);
        runtime.clearMotions();
        assert.deepEqual(selected(), []);
        assert.deepEqual([...last().state.poses], []);
      });

      await t.test("expression exclusions are pairwise and temporary reactions respect manual choices", () => {
        const active = () => [...runtime.getState().activeExpressions];
        const pulse = id => runtime.applyAgentCommand({ expressions: { mode: "pulse", ids: [id], durationSec: 2 } });
        runtime.toggleExpression("tears");
        runtime.toggleExpression("heart");
        pulse("tears");
        pulse("spiral");
        advance(3000);
        assert.deepEqual(active(), ["blush", "tears", "heart"]);
        runtime.toggleExpression("spiral");
        assert.deepEqual(active(), ["blush", "spiral"]);
        runtime.toggleExpression("tears");
        assert.deepEqual(active(), ["blush", "tears"]);
        runtime.clearExpressions();
        pulse("spiral");
        runtime.toggleExpression("heart");
        runtime.toggleExpression("spiral");
        advance(3000);
        assert.deepEqual(active(), ["spiral"]);
        runtime.clearExpressions();
      });
      runtime.triggerGesture("raise");
      runtime.triggerGesture("wave");
      runtime.triggerAction("tilt");
      const motionChange = () => query.dispatchEvent(Object.assign(new Event("change"), { matches: true }));
      motionChange();
      assert.equal(last().reduced, true);
      assert.equal(mediaQueries, 1);
      if (!legacy) {
        window.devicePixelRatio = 2;
        const observePixels = (inlineSize, blockSize) => resize([{
          target: el, devicePixelContentBoxSize: [{ inlineSize, blockSize }],
        }]);
        observePixels(199, 321);
        runtime.notifyVisibility();
        assert.deepEqual([last().w, last().h], [199, 321], "retain exact Retina pixels between resize observations");
        window.devicePixelRatio = 3;
        observePixels(302, 479);
        assert.deepEqual([last().w, last().h], [201, 319], "scale both physical dimensions by 2/3");
      }
      resize([{ target: el, contentRect: { width: 100.4, height: 160.4 } }]);
      assert.deepEqual([last().w, last().h], [201, 321], "fall back to rounded CSS size at a capped DPR");
      width = 240;
      resize([{ target: el }]);
      assert.equal(last().w, 480);
      width = 200;
      window.dispatchEvent(new Event("resize"));
      assert.equal(last().w, 400);
      const second = Object.create(el, { clientWidth: { value: 80 } });
      runtime.attach(second);
      assert.equal(last().w, 160);
      assert.equal(last().reattach, true);
      runtime.detach(second);
      assert.equal(last().w, 400);
      assert.equal(last().reattach, true);
      levels = { playing: true };
      onPhone();
      document.hidden = true;
      document.dispatchEvent(new Event("visibilitychange"));
      assert.equal(last().active, false);
      assert.equal(timers.size, 0);
      document.hidden = false;
      document.dispatchEvent(new Event("visibilitychange"));
      assert.equal(last().active, true);
      assert.equal(timers.size, 1);
      runtime.setHostPaused(true);
      assert.equal(timers.size, 0);
      runtime.setHostPaused(false);
      runtime.setPreset("closeup");
      if (legacy) {
        document.hidden = true;
        document.dispatchEvent(new Event("visibilitychange"));
      }
      workers[0].onmessage({ data: { type: "contextlost", fatal: true } });
      info.style.fps = 18;
      if (legacy) {
        advance(650);
        assert.equal(workers.length, 1, "a hidden tab defers the worker reload");
        document.hidden = false;
        document.dispatchEvent(new Event("visibilitychange"));
      }
      advance(650);
      await new Promise(setImmediate);
      assert.equal(workers[0].terminated, true);
      assert.equal(workers.length, 2);
      workers[1].onmessage({ data: { type: "loaded" } });
      assert.deepEqual([...runtime.getState().activeGestures], ["raise"]);
      assert.deepEqual([...last().state.actions], []);
      assert.equal(last().state.manualGesture, null);
      assert.equal(last().camera.framing, 0.36);
      assert.equal(last().fps, 18, "active rendering respects a lower configured frame rate");
      levels = {};
      onPhone();
      advance(5000);
      assert.equal(last().fps, 18, "idle rendering respects a lower configured frame rate");
      workers[0].onmessage({ data: { type: "error", message: "stale worker" } });
      assert.ok(!workers[1].terminated);

      const removeListener = t.mock.method(query, legacy ? "removeListener" : "removeEventListener");
      runtime.setCamera({ offsetY: 0.27 });
      runtime.dispose();
      assert.equal(savedPrefs.camera.offsetY, 0.27);
      assert.equal(removeListener.mock.callCount(), 1);
      assert.equal(disconnected, true);
      assert.equal(phone.listeners.size, 0);
      assert.equal(timers.size, 0);
      if (!mobile) {
        savedPrefs = zoomPrefs;
        const restored = createAvatarRuntime(phone);
        restored.attach(el);
        await new Promise(setImmediate);
        workers[2].onmessage({ data: { type: "loaded", modelAspect: 0.45 } });
        assert.equal(restored.getState().inputMode, "mouse");
        assert.equal(last().camera.offsetY, -2, "a new worker restores a deep zoom without clipping the pan");
        restored.dispose();
        assert.equal(timers.size, 0);
      }
    });
  }
});

test("speech follows output; interruption releases the hand and reduced motion keeps lip sync", () => {
  const director = new Performance(
    { mouthGain: 5, gestureInterval: 4, strength: 1 },
    () => 0.38,
  );
  const s = {
    turn: "a/1",
    playing: true,
    blocked: false,
    rms: 0.135,
    listening: false,
  };
  const first = director.step(0.03, s, null);
  assert.ok(first.mouth > 0.2 && first.mouth < 0.5, "first frame is partway through attack");
  assert.deepEqual(first.poses, ["explain"]);
  const wait = director.step(
    0.03,
    { ...s, turn: "a/2", blocked: true, listening: true },
    null,
  );
  assert.equal(wait.mouth, 0);
  assert.deepEqual(wait.poses, []);
  const still = director.step(0.03, s, { x: 0.5, y: 0.3 }, true);
  assert.equal(still.headX, 0);
  assert.equal(still.posX, 0);
  assert.ok(still.mouth > 0.2 && still.mouth < 0.5);

  // Thinking, listening nod, playful tap, and mood outputs
  let think;
  for (let i = 0; i < 10; i++) {
    think = director.step(0.05, { turn: "a/3", thinking: true, playing: false, listening: false, rms: 0, mood: "neutral", tapId: 1 }, null);
  }
  assert.ok(think.lean > 0);
  assert.equal(think.expLoading, 1);
  let listen;
  for (let i = 0; i < 6; i++) {
    listen = director.step(0.05, { turn: "a/3", thinking: false, playing: false, listening: true, micRms: 0.05, rms: 0, tapId: 2 }, null);
  }
  assert.equal(listen.expBlush, 1);
  assert.ok(listen.eyeSmile > 0.1);
});

test("linear RMS shapes syllable dynamics while spectral form independently rounds or spreads the lips", () => {
  const director = () => new Performance({ strength: 1, gestureInterval: 4, mouthGain: 5 }, () => 0.5);
  const sample = (p, rms, mouthForm, frames = 1) => {
    let result;
    for (let i = 0; i < frames; i++) {
      result = p.step(1 / 30, { turn: 1, playing: true, rms, mouthForm }, null);
    }
    return result;
  };
  const openings = [0.007, 0.012, 0.024, 0.055, 0.12, 0.28, 0.55, 0.95]
    .map(rms => sample(director(), rms, 0, 50).mouth);
  assert.equal(openings[0], 0);
  for (let i = 1; i < openings.length; i++) {
    assert.ok(openings[i] > openings[i - 1] + 0.02 && openings[i] < 1);
  }
  const p = director();
  const attack = sample(p, 0.18, 0).mouth;
  const sustained = sample(p, 0.18, 0, 50);
  const release = sample(p, 0, 0).mouth;
  assert.ok(attack < sustained.mouth && release < sustained.mouth);
  assert.ok(attack > sustained.mouth - release, "first frame attacks faster than it releases");
  assert.equal(sample(p, 0.003, 0, 50).mouth, 0);
  assert.equal(sustained.mouthForm, 0, "neutral spectra stay neutral over time");

  const spread = sample(director(), 0.18, 0.8, 50);
  const round = sample(director(), 0.18, -0.8, 50);
  assert.equal(spread.mouth, round.mouth);
  assert.ok(spread.mouthForm > 0.2 && round.mouthForm < -0.2);
  assert.ok(spread.mouthSmileL > 0 && spread.mouthSmileR > 0);
  assert.equal(spread.mouthFunnel, 0);
  assert.equal(round.mouthSmileL, 0);
  assert.ok(round.mouthFunnel > 0 && round.mouthPucker > 0);
  assert.ok(Math.abs(sample(director(), 0.18, null, 50).mouthForm) < 0.05);
});

test("avatar catalog maps physics torso axes and optional IDLE motion3", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "avatar-deepseek-fixture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "model");
  await mkdir(join(dir, "Animation"), { recursive: true });
  await writeFile(join(dir, "rig.moc3"), "moc");
  await writeFile(join(dir, "art.png"), "image");
  await writeFile(join(dir, "Animation", "IDLE.motion3.json"), "{}");
  await writeFile(
    join(dir, "a.model3.json"),
    JSON.stringify({
      FileReferences: { Moc: "rig.moc3", Textures: ["art.png"] },
      Groups: [
        { Name: "EyeBlink", Ids: ["leftEye", "rightEye"] },
        { Name: "LipSync", Ids: ["myForm", "rightEye", "otherLip", "myOpen"] },
      ],
    }),
  );
  await writeFile(join(dir, "a.vtube.json"), JSON.stringify({ ParameterSettings: [
    { Input: "MouthOpen", OutputLive2D: "myOpen" },
    { Input: "MouthSmile", OutputLive2D: "EyeSmile" },
    { Input: "MouthSmile", OutputLive2D: "myForm" },
  ] }));
  const service = avatarService({
    modelFile: join(dir, "a.model3.json"),
  });
  const info = await service.info();
  assert.equal(info.axes.posX, "PositionX");
  assert.equal(info.axes.lean, "LeanInput");
  assert.equal(info.axes.mouth, "myOpen");
  assert.equal(info.axes.smile, "myForm");
  assert.ok(Number.isInteger(info.idleMotion));
});
test("asset handles are revision-bound and follow only referenced files within the chosen model", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "avatar-fixture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "model");
  await mkdir(dir);
  const modelFile = join(dir, "a.model3.json");
  const outside = join(root, "outside.png");
  await writeFile(outside, "private");
  await writeFile(join(dir, "rig.moc3"), "moc");
  await writeFile(join(dir, "art.png"), "image");
  const manifest = (name) =>
    JSON.stringify({ FileReferences: { Moc: "rig.moc3", Textures: [name] } });
  await writeFile(modelFile, manifest("art.png"));
  const cfg = { modelFile };
  const service = avatarService(cfg);
  const info = await service.info();
  assert.equal(info.count, 2);
  assert.equal(info.style.textureLimit, 4096);
  for (const textureLimit of [512, 8192])
    assert.equal((await avatarService({ ...cfg, textureLimit }).info()).style.textureLimit, textureLimit);
  for (const textureLimit of [511, 8193])
    await assert.rejects(avatarService({ ...cfg, textureLimit }).info(), /textureLimit/);
  assert.equal(
    await (await service.file(String(info.moc), info.revision)).text(),
    "moc",
  );
  await assert.rejects(service.file("../outside.png", info.revision));
  await assert.rejects(service.file("0", "old"));
  await writeFile(modelFile, manifest("escape.png"));
  await symlink(outside, join(dir, "escape.png"));
  await assert.rejects(avatarService(cfg).info(), /超出/);
});
test("Mochi2D requests only WebGL2 with the desktop and mobile framebuffer budgets", () => {
  for (const mobile of [true, false]) {
    const gl = {}, calls = [];
    const canvas = { getContext(type, options) {
      calls.push({ type, options });
      return gl;
    } };
    assert.equal(createAvatarContext(canvas, mobile), gl);
    assert.deepEqual(calls, [{ type: "webgl2", options: {
      alpha: true, premultipliedAlpha: true, antialias: !mobile,
      depth: false, stencil: false, preserveDrawingBuffer: false,
      powerPreference: mobile ? "default" : "low-power",
    } }]);
  }
  for (const unavailable of [() => null, () => { throw new TypeError("unsupported"); }]) {
    const types = [];
    assert.throws(() => createAvatarContext({ getContext(type) {
      types.push(type);
      return unavailable();
    } }, true), /Mochi2D.*WebGL 2/);
    assert.deepEqual(types, ["webgl2"]);
  }
});

test("private SSH endpoint resolves only from owner configuration", () => {
  const settings = {
    connections: {
      "voice-tts": { endpointRef: "speech" },
      "voice-asr": { baseUrl: "http://localhost" },
    },
    endpoints: { speech: { ssh: { host: "speech-host", port: 8099 } } },
  };
  const c = resolveSettings(settings, "workspace", true);
  assert.equal(c.tts.ssh.port, 8099);
  assert.equal(c.tts.url, "http://localhost/v1/audio/speech");
  settings.endpoints.speech.ssh.host = "-oProxyCommand=anything";
  assert.throws(() => resolveSettings(settings, "workspace", true));
});

test("expressions discovery from vtube hotkeys keeps asset count and omits default screen credit", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "avatar-exp-fixture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "model");
  await mkdir(join(dir, "Exp3"), { recursive: true });
  await writeFile(join(dir, "rig.moc3"), "moc");
  await writeFile(join(dir, "art.png"), "image");
  await writeFile(
    join(dir, "大肥鱼.model3.json"),
    JSON.stringify({ FileReferences: { Moc: "rig.moc3", Textures: ["art.png"] } }),
  );
  await writeFile(
    join(dir, "大肥鱼.vtube.json"),
    JSON.stringify({
      Hotkeys: [
        { Name: "", Action: "ToggleExpression", File: "脸红.exp3.json" },
        { Name: "", Action: "ToggleExpression", File: "体型1.exp3.json" },
        { Name: "", Action: "ToggleExpression", File: "移除所有按键.exp3.json" },
        { Name: "", Action: "ToggleExpression", File: "竖食指开.exp3.json" },
      ],
    }),
  );
  await writeFile(
    join(dir, "Exp3", "脸红.exp3.json"),
    JSON.stringify({ FadeInTime: 0.3, FadeOutTime: 0.3, Parameters: [{ Id: "key7", Value: 1, Blend: "Add" }] }),
  );
  await writeFile(
    join(dir, "Exp3", "体型1.exp3.json"),
    JSON.stringify({ FadeInTime: 0.2, FadeOutTime: 0.2, Parameters: [{ Id: "Clothes2", Value: 1, Blend: "Add" }] }),
  );
  await writeFile(join(dir, "Exp3", "移除所有按键.exp3.json"), JSON.stringify({ Parameters: [] }));
  await writeFile(
    join(dir, "Exp3", "竖食指开.exp3.json"),
    JSON.stringify({ Parameters: [{ Id: "Movement1", Value: 1, Blend: "Add" }] }),
  );

  const info = await avatarService({
    modelFile: join(dir, "大肥鱼.model3.json"),
  }).info();

  assert.equal(info.count, 2);
  assert.equal(info.credit, "");
  assert.equal(info.expressions.length, 2);
  const blush = info.expressions.find((e) => e.id === "脸红");
  const body1 = info.expressions.find((e) => e.id === "体型1");
  assert.equal(blush.category, "expression");
  assert.equal(body1.category, "outfit");
  assert.equal(body1.group, "bodyType");
});

test("manual expressions, head-pat / 4-tap dizzy reactions, and manual gesture triggers", () => {
  const expressions = [
    { id: "脸红", category: "expression", group: null, fadeIn: 0.2, fadeOut: 0.2, params: [{ id: "key7", value: 1, blend: "Add" }] },
    { id: "＞＜", category: "expression", group: "eyeOverride", fadeIn: 0.2, fadeOut: 0.2, params: [{ id: "key5", value: 1, blend: "Add" }] },
    { id: "圈圈眼", category: "expression", group: "eyeOverride", fadeIn: 0.2, fadeOut: 0.2, params: [{ id: "key3", value: 1, blend: "Add" }] },
    { id: "黑框眼镜", category: "outfit", group: "glasses", fadeIn: 0.2, fadeOut: 0.2, params: [{ id: "key11", value: 1, blend: "Add" }] },
  ];
  const director = new Performance({ mouthGain: 5, gestureInterval: 4, strength: 1 }, () => 0.4, expressions);
  // Prime lastTapId
  director.step(0.05, { turn: "t/1", playing: false, listening: false, tapId: 0 }, null);
  // Head pat triggers ＞＜ and 脸红 plus manual outfit
  let headRes;
  for (let i = 0; i < 6; i++) {
    headRes = director.step(0.05, { turn: "t/1", playing: false, listening: false, tapId: 1, tapZone: "head", tapBurst: false, activeExpressions: ["黑框眼镜"], autoExp: true }, null);
  }
  assert.ok(headRes.expParams.key11?.add > 0.7);
  assert.ok(headRes.expParams.key5?.add > 0.5);
  assert.ok(headRes.expParams.key7?.add > 0.5);

  // 4-tap burst triggers 圈圈眼 and manual gesture fires while idle
  let burstRes = director.step(0.05, {
    turn: "t/1",
    playing: false,
    listening: false,
    tapId: 2,
    tapZone: "body",
    tapBurst: true,
    activeExpressions: [],
    autoExp: true,
    manualGesture: { name: "playful", seq: 1 },
  }, null);
  assert.deepEqual(burstRes.poses, ["playful"]);
  for (let i = 0; i < 6; i++) {
    burstRes = director.step(0.05, { turn: "t/1", playing: false, listening: false, tapId: 2, tapZone: "body", tapBurst: true, autoExp: true }, null);
  }
  assert.ok(burstRes.expParams.key3?.add > 0.5);
});

test("single-clip motion3 auto-discovery and procedural actions / gazeMode / vigor", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "avatar-clip-fixture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "model");
  await mkdir(join(dir, "Animation"), { recursive: true });
  await writeFile(join(dir, "rig.moc3"), "moc");
  await writeFile(join(dir, "art.png"), "image");
  await writeFile(join(dir, "Animation", "IDLE.motion3.json"), "{}");
  await writeFile(join(dir, "Animation", "special_wave.motion3.json"), "{}");
  await writeFile(
    join(dir, "m.model3.json"),
    JSON.stringify({ FileReferences: { Moc: "rig.moc3", Textures: ["art.png"] } }),
  );
  const info = await avatarService({
    modelFile: join(dir, "m.model3.json"),
  }).info();
  assert.deepEqual(info.gestures.special_wave?.length, 1);
  assert.ok(info.gestureMeta.some((g) => g.id === "special_wave" && g.kind === "clip"));

  // Procedural actions (nod / shake / tilt / lean_in) + gazeMode + vigor
  const pCamera = new Performance({ mouthGain: 5, gestureInterval: 5, strength: 1 }, () => 0.5);
  let camFrame;
  for (let i = 0; i < 12; i++) {
    camFrame = pCamera.step(0.05, { turn: "g/1", playing: false, listening: false, gazeMode: "camera", vigor: "normal" }, { x: 1, y: -1 });
  }
  assert.ok(Math.abs(camFrame.gazeX) < 0.05, "camera gaze mode should ignore off-center pointer");

  const pCalm = new Performance({ mouthGain: 5, gestureInterval: 5, strength: 1 }, () => 0.5);
  const pLively = new Performance({ mouthGain: 5, gestureInterval: 5, strength: 1 }, () => 0.5);
  let calmF, livelyF;
  for (let i = 0; i < 8; i++) {
    calmF = pCalm.step(0.05, { turn: "v/1", playing: false, listening: false, gazeMode: "camera", vigor: "calm", actions: [{ name: "tilt", seq: 1 }] }, null);
    livelyF = pLively.step(0.05, { turn: "v/1", playing: false, listening: false, gazeMode: "camera", vigor: "lively", actions: [{ name: "tilt", seq: 1 }] }, null);
  }
  assert.ok(Math.abs(livelyF.headZ) > Math.abs(calmF.headZ) * 2, "lively vigor should amplify procedural tilt over calm");

  const pLean = new Performance({ mouthGain: 5, gestureInterval: 5, strength: 1 }, () => 0.5);
  let leanF;
  for (let i = 0; i < 10; i++) {
    leanF = pLean.step(0.05, { turn: "l/1", playing: false, listening: false, gazeMode: "camera", actions: [{ name: "lean_in", seq: 1 }] }, null);
  }
  assert.ok(leanF.lean < -0.25, "lean_in procedural action should drive negative lean");
});

test("the Worker clock releases each temporary action once and never releases pinned hands", () => {
  const ends = [];
  const director = new Performance({ strength: 1, gestureInterval: 5 }, () => 0.5, [], seq => ends.push(seq));
  const state = { poses: ["raise"], actions: [{ name: "shake", seq: 1 }, { name: "lean_in", seq: 2 }],
    manualGesture: { name: "point", kind: "pair", seq: 3 } };
  for (let i = 0; i < 20; i++) {
    const f = director.step(0.05, state);
    assert.deepEqual(f.poses, ["raise", "point"]);
    if (i === 12) {
      assert.ok(Math.abs(f.headX) > 0.1);
      assert.ok(f.lean < -0.2);
    }
  }
  assert.deepEqual(ends, []);
  for (let i = 0; i < 80; i++) director.step(0.05, state);
  assert.deepEqual(ends, [1, 2, 3]);
  for (const phase of [{ listening: true }, { playing: true, rms: 0.2 }, { blocked: true }, {}]) {
    for (let i = 0; i < 60; i++) {
      const f = director.step(0.05, { ...phase, turn: phase, poses: ["raise", "point"] });
      assert.deepEqual(f.poses, ["raise", "point"]);
    }
  }
  const playing = director.step(0.05, { ...state, manualGesture: { name: "dance", kind: "clip", seq: 4 } });
  assert.deepEqual(playing.poses, []);
  assert.equal(playing.clip.seq, 4);
  assert.deepEqual(director.step(0.05, { poses: ["raise"] }).poses, ["raise"]);
  assert.deepEqual(director.step(0.05, { playing: true, rms: 0.4 }).poses, [], "no immediate auto-retrigger");
});

test("manual expressions suppress conflicting reactions, independent multipliers and adds still compose", () => {
  const exp = (id, param, props = {}, value = 1, blend = "Add") => ({
    id, ...props, params: [{ id: param, value, blend }], fadeIn: 0.1, fadeOut: 0.1,
  });
  const director = new Performance({ strength: 1 }, () => 0.5, [
    exp("流泪", "tears", { excludes: ["圈圈眼"] }),
    exp("圈圈眼", "spiral", { group: "eyeOverride", excludes: ["流泪"] }),
    exp("心", "heart", { group: "eyeOverride" }),
    exp("脸红", "blush"), exp("scale", "x", {}, 0.5, "Multiply"),
    exp("scale2", "x", {}, 0.4, "Multiply"), exp("inc", "x"), exp("dec", "x", {}, -0.2),
    exp("a", "y", {}, 1, "Overwrite"), exp("b", "y", {}, 0, "Overwrite"),
  ]);
  director.step(0.05, { tapId: 0 });
  const activeExpressions = ["流泪", "scale", "scale2", "inc", "dec", "b"];
  let params;
  for (let i = 0; i < 14; i++) {
    params = director.step(0.05, { tapId: 1, tapBurst: true, mood: "happy", activeExpressions }).expParams;
  }
  assert.ok(!params.spiral && params.tears && params.blush);
  assert.equal(params.x.multiply, 0.2);
  assert.equal(params.x.add, 0.8);
  const switched = director.step(0.05, { activeExpressions: ["心", "a"] }).expParams;
  assert.ok(!switched.spiral && switched.heart);
  assert.ok(switched.y.overwrite > 0.5 && switched.y.overwrite < 1, "crossfade independent of file order");
});
