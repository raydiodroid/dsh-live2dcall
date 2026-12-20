import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import { Calls } from "../src/host/calls.mjs";
import { TaskLedger } from "../src/host/tasks.mjs";
import { registerRoutes } from "../src/host/routes.mjs";
import { resolveSettings } from "../src/host/config.mjs";
import { transcribe } from "../src/host/media.mjs";
import { applyAsrGlossary } from "../src/host/asr-text.mjs";
import { HEARTBEAT_INTERVAL_MS, SPEAKING_HANGOVER_MS, isBackchannel } from "../src/host/call-contract.mjs";
import audio from "../src/client/audio.cjs";
import { clientLoader } from "./helpers/client-loader.mjs";

function hostFixture(t, {
  asr = "stream-asr",
  config = {},
  chunk = () => Response.json({ text: "完整发言" }),
  wavText = "完整发言",
  bridge = {},
} = {}) {
  const routes = new Map(), prompts = [], audioFetches = [];
  const project = { id: "demo", sessionIds: ["A", "B"] };
  const ctx = {
    effect: register => register(),
    connection: { fetch: { register: r => routes.set(r.path, r) } },
    workspaceRegistry: { list: () => [project], get: () => project, archivedSessionIds: [] },
    agentDefaultModel: { currentSelection: () => ({ provider: "example", model: "chat" }) },
    sessionController: {
      resolveAgent: id => ({ agent: { model: { current: () => null }, session: { header: { id } } } }),
      async *follow({ address }, signal) {
        yield { type: "snapshot", header: { id: address.sessionId } };
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      },
      async prompt(request) { prompts.push(request); },
    },
  };
  const calls = new Calls(ctx, {
    connections: {
      "voice-asr": { baseUrl: "http://localhost", path: asr === "stream-asr" ? "/chunk" : "/v1/audio/transcriptions", adapter: asr },
      "voice-tts": { baseUrl: "http://localhost", path: "/v1/audio/speech", adapter: "http-pcm-tts" },
    },
    ...config,
  }, new Map(), new TaskLedger(new Map()));
  registerRoutes(ctx, calls, {});

  let mic, onOutput;
  let now = 10_000, timerSeq = 0;
  const timers = new Map();
  const schedule = (fn, ms) => {
    const id = ++timerSeq;
    timers.set(id, { at: now + Math.max(0, ms || 0), fn });
    return id;
  };
  const cancelTimer = id => timers.delete(id);
  async function advanceTime(ms) {
    const end = now + ms;
    for (;;) {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      timers.delete(next[0]);
      now = next[1].at;
      next[1].fn();
      await tick();
    }
    now = end;
    await tick();
  }

  const played = [];
  const transport = {
    async fetch(url, options) {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/audio")) {
        const id = parsed.searchParams.get("id");
        audioFetches.push(id);
      }
      return routes.get(parsed.pathname).fetch(new Request(url, options));
    },
  };
  const origFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async req => {
    const path = new URL(req.url).pathname;
    if (path === "/abort") return Response.json({});
    if (path === "/chunk") return chunk(req);
    if (path === "/v1/audio/transcriptions") {
      const text = typeof wavText === "function" ? await wavText(req) : wavText;
      return Response.json({ text });
    }
    if (path === "/v1/audio/speech") {
      const body = await req.json();
      played.push(body.input);
      return new Response(new Uint8Array([1, 2, 3, 4]), { headers: { "content-type": "audio/pcm" } });
    }
    return origFetch(req);
  });

  const { Phone } = clientLoader({
    crypto, AbortSignal, AbortController, URL, URLSearchParams, btoa,
    setTimeout: schedule, clearTimeout: cancelTimer,
    performance: { now: () => now },
    Date: { now: () => now },
    document: { baseURI: "https://fixture.invalid/" },
    localStorage: { getItem: () => null, setItem() {} },
    __DSH_TRANSPORT__: transport,
    __LIVE2DCALL_NATIVE_AUDIO__: {
      sampleRate: 16000,
      reversibleDuck: true,
      start() {},
      stop() {},
      setDuck() {},
      onMicFrame(cb) { mic = cb; return () => { mic = null; }; },
      onOutputLevel(cb) { onOutput = cb; return () => { onOutput = null; }; },
      async playPcmChunk() { return { accepted: true }; },
      stopPlayback() {},
      ...bridge,
    },
  })("./phone.cjs");

  const phone = new Phone();
  t.after(() => {
    phone.end();
    calls.dispose();
  });
  const dial = async (anchor = "A", media = true) => {
    void phone.dial(anchor, "current", media);
    await tick();
    return phone.call;
  };
  const pushFrames = (count, level) => {
    for (let i = 0; i < count; i++) mic(new Float32Array(320).fill(level));
  };
  return { phone, calls, dial, pushFrames, advanceTime, prompts, played, audioFetches, timers, onOutput: () => onOutput, now: () => now };
}

