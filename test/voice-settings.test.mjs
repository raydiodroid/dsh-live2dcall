import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Calls } from "../src/host/calls.mjs";
import { resolveSettings } from "../src/host/config.mjs";
import { destinationKey, localSettings } from "../src/host/local-settings.mjs";
import { openTunnels } from "../src/host/tunnels.mjs";
import { adapters } from "../src/host/adapters.mjs";
import { pcmWave } from "../src/client/audio.cjs";
import { synthesize } from "../src/host/media.mjs";
import { registerRoutes } from "../src/host/routes.mjs";

const privateValues = /credentialRef|apiKey|KEEP_PRIVATE|Bearer /i;
const config = () => ({
  allowedHosts: ["voice.example.test", "other.example.test"],
  endpoints: {
    router: { baseUrl: "https://voice.example.test/api", credentialRef: "KEEP_PRIVATE_TOKEN" },
  },
  connections: {
    recognition: { adapter: "openai-multipart-asr", endpointRef: "router", model: "Paraformer" },
    synthesis: { adapter: "http-pcm-tts", endpointRef: "router", model: "Breeze", voice: "琉一" },
  },
});

class Table extends Map {
  async put(id, row) {
    const serialized = JSON.stringify(row);
    assert.doesNotMatch(serialized, privateValues);
    this.set(id, JSON.parse(serialized));
  }
}

