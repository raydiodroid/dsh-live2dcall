import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import * as plugin from "dsh-live2dcall";
import * as sessionSdk from "@deepseek-ai/dsh-session";
import * as llmSdk from "@deepseek-ai/dsh-llm";
import { createUserMessage, createAssistantMessage } from "@deepseek-ai/dsh-llm";

const require = createRequire(import.meta.url);
const manifest = require("dsh-live2dcall/package.json");
const actual = require("@deepseek-ai/dsh-storage-domain/package.json").version;
assert.ok(
  manifest.engines.dsh === actual ||
    manifest.engines.dsh === ">=0.2.2-rc.1 || >=0.2.3-alpha.1",
);
const patch = await readFile(
  require.resolve("dsh-live2dcall/cordis.patch.yml"),
  "utf8",
);
assert.ok(patch.includes("name: " + manifest.name));
const config = plugin.Config({});
const routes = new Map(),
  registeredTools = new Map(),
  disposers = [],
  tables = new Map();
const work = { id: "workspace-sdk", title: "SDK workspace", sessionIds: ["work"] };
const route = { provider: "example-provider-fixture", model: "chat-model-default" };
// Older hosts expose a standalone Session. Newer hosts split log validation,
// storage and surface replay across three packages.
async function openSession(id, saved) {
  if (sessionSdk.Session?.create)
    return sessionSdk.Session.create(id, saved?.log, saved?.header);
  const { Session } = await import("@deepseek-ai/dsh-session-store");
  const { ArraySessionData } = await import("@deepseek-ai/dsh-session-data");
  const log = sessionSdk.checkSessionLog(
    id, saved?.header ?? sessionSdk.buildSessionHeader(id),
    await saved?.readEvents(), 0, "snapshot",
  );
  const data = new ArraySessionData(log, { getState: () => undefined });
  return Session.fromData(data, { mode: saved ? "restore" : "create" });
}
const sessions = new Map([["work", await openSession("work")]]);
const turns = new Map();
const prompts = [];
const listeners = new Map();
const subscriptions = new Map();
let guidance;
const longReply = "甲".repeat(1999) + "🙂保留全文。";
const trailer = '{"live2dcall":{"interaction":"poke"}}';
const samples = new Map([
  ["long-open", { raw: "  <voice>" + longReply, expected: longReply }],
  ["only-trailer", { raw: "<voice>口播回退。</voice>\n" + trailer, expected: "口播回退。" }],
  ["inside-trailer", { raw: "<voice>清理口播。" + trailer + "</voice>正文。", expected: "正文。" }],
  ["long-body", { raw: "<voice>不要朗读。</voice>\n\n" + longReply + trailer, expected: longReply, full: true }],
]);