test("speaking-period gate holds async results/heartbeats during speech and hangover, and terminal result overrides heartbeat", async t => {
  const f = hostFixture(t, { asr: "wav-body-asr", wavText: "" });
  const client = await f.dial("A", true);
  const c = f.calls.active;

  // User starts speaking in free-mic (6 frames = 120ms confirms start).
  f.pushFrames(6, 0.1);
  await tick();
  assert.equal(client.listening, true);

  // While user is still speaking, two heartbeats and then a settled result arrive on the active epoch.
  f.calls.sayHeartbeat(c, "还在跑测试，已 12 秒。", c.epoch, null);
  f.calls.sayHeartbeat(c, "还在跑测试，已 24 秒。", c.epoch, null);
  f.calls.say(c, "后台构建完成了。", c.epoch, "result-9", null, { kind: "result", source: "stream" });
  await tick();

  // Nothing may play or fetch TTS while user is still speaking.
  assert.deepEqual(f.played, []);
  assert.deepEqual(f.audioFetches, []);

  // User stops speaking cleanly via silence (silenceMs = 1350ms -> 68 silent frames),
  // but test explicit short hangover by setting voicedAt right before end.
  client.voicedAt = f.now();
  f.pushFrames(68, 0);
  await tick();
  // Immediately after end (0ms into 800ms hangover), result-9 is STILL held.
  assert.deepEqual(f.played, []);

  // Halfway through hangover (400ms): still held.
  await f.advanceTime(SPEAKING_HANGOVER_MS / 2);
  assert.deepEqual(f.played, []);

  // Past hangover (800ms): result-9 flushes and plays; both stale heartbeats were overridden and never played.
  await f.advanceTime(SPEAKING_HANGOVER_MS);
  assert.deepEqual(f.played, ["后台构建完成了。"]);
  assert.deepEqual(Array.from(f.phone.state.history, h => h.text), ["后台构建完成了。"]);
});

test("VAD onset holds unsolicited decision prompt through onset and hangover without losing it", async t => {
  const f = hostFixture(t, { asr: "wav-body-asr", wavText: "" });
  await f.dial("A", true);
  const c = f.calls.active;

  // 2 frames (40ms) enters VAD onset (loud > 0) without reaching confirmMs (120ms).
  f.pushFrames(2, 0.1);
  assert.equal(f.phone.call.onsetActive, true);
  f.calls.say(c, "有一项需要你决定，请打开原会话查看。", c.epoch, "decision-1", null, { kind: "decision", source: "notice" });
  await tick();
  assert.deepEqual(f.played, []);

  // Onset cancels on silence; decision waits out the 800ms hangover.
  f.pushFrames(1, 0);
  await tick();
  assert.equal(f.phone.call.onsetActive, false);
  assert.deepEqual(f.played, []);

  await f.advanceTime(SPEAKING_HANGOVER_MS - 10);
  assert.deepEqual(f.played, []);

  await f.advanceTime(20);
  assert.deepEqual(f.played, ["有一项需要你决定，请打开原会话查看。"]);
});

