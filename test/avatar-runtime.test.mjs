import test from "node:test";
import assert from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { clientLoader } from "./helpers/client-loader.mjs";

// A stale worker from an older install must never change the selected renderer.
async function packageFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "avatar-runtime-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const path of ["src/host/avatar.mjs", "src/host/error.mjs", "src/host/avatar-contract.mjs", "src/host/avatar-presets.mjs"])
    await cp(new URL("../" + path, import.meta.url), join(dir, path));
  await mkdir(join(dir, "lib"));
  const worker = join(dir, "lib/avatar-mochi-worker.js");
  await writeFile(worker, "// Mochi2D v1");
  await writeFile(join(dir, "lib/avatar-worker.js"), "// obsolete");
  const { avatarService } = await import(pathToFileURL(join(dir, "src/host/avatar.mjs")).href);
  const modelFile = join(dir, "avatar.model3.json");
  await writeFile(modelFile, JSON.stringify({
    FileReferences: { Moc: "body.moc3", Textures: ["body.png"], Physics: "body.physics3.json" },
  }));
  await writeFile(join(dir, "body.moc3"), "model");
  await writeFile(join(dir, "body.png"), "texture");
  await writeFile(join(dir, "body.physics3.json"), "{}");
  return { dir, modelFile, avatarService, worker };
}

test("the host uses Mochi2D for new and legacy models without consulting an external runtime", async (t) => {
  const { dir, modelFile, avatarService } = await packageFixture(t);
  let cfg = { modelFile };
  const service = avatarService({ get: () => cfg });
  const info = await service.info();
  assert.equal(info.enabled, true);
  assert.equal(info.runtime, "mochi2d");
  assert.equal(info.count, 3);
  assert.equal(await (await service.file(String(info.physics), info.revision)).text(), "{}");
  const worker = await service.file("worker", info.revision);
  assert.equal(worker.headers.get("content-type"), "application/javascript");
  assert.equal(await worker.text(), "// Mochi2D v1");
  for (const runtime of ["cubism", "mochi2d", undefined]) {
    cfg = { modelFile, runtime, coreFile: join(dir, "missing.js"), coreSha256: "invalid" };
    assert.deepEqual(await avatarService(cfg).info(), info);
    assert.deepEqual(await service.info(), info);
    await assert.rejects(service.file("core", info.revision), { status: 404 });
  }

  cfg = {
    modelFile, runtime: "cubism",
    get coreFile() { assert.fail("read legacy path"); },
    get coreSha256() { assert.fail("read legacy digest"); },
  };
  assert.deepEqual(await avatarService(cfg).info(), info);
  cfg = { modelFile, runtime: "other" };
  await assert.rejects(service.info(), { status: 422, message: /avatar.runtime.*mochi2d/ });
  await assert.rejects(service.file("core", "obsolete"), { status: 404 });
});

test("the manifest pins the served worker bytes to its revision through upgrades", async (t) => {
  const { modelFile, avatarService, worker } = await packageFixture(t);
  const original = avatarService({ modelFile });
  const before = await original.info();
  await writeFile(worker, "// Mochi2D v2");
  assert.equal(await (await original.file("worker", before.revision)).text(), "// Mochi2D v1");
  const upgraded = avatarService({ modelFile });
  const after = await upgraded.info();
  assert.notEqual(after.revision, before.revision);
  await assert.rejects(upgraded.file("worker", before.revision), { status: 409 });
  await assert.rejects(upgraded.file("0", before.revision), { status: 409 });
  assert.equal(await (await upgraded.file("worker", after.revision)).text(), "// Mochi2D v2");
  await assert.rejects(upgraded.file("core", after.revision), { status: 404 });
});

test("disabled avatars need no worker and a missing Mochi2D worker cannot fall back to old files", async (t) => {
  const { modelFile, avatarService, worker } = await packageFixture(t);
  await rm(worker);
  for (const cfg of [{}, { modelFile, enabled: false }]) {
    const service = avatarService(cfg);
    assert.deepEqual(await service.info(), { enabled: false, runtime: "mochi2d" });
    await assert.rejects(service.file("core", ""), { status: 404 });
  }
  const service = avatarService({ modelFile, runtime: "cubism" });
  await assert.rejects(service.info(), { status: 422, message: /Mochi2D/ });
  await writeFile(worker, "");
  await assert.rejects(service.info(), { status: 422, message: /Mochi2D/ });
  await writeFile(worker, "// repaired");
  const info = await service.info();
  assert.equal(info.runtime, "mochi2d");
  assert.equal(await (await service.file("worker", info.revision)).text(), "// repaired");
});

test("the client requests just the Mochi2D worker and assets and rejects incompatible hosts", async (t) => {
  const requests = [], workers = [];
  const manifest = { enabled: true, revision: "v1", count: 1, runtime: "mochi2d" };
  const host = async (path) => {
    if (path === "avatar") return Response.json(manifest);
    const { searchParams } = new URL(path, "https://fixture.invalid/");
    assert.equal(searchParams.get("revision"), manifest.revision);
    const id = searchParams.get("id");
    requests.push(id);
    return new Response(id);
  };
  const document = new EventTarget();
  document.createElement = () => ({
    style: {}, setAttribute() {}, transferControlToOffscreen: () => ({}), remove() {},
  });
  const load = clientLoader({
    document, URL, URLSearchParams, Blob, AbortController, clearTimeout,
    Worker: class {
      constructor(url) { this.blob = resolveObjectURL(url); workers.push(this); }
      postMessage(msg) { this.init = msg; }
      terminate() { this.terminated = true; }
    },
  }, { react: {}, "./api.cjs": { host } });
  const { createAvatarRuntime } = load("./avatar.cjs");
  const client = createAvatarRuntime({});
  t.after(() => client.dispose());
  const reload = async () => {
    requests.length = 0;
    client.reload();
    await new Promise(setImmediate);
  };
  await reload();
  assert.deepEqual(requests.sort(), ["0", "worker"]);
  assert.equal(await workers[0].blob.text(), "worker");
  assert.equal(workers[0].init.type, "init");
  assert.equal(workers[0].init.info.runtime, "mochi2d");
  assert.equal(new TextDecoder().decode(workers[0].init.assets[0]), "0");

  for (const runtime of ["cubism", undefined, "other"]) {
    manifest.runtime = runtime; // Response.json omits undefined for legacy hosts.
    await reload();
    assert.equal(workers[0].terminated, true);
    assert.equal(client.getState().phase, "error");
    assert.match(client.getState().message, /Mochi2D.*刷新.*重启/);
    assert.equal(workers.length, 1);
    assert.deepEqual(requests, []);
  }
  manifest.runtime = "mochi2d";
  await reload();
  assert.equal(workers.length, 2);
  assert.deepEqual(requests.sort(), ["0", "worker"]);
});
