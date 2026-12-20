import assert from "node:assert/strict";
import test from "node:test";
import { CameraDevice } from "../src/client/camera.cjs";

const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0);
const photo = { jpegBase64: Buffer.from(jpeg).toString("base64"), width: 320, height: 240 };

function globals(t, overrides) {
  for (const [name, value] of Object.entries(overrides)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, name, old);
      else delete globalThis[name];
    });
  }
}

function container() {
  return { child: null, appendChild(node) { this.child = node; node.parent = this; } };
}

function previewNode() {
  return {
    remove() { if (this.parent) this.parent.child = null; },
    removeAttribute(name) { delete this[name]; },
  };
}

test("native capture and switch use native signals and update the mounted preview", async (t) => {
  const actions = [];
  let preview, facing;
  const native = {
    start(f, signal) { actions.push("start"); facing = f; assert.ok(!signal.aborted); },
    switchFacing(f) { actions.push("switch"); facing = f; },
    stop() { actions.push("stop"); },
    onPreviewFrame(fn) { preview = fn; return () => actions.push("unsubscribe"); },
    captureFrame(edge, quality, signal) {
      assert.ok(!signal.aborted);
      assert.equal(edge, 896);
      assert.equal(quality, 0.78);
      return { ...photo, facing };
    },
  };
  globals(t, {
    window: { __LIVE2DCALL_NATIVE_CAMERA__: native },
    document: { createElement(tag) { assert.equal(tag, "img"); return previewNode(); } },
  });
  const device = new CameraDevice();
  const holder = container();
  device.setPreview(holder);
  const first = new AbortController();
  await device.start("user", first.signal);
  preview(photo);
  assert.equal(holder.child.src, "data:image/jpeg;base64," + photo.jpegBase64);
  const frame = await device.captureFrame();
  assert.equal(frame.facing, "user");
  assert.deepEqual(new Uint8Array(frame.data), jpeg);
  device.setPreview(null);
  assert.equal(holder.child, null);
  device.setPreview(holder);
  assert.equal(holder.child.src, "data:image/jpeg;base64," + photo.jpegBase64);
  first.abort();
  await device.switchFacing("environment", new AbortController().signal);
  assert.equal((await device.captureFrame()).facing, "environment");
  await device.stop();
  preview(photo);
  assert.equal(holder.child, null);
  await assert.rejects(device.captureFrame(), /尚未就绪/);
  assert.deepEqual(actions, ["start", "unsubscribe", "switch", "unsubscribe", "stop"]);
});

test("native capture interrupted by close ignores late frames and a subsequent caller waits for release", async (t) => {
  const capture = Promise.withResolvers(), release = Promise.withResolvers();
  let starts = 0, stops = 0;
  globals(t, {
    window: { __LIVE2DCALL_NATIVE_CAMERA__: {
      start() { starts++; },
      switchFacing() {},
      stop() { stops++; return release.promise; },
      captureFrame() { return capture.promise; },
    } },
  });
  const first = new CameraDevice();
  await first.start();
  const pending = first.captureFrame();
  const closing = first.stop();
  const second = new CameraDevice();
  const next = second.start();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(starts, 1);
  capture.resolve({ ...photo, facing: "environment" });
  release.resolve();
  await Promise.all([closing, next]);
  assert.equal(starts, 2);
  assert.equal(first.facing, "user");
  await second.stop();
  assert.equal(stops, 2);
});

test("a late native permission grant is released before a second call can open the shared bridge", async (t) => {
  const permission = Promise.withResolvers(), actions = [];
  globals(t, {
    window: { __LIVE2DCALL_NATIVE_CAMERA__: {
      start(facing) {
        actions.push("start " + facing);
        if (facing === "user") return permission.promise;
      },
      switchFacing() {},
      stop() { actions.push("stop"); },
      captureFrame() {},
    } },
  });
  const first = new CameraDevice(), second = new CameraDevice();
  const opening = first.start("user");
  const closing = first.stop();
  const retry = second.start("environment");
  await assert.rejects(opening, { name: "AbortError" });
  assert.deepEqual(actions, ["start user", "stop"]);
  permission.resolve();
  await Promise.all([closing, retry]);
  assert.deepEqual(actions, ["start user", "stop", "stop", "start environment"]);
  await second.stop();
});

