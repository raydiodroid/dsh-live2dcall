import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { Phone } from "../src/client/phone.cjs";
import { Calls } from "../src/host/calls.mjs";
import { TaskLedger } from "../src/host/tasks.mjs";
import { registerRoutes } from "../src/host/routes.mjs";

// Phone -> registered DSH routes -> real ASR request formatter. Only the two
// ends (native bridge, upstream service) and the DSH session are synthetic.
function fixture(t, { bridge = {}, asr = "stream-asr", chunk = () => Response.json({ text: "完整发言" }) } = {}) {
  const routes = new Map(), prompts = [], chunks = [], aborts = [];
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
  const calls = new Calls(ctx, { connections: {
    "voice-asr": { baseUrl: "http://localhost", path: "/chunk", adapter: asr },
    "voice-tts": { baseUrl: "http://localhost" },
  } }, new Map(), new TaskLedger(new Map()));
  registerRoutes(ctx, calls, {});
  let mic;
  const globals = {
    document: { baseURI: "https://fixture.invalid/" },
    localStorage: { getItem: () => null, setItem() {} },
    __LIVE2DCALL_NATIVE_AUDIO__: {
      sampleRate: 16000, start() {}, stop() {},
      onMicFrame(cb) { mic = cb; return () => { mic = null; }; },
      ...bridge,
    },
    __DSH_TRANSPORT__: {
      async fetch(url, options) {
        return routes.get(new URL(url).pathname).fetch(new Request(url, options));
      },
    },
    async fetch(req) {
      const id = req.headers.get("x-stream-id");
      if (new URL(req.url).pathname === "/abort") {
        aborts.push(id);
        return Response.json({});
      }
      chunks.push({ id, final: req.headers.get("x-asr-final") === "1", signal: req.signal });
      return chunk(chunks.length, req);
    },
  };
  const restore = [];
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    restore.push(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    });
  }
  const phone = new Phone();
  phone.setTalkMode("ptt");
  const dial = async (anchor = "A", media = true) => {
    void phone.dial(anchor, "current", media);
    await tick();
    return phone.call;
  };
  const start = () => {
    phone.pttStart();
    const u = phone.call.asr;
    mic(new Float32Array(5120).fill(0.1));
    mic(new Float32Array(5120).fill(0.1));
    return u;
  };
  t.after(() => {
    phone.end();
    calls.dispose();
    for (const reset of restore) reset();
  });
  return { phone, calls, dial, start, chunks, aborts, prompts };
}

test("P1-03 redial waits for late native start and both releases before handing off the bridge", async t => {
  const permission = Promise.withResolvers(), release = Promise.withResolvers();
  const events = [];
  let running = false;
  const { phone, dial } = fixture(t, { bridge: {
    async start() {
      events.push("start");
      if (events.length === 1) await permission.promise;
      running = true;
    },
    async stop() {
      events.push("stop");
      if (events.length === 3) await release.promise;
      running = false;
    },
  } });
  const first = await dial();
  phone.end();
  first.device.close();
  await dial("B");
  assert.equal(phone.state.phase, "dialing");
  assert.deepEqual(events, ["start", "stop"]);
  permission.resolve();
  await tick();
  assert.deepEqual(events, ["start", "stop", "stop"]);
  release.resolve();
  await tick();
  assert.deepEqual(events, ["start", "stop", "stop", "start"]);
  assert.equal(phone.state.sessionId, "B");
  assert.equal(phone.state.phase, "active");
  assert.equal(running, true);
  first.device.close();
  assert.equal(running, true);
  phone.end();
  assert.equal(running, false);
});