for (const asr of ["wav-body-asr", "stream-asr"]) {
  test("thinking-phase 120ms noise never kills an in-flight reply in " + asr + " mode", async t => {
    const asrGate = Promise.withResolvers();
    let replyRequestId;
    const f = hostFixture(t, {
      asr,
      wavText: () => asrGate.promise,
      chunk: async req => req.headers.get("x-asr-final") === "1"
        ? Response.json({ text: await asrGate.promise })
        : Response.json({ partial: "" }),
    });
    const client = await f.dial("A", true);
    const c = f.calls.active;
    c.native.prompt = async req => { replyRequestId = req.requestId; };

    // Submit first turn so client enters thinking state (not playing yet).
    f.phone.text("帮我查一下日志");
    await tick();
    const epochBefore = client.epoch;
    assert.equal(f.phone.state.thinking, true);
    assert.ok(replyRequestId);

    // 120ms cough confirms free-mic start while thinking && !playing.
    f.pushFrames(6, 0.1);
    await tick();
    assert.equal(client.listening, true);
    assert.equal(client.epoch, epochBefore, "must not advance epoch before ASR confirms real speech");
    assert.equal(c.epoch, epochBefore);

    // The in-flight reply arrives while the cough is being captured!
    f.calls.say(c, "日志里没有报错。", c.epoch, "reply-1", replyRequestId);
    f.calls.turnEnd(c, c.epoch, replyRequestId);
    await tick();
    // Held while listening, not dropped and not playing over the user.
    assert.deepEqual(f.played, []);

    // Cough ends -> ASR returns empty text.
    f.pushFrames(68, 0);
    await tick();
    asrGate.resolve("");
    await tick();

    // Epoch stayed intact and the held reply immediately plays!
    assert.equal(client.epoch, epochBefore);
    assert.equal(c.epoch, epochBefore);
    assert.deepEqual(f.played, ["日志里没有报错。"]);
  });

  test("thinking-phase real speech advances epoch on confirmation and handles early events in " + asr + " mode", async t => {
    const receiptGate = Promise.withResolvers();
    let count = 0;
    const f = hostFixture(t, {
      asr,
      wavText: "等等，改成跑单测",
      chunk: req => req.headers.get("x-asr-final") === "1"
        ? Response.json({ text: "等等，改成跑单测" })
        : Response.json({ partial: "等等" }),
    });
    const client = await f.dial("A", true);
    const c = f.calls.active;
    c.native.prompt = async req => {
      count++;
      if (count === 2) {
        // Simulate new reply arriving via /events BEFORE the utterance HTTP response returns.
        f.calls.say(c, "好的，改跑单测。", c.epoch, "reply-2", req.requestId);
        f.calls.turnEnd(c, c.epoch, req.requestId);
        await receiptGate.promise;
      }
    };

    f.phone.text("帮我查一下日志");
    await tick();
    const epochBefore = client.epoch;
    assert.equal(f.phone.state.thinking, true);

    f.pushFrames(6, 0.1);
    await tick();
    // Stale reply from Q1 arrives while user is speaking Q2.
    f.calls.say(c, "旧回复应该被丢弃。", c.epoch, "reply-1", client.turn.id);
    await tick();
    f.pushFrames(68, 0);
    await tick();

    // Even before HTTP receipt returns, Q2's reply on the promoted epoch plays and Q1 is discarded!
    assert.equal(client.epoch, epochBefore + 1);
    assert.deepEqual(f.played, ["好的，改跑单测。"]);
    receiptGate.resolve();
    await tick();
    assert.deepEqual(Array.from(f.phone.state.history, h => [h.role, h.text]), [
      ["user", "帮我查一下日志"],
      ["user", "等等，改成跑单测"],
      ["assistant", "好的，改跑单测。"],
    ]);
  });
}