// Hold the subscription behind the synchronous session cursor while exercising
// the actual plugin listeners and the installed SDK's message assembler.
async function reply({ agent, turn, step, messages, append, replay, id, error, sample }) {
  const options = { ...route, sessionId: agent.session.id, messages };
  const request = llmSdk.markAgentLoopRequest?.(options) ?? options;
  const raw = sample?.raw ?? (error ? "<voice>应撤销。</voice>收到。" : "<voice>已接通。</voice>收到。");
  const expected = sample?.expected ?? "收到。";
  const stream = listeners.get("llm/stream")(request, () => [
    { type: "block-start", index: 0, blockType: "text" },
    ...Array.from(raw, text => ({ type: "text-delta", index: 0, text })),
    { type: "block-end", index: 0, block: { type: "text", text: raw } },
    { type: "finish", reason: { kind: error ? "error" : "stop" } },
  ]);
  function emit(data) {
    const frame = { attemptId: id, ...data };
    listeners.get("agent/assistant-stream")({ agent, frame });
    replay.push({ type: "assistant-stream", frame });
  }
  emit({ type: "start", turn, step });
  const assembler = llmSdk.BlockAssembler && new llmSdk.BlockAssembler();
  let index = 0, visible = "";
  for await (const chunk of stream) {
    assembler?.push(chunk);
    if (chunk.type === "text-delta") visible += chunk.text;
    if (chunk.type === "block-end") assert.equal(chunk.block.text, expected);
    emit({ type: "chunk", index: index++, chunk });
  }
  assert.equal(visible, expected);
  const content = assembler?.blocks() ?? [{ type: "text", text: visible }];
  assert.deepEqual(content, [{ type: "text", text: visible }]);
  const eventType = error ? "assistant/attempt" : "assistant/message";
  const event = append(eventType, {
    turn, step, stream: [],
    ...(!error && { message: createAssistantMessage({ content, source: route }) }),
  }, error ? undefined : { surfaceOp: "append" });
  emit({ type: "end", index, outcome: { kind: "committed", eventType, seq: event.seq } });
}
// A single gray JPEG pixel, encoded entirely offline.
const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP//Z", "base64");
const imageRef = { attachmentId: "sdk-camera-image", mediaType: "image/jpeg", bytes: jpeg.length, width: 1, height: 1 };
const attachments = {
  async saveImage({ mediaType, data }) {
    assert.equal(mediaType, "image/jpeg");
    assert.deepEqual(Buffer.from(data), jpeg);
    return imageRef;
  },
};
const native = {
  async create({ workspaceId }) {
    assert.equal(workspaceId, work.id);
    const id = "independent-" + sessions.size;
    sessions.set(id, await openSession(id));
    work.sessionIds.push(id);
    return { sessionId: id };
  },
  async resolveAgent(id) {
    return { agent: { id, session: sessions.get(id), model: {
      current: () => ({ ...route }), select: (next) => assert.deepEqual(next, route)
    } } };
  },
  async *follow({ address, assistantStream }, signal) {
    assert.equal(assistantStream, true);
    const channel = new TransformStream();
    const writer = channel.writable.getWriter();
    subscriptions.set(address.sessionId, writer);
    const reader = channel.readable.getReader();
    const stop = () => void reader.cancel();
    signal.addEventListener("abort", stop, { once: true });
    try {
      yield { type: "snapshot", header: sessions.get(address.sessionId).header };
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        yield value;
      }
    } finally {
      signal.removeEventListener("abort", stop);
      reader.releaseLock();
      if (subscriptions.get(address.sessionId) === writer) subscriptions.delete(address.sessionId);
      writer.releaseLock();
    }
  },
  async prompt({ sessionId, requestId, mode, content }, signal = new AbortController().signal) {
    assert.equal(mode, "queue");
    prompts.push(requestId);
    // Model output and controller services are fixtures. Session, surface projection
    // and role-bearing message constructors are the installed host's actual exports.
    const { agent } = await this.resolveAgent(sessionId);
    const { session } = agent;
    const turn = (turns.get(sessionId) || 0) + 1;
    turns.set(sessionId, turn);
    const step = 1;
    const replay = [];
    function append(type, data, opts) {
      const event = session.append(type, data, opts);
      listeners.get("session/event")(session, event);
      replay.push({ type: "event", event });
      return event;
    }
    append("turn/start", { turn });
    const input = createUserMessage({ content, source: { kind: "user", rpcId: requestId } });
    const messages = [input];
    const decision = await listeners.get("agent/pre-step")(
      { agent, messages, turn, step, signal, modelSelection: route },
      async () => ({ kind: "enter", messages }),
    );
    assert.equal(decision.kind, "enter");
    assert.deepEqual(decision.messages[0], input);
    append("step/start", { turn, step });
    for (const message of decision.messages)
      append("user/message", message, { surfaceOp: "append" });
    if (samples.has(requestId)) {
      await reply({ agent, turn, step, messages: decision.messages, append, replay,
        id: "sdk-" + requestId, sample: samples.get(requestId) });
    } else if (requestId === "voice-utterance") {
      const attempt = { agent, turn, step, messages: decision.messages, append, replay };
      await reply({ ...attempt, id: "sdk-1", error: true });
      await reply({ ...attempt, id: "sdk-2", error: false });
    } else {
      append("assistant/message", { turn, step, stream: [], message: createAssistantMessage({ content: [{ type: "text", text: "收到。" }], source: route }) }, { surfaceOp: "append" });
    }
    append("step/end", { turn, step });
    append("turn/end", { turn, reason: { kind: "completed" } });
    const writer = subscriptions.get(sessionId);
    if (writer) for (const packet of replay) await writer.write(packet);
    return { accepted: true };
  },
};
const keyStore = new Map();
const credentialService = {
  async set(ref, value) { keyStore.set(ref, value); },
  async unset(ref) { keyStore.delete(ref); },
  async resolve(ref) { return { value: keyStore.get(ref) }; },
};
const ctx = {
  get: (key) => key === "attachments" ? attachments : key === "credentials" ? credentialService : undefined,
  workspaceRegistry: { list: () => [work], get: (id) => id === work.id ? work : undefined, archivedSessionIds: [] },
  sessionController: native,
  agentDefaultModel: { currentSelection: () => ({ ...route }) },
  llm: { resolveCallConfig: async (selection) => assert.deepEqual(selection, route) },
  storageDomain: {
    async open(spec) {
      assert.ok(spec.tables.tasks.valueSchema.safeParse({}).success === false);
      return {
        table(name) {
          const t = new Map();
          t.put = async (k, v) =>
            t.set(k, spec.tables[name].valueSchema.parse(v));
          tables.set(name, t);
          return t;
        },
        async close() {},
      };
    },
  },
  effect(factory) {
    const dispose = factory();
    if (typeof dispose === "function") disposers.push(dispose);
    return () => {};
  },
  on(event, listener) {
    listeners.set(event, listener);
  },
  systemPrompt: {
    section({ text }) {
      guidance = text;
      return () => {};
    },
  },
  tools: {
    register(tool) {
      registeredTools.set(tool.name, tool);
      return () => registeredTools.delete(tool.name);
    },
  },
  connection: {
    fetch: {
      register(route) {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
  },
};
let avatar = {};
await plugin.apply(ctx, { ...config, avatar: { get: () => avatar } });
for (const hook of ["agent/pre-step", "llm/stream", "agent/assistant-stream", "session/event"])
  assert.equal(typeof listeners.get(hook), "function", hook);
assert.ok(routes.get("/api/dsh-live2dcall/open"));
assert.ok(routes.get("/api/dsh-live2dcall/avatar/interact"));
assert.ok(routes.get("/api/dsh-live2dcall/avatar/state"));
assert.ok(registeredTools.has("live2d_perform"));
assert.ok(registeredTools.has("live2d_camera_look"));
const toolStatus = await registeredTools.get("live2d_perform").execute({ action: "status" });
assert.equal(toolStatus.enabled, false);
// Exercise the actual installed Host routes without including any model data
// in the package. Use legacy settings with an intentionally absent Core.
const fixture = await mkdtemp(join(tmpdir(), "live2dcall-package-"));
try {
  const modelFile = join(fixture, "fixture.model3.json");
  await writeFile(modelFile, JSON.stringify({
    FileReferences: { Moc: "fixture.moc3", Textures: ["fixture.png"] },
  }));
  await writeFile(join(fixture, "fixture.moc3"), "moc fixture");
  await writeFile(join(fixture, "fixture.png"), "texture fixture");
  avatar = { modelFile, runtime: "cubism", coreFile: join(fixture, "missing.js") };
  const get = suffix => {
    const url = new URL("https://host/api/dsh-live2dcall/avatar" + suffix);
    return routes.get(url.pathname).fetch(new Request(url));
  };
  const info = await (await get("")).json();
  assert.equal(info.enabled, true);
  assert.equal(info.runtime, "mochi2d");
  const file = id => get("/file?revision=" + info.revision + "&id=" + id);
  assert.equal((await file("core")).status, 404);
  assert.equal(await (await file(info.moc)).text(), "moc fixture");
  const worker = await file("worker");
  assert.equal(worker.status, 200);
  const js = await worker.text();
  assert.match(js, /Mochi2D/);
  new vm.Script(js, { filename: "avatar-mochi-worker.js" });
} finally {
  avatar = {};
  await rm(fixture, { recursive: true, force: true });
}
for (const [path,route] of routes) if (route.methods.includes("GET")) assert.equal(route.requestBody,"buffered",path+" must not attach a body to GET");
const bad = await routes
  .get("/api/dsh-live2dcall/open")
  .fetch(
    new Request("https://host/api/dsh-live2dcall/open", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  );
assert.equal(bad.status, 400);
async function post(path, body, key) {
  const route = routes.get("/api/dsh-live2dcall/" + path);
  const response = await route.fetch(new Request("https://host" + route.path, {
    method: "POST", headers: { "content-type": "application/json", ...(key ? { "x-dsh-phone-call": key } : {}) },
    body: JSON.stringify(body),
  }));
  const result = await response.json();
  assert.equal(response.status, 200, result.error);
  return result;
}
// Exercise the shipped domain schema and voice forms without a real service,
// a credential write outside the fixture, or a new DSH session.
const voiceForm = async (body) => {
  const path = "/api/dsh-live2dcall/voice" + (body ? "/save" : "");
  const response = await routes.get(path).fetch(new Request("https://host" + path + "?anchor=work", {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", "x-dsh-voice-settings": "1" },
    body: JSON.stringify(body),
  }));
  const value = await response.json();
  assert.equal(response.status, 200, value.error);
  assert.doesNotMatch(JSON.stringify(value), /NEVER_EXPOSE|keyId|credentialRef/);
  return value;
};
assert.ok(routes.has("/api/dsh-live2dcall/voice/test"));
const blank = await voiceForm();
const savedVoice = await voiceForm({
  role: "asr", version: 2, choice: "@direct", revision: blank.asr.revision,
  fields: { adapter: "wav-body-asr", baseUrl: "http://127.0.0.1:7281/transcript",
    path: "/transcript", sampleRate: 24000, timeoutMs: 4700, textField: "result" },
  auth: "replace", secret: "NEVER_EXPOSE",
});
assert.equal(savedVoice.asr.next.address, "http://127.0.0.1:7281/transcript");
assert.equal(savedVoice.asr.next.authenticated, true);
assert.equal(savedVoice.asr.next.sampleRate, 24000);
assert.equal(savedVoice.asr.next.textField, "result");
assert.deepEqual(await voiceForm(), savedVoice);
assert.doesNotMatch(JSON.stringify(tables.get("voice").get(work.id)), /NEVER_EXPOSE/);
assert.equal(keyStore.size, 1);
assert.deepEqual(await voiceForm({role: "asr", revision: savedVoice.asr.revision, fields: null}), blank);
assert.equal(keyStore.size, 0);
assert.equal(sessions.size, 1);
const dial = (mode) => post("open", { anchor: "work", openId: crypto.randomUUID(), mode, media: false });
function assertNotice(message, event) {
  assert.equal(message.role, "user");
  assert.equal(message.source.kind, "plugin:dsh-live2dcall");
  assert.equal(message.source.form, "notice");
  assert.ok(message.source.summary.trim());
  assert.equal(message.content.length, 1);
  assert.equal(message.content[0].type, "text");
  assert.deepEqual(JSON.parse(message.content[0].text), { live2dcall: event });
}
const first = await dial("resume");
assert.notEqual(first.sessionId, "work");
const context = { agent: { id: first.sessionId } };
assert.match(guidance(context), /<voice>/);
assert.equal(guidance({ agent: { id: "work" } }), "");
const phrase = { id: "voice-utterance", epoch: 1, text: "继续讨论。" };
await Promise.all([post("text", phrase, first.key), post("text", phrase, first.key)]);
assert.deepEqual(prompts, [phrase.id]);
const events = routes.get("/api/dsh-live2dcall/events");
const result = await events.fetch(new Request("https://host" + events.path + "?after=0", {
  headers: { "x-dsh-phone-call": first.key },
}));
const { events: spoken } = await result.json();
assert.deepEqual(spoken.map(e => e.type), ["sentence", "drop", "sentence", "turn_end"]);
assert.equal(spoken[0].attempt, spoken[1].attempt);
assert.equal(spoken[2].text, "已接通。");
assert.equal(spoken[2].requestId, phrase.id);
assert.notEqual(spoken[0].attempt, spoken[2].attempt);
await post("close", {}, first.key);
assert.equal(guidance(context), "");
assert.deepEqual(sessions.get("work").deriveMessages(), []);
const saved = sessions.get(first.sessionId);
const restored = await openSession(saved.id, saved);
sessions.set(restored.id, restored);
assert.deepEqual(restored.deriveMessages().map(m => [m.role, m.content[0].text]), [
  ["user", phrase.text], ["assistant", "收到。"],
]);
await native.prompt({ sessionId: restored.id, requestId: "keyboard", mode: "queue", content: [{type: "text", text: "打字继续。"}] });
const resumed = await dial("resume");
assert.equal(resumed.sessionId, restored.id);
assert.equal(restored.deriveMessages().length, 4);
await post("avatar/interact", { kind: "poke" }, resumed.key);
assert.deepEqual(prompts, [phrase.id, "keyboard"]);
await post("text", { id: "poke-text", epoch: 1, text: "再聊聊。" }, resumed.key);
const afterPoke = restored.deriveMessages().slice(4);
assert.deepEqual(afterPoke.map(m => m.role), ["user", "user", "assistant"]);
assert.deepEqual(afterPoke[0].content, [{ type: "text", text: "再聊聊。" }]);
assertNotice(afterPoke[1], { interaction: "poke" });
await post("close", {}, resumed.key);
const current = await dial("current");
assert.equal(current.sessionId, "work");
await post("camera/state", { enabled: true, facing: "user" }, current.key);
const upload = routes.get("/api/dsh-live2dcall/camera/frame");
const uploaded = await upload.fetch(new Request("https://host" + upload.path, {
  method: "POST", body: jpeg, headers: { "content-type": "image/jpeg", "x-dsh-phone-call": current.key },
}));
assert.equal(uploaded.status, 200);
await post("avatar/interact", { kind: "head_pat" }, current.key);
await post("text", { id: "camera-text", epoch: 1, text: "看见了吗？" }, current.key);
const imageBlock = { type: "image", attachment: imageRef };
const look = registeredTools.get("live2d_camera_look");
const observation = await look.execute({}, { agent: { id: current.sessionId } });
assert.deepEqual(look.output.render({}, observation)[1], imageBlock);
await post("text", { id: "camera-only", epoch: 2, text: "现在呢？" }, current.key);
await post("camera/state", { enabled: false }, current.key);
await post("text", { id: "plain-text", epoch: 3, text: "继续。" }, current.key);
await post("close", {}, current.key);
const replay = (await openSession("work", sessions.get("work"))).deriveMessages();
assert.deepEqual(replay.map(m => m.role), ["user", "user", "assistant", "user", "user", "assistant", "user", "assistant"]);
assert.deepEqual(replay[0].source, { kind: "user", rpcId: "camera-text" });
assert.deepEqual(replay[0].content, [{ type: "text", text: "看见了吗？" }, imageBlock]);
assertNotice(replay[1], { interaction: "head_pat", cameraFacing: "user" });
assert.deepEqual(replay[3].source, { kind: "user", rpcId: "camera-only" });
assert.deepEqual(replay[3].content, [{ type: "text", text: "现在呢？" }, imageBlock]);
assertNotice(replay[4], { cameraFacing: "user" });
assert.deepEqual(replay[6].source, { kind: "user", rpcId: "plain-text" });
assert.deepEqual(replay[6].content, [{ type: "text", text: "继续。" }]);
assert.equal((await look.execute({}, { agent: { id: current.sessionId } })).reason, "no_call");
assert.equal(tables.get("recent").get(work.id), restored.id);
// Check visible deltas, authoritative blocks, the SDK assembler, and the
// restored session against expectations independent of the plugin parser.
const probe = await dial("new");
let epoch = 0;
for (const [id, sample] of samples) {
  await post("speech/mode", { mode: sample.full ? "full" : "brief", revision: epoch }, probe.key);
  await post("avatar/interact", { kind: "poke" }, probe.key);
  await post("text", { id, epoch: ++epoch, text: "核对正文。" }, probe.key);
}
const probeEvents = await events.fetch(new Request("https://host" + events.path + "?after=0", {
  headers: { "x-dsh-phone-call": probe.key },
}));
const sentences = (await probeEvents.json()).events.filter(e => e.type === "sentence");
const spokenBy = id => sentences.filter(e => e.requestId === id).map(e => e.text).join("");
assert.equal(spokenBy("only-trailer"), "口播回退。");
assert.equal(spokenBy("inside-trailer"), "清理口播。");
assert.ok(spokenBy("long-body").startsWith("甲"));
assert.ok(sentences.every(e => e.text.isWellFormed() && !e.text.includes("live2dcall")));
await post("close", {}, probe.key);
const transcript = (await openSession(probe.sessionId, sessions.get(probe.sessionId))).deriveMessages();
assert.deepEqual(transcript.filter(m => m.role === "assistant").map(m => m.content[0].text),
  Array.from(samples.values(), s => s.expected));
const source = await readFile(
  require.resolve("dsh-live2dcall/client"),
  "utf8",
);
const seats = new Map(),
  tabs = new Map(),
  clientDisposers = [];
const clientCtx = {
  slots: {
    inject(key, register) {
      return register();
    },
    register(slot, component) {
      if (["conversation.input.right","shell.overlay"].includes(slot.name)) assert.ok(slot.id, "native list slots require an id");
      seats.set(slot.name, component);
      return () => seats.delete(slot.name);
    },
  },
  sidebarRightTabs: {
    register(tab) {
      tabs.set(tab.kind, tab);
      return () => tabs.delete(tab.kind);
    },
  },
  sidebarRight: { mounted: {} },
  uiWorkspace: {},
  effect(factory) {
    clientDisposers.push(factory());
  },
};
let entry;
vm.runInNewContext(source, {
  window: {
    __ModuleLoader__: {
      load(spec) {
        assert.equal(spec.id, manifest.name);
        entry = spec.factory((id) => {
          assert.equal(id, "react");
          return {};
        });
      },
    },
    addEventListener() {},
    removeEventListener() {},
  },
});
entry.apply(clientCtx);
assert.equal(tabs.size, 1);
assert.ok(seats.has("sidebar.right.pane.tab"));
assert.ok(!seats.has("conversation.input.right"));
assert.ok(seats.has("shell.overlay"));
for (const dispose of clientDisposers.reverse()) await dispose?.();
for (const dispose of disposers.reverse()) await dispose();
assert.equal(routes.size + registeredTools.size + tabs.size + seats.size, 0);
console.log(
  "Packed Host, Mochi2D routes, browser entry, dial, lagged retry, pre-step notices, restored transcript and hangup passed against SDK " +
    actual +
    " (isolated service fixtures).",
);