for (const reason of ["mute", "mode", "interrupt", "hangup"]) {
  test("P1-02 cancels queued PCM and discards a late partial on " + reason, async t => {
    const first = Promise.withResolvers();
    const { dial, phone, start, chunks, aborts, prompts, calls } = fixture(t, { chunk: () => first.promise });
    const client = await dial();
    const call = calls.active;
    const u = start();
    await tick();
    assert.equal(chunks.length, 1);
    assert.equal(call.asrStreams.size, 1);
    if (reason === "mute") phone.mute();
    if (reason === "mode") phone.setTalkMode("free");
    if (reason === "interrupt") phone.interrupt();
    if (reason === "hangup") phone.end();
    assert.equal(client.asr, null);
    assert.ok(u.abort.signal.aborted);
    assert.equal(u.failed, true);
    first.resolve(Response.json({ partial: "迟到的识别结果" }));
    await u.chain;
    await tick();
    assert.ok(chunks[0].signal.aborted);
    assert.equal(chunks.length, 1);
    assert.equal(call.asrStreams.size, 0);
    assert.equal(phone.state.transcript, "");
    assert.deepEqual(prompts, []);
    assert.deepEqual(aborts, [chunks[0].id]);
  });
}

for (const failure of [2, 3]) {
  test("P1-02 failed ASR chunk " + failure + " stops the chain and aborts exactly once", async t => {
    const f = fixture(t, { chunk: n => n === failure
      ? new Response("", { status: 502 }) : Response.json({ text: "不完整" }) });
    await f.dial();
    const u = f.start();
    f.phone.pttStop();
    await u.chain;
    assert.equal(f.chunks.length, failure);
    assert.deepEqual(f.prompts, []);
    assert.ok(u.failed);
    assert.ok(u.abort.signal.aborted);
    assert.match(f.phone.state.notice, /502/);
    assert.equal(f.calls.active.asrStreams.size, 0);
    f.phone.end();
    await tick();
    assert.deepEqual(f.aborts, [f.chunks[0].id]);
  });
}

test("P2-10 V4 ASR uses one opaque upstream ID per utterance and keeps final pending until success", async t => {
  const final = Promise.withResolvers();
  const f = fixture(t, { chunk: n => n === 3 ? final.promise : Response.json({ text: "下一句" }) });
  const client = await f.dial();
  const first = f.start();
  f.phone.pttStop();
  await tick();
  assert.equal(f.calls.active.asrStreams.size, 1);
  const streamId = f.chunks[0].id;
  assert.match(streamId, /^[0-9a-f-]{36}$/);
  assert.ok(!streamId.includes(client.key) && !streamId.includes(first.id));
  assert.ok(f.chunks.every(c => c.id === streamId));
  assert.deepEqual(f.chunks.map(c => c.final), [false, false, true]);
  final.resolve(Response.json({ text: "完整发言" }));
  await first.chain;
  assert.equal(f.calls.active.asrStreams.size, 0);
  assert.equal(f.prompts.length, 1);
  assert.equal(f.prompts[0].content[0].text, "完整发言");
  const second = f.start();
  await second.chain;
  assert.notEqual(f.chunks[3].id, streamId);
  f.phone.mute(); // No HTTP request in flight. The upstream still needs aborting.
  await tick();
  assert.deepEqual(f.aborts, [f.chunks[3].id]);
});

test("P1-02 a timed-out final and a retried final cannot reopen a failed stream", async t => {
  const f = fixture(t, { chunk: n => {
    if (n === 2) throw new DOMException("timeout", "TimeoutError");
    return Response.json({ partial: "partial" });
  } });
  await f.dial();
  const c = f.calls.active;
  const push = isFinal => f.calls.pushAsrChunk(c, {
    id: "turn", epoch: 1, pcm: Buffer.alloc(2), isFinal,
  }, new AbortController().signal);
  await push(false);
  await assert.rejects(push(true), { name: "TimeoutError" });
  assert.equal((await push(true)).stale, true);
  f.calls.close(c);
  assert.equal(f.chunks.length, 2);
  assert.deepEqual(f.aborts, [f.chunks[0].id]);
  assert.equal(f.prompts.length, 0);
});

