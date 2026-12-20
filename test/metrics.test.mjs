import assert from "node:assert/strict";
import test from "node:test";
import { CallMetrics } from "../src/host/metrics.mjs";
import { clientLoader } from "./helpers/client-loader.mjs";

function metrics(media = true, limit = 120) {
  const reports = [];
  let clock = 0;
  const m = new CallMetrics(media, report => reports.push(report), limit, () => clock);
  return { m, reports, step: ms => { clock += ms; } };
}

test("one Host timing spans the first ASR chunk through delayed downstream TTS, even after turn end", () => {
  const { m, reports, step } = metrics();
  const key = "private-request";
  m.begin(key, 1, "stream");
  step(400);
  m.begin(key, 1, "stream");
  step(60);
  m.mark(key, 1, "asr");
  step(10);
  m.mark(key, 1, "prompt");
  step(12);
  m.admitted(key);
  step(30);
  m.mark(key, 1, "voice");
  step(40);
  m.sentence(key, 1, "private-sentence", "private-attempt", 12, "brief", "summary");
  step(50);
  m.mark(key, 1, "text");
  m.generated(key, 1, true);
  assert.deepEqual(reports, []);
  step(10);
  const audio = m.tts(key, 1, "private-sentence", 24000);
  assert.equal(m.tts(key, 1, "private-sentence"), undefined);
  step(60);
  audio.byte(1);
  step(20);
  audio.byte(47999);
  audio.end();
  m.close();
  assert.deepEqual(reports, [{
    input: "stream", result: "audio", asrMs: 460, promptMs: 470, queueMs: 12,
    speechMode: "brief", speechSource: "summary", speechChars: 12, speechSegments: 1,
    audioSegments: 1, pcmMs: 1000,
    llmWaitMs: 42, firstVoiceMs: 42, firstTextMs: 132, sentenceMs: 82,
    generatedMs: 132, ttsStartMs: 612, ttsQueueMs: 60, ttsTtfbMs: 60,
    ttfaMs: 672, bargeMs: null, dropMs: null, totalMs: 692,
  }]);
  assert.doesNotMatch(JSON.stringify(reports), /private/);
});

test("speech diagnostics count retained PCM and allowed categories only, even across a retry", () => {
  const { m, reports } = metrics();
  m.begin("id", 1, "wav");
  m.mark("id", 1, "prompt", "brief");
  m.sentence("id", 1, "withdrawn", "private", 999, "full", "body");
  const removed = m.tts("id", 1, "withdrawn", 24000);
  removed.byte(96000);
  m.drop("private");
  m.sentence("id", 1, "first", "a", 7, "brief", "summary");
  m.sentence("id", 1, "second", "b", 11, "brief", "record");
  const audio = m.tts("id", 1, "first", 16000);
  audio.byte(321);
  audio.byte(1279);
  audio.end();
  audio.byte(10000);
  removed.end();
  m.tts("id", 1, "second", 16000).end("tts_error");
  m.generated("id", 1, true);
  const [r] = reports;
  assert.deepEqual([r.speechMode, r.speechSource, r.speechChars, r.speechSegments,
    r.audioSegments, r.pcmMs, r.result], ["brief", "mixed", 18, 2, 1, 50, "partial"]);
  m.begin("private", 2, "text");
  m.mark("private", 2, "prompt", "full");
  m.sentence("private", 2, "private", "private", "private", "private", "private");
  m.generated("private", 2, true);
  m.close();
  assert.equal(reports[1].speechMode, "full");
  assert.equal(reports[1].speechSource, null);
  assert.doesNotMatch(JSON.stringify(reports), /private/);
});

test("discarded audio cannot set the TTS latency of a replacement, duplicate completions are harmless", () => {
  const { m, reports, step } = metrics();
  m.begin("r", 1, "text");
  m.sentence("r", 1, "old", "old");
  const old = m.tts("r", 1, "old");
  step(1);
  old.byte();
  m.drop("old");
  step(5);
  m.sentence("r", 1, "new", "new");
  m.sentence("r", 1, "tail", "new");
  const replaced = m.tts("r", 1, "new");
  m.generated("r", 1, true);
  old.end("cancelled");
  step(42);
  replaced.byte();
  replaced.end();
  assert.deepEqual(reports, []);
  m.tts("r", 1, "tail").end("tts_error");
  replaced.end();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].result, "partial");
  assert.equal(reports[0].dropMs, 1);
  assert.equal(reports[0].ttfaMs, 48);
  assert.equal(reports[0].ttsTtfbMs, 42);
  assert.equal(reports[0].asrMs, null);
});

test("metrics separate no audio, interrupted, expired, stale epoch, failed and closed requests", () => {
  const { m, reports, step } = metrics();
  m.begin("r", 0, "wav");
  m.sentence("r", 0, "intro", 1);
  const old = m.tts("r", 0, "intro");
  step(8);
  m.interrupt();
  m.begin("r", 1, "text");
  m.generated("r", 0, true);
  old.byte();
  old.end();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].bargeMs, 8);
  m.generated("r", 1, true);
  m.begin("next", 2, "stream");
  m.sentence("next", 2, "never", 2);
  m.generated("next", 2, true);
  step(120000);
  m.expire();
  for (const result of ["cancelled", "tts_error", undefined]) {
    m.begin("r", 3, "stream");
    m.sentence("r", 3, "empty", 4);
    m.tts("r", 3, "empty").end(result);
    m.generated("r", 3, true);
  }
  m.begin("end", 4, "wav");
  m.close();
  m.close();
  assert.deepEqual(reports.map(r => r.result), [
    "interrupted", "no_audio", "expired", "cancelled", "tts_error", "no_audio", "closed",
  ]);
  assert.ok(reports.every(r => r.ttfaMs === null));
});

test("metrics bound active requests and sentence counts and tolerate failed diagnostics", () => {
  const { m, reports } = metrics(true, 2);
  for (let i = 0; i < 40; i++) m.begin(String(i), 4, "text");
  for (let i = 0; i < 3; i++) m.sentence("39", 4, i, "reply");
  assert.deepEqual(reports.map(r => r.result), Array(9).fill("evicted"));
  m.close();
  assert.equal(reports.length, 40);
  const noLogger = new CallMetrics(false, () => { throw Error("sink unavailable"); }, 120);
  noLogger.begin("x", 1, "text");
  assert.doesNotThrow(() => noLogger.generated("x", 1, true));
});

test("client reports same-clock whole-PCM acceptance, including VAD silence and camera preparation", () => {
  const logs = [], display = [];
  let now = 1700;
  const { playbackTiming, bargeTiming } = clientLoader({
    console: { debug: (tag, value) => logs.push({ ...value }) },
    performance: { now: () => now },
  })("./timing.cjs");
  const turn = { id: "private", voicedAt: 0, endedAt: 1360, sentAt: 1400 };
  const playback = playbackTiming(turn, () => true, value => display.push(value));
  playback.firstPcm();
  now += 40;
  playback.firstPlay();
  playback.firstPlay();
  playback.empty();
  bargeTiming({ at: 1500, duck: 1520 }, 1730);
  assert.deepEqual(display, [1740]);
  assert.deepEqual(logs, [
    { result: "play", firstAudioMs: 1740, silenceMs: 1360, preparationMs: 40, submitToPcmMs: 300, pcmToPlayMs: 40 },
    { result: "barge", duckMs: 20, confirmMs: 230, stopMs: 240 },
  ]);
  playbackTiming(turn, () => false, () => assert.fail()).firstPlay();
  playbackTiming(null, () => true, () => assert.fail()).firstPlay();
  assert.equal(logs.length, 2);
});