test("browser capture scales portrait frames, keeps recording while collapsed and releases tracks on switch and close", async (t) => {
  const streams = [], draws = [], videos = [];
  const mediaDevices = {
    async getUserMedia({ video, audio }) {
      assert.deepEqual(video.width, { ideal: 960 });
      assert.deepEqual(video.height, { ideal: 720 });
      assert.equal(audio, false);
      const track = Object.assign(new EventTarget(), {
        stopped: false,
        stop() { this.stopped = true; },
        getSettings: () => ({ facingMode: video.facingMode }),
      });
      const stream = { track, getTracks: () => [track], getVideoTracks: () => [track] };
      streams.push(stream);
      return stream;
    },
  };
  globals(t, {
    navigator: { mediaDevices },
    document: {
      createElement(tag) {
        if (tag === "video") {
          const video = {
            ...previewNode(), readyState: 2, videoWidth: 720, videoHeight: 1280,
            async play() { this.playing = true; }, pause() { this.playing = false; },
          };
          videos.push(video);
          return video;
        }
        assert.equal(tag, "canvas");
        return {
          getContext() { return { drawImage: (...args) => draws.push(args) }; },
          toBlob(done, type, quality) {
            assert.equal(type, "image/jpeg");
            assert.equal(quality, 0.78);
            done(new Blob([jpeg], { type }));
          },
        };
      },
    },
  });
  let disconnected = 0;
  const device = new CameraDevice(() => disconnected++), holder = container();
  await device.start("user");
  device.setPreview(holder);
  assert.ok(holder.child.muted && holder.child.playsInline);
  device.setPreview(null);
  assert.ok(videos[0].playing);
  const frame = await device.captureFrame();
  assert.deepEqual(draws[0], [videos[0], 0, 0, 504, 896]);
  assert.deepEqual([frame.width, frame.height, frame.facing], [504, 896, "user"]);
  assert.deepEqual(new Uint8Array(frame.data), jpeg);
  streams[0].track.muted = true;
  await assert.rejects(device.captureFrame(), /尚无可用画面/);
  await device.switchFacing("environment");
  assert.equal(streams[0].track.stopped, true);
  assert.equal((await device.captureFrame()).facing, "environment");
  streams[0].track.dispatchEvent(new Event("ended"));
  assert.equal(disconnected, 0);
  streams[1].track.dispatchEvent(new Event("ended"));
  assert.equal(disconnected, 1);
  await assert.rejects(device.captureFrame(), /尚未就绪/);
  await device.stop(); // idempotent after unplug
  assert.ok(streams.every((stream) => stream.track.stopped));
  assert.ok(videos.every((video) => !video.playing && !video.srcObject));
});

test("cancelled browser permission prompt rejects immediately and releases a stream granted later", async (t) => {
  const permission = Promise.withResolvers();
  globals(t, { navigator: { mediaDevices: { getUserMedia: () => permission.promise } } });
  const device = new CameraDevice(), gate = new AbortController();
  const opened = device.start("user", gate.signal);
  gate.abort();
  await assert.rejects(opened, { name: "AbortError" });
  let stopped = false;
  permission.resolve({ getTracks: () => [{ stop() { stopped = true; } }] });
  await permission.promise;
  assert.equal(stopped, true);
  await assert.rejects(device.captureFrame(), /尚未就绪/);
});

for (const name of ["OverconstrainedError", "ConstraintNotSatisfiedError"]) {
  test(`browser retries ${name} with unconstrained video`, async (t) => {
    const requests = [];
    let stopped = false;
    const track = { stop() { stopped = true; }, getSettings: () => ({ facingMode: "user" }) };
    globals(t, {
      navigator: { mediaDevices: { async getUserMedia(request) {
        requests.push(request);
        if (requests.length === 1) throw new DOMException("unsupported constraints", name);
        return { getTracks: () => [track], getVideoTracks: () => [track] };
      } } },
      document: { createElement: () => ({ async play() {}, pause() {} }) },
    });
    const device = new CameraDevice();
    await device.start("environment");
    assert.deepEqual(requests, [
      { video: { facingMode: "environment", width: { ideal: 960 }, height: { ideal: 720 } }, audio: false },
      { video: true, audio: false },
    ]);
    assert.equal(device.facing, "user");
    await device.stop();
    assert.equal(stopped, true);
  });
}

