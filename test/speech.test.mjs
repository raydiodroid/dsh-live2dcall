import test from "node:test";
import assert from "node:assert/strict";
import { ReplyStream, spoken } from "../src/host/speech.mjs";
import { TurnTracker } from "../src/host/turn-tracker.mjs";
import { phoneReply } from "../src/host/interaction-output.mjs";
import audio from "../src/client/audio.cjs";
import { Phone, Utterance } from "../src/client/phone.cjs";
import { Performance } from "../src/avatar/performance.mjs";
import { defaultAudio } from "../src/host/config.mjs";

function speech() {
  const out = [],
    dropped = [],
    decisions = [];
  const s = new ReplyStream({
    say: (t) => out.push(t),
    drop: (id) => dropped.push(id),
    decision: (id) => decisions.push(id),
    knownChild: () => true,
  });
  const evt = (type, data) =>
    s.take({ type: "event", event: { type, data, seq: 42 } });
  const frame = (f) =>
    s.take({ type: "assistant-stream", frame: { attemptId: "attempt", ...f } });
  const chunk = (i, text) =>
    frame({
      type: "chunk",
      index: i,
      chunk: { type: "text-delta", index: 0, text },
    });
  const open = () => {
    s.own("spoken", 0);
    evt("turn/start", { turn: 1 });
    evt("user/message", { source: { kind: "user", rpcId: "spoken" } });
    for (const kind of ["runtime-context", "skill-catalog", "time-context", "agent-instructions", "tmux-context"])
      evt("user/message", { source: { kind } });
    frame({ type: "start", turn: 1, step: 1 });
  };
  return { s, out, dropped, decisions, evt, frame, chunk, open };
}

const interaction = '{"interaction":"head_pat","head_pat_count":1}';
const trailers = [
  interaction,
  '{"live2dcall":{"interaction":"head_pat","cameraFacing":"user"}}',
  '`{"poke_count":2,"interaction":"poke"}`',
  '```json\n{\n  "interaction": "dizzy"\n}\n```',
];
const phoneOptions = {
  sessionId: "phone",
  messages: [
    { role: "user", source: { kind: "user", rpcId: "spoken" } },
    { role: "user", source: { kind: "plugin:dsh-live2dcall", form: "notice" } },
    { role: "user", source: { kind: "runtime-context" } },
  ],
};
function phoneTurn(messages = phoneOptions.messages) {
  const tracker = new TurnTracker();
  tracker.expect("phone", "spoken", 0);
  tracker.observe("phone", { type: "turn/start", data: { turn: 1 } });
  for (const data of messages) tracker.observe("phone", { type: "user/message", data });
  return tracker;
}

const delta = text => ({ type: "text-delta", index: 0, text });
const blockEnd = text => ({ type: "block-end", index: 0, block: { type: "text", text } });
const finish = { type: "finish", reason: { kind: "stop" } };

test("phone responses suppress split interaction tails in both DSH stream and committed text", async () => {
  const turns = phoneTurn();
  const tool = { type: "tool-call-delta", index: 1, name: "live2d_perform", argumentsDelta: interaction };
  const reasoning = { type: "reasoning-delta", index: 2, text: interaction };
  const usage = { type: "usage", usage: { inputTokens: 6, outputTokens: 12 } };
  for (const trailer of trailers) {
    const end = blockEnd("收到。" + trailer);
    const stream = [delta("收到。"), ...Array.from(trailer, delta), tool, reasoning, end, usage, finish];
    const out = await Array.fromAsync(phoneReply(turns, phoneOptions, stream));
    assert.deepEqual(out, [delta("收到。"), tool, reasoning, blockEnd("收到。"), usage, finish]);
    assert.equal(end.block.text, "收到。" + trailer);
  }
  assert.deepEqual(await Array.fromAsync(phoneReply(turns, phoneOptions, [delta(interaction), finish])), [finish]);
});

test("other requests, typed inputs, tool arguments and normal JSON retain their original text", async () => {
  const turns = phoneTurn();
  const raw = [delta(interaction), blockEnd(interaction), finish];
  for (const extra of [
    { sessionId: "elsewhere" }, { purpose: "summary" },
    { messages: [...phoneOptions.messages, { role: "user", source: { kind: "user", rpcId: "typed" } }] },
    { messages: [...phoneOptions.messages, { role: "user", content: [] }] },
  ]) assert.equal(phoneReply(turns, { ...phoneOptions, ...extra }, raw), raw);
  for (const text of [
    "例子 " + interaction + " 是一个对象。",
    '{"interaction":"head_pat","message":"保留业务字段"}',
    '{"interaction":"payment"}', '{"interaction":"head_pat"', '{"trace":' + interaction + '}',
    '```json\n{"version":3}\n```',
  ]) {
    const out = await Array.fromAsync(phoneReply(turns, phoneOptions, [...Array.from(text, delta), blockEnd(text), finish]));
    assert.equal(out.filter(c => c.type === "text-delta").map(c => c.text).join(""), text);
    assert.deepEqual(out.slice(-2), [blockEnd(text), finish]);
  }
});

test("captions and speech never play action JSON, including fallback messages and action-only replies", async () => {
  for (const trailer of trailers) {
    const a = speech();
    a.open();
    a.chunk(0, "收到了。");
    assert.deepEqual(a.out, ["收到了。"]);
    const output = await Array.fromAsync(phoneReply(phoneTurn(), phoneOptions, Array.from(trailer, delta)));
    output.forEach((c, i) => a.chunk(i + 1, c.text));
    assert.deepEqual(a.out, ["收到了。"]);
    a.frame({ type: "end", index: 1 + output.length, outcome: { kind: "committed", eventType: "assistant/message" } });
    assert.deepEqual(a.out, ["收到了。"]);

    const b = speech();
    b.s.own("spoken", 0);
    b.evt("turn/start", { turn: 1 });
    b.evt("user/message", { source: { kind: "user", rpcId: "spoken" } });
    b.evt("user/message", phoneOptions.messages[1]);
    b.evt("assistant/message", { message: { content: [{ type: "text", text: trailer }] } });
    assert.deepEqual(b.out, []);
    b.evt("assistant/message", { message: { content: [{ type: "text", text: "收到了" + trailer }] } });
    assert.deepEqual(b.out, ["收到了"]);
  }
});