test("backchannel filter ignores fillers during playback/trailing statement, preserves question answers and PTT", async t => {
  assert.equal(isBackchannel("嗯。", "playing"), true);
  assert.equal(isBackchannel("好的！", "playing"), true);
  assert.equal(isBackchannel("不对", "playing"), false);
  assert.equal(isBackchannel("嗯", "trailing"), true);
  assert.equal(isBackchannel("好", "trailing"), false);

  let nextText = "嗯。";
  const f = hostFixture(t, { asr: "wav-body-asr", wavText: () => nextText });
  const client = await f.dial("A", true);
  const c = f.calls.active;

  // 1. After a non-question statement finishes, trailing "嗯" within 2.5s is ignored.
  f.calls.say(c, "已经帮你修好了。", c.epoch, "r1");
  await tick();
  assert.deepEqual(f.played, ["已经帮你修好了。"]);

  nextText = "嗯。";
  f.pushFrames(6, 0.1);
  f.pushFrames(68, 0);
  await tick();
  assert.equal(f.prompts.length, 0);
  assert.equal(f.phone.state.notice, "已忽略附和词");

  // 2. After a non-question statement, affirmative "好" IS delivered (not swallowed!).
  nextText = "好";
  f.pushFrames(6, 0.1);
  f.pushFrames(68, 0);
  await tick();
  assert.equal(f.prompts.length, 1);
  assert.equal(f.prompts[0].content[0].text, "好");

  // 3. After a question from the assistant, even "嗯" IS delivered as an answer!
  f.calls.say(c, "需要顺便跑测试吗？", c.epoch, "r2");
  await tick();
  nextText = "嗯";
  f.pushFrames(6, 0.1);
  f.pushFrames(68, 0);
  await tick();
  assert.equal(f.prompts.length, 2);
  assert.equal(f.prompts[1].content[0].text, "嗯");

  // 4. During active playback, "好的" is ignored as a backchannel (does not fire an LLM turn).
  const holdPlay = Promise.withResolvers();
  client.device.native.playPcmChunk = async () => {
    f.onOutput()?.(0.5, true);
    await holdPlay.promise;
    return { accepted: true };
  };
  f.calls.say(c, "正在给你解释第一部分和第二部分。", c.epoch, "r3");
  await tick();
  assert.equal(client.device.playbackState, "playing");
  nextText = "好的";
  // Barge-in during playback needs bargeInConfirmMs (240ms = 12 frames) at >= 0.048.
  f.pushFrames(12, 0.12);
  holdPlay.resolve();
  f.pushFrames(68, 0);
  await tick();
  assert.equal(f.prompts.length, 2, "mid-playback backchannel must not submit to DSH");
  assert.equal(f.phone.state.notice, "已忽略附和词");

  // 5. In PTT mode, explicit "嗯" is NEVER filtered.
  f.phone.setTalkMode("ptt");
  nextText = "嗯";
  f.phone.pttStart();
  f.pushFrames(8, 0.1);
  f.phone.pttStop();
  await tick();
  assert.equal(f.prompts.length, 3);
  assert.equal(f.prompts[2].content[0].text, "嗯");
});

