import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { clientLoader } from "./helpers/client-loader.mjs";

function loadAudio(globals) {
  return clientLoader(globals)("./audio.cjs").AudioDevice;
}

test("Web Audio stops sending muted blocks and resumes with a fresh 20 ms frame", async () => {
  const track = { enabled: true };
  const frames = [];
  let processor;
  const node = () => ({ connect() {}, gain: {} });
  const AudioDevice = loadAudio({
    Blob,
    URL: { createObjectURL: blob => blob, revokeObjectURL() {} },
    navigator: { mediaDevices: { getUserMedia: async () => ({ getAudioTracks: () => [track] }) } },
    AudioContext: class {
      sampleRate = 48000;
      createGain = node;
      createMediaStreamSource = node;
      audioWorklet = {
        async addModule(blob) {
          runInNewContext(await blob.text(), {
            sampleRate: 48000,
            registerProcessor(name, Processor) {
              assert.equal(name, "dsh-phone-capture");
              processor = new Processor();
            },
            AudioWorkletProcessor: class {
              port = { postMessage: (data, transfer) => frames.push(structuredClone(data, { transfer })) };
            },
          });
        },
      };
    },
    AudioWorkletNode: class {
      port = { postMessage: data => processor.port.onmessage({ data }) };
      connect() {}
    },
  });
  const device = new AudioDevice();
  await device.prepare(new AbortController().signal);
  device.listen({}, { duck() {} }, () => {}, "ptt");
  const push = (count, value) => {
    const inputs = [[new Float32Array(128).fill(value)]];
    for (let i = 0; i < count; i++) assert.equal(processor.process(inputs), true);
  };
  push(12, 0.5); // One complete block plus 576 samples waiting in the worklet.
  assert.equal(frames.length, 1, "PTT standby still receives pre-roll");
  device.mute(true);
  assert.equal(track.enabled, false);
  device.capture.port.onmessage({ data: frames[0] });
  assert.equal(device.micLevel, 0, "ignore a block already in transit at mute");
  push(3750, 0); // 10 seconds of disabled-track silence at 48 kHz.
  assert.equal(frames.length, 1);
  device.mute(false);
  assert.equal(track.enabled, true);
  push(7, 0.25);
  assert.equal(frames.length, 1);
  push(1, 0.25);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[1], new Float32Array(960).fill(0.25));
  device.capture.port.onmessage({ data: frames[1] });
  assert.equal(device.micLevel, 0.25);
});

test("native mute stays on the native audio bridge", () => {
  const calls = [];
  const AudioDevice = loadAudio({
    __LIVE2DCALL_NATIVE_AUDIO__: { start() {}, setMuted: value => calls.push(value) },
  });
  const device = new AudioDevice();
  device.capture = { port: { postMessage: () => assert.fail("unexpected Web Audio message") } };
  device.mute(true);
  device.mute(false);
  assert.deepEqual(calls, [true, false]);
});

for (const backend of ["native", "web"]) {
  test("PCM pairs across empty and odd chunks, truncated output and pending cancellation on " + backend, async t => {
    const pcm = [];
    const AudioDevice = loadAudio({
      btoa,
      __LIVE2DCALL_NATIVE_AUDIO__: backend === "native" && {
        start() {}, stop() {},
        async playPcmChunk(encoded) {
          const bytes = Buffer.from(encoded, "base64");
          assert.equal(bytes.length % 2, 0);
          pcm.push(...new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2));
        },
      },
      AudioContext: class {
        currentTime = 0;
        createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
        createBuffer(_, count, rate) {
          const samples = new Float32Array(count);
          return { duration: count / rate, getChannelData: () => samples };
        }
        createBufferSource() {
          return {
            connect() {}, stop() {}, disconnect() {},
            start() { pcm.push(...this.buffer.getChannelData(0).map(n => n * 32768)); },
          };
        }
        async close() {}
      },
    });
    const device = new AudioDevice();
    t.after(() => device.close());
    const gate = new AbortController();
    if (backend === "native") await device.prepare(gate.signal);
    const play = stream => device.play(stream, 16000, gate.signal, 1);
    const chunks = new ReadableStream({
      start(writer) {
        for (const data of [[1], [], [0, 2], [0], [0, 128], [255], [127]])
          writer.enqueue(Uint8Array.from(data));
        writer.close();
      },
    });
    await play(chunks);
    assert.deepEqual(pcm, [1, 2, -32768, 32767]);
    assert.equal(chunks.locked, false);

    const truncated = new Response(Uint8Array.of(65)).body;
    await assert.rejects(play(truncated), /PCM 音频不完整/);
    assert.equal(truncated.locked, false);
    let cancellations = 0;
    const pending = new ReadableStream({
      start(writer) { writer.enqueue(Uint8Array.of(9)); },
      cancel() { cancellations++; },
    });
    const reading = play(pending);
    await new Promise(setImmediate);
    gate.abort();
    await reading;
    assert.equal(cancellations, 1);
    assert.equal(pending.locked, false);
    assert.deepEqual(pcm, [1, 2, -32768, 32767]);
  });
}