test("wire ordinal preserves many text deltas in the same content block and ignores a retransmission", () => {
  const a = speech();
  a.open();
  a.chunk(0, "我");
  a.chunk(1, "听到");
  a.chunk(1, "听到");
  a.chunk(2, "了。");
  a.frame({
    type: "end",
    index: 3,
    outcome: { kind: "committed", eventType: "assistant/message" },
  });
  assert.deepEqual(a.out, ["我听到了。"]);
});
test("snapshot, abandoned attempts, reasoning and a typed steer never become spoken text", () => {
  const a = speech();
  a.s.take({ type: "snapshot", records: [] });
  a.chunk(0, "历史。");
  a.open();
  a.frame({
    type: "chunk",
    index: 0,
    chunk: { type: "reasoning-delta", text: "隐含推理。" },
  });
  a.chunk(1, "未成句");
  a.frame({ type: "end", index: 2, outcome: { kind: "abandoned" } });
  a.frame({ type: "start", turn: 1, step: 2 });
  a.evt("user/message", { source: { kind: "user", rpcId: "typed" } });
  a.chunk(0, "其他工作。");
  assert.deepEqual(a.out, []);
  assert.ok(a.dropped.length > 0);
});
test("barge-in rejects late audio, missing frame invalidates its attempt", () => {
  const a = speech();
  a.open();
  a.chunk(2, "漏帧。");
  assert.deepEqual(a.dropped, ["attempt"]);
  a.open();
  a.s.interrupt(1);
  a.chunk(0, "上一轮。");
  assert.deepEqual(a.out, []);
});
test("clean child-only result speaks once after parent turn completes; mixed results are silent", () => {
  const a = speech();
  a.evt("turn/start", { turn: 3 });
  a.evt("user/message", {
    source: {
      kind: "subagent-settled",
      senderSessionId: "child",
      stopReason: "completed",
    },
  });
  a.frame({ type: "start", turn: 3, step: 1 });
  a.chunk(0, "测试通过。");
  a.frame({
    type: "end",
    index: 1,
    outcome: { kind: "committed", eventType: "assistant/message" },
  });
  assert.deepEqual(a.out, []);
  a.evt("turn/end", { turn: 3, reason: { kind: "completed" } });
  assert.deepEqual(a.out, ["测试通过。"]);
  a.evt("turn/end", { turn: 3, reason: { kind: "completed" } });
  assert.deepEqual(a.out, ["测试通过。"]);
});
test("VAD ducks on onset, recovers from a click, preserves the beginning of confirmed speech", () => {
  const seen = [],
    out = [];
  const d = new audio.Detector(defaultAudio, 16000, {
    duck: (v) => seen.push(v),
    start: () => seen.push("confirmed"),
    end: (f) => out.push(f),
  });
  const push = (x) => d.push(new Float32Array(320).fill(x));
  push(0.2);
  push(0);
  assert.ok(seen.includes(true));
  assert.ok(!seen.includes("confirmed"));
  for (let i = 0; i < 18; i++) push(0);
  for (let i = 0; i < 10; i++) push(0.2);
  for (let i = 0; i < 70; i++) push(0); // 1400 ms >= 1350 ms silenceMs
  assert.equal(seen.filter((s) => s === "confirmed").length, 1);
  assert.equal(out.length, 1);
  assert.ok(out[0][0].every((x) => x === 0));
  assert.equal(out[0].filter((f) => f[0] > 0.1).length, 10);
  const wav = Buffer.from(audio.pcmWave(out[0], 16000, 16000));
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt32LE(40), wav.length - 44);
});

test("Detector emits periodic PCM16 chunks in streaming mode until silence", () => {
  const events = [],
    chunks = [],
    ends = [],
    levels = [];
  const d = new audio.Detector({ ...defaultAudio, chunkMs: 200 }, 16000, {
    level: (rms) => levels.push(rms),
    duck: () => {},
    start: (initial) => {
      events.push("start");
      chunks.push(Buffer.from(audio.pcm16(initial, 16000, 16000)));
    },
    chunk: (part) => {
      events.push("chunk");
      chunks.push(Buffer.from(audio.pcm16(part, 16000, 16000)));
    },
    end: (tail) => {
      events.push("end");
      ends.push(Buffer.from(audio.pcm16(tail, 16000, 16000)));
    },
  });
  const push = (x) => d.push(new Float32Array(320).fill(x));
  for (let i = 0; i < 8; i++) push(0.2); // confirm 120 ms (160ms reached)
  for (let i = 0; i < 12; i++) push(0.2); // 240 ms >= 200 ms -> triggers chunk
  for (let i = 0; i < 70; i++) push(0); // 1400 ms >= 1350 ms silenceMs -> triggers end
  assert.equal(events[0], "start");
  assert.ok(events.includes("chunk"));
  assert.equal(events.at(-1), "end");
  assert.ok(chunks[0].byteLength > 0);
  assert.ok(chunks[1].byteLength >= 6400);
  assert.equal(ends.length, 1);
  assert.equal(levels.length, 90);
  assert.ok(levels[0] > 0.15 && levels.at(-1) === 0);
  // Trailing silence trimmed to <= ~220ms (7040 bytes @ 16kHz PCM16) instead of sending 780ms noise
  assert.ok(ends[0].byteLength <= 7680);
});

test("plugin:openviking-memory and host context injections never suppress voice replies", () => {
  const a = speech();
  a.s.own("spoken", 0);
  a.evt("turn/start", { turn: 5 });
  a.evt("user/message", { source: { kind: "plugin:openviking-memory", form: "instructions" } });
  a.evt("user/message", { source: { kind: "user", rpcId: "spoken" } });
  a.evt("user/message", { source: { kind: "plugin:openviking-memory", form: "recall" } });
  a.evt("user/message", { source: { kind: "goal" } });
  a.evt("user/message", { source: { kind: "compact-checkpoint" } });
  a.evt("user/message", { source: { kind: "repeat-tool-reminder" } });
  a.evt("user/message", { source: { kind: "tool-jobs" } });
  a.evt("user/message", { source: { kind: "model-selection" } });
  a.frame({ type: "start", turn: 5, step: 1 });
  a.chunk(0, "没问题，记住了。");
  a.frame({ type: "end", index: 1, outcome: { kind: "committed", eventType: "assistant/message" } });
  assert.deepEqual(a.out, ["没问题，记住了。"]);
  assert.deepEqual(a.dropped, []);

  // A second genuine user steer still suppresses duplicate spoken output.
  a.evt("user/message", { source: { kind: "user", rpcId: "typed-steer" } });
  assert.ok(a.dropped.length === 0 || a.s.origin === null);
});

test("Detector playback echo gate ignores soft speaker leakage and triggers on real barge-in", () => {
  let playing = true;
  const seen = [];
  const d = new audio.Detector({ ...defaultAudio, bargeInThreshold: 0.048, bargeInConfirmMs: 240 }, 16000, {
    isPlaying: () => playing,
    duck: (v) => seen.push(["duck", v]),
    start: () => seen.push(["start"]),
    end: () => seen.push(["end"]),
  });
  const push = (x) => d.push(new Float32Array(320).fill(x));
  for (let i = 0; i < 15; i++) push(0.025); // above idle threshold (0.018), below bargeInThreshold (0.048)
  assert.deepEqual(seen.filter((e) => e[0] === "start"), []);
  for (let i = 0; i < 13; i++) push(0.08); // 260 ms >= 240 ms strong human voice
  assert.equal(seen.filter((e) => e[0] === "start").length, 1);
});

