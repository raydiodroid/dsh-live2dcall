import assert from "node:assert/strict";
import test from "node:test";
import { clientLoader } from "./helpers/client-loader.mjs";
import { initialDraft, formPayload, changeProtocol, destination } from "../src/client/voice-form.cjs";

const asr = {
  adapter: "openai-multipart-asr", model: "whisper-1", supportsModel: true,
  baseUrl: "http://localhost:7070/proxy/v1/audio/transcriptions/",
  via: "http", path: "/v1/audio/transcriptions", language: "", textField: "text",
  sampleRate: 16000, timeoutMs: 10000,
};

test("draft protocol changes keep proxy prefixes and manual paths and send only supported parameters", () => {
  const section = { choice: "", next: asr, choices: [{id:"@direct",connection:asr}], revision: "one" };
  const d = initialDraft(section);
  assert.equal(destination(d), "http://localhost:7070/proxy/v1/audio/transcriptions");
  const stream = { ...d, ...changeProtocol("asr", d, "paraformer-stream") };
  assert.equal(destination(stream), "http://localhost:7070/proxy/v1/audio/stream/chunk");
  assert.deepEqual(formPayload(section, "asr", stream), {
    role: "asr", choice: "", version: 2, revision: "one",
    fields: { baseUrl: "http://localhost:7070/proxy", path: "/v1/audio/stream/chunk",
      adapter: "paraformer-stream", sampleRate: 16000, timeoutMs: 10000 },
  });
  const custom = { ...stream, path: "/custom" };
  const wav = { ...custom, ...changeProtocol("asr", custom, "wav-body-asr") };
  const body = formPayload(section, "asr", wav);
  assert.equal(body.fields.path, "/custom");
  assert.equal(body.fields.textField, "text");
  assert.equal(body.fields.model, undefined);
  assert.equal(body.fields.language, undefined);
  assert.equal(formPayload(section, "asr", d).fields.language, "");
});

test("discard unused secrets and never duplicate a pasted credential in the destination preview", () => {
  const section = { choice: "@direct", next: { ...asr, authenticated: true }, choices: [{}] };
  const d = initialDraft(section);
  assert.equal(d.auth, "keep");
  assert.equal(d.secret, "");
  const draft = { ...d, secret: "test-only" };
  for (const auth of ["keep", "none"]) assert.equal(formPayload(section, "asr", { ...draft, auth }).secret, undefined);
  assert.equal(formPayload(section, "asr", { ...draft, auth: "replace" }).secret, "test-only");
  for (const baseUrl of ["https://user:secret@server", "http://localhost?key=hello", "http://localhost/%253fkey", "ftp://server"])
    assert.equal(destination({ ...d, baseUrl }), "");
  assert.equal(destination({ ...d, path: "//host" }), "");
});

function harness() {
  let mic, stopCalls = 0, finish, level;
  const bridge = {
    sampleRate: 16000, start() { this.sampleRate = 24000; }, stop() { stopCalls++; },
    onMicFrame(cb) { mic = cb; return () => { mic = null; }; },
  };
  const globals = { __LIVE2DCALL_NATIVE_AUDIO__: bridge, setTimeout, clearTimeout, btoa, DOMException };
  const api = clientLoader(globals)("./audio-preview.cjs");
  const ac = new AbortController();
  const start = () => api.recordSample(ac.signal, rms => { level = rms; }, cb => { finish = cb; });
  return { api, ac, bridge, start, push: s => mic(s), finish: () => finish(),
    read: () => ({ stopCalls, mic, level }) };
}

test("native local recordings bound samples, copy reusable frames and downsample only on explicit send", async () => {
  for (const stopEarly of [true, false]) {
    const h = harness();
    const sample = h.start();
    await new Promise(setImmediate);
    const frame = new Float32Array(24000).fill(0.25);
    h.push(frame);
    frame.fill(0);
    assert.equal(h.read().level, 0.25);
    if (stopEarly) h.finish();
    else for (let i = 0; i < 8; i++) h.push(frame);
    const clip = await sample;
    assert.equal(clip.seconds, stopEarly ? 1 : 6);
    assert.equal(clip.rate, 24000);
    assert.equal(clip.frames[0][0], 0.25);
    const wav = Buffer.from(h.api.waveSample(clip, 16000), "base64");
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.equal(wav.length, 44 + 16000 * 2 * clip.seconds);
    assert.equal(h.read().mic, null);
    assert.equal(h.read().stopCalls, 1);
  }
});