test("Host 12s tool heartbeat is ephemeral, caps to 1 pending, spares BriefBudget/metrics, and is overridden by final reply", async t => {
  const logs = [];
  const f = hostFixture(t, { config: { speech: { heartbeatMs: 40 } } });
  f.calls.ctx.logger = { debug: (...args) => logs.push(args) };
  await f.dial("A", true);
  const c = f.calls.active;

  // Verify default heartbeatMs is 12_000 when unspecified.
  assert.equal(resolveSettings({}, "demo", false).speech.heartbeatMs, HEARTBEAT_INTERVAL_MS);
  assert.equal(resolveSettings({ speech: { heartbeatMs: 0 } }, "demo", false).speech.heartbeatMs, 0);

  let reqId;
  c.native.prompt = async req => {
    reqId = req.requestId;
    c.stream.durable({ type: "turn/start", data: { turn: 1 } });
    c.stream.durable({ type: "user/message", data: { source: { kind: "user", rpcId: req.requestId } } });
    c.stream.durable({ type: "tool/call", data: { name: "bash" } });
  };
  f.phone.text("跑一下测试");
  await tick();
  assert.equal(f.phone.state.thinking, true);

  // Wait for first heartbeat (~40ms).
  await delay(65);
  await tick();
  const hbEvents = c.events.filter(e => e.type === "sentence" && e.kind === "heartbeat");
  assert.ok(hbEvents.length >= 1);
  assert.equal(hbEvents[0].ephemeral, true);
  assert.match(hbEvents[0].text, /还在跑命令，已经过了\d+秒，再等我一下。/);
  // Must not pollute history, assistantText, BriefBudget, speechCount, or settle the turn.
  assert.equal(c.speechCount, 0);
  assert.equal(f.phone.state.thinking, true);
  assert.deepEqual(Array.from(f.phone.state.history, h => h.role), ["user"]);
  assert.equal(f.phone.state.assistantText, "");

  // Emit a final two-sentence reply -> must get full 2-sentence BriefBudget AND cancel heartbeat timer.
  c.stream.durable({
    type: "assistant/message",
    seq: 5,
    data: {
      turn: 1,
      message: { content: [{ type: "text", text: "全部通过了。一共三十条用例。" }] },
    },
  });
  c.stream.durable({ type: "turn/end", data: { reason: { kind: "completed" } } });
  await tick();

  assert.equal(c.heartbeatTimer, null);
  assert.equal(c.heartbeat, null);
  const replies = c.events.filter(e => e.type === "sentence" && e.kind === "reply").map(e => e.text);
  assert.deepEqual(replies, ["全部通过了。", "一共三十条用例。"]);
  assert.equal(f.phone.state.thinking, false);
  assert.deepEqual(Array.from(f.phone.state.history, h => [h.role, h.text]), [
    ["user", "跑一下测试"],
    ["assistant", "全部通过了。一共三十条用例。"],
  ]);

  // Metrics report must only count the real reply, never ephemeral heartbeats.
  assert.equal(logs.length, 1);
  assert.equal(logs[0][1].speechSegments, 2);
});

test("Host heartbeat caps to 1 unplayed beat, drops unplayed beat on terminal reply, and honors heartbeatMs: 0", async t => {
  // 1. Unplayed heartbeat replacement and terminal drop on Host.
  const f = hostFixture(t, { config: { speech: { heartbeatMs: 35 } } });
  const c = (await f.calls.open({ anchor: "A", mode: "current", media: true, openId: crypto.randomUUID() }), f.calls.active);
  c.stream.own("r1", 0);
  c.stream.durable({ type: "turn/start", data: { turn: 1 } });
  c.stream.durable({ type: "user/message", data: { source: { kind: "user", rpcId: "r1" } } });
  c.stream.durable({ type: "tool/call", data: { name: "pytest" } });

  await delay(95);
  const beats = c.events.filter(e => e.type === "sentence" && e.kind === "heartbeat");
  assert.ok(beats.length >= 2, "expected multiple heartbeats during long silent tool");
  assert.match(beats[0].text, /还在跑 pytest，已经过了\d+秒，再等我一下。/);
  assert.match(beats[1].text, /还在跑 pytest，已经过去\d+秒了，稍等一下就好。/);
  assert.equal(c.sayable.size, 1, "at most 1 unplayed heartbeat retained in sayable");
  const dropsBeforeReply = c.events.filter(e => e.type === "drop").map(e => e.attempt);
  assert.ok(dropsBeforeReply.includes(beats[0].attempt), "newer heartbeat drops older unplayed beat");

  const latestBeat = beats.at(-1).attempt;
  f.calls.say(c, "测试全部通过。", c.epoch, "reply-final", "r1");
  const dropsAfterReply = c.events.filter(e => e.type === "drop").map(e => e.attempt);
  assert.ok(dropsAfterReply.includes(latestBeat), "terminal reply immediately drops unplayed heartbeat");
  assert.equal(c.heartbeatPending, null);
  assert.equal(c.sayable.size, 1);
  assert.equal([...c.sayable.values()][0].text, "测试全部通过。");

  // 2. heartbeatMs: 0 disables heartbeats completely.
  f.calls.close(c);
  const fOff = hostFixture(t, { config: { speech: { heartbeatMs: 0 } } });
  await fOff.calls.open({ anchor: "A", mode: "current", media: true, openId: crypto.randomUUID() });
  const cOff = fOff.calls.active;
  cOff.stream.own("r2", 0);
  cOff.stream.durable({ type: "turn/start", data: { turn: 1 } });
  cOff.stream.durable({ type: "user/message", data: { source: { kind: "user", rpcId: "r2" } } });
  cOff.stream.durable({ type: "tool/call", data: { name: "bash" } });
  await delay(50);
  assert.equal(cOff.events.filter(e => e.kind === "heartbeat").length, 0);
});

