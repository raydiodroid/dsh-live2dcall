import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Calls } from "../src/host/calls.mjs";
import { Sentences } from "../src/host/speech.mjs";
import { TaskLedger } from "../src/host/tasks.mjs";
import { resolveSettings } from "../src/host/config.mjs";
import { localSettings } from "../src/host/local-settings.mjs";
import { registerRoutes } from "../src/host/routes.mjs";
import { phoneReply } from "../src/host/interaction-output.mjs";
import { createCameraLookTool, createLive2DTool } from "../src/host/live2d-tool.mjs";

class Table extends Map {
  async put(key, value) {
    this.set(key, value);
  }
}
function fixture() {
  const w = { id: "w1", title: "项目一", sessionIds: ["A"] },
    w2 = { id: "w2", title: "项目二", sessionIds: ["X"] };
  const sessions = new Map(),
    recent = new Table(),
    taskRows = new Table(),
    sent = [];
  const selection = {
    provider: "example-provider-local",
    model: "chat-model-default",
  };
  const mk = (id) => ({
    id,
    session: { header: { id } },
    model: { current: () => ({ ...selection }), select: () => {} },
  });
  for (const id of ["A", "X"]) sessions.set(id, mk(id));
  const ctx = {
    workspaceRegistry: {
      list: () => [w, w2],
      get: (id) => [w, w2].find((x) => x.id === id),
      archivedSessionIds: [],
    },
    agentDefaultModel: { currentSelection: () => ({ ...selection }) },
    llm: { resolveCallConfig: async () => ({}) },
    sessionController: {
      async create({ workspaceId }) {
        const id = "native-" + sessions.size;
        sessions.set(id, mk(id));
        (workspaceId === "w1" ? w : w2).sessionIds.push(id);
        return { sessionId: id };
      },
      async resolveAgent(id) {
        return { agent: sessions.get(id) };
      },
      async *follow({ address }, signal) {
        yield { type: "snapshot", header: { id: address.sessionId } };
        if (!signal.aborted)
          await new Promise((r) =>
            signal.addEventListener("abort", r, { once: true }),
          );
      },
      async prompt(request) {
        sent.push(request);
        return { accepted: true };
      },
      cancel() {
        throw new Error("Media must never cancel the native session");
      },
    },
  };
  return {
    ctx,
    recent,
    calls: new Calls(ctx, {}, recent, new TaskLedger(taskRows)),
    w,
    sent,
    taskRows,
  };
}
const request = (
  mode = "resume",
  anchor = "A",
  openId = crypto.randomUUID(),
) => ({ anchor, mode, openId, media: false });

const inputFor = ({ requestId, content }) => ({
  role: "user", source: { kind: "user", rpcId: requestId }, content,
});
const enter = (f, messages, sessionId = "A") => f.calls.withInputContext(
  sessionId, { kind: "enter", messages, startsRequestSeries: true },
  message => ({ ...message, role: "user" }),
);
function notice(f, request) {
  const input = inputFor(request);
  const { messages } = enter(f, [input]);
  assert.equal(messages[0], input);
  if (messages.length === 1) return undefined;
  assert.equal(messages.length, 2);
  assert.equal(messages[1].source.kind, "plugin:dsh-live2dcall");
  assert.equal(messages[1].source.form, "notice");
  return JSON.parse(messages[1].content[0].text).live2dcall;
}

const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9);
const imageRef = { attachmentId: "cam-1", mediaType: "image/jpeg", width: 640, height: 480, bytes: jpeg.length };

async function cameraFixture(t) {
  const f = fixture();
  t.after(() => f.calls.dispose());
  const routes = new Map();
  registerRoutes({
    effect: (register) => register(),
    connection: { fetch: { register: (route) => routes.set(route.path, route) } },
  }, f.calls, {});
  const { key } = await f.calls.open(request("current"));
  function post(path, body, headers, callKey = key) {
    const route = routes.get("/api/dsh-live2dcall/" + path);
    return route.fetch(new Request("https://host" + route.path, {
      method: "POST", headers: { "x-dsh-phone-call": callKey, ...headers }, body, duplex: "half",
    }));
  }
  return {
    ...f, c: f.calls.get(key), post,
    state: (state, callKey) => post("camera/state", JSON.stringify(state), { "content-type": "application/json" }, callKey),
    upload: (body = jpeg, headers, callKey) => post("camera/frame", body, { "content-type": "image/jpeg", ...headers }, callKey),
    look: (id = "A") => createCameraLookTool(f.calls).execute({}, { agent: { id } }),
  };
}

test("camera routes bind uploads to the active call, validate JPEG headers, dimensions and the 2 MiB stream limit", async (t) => {
  const f = await cameraFixture(t);
  assert.deepEqual(f.c.camera, { enabled: false, facing: "user", frame: null });
  assert.equal((await f.state({ enabled: true }, "wrong-key")).status, 410);
  assert.equal((await f.upload()).status, 409);
  assert.equal((await f.state({ enabled: "false" })).status, 400);
  assert.equal((await f.state({ enabled: true, facing: "left" })).status, 400);
  assert.equal((await f.state({ enabled: true, facing: "environment" })).status, 200);
  assert.equal((await f.upload(jpeg, {}, "wrong-key")).status, 410);
  assert.equal((await f.upload(jpeg, { "content-type": "image/png" })).status, 415);
  assert.equal((await f.upload(Uint8Array.of(0xff, 0xd8))).status, 400);
  assert.equal((await f.upload(Uint8Array.of(0x89, 0x50, 0x4e))).status, 400);
  assert.equal((await f.upload(new Uint8Array(2 * 1024 * 1024 + 1))).status, 413);
  assert.equal((await f.upload(jpeg, { "x-camera-height": "NaN" })).status, 400);
  assert.equal(f.c.camera.frame, null);
  const beforeUpload = Date.now();
  assert.equal((await f.upload(jpeg, { "x-camera-width": "640", "x-camera-height": "480" })).status, 200);
  const frame = f.c.camera.frame;
  assert.deepEqual([...frame.data], [...jpeg]);
  assert.deepEqual([frame.width, frame.height, frame.facing], [640, 480, "environment"]);
  assert.ok(frame.atMs >= beforeUpload && frame.atMs <= Date.now());
  assert.equal((await f.state({ enabled: false })).status, 200);
  assert.equal(f.c.camera.frame, null);
});

test("camera revisions reject stale state and in-flight frames across stop, restart and hangup", async (t) => {
  const f = await cameraFixture(t);
  await f.state({ enabled: true, revision: 1 });
  const uploadHeaders = { "x-camera-revision": "1" };
  await f.upload(jpeg, uploadHeaders);
  let finish;
  const upload = f.upload(new ReadableStream({
    start(controller) { finish = () => { controller.enqueue(jpeg); controller.close(); }; },
  }), uploadHeaders);
  await f.state({ enabled: false, revision: 2 });
  await f.state({ enabled: true, revision: 3 });
  finish();
  assert.equal((await upload).status, 409);
  assert.equal((await f.upload(jpeg, uploadHeaders)).status, 409);
  assert.equal((await f.state({ enabled: false, revision: 2 })).status, 409);
  assert.equal(f.c.camera.enabled, true);
  assert.equal(f.c.camera.frame, null);
  assert.equal((await f.upload(jpeg, { "x-camera-revision": "3" })).status, 200);
  await f.state({ enabled: true, revision: 3 });
  assert.ok(f.c.camera.frame, "an idempotent state retry keeps the frame");
  await f.state({ enabled: true, facing: "environment", revision: 4 });
  assert.equal(f.c.camera.frame, null);
  assert.equal((await f.upload(jpeg, { "x-camera-facing": "user" })).status, 409);
  await f.upload();
  f.calls.close(f.c);
  assert.equal(f.c.camera.enabled, false);
  assert.equal(f.c.camera.frame, null);
  assert.equal((await f.upload()).status, 410);
});

test("a text request arriving ahead of a camera stop or flip keeps its words and omits the previous lens", async (t) => {
  const f = await cameraFixture(t);
  let saves = 0;
  f.ctx.get = () => ({ async saveImage() { saves++; return imageRef; } });
  await f.state({ enabled: true, revision: 1 });
  await f.upload();
  const json = { "content-type": "application/json" };
  const text = (id, revision) => f.post("text", JSON.stringify({ id, text: id, epoch: 0 }), {
    ...json, ...(revision === undefined ? {} : { "x-camera-revision": revision }),
  });
  let finishStop;
  const stop = f.post("camera/state", new ReadableStream({
    start(controller) {
      finishStop = () => {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ enabled: false, revision: 2 })));
        controller.close();
      };
    },
  }), json);
  for (const [id, revision] of [["during-stop", "off"], ["future-lens", "3"]]) {
    assert.equal((await text(id, revision)).status, 200);
    assert.deepEqual(f.sent.at(-1).content, [{ type: "text", text: id }]);
  }
  assert.equal(saves, 0);
  finishStop();
  assert.equal((await stop).status, 200);
  await f.state({ enabled: true, facing: "environment", revision: 3 });
  await f.upload();
  await text("previous-lens", "1");
  assert.equal(f.sent.at(-1).content.length, 1);
  for (const [id, revision] of [["current-lens", "3"], ["older-client", undefined]]) {
    await text(id, revision);
    assert.deepEqual(f.sent.at(-1).content[1], { type: "image", attachment: imageRef });
  }
  assert.equal(saves, 2);
});

test("submit saves a fresh JPEG once per utterance, preserves interactions, and falls back to plain text", async (t) => {
  const f = await cameraFixture(t);
  const saved = [];
  let service = { async saveImage(input) { saved.push(input); return imageRef; } };
  f.ctx.get = (name) => name === "attachments" ? service : undefined;
  await f.state({ enabled: true, facing: "environment" });
  await f.upload();
  const submit = (id) => f.calls.submit(f.c, id, 1, async () => "看到了吗？");
  f.calls.recordInteraction(f.c, { kind: "head_pat" });
  await Promise.all([submit("photo"), submit("photo")]);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].mediaType, "image/jpeg");
  assert.deepEqual([...saved[0].data], [...jpeg]);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].content[0].text, "看到了吗？");
  assert.deepEqual(f.sent[0].content[1], { type: "image", attachment: imageRef });
  assert.deepEqual(notice(f, f.sent[0]), { interaction: "head_pat", cameraFacing: "environment" });
  assert.equal(notice(f, f.sent[0]), undefined);

  f.c.camera.frame.atMs -= 11_000;
  await submit("stale");
  assert.equal(saved.length, 1);
  await f.upload();
  service = undefined;
  await submit("missing-store");
  service = { async saveImage() { throw new Error("storage offline"); } };
  await submit("failed-save");
  await f.state({ enabled: false });
  await submit("off");
  for (const prompt of f.sent.slice(1)) {
    assert.deepEqual(prompt.content, [{ type: "text", text: "看到了吗？" }]);
    assert.equal(notice(f, prompt), undefined);
  }
});