async function merged(t, local, host) {
  const home = await mkdtemp(join(tmpdir(), "voice-settings-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, "dsh-live2dcall");
  await mkdir(dir);
  const file = join(dir, "settings.json");
  const original = JSON.stringify(local);
  await writeFile(file, original);
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const settings = await localSettings(host);
    return { settings, file, checkFile: async () => assert.equal(await readFile(file, "utf8"), original) };
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
}

// Exercise the registered DSH owner routes and ordinary call lifecycle with
// synthetic sessions. No microphone, network, credentials or SSH process.
function fixture(t, settings = config(), table = new Table()) {
  const routes = new Map();
  const projects = [
    { id: "first", title: "项目一", sessionIds: ["A", "B", "archived"] },
    { id: "second", title: "项目二", sessionIds: ["X"] },
  ];
  const ctx = {
    connection: { fetch: { register: route => routes.set(route.path, route) } },
    effect: fn => fn(),
    get(name) { assert.notEqual(name, "credentials"); },
    workspaceRegistry: {
      list: () => projects, get: id => projects.find(w => w.id === id), archivedSessionIds: ["archived"],
    },
    agentDefaultModel: { currentSelection: () => ({ provider: "fixture", model: "chat" }) },
    sessionController: {
      resolveAgent: id => ({ agent: { session: { header: { id } }, model: { current: () => null } } }),
      async *follow({ address }, signal) {
        yield { type: "snapshot", header: { id: address.sessionId } };
        if (!signal.aborted) await new Promise(done => signal.addEventListener("abort", done, { once: true }));
      },
    },
  };
  const calls = new Calls(ctx, settings, new Table(), {}, table);
  t.after(() => calls.dispose());
  registerRoutes(ctx, calls, {});
  async function request(path, { anchor = "A", key, body, headers, status = 200 } = {}) {
    const route = routes.get("/api/dsh-live2dcall/" + path);
    const method = body === undefined ? "GET" : "POST";
    assert.deepEqual(route.methods, [method]);
    const response = await route.fetch(new Request("https://host" + route.path + "?anchor=" + anchor, {
      method, headers: {
        "content-type": "application/json", "x-dsh-voice-settings": "1",
        ...(key ? { "x-dsh-phone-call": key } : {}), ...headers,
      },
      body: JSON.stringify(body),
    }));
    const text = await response.text();
    assert.doesNotMatch(text, privateValues);
    assert.equal(response.status, status, text);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return JSON.parse(text);
  }
  const read = options => request("voice", options);
  const save = (form, role, changes, options) => {
    const { revision, next } = form[role];
    const { model, path, via, baseUrl, voice } = next;
    const fields = changes === null ? null : {
      ...(next.supportsModel ? { model } : {}), path, ...(via === "http" ? { baseUrl } : {}), ...(role === "tts" ? { voice } : {}), ...changes,
    };
    return request("voice/save", { ...options, body: { role, fields, revision } });
  };
  const dial = () => request("open", {
    body: { anchor: "A", mode: "current", media: true, openId: crypto.randomUUID() },
  });
  return { read, save, request, dial, calls, table, routes };
}

test("voice forms and dialing resolve the same Host, local, workspace and named endpoint settings", async t => {
  const local = config();
  local.connections.localAsr = { adapter: "stream-asr", baseUrl: "http://127.0.0.1:8001", path: "/chunk" };
  local.defaults = { asr: "recognition" };
  local.workspaces = { first: { asr: "localAsr" } };
  const { settings, checkFile } = await merged(t, local, {
    connections: { get: () => ({ localAsr: { model: "stream-model" }, synthesis: { path: "/speak" } }) },
  });
  const { read, save, dial, calls } = fixture(t, settings);
  const form = await read();
  assert.equal(form.asr.next.name, "localAsr");
  assert.equal(form.asr.next.model, "stream-model");
  assert.equal(form.asr.next.address, "http://127.0.0.1:8001/chunk");
  assert.equal(form.tts.next.address, "https://voice.example.test/api/speak");
  assert.equal(form.tts.next.endpoint, "router");
  assert.equal(form.tts.next.authenticated, true);
  const other = await read({ anchor: "X" });
  assert.equal(other.asr.next.name, "recognition");
  assert.equal(other.asr.next.model, "Paraformer");
  assert.equal(other.asr.next.address, "https://voice.example.test/api/v1/audio/transcriptions");
  const saved = await save(form, "asr", { baseUrl: "http://100.64.0.2:9000" });
  const opened = await dial();
  assert.equal(opened.asrMode, "stream");
  assert.equal(calls.get(opened.key).config.asr.url, saved.asr.next.address);
  assert.equal(calls.get(opened.key).config.tts.url, saved.tts.next.address);
  await checkFile();
});

test("shared endpoints remain independent across roles, re-open, workspaces and reset", async t => {
  const source = config();
  const { read, save, table } = fixture(t, source);
  const initial = await read();
  const asr = await save(initial, "asr", { baseUrl: "https://voice.example.test/asr", model: "asr-2" });
  assert.equal(asr.asr.customized, true);
  assert.deepEqual(asr.tts, initial.tts);
  const both = await save(initial, "tts", { path: "/synthesize", model: "tts-2", voice: "声线二" });
  assert.deepEqual(both.asr, asr.asr);
  assert.equal(both.tts.next.address, "https://voice.example.test/api/synthesize");
  assert.equal(both.tts.next.voice, "声线二");
  assert.deepEqual(await fixture(t, source, table).read({ anchor: "B" }), both);
  assert.deepEqual((await read({ anchor: "X" })).tts.next, initial.tts.next);
  assert.deepEqual(source, config());
  const restored = await save(both, "asr", null);
  assert.deepEqual(restored.asr, initial.asr);
  assert.deepEqual(restored.tts, both.tts);
});

test("withdrawing permission for a project address preserves the live call and allows reset", async t => {
  const source = config();
  delete source.endpoints.router.credentialRef;
  const { read, save, dial, request } = fixture(t, source);
  const initial = await read();
  const changed = await save(initial, "asr", { baseUrl: "https://other.example.test" });
  const { key } = await dial();
  source.allowedHosts.pop();
  const blocked = await read({ key });
  assert.ok(blocked.asr.error);
  assert.equal(blocked.asr.customized, true);
  assert.deepEqual(blocked.asr.live, changed.asr.next);
  assert.equal(blocked.asr.next, undefined);
  const restored = await request("voice/save", {
    key, body: { role: "asr", revision: blocked.asr.revision, fields: null },
  });
  assert.deepEqual(restored.asr.next, initial.asr.next);
  assert.deepEqual(restored.asr.live, changed.asr.next);
  assert.deepEqual(restored.tts, initial.tts);
});

test("changing a model preserves the exact request path and stores no redundant address", async t => {
  for (const suffix of ["/", "/prefix/", "/prefix//"]) {
    const source = config();
    source.endpoints.router.baseUrl += suffix;
    const { read, save, table } = fixture(t, source);
    const form = await read();
    const saved = await save(form, "tts", { model: "alternate" });
    assert.equal(saved.tts.next.address, form.tts.next.address);
    assert.equal(table.get("first").tts.baseUrl, undefined);
  }
});

test("in-call edits follow the call across navigation and become effective only after redial", async t => {
  const { read, save, calls, dial, request } = fixture(t);
  const { key } = await dial();
  const current = await read({ key, anchor: "X" });
  assert.equal(current.inCall, true);
  assert.equal(current.project, "项目一");
  const saved = await save(current, "tts", { path: "/new", voice: "新声线" }, { key, anchor: "X" });
  assert.deepEqual(saved.tts.live, current.tts.next);
  assert.deepEqual((await read({ key })).tts, saved.tts);
  assert.equal(calls.get(key).config.tts.url, current.tts.next.address);
  assert.equal((await read({ anchor: "X" })).tts.next.voice, "琉一");
  await request("close", { key, body: {} });
  await read({ key, status: 410 });
  const redial = await dial();
  assert.equal(calls.get(redial.key).config.tts.url, "https://voice.example.test/api/new");
  assert.equal(calls.get(redial.key).config.tts.voice, "新声线");
  assert.equal((await read({ key: redial.key })).tts.live, undefined);

  // The real adapter must use the newly resolved destination and its original
  // Host credential. Observe the Request in memory without sending any audio.
  const fetch = t.mock.method(globalThis, "fetch", async req => {
    assert.equal(req.url, saved.tts.next.address);
    assert.equal(req.redirect, "error");
    assert.equal(req.headers.get("authorization"), "Bearer fixture");
    assert.equal((await req.json()).voice, "新声线");
    return new Response(new Uint8Array(2), { headers: { "content-type": "audio/pcm" } });
  });
  const resolver = () => ({
    resolve(ref) {
      assert.equal(ref, "KEEP_PRIVATE_TOKEN");
      return { value: "fixture" };
    },
  });
  const c = calls.get(redial.key);
  const audio = await synthesize(c.config.tts, "测试", c.abort.signal, resolver);
  await audio.body.cancel();
  assert.equal(fetch.mock.callCount(), 1);
});

test("first-run setup permits private addresses one service at a time and rejects unapproved hosts", async t => {
  const { read, save, dial, calls } = fixture(t, {});
  const blank = await read();
  assert.equal(blank.asr.next.baseUrl, "");
  for (const baseUrl of ["https://unapproved.example.test", "http://8.8.8.8", "http://[fc::1]", "http://[fe8::1]"])
    await save(blank, "asr", { baseUrl }, { status: 422 });
  const one = await save(blank, "asr", { baseUrl: "http://[fd00::2]:8001" });
  assert.equal(one.tts.next.baseUrl, "");
  const both = await save(one, "tts", { baseUrl: "http://192.168.2.3:8002" });
  const { key } = await dial();
  assert.equal(calls.get(key).config.tts.url, both.tts.next.address);
});

test("SSH aliases and Unix sockets stay Host-owned while paths and models remain editable", async t => {
  const settings = config();
  settings.endpoints.router = { ssh: { host: "my-voice", port: 8080 }, credentialRef: "KEEP_PRIVATE_TOKEN" };
  settings.connections.synthesis = { adapter: "http-wav-tts", socketPath: "/run/tts.sock" };
  const { read, save, table } = fixture(t, settings);
  const form = await read();
  assert.equal(form.asr.next.via, "ssh");
  assert.equal(form.asr.next.address, "my-voice:8080");
  assert.equal(form.tts.next.via, "socket");
  assert.equal(form.tts.next.address, "/run/tts.sock");
  await save(form, "asr", { ssh: { host: "other", port: 22 } }, { status: 422 });
  await save(form, "tts", { socketPath: "/run/other.sock" }, { status: 422 });
  await save(form, "tts", { baseUrl: "http://localhost" }, { status: 422 });
  await save(form, "asr", { path: "/recognize" });
  await save(form, "tts", { model: "changed" });
  const media = resolveSettings(settings, "first", true, table.get("first"));
  assert.deepEqual(media.asr.ssh, settings.endpoints.router.ssh);
  assert.equal(media.asr.url, "http://localhost/recognize");
  assert.equal(media.tts.socketPath, "/run/tts.sock");
  assert.equal(media.tts.model, "changed");
});

test("a credential remains bound to its original origin even for private and separately approved destinations", async t => {
  const settings = config();
  const { read, save, table } = fixture(t, settings);
  const form = await read();
  for (const baseUrl of [
    "https://other.example.test", "https://localhost", "http://voice.example.test",
    "https://voice.example.test:444", "https://voice.example.test@other.example.test",
  ]) await save(form, "asr", { baseUrl }, { status: 422 });
  assert.equal(table.size, 0);
  await save(form, "asr", { baseUrl: "https://VOICE.EXAMPLE.TEST:443/other" });
  const row = table.get("first");
  const media = resolveSettings(settings, "first", true, row);
  assert.equal(media.asr.credentialRef, "KEEP_PRIVATE_TOKEN");
  assert.equal(media.asr.url, "https://voice.example.test/other/v1/audio/transcriptions");
  row.asr.baseUrl = "https://other.example.test";
  assert.throws(() => resolveSettings(settings, "first", true, row), { status: 422 });
});

test("changing a destination in a higher-priority Host layer does not inherit local Bearer credentials", async t => {
  const local = config();
  local.connections.recognition.credentialRef = "KEEP_PRIVATE_ASR";
  local.connections.synthesis = {
    adapter: "http-pcm-tts", baseUrl: "http://localhost:9001", credentialRef: "KEEP_PRIVATE_LOCAL",
  };
  const host = {
    endpoints: { router: { baseUrl: "https://other.example.test" } },
    connections: { synthesis: { baseUrl: "http://localhost:9002" } },
  };
  const { settings } = await merged(t, local, host);
  const media = resolveSettings(settings, "first", true);
  assert.equal(media.asr.credentialRef, undefined);
  assert.equal(media.tts.credentialRef, undefined);
  host.endpoints.router.credentialRef = "KEEP_PRIVATE_NEW";
  assert.equal(resolveSettings(settings, "first", true).asr.credentialRef, "KEEP_PRIVATE_NEW");
  host.endpoints.router = { baseUrl: "https://voice.example.test/same-origin" };
  assert.equal(resolveSettings(settings, "first", true).asr.credentialRef, "KEEP_PRIVATE_ASR");
});

test("invalid Host addresses never leak URLs, tokens or credentials or disable the unaffected service", async t => {
  const settings = config();
  const { read, save } = fixture(t, settings);
  for (const baseUrl of [
    "https://user:KEEP_PRIVATE@voice.example.test", "https://voice.example.test?token=KEEP_PRIVATE",
    "https://voice.example.test/#KEEP_PRIVATE", "https://voice.example.test/%253Ftoken%253DKEEP_PRIVATE",
  ]) {
    settings.connections.recognition = { adapter: "stream-asr", baseUrl, apiKey: "KEEP_PRIVATE" };
    const form = await read();
    assert.ok(form.asr.error);
    assert.equal(form.asr.next, undefined);
    assert.equal(form.tts.next.voice, "琉一");
  }
  const changed = await save(await read(), "tts", { voice: "备用" });
  assert.equal(changed.tts.next.voice, "备用");
});

test("settings enforce session scope, same-origin write marker, JSON limits and an explicit field list", async t => {
  const { read, save, request, table } = fixture(t);
  await read({ anchor: "archived", status: 409 });
  await read({ anchor: "missing", status: 409 });
  const initial = await read();
  await save(initial, "asr", {}, { anchor: "X", status: 409 });
  await save(initial, "asr", {}, { key: "not-a-call", status: 410 });
  for (const headers of [{ "x-dsh-voice-settings": "" }, { "sec-fetch-site": "cross-site" }])
    await save(initial, "asr", {}, { headers, status: 403 });
  await save(initial, "asr", {}, { headers: { "content-type": "text/plain" }, status: 415 });
  await save(initial, "asr", { model: "x".repeat(25000) }, { status: 413 });
  await request("voice/save", { body: {
    role: "asr", revision: initial.asr.revision, fields: null, workspaceId: "second",
  }, status: 422 });
  for (const changes of [
    { model: "  " }, { path: "//other" }, { path: "/route?token=KEEP_PRIVATE" },
    { baseUrl: "https://voice.example.test/#KEEP_PRIVATE" }, { model: "https://voice.example.test?token=KEEP_PRIVATE" },
    { allowedHosts: ["unapproved.example.test"] }, { adapter: "stream-asr" }, { voice: "tts" },
    { credentialRef: "KEEP_PRIVATE" }, { apiKey: "KEEP_PRIVATE" }, { endpointRef: "router" },
  ]) await save(initial, "asr", changes, { status: 422 });
  assert.equal(table.size, 0);
});

test("concurrent saves, stale revisions and storage errors cannot silently overwrite settings", async t => {
  const settings = config();
  const { read, save, table } = fixture(t, settings);
  const initial = await read();
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  table.put = async (id, row) => {
    ready.resolve();
    await release.promise;
    return Table.prototype.put.call(table, id, row);
  };
  const writing = save(initial, "asr", { model: "first-edit" });
  await ready.promise;
  await save(initial, "tts", { voice: "冲突" }, { status: 409 });
  release.resolve();
  const updated = await writing;
  await save(initial, "asr", { model: "stale" }, { status: 409 });
  table.put = async () => { throw Error("KEEP_PRIVATE"); };
  await save(updated, "asr", { model: "not-persisted" }, { status: 503 });
  assert.deepEqual(await read(), updated);
  settings.connections.recognition.model = "new-host-model";
  await save(updated, "asr", { model: "stale-source" }, { status: 409 });
  const changed = await read();
  assert.equal(changed.asr.next.model, "new-host-model");
  assert.equal(changed.asr.customized, false);
});

test("P1-01 V1 rejects unbound credentials across layers and local hot reload", async t => {
  const { settings, file } = await merged(t, config(), {
    connections: { synthesis: { credentialRef: "KEEP_PRIVATE_HOST" } },
  });
  const { read, request } = fixture(t, settings);
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("must reject before sending"));
  for (const name of ["voice", "other"]) {
    const local = config();
    local.endpoints.router.baseUrl = "https://" + name + ".example.test";
    await writeFile(file, JSON.stringify(local));
    const stamp = new Date(Date.now() + (name === "voice" ? 2000 : 4000));
    await utimes(file, stamp, stamp);
    const form = await read();
    assert.match(form.tts.error, /同一层/);
    assert.equal(form.tts.next, undefined);
    assert.equal(form.asr.next.baseUrl, local.endpoints.router.baseUrl);
    await request("open", { status: 422, body: { anchor: "A", mode: "current", media: true, openId: "test" } });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("P1-01 V1 credentials require their own direct or named target in both directions", async t => {
  const direct = { baseUrl: "http://localhost:9021" };
  const secret = { credentialRef: "KEEP_PRIVATE" };
  const connection = source => ({ connections: { "voice-asr": direct, "voice-tts": source } });
  const endpoint = router => ({ endpoints: { router } });
  const ref = { endpointRef: "router" };
  for (const [lower, upper] of [
    [connection(direct), connection(secret)],
    [connection(secret), connection(direct)],
    [{ ...connection(ref), ...endpoint(direct) }, endpoint(secret)],
    [{ ...connection(ref), ...endpoint(secret) }, endpoint(direct)],
    [{ ...connection(ref), ...endpoint(direct) }, connection({ ...ref, ...secret })],
    [connection({ ...ref, ...secret }), endpoint(direct)],
  ]) {
    const { settings } = await merged(t, lower, upper);
    assert.throws(() => resolveSettings(settings, "w", true), { status: 422, message: /同一层/ });
  }
  const { settings } = await merged(t, connection(direct), {
    ...connection({ ...ref, ...secret }), ...endpoint(direct),
  });
  assert.equal(resolveSettings(settings, "w", true).tts.credentialRef, secret.credentialRef);
  assert.equal(destinationKey(ref, { router: { baseUrl: "https://EXAMPLE.test:443/path" } }), "https://example.test");
  assert.equal(destinationKey({ ssh: { host: "alias", port: 9000 } }), "ssh:alias:9000");
  assert.equal(destinationKey({ socketPath: "/run/media.sock" }), "socket:/run/media.sock");
  for (const [first, second] of [
    [{ socketPath: "/a" }, { socketPath: "/b" }],
    [{ ssh: { host: "service", port: 9001 } }, { ssh: { host: "service", port: 9002 } }],
  ]) {
    const { settings } = await merged(t, connection({ ...first, ...secret }), connection(second));
    assert.equal(resolveSettings(settings, "w", true).tts.credentialRef, undefined);
  }
});

test("P2-09 V2 ambiguous custom names require an explicit default independent of order", () => {
  const a = { adapter: "multipart-asr", baseUrl: "http://localhost:8001" };
  const b = { ...a, baseUrl: "http://localhost:8002" };
  const workspaces = { A: { asr: "a" }, B: { asr: "b" } };
  for (const names of [{ a, b }, { b, a }]) {
    const settings = { workspaces, connections: { ...names, "voice-tts": { baseUrl: "http://localhost" } } };
    assert.throws(() => resolveSettings(settings, "C", true), { status: 422, message: /defaults.*workspaces/ });
    assert.equal(resolveSettings(settings, "B", true).asr.name, "b");
    settings.defaults = { asr: "a" };
    assert.equal(resolveSettings(settings, "C", true).asr.name, "a");
    assert.equal(resolveSettings(settings, "B", true).asr.name, "b");
  }
});

test("P2-09 V3 settings expose only model choices honored on the wire", async t => {
  const wav = Buffer.from(pcmWave([new Float32Array(320)], 16000, 16000));
  const requests = [];
  t.mock.method(globalThis, "fetch", async req => {
    requests.push(req);
    return Response.json({ text: "ok" });
  });
  for (const [name, adapter] of Object.entries(adapters.asr)) {
    const source = config();
    delete source.endpoints.router.credentialRef;
    source.connections.recognition.adapter = name;
    const { read, save, table } = fixture(t, source);
    const form = await read();
    const supports = ["openai-multipart-asr", "multipart-asr"].includes(name);
    assert.equal(form.asr.next.supportsModel, supports);
    assert.equal(form.tts.next.supportsModel, true);
    await save(form, "asr", { model: "edited" }, { status: supports ? 200 : 422 });
    if (!supports) {
      assert.equal(table.size, 0);
      await save(form, "asr", { path: "/recognize" });
    }
    const { asr } = resolveSettings(source, "first", true, table.get("first"));
    const { signal } = new AbortController();
    if (adapter.stream)
      await adapter.chunk(asr, { pcm: wav.subarray(44), streamId: "test", final: true }, signal);
    else await adapter.transcribe(asr, wav, signal);
    const request = requests.pop();
    if (supports) assert.equal((await request.formData()).get("model"), "edited");
    else {
      assert.equal(asr.model, "Paraformer");
      assert.ok(request.url.endsWith("/recognize"));
      assert.deepEqual(Buffer.from(await request.arrayBuffer()), adapter.stream ? wav.subarray(44) : wav);
    }
  }
  for (const adapter of Object.values(adapters.tts)) assert.equal(adapter.supportsModel, true);
});

test("P2-09 V5 rechecks the Host and local file after storage and restores stale writes", async t => {
  for (const localChange of [false, true]) {
    const source = config();
    const { settings, file } = await merged(t, localChange ? source : {}, localChange ? {} : source);
    const { read, save, table } = fixture(t, settings);
    const ready = Promise.withResolvers(), release = Promise.withResolvers();
    const initial = await read();
    table.put = async (key, row) => {
      ready.resolve();
      await release.promise;
      return Table.prototype.put.call(table, key, row);
    };
    const pending = save(initial, "asr", { model: "edited" }, { status: 409 });
    await ready.promise;
    source.connections.recognition.model = "replaced";
    if (localChange) {
      await writeFile(file, JSON.stringify(source));
      const stamp = new Date(Date.now() + 4000);
      await utimes(file, stamp, stamp);
    }
    release.resolve();
    await pending;
    assert.equal(table.get("first").asr, undefined);
    assert.equal((await read()).asr.next.model, "replaced");
  }
});

test("one settings snapshot per read or dial and one post-write verification", async t => {
  let reads = 0;
  const { settings } = await merged(t, config(), {
    avatar: { get: () => assert.fail("voice resolution should not read avatar settings") },
    connections: { get: () => { reads++; return {}; } },
  });
  const { read, save, dial, calls } = fixture(t, settings);
  const initial = await read();
  assert.equal(reads, 1);
  await save(initial, "tts", { model: "edited" });
  assert.equal(reads, 3);
  const { key } = await dial();
  assert.equal(reads, 4);
  const call = calls.get(key);
  assert.notEqual(call.services.tts, call.config.tts);
  assert.deepEqual(call.services.tts, call.config.tts);
  const socket = Object.freeze({ socketPath: "/run/media.sock" });
  const [runtime] = await openTunnels([socket], new AbortController().signal);
  assert.notEqual(runtime, socket);
  assert.equal(runtime.socketPath, socket.socketPath);
});

test("legacy adapter names still resolve to the same services in a complete profile", () => {
  for (const [role, alias, current] of [
    ["asr", "multipart-asr", "openai-multipart-asr"], ["asr", "stream-asr", "paraformer-stream"],
    ["tts", "stream-pcm", "http-pcm-tts"], ["dialogue", "native-session", "dsh-session"],
  ]) {
    const source = config();
    const name = { asr: "recognition", tts: "synthesis", dialogue: "dsh-default" }[role];
    source.connections[name] = { ...source.connections[name], adapter: alias };
    const resolved = resolveSettings(source, "first", true);
    assert.equal(resolved[role].adapter, alias);
    assert.equal(adapters[role][resolved[role].adapter], adapters[role][current]);
  }
});

test("old forms may echo an unchanged server-selected model but never change it", async t => {
  const source = config();
  source.connections.recognition.adapter = "stream-asr";
  const { read, save, table } = fixture(t, source);
  const form = await read();
  await save(form, "asr", { model: "different", path: "/old" }, { status: 422 });
  assert.equal(table.size, 0);
  await save(form, "asr", { model: "Paraformer", path: "/legacy" });
  assert.equal(table.get("first").asr.path, "/legacy");
  assert.equal(Object.hasOwn(table.get("first").asr, "model"), false);
});

test("switching credential identities at a stable origin invalidates stored edits and open forms", async t => {
  for (const named of [true,false]) {
    const source=config();
    const target=named ? source.endpoints.router :
      (source.connections.synthesis={adapter:"http-pcm-tts",baseUrl:"http://localhost:8000",credentialRef:"KEEP_PRIVATE_A"});
    const f=fixture(t,source);
    const before=await f.save(await f.read(),"tts",{path:"/previous/speech",voice:"group-a"});
    target.credentialRef="KEEP_PRIVATE_B";
    const after=await f.read();
    assert.notEqual(after.tts.revision,before.tts.revision);
    assert.equal(after.tts.customized,false);
    assert.equal(after.tts.next.path,"/v1/audio/speech");
    await f.save(before,"tts",{voice:"outdated"},{status:409});
    const opened=await f.dial();
    const resolved=f.calls.get(opened.key).config.tts;
    assert.equal(resolved.path,"/v1/audio/speech");
    assert.equal(resolved.credentialRef,"KEEP_PRIVATE_B");
  }
});

test("missing media choices and bad audio cannot block a real text trial or weaken dialogue checks", async t => {
  const cfg={defaults:{asr:"removed"},audio:{threshold:-1},connections:{"voice-tts":{adapter:"unsupported-tts"}}};
  const f=fixture(t,cfg);
  const open={anchor:"A",mode:"current",media:false,openId:"text"};
  const trial=await f.request("open",{body:open});
  const c=f.calls.get(trial.key);
  let sent="";
  c.native.prompt=async req=>{sent=req.content[0].text;};
  await f.request("text",{key:trial.key,body:{id:"one",epoch:1,text:"文字试通"}});
  assert.equal(sent,"文字试通");
  f.calls.close(c);
  await f.request("open",{body:{...open,media:true},status:422});
  cfg.defaults.dialogue="removed";
  await f.request("open",{body:open,status:422});
});

test("a complete URL is joined once, keeping prefixes and distinct endpoints intact", async t => {
  for (const [base,path,expected] of [
    ["http://localhost:8099/v1/audio/speech","/v1/audio/speech","/v1/audio/speech"],
    ["https://localhost/proxy/v1/audio/speech/","/v1/audio/speech","/proxy/v1/audio/speech"],
    ["https://localhost/proxy","/v1/audio/speech","/proxy/v1/audio/speech"],
    ["https://localhost/proxy/v1","/speech","/proxy/v1/speech"],
  ]) {
    const f=fixture(t,{});
    const saved=await f.save(await f.read(),"tts",{baseUrl:base,path});
    assert.equal(new URL(saved.tts.next.address).pathname,expected);
  }
  const f=fixture(t,{connections:{"voice-asr":{adapter:"stream-asr",baseUrl:"http://localhost"}}});
  assert.equal((await f.read()).asr.next.path,"/v1/audio/stream/chunk");
});

function editor(view, role, choice = "@direct", extra = {}) {
  const section = view[role];
  const c = (choice === section.choice ? section.next : null)
    ?? section.choices.find(x => x.id === choice).connection;
  return {
    role, version: 2, revision: section.revision, choice,
    ...(choice === "@direct" && {auth:c.authenticated ? "keep" : "none"}),
    fields: {
      ...(c.via === "http" && {baseUrl:c.baseUrl || "http://localhost:7010"}),
      path:c.path, adapter:c.adapter, sampleRate:c.sampleRate, timeoutMs:c.timeoutMs,
      ...(c.supportsModel && {model:c.model}), ...(role === "tts" && {voice:c.voice}),
      ...extra,
    },
  };
}
function mockStore(f) {
  const entries = new Map();
  f.calls.credentials = () => ({
    async set(k,value) { entries.set(k,value); },
    async unset(k) { entries.delete(k); },
    async resolve(k) { return {value:entries.get(k)}; },
  });
  return entries;
}
function preview(f, data, signal) {
  return f.routes.get("/api/dsh-live2dcall/voice/test").fetch(new Request(
    "https://host/api/dsh-live2dcall/voice/test?anchor=A",{
      method:"POST", headers:{"content-type":"application/json","x-dsh-voice-settings":"1"},
      body:JSON.stringify(data), signal,
    }));
}

test("select a named service or recover from a broken default using a separate direct profile", async t => {
  const cfg=config();
  cfg.connections.recognition.adapter="broken";
  cfg.defaults={asr:"recognition"};
  cfg.connections.onDevice={adapter:"wav-body-asr",baseUrl:"http://localhost:1000",path:"/wav"};
  const f=fixture(t,cfg);
  const initial=await f.read();
  assert.ok(initial.asr.error);
  assert.deepEqual(initial.asr.choices.map(c=>c.id),["onDevice","@direct"]);
  const chosen=await f.request("voice/save",{body:editor(initial,"asr","onDevice",{sampleRate:22050,timeoutMs:3500,textField:"output"})});
  assert.equal(chosen.asr.next.address,"http://localhost:1000/wav");
  assert.equal(chosen.asr.next.supportsModel,false);
  assert.equal(chosen.asr.next.textField,"output");
  const {key}=await f.dial();
  assert.equal(f.calls.get(key).config.asr.sampleRate,22050);
  assert.equal(f.calls.get(key).config.asr.timeoutMs,3500);
  assert.equal((await f.read({anchor:"X"})).asr.next,undefined);
  const changed=await f.request("voice/save",{body:editor(chosen,"asr","@direct",{language:"zh",model:"whisper-local"})});
  assert.equal(changed.asr.next.model,"whisper-local");
  assert.equal(changed.asr.next.language,"zh");
  assert.equal(changed.asr.next.authenticated,false);
  assert.equal(f.calls.get(key).config.asr.adapter,"wav-body-asr");
});

test("project secrets stay inside the credential provider, rotate safely and cannot follow a changed origin", async t => {
  const f=fixture(t);
  const entries=mockStore(f);
  const withKey=async (view,secret)=>f.request("voice/save",{body:{
    ...editor(view,"tts"), auth:"replace",secret,
  }});
  const first=await withKey(await f.read(),"KEEP_PRIVATE_ONE");
  assert.equal(first.tts.next.authenticated,true);
  const {key}=await f.dial();
  const prior=f.calls.get(key).config.tts.credentialRef;
  assert.equal(entries.get(prior),"KEEP_PRIVATE_ONE");
  const foreign=editor(first,"tts","@direct",{baseUrl:"http://localhost:7011"});
  await f.request("voice/save",{body:foreign,status:422});
  await f.request("voice/test",{body:{...foreign,sample:"试音"},status:422});
  const second=await withKey(first,"KEEP_PRIVATE_TWO");
  assert.equal(entries.size,2);
  assert.doesNotMatch(JSON.stringify(second),/LIVE2DCALL_|keyId/);
  assert.equal(entries.get(prior),"KEEP_PRIVATE_ONE");
  await f.request("close",{body:{},key});
  assert.deepEqual([...entries.values()],["KEEP_PRIVATE_TWO"]);
  const redial=await f.dial();
  assert.equal(entries.get(f.calls.get(redial.key).config.tts.credentialRef),"KEEP_PRIVATE_TWO");
  await f.request("close",{body:{},key:redial.key});
  await f.save(second,"tts",null);
  assert.equal(entries.size,0);
});

test("a credential write is undone when project storage fails, and a rejected test cannot send secrets",async t=>{
  const f=fixture(t);
  const entries=mockStore(f);
  const source=await f.read();
  const data={...editor(source,"asr"),auth:"replace",secret:"KEEP_PRIVATE_ONE"};
  f.table.put=async()=>{throw Error("failed");};
  await f.request("voice/save",{body:data,status:503});
  assert.equal(entries.size,0);
  t.mock.method(globalThis,"fetch",async()=>assert.fail("unexpected media request"));
  for (const extra of [
    {headers:{"sec-fetch-site":"cross-site"},status:403},
    {headers:{"x-dsh-voice-settings":""},status:403},
    {anchor:"X",status:409},
    {anchor:"archived",status:409},
  ]) await f.request("voice/test",{body:{...data,sample:"test"},...extra});
  for (const extra of [
    {adapter:"not-here"},{sampleRate:1000},{timeoutMs:2},{language:"bad language"},
    {baseUrl:"https://unlisted.example"},{path:"//move"},{keyId:"chosen"},{credentialRef:"KEEP_PRIVATE"},
  ]) await f.request("voice/test",{body:{...data,fields:{...data.fields,...extra},sample:"a"},status:422});
  assert.equal(globalThis.fetch.mock.callCount(),0);
});

test("unsaved ASR trials use the correct multipart, WAV and stream protocols without creating a call",async t=>{
  const f=fixture(t,{});
  const view=await f.read();
  const wav=Buffer.from(pcmWave([new Float32Array(16000).fill(0.1)],16000,16000));
  const sample=wav.toString("base64");
  const records=[];
  t.mock.method(globalThis,"fetch",async req=>{
    const content=req.headers.get("content-type");
    if(content.startsWith("multipart/")) {
      const form=await req.formData();
      assert.equal(form.get("language"),"zh");
      assert.equal(form.get("file").size,wav.length);
      records.push("form");
    } else if(content==="audio/wav") {
      assert.deepEqual(Buffer.from(await req.arrayBuffer()),wav);
      records.push("wav");
    } else {
      assert.equal(req.headers.get("x-sample-rate"),"16000");
      records.push(req.headers.get("x-asr-final"));
    }
    return Response.json({string:"识别成功",text:"识别成功"});
  });
  for (const adapter of ["openai-multipart-asr","wav-body-asr","paraformer-stream"]) {
    const p=editor(view,"asr","@direct",{adapter});
    if(adapter!=="openai-multipart-asr") delete p.fields.model;
    else p.fields.language="zh";
    if(adapter!=="paraformer-stream") p.fields.textField="string";
    const response=await f.request("voice/test",{body:{...p,sample}});
    assert.equal(response.text,"识别成功");
    assert.ok(response.elapsedMs>=0);
  }
  assert.deepEqual(records,["form","wav","0","0","0","1"]);
  assert.equal(f.calls.active,null);
  assert.equal(f.table.size,0);
});

test("unsaved PCM and WAV previews use the pending secret only in memory, then release their service",async t=>{
  const f=fixture(t);
  const entries=mockStore(f);
  const view=await f.read();
  const wav=Buffer.from(pcmWave([new Float32Array(1600).fill(0.1)],16000,16000));
  t.mock.method(globalThis,"fetch",async req=>{
    assert.equal(req.url,"http://localhost:7010/v1/audio/speech");
    assert.equal(req.headers.get("authorization"),"Bearer KEEP_PRIVATE_TEST");
    const payload=await req.json();
    assert.equal(payload.input,"你好");
    assert.equal(payload.voice,"test-voice");
    const isWav=payload.response_format==="wav";
    return new Response(isWav?wav:wav.subarray(44),{headers:{"content-type":isWav?"audio/wav":"audio/pcm"}});
  });
  for (const adapter of ["http-wav-tts","http-pcm-tts"]) {
    const response=await preview(f,{...editor(view,"tts","@direct",{adapter,voice:"test-voice",sampleRate:16000}),
      auth:"replace",secret:"KEEP_PRIVATE_TEST",sample:"你好"});
    assert.equal(response.status,200);
    assert.equal(response.headers.get("x-sample-rate"),"16000");
    assert.equal(response.headers.get("cache-control"),"no-store");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),wav.subarray(44));
  }
  assert.equal(entries.size,0);
  assert.equal(f.table.size,0);
  assert.equal(f.calls.active,null);
});

test("an aborted or failed stream trial tears down its stream, refuses concurrent trials and can be retried",async t=>{
  const f=fixture(t,{});
  const payload=editor(await f.read(),"asr","@direct",{adapter:"paraformer-stream",path:"/chunk"});
  delete payload.fields.model;
  payload.sample=Buffer.from(pcmWave([new Float32Array(3200)],16000,16000)).toString("base64");
  const first=Promise.withResolvers(), seen=[];
  t.mock.method(globalThis,"fetch",async req=>{
    seen.push(new URL(req.url).pathname);
    if(seen.length===1) {
      first.resolve();
      await new Promise((_,fail)=>req.signal.addEventListener("abort",()=>fail(req.signal.reason),{once:true}));
    }
    return Response.json({text:"通过"});
  });
  const ac=new AbortController();
  const test=preview(f,payload,ac.signal);
  await first.promise;
  await f.request("voice/test",{body:payload,status:409});
  ac.abort();
  assert.equal((await test).status,410);
  assert.equal((await f.request("voice/test",{body:payload})).text,"通过");
  assert.deepEqual(seen,["/chunk","/abort","/chunk"]);
});

test("plugin shutdown unwinds pending project writes and cleans their new key before closing storage", async t => {
  const f = fixture(t, {});
  const keys = mockStore(f);
  const original = await f.read();
  let writes = 0;
  const put = f.table.put.bind(f.table);
  f.table.put = async (...args) => {
    if (++writes === 1) f.calls.dispose();
    await put(...args);
  };
  await f.request("voice/save", {body: {
    ...editor(original, "tts"), auth: "replace", secret: "KEEP_PRIVATE_UNCOMMITTED",
  }, status: 409});
  assert.equal(writes, 2);
  assert.deepEqual(f.table.get("first"), {});
  assert.equal(keys.size, 0);
  assert.equal(f.calls.voiceWrite, undefined);
});

test("preview rejects standalone punctuation and emoji before contacting the TTS service", async t => {
  const f = fixture(t, {});
  const tts = editor(await f.read(), "tts");
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected synthesis"));
  for (const sample of ["！", "”", "——", "🙂", "1️⃣"]) {
    const { error } = await f.request("voice/test", { body: { ...tts, sample }, status: 422 });
    assert.match(error, /文字或数字/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("service tests diagnose permissions, wrong paths, silent PCM and protocol mismatches without echoing upstream bodies", async t => {
  const f = fixture(t, {});
  const view = await f.read();
  const wav = Buffer.from(pcmWave([new Float32Array(1600).fill(0.02)],16000,16000));
  const tts = { ...editor(view, "tts"), sample: "测试" };
  const asr = { ...editor(view, "asr"), sample: wav.toString("base64") };
  let reply;
  t.mock.method(globalThis, "fetch", async () => reply);
  for (const [body, response, reason] of [
    [tts, new Response("KEEP_PRIVATE", { status: 401 }), /鉴权/],
    [asr, new Response("KEEP_PRIVATE", { status: 404 }), /请求路径/],
    [asr, new Response("KEEP_PRIVATE", { status: 415 }), /接口协议/],
    [asr, new Response("KEEP_PRIVATE", { status: 429 }), /请求受限/],
    [asr, new Response("<html>KEEP_PRIVATE</html>"), /JSON/],
    [asr, Response.json({ value: "KEEP_PRIVATE" }), /文字字段/],
    [tts, new Response(wav), /WAV 文件协议/],
    [tts, new Response(Uint8Array.of(1)), /完整的 PCM16/],
    [tts, new Response(new Uint8Array(64)), /静音/],
  ]) {
    reply = response;
    const { error } = await f.request("voice/test", {body, status: 502});
    assert.match(error, reason);
  }
  assert.equal(f.table.size, 0);
});

test("hangup buffers the small unused body, expires the key and allows immediate redial", async t => {
  const { routes, request, dial } = fixture(t);
  const bodyMode = name => routes.get("/api/dsh-live2dcall/" + name).requestBody;
  assert.equal(bodyMode("close"), "buffered");
  for (const name of ["utterance", "asr/chunk", "camera/frame", "voice/test"])
    assert.equal(bodyMode(name), "streaming");
  const { key } = await dial();
  assert.deepEqual(await request("close", { key, body: {} }), { closed: true });
  await request("tasks", { key, status: 410 });
  const second = await dial();
  assert.notEqual(second.key, key);
  await request("close", { key, body: {}, status: 410 });
  assert.deepEqual(await request("close", { key: second.key, body: {} }), { closed: true });
});