test("Whisper prompt hotwords and project-scoped ASR glossary apply only to ASR and respect ASCII boundaries", async t => {
  // 1. Unit check on boundary safety & longest-match-first.
  const replaced = applyAsrGlossary("在 dashboard 里用 dsh 跑 open pocket 和派泰斯特", {
    dsh: "DSH",
    pocket: "POCKET",
    "open pocket": "OpenPocket",
    派泰斯特: "pytest",
  });
  assert.equal(replaced, "在 dashboard 里用 DSH 跑 OpenPocket 和pytest");

  // 2. Whisper multipart sends prompt only when configured.
  const wav = Buffer.from(audio.pcmWave([new Float32Array(800).fill(0.1)], 16000, 16000));
  const seenPrompts = [];
  t.mock.method(globalThis, "fetch", async req => {
    const form = await req.formData();
    seenPrompts.push(form.get("prompt"));
    return Response.json({ text: "用莫奇跑派泰斯特" });
  });
  const resolved = resolveSettings({
    connections: {
      "voice-asr": { baseUrl: "http://127.0.0.1:10096", adapter: "openai-multipart-asr", prompt: "DeepSeek Harness" },
      "voice-tts": { baseUrl: "http://127.0.0.1:8099" },
    },
    asr: {
      hotwords: ["Mochi2D", "pytest"],
      glossary: { 莫奇: "Mochi", 派泰斯特: "pytest" },
      workspaces: {
        demo: { hotwords: ["OpenPocket"], glossary: { 莫奇: "Mochi2D" } },
      },
    },
  }, "demo", true);
  assert.equal(resolved.asr.prompt, "DeepSeek Harness Mochi2D, pytest, OpenPocket");
  assert.deepEqual(resolved.asr.glossary, { 莫奇: "Mochi2D", 派泰斯特: "pytest" });

  await transcribe(resolved.asr, wav, new AbortController().signal, () => undefined);
  await transcribe({ ...resolved.asr, prompt: "" }, wav, new AbortController().signal, () => undefined);
  assert.deepEqual(seenPrompts, ["DeepSeek Harness Mochi2D, pytest, OpenPocket", null]);

  // 3. End-to-end Calls check: glossary fixes WAV ASR & stream partial, never touches typed POST /text.
  const f = hostFixture(t, {
    asr: "stream-asr",
    config: {
      asr: {
        workspaces: { demo: { glossary: { 莫奇: "Mochi2D", 派泰斯特: "pytest" } } },
      },
    },
    chunk: req => req.headers.get("x-asr-final") === "1"
      ? Response.json({ text: "用莫奇跑派泰斯特" })
      : Response.json({ partial: "用莫奇" }),
  });
  await f.dial("A", true);
  f.phone.setTalkMode("ptt");
  f.phone.pttStart();
  f.pushFrames(16, 0.1);
  await tick();
  assert.equal(f.phone.state.transcript, "用Mochi2D");
  f.phone.pttStop();
  await tick();
  assert.equal(f.prompts[0].content[0].text, "用Mochi2D跑pytest");

  // Typed text must stay completely untouched!
  f.phone.text("原样保留莫奇和派泰斯特");
  await tick();
  assert.equal(f.prompts[1].content[0].text, "原样保留莫奇和派泰斯特");
});