test("camera look scopes access to the calling session and renders a DSH model image block", async (t) => {
  const f = await cameraFixture(t);
  const tool = createCameraLookTool(f.calls);
  assert.equal(tool.name, "live2d_camera_look");
  assert.equal((await tool.execute({}, {})).reason, "no_call");
  assert.equal((await f.look()).reason, "camera_off");
  await f.state({ enabled: true });
  assert.equal((await f.look()).reason, "no_frame");
  await f.upload();
  assert.equal((await f.look("X")).reason, "no_call");
  assert.equal((await f.look()).reason, "attachments_unavailable");
  f.ctx.get = () => ({ async saveImage() { throw new Error("offline"); } });
  assert.equal((await f.look()).reason, "save_failed");
  f.ctx.get = () => ({ async saveImage() { return imageRef; } });
  const result = await f.look();
  assert.deepEqual(result, { ok: true, facing: "user", ageMs: result.ageMs, attachment: imageRef });
  assert.ok(result.ageMs >= 0 && result.ageMs <= 10_000);
  const [metadata, image] = tool.output.render({}, result);
  assert.deepEqual(JSON.parse(metadata.text), { ok: true, facing: "user", ageMs: result.ageMs });
  assert.deepEqual(image, { type: "image", attachment: imageRef });
  f.c.camera.frame.atMs -= 11_000;
  const stale = await f.look();
  assert.equal(stale.reason, "stale_frame");
  assert.equal(tool.output.render({}, stale).length, 1);
  f.calls.close(f.c);
  assert.equal((await f.look()).reason, "no_call");
});

test("disabling a camera during attachment storage prevents delivery to prompt and tool", async (t) => {
  const f = await cameraFixture(t);
  await f.state({ enabled: true });
  await f.upload();
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let reads = 0;
  f.ctx.get = () => ({ async saveImage() {
    if (++reads === 2) started.resolve();
    return finish.promise;
  } });
  const pending = f.calls.submit(f.c, "during-save", 1, async () => "继续说话");
  const looking = f.look();
  await started.promise;
  await f.state({ enabled: false });
  finish.resolve(imageRef);
  assert.equal((await looking).ok, false);
  assert.equal((await pending).accepted, true);
  assert.deepEqual(f.sent[0].content, [{ type: "text", text: "继续说话" }]);
});

test("image admission rejection by a text-only model retries only the text with the same request ID", async (t) => {
  const f = await cameraFixture(t);
  f.ctx.get = () => ({ async saveImage() { return imageRef; } });
  await f.state({ enabled: true });
  await f.upload();
  f.c.native.prompt = async (request) => {
    f.sent.push(request);
    if (request.content.length > 1)
      throw Object.assign(new Error("Model does not support image input"), { code: "session/attachment-invalid" });
  };
  f.calls.recordInteraction(f.c, { kind: "poke" });
  await f.calls.submit(f.c, "text-model", 1, async () => "你好");
  assert.deepEqual(f.sent.map((p) => p.requestId), ["text-model", "text-model"]);
  assert.deepEqual(f.sent[1].content, [{ type: "text", text: "你好" }]);
  assert.deepEqual(notice(f, f.sent[1]), { interaction: "poke" });
});

test("pre-step matches queued interactions by session and request, preserving other inputs and step metadata", async (t) => {
  const f = await cameraFixture(t);
  const { calls, c, sent } = f;
  assert.throws(() => calls.recordInteraction(c, { kind: "arbitrary text" }), /互动类型/);
  calls.recordInteraction(c, { kind: "head_pat" });
  calls.recordInteraction(c, { kind: "head_pat" });
  assert.equal(sent.length, 0);
  await calls.submit(c, "one", 1, async () => "第一句");
  calls.recordInteraction(c, { kind: "poke" });
  await calls.submit(c, "two", 2, async () => "第二句");
  const [one, two] = sent.map(inputFor);
  const keyboard = inputFor({ requestId: "keyboard", content: [{ type: "text", text: "普通输入" }] });
  const context = { source: { kind: "runtime-context", form: "snapshot", rpcId: "one" } };
  const reject = { kind: "reject" };
  assert.equal(calls.withInputContext("A", reject), reject);
  assert.deepEqual(enter(f, [one], "X").messages, [one]);
  assert.deepEqual(enter(f, [keyboard, context]).messages, [keyboard, context]);
  const originals = Object.freeze([two, keyboard, one, context]);
  const { messages, startsRequestSeries } = enter(f, originals);
  assert.equal(startsRequestSeries, true);
  assert.deepEqual(messages.filter(m => originals.includes(m)), originals);
  assert.equal(messages.length, 6);
  assert.deepEqual(JSON.parse(messages[1].content[0].text), { live2dcall: { interaction: "poke" } });
  assert.deepEqual(JSON.parse(messages[4].content[0].text), { live2dcall: { interaction: "head_pat" } });
  assert.equal(enter(f, originals).messages, originals);
});

test("late model steps stay scoped to the phone input after hangup until the native turn ends", async t => {
  const { calls, c, sent } = await cameraFixture(t);
  calls.recordInteraction(c, { kind: "head_pat" });
  await calls.submit(c, "trailer", 1, async () => "在吗");
  const input = inputFor(sent[0]);
  const { messages } = enter({ calls }, [input]);
  calls.close(c);
  const request = { sessionId: "A", messages };
  const chunks = [{ type: "text-delta", index: 0, text: '我在呀。{"interaction":"head_pat","head_pat_count":1}' }];
  calls.turns.observe("A", { type: "turn/start" });
  for (const data of messages) calls.turns.observe("A", { type: "user/message", data });
  const answer = await Array.fromAsync(phoneReply(calls.turns, request, chunks));
  assert.deepEqual(answer.map(c => c.text), ["我在呀。"]);
  calls.turns.observe("A", { type: "turn/end" });
  assert.equal(phoneReply(calls.turns, request, chunks), chunks);
});

test("failed submissions release their event and hangup drops unclaimed notices before a redial", async (t) => {
  const f = await cameraFixture(t);
  const { calls, c } = f;
  const send = c.native.prompt;
  c.native.prompt = async () => { throw Error("queue unavailable"); };
  calls.recordInteraction(c, { kind: "poke" });
  await assert.rejects(calls.submit(c, "retry", 1, async () => "重试"), /queue unavailable/);
  assert.equal(notice(f, { requestId: "retry" }), undefined);
  assert.equal(calls.turns.inputs.size, 0);
  assert.equal(c.stream.turns.inputs.size, 0);
  c.native.prompt = send;
  await calls.submit(c, "retry", 1, async () => "重试");
  assert.deepEqual(notice(f, f.sent[0]), { interaction: "poke" });
  calls.recordInteraction(c, { kind: "dizzy" });
  await calls.submit(c, "old", 2, async () => "挂断前");
  calls.close(c);
  await calls.open(request("current"));
  assert.equal(notice(f, f.sent[1]), undefined);
});

test("image admission counts the uploaded bytes and a new utterance supersedes a pending camera save", async (t) => {
  const f = await cameraFixture(t);
  await f.state({ enabled: true });
  await f.upload();
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const store = {
    admitPromptContent() {},
    async saveImage() { started.resolve(); return finish.promise; },
  };
  f.ctx.get = () => store;
  const pending = f.calls.submit(f.c, "old-turn", 1, async () => "上一句");
  await started.promise;
  f.calls.advance(f.c, 2);
  finish.resolve({ ...imageRef, bytes: jpeg.length + 100 });
  assert.deepEqual(await pending, { stale: true, accepted: false });
  await f.calls.submit(f.c, "new-turn", 2, async () => "这一句");
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].requestId, "new-turn");
  assert.equal(f.sent[0].content[1].encodedBytes, jpeg.length);
});
test("realistic entry path pins the project and session; hangup keeps the native prompt", async (t) => {
  const { calls, recent, sent } = fixture();
  t.after(() => calls.dispose());
  const first = await calls.open(request());
  assert.equal(recent.get("w1"), first.sessionId);
  const c = calls.get(first.key);
  calls.advance(c, 1);
  const [r1, r2] = await Promise.all([
    calls.submit(c, "u1", 1, async () => "青柚"),
    calls.submit(c, "u1", 1, async () => "duplicate"),
  ]);
  assert.deepEqual(r1, { accepted: true, text: "青柚" });
  assert.deepEqual(r2, { accepted: true, text: "青柚" });
  calls.close(c);
  assert.throws(() => calls.get(first.key));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].sessionId, first.sessionId);
  assert.equal(sent[0].content[0].text, "青柚");
  const resumed = await calls.open(request());
  assert.equal(resumed.sessionId, first.sessionId);
  calls.close(calls.get(resumed.key));
  const attached = await calls.open(request("current"));
  assert.equal(attached.sessionId, "A");
  calls.close(calls.get(attached.key));
  assert.equal(recent.get("w1"), first.sessionId);
  const newCall = await calls.open(request("new"));
  assert.notEqual(newCall.sessionId, first.sessionId);
  calls.close(calls.get(newCall.key));
  const other = await calls.open(request("resume", "X"));
  assert.notEqual(other.sessionId, newCall.sessionId);
});
test("concurrent dial is fenced, same open id retries one operation, archive revokes the lease", async (t) => {
  const { calls, ctx } = fixture();
  t.after(() => calls.dispose());
  const req = request();
  const first = calls.open(req),
    again = calls.open(req);
  await assert.rejects(calls.open(request()), (e) => e.status === 409);
  const [a, b] = await Promise.all([first, again]);
  assert.equal(a.key, b.key);
  ctx.workspaceRegistry.archivedSessionIds.push(a.sessionId);
  assert.throws(
    () => calls.get(a.key),
    (e) => e.status === 410,
  );
  const next = await calls.open(request());
  assert.notEqual(next.sessionId, a.sessionId);
});
test("task termination and observed parent delivery are independent durable facts", async () => {
  const table = new Table(),
    ledger = new TaskLedger(table),
    info = { runId: "run", id: "child", parentSessionId: "parent" };
  await ledger.start(info);
  await ledger.end({
    ...info,
    stopReason: "completed",
    lastAssistantMessage: [{ type: "text", text: "private text" }],
  });
  assert.equal(ledger.list("parent")[0].delivered, false);
  assert.equal(ledger.list("another").length, 0);
  await ledger.delivered(
    "parent",
    { kind: "subagent-settled", senderSessionId: "child" },
    17,
  );
  const cold = new TaskLedger(table);
  assert.equal(cold.list("parent")[0].delivered, true);
  assert.ok(!JSON.stringify([...table.values()]).includes("private text"));
});
test("media routes freeze per call and reject unsupported adapters or untrusted hosts", () => {
  const settings = {
    connections: {
      "voice-asr": { baseUrl: "http://127.0.0.1:10096" },
      "voice-tts": { baseUrl: "http://127.0.0.1:8099" },
    },
  };
  const c = resolveSettings(settings, "w", true);
  settings.connections["voice-tts"].baseUrl = "http://127.0.0.1:9001";
  assert.match(c.tts.url, /:8099/);
  assert.match(resolveSettings(settings, "w", true).tts.url, /:9001/);
  settings.connections["voice-tts"].baseUrl = "https://unapproved.example";
  assert.throws(() => resolveSettings(settings, "w", true));
  settings.connections["voice-tts"].adapter = "other";
  assert.throws(() => resolveSettings(settings, "w", true), /协议/);
  assert.equal(resolveSettings(settings, "w", false).tts.url, undefined);
});