test("cancelling the initial browser request prevents a late constraint failure from opening another prompt", async (t) => {
  const first = Promise.withResolvers();
  let attempts = 0;
  globals(t, { navigator: { mediaDevices: { getUserMedia() { attempts++; return first.promise; } } } });
  const gate = new AbortController();
  const opened = new CameraDevice().start("user", gate.signal);
  gate.abort();
  first.reject(new DOMException("constraints", "OverconstrainedError"));
  await assert.rejects(opened, { name: "AbortError" });
  assert.equal(attempts, 1);
});

test("cancelling during unconstrained retry releases a late track", async (t) => {
  const requested = Promise.withResolvers(), permission = Promise.withResolvers();
  globals(t, { navigator: { mediaDevices: { getUserMedia({ video }) {
    if (video !== true) return Promise.reject(new DOMException("constraints", "OverconstrainedError"));
    requested.resolve();
    return permission.promise;
  } } } });
  const gate = new AbortController(), device = new CameraDevice();
  const opened = device.start("user", gate.signal);
  await requested.promise;
  gate.abort();
  await assert.rejects(opened, { name: "AbortError" });
  let stops = 0;
  permission.resolve({ getTracks: () => [{ stop() { stops++; } }] });
  await permission.promise;
  assert.equal(stops, 1);
  await assert.rejects(device.captureFrame(), /尚未就绪/);
});

const desktopDenied = "桌面客户端未获系统摄像头权限（macOS 宿主可能未签入摄像头权限，请改用浏览器打开 DSH Web 或在手机端使用）";
const browserDenied = "未授予摄像头权限，请在浏览器或系统隐私设置中允许访问摄像头";
for (const [userAgent, protocol, error, expected, fallback] of [
  ["Desktop Electron/30", "https:", new DOMException("blocked", "NotAllowedError"), desktopDenied, false],
  ["Desktop", "dsh-app:", new DOMException("blocked", "PermissionDeniedError"), desktopDenied, false],
  ["Browser", "https:", new DOMException("blocked", "NotAllowedError"), browserDenied, false],
  ["Browser", "https:", new Error("Capture failed: Permission denied by system"), browserDenied, true],
]) {
  test(`camera permission message for ${userAgent} on ${protocol} after ${error.message}`, async (t) => {
    let attempts = 0;
    globals(t, {
      location: { protocol },
      navigator: { userAgent, mediaDevices: { async getUserMedia() {
        attempts++;
        if (fallback && attempts === 1) throw new DOMException("constraints", "OverconstrainedError");
        throw error;
      } } },
    });
    await assert.rejects(new CameraDevice().start(), { message: expected });
    assert.equal(attempts, fallback ? 2 : 1);
  });
}

test("native onEnded cleans up session state and forwards reason once", async (t) => {
  let fireEnded = null;
  let unsubscribed = 0;
  let stops = 0;
  globals(t, {
    window: { __LIVE2DCALL_NATIVE_CAMERA__: {
      start() {},
      switchFacing() {},
      stop() { stops++; },
      captureFrame() { return { ...photo, facing: "user" }; },
      onEnded(fn) {
        fireEnded = fn;
        return () => { unsubscribed++; };
      },
    } },
  });
  const reasons = [];
  const device = new CameraDevice((reason) => reasons.push(reason));
  await device.start("user");
  fireEnded("应用进入后台，摄像头已关闭");
  fireEnded("stale");
  assert.deepEqual(reasons, ["应用进入后台，摄像头已关闭"]);
  assert.equal(unsubscribed, 1);
  assert.equal(stops, 0);
  await assert.rejects(device.captureFrame(), /尚未就绪/);
});