test("spoken cleans Markdown links/bullets and splits long first clause on Chinese comma >= 18 chars", () => {
  assert.equal(spoken("- 请看 [状态文档](https://example.com/doc) **重要**"), "请看 状态文档 重要");
  const a = speech();
  a.open();
  a.chunk(0, "如果你现在已经准备好随时告诉我一声吧，");
  assert.deepEqual(a.out, ["如果你现在已经准备好随时告诉我一声吧，"]);
  a.chunk(1, "我会立刻帮你安排接下来的任务。");
  a.frame({ type: "end", index: 2, outcome: { kind: "committed", eventType: "assistant/message" } });
  assert.equal(a.out.length, 2);
  assert.equal(a.out[1], "我会立刻帮你安排接下来的任务。");
});

test("pcm16 resamples 44.1kHz smoothly to 16kHz without step aliasing", () => {
  const rateIn = 44100;
  const n = 4410; // 100 ms
  const ramp = new Float32Array(n);
  for (let i = 0; i < n; i++) ramp[i] = Math.sin((2 * Math.PI * 440 * i) / rateIn) * 0.6;
  const outBuf = audio.pcm16([ramp], rateIn, 16000);
  assert.equal(outBuf.byteLength, 1600 * 2);
  const view = new Int16Array(outBuf);
  const peak = Math.max(...view.map((v) => Math.abs(v)));
  assert.ok(peak > 14000 && peak < 22000);
});

test("VAD tolerates 900ms mid-sentence pause under defaultAudio without splitting utterance", () => {
  const out = [];
  const d = new audio.Detector(defaultAudio, 16000, {
    duck: () => {},
    start: () => {},
    end: (f) => out.push(f),
  });
  const push = (x) => d.push(new Float32Array(320).fill(x));
  for (let i = 0; i < 10; i++) push(0.2);
  for (let i = 0; i < 45; i++) push(0); // 900 ms < 1350 ms
  assert.equal(out.length, 0);
  for (let i = 0; i < 10; i++) push(0.2);
  for (let i = 0; i < 70; i++) push(0); // 1400 ms >= 1350 ms
  assert.equal(out.length, 1);
  assert.ok(out[0].filter((f) => f[0] > 0.1).length >= 20);
});

test("Detector in ptt mode ignores ambient speech until pttStart, holds through long pauses, and flushes on pttStop", () => {
  const events = [],
    out = [];
  const d = new audio.Detector(
    defaultAudio,
    16000,
    {
      duck: () => {},
      start: () => events.push("start"),
      end: (f) => {
        events.push("end");
        out.push(f);
      },
      cancel: () => events.push("cancel"),
    },
    "ptt",
  );
  const push = (x) => d.push(new Float32Array(320).fill(x));
  for (let i = 0; i < 30; i++) push(0.25); // ambient speech while key is not held
  assert.deepEqual(events, []);

  assert.equal(d.pttStart(), true);
  for (let i = 0; i < 6; i++) push(0.2);
  for (let i = 0; i < 100; i++) push(0); // 2000 ms silence while still held -> should not cut
  assert.deepEqual(events, ["start"]);
  for (let i = 0; i < 6; i++) push(0.2);
  assert.equal(d.pttStop(), true);
  assert.deepEqual(events, ["start", "end"]);
  assert.equal(out.length, 1);
  assert.ok(out[0].filter((f) => f[0] > 0.1).length >= 12);

  // Streaming chunk path in PTT mode
  const sEvents = [];
  const sd = new audio.Detector(
    { ...defaultAudio, chunkMs: 200 },
    16000,
    {
      duck: () => {},
      start: () => sEvents.push("start"),
      chunk: () => sEvents.push("chunk"),
      end: () => sEvents.push("end"),
    },
    "ptt",
  );
  const pushStream = (x) => sd.push(new Float32Array(320).fill(x));
  for (let i = 0; i < 15; i++) pushStream(0.25);
  assert.deepEqual(sEvents, []);
  assert.equal(sd.pttStart(), true);
  for (let i = 0; i < 12; i++) pushStream(0.2); // 240 ms >= 200 ms -> chunk
  for (let i = 0; i < 90; i++) pushStream(0); // 1800 ms pause while held -> still no end
  assert.equal(sEvents[0], "start");
  assert.ok(sEvents.includes("chunk"));
  assert.ok(!sEvents.includes("end"));
  assert.equal(sd.pttStop(), true);
  assert.equal(sEvents.at(-1), "end");
});

test("Detector in ptt mode cancels accidental ultra-short silent tap instead of sending", () => {
  const events = [];
  const d = new audio.Detector(
    defaultAudio,
    16000,
    {
      duck: () => {},
      start: () => events.push("start"),
      end: () => events.push("end"),
      cancel: () => events.push("cancel"),
    },
    "ptt",
  );
  const push = (x) => d.push(new Float32Array(320).fill(x));
  for (let i = 0; i < 5; i++) push(0);
  assert.equal(d.pttStart(), true);
  for (let i = 0; i < 3; i++) push(0); // 60 ms silent tap < 120 ms
  assert.equal(d.pttStop(), false);
  assert.deepEqual(events, ["start", "cancel"]);
});

test("Detector.setMode switches cleanly between free and ptt without leaking active state", () => {
  const events = [];
  const d = new audio.Detector(defaultAudio, 16000, {
    duck: () => {},
    start: () => events.push("start"),
    end: () => events.push("end"),
  });
  const push = (x) => d.push(new Float32Array(320).fill(x));
  for (let i = 0; i < 10; i++) push(0.2);
  assert.deepEqual(events, ["start"]);
  assert.equal(d.setMode("ptt"), true);
  assert.equal(d.active, null);
  for (let i = 0; i < 80; i++) push(0);
  assert.deepEqual(events, ["start"]);
  assert.equal(d.setMode("free"), false);
  for (let i = 0; i < 10; i++) push(0.2);
  assert.deepEqual(events, ["start", "start"]);
});