test("punctuation-only ASR text is ignored and resume switches session cleanly when model changes", async (t) => {
  const f = fixture();
  t.after(() => f.calls.dispose());
  const first = await f.calls.open(request("resume", "A"));
  const c = f.calls.get(first.key);
  const emptyReceipt = await f.calls.submit(c, "punc-only", 0, async () => "。，！");
  assert.deepEqual(emptyReceipt, { accepted: false });
  assert.equal(f.sent.length, 0);
  f.calls.close(c);

  const upgraded = new Calls(
    f.ctx,
    {
      connections: {
        "dsh-default": { adapter: "dsh-session", model: "chat-model-a", providerPrefix: "example-provider-" },
      },
    },
    f.recent,
    new TaskLedger(new Table()),
  );
  t.after(() => upgraded.dispose());
  const second = await upgraded.open(request("resume", "A"));
  assert.notEqual(second.sessionId, first.sessionId);
  assert.equal(f.recent.get("w1"), second.sessionId);
});

test("localSettings preserves settings.json model/audio when Host config defaults are empty and allows explicit Host overrides", async (t) => {
  const tmpHome = await mkdtemp(join(tmpdir(), "dsh-phone-home-"));
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmpHome;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    await rm(tmpHome, { recursive: true, force: true });
  });
  await mkdir(join(tmpHome, "dsh-live2dcall"), { recursive: true });
  await writeFile(
    join(tmpHome, "dsh-live2dcall", "settings.json"),
    JSON.stringify({
      connections: {
        "dsh-default": {
          adapter: "dsh-session",
          providerId: "local-llm-provider",
          model: "chat-model-a",
          reasoningEffort: "off",
        },
      },
      audio: {
        bargeInThreshold: 0.055,
      },
    }),
  );
  const emptyHostConfig = {
    avatar: { get: () => ({}) },
    defaults: { get: () => ({}) },
    connections: { get: () => ({}) },
    endpoints: { get: () => ({}) },
    workspaces: { get: () => ({}) },
    allowedHosts: { get: () => [] },
    audio: { get: () => ({}) },
  };
  const merged = await localSettings(emptyHostConfig);
  const resolved = resolveSettings(merged, "w1", false);
  assert.deepEqual(resolved.dialogue, {
    adapter: "dsh-session",
    providerId: "local-llm-provider",
    model: "chat-model-a",
    reasoningEffort: "off",
  });
  assert.equal(resolved.dialogue.providerPrefix, undefined);
  assert.equal(resolved.audio.bargeInThreshold, 0.055);
  assert.equal(resolved.audio.silenceMs, 1350);

  const hostOverrideConfig = {
    ...emptyHostConfig,
    connections: { get: () => ({ "dsh-default": { model: "chat-model-b" } }) },
  };
  const mergedOverride = await localSettings(hostOverrideConfig);
  const resolvedOverride = resolveSettings(mergedOverride, "w1", false);
  assert.equal(resolvedOverride.dialogue.providerId, "local-llm-provider");
  assert.equal(resolvedOverride.dialogue.model, "chat-model-b");
});

test("localSettings auto-migrates legacy dsh-voice-phone/settings.json to dsh-live2dcall/settings.json", async (t) => {
  const tmpHome = await mkdtemp(join(tmpdir(), "dsh-phone-migrate-"));
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmpHome;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    await rm(tmpHome, { recursive: true, force: true });
  });
  await mkdir(join(tmpHome, "dsh-voice-phone"), { recursive: true });
  await writeFile(
    join(tmpHome, "dsh-voice-phone", "settings.json"),
    JSON.stringify({
      audio: { bargeInThreshold: 0.061 },
      allowedHosts: ["voice.example.com"],
    }),
  );
  const emptyHostConfig = {
    avatar: { get: () => ({}) },
    defaults: { get: () => ({}) },
    connections: { get: () => ({}) },
    endpoints: { get: () => ({}) },
    workspaces: { get: () => ({}) },
    allowedHosts: { get: () => [] },
    audio: { get: () => ({}) },
  };
  const merged = await localSettings(emptyHostConfig);
  const resolved = resolveSettings(merged, "w1", false);
  assert.equal(resolved.audio.bargeInThreshold, 0.061);
  assert.ok(merged.allowedHosts.get().includes("voice.example.com"));
  const migratedRaw = await readFile(join(tmpHome, "dsh-live2dcall", "settings.json"), "utf8");
  assert.equal(JSON.parse(migratedRaw).audio.bargeInThreshold, 0.061);
});

test("registerRoutes maps known LlmError codes to actionable 409 messages and logs warning", async () => {
  const registered = new Map();
  const warnings = [];
  const ctx = {
    get: () => undefined,
    logger: { warn: (...args) => warnings.push(args) },
    effect: (factory) => factory(),
    connection: {
      fetch: {
        register: (route) => {
          registered.set(route.path, route);
          return () => {};
        },
      },
    },
  };
  const fakeCalls = {
    async open() {
      const err = new Error('provider "local-llm-provider" has no model "missing-model"');
      err.code = "UNKNOWN_MODEL";
      throw err;
    },
  };
  registerRoutes(ctx, fakeCalls, { info: () => ({}), file: () => new Response() });
  const openRoute = registered.get("/api/dsh-live2dcall/open");
  const res = await openRoute.fetch(
    new Request("https://host/api/dsh-live2dcall/open", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ anchor: "A", mode: "resume", media: false, openId: "id1" }),
    }),
  );
  assert.equal(res.status, 409);
  const payload = await res.json();
  assert.match(payload.error, /所选模型在当前 DSH 提供方下不存在/);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0][1], "open");
  assert.equal(warnings[0][2], "UNKNOWN_MODEL");
});

test("Tailscale CGNAT 100.64.0.0/10 hosts are accepted and auto model follows arbitrary DSH provider", async (t) => {
  const tailscaleCfg = resolveSettings(
    {
      connections: {
        "custom-asr": { adapter: "openai-multipart-asr", baseUrl: "http://100.64.0.10:10096" },
        "custom-tts": { adapter: "http-pcm-tts", baseUrl: "http://100.64.0.10:8099" },
        "dsh-default": { adapter: "dsh-session", model: "auto", providerPrefix: "*" },
      },
    },
    "w1",
    true,
  );
  assert.match(tailscaleCfg.asr.url, /100\.64\.0\.10:10096/);
  assert.match(tailscaleCfg.tts.url, /100\.64\.0\.10:8099/);

  const f = fixture();
  f.ctx.agentDefaultModel = {
    currentSelection: () => ({ provider: "deepseek-official", model: "deepseek-chat" }),
  };
  const customSession = {
    id: "A",
    session: { header: { id: "A" } },
    model: {
      current: () => ({ provider: "deepseek-official", model: "deepseek-chat" }),
      select: () => {},
    },
  };
  f.ctx.sessionController.resolveAgent = async (id) => ({
    agent: id === "A" ? customSession : {
      id,
      session: { header: { id } },
      model: {
        current: () => ({ provider: "deepseek-official", model: "deepseek-chat" }),
        select: () => {},
      },
    },
  });
  const autoCalls = new Calls(
    f.ctx,
    {
      connections: {
        "dsh-default": { adapter: "dsh-session", model: "auto", providerPrefix: "*" },
      },
    },
    f.recent,
    new TaskLedger(new Table()),
  );
  t.after(() => {
    f.calls.dispose();
    autoCalls.dispose();
  });
  const currentOpened = await autoCalls.open(request("current", "A"));
  assert.equal(currentOpened.sessionId, "A");
  autoCalls.close(autoCalls.get(currentOpened.key));

  const freshOpened = await autoCalls.open(request("new", "A"));
  assert.notEqual(freshOpened.sessionId, "A");
  autoCalls.close(autoCalls.get(freshOpened.key));
});

test("text-only trial calls emit sentence and turn_end events without buffering TTS audio so thinking always clears", async (t) => {
  const f = fixture();
  t.after(() => f.calls.dispose());
  const opened = await f.calls.open(request("current", "A"));
  const c = f.calls.get(opened.key);
  f.calls.recordInteraction(c, { kind: "poke" });
  await f.calls.submit(c, "txt-1", 1, async () => "你好");
  const start = { seq: 1, type: "turn/start", data: { turn: 1 } };
  f.calls.turns.observe("A", start);
  c.stream.take({ type: "event", event: start });
  const { messages } = enter(f, [inputFor(f.sent[0])]);
  assert.equal(messages.length, 2);
  for (const [index, data] of messages.entries()) {
    const event = { seq: index + 2, type: "user/message", data };
    c.stream.take({ type: "event", event });
    f.calls.turns.observe("A", event);
  }
  assert.ok(f.calls.turns.get("A").isPurePhoneTurn, "the plugin notice must not take ownership of the turn");
  c.stream.take({ type: "assistant-stream", frame: { type: "start", turn: 1, attemptId: "att-1" } });
  c.stream.take({
    type: "assistant-stream",
    frame: { type: "chunk", attemptId: "att-1", index: 0, chunk: { type: "text-delta", text: "你好，已收到。" } },
  });
  c.stream.take({
    type: "assistant-stream",
    frame: { type: "end", attemptId: "att-1", index: 1, outcome: { kind: "committed", eventType: "assistant/message" } },
  });
  c.stream.take({ type: "event", event: { seq: 4, type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } } });

  const batch = await f.calls.poll(c, 0, new AbortController().signal);
  assert.equal(c.sayable.size, 0, "text-only trial must not queue TTS audio");
  assert.deepEqual(
    batch.events.map((e) => e.type),
    ["sentence", "turn_end"],
  );
  assert.equal(batch.events[0].text, "你好，已收到。");
  assert.equal(batch.events[0].epoch, 1);
  assert.equal(batch.events[1].epoch, 1);
  f.calls.close(c);
});