test("P1-02 a rejected chunk body releases only the current stream, once", async t => {
  const f = fixture(t);
  const client = await f.dial();
  const call = f.calls.active;
  const u = f.start();
  await u.chain;
  const send = epoch => globalThis.__DSH_TRANSPORT__.fetch("https://fixture.invalid/api/dsh-live2dcall/asr/chunk", {
    method: "POST", body: new Uint8Array(512 * 1024 + 1),
    headers: {
      "x-dsh-phone-call": client.key, "x-utterance-id": u.id,
      "x-playback-epoch": String(epoch), "content-type": "application/octet-stream",
    },
  });
  assert.equal((await send(u.epoch - 1)).status, 413);
  assert.equal(call.asrStreams.size, 1);
  assert.equal((await send(u.epoch)).status, 413);
  assert.equal(call.asrStreams.size, 0);
  f.phone.end();
  await tick();
  assert.deepEqual(f.aborts, [f.chunks[0].id]);
  assert.deepEqual(f.prompts, []);
});

test("P1-02 an already cancelled chunk neither advances playback nor starts a new service stream", async t => {
  const f = fixture(t);
  await f.dial();
  const u = f.start();
  await u.chain;
  const call = f.calls.active;
  const cancelled = (id, epoch) => f.calls.pushAsrChunk(call, {
    id, epoch, pcm: Buffer.alloc(0), isFinal: false,
  }, AbortSignal.abort());
  assert.equal((await cancelled("new", u.epoch + 1)).stale, true);
  assert.equal(call.epoch, u.epoch);
  assert.equal(call.asrStreams.size, 1);
  assert.equal((await cancelled(u.id, u.epoch)).stale, true);
  assert.equal(call.asrStreams.size, 0);
  await tick();
  assert.deepEqual(f.aborts, [f.chunks[0].id]);
});

test("P1-02 cancelling a completed recognition before admission cannot enqueue its text", async t => {
  const f = fixture(t);
  await f.dial();
  const c = f.calls.active;
  const controller = new AbortController();
  const gate = Promise.withResolvers();
  const agent = c.native.resolveAgent(c.sessionId);
  c.native.resolveAgent = () => gate.promise;
  const final = f.calls.pushAsrChunk(c, {
    id: "final", epoch: 1, pcm: Buffer.alloc(2), isFinal: true,
  }, controller.signal);
  await tick();
  assert.equal(c.asrStreams.size, 0, "final succeeded upstream");
  assert.equal(c.pending.size, 1);
  controller.abort();
  gate.resolve(agent);
  assert.equal((await final).stale, true);
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.aborts, [], "do not abort an already completed upstream stream");
});

test("P1-02 a cancelled in-flight final cannot deliver text after mute", async t => {
  const gate = Promise.withResolvers();
  const f = fixture(t, { chunk: n => n === 3 ? gate.promise : Response.json({ partial: "半句" }) });
  await f.dial();
  const u = f.start();
  f.phone.pttStop();
  await tick();
  assert.equal(f.chunks.length, 3);
  f.phone.mute();
  gate.resolve(Response.json({ text: "迟到的整句" }));
  await u.chain;
  assert.equal(f.prompts.length, 0);
  assert.notEqual(f.phone.state.transcript, "迟到的整句");
  assert.deepEqual(f.aborts, [f.chunks[0].id]);
});