test("AudioDevice delegates capture, VAD, playback and lip-sync levels to __LIVE2DCALL_NATIVE_AUDIO__ on iOS", async () => {
  let micHandler = null;
  let outHandler = null;
  const playedChunks = [];
  let started = false;
  let stopped = false;
  let mutedState = false;
  let duckState = false;
  globalThis.__LIVE2DCALL_NATIVE_AUDIO__ = {
    sampleRate: 16000,
    async start() { started = true; },
    stop() { stopped = true; },
    setMuted(v) { mutedState = v; },
    reversibleDuck: true,
    setDuck(v) { duckState = v; },
    onMicFrame(fn) { micHandler = fn; return () => { micHandler = null; }; },
    onOutputLevel(fn) { outHandler = fn; return () => { outHandler = null; }; },
    onEnded() { return () => {}; },
    async playPcmChunk(b64, rate, attempt) {
      playedChunks.push({ b64, rate, attempt });
    },
    async finishPlayback() {},
    stopPlayback() {},
  };
  try {
    const phone = new Phone();
    const dev = new audio.AudioDevice(() => phone.notifyListeners());
    phone.call = { device: dev };
    const levels = [];
    const offLevels = dev.subscribeLevels(() => levels.push(dev.levels()));
    const playback = [];
    phone.subscribe(() => playback.push(phone.avatarState()));
    assert.equal(dev.ctx.sampleRate, 16000);
    await dev.ctx.resume();
    await dev.prepare(new AbortController().signal);
    assert.equal(started, true);
    const events = [];
    dev.listen(
      defaultAudio,
      {
        duck: (v) => dev.duck(v),
        start: () => events.push("start"),
        end: (frames) => events.push(["end", frames.length]),
      },
      () => {},
      "free",
    );
    for (let i = 0; i < 10; i++) micHandler(new Float32Array(320).fill(0.22));
    assert.deepEqual(events, ["start"]);
    assert.ok(dev.levels().mic > 0.1);
    assert.equal(levels.length, 1, "a stable mic signal does not keep notifying the panel");
    assert.equal(levels[0].mic, dev.micLevel);

    const features = { scale: "linear", form: 0.8, low: 0.1, mid: 0.35, high: 0.55, zcr: 0.2 };
    outHandler(0.42, true, features);
    assert.equal(dev.levels().tts, 0.42);
    assert.equal(playback.at(-1).playing, true);
    assert.equal(playback.at(-1).rms, 0.42);
    assert.equal(playback.at(-1).mouthForm, 0.8);
    assert.deepEqual(dev.playbackFeatures(), {
      rms: 0.42, form: 0.8, low: 0.1, mid: 0.35, high: 0.55, zcr: 0.2,
    });
    const beforeLevel = playback.length;
    outHandler(0.37, true, { ...features, form: -0.7 });
    assert.equal(dev.needsLevelPolling, false);
    assert.equal(levels.at(-1).tts, 0.37);
    const meterCount = levels.length;
    outHandler(0.37, true, { ...features, form: -0.4 });
    assert.equal(levels.length, meterCount);
    assert.equal(phone.avatarState().mouthForm, -0.4);
    outHandler(0.37, true, { ...features, form: -0.7 });
    assert.equal(playback.length, beforeLevel);
    assert.equal(phone.avatarState().rms, 0.37);
    assert.equal(phone.avatarState().mouthForm, -0.7);
    const perf = new Performance({ mouthGain: 5, strength: 1, gestureInterval: 5 }, () => 0.5);
    const settledMouth = () => {
      let frame;
      for (let i = 0; i < 50; i++) frame = perf.step(1 / 30, phone.avatarState(), null);
      return frame;
    };
    const openings = [0.012, 0.035, 0.08, 0.16, 0.32].map(rms => {
      outHandler(rms, true, features);
      const frame = settledMouth();
      assert.ok(frame.mouthForm > 0);
      return frame.mouth;
    });
    assert.ok(openings.every((v, i) => v > 0 && v < 1 && (!i || v > openings[i - 1])));
    outHandler(0.16, true, { ...features, form: -0.8 });
    assert.ok(settledMouth().mouthForm < 0);
    const legacy = [0.5, 0.75, 1].map(level => {
      outHandler(level, true);
      const state = phone.avatarState();
      assert.equal(state.mouthForm, null);
      assert.ok(Math.abs(state.rms - 10 ** ((level * 40 - 50) / 20)) < 1e-6);
      return settledMouth().mouth;
    });
    assert.ok(legacy[0] > 0 && legacy[0] < legacy[1] && legacy[1] < legacy[2] && legacy[2] < 0.95);
    dev.duck(true);
    assert.equal(duckState, true);
    assert.equal(dev.levels().tts, 0);
    assert.equal(levels.at(-1).tts, 0);
    assert.equal(playback.at(-1).blocked, true);
    assert.equal(playback.at(-1).mouthForm, null);
    dev.duck(false);
    assert.equal(playback.at(-1).playing, true);

    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 0, 2, 0, 3]));
        controller.enqueue(new Uint8Array([0]));
        controller.close();
      },
    });
    await dev.play(stream, 24000, new AbortController().signal, 7);
    assert.equal(playedChunks.length, 2);
    assert.equal(playedChunks[0].rate, 24000);
    assert.equal(playedChunks[0].attempt, 7);
    assert.equal(playback.at(-1).playing, false);

    dev.mute(true);
    assert.equal(mutedState, true);
    assert.equal(levels.at(-1).mic, 0);
    offLevels();
    const count = levels.length;
    dev.close();
    assert.equal(levels.length, count);
    assert.equal(stopped, true);
  } finally {
    delete globalThis.__LIVE2DCALL_NATIVE_AUDIO__;
  }
});

test("Web Audio samples linear RMS, zero crossings and three normalized vowel bands", (t) => {
  let hz = 450;
  let fundamental = 0;
  const analyser = {
    get frequencyBinCount() { return this.fftSize / 2; },
    getFloatTimeDomainData(samples) {
      samples.forEach((_, i) => { samples[i] = i % 2 ? 0.0625 : -0.0625; });
    },
    getByteFrequencyData(bins) {
      bins.fill(0);
      bins[Math.round(hz * this.fftSize / 48000)] = 210;
      if (fundamental) bins[Math.round(fundamental * this.fftSize / 48000)] = 240;
    },
  };
  const previous = globalThis.AudioContext;
  globalThis.AudioContext = class {
    sampleRate = 48000;
    createGain() { return { gain: { value: 1 }, connect() {} }; }
    createAnalyser() { return analyser; }
  };
  t.after(() => {
    if (previous) globalThis.AudioContext = previous;
    else delete globalThis.AudioContext;
  });
  const dev = new audio.AudioDevice();
  dev.sources.set({}, 1);
  for (const [frequency, band, sign] of [[450, "low", -1], [1500, "mid", 1], [2800, "high", 1]]) {
    hz = frequency;
    const result = dev.playbackFeatures();
    assert.equal(result.rms, 0.0625);
    assert.equal(result.zcr, 1);
    assert.equal(result[band], 1);
    assert.equal(Math.sign(result.form), sign);
  }
  hz = 6000;
  assert.equal(dev.playbackFeatures().form, null);
  // Two formant peaks. The low peak stays about 10.6 dB louder in both vowels.
  fundamental = 328;
  hz = 2344;
  const front = dev.playbackFeatures();
  assert.ok(front.low > 0.9 && front.form > 0);
  hz = 937;
  const back = dev.playbackFeatures();
  assert.ok(back.low > 0.9 && back.form < 0);
});