test("live2d_perform inspects capabilities, dispatches avatar_cmd over /events, and interaction feedback injects once", async (t) => {
  const f = fixture();
  t.after(() => f.calls.dispose());
  const avatarStub = {
    async info() {
      return {
        enabled: true,
        expressions: [
          { id: "脸红", label: "脸红", category: "expression", group: null },
          { id: "爱心眼", label: "爱心眼", category: "expression", group: "eyeOverride" },
          { id: "黑框眼镜", label: "黑框眼镜", category: "outfit", group: "glasses" },
        ],
        gestures: { explain: [1, 2], special_wave: [3] },
        gestureMeta: [
          { id: "explain", label: "举手", kind: "pair", group: "leftHand" },
          { id: "special_wave", label: "招手", kind: "clip" },
        ],
      };
    },
  };
  const tool = createLive2DTool(f.calls, avatarStub);

  // Outside call: status works, perform politely reports inactive
  const idleStatus = await tool.execute({ action: "status" }, { agent: { id: "A" } });
  assert.equal(idleStatus.ok, true);
  assert.equal(idleStatus.activeCall, false);
  assert.equal(idleStatus.available.expressions.length, 2);
  assert.equal(idleStatus.available.outfits.length, 1);
  assert.equal(idleStatus.available.proceduralActions.length, 4);

  const idlePerform = await tool.execute({ expressions: ["脸红"] }, { agent: { id: "A" } });
  assert.equal(idlePerform.ok, false);
  assert.equal(idlePerform.activeCall, false);

  // During active call: update state, record interaction, execute perform
  const opened = await f.calls.open(request("current", "A"));
  const c = f.calls.get(opened.key);
  f.calls.updateAvatarState(c, {
    activeExpressions: [],
    activeOutfits: ["黑框眼镜"],
    activeGestures: ["explain", 42], activeActions: ["tilt"],
    gazeMode: "camera",
    vigor: "normal",
    cameraPreset: "half",
  });
  f.calls.recordInteraction(c, { kind: "head_pat" });

  const activeStatus = await tool.execute({ action: "status" }, { agent: { id: "A" } });
  assert.equal(activeStatus.activeCall, true);
  assert.deepEqual(activeStatus.current.activeOutfits, ["黑框眼镜"]);
  assert.deepEqual(activeStatus.current.activeGestures, ["explain"]);
  assert.deepEqual(activeStatus.current.activeActions, ["tilt"]);
  assert.equal(activeStatus.available.gestures[0].group, "leftHand");
  assert.equal(activeStatus.recentInteraction.kind, "head_pat");

  const res = await tool.execute(
    {
      expressions: ["脸红", "不存在的表情", " 脸红 "],
      expression_mode: "pulse",
      duration_sec: 4,
      outfits: ["黑框眼镜", "黑框眼镜", "不存在的装扮"],
      outfit_mode: "toggle",
      gesture: "点头",
      camera: "closeup",
      gaze: "camera",
      vigor: "lively",
    },
    { agent: { id: "A" } },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.applied.expressions, { mode: "pulse", ids: ["脸红"], durationSec: 4 });
  assert.deepEqual(res.applied.outfits, { mode: "toggle", ids: ["黑框眼镜"] });
  assert.equal(res.applied.action, "nod");
  assert.equal(res.applied.camera, "closeup");
  assert.deepEqual(res.ignored, [
    { field: "expressions", value: "不存在的表情" }, { field: "outfits", value: "不存在的装扮" },
  ]);

  const polled = await f.calls.poll(c, 0, new AbortController().signal);
  assert.equal(polled.events.length, 1);
  assert.equal(polled.events[0].type, "avatar_cmd");
  assert.equal(polled.events[0].command.action, "nod");

  // The original words and the DSH context notice retain separate sources.
  const r1 = await f.calls.submit(c, "int-1", 1, async () => "今天天气不错");
  assert.deepEqual(r1, { accepted: true, text: "今天天气不错" });
  assert.equal(f.sent[0].content[0].text, "今天天气不错");
  assert.deepEqual(notice(f, f.sent[0]), { interaction: "head_pat" });

  // Next turn without new interaction has no prefix
  const r2 = await f.calls.submit(c, "int-2", 1, async () => "继续吧");
  assert.deepEqual(r2, { accepted: true, text: "继续吧" });
  assert.equal(f.sent[1].content[0].text, "继续吧");
  assert.equal(notice(f, f.sent[1]), undefined);

  // Dizzy overrides poke; stale >30s interaction is dropped
  f.calls.recordInteraction(c, { kind: "poke" });
  f.calls.recordInteraction(c, { kind: "dizzy" });
  await f.calls.submit(c, "int-3", 1, async () => "别晕");
  assert.equal(f.sent[2].content[0].text, "别晕");
  assert.deepEqual(notice(f, f.sent[2]), { interaction: "dizzy" });

  f.calls.recordInteraction(c, { kind: "head_pat" });
  c.pendingInteractions[0].at = Date.now() - 45_000;
  await f.calls.submit(c, "int-4", 1, async () => "过很久了");
  assert.equal(f.sent[3].content[0].text, "过很久了");
  assert.equal(notice(f, f.sent[3]), undefined);

  f.calls.close(c);
});

test("reasoningEffort seeds fresh independent calls but never overwrites existing session selections", async (t) => {
  const w = { id: "w1", title: "项目一", sessionIds: ["A"] };
  const recent = new Table();
  const selections = new Map([
    ["A", { provider: "example-provider-local", model: "chat-model-default", reasoningEffort: "high" }],
  ]);
  const selectCalls = [];
  const mkAgent = (id) => ({
    id,
    session: { header: { id } },
    model: {
      current: () => ({ ...selections.get(id) }),
      select: (next) => {
        selectCalls.push({ id, next: { ...next } });
        selections.set(id, { ...next });
      },
    },
  });
  const agents = new Map([["A", mkAgent("A")]]);
  const ctx = {
    workspaceRegistry: { list: () => [w], get: (id) => (id === "w1" ? w : undefined), archivedSessionIds: [] },
    agentDefaultModel: { currentSelection: () => ({ provider: "example-provider-local", model: "chat-model-default", reasoningEffort: "high" }) },
    llm: { resolveCallConfig: async () => ({}) },
    sessionController: {
      async create() {
        const id = "fresh-" + agents.size;
        selections.set(id, { provider: "example-provider-local", model: "chat-model-default", reasoningEffort: "high" });
        agents.set(id, mkAgent(id));
        w.sessionIds.push(id);
        return { sessionId: id };
      },
      async resolveAgent(id) {
        return { agent: agents.get(id) };
      },
      async *follow({ address }, signal) {
        yield { type: "snapshot", header: { id: address.sessionId } };
        if (!signal.aborted) await new Promise((r) => signal.addEventListener("abort", r, { once: true }));
      },
      async prompt() {
        return { accepted: true };
      },
    },
  };
  const cfg = {
    connections: {
      "dsh-default": {
        adapter: "dsh-session",
        providerId: "example-provider-local",
        model: "chat-model-default",
        reasoningEffort: "off",
      },
    },
  };
  const calls = new Calls(ctx, cfg, recent, new TaskLedger(new Table()));
  t.after(() => calls.dispose());

  // 1. Existing "current" session with reasoningEffort="high" must NOT be overwritten to "off"
  const cur = await calls.open(request("current", "A"));
  assert.equal(selections.get("A").reasoningEffort, "high");
  assert.equal(selectCalls.length, 0);
  calls.close(calls.get(cur.key));

  // 2. Fresh independent session gets initial default reasoningEffort="off"
  const fresh = await calls.open(request("new", "A"));
  assert.equal(selections.get(fresh.sessionId).reasoningEffort, "off");
  assert.equal(selectCalls.length, 1);
  calls.close(calls.get(fresh.key));

  // 3. After user manually changes that independent session to "high", resuming it preserves "high"
  selections.set(fresh.sessionId, {
    provider: "example-provider-local",
    model: "chat-model-default",
    reasoningEffort: "high",
  });
  const resumed = await calls.open(request("resume", "A"));
  assert.equal(resumed.sessionId, fresh.sessionId);
  assert.equal(selections.get(fresh.sessionId).reasoningEffort, "high");
  assert.equal(selectCalls.length, 1, "resume must not call model.select to overwrite user's reasoningEffort");
  calls.close(calls.get(resumed.key));
});

test("P2-04 L1/L2 avatar tools cannot target a redial or act after cancellation", async t => {
  const { calls } = fixture();
  t.after(() => calls.dispose());
  const open = async () => calls.get((await calls.open(request("current"))).key);
  const a = await open();
  const action = (gate, signal) => createLive2DTool(calls, { info: () => gate.promise })
    .execute({ gesture: "nod" }, { agent: { id: "A" }, signal });
  const first = Promise.withResolvers();
  const delayed = action(first);
  calls.close(a);
  const b = await open();
  first.resolve({ enabled: true });
  assert.equal((await delayed).ok, false);
  const second = Promise.withResolvers();
  const controller = new AbortController();
  const cancelled = action(second, controller.signal);
  controller.abort();
  second.resolve({ enabled: true });
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.deepEqual(b.events, []);
});

test("P2-11 L3 stale recognition stops before attachment storage, including during agent resolution", async t => {
  const f = await cameraFixture(t);
  let saves = 0;
  f.ctx.get = () => ({ saveImage() { saves++; return imageRef; } });
  await f.state({ enabled: true });
  await f.upload();
  const text = Promise.withResolvers();
  const pending = f.calls.submit(f.c, "first", 1, () => text.promise);
  f.calls.advance(f.c, 2);
  text.resolve("旧输入");
  assert.deepEqual(await pending, { stale: true, accepted: false });
  const agent = Promise.withResolvers();
  const original = f.c.native.resolveAgent;
  f.c.native.resolveAgent = () => agent.promise;
  const second = f.calls.submit(f.c, "second", 2, async () => "上一句");
  await new Promise(setImmediate);
  f.calls.advance(f.c, 3);
  agent.resolve(await original("A"));
  assert.deepEqual(await second, { stale: true, accepted: false });
  assert.equal(saves, 0);
  assert.equal(f.sent.length, 0);
});

test("P2-11 L4 duplicate IDs validate epoch but cannot interrupt playback, hangup releases call state", async t => {
  const { calls, sent } = fixture();
  t.after(() => calls.dispose());
  const c = calls.get((await calls.open(request("current"))).key);
  const receipt = await calls.submit(c, "id", 1, async () => "第一句");
  const playback = c.playback;
  await assert.rejects(calls.submit(c, "id", -1, assert.fail), { status: 400 });
  assert.deepEqual(await calls.submit(c, "id", 2, assert.fail), receipt);
  assert.equal(sent.length, 1);
  assert.equal(c.epoch, 1);
  assert.equal(playback.signal.aborted, false);
  calls.recordInteraction(c, { kind: "poke" });
  c.attempts.set("paused", new Set());
  c.sayable.set("sentence", {});
  calls.close(c);
  assert.ok(playback.signal.aborted && c.abort.signal.aborted);
  for (const map of [c.asrStreams, c.attempts, c.pending, c.sayable, c.inputEvents, c.waiters])
    assert.equal(map.size, 0);
  assert.deepEqual(c.pendingInteractions, []);
  assert.deepEqual(c.events, []);
});