test("P2-08 interrupt discards buffered PCM and releases a stalled TTS reader", async t => {
  let cancellations = 0;
  const f = fixture(t);
  const client = await f.dial();
  const c = f.calls.active;
  // This source deliberately ignores fetch's signal and holds the next read.
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Uint8Array.of(1, 2)); },
    cancel() { cancellations++; },
  }), { headers: { "content-type": "audio/pcm" } }));
  c.stream.own("voice", 0);
  c.stream.durable({ type: "turn/start", data: { turn: 1 } });
  c.stream.durable({ type: "user/message", data: { source: { kind: "user", rpcId: "voice" } } });
  c.stream.take({ type: "assistant-stream", frame: { type: "start", turn: 1, attemptId: "playing" } });
  c.sayable.set("speech", { epoch: 0, attempt: "playing", text: "未播完。" });
  const play = () => globalThis.__DSH_TRANSPORT__.fetch("https://fixture.invalid/api/dsh-live2dcall/audio?id=speech", {
    headers: { "x-dsh-phone-call": client.key },
  });
  const buffered = await play(), stalled = await play();
  const reader = stalled.body.getReader();
  assert.deepEqual((await reader.read()).value, Uint8Array.of(1, 2));
  const blocked = assert.rejects(reader.read(), { name: "AbortError" });
  c.stream.durable({ type: "assistant/message", data: { interrupted: true } });
  await tick();
  assert.equal(cancellations, 2);
  assert.equal(c.attempts.size, 0);
  await assert.rejects(buffered.body.getReader().read(), { name: "AbortError" });
  await blocked;
  assert.equal((await play()).status, 410);
});

for (const kind of ["text", "wave", "stream"]) {
  test("P2-07 late " + kind + " receipt fills its history slot without restarting an ended turn", async t => {
    const f = fixture(t, { asr: kind === "wave" ? "wav-body-asr" : "stream-asr" });
    const release = Promise.withResolvers();
    const client = await f.dial("A", kind !== "text");
    const c = f.calls.active;
    c.native.prompt = async req => {
      f.calls.turnEnd(c, c.epoch, "different-id");
      if (kind === "text") f.calls.say(c, "我在。", c.epoch, "reply");
      f.calls.turnEnd(c, c.epoch, req.requestId);
      await release.promise;
    };
    const u = kind === "text" ? f.phone.text("在吗") : f.start();
    if (kind !== "text") f.phone.pttStop();
    await tick();
    assert.ok(client.turn.settled);
    const before = f.phone.state.notice;
    release.resolve();
    await (u?.chain ?? client.inputs);
    assert.equal(f.phone.state.thinking, false);
    assert.equal(f.phone.state.notice, before);
    assert.notEqual(f.phone.state.notice, "已送入原生会话");
    const { history } = f.phone.state;
    assert.deepEqual(history.map(msg => msg.role), kind === "text" ? ["user", "assistant"] : ["user"]);
    assert.equal(history[0].id, client.turn.id);
    assert.equal(history[0].text, kind === "text" ? "在吗" : "完整发言");
  });
}

test("mute during a delayed final receipt does not barge an already settled reply", async t => {
  const f = fixture(t);
  const release = Promise.withResolvers();
  const client = await f.dial();
  const c = f.calls.active;
  c.native.prompt = async req => {
    f.calls.say(c, "收到，正在说。", c.epoch, "reply", req.requestId);
    await release.promise;
  };
  const u = f.start();
  f.phone.pttStop();
  await tick();
  assert.equal(client.turn.id, u.id);
  assert.equal(client.turn.settled, true);
  const epochBeforeMute = client.epoch;
  f.phone.mute();
  assert.equal(client.epoch, epochBeforeMute);
  assert.equal(u.abort.signal.aborted, false);
  assert.equal(c.epoch, epochBeforeMute);
  release.resolve();
  await u.chain;
  assert.equal(client.asr, null);
  assert.deepEqual(f.phone.state.history.map(msg => [msg.role, msg.text]), [
    ["user", "完整发言"],
    ["assistant", "收到，正在说。"],
  ]);
});

test("background sentences without requestId do not settle a pending turn", async t => {
  const f = fixture(t);
  const release = Promise.withResolvers();
  const client = await f.dial("A", false);
  const c = f.calls.active;
  c.native.prompt = async () => {
    f.calls.say(c, "后台任务完成了。", c.epoch, "result-1");
    await release.promise;
  };
  f.phone.text("帮我看看");
  await tick();
  assert.equal(client.turn.settled, false);
  release.resolve();
  await client.inputs;
  assert.equal(f.phone.state.thinking, true);
  assert.equal(f.phone.state.notice, "已送入原生会话");
  assert.deepEqual(f.phone.state.history.map(msg => [msg.role, msg.text]), [
    ["user", "帮我看看"],
    ["assistant", "后台任务完成了。"],
  ]);
});