test("closing the settings page cancels a native mic prompt and releases a late start", async () => {
  const h = harness();
  let accept;
  h.bridge.start = () => new Promise(resolve => { accept = resolve; });
  const result = h.start();
  h.ac.abort();
  await assert.rejects(result, { name: "AbortError" });
  accept();
  await new Promise(setImmediate);
  assert.equal(h.read().stopCalls, 2);
  assert.equal(h.read().mic, undefined);
});

test("output preview starts without opening a microphone, respects volume and closes on abort or bad data", async () => {
  const seen = [];
  let source, gain, closed = 0, stopped = 0;
  class Context {
    async resume() { seen.push("resume"); }
    async setSinkId(id) { seen.push(id); }
    createBuffer(_, length, rate) {
      const track = new Float32Array(length);
      return { track, rate, getChannelData: () => track };
    }
    createGain() { return gain = { connect() {}, disconnect() {}, gain: {} }; }
    createBufferSource() {
      return source = { connect() {}, start() { seen.push("play"); }, stop() { stopped++; }, disconnect() {} };
    }
    async close() { closed++; }
  }
  const { playPreview } = clientLoader({ AudioContext: Context, setTimeout, clearTimeout, AbortController, AbortSignal })("./audio-preview.cjs");
  const ac = new AbortController();
  const request = playPreview(() => {
    seen.push("load");
    return { bytes: new Uint8Array([0, 64, 0, 128]).buffer, rate: 24000 };
  }, ac.signal, { volume: 0.7, outputId: "speaker" });
  await new Promise(setImmediate);
  assert.deepEqual(seen, ["resume", "speaker", "load", "play"]);
  assert.equal(gain.gain.value, 0.7);
  assert.deepEqual(Array.from(source.buffer.track), [0.5, -1]);
  ac.abort();
  await assert.rejects(request, { name: "AbortError" });
  assert.equal(stopped, 1);
  assert.equal(closed, 1);
  await assert.rejects(playPreview(() => ({ bytes: new ArrayBuffer(1), rate: 8000 }), new AbortController().signal), /音频格式/);
  assert.equal(closed, 2);
});

test("losing the selected headset cancels both a delayed preview request and an active sound", async () => {
  const media = new EventTarget();
  const listeners = new Set();
  const add = media.addEventListener.bind(media), remove = media.removeEventListener.bind(media);
  media.addEventListener = (type, fn) => { listeners.add(fn); add(type, fn); };
  media.removeEventListener = (type, fn) => { listeners.delete(fn); remove(type, fn); };
  media.enumerateDevices = async () => [];
  let stopped = 0, closed = 0, playing = 0;
  class Context {
    async resume() {}
    async setSinkId(id) { assert.equal(id, "headset"); }
    createBuffer(_, n) { return { getChannelData: () => new Float32Array(n) }; }
    createGain() { return { gain: {}, connect() {}, disconnect() {} }; }
    createBufferSource() {
      return { connect() {}, start() { playing++; }, stop() { stopped++; }, disconnect() {} };
    }
    async close() { closed++; }
  }
  const { playPreview } = clientLoader({
    AudioContext: Context, setTimeout, clearTimeout, AbortController, AbortSignal, navigator: { mediaDevices: media },
  })("./audio-preview.cjs");
  const parent = new AbortController();
  for (const delayed of [true, false]) {
    let requestSignal;
    const play = playPreview(signal => {
      requestSignal = signal;
      return delayed ? new Promise(() => {}) : { bytes: new ArrayBuffer(128), rate: 16000 };
    }, parent.signal, { outputId: "headset" });
    await new Promise(setImmediate);
    assert.equal(listeners.size, 1);
    const rejected = assert.rejects(play, /所选输出设备已断开/);
    media.dispatchEvent(new Event("devicechange"));
    await rejected;
    assert.equal(requestSignal.aborted, true);
    assert.equal(parent.signal.aborted, false);
    assert.equal(listeners.size, 0);
  }
  assert.deepEqual([closed, playing, stopped], [2, 1, 1]);
});

test("an outdated or closed headset query cannot interrupt a newer device selection", async () => {
  const media = new EventTarget();
  const { watchOutput } = clientLoader({navigator: {mediaDevices: media}})("./audio-preferences.cjs");
  let losses = 0;
  const old = Promise.withResolvers();
  media.enumerateDevices = () => old.promise;
  const off = watchOutput("headset", () => losses++);
  media.dispatchEvent(new Event("devicechange"));
  media.enumerateDevices = async () => [{kind:"audiooutput",deviceId:"headset"}];
  media.dispatchEvent(new Event("devicechange"));
  old.resolve([]);
  await new Promise(setImmediate);
  assert.equal(losses, 0);
  media.enumerateDevices = async () => [];
  media.dispatchEvent(new Event("devicechange"));
  off();
  await new Promise(setImmediate);
  assert.equal(losses, 0);
});