test("P2-07 both mixed input orders settle exactly once without speech, filtering or task ownership", async t => {
  for (const ids of [["phone", "steer"], ["steer", "phone"], ["phone"], ["steer"]]) {
    const { calls } = fixture();
    t.after(() => calls.dispose());
    const c = calls.get((await calls.open(request("current"))).key);
    const hadPhone = ids.includes("phone"), pure = hadPhone && ids.length === 1;
    if (hadPhone) await calls.submit(c, "phone", 1, async () => "你好");
    let seq = 0;
    const event = (type, data) => {
      const event = { type, data, seq: ++seq };
      calls.turns.observe("A", event);
      c.stream.take({ type: "event", event });
    };
    event("turn/start", { turn: 1 });
    const messages = [];
    for (const rpcId of ids) {
      messages.push({ role: "user", source: { kind: "user", rpcId } });
      if (rpcId === "phone") messages.push({ role: "user", source: { kind: "plugin:dsh-live2dcall", form: "notice" } });
    }
    for (const msg of messages) event("user/message", msg);
    const turn = calls.turns.get("A");
    assert.equal(turn.isPurePhoneTurn, pure);
    assert.equal(turn.hadPhoneInput, hadPhone);
    await calls.tasks.started({ parentSessionId: "A", id: "child", runId: "run" }, turn);
    assert.equal(calls.tasks.list("A").length, Number(pure));
    const text = '收到。{"interaction":"head_pat","head_pat_count":1}';
    const raw = [{ type: "text-delta", index: 0, text }];
    const output = await Array.fromAsync(phoneReply(calls.turns, { sessionId: "A", messages }, raw));
    assert.equal(output[0].text, pure ? "收到。" : text);
    event("assistant/message", { message: { content: [{ type: "text", text }] } });
    if (!pure) event("approval/asked", { id: "check" });
    event("turn/end", { turn: 1, reason: { kind: "completed" } });
    event("turn/end", { turn: 1, reason: { kind: "completed" } });
    assert.deepEqual(c.events.filter(e => e.type === "sentence").map(e => e.text), pure ? ["收到。"] : []);
    assert.deepEqual(c.events.filter(e => e.type === "turn_end").map(e => e.requestId), hadPhone ? ["phone"] : []);
    assert.equal(calls.turns.get("A"), undefined);
    calls.close(c);
  }
});

test("P2-07 discarded inbox input releases its notice, registration and wait exactly once", async t => {
  const { calls, sent } = fixture();
  t.after(() => calls.dispose());
  const c = calls.get((await calls.open(request("current"))).key);
  calls.recordInteraction(c, { kind: "poke" });
  await calls.submit(c, "discard", 1, async () => "还在排队");
  const { source } = inputFor(sent[0]);
  calls.discardInput("X", source);
  assert.equal(c.inputEvents.size, 1);
  calls.discardInput("A", source);
  calls.discardInput("A", source);
  assert.equal(c.inputEvents.size, 0);
  assert.equal(c.pending.size, 0);
  assert.equal(calls.turns.inputs.size, 0);
  assert.equal(c.stream.turns.inputs.size, 0);
  assert.deepEqual(c.events.map(e => [e.type, e.requestId]), [["turn_end", "discard"]]);
});

test("voice sentences carry requestId while settled subagent summaries omit it", async t => {
  const { calls } = fixture();
  t.after(() => calls.dispose());
  const c = calls.get((await calls.open(request("current"))).key);
  await calls.submit(c, "req-1", 1, async () => "开始");
  c.stream.durable({ type: "turn/start", data: { turn: 1 } });
  c.stream.durable({ type: "user/message", data: { source: { kind: "user", rpcId: "req-1" } } });
  c.stream.take({ type: "assistant-stream", frame: { type: "start", turn: 1, attemptId: "a1" } });
  c.stream.take({ type: "assistant-stream", frame: { type: "chunk", attemptId: "a1", index: 0, chunk: { type: "text-delta", text: "好的。" } } });
  c.stream.take({ type: "assistant-stream", frame: { type: "end", attemptId: "a1", index: 1, outcome: { kind: "committed", eventType: "assistant/message" } } });
  c.stream.durable({ type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });

  await calls.tasks.started({ parentSessionId: "A", id: "child-1", runId: "r1" }, { isPurePhoneTurn: true });
  await calls.tasks.end({ runId: "r1", stopReason: "completed", lastAssistantMessage: [{ type: "text", text: "done" }] });
  c.stream.durable({ type: "turn/start", data: { turn: 2 } });
  c.stream.durable({ type: "user/message", seq: 10, data: { source: { kind: "subagent-settled", senderSessionId: "child-1", stopReason: "completed" } } });
  await calls.tasks.delivered("A", { kind: "subagent-settled", senderSessionId: "child-1", stopReason: "completed" }, 10);
  c.stream.take({ type: "assistant-stream", frame: { type: "start", turn: 2, attemptId: "a2" } });
  c.stream.take({ type: "assistant-stream", frame: { type: "chunk", attemptId: "a2", index: 0, chunk: { type: "text-delta", text: "子任务已完成。" } } });
  c.stream.take({ type: "assistant-stream", frame: { type: "end", attemptId: "a2", index: 1, outcome: { kind: "committed", eventType: "assistant/message" } } });
  c.stream.durable({ type: "turn/end", data: { turn: 2, reason: { kind: "completed" } } });

  const sentences = c.events.filter(e => e.type === "sentence").map(e => [e.text, e.requestId ?? null]);
  assert.deepEqual(sentences, [["好的。", "req-1"], ["子任务已完成。", null]]);
});

test("camera/frame rejects disabled or stale metadata before reading request body", async t => {
  const f = await cameraFixture(t);
  let pulls = 0;
  const unread = () => new ReadableStream({ pull() { pulls++; } }, new CountQueuingStrategy({ highWaterMark: 0 }));
  assert.equal((await f.upload(unread())).status, 409);
  assert.equal(pulls, 0);
  assert.equal((await f.state({ enabled: true, facing: "user", revision: 1 })).status, 200);
  assert.equal((await f.upload(unread(), { "x-camera-revision": "0" })).status, 409);
  assert.equal((await f.upload(unread(), { "x-camera-facing": "environment" })).status, 409);
  assert.equal((await f.upload(unread(), { "x-camera-width": "0" })).status, 400);
  assert.equal(pulls, 0);
});

test("speech mode defaults to brief, honors config/open overrides and toggles live via POST speech/mode", async t => {
  const f = await cameraFixture(t);
  assert.equal(f.c.speechMode, "brief");
  assert.equal(f.c.stream.speech.mode, "brief");
  assert.equal((await f.post("speech/mode", JSON.stringify({ mode: "invalid" }), { "content-type": "application/json" })).status, 400);
  const res = await f.post("speech/mode", JSON.stringify({ mode: "full" }), { "content-type": "application/json" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, speechMode: "full" });
  assert.equal(f.c.speechMode, "full");
  assert.equal(f.c.stream.speech.mode, "full");
  f.calls.close(f.c);

  const opened = await f.calls.open({ ...request("current"), speechMode: "full" });
  assert.equal(opened.speechMode, "full");
  assert.equal(f.calls.get(opened.key).speechMode, "full");
});