test("dial compensation, toggles and avatar snapshots are ordered per call across a real route", async t => {
  const { calls, phone, dial } = fixture(t);
  const transport = globalThis.__DSH_TRANSPORT__;
  const send = transport.fetch;
  const open = Promise.withResolvers(), compensation = Promise.withResolvers();
  const modes = [], snapshots = [];
  t.mock.method(transport, "fetch", async (url, options) => {
    if (url.endsWith("/open")) await open.promise;
    if (url.endsWith("/speech/mode")) {
      modes.push(JSON.parse(options.body));
      if (modes.length === 1) await compensation.promise;
    }
    if (url.endsWith("/avatar/state")) snapshots.push(JSON.parse(options.body).revision);
    return send(url, options);
  });
  void phone.dial("A", "current", false);
  phone.setSpeechMode("full");
  open.resolve();
  await tick();
  phone.setSpeechMode("brief");
  phone.reportAvatarState({activeExpressions:["one"]});
  phone.reportAvatarState({activeExpressions:["two"]});
  await tick();
  compensation.resolve();
  await tick();
  assert.deepEqual(modes, [{mode:"full", revision:1}, {mode:"brief", revision:2}]);
  assert.deepEqual(snapshots, [1, 2]);
  assert.equal(calls.active.speechMode, "brief");
  assert.equal(phone.snapshot().speechMode, "brief");
  assert.deepEqual(calls.active.avatarState.activeExpressions, ["two"]);
  phone.end();
  await dial("B", false);
  phone.setSpeechMode("full");
  phone.reportAvatarState({activeExpressions:[]});
  await tick();
  assert.equal(modes.at(-1).revision, 1);
  assert.equal(snapshots.at(-1), 1);
});

test("a superseded speech write cannot override the latest notice", async t => {
  const { phone, dial } = fixture(t);
  await dial("A", false);
  const delay = Promise.withResolvers();
  const transport = globalThis.__DSH_TRANSPORT__;
  const send = transport.fetch;
  t.mock.method(transport, "fetch", (url, options) =>
    url.endsWith("/speech/mode") && JSON.parse(options.body).mode === "full" ? delay.promise : send(url, options));
  phone.setSpeechMode("full");
  phone.setSpeechMode("brief");
  await tick();
  const prior = phone.snapshot().notice;
  delay.reject(new Error("old write failed"));
  await tick();
  assert.equal(phone.snapshot().notice, prior);
});

test("an unsynced latest mode can be explicitly retried without another toggle", async t => {
  const { calls, phone, dial } = fixture(t);
  await dial("A", false);
  const transport = globalThis.__DSH_TRANSPORT__;
  const send = transport.fetch;
  let failed = false;
  t.mock.method(transport, "fetch", (url, options) => {
    if (!failed && url.endsWith("/speech/mode")) {
      failed = true;
      return Response.json({error:"failure"}, {status:503});
    }
    return send(url, options);
  });
  phone.setSpeechMode("full");
  await tick();
  assert.match(phone.snapshot().notice, /未同步/);
  assert.equal(calls.active.speechMode, "brief");
  assert.equal(phone.snapshot().speechMode, "brief");
  assert.deepEqual(phone.snapshot().speechChange, { mode: "full", failed: true });
  phone.setSpeechMode("full");
  await tick();
  assert.equal(calls.active.speechMode, "full");
  assert.equal(phone.snapshot().speechChange, null);
  assert.doesNotMatch(phone.snapshot().notice, /未同步/);
});