test("buffered Web Audio wakes the avatar on its first source and idles after its last", async (t) => {
  const sources = [];
  class TestAudioContext {
    currentTime = 0;
    createGain() { return { gain: { value: 1 }, connect() {} }; }
    createBuffer(channels, count, rate) {
      return { duration: count / rate, getChannelData: () => new Float32Array(count) };
    }
    createBufferSource() {
      const source = { connect() {}, start() {}, disconnect() {} };
      sources.push(source);
      return source;
    }
  }
  const previous = globalThis.AudioContext;
  globalThis.AudioContext = TestAudioContext;
  t.after(() => {
    if (previous === undefined) delete globalThis.AudioContext;
    else globalThis.AudioContext = previous;
  });
  const transitions = [];
  const dev = new audio.AudioDevice(() => transitions.push(dev.playbackState));
  const polling = [];
  dev.subscribeLevels(() => polling.push(dev.needsLevelPolling));
  const playback = [];
  await dev.play(new Response(new Uint8Array(4100)).body, 24000, new AbortController().signal, 1, {
    firstPcm: () => playback.push(["pcm", dev.sources.size]),
    firstPlay: () => playback.push(["play", dev.sources.size]),
  });
  assert.deepEqual(playback, [["pcm", 0], ["play", 1]]);
  assert.deepEqual(transitions, ["playing"]);
  assert.equal(sources.length, 2);
  sources[0].onended();
  assert.deepEqual(transitions, ["playing"]);
  dev.duck(true);
  dev.duck(false);
  sources[1].onended();
  assert.deepEqual(transitions, ["playing", "blocked", "playing", "idle"]);
  assert.deepEqual(polling, [true, false, true, false]);
});

test("camera refreshes on enable, flip, timer and each input path, with an 800ms speech deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const requests = [];
  let facing, slowFrame, stopped = 0;
  const bridge = {
    start(next) { facing = next; },
    switchFacing(next) { facing = next; },
    stop() { stopped++; },
    async captureFrame() {
      if (slowFrame) await slowFrame.promise;
      return { jpegBase64: "/9j/2Q==", width: 2, height: 1, facing };
    },
  };
  const globals = {
    document: { baseURI: "https://fixture.invalid/" },
    __LIVE2DCALL_NATIVE_CAMERA__: bridge,
    __DSH_TRANSPORT__: {
      async fetch(url, options) {
        const path = new URL(url).pathname.split("dsh-live2dcall/")[1];
        assert.equal(options.headers["x-dsh-phone-call"], "camera-call");
        requests.push({ path, ...options });
        return Response.json(path === "camera/frame" ? {} : { accepted: true, text: "收到" });
      },
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (saved) Object.defineProperty(globalThis, key, saved);
      else delete globalThis[key];
    });
  }
  const phone = new Phone();
  const c = phone.call = {
    key: "camera-call", abort: new AbortController(), epoch: 0, inputs: Promise.resolve(), queued: 0,
    device: { ctx: { sampleRate: 16000 }, stopSound() {}, close() {} }, rate: 16000,
  };
  phone.update({ phase: "active" });
  const paths = () => requests.splice(0).map(r => r.path);
  await phone.toggleCamera();
  assert.equal(phone.state.cameraEnabled, true);
  assert.deepEqual(JSON.parse(requests[0].body), { enabled: true, facing: "user", revision: 1 });
  assert.equal(requests[1].headers["content-type"], "image/jpeg");
  assert.deepEqual([...new Uint8Array(requests[1].body)], [255, 216, 255, 217]);
  assert.deepEqual(paths(), ["camera/state", "camera/frame"]);
  await phone.flipCamera();
  assert.equal(phone.state.cameraFacing, "environment");
  assert.equal(requests.at(-1).headers["x-camera-facing"], "environment");
  assert.deepEqual(paths(), ["camera/state", "camera/state", "camera/frame"]);
  // A phone with only one available lens can report the actual direction in the JPEG callback.
  facing = "user";
  t.mock.timers.tick(4000);
  await new Promise(setImmediate);
  assert.equal(phone.state.cameraFacing, "user");
  assert.equal(JSON.parse(requests[0].body).facing, "user");
  assert.deepEqual(paths(), ["camera/state", "camera/frame"]);

  phone.text("看看这个");
  await c.inputs;
  assert.equal(requests.at(-1).headers["x-camera-revision"], String(c.camera.revision));
  assert.deepEqual(paths(), ["barge", "camera/frame", "text"]);
  phone.queue(c, new ArrayBuffer(44), true);
  await c.inputs;
  assert.equal(requests.at(-1).headers["x-camera-revision"], String(c.camera.revision));
  assert.deepEqual(paths(), ["camera/frame", "utterance"]);
  const u = c.asr = new Utterance(c.epoch);
  phone.sendAsrChunk(c, u, [new Float32Array(32)], false);
  phone.sendAsrChunk(c, u, [], true);
  await u.chain;
  assert.equal(requests.at(-1).headers["x-camera-revision"], String(c.camera.revision));
  assert.deepEqual(paths(), ["asr/chunk", "camera/frame", "asr/chunk"]);

  const closing = phone.toggleCamera();
  phone.text("只听我说");
  await c.inputs;
  assert.equal(requests.at(-1).headers["x-camera-revision"], "off");
  await closing;
  assert.deepEqual(paths(), ["camera/state", "barge", "text"]);
  await phone.toggleCamera();
  assert.deepEqual(paths(), ["camera/state", "camera/frame"]);

  slowFrame = Promise.withResolvers();
  phone.text("继续");
  await new Promise(setImmediate);
  t.mock.timers.tick(799);
  await new Promise(setImmediate);
  assert.deepEqual(paths(), ["barge"]);
  t.mock.timers.tick(1);
  await c.inputs;
  assert.deepEqual(paths(), ["text"]);
  phone.end();
  assert.equal(stopped, 2);
  assert.equal(phone.state.cameraEnabled, false);
  assert.equal(JSON.parse(requests[0].body).enabled, false);
  assert.equal(requests[0].keepalive, true);
  assert.deepEqual(paths(), ["camera/state", "close"]);
  slowFrame.resolve();
  t.mock.timers.tick(4000);
  await new Promise(setImmediate);
  assert.deepEqual(paths(), []);
});

test("P2-06 only an actual current notice enables removal from text, deltas and fallback", async () => {
  const messages = [phoneOptions.messages[0]];
  const turns = phoneTurn(messages);
  const unscoped = [delta(interaction), finish];
  assert.equal(phoneReply(turns, { sessionId: "phone" }, unscoped), unscoped);
  for (const text of ['示例：{"cameraFacing":"user"}', '示例：`{"interaction":"head_pat"}`']) {
    const raw = [...Array.from(text, delta), blockEnd(text), finish];
    for (const history of [messages, [phoneOptions.messages[1], ...messages]]) {
      assert.equal(phoneReply(turns, { sessionId: "phone", messages: history }, raw), raw);
    }
    const f = speech();
    f.s.own("spoken", 0);
    f.evt("turn/start", { turn: 1 });
    f.evt("user/message", messages[0]);
    f.evt("assistant/message", { message: { content: [{ type: "text", text }] } });
    assert.deepEqual(f.out, [spoken(text)]);
  }
});

