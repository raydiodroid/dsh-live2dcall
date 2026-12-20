import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import test from "node:test";
import { clientLoader } from "./helpers/client-loader.mjs";
import { defaultAudio } from "../src/host/audio-settings.mjs";

const config = { inputId: "microphone", outputId: "headset", micGain: 1.5, volume: 0.4,
  echoCancellation: true, autoGainControl: false, noiseSuppression: false,
  detector: { threshold: 0.026, silenceMs: 2000, bargeInConfirmMs: 350, maxUtteranceMs: 45000 } };

test("device settings whitelist sane values, follow unset Host fields and cannot lift its hard limit", () => {
  const storage = new Map();
  const api = clientLoader({ localStorage: {
    getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v),
  } })("./audio-preferences.cjs");
  const invalid = api.preferences({ micGain: -1, volume: 300, inputId: 1, detector: { threshold: ".4", chunkMs: 10 } });
  assert.equal(invalid.micGain, 1);
  assert.equal(invalid.volume, 1);
  assert.equal(invalid.inputId, "");
  assert.equal(Object.keys(invalid.detector).length, 0);
  assert.equal(api.saveAudio({ ...config, anySecret: "do-not-store", detector: { ...config.detector, extra: "do-not-store" } }), true);
  assert.doesNotMatch([...storage.values()][0], /do-not-store/);
  const prefs = api.readAudio();
  assert.equal(prefs.autoGainControl, false);
  const active = api.effectiveAudio({ ...defaultAudio, preRollMs: 200, chunkMs: 600 }, prefs);
  assert.equal(active.maxUtteranceMs, 30000);
  assert.equal(active.preRollMs, 200);
  assert.equal(active.chunkMs, 600);
  assert.equal(active.bargeInConfirmMs, 350);
  assert.equal(defaultAudio.bargeInConfirmMs, 240);
  prefs.detector.threshold = 0;
  assert.equal(api.readAudio().detector.threshold, 0.026);
  api.saveAudio({});
  assert.equal(api.readAudio().inputId, "");
});

test("a restricted webview uses a disclosed session fallback without sharing it across new pages", () => {
  const globals = { localStorage: {
    getItem() { throw new Error("read denied"); }, setItem() { throw new Error("write denied"); },
  } };
  const api = clientLoader(globals)("./audio-preferences.cjs");
  assert.equal(api.saveAudio(config), false);
  assert.equal(api.readAudio().outputId, "headset");
  assert.equal(clientLoader(globals)("./audio-preferences.cjs").readAudio().outputId, "");
});

function webFixture({ denyOutput = false, denyInput = false } = {}) {
  const media = new EventTarget();
  const log = { stops: 0, closes: 0, devices: [{ kind: "audiooutput", deviceId: "headset" }] };
  const track = { stop() { log.stops++; } };
  media.getUserMedia = async constraints => {
    log.constraints = structuredClone(constraints);
    if (denyInput) throw new DOMException("missing", "OverconstrainedError");
    return { getAudioTracks: () => [track], getTracks: () => [track] };
  };
  media.enumerateDevices = async () => log.devices;
  class Node {
    connect() {}
    disconnect() {}
    port = { close() {} };
    gain = { value: 1 };
  }
  class AudioContext {
    sampleRate = 48000;
    audioWorklet = { async addModule() {} };
    createGain() { return new Node(); }
    createMediaStreamSource() { return new Node(); }
    async setSinkId(id) {
      if (denyOutput) throw new Error("missing");
      log.sink = id;
    }
    async close() { log.closes++; }
  }
  const { AudioDevice } = clientLoader({
    AudioContext, AudioWorkletNode: Node, URL, Blob, navigator: { mediaDevices: media },
  })("./audio.cjs");
  const device = new AudioDevice(undefined, config);
  return { device, log, media, signal: new AbortController().signal };
}

test("web calls route the selected microphone and speaker, apply gain, restore volume and detect removal", async () => {
  const { device, log, media, signal } = webFixture();
  await device.prepare(signal);
  assert.deepEqual(log.constraints, { audio: { channelCount: 1, deviceId: { exact: "microphone" },
    echoCancellation: true, noiseSuppression: false, autoGainControl: false }, video: false });
  assert.equal(log.sink, "headset");
  const losses = [];
  device.listen(defaultAudio, { duck() {} }, message => losses.push(message), "ptt");
  device.capture.port.onmessage({data: new Float32Array([0.5, 0.5])});
  assert.equal(device.micLevel, 0.75);
  device.capture.port.onmessage({data: new Float32Array([-0.9, 0.9])});
  assert.equal(device.micLevel, 1);
  assert.equal(device.output.gain.value, 0.4);
  device.duck(true);
  assert.ok(Math.abs(device.output.gain.value - 0.06) < 1e-9);
  assert.equal(device.playbackState, "blocked");
  device.duck(false);
  assert.equal(device.output.gain.value, 0.4);
  media.dispatchEvent(new Event("devicechange"));
  await tick();
  assert.equal(losses.length, 0);
  log.devices = [];
  media.dispatchEvent(new Event("devicechange"));
  await tick();
  assert.match(losses[0], /输出设备已断开/);
  device.close();
  assert.equal(getEventListeners(media, "devicechange").length, 0);
  assert.equal(log.stops, 1);
  assert.equal(log.closes, 1);
});