for (const kind of ["text", "wave", "stream"]) {
  test(kind + " admission confirms a lost brief write before calling the model", async t => {
    const f = fixture(t, { asr: kind === "wave" ? "wav-body-asr" : "stream-asr" });
    f.phone.setSpeechMode("full");
    const client = await f.dial("A", kind !== "text");
    const c = f.calls.active;
    assert.equal(c.speechMode, "full");
    const transport = globalThis.__DSH_TRANSPORT__;
    const send = transport.fetch, forwarded = [];
    t.mock.method(transport, "fetch", async (url, options) => {
      if (url.endsWith("/speech/mode")) return Response.json({ error: "offline" }, { status: 503 });
      if (options.headers["x-speech-mode"]) forwarded.push([new URL(url).pathname.split("/").at(-1),
        options.headers["x-asr-final"], options.headers["x-speech-mode"], options.headers["x-speech-revision"]]);
      return send(url, options);
    });
    let atPrompt;
    c.native.prompt = async () => { atPrompt = [c.speechMode, c.stream.speech.mode]; };
    f.phone.setSpeechMode("brief");
    assert.deepEqual(f.phone.snapshot().speechChange, { mode: "brief", failed: false });
    await tick();
    assert.equal(f.phone.snapshot().speechMode, "full");
    f.phone.update({ notice: "正在聆听" });
    assert.equal(f.phone.snapshot().speechChange.failed, true);
    const u = kind === "text" ? f.phone.text("测试") : f.start();
    if (kind !== "text") f.phone.pttStop();
    await (u?.chain ?? client.inputs);
    assert.deepEqual(atPrompt, ["brief", "brief"]);
    assert.equal(f.phone.snapshot().speechMode, "brief");
    assert.equal(f.phone.snapshot().speechChange, null);
    assert.deepEqual(forwarded, [[kind === "stream" ? "chunk" : kind === "wave" ? "utterance" : "text",
      kind === "stream" ? "1" : undefined, "brief", "1"]]);
    f.phone.text("再说一次");
    await client.inputs;
    assert.equal(forwarded.length, 1);
  });
}

test("a lost acknowledgement of a successful switch cannot undo a later input receipt", async t => {
  const f = fixture(t);
  const client = await f.dial("A", false);
  const transport = globalThis.__DSH_TRANSPORT__, send = transport.fetch;
  const delayed = Promise.withResolvers();
  t.mock.method(transport, "fetch", async (url, options) => {
    const result = await send(url, options);
    if (url.endsWith("/speech/mode")) await delayed.promise;
    return result;
  });
  f.phone.setSpeechMode("full");
  await tick();
  assert.equal(f.calls.active.speechMode, "full");
  assert.equal(f.phone.snapshot().speechMode, "brief");
  f.phone.text("你好");
  await client.inputs;
  assert.equal(f.phone.snapshot().speechMode, "full");
  assert.equal(f.phone.snapshot().speechChange, null);
  delayed.reject(new Error("late network error"));
  await tick();
  assert.equal(f.phone.snapshot().speechChange, null);
  assert.equal(f.phone.snapshot().notice, "已送入原生会话");
});

test("unknown or corrupt receipts stay unconfirmed, and a redial drops the previous warning", async t => {
  const f = fixture(t);
  await f.dial("A", false);
  const transport = globalThis.__DSH_TRANSPORT__, send = transport.fetch;
  t.mock.method(transport, "fetch", async (url, options) =>
    url.endsWith("/speech/mode") ? Response.json({ ok: true, speechMode: "full", revision: 0 }) : send(url, options));
  f.phone.setSpeechMode("full");
  await tick();
  assert.equal(f.phone.snapshot().speechMode, "brief");
  assert.equal(f.phone.snapshot().speechChange.failed, true);
  f.phone.end();
  await f.dial("B", false);
  assert.equal(f.phone.snapshot().speechChange, null);
  assert.equal(f.phone.snapshot().speechMode, "full");
  assert.equal(f.calls.active.speechMode, "full");
});