test("P2-06 consecutive raw, quoted and fenced trailers clear together at every split", async () => {
  const turns = phoneTurn();
  for (const suffix of [interaction + "\n" + interaction, trailers.join("\n"), trailers.slice().reverse().join("")]) {
    const raw = "收到。" + suffix;
    for (let i = 0; i <= raw.length; i++) {
      const stream = [delta(raw.slice(0, i)), delta(raw.slice(i)), blockEnd(raw), finish];
      const output = await Array.fromAsync(phoneReply(turns, phoneOptions, stream));
      assert.equal(output.filter(c => c.type === "text-delta").map(c => c.text).join(""), "收到。", String(i));
      assert.deepEqual(output.at(-2), blockEnd("收到。"));
    }
    const output = await Array.fromAsync(phoneReply(turns, phoneOptions, [...Array.from(raw, delta), finish]));
    assert.equal(output.filter(c => c.type === "text-delta").map(c => c.text).join(""), "收到。");
    const f = speech();
    f.s.own("spoken", 0);
    f.evt("turn/start", { turn: 1 });
    for (const message of phoneOptions.messages) f.evt("user/message", message);
    f.evt("assistant/message", { message: { content: [{ type: "text", text: raw }] } });
    assert.deepEqual(f.out, ["收到。"]);
  }
});

test("P2-08 interrupted assistant messages drop unspoken text with and without a stream", () => {
  for (const mode of ["stream", "fallback", "completed"]) {
    const f = speech();
    const ends = [];
    f.s.actions.turnEnd = (epoch, id) => ends.push([epoch, id]);
    const text = "这是没有结束的半句";
    if (mode !== "fallback") {
      f.open();
      f.chunk(0, text);
    } else {
      f.s.own("spoken", 0);
      f.evt("turn/start", { turn: 1 });
      f.evt("user/message", phoneOptions.messages[0]);
    }
    f.evt("assistant/message", {
      interrupted: mode !== "completed", message: { content: [{ type: "text", text }] },
    });
    f.frame({ type: "end", index: 1, outcome: { kind: "committed", eventType: "assistant/message" } });
    f.evt("turn/end", { turn: 1, reason: { kind: mode === "completed" ? "completed" : "aborted" } });
    assert.deepEqual(f.dropped, mode === "stream" ? ["attempt"] : []);
    assert.deepEqual(f.out, mode === "completed" ? [text] : []);
    assert.deepEqual(ends, [[0, "spoken"]]);
  }
});

test("spoken simplifies file links and deep paths without altering dates or ratios", () => {
  assert.equal(
    spoken("修改了 [calls.mjs](file:///Users/a/b/calls.mjs#L10-L20) 与 /Users/a/proj/src/host/speech.mjs:42"),
    "修改了 calls.mjs 与 speech.mjs",
  );
  assert.equal(spoken("2026/12/19 对比 A/B 与 精简/全文 方案"), "2026/12/19 对比 A/B 与 精简/全文 方案");
  assert.equal(spoken("把 a < b 和 <div> 边界修好了"), "把 a < b 和 边界修好了");
});