test("invisible voice track coordinates llm/stream with ReplyStream across multi-step, voice-only, empty, abort and typed turns", async t => {
  const { calls } = fixture();
  t.after(() => calls.dispose());
  const c = calls.get((await calls.open(request("current"))).key);
  let seq = 0;
  const durable = (type, data) => {
    const event = { type, data, seq: ++seq };
    calls.turns.observe("A", event);
    c.stream.take({ type: "event", event });
  };
  const runStep = async (turnNum, attemptId, rawText, { abortAfterVoice = false, userMessages } = {}) => {
    const options = { sessionId: "A", messages: userMessages };
    const deltas = Array.from(rawText, text => ({ type: "text-delta", index: 0, text }));
    async function* source() {
      for (const d of deltas) {
        yield d;
        if (abortAfterVoice && d.text === ">") throw new Error("stream dropped");
      }
      yield { type: "block-end", index: 0, block: { type: "text", text: rawText } };
      yield { type: "finish", reason: { kind: "stop" } };
    }
    const filtered = phoneReply(calls.turns, options, source(), calls.voiceChannel("A"));
    c.stream.take({ type: "assistant-stream", frame: { type: "start", turn: turnNum, attemptId } });
    const visible = [];
    let idx = 0;
    let blockText = null;
    try {
      for await (const chunk of filtered) {
        if (chunk.type === "text-delta") {
          visible.push(chunk.text);
          c.stream.take({ type: "assistant-stream", frame: { type: "chunk", attemptId, index: idx++, chunk } });
        } else if (chunk.type === "block-end") {
          blockText = chunk.block.text;
        }
      }
      c.stream.take({
        type: "assistant-stream",
        frame: { type: "end", attemptId, index: idx, outcome: { kind: "committed", eventType: "assistant/message" } },
      });
    } catch {
      c.stream.take({
        type: "assistant-stream",
        frame: { type: "end", attemptId, index: idx, outcome: { kind: "abandoned" } },
      });
    }
    return { visible: visible.join(""), blockText };
  };

  // Turn 1: Step 1 uses <voice> + Markdown body; Step 2 uses plain text; Step 3 uses <voice>-only; Step 4 uses empty <voice>.
  await calls.submit(c, "req-v1", 1, async () => "帮我改一下");
  const phoneMsgs = [{ role: "user", source: { kind: "user", rpcId: "req-v1" } }];
  durable("turn/start", { turn: 1 });
  durable("user/message", phoneMsgs[0]);

  const s1 = await runStep(1, "att-1", "<voice>我先帮你检查配置文件。</voice>\n\n### 检查结果\n- config.mjs 正常", { userMessages: phoneMsgs });
  assert.equal(s1.visible, "### 检查结果\n- config.mjs 正常");
  assert.equal(s1.blockText, "### 检查结果\n- config.mjs 正常");

  const s2 = await runStep(1, "att-2", "全部检查完了，一切正常。", { userMessages: phoneMsgs });
  assert.equal(s2.visible, "全部检查完了，一切正常。");

  const s3 = await runStep(1, "att-3", "<voice>只说这一句。</voice>", { userMessages: phoneMsgs });
  assert.equal(s3.visible, "只说这一句。");
  assert.equal(s3.blockText, "只说这一句。");

  const s4 = await runStep(1, "att-4", "<voice>   </voice>\n兜底正文。", { userMessages: phoneMsgs });
  assert.equal(s4.visible, "兜底正文。");

  durable("turn/end", { turn: 1, reason: { kind: "completed" } });
  const spoken = c.events.filter(e => e.type === "sentence").map(e => [e.text, e.requestId]);
  // Steps three and four stay in chat. The first two already used this
  // turn's allowance, even though they used different speech sources.
  assert.deepEqual(spoken, [
    ["我先帮你检查配置文件。", "req-v1"],
    ["全部检查完了，一切正常。", "req-v1"],
  ]);

  // Turn 2: Aborted stream after partial <voice> drops the voice attempt cleanly.
  c.events.length = 0;
  await calls.submit(c, "req-v2", 2, async () => "再查一个");
  const phoneMsgs2 = [{ role: "user", source: { kind: "user", rpcId: "req-v2" } }];
  durable("turn/start", { turn: 2 });
  durable("user/message", phoneMsgs2[0]);
  // Simulate error mid-stream after speaking a sentence inside <voice>
  const errOptions = { sessionId: "A", messages: phoneMsgs2 };
  async function* broken() {
    yield { type: "text-delta", index: 0, text: "<voice>说到一半断了。" };
    throw new Error("network lost");
  }
  await assert.rejects(async () => {
    for await (const _ of phoneReply(calls.turns, errOptions, broken(), calls.voiceChannel("A"))) {}
  }, /network lost/);
  const drops = c.events.filter(e => e.type === "drop");
  assert.equal(drops.length, 1);
  assert.match(drops[0].attempt, /^voice-/);
  assert.equal(drops[0].attempt, c.events.find(e => e.type === "sentence").attempt);
  await runStep(2, "att-retry", "<voice>第一次重试。恢复了。</voice>\n正文", { userMessages: phoneMsgs2 });
  assert.deepEqual(c.events.filter(e => e.type === "sentence" && e.attempt !== drops[0].attempt)
    .map(e => e.text), ["第一次重试。", "恢复了。"]);
  durable("turn/end", { turn: 2, reason: { kind: "completed" } });

  // Turn 3: Typed (non-phone) turn during an active call still strips stray <voice> tags without speaking.
  c.events.length = 0;
  const typedMsgs = [{ role: "user", source: { kind: "user", rpcId: "typed-1" } }];
  durable("turn/start", { turn: 3 });
  durable("user/message", typedMsgs[0]);
  const sTyped = await runStep(3, "att-typed", "<voice>不该发声</voice>\n\n纯文字回复。", { userMessages: typedMsgs });
  assert.equal(sTyped.visible, "纯文字回复。");
  assert.equal(sTyped.blockText, "纯文字回复。");
  assert.deepEqual(c.events.filter(e => e.type === "sentence"), []);
  durable("turn/end", { turn: 3, reason: { kind: "completed" } });

  // Turn 4: Lagged follow() delivers turn/start AFTER llm/stream already finished Step 1 + Step 2.
  c.events.length = 0;
  await calls.submit(c, "req-v4", 3, async () => "滞后测试");
  const phoneMsgs4 = [{ role: "user", source: { kind: "user", rpcId: "req-v4" } }];
  // Only session/event advances calls.turns first; follow() has NOT received turn/start yet!
  calls.turns.observe("A", { type: "turn/start", seq: ++seq, data: { turn: 4 } });
  calls.turns.observe("A", { type: "user/message", seq: ++seq, data: phoneMsgs4[0] });
  const runLlmOnly = async (rawText) => {
    const out = [];
    for await (const ch of phoneReply(
      calls.turns,
      { sessionId: "A", messages: phoneMsgs4 },
      [...Array.from(rawText, text => ({ type: "text-delta", index: 0, text })),
        { type: "block-end", index: 0, block: { type: "text", text: rawText } },
        { type: "finish", reason: { kind: "stop" } }],
      calls.voiceChannel("A"),
    )) if (ch.type === "text-delta") out.push(ch);
    return out;
  };
  const step1Deltas = await runLlmOnly("<voice>先查一下配置。</voice>\n正在读取 config.mjs");
  const step2Deltas = await runLlmOnly("全部正常。");
  // Now lagged follow() finally delivers Turn 4 events and assistant-stream frames!
  c.stream.take({ type: "event", event: { type: "turn/start", seq: ++seq, data: { turn: 4 } } });
  c.stream.take({ type: "event", event: { type: "user/message", seq: ++seq, data: phoneMsgs4[0] } });
  for (const [attemptId, deltas] of [["lag-1", step1Deltas], ["lag-2", step2Deltas]]) {
    c.stream.take({ type: "assistant-stream", frame: { type: "start", turn: 4, attemptId } });
    deltas.forEach((chunk, index) =>
      c.stream.take({ type: "assistant-stream", frame: { type: "chunk", attemptId, index, chunk } }));
    c.stream.take({
      type: "assistant-stream",
      frame: { type: "end", attemptId, index: deltas.length, outcome: { kind: "committed", eventType: "assistant/message" } },
    });
  }
  c.stream.take({ type: "event", event: { type: "turn/end", seq: ++seq, data: { turn: 4, reason: { kind: "completed" } } } });
  assert.deepEqual(c.events.filter(e => e.type === "sentence").map(e => e.text), ["先查一下配置。", "全部正常。"]);
});

test("redial with the same session and epoch cannot claim the previous call's next tool step", async t => {
  const { calls, sent } = fixture();
  t.after(() => calls.dispose());
  const dial = async () => calls.get((await calls.open(request("current"))).key);
  const a = await dial();
  const observe = (type, data) => calls.turns.observe("A", { type, data });
  await calls.submit(a, "old", 1, async () => "先检查");
  observe("turn/start", { turn: 1 });
  observe("user/message", inputFor(sent[0]));
  calls.close(a);
  const b = await dial();
  await calls.submit(b, "new", 1, async () => "重新拨号");
  const reply = async (i, words) => {
    const options = { sessionId: "A", messages: [inputFor(sent[i])] };
    const text = "<voice>" + words + "</voice>正文";
    const stream = [{ type:"text-delta", index:0, text }, { type:"finish", reason:{kind:"stop"} }];
    return Array.fromAsync(phoneReply(calls.turns, options, stream, calls.voiceChannel("A")));
  };
  const old = await reply(0, "上一通。");
  assert.equal(old[0].text, "正文");
  assert.equal(b.sayable.size, 0);
  assert.deepEqual(b.events, []);
  observe("turn/end", { turn: 1 });
  observe("turn/start", { turn: 2 });
  observe("user/message", inputFor(sent[1]));
  await reply(1, "新通话。");
  assert.deepEqual(b.events.map(e => [e.type,e.requestId,e.text]), [["sentence","new","新通话。"]]);
});

test("lease boundary denies read paths and in-flight tools but still releases discarded input", async t => {
  const { calls, sent } = fixture();
  t.after(() => calls.dispose());
  const c = calls.get((await calls.open(request("current"))).key);
  calls.recordInteraction(c, {kind:"poke"});
  await calls.submit(c, "queued", 1, async () => "你好");
  const gate = Promise.withResolvers();
  const status = () => createLive2DTool(calls, { info: () => gate.promise })
    .execute({ action:"status" }, { agent:{id:"A"} });
  const delayed = status();
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  c.until = now;
  gate.resolve({enabled:true});
  assert.equal((await delayed).activeCall, false);
  assert.equal((await status()).activeCall, false);
  assert.equal(calls.voiceChannel("A"), null);
  assert.throws(() => calls.get(c.key), {status:410});
  assert.equal(calls.cameraCall("A"), null);
  assert.equal(calls.active, c);
  calls.discardInput("A", inputFor(sent[0]).source);
  assert.equal(c.inputEvents.size + c.pending.size, 0);
  assert.deepEqual(c.events.map(e => e.type), ["turn_end"]);
});

test("a paused voice stream cannot keep speaking after expiry or a real keyboard steer", async t => {
  for (const reason of ["expired","steer","archive"]) {
    const { calls, sent, ctx } = fixture();
    t.after(() => calls.dispose());
    const c = calls.get((await calls.open(request("current"))).key);
    await calls.submit(c, "id", 1, async () => "输入");
    calls.turns.observe("A", { type:"turn/start", data:{turn:1} });
    calls.turns.observe("A", { type:"user/message", data:inputFor(sent[0]) });
    const step = calls.voiceChannel("A").beginStep();
    if (reason === "expired") c.until = 0;
    if (reason === "steer") calls.turns.observe("A", { type:"user/message", data:{source:{kind:"user", rpcId:"keyboard"}} });
    if (reason === "archive") ctx.workspaceRegistry.archivedSessionIds.push("A");
    step.onVoice("过期语音。", true);
    assert.deepEqual(c.events, []);
    assert.equal(calls.active, c);
  }
});

// Replay the two independent cursors. DSH opens its assistant attempt after the
// llm/stream listener returns, but before the first lazy iterator.next().
async function replyFixture(t) {
  const { calls, sent } = fixture();
  t.after(() => calls.dispose());
  const c = calls.get((await calls.open(request("current"))).key);
  await calls.submit(c, "owned", 1, async () => "输入");
  let seq = 0;
  const pending = [];
  const event = (type, data) => {
    const event = { type, data, seq: ++seq };
    calls.turns.observe("A", event);
    pending.push({ type: "event", event });
  };
  const follow = () => {
    for (const packet of pending.splice(0)) c.stream.take(packet);
  };
  event("turn/start", { turn: 1 });
  const input = inputFor(sent[0]);
  event("user/message", input);
  const attempt = async (id, raw, {
    mode = "brief", step = 1, live = true, omit = false, omitEnd = false, outcome = "stop", blockOnly = false,
  } = {}) => {
    calls.setSpeechMode(c, mode);
    const frame = data => {
      const frame = { attemptId: id, ...data };
      if (live === true || (live === "start" && frame.type === "start")) calls.assistantFrame("A", frame);
      if (!omit && !(omitEnd && frame.type === "end")) pending.push({ type: "assistant-stream", frame });
    };
    async function* chunks() {
      yield { type: "block-start", index: 0, blockType: "text" };
      if (!blockOnly) yield { type: "text-delta", index: 0, text: raw };
      if (outcome === "throw") throw Error("fixture");
      yield { type: "block-end", index: 0, block: { type: "text", text: raw } };
      if (outcome !== "eof")
        yield { type: "finish", reason: { kind: outcome === "abandoned" ? "stop" : outcome } };
    }
    const filtered = phoneReply(calls.turns, { sessionId: "A", messages: [input] }, chunks(), calls.voiceChannel("A"));
    frame({ type: "start", turn: 1, step });
    let index = 0, text = "";
    try {
      for await (const chunk of filtered) {
        if (chunk.type === "block-end") text = chunk.block.text;
        frame({ type: "chunk", chunk, index: index++ });
      }
    } catch (e) {
      if (outcome !== "throw" || e.message !== "fixture") throw e;
    }
    const failed = ["error", "throw", "aborted"].includes(outcome);
    const eventType = failed ? "assistant/attempt" : "assistant/message";
    if (outcome !== "abandoned")
      event(eventType, { turn: 1, step, ...(!failed && { message: { content: [{type:"text", text}] } }) });
    frame({ type: "end", index, outcome: outcome === "abandoned"
      ? {kind:"abandoned"} : { kind:"committed", eventType, seq } });
    return text;
  };
  const retained = () => {
    const dropped = new Set(c.events.filter(e => e.type === "drop").map(e => e.attempt));
    return c.events.filter(e => e.type === "sentence" && !dropped.has(e.attempt)).map(e => e.text);
  };
  return { calls, c, attempt, event, follow, retained };
}