test("audit regression: FIFO reply order during tentative ASR, mute aborts tentative stream without killing reply, and unframed lead+tool starts heartbeat", async t => {
  // 1. Sentence 1 arrives during listening, Sentence 2 arrives AFTER end() while tentative ASR is still in flight -> strict FIFO!
  const asrGate = Promise.withResolvers();
  let reqId;
  const f1 = hostFixture(t, { asr: "wav-body-asr", wavText: () => asrGate.promise });
  const client1 = await f1.dial("A", true);
  const c1 = f1.calls.active;
  c1.native.prompt = async req => { reqId = req.requestId; };
  f1.phone.text("讲两部分");
  await tick();
  f1.pushFrames(6, 0.1);
  await tick();
  f1.calls.say(c1, "第一句。", c1.epoch, "r1", reqId);
  await tick();
  f1.pushFrames(68, 0); // end() -> listening=false, tentative ASR now in flight.
  await tick();
  f1.calls.say(c1, "第二句。", c1.epoch, "r1", reqId);
  f1.calls.turnEnd(c1, c1.epoch, reqId);
  await tick();
  assert.deepEqual(f1.played, [], "both sentences stay held in FIFO until tentative ASR settles");
  asrGate.resolve("");
  await tick();
  assert.deepEqual(f1.played, ["第一句。", "第二句。"]);
  assert.equal(client1.tentativePending, 0);

  // 2. Muting mid-tentative streaming utterance aborts Host ASR stream without advancing epoch or dropping reply.
  const aborts = [];
  const f2 = hostFixture(t, {
    asr: "stream-asr",
    chunk: () => Response.json({ partial: "" }),
  });
  const origFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async req => {
    if (new URL(req.url).pathname === "/abort") aborts.push(req.headers.get("x-stream-id"));
    return origFetch(req);
  });
  const client2 = await f2.dial("A", true);
  const c2 = f2.calls.active;
  let reqId2;
  c2.native.prompt = async req => { reqId2 = req.requestId; };
  f2.phone.text("在查什么");
  await tick();
  const epochBefore = client2.epoch;
  f2.pushFrames(16, 0.1); // triggers tentative stream chunk 1
  await tick();
  assert.equal(c2.asrStreams.size, 1);
  f2.phone.mute();
  await tick();
  assert.equal(client2.epoch, epochBefore, "muting tentative stream must not advance epoch");
  assert.equal(c2.epoch, epochBefore);
  assert.equal(c2.asrStreams.size, 0, "Host ASR stream must be aborted cleanly");
  assert.equal(aborts.length, 1);
  f2.calls.say(c2, "还在正常回复。", c2.epoch, "r2", reqId2);
  await tick();
  assert.deepEqual(f2.played, ["还在正常回复。"]);

  // 3. Unframed assistant/message with BOTH lead text and tool-call still starts the heartbeat timer!
  const f3 = hostFixture(t, { config: { speech: { heartbeatMs: 35 } } });
  await f3.calls.open({ anchor: "A", mode: "current", media: true, openId: crypto.randomUUID() });
  const c3 = f3.calls.active;
  c3.stream.own("r3", 0);
  c3.stream.durable({ type: "turn/start", data: { turn: 1 } });
  c3.stream.durable({ type: "user/message", data: { source: { kind: "user", rpcId: "r3" } } });
  c3.stream.durable({
    type: "assistant/message",
    seq: 9,
    data: {
      turn: 1,
      message: {
        content: [
          { type: "text", text: "我先跑一下测试。" },
          { type: "tool-call", name: "bash" },
        ],
      },
    },
  });
  await delay(60);
  assert.ok(c3.events.some(e => e.type === "sentence" && e.text === "我先跑一下测试。"));
  assert.ok(c3.events.some(e => e.type === "sentence" && e.kind === "heartbeat" && /还在跑命令/.test(e.text)));
});