test("a superseded input cannot apply a pending speech change after slow recognition", async t => {
  const f = fixture(t);
  await f.dial("A", false);
  const c = f.calls.active;
  const input = Promise.withResolvers();
  const receipt = f.calls.submit(c, "older", 1, () => input.promise, null, undefined,
    "text", { mode: "full", revision: 2 });
  f.calls.advance(c, 2);
  input.resolve("过期");
  assert.equal((await receipt).stale, true);
  assert.equal(c.speechMode, "brief");
  assert.equal(c.speechModeRevision, -1);
});

test("phone shows latency only after the first complete PCM pair is accepted by the native bridge", async t => {
  const logs = [], pcm = [], accepted = Promise.withResolvers();
  const f = fixture(t, { bridge: {
    async playPcmChunk(bytes) { pcm.push(bytes); await accepted.promise; return { accepted: true }; },
  } });
  f.calls.ctx.logger = { debug: (...args) => logs.push(args) };
  await f.dial();
  const c = f.calls.active;
  let audio;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) { audio = controller; },
  }), { headers: { "content-type": "audio/pcm" } }));
  c.native.prompt = async req => {
    f.calls.say(c, "私密回复", c.epoch, "private-attempt", req.requestId);
    f.calls.turnEnd(c, c.epoch, req.requestId);
  };
  f.phone.text("私密提问");
  await tick();
  assert.ok(audio);
  assert.equal(f.phone.snapshot().firstAudioMs, null);
  assert.deepEqual(logs, []);
  audio.enqueue(new Uint8Array());
  audio.enqueue(Uint8Array.of(7));
  await tick();
  assert.deepEqual(pcm, []);
  assert.equal(f.phone.snapshot().firstAudioMs, null);
  audio.enqueue(Uint8Array.of(8));
  audio.close();
  await tick();
  assert.equal(pcm.length, 1);
  assert.equal(f.phone.snapshot().firstAudioMs, null);
  accepted.resolve();
  await tick();
  assert.ok(Number.isInteger(f.phone.snapshot().firstAudioMs));
  assert.equal(logs.length, 1);
  assert.equal(logs[0][1].result, "audio");
  assert.ok(Number.isInteger(logs[0][1].ttfaMs));
  assert.doesNotMatch(JSON.stringify(logs), /私密|private/);
  assert.ok(!JSON.stringify(logs).includes(c.key));
  f.calls.drop(c, "private-attempt");
  await tick();
  assert.equal(f.phone.snapshot().firstAudioMs, null);
});

for (const input of ["stream", "wav", "text"]) {
  test("real " + input + " pipeline reports one sanitized measurement at the correct stage", async t => {
    const logs = [];
    const f = fixture(t, { asr: input === "wav" ? "wav-body-asr" : "stream-asr" });
    f.calls.ctx.logger = { debug: (...args) => logs.push(args) };
    await f.dial("A", input !== "text");
    const c = f.calls.active;
    c.native.prompt = async req => {
      const source = { kind: "user", rpcId: req.requestId };
      f.calls.withInputContext("A", { kind: "enter", messages: [{ source }] });
      c.stream.durable({ type: "turn/start", data: { turn: 1 } });
      c.stream.durable({ type: "user/message", data: { source } });
      if (input === "text")
        c.stream.durable({ type: "assistant/message", data: { message: {
          content: [{ type: "text", text: "已收到。" }],
        } } });
      c.stream.durable({ type: "turn/end", data: { reason: { kind: "completed" } } });
    };
    if (input === "text") f.phone.text("只用文字");
    else {
      f.start();
      await tick();
      assert.deepEqual(logs, []);
      f.phone.pttStop();
    }
    await tick();
    assert.equal(logs.length, 1);
    const result = logs[0][1];
    assert.equal(result.input, input);
    assert.equal(result.result, input === "text" ? "text" : "no_audio");
    assert.equal(result.asrMs === null, input === "text");
    assert.equal(result.firstTextMs === null, input !== "text");
    assert.ok(Number.isInteger(result.queueMs) && Number.isInteger(result.generatedMs));
    assert.ok(!JSON.stringify(logs).includes(c.key));
    assert.doesNotMatch(JSON.stringify(logs), /只用文字|已收到|完整发言/);
  });
}