test("each step retains its own speech mode and order during a lagged same-prefix replay", async t => {
  for (const live of [true, false]) {
    const f = await replyFixture(t);
    const prefix = "相同前缀".repeat(8);
    const first = prefix + "第一步。";
    await f.attempt("host-a", "<voice>忽略摘要。</voice>" + first, { mode:"full", live });
    await f.attempt("host-b", "<voice>摘要。</voice>" + prefix + "第二步。", { step:2, live });
    f.follow();
    assert.deepEqual(f.retained(), [first, "摘要。"]);
  }
});

test("same-step retries work with and without failed frames or a live attempt id", async t => {
  for (const live of [true, false]) for (const omit of [false, true])
    for (const outcome of ["error", "aborted", "throw"]) {
      const f = await replyFixture(t);
      await f.attempt("first", "<voice>作废。</voice>相同正文。", { live, omit, outcome });
      await f.attempt("second", "相同正文。", { live });
      f.follow();
      assert.deepEqual(f.retained(), ["相同正文。"]);
      assert.equal(f.c.events.filter(e => e.type === "sentence").length, 2);
    }
});

test("natural EOF commits, block-only replies work and a failed durable append revokes the correct audio", async t => {
  for (const live of [true, false]) for (const blockOnly of [true, false]) {
    const f = await replyFixture(t);
    await f.attempt("host-1", "<voice>保留。</voice>正文。", { live, outcome:"eof", blockOnly });
    await f.attempt("host-2", "<voice>撤销。</voice>正文。", { live, outcome:"abandoned", step:2, blockOnly });
    if (live) assert.deepEqual(f.retained(), ["保留。"], "real-time abandonment does not wait for follow");
    f.follow();
    assert.deepEqual(f.retained(), ["保留。"]);
    const revocations = f.c.events.filter(e => e.type === "drop");
    assert.equal(revocations.length, 1);
    assert.equal(revocations[0].attempt, f.c.events.find(e => e.text === "撤销。").attempt);
  }
});

test("live replies stream before replay, ambiguous legacy retries wait for settlement", async t => {
  for (const live of [true, false]) {
    const f = await replyFixture(t);
    await f.attempt("host-a", "应撤回。", { live, outcome: "error", omit: true });
    await f.attempt("host-b", "<voice>成功。</voice>可见正文。", { live });
    assert.deepEqual(f.retained(), live ? ["成功。"] : []);
    f.follow();
    assert.deepEqual(f.retained(), ["成功。"]);
  }
});

test("missing follow frames do not duplicate durable text, and a snapshot fences late generation", async t => {
  const f = await replyFixture(t);
  await f.attempt("host", "<voice>口播。</voice>正文。", { omit: true });
  f.follow();
  assert.deepEqual(f.retained(), ["口播。"]);
  const step = f.calls.voiceChannel("A").beginStep();
  step.onVoice("挂起。", false);
  f.c.stream.take({ type: "snapshot" });
  step.onVoice("重复内容。", true);
  assert.equal(f.c.events.some(e => e.text === "重复内容。"), false);
  assert.equal(f.retained().includes("挂起。"), false);
});

test("an unmatched request never borrows the active phone turn's voice channel", async t => {
  const f = await replyFixture(t);
  const messages = [{role:"user",source:{kind:"user", rpcId:"different"}}];
  const raw = [{type:"text-delta",index:0,text:"<voice>其他请求。</voice>正文。"}];
  const out = await Array.fromAsync(phoneReply(f.calls.turns, {sessionId:"A", messages}, raw, f.calls.voiceChannel("A")));
  assert.equal(out[0].text, "正文。");
  assert.deepEqual(f.c.events, []);
});

test("speech and avatar controls reject out-of-order, conflicting and invalid version writes", async t => {
  const f = await cameraFixture(t);
  const post = (path, payload) => f.post(path, JSON.stringify(payload), {"content-type":"application/json"});
  for (const [path, first, next, key] of [
    ["speech/mode", {mode:"full"}, {mode:"brief"}, "speechMode"],
    ["avatar/state", {activeExpressions:["blush"]}, {activeExpressions:["calm"]}, "avatarState"],
  ]) {
    const send = (props, revision) => post(path, { ...props, revision });
    assert.equal((await send(first)).status, 200);
    const result = await (await send(next, 2)).json();
    assert.equal(result.revision, 2);
    const state = f.c[key];
    const repeated = await send(next, 2);
    assert.equal(repeated.status, 200);
    assert.equal(f.c[key], state, "same normalized value is idempotent");
    assert.equal((await send(first, 2)).status, 409);
    for (const revision of [1, 0, undefined]) {
      const stale = await (await send(first, revision)).json();
      assert.equal(stale.stale, true);
      assert.equal(stale.revision, 2);
    }
    for (const revision of [-1, 1.5, "3", null, Number.MAX_SAFE_INTEGER + 1])
      assert.equal((await send(first, revision)).status, 400);
    assert.equal(f.c[key], state);
    assert.equal((await send(first, 3)).status, 200);
    assert.notEqual(f.c[key], state);
  }
});

test("read-body revalidation renews exactly once and refuses a call replaced mid-request", async t => {
  const f = await cameraFixture(t);
  const json = {"content-type":"application/json"};
  let renewals = 0, until = f.c.until;
  Object.defineProperty(f.c, "until", {
    get: () => until, set: value => { until = value; renewals++; },
  });
  for (const [path, payload] of [
    ["camera/state", {enabled:true}],
    ["avatar/state", {activeExpressions:[]}],
    ["avatar/interact", {kind:"poke"}],
    ["speech/mode", {mode:"full"}],
    ["barge", {epoch:1}],
    ["text", {epoch:1, id:"text-id", text:"你好"}],
  ]) {
    renewals = 0;
    assert.equal((await f.post(path, JSON.stringify(payload), json)).status, 200);
    assert.equal(renewals, 1, path);
  }
  renewals = 0;
  assert.equal((await f.upload()).status, 200);
  assert.equal(renewals, 1);
  renewals = 0;
  let release;
  const pending = f.post("speech/mode", new ReadableStream({start(controller) {
    release = () => {
      controller.enqueue(new TextEncoder().encode('{"mode":"full","revision":9}'));
      controller.close();
    };
  }}), json);
  assert.equal(renewals, 0);
  f.calls.close(f.c);
  const next = f.calls.get((await f.calls.open(request("current"))).key);
  release();
  assert.equal((await pending).status, 410);
  assert.equal(next.speechMode, "brief");
  assert.equal(f.calls.active, next);
});

test("host diagnostics omit untrusted errors and keep image failures nonfatal", async t => {
  const f = await cameraFixture(t);
  const logs = [];
  const secret = Object.assign(new Error("private"), {
    name: "private-name", code: "private-code", cause: { code: "private-cause" },
  });
  f.ctx.logger = { warn(...args) { logs.push(args); throw secret; } };
  f.ctx.get = () => ({ saveImage() { throw secret; } });
  await f.state({ enabled: true });
  await f.upload();
  assert.equal((await f.look()).reason, "save_failed");
  assert.deepEqual(logs[0].slice(1), ["attachments.saveImage", "Error"]);
  const routes = new Map();
  registerRoutes({
    logger: f.ctx.logger,
    effect: fn => fn(),
    connection: { fetch: { register: route => routes.set(route.path, route) } },
  }, f.calls, { info() { throw secret; } });
  const res = await routes.get("/api/dsh-live2dcall/avatar").fetch();
  assert.equal(res.status, 502);
  assert.deepEqual(logs[1].slice(1), ["avatar", "Error"]);
  assert.doesNotMatch(JSON.stringify(logs) + await res.text(), /private/);
});

test("unexpected follow failure is reported before abort and closes the subscription", async t => {
  const f = fixture();
  t.after(() => f.calls.dispose());
  const gate = Promise.withResolvers();
  const logs = [];
  let signal;
  f.ctx.logger = { warn: (...args) => logs.push([signal.aborted, ...args.slice(1)]) };
  f.ctx.sessionController.follow = async function* ({ address }, s) {
    signal = s;
    yield { type: "snapshot", header: { id: address.sessionId } };
    await gate.promise;
    throw new TypeError("private");
  };
  const { key } = await f.calls.open(request("current"));
  gate.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(logs, [[false, "follow", "TypeError"]]);
  assert.equal(signal.aborted, true);
  assert.throws(() => f.calls.get(key), { status: 410 });
});

test("a new subscription snapshot fences unstarted and future iterators of the old turn only", async t => {
  const f = await replyFixture(t);
  f.follow();
  const channel = f.calls.voiceChannel("A");
  f.c.stream.take({ type: "snapshot" });
  channel.beginStep?.()?.onVoice("迟到的首步。", true);
  f.calls.voiceChannel("A").beginStep?.()?.onVoice("过期的后续步骤。", true);
  assert.deepEqual(f.retained(), []);
  f.event("turn/end", { turn: 1, reason: {kind:"completed"} });
  await f.calls.submit(f.c, "next", 1, async () => "下一个请求");
  f.event("turn/start", { turn: 2 });
  f.event("user/message", { source: {kind:"user", rpcId:"next"} });
  f.follow();
  f.calls.voiceChannel("A").beginStep().onVoice("新回复。", true);
  assert.deepEqual(f.retained(), ["新回复。"]);
});

test("a deferred legacy retry can finish from a durable message when terminal or all frames are lost", async t => {
  for (const omit of [false, true]) {
    const f = await replyFixture(t);
    await f.attempt("a", "<voice>失败。</voice>正文。", {live:false, outcome:"error", omit:true});
    await f.attempt("b", "<voice>成功。</voice>正文。", {live:false, omitEnd:true, omit});
    f.event("turn/end", { turn: 1, reason:{kind:"completed"} });
    f.follow();
    assert.deepEqual(f.retained(), ["成功。"]);
    assert.equal(f.c.events.at(-1).type, "turn_end");
  }
});

test("an unframed durable failure with a live id does not consume an unbound retry", async t => {
  const f = await replyFixture(t);
  await f.attempt("a", "失败。", {live:true, omit:true, outcome:"error"});
  await f.attempt("b", "保留。", {live:false});
  f.follow();
  assert.deepEqual(f.retained(), ["保留。"]);
  assert.equal(f.c.events.filter(e => e.type === "sentence").length, 2);
});

test("an unusable voice summary falls back to pronounceable text in the same attempt", async t => {
  const f = await replyFixture(t);
  await f.attempt("a", "<voice>***</voice>正文。");
  f.follow();
  assert.deepEqual(f.retained(), ["正文。"]);
});

test("a dialing slot is reserved but unpublished until the subscription snapshot arrives", async t => {
  const { calls, ctx } = fixture();
  t.after(() => calls.dispose());
  const connected = Promise.withResolvers(), release = Promise.withResolvers();
  const follow = ctx.sessionController.follow;
  ctx.sessionController.follow = async function* (...args) {
    connected.resolve();
    await release.promise;
    yield* follow(...args);
  };
  const req = request("current");
  const pending = calls.open(req);
  await connected.promise;
  const retry = calls.open(req);
  await assert.rejects(calls.open(request("current")), {status:409});
  assert.equal(!!calls.activeForSession("A"), false);
  assert.equal(calls.cameraCall("A"), null);
  assert.equal(calls.voiceChannel("A"), null);
  assert.throws(() => calls.get(calls.active.key), {status:410});
  release.resolve();
  const [a,b] = await Promise.all([pending, retry]);
  assert.equal(a.key, b.key);
  assert.equal(calls.activeForSession("A"), calls.get(a.key));
  ctx.workspaceRegistry.archivedSessionIds.push("A");
  await assert.rejects(calls.open(req), {status:410});
});