test("a missing device cannot quietly substitute the default or leave a track running", async () => {
  const out = webFixture({denyOutput: true});
  await assert.rejects(out.device.prepare(out.signal), /所选输出设备/);
  assert.equal(out.log.stops, 1);
  assert.equal(out.log.closes, 1);
  const input = webFixture({denyInput: true});
  await assert.rejects(input.device.prepare(input.signal), /麦克风/);
  input.device.close();
  assert.equal(input.log.sink, undefined);
  const capture = webFixture({denyOutput: true});
  await capture.device.prepare(capture.signal, {inputOnly: true});
  assert.equal(capture.log.sink, undefined);
  capture.device.close();
});

test("native input and output apply the same gain and volume across PCM byte boundaries", async () => {
  let mic;
  const chunks = [];
  const { AudioDevice } = clientLoader({
    btoa, __LIVE2DCALL_NATIVE_AUDIO__: {
      start() {}, stop() {}, onMicFrame(cb) { mic = cb; },
      playPcmChunk(data) { chunks.push(Buffer.from(data, "base64")); return true; },
    },
  })("./audio.cjs");
  const signal = new AbortController().signal;
  const device = new AudioDevice(undefined, config);
  await device.prepare(signal);
  device.listen(defaultAudio, { duck() {} }, () => {}, "ptt");
  mic(new Float32Array([0.5]));
  assert.equal(device.micLevel, 0.75);
  const bytes = Buffer.alloc(4);
  bytes.writeInt16LE(10000);
  bytes.writeInt16LE(-10000, 2);
  await device.play(new ReadableStream({start(c) {
    c.enqueue(bytes.subarray(0, 1)); c.enqueue(bytes.subarray(1)); c.close();
  }}), 24000, signal, "one");
  const scaled = Buffer.concat(chunks);
  assert.deepEqual([scaled.readInt16LE(), scaled.readInt16LE(2)], [4000, -4000]);
  assert.equal(bytes.readInt16LE(), 10000);
  device.close();
});

test("the device list opens no permission prompt until requested and never retains a granted stream", async () => {
  const { listDevices } = clientLoader({})("./audio-preview.cjs");
  let prompts = 0, stops = 0;
  const stream = { getTracks: () => [{ stop() { stops++; } }] };
  const media = {
    async getUserMedia(opts) { assert.equal(opts.video, false); prompts++; return stream; },
    async enumerateDevices() {
      return [{deviceId: "one", kind: "audioinput"}, {deviceId: "", kind: "audiooutput"}, {deviceId: "cam", kind: "videoinput"}];
    },
  };
  const signal = new AbortController().signal;
  assert.equal((await listDevices(media, signal)).length, 1);
  assert.equal(prompts, 0);
  await listDevices(media, signal, true);
  assert.equal(prompts, 1);
  assert.equal(stops, 1);
  media.enumerateDevices = async () => { throw new DOMException("", "NotAllowedError"); };
  await assert.rejects(listDevices(media, signal, true), /允许麦克风/);
  assert.equal(stops, 2);
  const late = Promise.withResolvers();
  media.getUserMedia = () => late.promise;
  const ac = new AbortController();
  const pending = listDevices(media, ac.signal, true);
  ac.abort();
  await assert.rejects(pending, { name: "AbortError" });
  late.resolve(stream);
  await tick();
  assert.equal(stops, 3);
});

test("the two-note speaker test is local, mono, brief and fades both ends", () => {
  const { testTone } = clientLoader({})("./audio-preview.cjs");
  const { bytes, rate } = testTone();
  const audio = new Int16Array(bytes);
  assert.equal(audio.length / rate, 0.8);
  assert.ok(Math.max(...audio) < 5000 && Math.max(...audio) > 2000);
  for (const index of [0, audio.length / 2 - 1, audio.length / 2, audio.length - 1]) assert.equal(audio[index], 0);
});