for (const stage of ["request", "chunk", "finish"]) {
  test("a drop unblocks queued replacement audio when the old " + stage + " ignores abort", async t => {
    const stall = Promise.withResolvers();
    const play = [], cuts = [];
    const f = fixture(t, { bridge: {
      playPcmChunk(_bytes, _rate, tag) {
        play.push(tag);
        if (stage === "chunk" && play.length === 1) return stall.promise;
      },
      finishPlayback() {
        if (stage === "finish" && play.length === 1) return stall.promise;
      },
      stopPlayback(tag) { cuts.push(tag); },
    } });
    await f.dial();
    const c = f.calls.active;
    const carrier = globalThis.__DSH_TRANSPORT__;
    const fetch = carrier.fetch.bind(carrier);
    let requests = 0, cancelled = false;
    carrier.fetch = async (url, opts) => {
      if (!url.includes("/audio?")) return fetch(url, opts);
      requests++;
      if (stage === "request" && requests === 1) return stall.promise;
      return new Response(Uint8Array.of(1, 2), { headers: { "x-sample-rate": "24000" } });
    };
    f.calls.say(c, "失败。", 0, "voice-old");
    await tick();
    assert.equal(requests, 1);
    f.calls.drop(c, "voice-old");
    f.calls.say(c, "重试。", 0, "voice-new");
    await tick();
    assert.equal(requests, 2);
    assert.equal(play.length, stage === "request" ? 1 : 2);
    if (play.length === 2) assert.notEqual(play[0], play[1]);
    assert.deepEqual(f.phone.snapshot().history.map(h => h.text), ["重试。"]);
    assert.equal(f.phone.snapshot().assistantText, "重试。");
    const before = [...cuts];
    stall.resolve(new Response(new ReadableStream({ cancel() { cancelled = true; } })));
    await tick();
    assert.deepEqual(cuts, before);
    if (stage === "request") assert.equal(cancelled, true);
  });
}

test("failure to acknowledge an older barge cannot end a newer epoch", async t => {
  const f = fixture(t);
  const delayed = Promise.withResolvers();
  await f.dial("A", false);
  const carrier = globalThis.__DSH_TRANSPORT__, fetch = carrier.fetch.bind(carrier);
  let sequence = 0;
  carrier.fetch = (url, opts) => url.endsWith("/barge") && ++sequence === 1
    ? delayed.promise : fetch(url, opts);
  f.phone.interrupt();
  f.phone.interrupt();
  await tick();
  delayed.reject(Error("old response"));
  await tick();
  assert.equal(f.phone.snapshot().phase, "active");
  assert.equal(f.calls.active.epoch, 2);
});

test("real Phone dial takes one local device and detector snapshot per voice call", async t => {
  const { dial, phone, calls } = fixture(t);
  const { saveAudio } = await import("../src/client/audio-preferences.cjs");
  const map = new Map();
  t.mock.method(globalThis.localStorage, "getItem", key => map.get(key));
  t.mock.method(globalThis.localStorage, "setItem", (k, v) => map.set(k, v));
  assert.equal(saveAudio({ volume: 0.35, micGain: 1.4, detector: { confirmMs: 280, maxUtteranceMs: 55000 } }), true);
  const current = await dial();
  assert.equal(current.device.preferences.micGain, 1.4);
  assert.equal(current.device.preferences.volume, 0.35);
  assert.equal(current.device.detector.cfg.confirmMs, 280);
  assert.equal(current.device.detector.cfg.maxUtteranceMs, 30000);
  assert.equal(calls.active.config.audio.confirmMs, 120);
  saveAudio({ volume: 0.7 });
  assert.equal(current.device.preferences.volume, 0.35);
  phone.end();
  const next = await dial("B");
  assert.equal(next.device.preferences.volume, 0.7);
  assert.equal(next.device.detector.cfg.confirmMs, 120);
});