test("expired, archived and moved targets cannot complete a pending dial or replace history", async t => {
  for (const reason of ["expired", "archive", "moved"]) {
    const { calls, ctx, w, recent } = fixture();
    t.after(() => calls.dispose());
    const { follow } = ctx.sessionController;
    ctx.sessionController.follow = async function* (...args) {
      if (reason === "expired") calls.active.until = 0;
      if (reason === "archive") ctx.workspaceRegistry.archivedSessionIds.push(args[0].address.sessionId);
      if (reason === "moved") w.sessionIds.pop();
      yield* follow(...args);
    };
    await assert.rejects(calls.open(request("new")), {status:410});
    assert.equal(calls.active, null);
    assert.equal(recent.size, 0);
    ctx.sessionController.follow = follow;
    assert.equal((await calls.open(request("current"))).sessionId, "A");
  }
});

test("archiving the anchor during model resolution stops session creation", async t => {
  const { calls, ctx, w } = fixture();
  t.after(() => calls.dispose());
  ctx.llm.resolveCallConfig = async () => { ctx.workspaceRegistry.archivedSessionIds.push("A"); };
  await assert.rejects(calls.open(request("new")), {status:410});
  assert.equal(calls.active, null);
  assert.deepEqual(w.sessionIds, ["A"]);
});

test("event polls recheck access without renewing after a wait", async t => {
  for (const revoke of ["archive", "expired", null]) {
    const { calls, ctx } = fixture();
    t.after(() => calls.dispose());
    const c = calls.get((await calls.open(request("current"))).key);
    const pending = calls.poll(c, 0, new AbortController().signal);
    assert.equal(c.waiters.size, 1);
    if (revoke === "archive") ctx.workspaceRegistry.archivedSessionIds.push("A");
    c.until = revoke === "expired" ? 0 : Date.now() + 20000;
    const until = c.until;
    calls.emit(c, {type:"decision"});
    if (revoke) await assert.rejects(pending, {status:410});
    else assert.equal((await pending).events.length, 1);
    assert.equal(c.until, until);
    assert.equal(c.waiters.size, 0);
  }
});

test("a replaced pending dial cannot publish or close a successful redial", async t => {
  const { calls, ctx } = fixture();
  t.after(() => calls.dispose());
  const started = Promise.withResolvers(), delayed = Promise.withResolvers();
  const follow = ctx.sessionController.follow;
  ctx.sessionController.follow = async function* (...args) {
    started.resolve();
    await delayed.promise;
    yield* follow(...args);
  };
  const opening = calls.open(request("current"));
  await started.promise;
  calls.active.until = 0;
  ctx.sessionController.follow = follow;
  const next = await calls.open(request("current"));
  delayed.resolve();
  await assert.rejects(opening, {name:"AbortError"});
  assert.equal(calls.activeForSession("A"), calls.get(next.key));
});

test("a later step never overtakes a deferred retry when live ids resume or end frames go missing", async t => {
  for (const flush of [true,false]) for (const live of [true,false]) {
    const f = await replyFixture(t);
    await f.attempt("a", "丢弃。", {live:false, outcome:"error", omitEnd:true});
    if (flush) f.follow();
    await f.attempt("b", "<voice>第一步。</voice>相同正文。", {live:false, omitEnd:true});
    if (flush) f.follow();
    await f.attempt("c", "<voice>不读。</voice>相同正文。", {mode:"full", step:2, live});
    f.event("turn/end", {turn:1, reason:{kind:"completed"}});
    f.follow();
    assert.deepEqual(f.retained(), ["第一步。","相同正文。"]);
  }
});

test("the durable sequence settles a started attempt if both live end and all replay frames are lost", async t => {
  const f = await replyFixture(t);
  await f.attempt("a", "丢弃。", {live:false, outcome:"error"});
  await f.attempt("b", "第一步。", {live:"start", omit:true});
  await f.attempt("c", "第二步。", {live:false, step:2, omit:true});
  f.event("turn/end", {turn:1, reason:{kind:"completed"}});
  f.follow();
  assert.deepEqual(f.retained(), ["第一步。", "第二步。"]);
});

test("a cancelled, expired or archived dial compensates an in-flight history write, including the first one", async t => {
  for (const reason of ["cancel","expired","archive"]) for (const old of ["A", undefined]) {
    const {calls,ctx,recent} = fixture();
    t.after(()=>calls.dispose());
    if (old) recent.set("w1", old);
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    recent.put = async (key,value) => {
      recent.set(key,value);
      started.resolve(value);
      await release.promise;
    };
    const ctrl = new AbortController();
    const opening = calls.open(request("new"),ctrl.signal);
    const target = await started.promise;
    assert.equal(calls.preview("A","resume").sessionId,old ?? null);
    if (reason === "cancel") ctrl.abort();
    else if (reason === "expired") calls.active.until = 0;
    else ctx.workspaceRegistry.archivedSessionIds.push(target);
    release.resolve();
    await assert.rejects(opening,reason === "cancel" ? {name:"AbortError"} : {status:410});
    assert.equal(recent.get("w1"),old);
    assert.equal(calls.preview("A","resume").sessionId,old ?? null);
  }
});

test("a second dial waits for compensation and wins the most recent session", async t => {
  const {calls,recent} = fixture();
  t.after(()=>calls.dispose());
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  recent.set("w1","A");
  const writes=[];
  recent.put=async(key,id)=>{
    writes.push(id);
    started.resolve(id);
    await release.promise;
    recent.set(key,id);
  };
  const ctrl=new AbortController();
  const first=calls.open(request("new"),ctrl.signal);
  const old=await started.promise;
  ctrl.abort();
  const next=calls.open(request("new"));
  await new Promise(setImmediate);
  assert.deepEqual(writes,[old]);
  release.resolve();
  await assert.rejects(first,{name:"AbortError"});
  const dial=await next;
  assert.deepEqual(writes,[old,"A",dial.sessionId]);
  assert.equal(recent.get("w1"),dial.sessionId);
});

test("real streaming adapter reports failed teardown once without leaking the original error", async t => {
  const {calls,ctx}=fixture();
  t.after(()=>calls.dispose());
  const warnings=[];
  ctx.logger={warn:(...args)=>warnings.push(args)};
  const {adapters}=await import("../src/host/adapters.mjs");
  t.mock.method(globalThis,"fetch",async req=>{
    assert.equal(new URL(req.url).pathname,"/abort");
    throw new TypeError("private-endpoint");
  });
  await calls.abortUpstream(adapters.asr["paraformer-stream"],{url:"http://localhost/chunk"},"private-id");
  assert.equal(warnings.length,1);
  assert.deepEqual(warnings[0].slice(1),["asr.cleanup","TypeError"]);
  assert.doesNotMatch(JSON.stringify(warnings),/private/);
});

async function longCall(t) {
  const { calls } = fixture();
  calls.config.connections = {
    "voice-asr": { baseUrl: "http://127.0.0.1:10096" },
    "voice-tts": { baseUrl: "http://127.0.0.1:8099" },
  };
  const c = calls.get((await calls.open({ ...request("current"), media: true, speechMode: "full" })).key);
  t.after(() => calls.close(c));
  return { calls, c, signal: new AbortController().signal };
}

test("the playback queue rejects symbol-only events without reserving audio or consuming capacity", async t => {
  const { calls, c } = await longCall(t);
  const before = [c.seq, c.speechCount, c.sayable.size];
  for (const text of ["！", "”", "——", "😅", "\n", "…", ""])
    calls.say(c, text, c.epoch, "noise", "turn");
  assert.deepEqual([c.seq, c.speechCount, c.sayable.size], before);
  calls.say(c, "好", c.epoch, "valid", "turn");
  assert.equal(c.sayable.size, before[2] + 1);
});

test("full speech survives a 30,000 character burst while polling and synthesis are delayed", async t => {
  const { calls, c, signal } = await longCall(t);
  const raw = "头" + "甲".repeat(29_998) + "尾";
  const sentences = new Sentences(text => calls.say(c, text, c.epoch, "try", "turn"), { mode: "full" });
  sentences.push(raw, true);
  calls.turnEnd(c, c.epoch, "turn");
  let cursor = 0;
  const all = [];
  while (cursor < c.seq) {
    const page = await calls.poll(c, cursor, signal);
    assert.equal(page.gap, false);
    assert.ok(page.events.length > 0 && page.events.length <= 120);
    assert.equal(page.cursor, cursor + page.events.length);
    cursor = page.cursor;
    all.push(...page.events);
  }
  assert.equal(all.pop().type, "turn_end");
  assert.equal(all.map(e => e.text).join(""), raw);
  assert.ok(all.every(e => c.sayable.has(e.id)));
  const inputs = [];
  t.mock.method(globalThis, "fetch", async request => {
    inputs.push((await request.json()).input);
    return new Response(Uint8Array.of(1, 0), { headers: { "content-type": "audio/pcm" } });
  });
  for (const e of [all[0], all.at(-1)]) {
    const response = await calls.streamAudio(c, e.id, signal);
    assert.equal((await response.arrayBuffer()).byteLength, 2);
  }
  assert.deepEqual(inputs, [all[0].text, all.at(-1).text]);
  calls.advance(c, c.epoch + 1);
  assert.equal(c.sayable.size, 0);
  await assert.rejects(calls.streamAudio(c, all[0].id, signal), /已失效/);
});

test("a real control-event gap remains visible even with a long speech log", async t => {
  const { calls, c, signal } = await longCall(t);
  for (let i = 0; i < 130; i++) calls.say(c, "内容", c.epoch, "try", "turn");
  for (let i = 0; i < 121; i++) calls.emit(c, { type: "decision" });
  assert.deepEqual(await calls.poll(c, 0, signal), { cursor: c.seq, gap: true, events: [] });
  assert.equal(c.events.length, 120);
});

test("speech overload reserves one audible cue, keeps the leading audio and resets on interruption", async t => {
  const { calls, c } = await longCall(t);
  for (let i = 0; i < 3000; i++) calls.say(c, String(i), c.epoch, "try", "turn");
  assert.equal(c.sayable.size, 2048);
  assert.equal(c.events.length, 2048);
  assert.equal(c.events[0].text, "0");
  assert.match(c.events.at(-1).text, /剩余内容请在聊天里查看/);
  calls.advance(c, c.epoch + 1);
  calls.say(c, "继续", c.epoch, "next", "second");
  assert.equal(c.events.length, 2048);
  assert.equal(c.events.at(-1).text, "继续");
  assert.equal(c.sayable.size, 1);
});