test("native audio prepare cancels while awaiting a hung close and avoids spurious stop on sync throw", async () => {
  const release = Promise.withResolvers();
  const events = [];
  let failSync = false;
  const AudioDevice = loadAudio({
    __LIVE2DCALL_NATIVE_AUDIO__: {
      start() {
        events.push("start");
        if (failSync) throw new Error("sync boom");
      },
      async stop() {
        events.push("stop");
        if (events.filter(e => e === "stop").length === 1) await release.promise;
      },
      stopPlayback() { events.push("stopPlayback"); },
    },
  });
  const first = new AudioDevice();
  await first.prepare(new AbortController().signal);
  first.close();

  const cancelled = new AbortController();
  const second = new AudioDevice();
  const waiting = second.prepare(cancelled.signal);
  cancelled.abort(new DOMException("cancelled", "AbortError"));
  await assert.rejects(waiting, { name: "AbortError" });

  release.resolve();
  await new Promise(setImmediate);
  events.length = 0;
  failSync = true;
  const third = new AudioDevice();
  await assert.rejects(third.prepare(new AbortController().signal), /sync boom/);
  assert.deepEqual(events, ["start"]);

  failSync = false;
  const fourth = new AudioDevice();
  await fourth.prepare(new AbortController().signal);
  fourth.close();
  assert.deepEqual(events, ["start", "start", "stopPlayback", "stop"]);
});

test("an unrelated late drop cannot flush a new native attempt on an unscoped cut bridge", async t => {
  const commands = [];
  const current = Promise.withResolvers();
  const AudioDevice = loadAudio({ btoa, __LIVE2DCALL_NATIVE_AUDIO__: {
    start() {}, stop() {},
    playPcmChunk(_data, _rate, tag) { commands.push(["play", tag]); },
    finishPlayback(tag) { commands.push(["finish", tag]); return current.promise; },
    stopPlayback(tag) { commands.push(["cut", tag]); },
  } });
  const device = new AudioDevice();
  t.after(() => device.close());
  const gate = new AbortController();
  await device.prepare(gate.signal);
  const playing = device.play(new Response(Uint8Array.of(1, 2)).body, 24000, gate.signal, "voice-new");
  await new Promise(setImmediate);
  device.stopSound("voice-old");
  assert.equal(commands.length, 2);
  assert.equal(device.playbackState, "playing");
  const tag = commands[0][1];
  assert.ok(Number.isSafeInteger(tag) && tag > 0);
  assert.deepEqual(commands[1], ["finish", tag]);
  gate.abort();
  device.stopSound("voice-new");
  await new Promise(setImmediate);
  current.resolve();
  await playing;
  assert.deepEqual(commands.slice(2), [["cut", tag]]);
  assert.equal(device.playbackState, "idle");
});

test("legacy native duck never cuts a short candidate, while confirmed speech cuts once", async t => {
  let mic, queued = 0, cuts = 0, duck = 0, starts = 0;
  const AudioDevice = loadAudio({ btoa, __LIVE2DCALL_NATIVE_AUDIO__: {
    start() {}, stop() {}, sampleRate:16000,
    onMicFrame(fn) { mic = fn; },
    setDuck(on) { if (on) { duck++; queued = 0; } },
    playPcmChunk(data) { queued += Buffer.from(data,"base64").length; },
    stopPlayback() { cuts++; queued = 0; },
  }});
  const dev = new AudioDevice(), ctrl = new AbortController();
  t.after(() => dev.close());
  await dev.prepare(ctrl.signal);
  dev.listen((await import("../src/host/config.mjs")).defaultAudio, {
    duck: on => dev.duck(on), start() { starts++; dev.stopSound(); }, end() {},
  });
  let pipe;
  const play = dev.play(new ReadableStream({ start(c) { pipe = c; } }), 24000, ctrl.signal, 1);
  pipe.enqueue(new Uint8Array(24000));
  await new Promise(setImmediate);
  function push(n,level) { for (let i=0; i<n; i++) mic(new Float32Array(320).fill(level)); }
  for (const n of [1,8,11]) {
    push(n,.12); push(1,0);
    assert.deepEqual([duck,cuts,starts,queued],[0,0,0,24000]);
  }
  push(12,.12);
  assert.deepEqual([duck,cuts,starts,queued],[0,1,1,0]);
  pipe.close();
  await play;
});

test("native playback timing requires positive acceptance or actual output from this playback", async t => {
  for (const kind of ["void","false","rejected","output","output-early","accepted"]) {
    let onLevel;
    const calls = [];
    const AudioDevice = loadAudio({ btoa, __LIVE2DCALL_NATIVE_AUDIO__: {
      start() {}, stop() {},
      onOutputLevel(fn) { onLevel = fn; },
      async playPcmChunk() {
        if (kind === "output-early") onLevel(.5,true);
        if (kind === "accepted") return {accepted:true};
        if (kind === "false") return false;
        if (kind === "rejected") return {accepted:false};
      },
      finishPlayback() { if (kind === "output") onLevel(.5,true); }
    }});
    const dev=new AudioDevice(), ctrl=new AbortController();
    t.after(()=>dev.close());
    await dev.prepare(ctrl.signal);
    dev.listen({}, {duck(){}}, () => {}, "ptt");
    const action=dev.play(new Response(Uint8Array.of(1,2,3,4)).body,24000,ctrl.signal,1,{
      firstPlay:()=>calls.push("played"), unconfirmed:()=>calls.push("unknown"),
    });
    if (kind === "false" || kind === "rejected") await assert.rejects(action,/未接收/);
    else await action;
    onLevel(.5,true);
    assert.deepEqual(calls,kind === "void" ? ["unknown"] : kind === "false" || kind === "rejected" ? [] : ["played"],kind);
    dev.close();
  }
});