test("brief mode stops cleanly at structural boundaries across split streaming deltas, while full mode reads through", () => {
  const cases = [
    "改好了，235 个测试全过了。\n\n### 修改清单\n- phone.cjs\n- calls.mjs",
    "问题已定位，是缓存没有刷新。\n---\n详细排查过程如下：\n1. 第一步\n2. 第二步",
    "配置已经生效了。\n| 项目 | 结果 |\n| --- | --- |\n| 单测 | 通过 |",
    "代码已经补好了。\n```js\nconsole.log('hi');\n```\n另外还有附注。",
    "已经处理完毕。\n- 细节一\n- 细节二",
  ];
  for (const sample of cases) {
    const brief = speech();
    brief.open();
    const chars = Array.from(sample);
    chars.forEach((ch, idx) => brief.chunk(idx, ch));
    brief.frame({ type: "end", index: chars.length, outcome: { kind: "committed", eventType: "assistant/message" } });
    assert.equal(brief.out.length, 1, sample);
    assert.ok(!brief.out[0].includes("修改清单") && !brief.out[0].includes("详细排查") && !brief.out[0].includes("细节"));
  }

  // Colon lead-in speaks the first item before stopping so it never ends on a dangling colon.
  const lead = speech();
  lead.open();
  lead.chunk(0, "主要改动：\n- 修复了静音误打断。\n- 补齐了回归测试。\n- 更新了打包。");
  lead.frame({ type: "end", index: 1, outcome: { kind: "committed", eventType: "assistant/message" } });
  assert.deepEqual(lead.out, ["主要改动：", "修复了静音误打断。"]);

  // Code-only or table-only responses fall back to a short pointer once.
  for (const blockOnly of ["```js\nconst a = 1;\n```\n", "| 列 | 值 |\n| --- | --- |\n| A | 1 |"]) {
    const f = speech();
    f.open();
    f.chunk(0, blockOnly);
    f.frame({ type: "end", index: 1, outcome: { kind: "committed", eventType: "assistant/message" } });
    assert.deepEqual(f.out, ["详细内容已放在聊天里。"]);
  }

  // Long prose caps cleanly at a sentence boundary instead of slicing mid-sentence.
  const prose = speech();
  prose.s.speech.maxChars = 60;
  prose.open();
  prose.chunk(0, "第一句已经说清楚了，整体结构非常干净。第二句补充一下细节，测试也全通过了。第三句会超出六十个字符的精简上限，应该自动停播。");
  prose.frame({ type: "end", index: 1, outcome: { kind: "committed", eventType: "assistant/message" } });
  const joined = prose.out.join("");
  assert.ok(joined.length <= 60);
  assert.ok(joined.endsWith("。"));
  assert.ok(!joined.includes("第三句"));

  // Switching to full mode reads past headings/lists and announces code blocks,
  // even when links, version numbers and multi-column table separators stream char by char.
  const full = speech();
  full.s.setSpeechMode("full");
  full.open();
  const fullSample = "改好了。\n### 详情\n- [phone.cjs](file:///Users/a/b/phone.cjs#L1) 与 0.3.5\n| 列 | 值 | 备注 |\n| --- | --- | --- |\n| A | +1.5s | 正常 |\n```js\nx()\n```";
  const fullChars = Array.from(fullSample);
  fullChars.forEach((ch, idx) => full.chunk(idx, ch));
  full.frame({ type: "end", index: fullChars.length, outcome: { kind: "committed", eventType: "assistant/message" } });
  const fullText = full.out.join(" ");
  assert.match(fullText, /详情/);
  assert.match(fullText, /phone\.cjs 与 0\.3\.5/);
  assert.match(fullText, /\+1\.5s/);
  assert.match(fullText, /代码已放在聊天里。/);
  assert.doesNotMatch(fullText, /---/);
  assert.doesNotMatch(fullText, /file:\/\//);
});

test("invisible voice track streams spoken text, strips tags at every split and composes with interaction trailers", async () => {
  const turns = phoneTurn();
  const sample = "<voice>三个文件都改好了，重点补上了静音竞态，详细清单在左边。</voice>\n\n### 修改清单\n- phone.cjs" + interaction;
  for (const mode of ["char", "whole"]) {
    const voiced = [];
    const voice = {
      beginStep: () => ({
        onText() {},
        onVoice(part) { if (part) voiced.push(part); },
        finish() {},
      }),
    };
    const deltas = mode === "char" ? Array.from(sample, delta) : [delta(sample)];
    const stream = [...deltas, blockEnd(sample), finish];
    const out = await Array.fromAsync(phoneReply(turns, phoneOptions, stream, voice));
    assert.equal(voiced.join(""), "三个文件都改好了，重点补上了静音竞态，详细清单在左边。");
    assert.equal(out.filter(c => c.type === "text-delta").map(c => c.text).join(""), "### 修改清单\n- phone.cjs");
    assert.deepEqual(out.at(-2), blockEnd("### 修改清单\n- phone.cjs"));
  }

  // Voice-only output (or unclosed <voice>) falls back to showing the text in chat so DSH never gets an empty message.
  for (const raw of ["<voice>好的，没问题。</voice>", "<voice>忘了闭合标签。"]) {
    const voiced = [];
    const voice = {
      beginStep: () => ({
        onText() {},
        onVoice(part) { if (part) voiced.push(part); },
        finish() {},
      }),
    };
    const out = await Array.fromAsync(phoneReply(turns, phoneOptions, [...Array.from(raw, delta), blockEnd(raw), finish], voice));
    const expected = raw.replace(/<\/?voice>/g, "");
    assert.equal(voiced.join(""), expected);
    assert.equal(out.filter(c => c.type === "text-delta").map(c => c.text).join(""), expected);
    assert.deepEqual(out.at(-2), blockEnd(expected));
  }

  // Non-voice leading '<' (like HTML or math) passes through untouched.
  const html = "<div>普通内容</div>";
  const out = await Array.fromAsync(phoneReply(turns, phoneOptions, [...Array.from(html, delta), blockEnd(html), finish], { stripOnly: true }));
  assert.equal(out.filter(c => c.type === "text-delta").map(c => c.text).join(""), html);
});

test("voice fallback and committed chat preserve the entire message across arbitrary splits", async () => {
  const long = "甲".repeat(1999) + "🙂余下内容。";
  const samples = [
    ["<voice>" + long, long],
    [" <Voice >" + long + "</voice >\n  ", long],
    ["<voice>" + " ".repeat(2001) + "全部保留", "全部保留"],
    ["<voice>摘要。</voice>\n\n \n正文", " \n正文"],
    ["<voice>摘要。</voice>  \r\n\n    缩进", "    缩进"],
    ["<voice>摘要。</voice>\n\n" + long + interaction, long],
    ["<voice>摘要。</voice>  正文\n", "  正文\n"],
    ["<voice>正文</voi", "正文</voi"],
    ["  <voiced>普通文本</voiced>", "  <voiced>普通文本</voiced>"],
  ];
  const turns = phoneTurn();
  for (const [raw, expected] of samples) {
    for (const split of [1, 2, 19, raw.length]) {
      const parts = [];
      for (let at = 0; at < raw.length; at += split) parts.push(delta(raw.slice(at, at + split)));
      for (const voice of [
        { stripOnly: true },
        { beginStep: () => ({ onVoice() {}, onText() {}, finish() {} }) },
      ]) {
        const out = await Array.fromAsync(phoneReply(turns, phoneOptions, [...parts, blockEnd(raw), finish], voice));
        const visible = out.filter(c => c.type === "text-delta").map(c => c.text).join("");
        assert.equal(visible, expected);
        assert.deepEqual(out.at(-2), blockEnd(expected));
      }
    }
  }
});

test("DSH context-only injections do not silence either cursor, in either order", () => {
  for (const kind of ["working-directory", "user-approval", "ptc-mode", "unknown-source", "user"]) {
    for (const before of [true, false]) {
      const input = { role: "user", source: {kind:"user", rpcId:"spoken"} };
      const other = { role:"user", source:{ kind } };
      const messages = before ? [other, input] : [input, other];
      const pure = kind !== "user" && kind !== "unknown-source";
      assert.equal(phoneTurn(messages).get("phone").isPurePhoneTurn, pure);
      const a = speech();
      a.s.own("spoken", 0);
      a.evt("turn/start", { turn: 4 });
      for (const message of messages) a.evt("user/message", message);
      a.frame({ type: "start", turn: 4, step: 1 });
      a.chunk(0, "测试回复。");
      a.frame({ type: "end", index: 1, outcome: { kind: "committed", eventType: "assistant/message" } });
      assert.deepEqual(a.out, pure ? ["测试回复。"] : []);
    }
  }
});

test("ducking the first loud frame cannot downgrade the echo gate to an idle confirmation", () => {
  let ducked = false, starts = 0;
  const d = new audio.Detector(defaultAudio, 16000, {
    isPlaying: () => !ducked,
    duck: active => { ducked = active; },
    start: () => starts++,
  });
  const push = x => d.push(new Float32Array(320).fill(x));
  push(0.08);
  for (let i = 0; i < 10; i++) push(0.03);
  assert.equal(starts, 0);
  assert.equal(ducked, false);
  for (let i = 0; i < 11; i++) push(0.08);
  assert.equal(starts, 0);
  push(0.08);
  assert.equal(starts, 1);
});

test("a notice-only body preserves the voice fallback and a notice in the spoken track stays silent", async () => {
  const turns = phoneTurn();
  for (const trailer of trailers) {
    for (const [raw, visible] of [
      ["<voice>摘要。</voice>\n" + trailer, "摘要。"],
      ["<voice>摘要。" + trailer + "</voice>正文。", "正文。"],
      ["<voice>摘要。" + trailer + "</voice>", "摘要。"],
      ["<voice>摘要。" + trailer, "摘要。"],
      ["\u3000<voice>摘要。</voice>\r\n\r\n正文。", "正文。"],
    ]) {
      for (const chunks of [[delta(raw)], Array.from(raw, delta), []]) {
        const spoken = [];
        const channel = { beginStep: () => ({
          onText() {}, finish() {}, onVoice: text => spoken.push(text),
        }) };
        const out = await Array.fromAsync(phoneReply(turns, phoneOptions, [...chunks, blockEnd(raw), finish], channel));
        assert.equal(out.at(-2).block.text, visible, raw);
        if (chunks.length) assert.equal(out.filter(c => c.type === "text-delta").map(c => c.text).join(""), visible, raw);
        assert.equal(spoken.join(""), "摘要。", raw);
      }
    }
  }
});

test("sentence limits and streaming chunk boundaries never split a UTF-16 surrogate pair", () => {
  for (const [prefix, expected] of [
    [57, "甲".repeat(57) + "🙂后续。"], [79, "甲".repeat(79)], [159, "甲".repeat(159)],
  ]) {
    const a = speech();
    if (prefix === 159) a.s.speech.maxChars = 160;
    a.open();
    const text = "甲".repeat(prefix) + "🙂后续。";
    for (let i = 0; i < text.length; i++) a.chunk(i, text[i]);
    a.frame({ type: "end", index: text.length, outcome: { kind: "committed", eventType: "assistant/message" } });
    assert.equal(a.out.join(""), expected);
    assert.ok(a.out.every(words => words.isWellFormed()));
  }
});

test("subscription replacement drops queued unhooked audio even if its terminal frame never arrives", () => {
  const a = speech();
  a.open();
  a.chunk(0, "过时。");
  a.s.take({ type: "snapshot" });
  assert.deepEqual(a.dropped, ["attempt"]);
});

test("a lost end revokes failed or unknown attempts and flushes a recorded success only once", () => {
  for (const failed of [true, false]) {
    const a = speech();
    a.open();
    a.chunk(0, "撤回。");
    if (failed) a.evt("assistant/attempt", {turn:1, step:1});
    a.frame({ type:"start", turn:1, step:1, attemptId:"retry" });
    assert.deepEqual(a.dropped, ["attempt"]);
    a.frame({ type:"chunk", index:0, attemptId:"retry", chunk:delta("保留") });
    a.frame({ type:"end", index:1, outcome:{kind:"abandoned"} });
    a.frame({ type:"start", turn:1, step:1, attemptId:"retry" });
    a.evt("assistant/message", {turn:1, step:1, message:{content:[{type:"text", text:"保留"}]}});
    a.evt("turn/end", {turn:1, reason:{kind:"completed"}});
    assert.deepEqual(a.out, ["撤回。", "保留"]);
    assert.deepEqual(a.dropped, ["attempt"]);
  }
});

test("unhooked failed speech cannot suppress the next durable-only reply", () => {
  for (const end of [true, false]) {
    const a = speech();
    a.open();
    a.chunk(0, "作废。");
    const record = (seq, type, data) => a.s.take({type:"event", event:{seq, type, data}});
    record(43, "assistant/attempt", {turn:1, step:1});
    if (end) a.frame({ type:"end", index:1, outcome:{kind:"committed", eventType:"assistant/attempt"} });
    record(44, "assistant/message", {turn:1, step:1, message:{content:[{type:"text", text:"重试。"}]}});
    a.evt("turn/end", {turn:1, reason:{kind:"completed"}});
    assert.deepEqual(a.dropped, ["attempt"]);
    assert.deepEqual(a.out, ["作废。", "重试。"]);
  }
});

test("a replay of an already closed attempt cannot duplicate output or retire its successor", () => {
  const a = speech();
  a.open();
  const end = {type:"end",index:1,outcome:{kind:"committed",eventType:"assistant/message"}};
  a.chunk(0, "第一步。");
  a.frame(end);
  a.frame({type:"start",turn:1,step:2,attemptId:"next"});
  a.frame({type:"start",turn:1,step:1});
  a.chunk(0, "重复。");
  a.frame(end);
  a.frame({type:"chunk",index:0,attemptId:"next",chunk:delta("第二步。")});
  a.frame({...end,attemptId:"next"});
  assert.deepEqual(a.out, ["第一步。","第二步。"]);
  assert.deepEqual(a.dropped, []);
});

test("full mode reads past 600 and batches repeated short clauses, keeping early first speech", () => {
  for (const words of ["甲".repeat(900), "句。".repeat(800), "正文🙂".repeat(400)]) {
    const a = speech();
    a.s.setSpeechMode("full");
    a.open();
    let index = 0;
    for (const ch of words.split("")) a.chunk(index++, ch);
    assert.ok(a.out.length > 0 && a.out.length < 50);
    a.frame({ type:"end",index,outcome:{kind:"committed",eventType:"assistant/message"} });
    assert.equal(a.out.join(""), words);
    assert.ok(a.out.every(s => s.isWellFormed() && s.length <= 110));
  }
});

test("streaming and whole-utterance barge-in retain every voiced frame even with a small configured buffer", () => {
  for (const stream of [false,true]) for (const [preRollMs,bargeInConfirmMs] of [[120,240],[480,600],[120,243]]) {
    const received = [];
    const accept = frames => received.push(...(frames || []).filter(frame => frame[0] > 0));
    const d = new audio.Detector({...defaultAudio,preRollMs,bargeInConfirmMs}, 16000, {
      isPlaying:()=>true, duck(){}, start:accept, end:accept, ...(stream && {chunk:accept}),
    });
    const sent = Array.from({length:40},(_,i)=>new Float32Array(320).fill(.1+i/1000));
    for (const frame of sent) d.push(frame);
    for (let i=0;i<80;i++) d.push(new Float32Array(320));
    assert.deepEqual(received, sent);
  }
});

test("a committed durable record recovers unhooked missing deltas, block-only text and missing tails once", () => {
  for (const kind of ["gap", "tail", "block", "noEnd", "prefix"]) {
    const f = speech();
    f.open();
    const words = "第一句。第二句。";
    if (kind === "prefix") f.chunk(0, "第一句。第");
    if (kind === "block") f.frame({type:"chunk", index:0, chunk:{type:"block-end",block:{type:"text",text:words}}});
    if (!["tail","block"].includes(kind)) f.chunk(2, "不能拼接的残稿。");
    const message = {turn:1, step:1, message:{content:[{type:"text", text:words}]}};
    f.evt("assistant/message", message);
    if (kind !== "noEnd") f.frame({
      type:"end", index:kind === "block" ? 1 : 3, outcome:{kind:"committed",eventType:"assistant/message",seq:42},
    });
    if (kind !== "noEnd") {
      assert.equal(f.out.join(""), words, kind);
      f.evt("assistant/message", message);
    }
    f.evt("turn/end",{turn:1, reason:{kind:"completed"}});
    assert.equal(f.out.join(""), words, kind);
    if (kind === "prefix") assert.deepEqual(f.dropped, []);
  }
});

test("a missing unhooked chunk must not admit unconfirmed, unrelated or interrupted speech", () => {
  for (const kind of ["abandoned", "failure", "mismatch", "reset", "interrupt", "mixed", "wrongStep", "noRecord"]) {
    const f = speech();
    f.open();
    f.chunk(2, "残稿。");
    if (kind !== "noRecord") f.evt(kind === "failure" ? "assistant/attempt" : "assistant/message", {
      turn:1, step:kind === "wrongStep" ? 2 : 1, message:{content:[{type:"text",text:"禁止补读。"}]},
    });
    if (kind === "reset") f.s.take({type:"snapshot"});
    if (kind === "interrupt") f.s.interrupt(1);
    if (kind === "mixed") f.evt("user/message",{source:{kind:"user",rpcId:"typed"}});
    f.frame({ type:"end",index:3,outcome:{
      kind:kind === "abandoned" ? "abandoned" : "committed",
      eventType:"assistant/message", seq:kind === "mismatch" ? 99 : 42,
    }});
    f.evt("turn/end", {turn:1, reason:{kind:"completed"}});
    assert.deepEqual(f.out, [], kind);
    assert.deepEqual(f.dropped, ["attempt"], kind);
  }
});
