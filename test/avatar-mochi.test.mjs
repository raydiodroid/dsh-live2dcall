import test from "node:test";
import { FRAMING } from "../src/host/avatar-contract.mjs";
import avatarInput from "../src/client/avatar-input.cjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

const read = name => readFile(new URL("../" + name, import.meta.url), "utf8");
const worker = await read("lib/avatar-mochi-worker.js");

async function buildFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "avatar-mochi-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["scripts/build.mjs", "src/client", "src/avatar", "src/host/avatar-contract.mjs", "src/host/avatar-presets.mjs", "src/host/audio-settings.mjs", "src/host/call-contract.mjs", "vendor/mochi2d"])
    await cp(new URL("../" + name, import.meta.url), join(root, name), { recursive: true });
  return root;
}

test("clean offline builds reproduce the independent worker and include license notices", async t => {
  const root = await buildFixture(t);
  execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: root });
  assert.equal(existsSync(join(root, "lib/avatar-worker.js")), false);
  assert.equal(await readFile(join(root, "lib/client.js"), "utf8"), await read("lib/client.js"));
  assert.equal(await readFile(join(root, "lib/avatar-mochi-worker.js"), "utf8"), worker);
  assert.ok(worker.startsWith(await read("vendor/mochi2d/runtime.js")));
  assert.doesNotMatch(worker, /Live2DCubismCore|CubismFramework|createPhysicsStep|importScripts\(/);
  assert.equal(await readFile(join(root, "lib/Mochi2D-LICENSE.txt"), "utf8"), await read("vendor/mochi2d/LICENSE"));
  assert.equal(JSON.parse(await read("package.json")).license, "Apache-2.0");
  assert.match(await read("LICENSE"), /Apache License\s+Version 2.0/);
  assert.match(await read("THIRD_PARTY_NOTICES.md"), /Sun Microsystems/);
});

test("offline build discovers new client modules, embeds CSS and resolves multiline Worker imports", async t => {
  const root = await buildFixture(t);
  await writeFile(join(root, "src/client/index.cjs"), 'module.exports = require("./added.cjs");');
  await writeFile(join(root, "src/client/added.cjs"), 'exports.css = require("./styles.css");');
  await writeFile(join(root, "src/avatar/stage.mjs"), [
    "import {", "  FRAMING,", "} from '../host/avatar-contract.mjs'", "self.min = FRAMING.min;",
  ].join("\n"));
  execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: root });
  const window = { __ModuleLoader__: { load: ({ factory }) => factory() } };
  const browser = runInNewContext(await readFile(join(root, "lib/client.js"), "utf8"), { window });
  assert.equal(browser.css, await read("src/client/styles.css"));
  const self = {};
  runInNewContext(await readFile(join(root, "lib/avatar-mochi-worker.js"), "utf8"), { self, TextDecoder, TextEncoder });
  assert.equal(self.min, FRAMING.min);
});

function fixture({ webgl2 = true, max = 8192, renderbuffer = max, masked = true } = {}) {
  let time = 10;
  const messages = [], draws = [], events = {}, timers = new Map(), contexts = [];
  const self = { postMessage: msg => messages.push(msg) };
  const context = {
    self, TextDecoder, TextEncoder, Blob, performance: { now: () => time },
    Math: Object.assign(Object.create(Math), { random: () => 0.5 }),
    setTimeout(fn, delay) { timers.set(fn, delay); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  };
  runInNewContext(worker, context);
  const gl = {
    MAX_TEXTURE_SIZE: 3379, MAX_RENDERBUFFER_SIZE: 34024,
    isContextLost: () => false, getExtension: () => null,
    getParameter: key => key === gl.MAX_RENDERBUFFER_SIZE ? renderbuffer : max,
    getError: () => 0, NO_ERROR: 0,
  };
  const canvas = {
    width: 500, height: 800,
    getContext(type, options) { contexts.push({ type, options }); return webgl2 ? gl : null; },
    addEventListener: (name, fn) => { events[name] = fn; },
  };
  const ids = ["mouth", "eye", "arm", "dress", "idle", "right", "smile", "lip", "MouthPucker", "hair"];
  // Use the bundled motion parser, queues, animation values and physics.
  // Replace the binary model and GL sink so no artist assets are needed.
  context.Mochi2D = {
    ...context.Mochi2D,
    loadMoc: () => ({
      parameters: { ids, min: ids.map(id => id === "hair" ? -10 : 0), max: ids.map(id => id === "hair" ? 10 : 1),
        defaults: ids.map(() => 0), repeat: ids.map(() => 0) },
      parts: { ids: [], initialOpacity: [] },
      meshes: { masks: [masked ? [1] : []], triangles: [[0, 1, 2]] },
    }),
    ModelInstance: class {
      parameterValues = new Float32Array(ids.length);
      partOpacities = new Float32Array(0);
      drawableVertices = [[-1, -2, 1, -2, 0, 2]];
      drawableVisible = [1];
      drawableOpacity = [1];
      evaluate() {}
    },
    ModelRenderer: class {
      constructor(gl, model, textures, options) { this.options = { ...options, textures }; }
      update(instance) { this.values = Object.fromEntries(ids.map((id, i) => [id, instance.parameterValues[i]])); }
      draw(frame) { draws.push({ ...this.options, ...frame.framing, values: this.values }); }
    },
  };
  const encode = x => new TextEncoder().encode(JSON.stringify(x)).buffer;
  const motion = (id, value) => encode({
    Meta: { Duration: 3, Fps: 30, CurveCount: 1, TotalSegmentCount: 1, TotalPointCount: 2 },
    Curves: [{ Target: "Parameter", Id: id, Segments: [0, value, 0, 3, value] }],
  });
  const assets = [new ArrayBuffer(16), motion("idle", 1), motion("arm", 1),
    motion("arm", 0), encode({ Meta: { PhysicsSettingCount: 0, TotalInputCount: 0, TotalOutputCount: 0, VertexCount: 0 }, PhysicsSettings: [] })];
  const init = {
    type: "init", canvas, assets, info: {
      axes: { mouth: "mouth", eyes: ["eye"] }, textures: [], moc: 0,
      idleMotion: 1, physics: 4, gestures: { wave: [2, 3] },
      expressions: [{ id: "coat", fadeIn: 0.08, fadeOut: 0.08,
        params: [{ id: "dress", value: 1, blend: "Overwrite" }] }],
      style: { textureLimit: 4096, framing: 0.52, strength: 1, mouthGain: 5, gestureInterval: 4 },
    },
  };
  async function send(data) {
    time += 40;
    await self.onmessage({ data });
    return messages.at(-1);
  }
  return { send, init, timers, draws, messages, events, gl, context, contexts, setTime: t => { time = t; } };
}

test("full-body framing keeps the whole mesh inside tall, wide and partially covered canvases", async () => {
  const { init, send, draws } = fixture();
  assert.equal((await send(init)).type, "loaded");
  const draw = async (w, h, insetTop, insetBottom, framing = 1) => {
    const camera = { framing, offsetX: 0, offsetY: 0 };
    await send({ type: "frame", state: {}, w, h, insetTop, insetBottom, camera });
    return draws.at(-1);
  };
  const fit = async (...args) => {
    const [w, h, top, bottom] = args;
    const { k, centerX, centerY } = await draw(...args);
    // Fixture bounds are x = ±1, y = ±2. Positive y is up in model space.
    const x = w / 2 - centerX * k, y = h / 2 + centerY * k;
    assert.ok(x - k > 0 && x + k < w, "leave room on both sides");
    assert.ok(y - 2 * k > top * h && y + 2 * k < (1 - bottom) * h, "show head and shoes");
    assert.ok(Math.abs(y - h * (top + 1 - bottom) / 2) < 1e-6);
    return k;
  };
  const standby = await fit(900, 1000, 0.08, 0.16);
  assert.ok(await fit(900, 1000, 0.08, 0.46) < standby, "opening the studio only changes the insets");
  await fit(360, 1600, 0.04, 0.1);
  await fit(1600, 680, 0, 0);
  const near = await draw(900, 1000, 0.08, 0.46, 0.52);
  assert.equal(near.k, 1000 / (4 * 0.52));
  assert.ok(Math.abs(near.centerY - (2 + 4 * 0.026 - 4 * 0.52 / 2)) < 1e-6);
  const almost = await draw(900, 1000, 0.08, 0.16, 0.999);
  assert.ok(almost.k > standby && almost.k < standby * 1.01, "no discontinuity near the full preset");
});

test("desktop zoom keeps a model point under the cursor across the nonlinear full-body transition", async () => {
  const { init, send, draws } = fixture();
  const { modelAspect } = await send(init);
  assert.equal(modelAspect, 0.5);
  for (const [w, h, insetTop, insetBottom] of [
    [1171, 1800, 0.1, 0.12], [472, 1600, 0.06, 0.42], [1800, 760, 0.1, 0.45],
  ]) {
    const layout = { aspect: w / h, modelAspect, insetTop, insetBottom };
    const draw = async camera => {
      await send({ type: "frame", state: {}, w, h, camera, insetTop, insetBottom });
      return draws.at(-1);
    };
    const full = { framing: 1, offsetX: 0, offsetY: 0 };
    const start = await draw(full);
    // Face, skirt and shoes, including an off-axis pointer and an open sheet.
    for (const [mx, my] of [[0.05, 1.48], [-0.4, -0.55], [0.09, -1.82]]) {
      const x = (mx - start.centerX) * start.k / h;
      const y = (start.centerY - my) * start.k / h;
      let camera = full;
      for (const factor of [0.85, 0.82, 0.68, 0.5, 0.45, 1.4, 1.7, 1.9, 3]) {
        camera = avatarInput.zoomAt(camera, layout, factor, x, y);
        const f = await draw(camera);
        assert.ok(Math.abs((mx - f.centerX) * f.k - x * h) < 1e-6);
        assert.ok(Math.abs((f.centerY - my) * f.k - y * h) < 1e-6);
      }
      assert.equal(camera.framing, 1.25);
    }
  }
});

test("picking uses the last drawn pose without drawing an extra frame", async () => {
  const { init, send, draws } = fixture();
  await send(init);
  await send({ type: "frame", state: {}, w: 500, h: 800, camera: { framing: 1 } });
  for (const [nx, ny, hit] of [[0, 0, true], [0.98, 0, false], [0.5, 0.8, false]]) {
    const reply = await send({ type: "pick", epoch: 3, time: 42, nx, ny });
    assert.deepEqual({ ...reply }, { type: "pick", epoch: 3, time: 42, nx, ny, hit,
      zone: ny >= 0.6 ? "head" : "body" });
  }
  assert.equal(draws.length, 1);
  for (const [offsetY, zone] of [[0, "head"], [-2, "body"]]) {
    await send({ type: "frame", state: {}, w: 500, h: 800, camera: { framing: 0.32, offsetY } });
    const reply = await send({ type: "pick", nx: 0, ny: 0.4 });
    assert.equal(reply.hit, true);
    assert.equal(reply.zone, zone);
  }
});

test("standalone Worker runs idle and gesture layers with immediate speech, zoom and outfit changes", async () => {
  const { init, send, draws } = fixture();
  const loaded = await send(init);
  assert.equal(loaded.type, "loaded", loaded.message);
  assert.equal(init.assets, null);
  const state = { turn: 1, rms: 0.3, playing: true, activeExpressions: ["coat"],
    manualGesture: { name: "wave", seq: 1 } };
  for (let i = 0; i < 14; i++) {
    const reply = await send({ type: "frame", state, w: 810, h: 960, camera: { framing: 0.4 } });
    assert.equal(reply.type, i ? "drawn" : "ready", reply.message);
    assert.ok(reply.mouth > 0 && draws.at(-1).values.mouth > 0);
  }
  const last = draws.at(-1);
  assert.equal(last.k, 600);
  assert.equal(last.masks, "atlas");
  assert.ok(last.values.arm > 0.9 && last.values.dress > 0.9 && last.values.idle > 0.9);
  // A new turn interrupts the unfinished 3-second gesture with its return clip.
  for (let i = 0; i < 12; i++) await send({ type: "frame", state: { turn: 2 } });
  const resting = draws.at(-1).values;
  assert.equal(resting.arm, 0);
  assert.equal(resting.dress, 0);
  assert.equal(resting.mouth, 0);
  assert.equal(resting.idle, 1);
});

test("full-body clips suspend pins, preserve authored axes, respect selected effects and finish only once", async () => {
  const { init, send, draws, messages } = fixture();
  const curves = ["mouth", "right", "lip"].map(Id => ({
    Target: "Parameter", Id, Segments: [0, 1, 0, 5, 1],
  }));
  init.info.gestures.scene = [init.assets.push(new TextEncoder().encode(JSON.stringify({
    Meta: { Duration: 5, Loop: true, Fps: 30, CurveCount: 3, TotalSegmentCount: 3, TotalPointCount: 6 },
    Curves: curves,
  })).buffer) - 1];
  init.info.axes.headX = "right";
  init.info.expressions.push(
    { id: "heart", group: "eyes", params: [{ id: "smile", blend: "Add", value: 1 }] },
    { id: "spiral", group: "eyes", params: [{ id: "lip", blend: "Add", value: 1 }] },
  );
  assert.equal((await send(init)).type, "loaded");
  const state = { poses: ["wave"], activeExpressions: ["heart"] };
  async function run(frames) {
    for (let i = 0; i < frames; i++) {
      const reply = await send({ type: "frame", state });
      assert.ok(["ready", "drawn"].includes(reply.type), reply.message);
    }
    return draws.at(-1).values;
  }
  assert.equal((await run(100)).arm, 1);
  state.manualGesture = { name: "scene", kind: "clip", seq: 12 };
  const mid = await run(100);
  assert.deepEqual([mid.mouth, mid.arm, mid.smile, mid.lip], [1, 0, 1, 0]);
  assert.ok(mid.right > 0.65);
  assert.ok(!messages.some(m => m.type === "motionend"));
  state.playing = true;
  state.rms = 0.12;
  const speech = await run(5);
  assert.ok(speech.mouth > 0 && speech.mouth < 0.9);
  state.playing = false;
  const done = await run(80);
  assert.deepEqual(messages.filter(m => m.type === "motionend").map(m => m.seq), [12]);
  assert.equal(done.mouth, 0);
  state.manualGesture = null;
  assert.equal((await run(90)).arm, 1);
  state.poses = [];
  assert.equal((await run(90)).arm, 0);
});

test("Mochi2D reports missing WebGL2 and avoids oversized or unused mask atlases", async () => {
  const unsupported = fixture({ webgl2: false });
  assert.match((await unsupported.send(unsupported.init)).message, /WebGL\s*2/);
  assert.deepEqual(unsupported.contexts.map(c => c.type), ["webgl2"]);
  assert.equal(unsupported.init.assets, null);
  for (const options of [{ max: 2048 }, { renderbuffer: 1024 }, { masked: false }]) {
    const { send, init, draws } = fixture(options);
    assert.equal((await send(init)).type, "loaded");
    await send({ type: "frame", state: {} });
    assert.equal(draws[0].masks, "per-drawable");
    assert.equal(draws[0].maskSize, options.renderbuffer ?? 2048);
  }
});

const native = [[8192, 8192], [4096, 8192], [1024, 512]];

function textureFixture({ mobile = false, max, textureLimit = 4096, anisotropy = 16, decoder } = {}) {
  const f = fixture({ max });
  const { init, context, gl } = f;
  init.mobile = mobile;
  init.info.style.textureLimit = textureLimit;
  init.info.textures = native.map(([w, h]) => {
    const header = new DataView(new ArrayBuffer(24));
    header.setUint32(16, w);
    header.setUint32(20, h);
    return init.assets.push(header.buffer) - 1;
  });
  const bitmaps = [], resizes = [], fallbacks = [], uploads = [], mipmaps = [], filters = [], unpack = [];
  function bitmap(width, height) {
    const image = { width, height, closed: 0, close() { this.closed++; } };
    bitmaps.push(image);
    return image;
  }
  context.createImageBitmap = async (blob, options) => {
    if (options?.resizeWidth) {
      resizes.push([options.resizeWidth, options.resizeHeight, options.resizeQuality]);
      if (decoder === "reject") throw Error("unsupported bitmap resize");
      if (decoder !== "ignore") return bitmap(options.resizeWidth, options.resizeHeight);
    }
    const header = new DataView(await blob.arrayBuffer());
    return bitmap(header.getUint32(16), header.getUint32(20));
  };
  context.OffscreenCanvas = class {
    constructor(w, h) { this.w = w; this.h = h; }
    getContext() {
      return { drawImage(image, x, y, w, h) { fallbacks.push([w, h, this.imageSmoothingQuality]); } };
    }
    transferToImageBitmap() { return bitmap(this.w, this.h); }
  };
  const ext = { MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84ff, TEXTURE_MAX_ANISOTROPY_EXT: 0x84fe };
  const getLimit = gl.getParameter;
  Object.assign(gl, {
    TEXTURE_2D: 3553, GENERATE_MIPMAP_HINT: 33170, NICEST: 4354, LINEAR: 9729,
    LINEAR_MIPMAP_LINEAR: 9987, TEXTURE_MIN_FILTER: 10241,
    getExtension: name => anisotropy && name === "EXT_texture_filter_anisotropic" ? ext : null,
    getParameter: key => key === ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT ? anisotropy : getLimit(key),
    createTexture: () => ({}), bindTexture() {},
    pixelStorei(key, enabled) { unpack.push(enabled); },
    texImage2D(...args) { const image = args.at(-1); uploads.push([image.width, image.height]); },
    hint: (...args) => mipmaps.push(args),
    generateMipmap: (...args) => mipmaps.push(args),
    texParameteri(target, key, value) {
      if (key === gl.TEXTURE_MIN_FILTER) filters.push([key, value]);
    },
    texParameterf(target, key, value) { filters.push([key, value]); },
  });
  return { ...f, bitmaps, resizes, fallbacks, uploads, mipmaps, filters, unpack, ext };
}

test("all atlases honor area, mobile and hardware limits with mipmaps and bounded decoder fallbacks", async () => {
  const mobileSizes = [[2048, 2048], [1024, 2048], [1024, 512]];
  for (const options of [
    { expected: [[4096, 4096], [2896, 5793], [1024, 512]] },
    { textureLimit: 8192, expected: native, anisotropy: 2 },
    { max: 4096, expected: [[4096, 4096], [2048, 4096], [1024, 512]], anisotropy: 0, decoder: "ignore" },
    { mobile: true, textureLimit: 8192, expected: mobileSizes, decoder: "reject" },
    { mobile: true, max: 1024, expected: [[1024, 1024], [512, 1024], [1024, 512]] },
  ]) {
    const { mobile, expected, decoder, anisotropy = 16 } = options;
    const { init, send, gl, draws, contexts, bitmaps, resizes, fallbacks, uploads, mipmaps, filters, unpack, ext } =
      textureFixture(options);
    const assets = init.assets;
    const loaded = await send(init);
    assert.equal(loaded.type, "loaded", loaded.message);
    assert.equal(assets.length, 0);
    assert.equal(init.assets, null);
    assert.ok(bitmaps.every(b => b.closed === 1));
    assert.equal(contexts[0].options.antialias, !mobile);
    assert.equal(contexts[0].options.powerPreference, mobile ? "default" : "low-power");
    assert.deepEqual(uploads, expected);
    const scaled = expected.filter(([w, h], i) => w !== native[i][0] || h !== native[i][1]);
    assert.deepEqual(resizes, scaled.map(size => [...size, "high"]));
    assert.deepEqual(fallbacks, decoder ? resizes : []);
    assert.deepEqual(unpack, decoder === "reject" ? [true, false, true, false, false] : native.map(() => false));
    assert.deepEqual(mipmaps, native.flatMap(() => [[gl.GENERATE_MIPMAP_HINT, gl.NICEST], [gl.TEXTURE_2D]]));
    const sampling = [[gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR]];
    if (anisotropy) sampling.push([ext.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(anisotropy, mobile ? 4 : 8)]);
    assert.deepEqual(filters, native.flatMap(() => sampling));
    await send({ type: "frame", state: {} });
    assert.equal(draws[0].maskSize, mobile ? 512 : 2048);
    assert.deepEqual(Array.from(draws[0].textures, t => [t.width, t.height, t.alpha]),
      expected.map(size => [...size, "premultiplied"]));
  }
});

test("failed GPU uploads close the decoded bitmap and release pending assets", async () => {
  const { send, init, gl, bitmaps } = textureFixture({ decoder: "ignore" });
  const assets = init.assets;
  gl.getError = () => 0x0505; // OUT_OF_MEMORY
  const reply = await send(init);
  assert.equal(reply.type, "error");
  assert.match(reply.message, /纹理/);
  assert.deepEqual(bitmaps.map(b => b.closed), [1, 1]);
  assert.equal(assets.length, 0);
  assert.equal(init.assets, null);
});

test("worker paces idle timers and jittery refreshes, then stops on pause or context loss", async () => {
  const { send, init, draws, timers, context, setTime, events, messages } = fixture();
  await send(init);
  const sync = { type: "sync", active: true, fps: 20, state: {} };
  await send(sync);
  await send(sync);
  assert.deepEqual([...timers.values()], [0]);
  const [tick] = timers.keys();
  timers.delete(tick);
  tick();
  assert.equal(messages.at(-1).type, "ready");
  assert.deepEqual([...timers.values()], [50]);
  await send({ type: "sync", active: false });
  assert.equal(timers.size, 0);

  let next;
  context.self.requestAnimationFrame = fn => { next = fn; return 1; };
  context.self.cancelAnimationFrame = () => { next = null; };
  for (const hz of [60, 120]) {
    const before = draws.length;
    await send({ ...sync, reattach: true, w: 256, h: 256, fps: 30 });
    assert.equal(draws.length, before + 1, "reattachment draws immediately");
    const start = context.performance.now();
    for (let i = 1; i <= hz; i++) {
      const expected = Math.floor(i / (hz / 30));
      const now = start + i * 1000 / hz + (expected % 2 ? -0.8 : 0.8);
      setTime(now);
      next(now);
      assert.equal(draws.length - before - 1, expected, `30 fps on a ${hz} Hz display`);
    }
    await send({ type: "sync", active: false });
    assert.equal(next, null);
  }
  assert.deepEqual(messages.map(m => m.type), ["loaded", "ready"]);
  await send(sync);
  assert.equal(typeof next, "function");
  events.webglcontextlost();
  assert.equal(next, null);
  assert.equal(messages.at(-1).type, "contextlost");
  assert.equal(messages.at(-1).fatal, true);
  assert.equal((await send({ type: "frame", state: {} })).type, "skipped");
});

test("motion, expressions and speech drive physics without losing their face channels", async () => {
  const { init, send, draws } = fixture();
  Object.assign(init.info.axes, {
    jawOpen: "mouth", eyes: ["eye", "right", "right", "mouth"], smile: "smile",
    mouthSmileL: "lip", mouthSmileR: "lip", mouthPucker: "MouthPuckerWiden",
  });
  init.info.expressions.push({ id: "wink", fadeIn: 0.08, fadeOut: 0.08, params: [
    { id: "smile", value: 0.8, blend: "Add" },
    { id: "eye", value: 0, blend: "Overwrite" },
    { id: "right", value: 0.25, blend: "Multiply" },
    { id: "lip", value: 0.15, blend: "Overwrite" },
  ] });
  // Feed the mouth into real Mochi2D physics. The two zero-scale outputs
  // deliberately target face channels that must survive the physics step.
  const limits = { Minimum: -1, Default: 0, Maximum: 1 };
  init.assets[init.info.physics] = new TextEncoder().encode(JSON.stringify({
    Meta: { PhysicsSettingCount: 1, TotalInputCount: 1, TotalOutputCount: 3, VertexCount: 2, Fps: 30 },
    PhysicsSettings: [{
      Normalization: { Position: limits, Angle: limits },
      Input: [{ Source: { Id: "mouth" }, Weight: 100, Type: "X" }],
      Output: ["hair", "mouth", "right"].map(Id => ({
        Destination: { Id }, VertexIndex: 1, Scale: Id === "hair" ? 1 : 0, Weight: 100, Type: "Angle",
      })),
      Vertices: [0, 1].map(Y => ({
        Position: { X: 0, Y }, Mobility: 0.8, Delay: 0.4, Acceleration: 1, Radius: Y,
      })),
    }],
  })).buffer;
  assert.equal((await send(init)).type, "loaded");
  const draw = async (frames, state, reduced = true) => {
    for (let i = 0; i < frames; i++) {
      const reply = await send({ type: "frame", reduced, state });
      assert.ok(["ready", "drawn"].includes(reply.type), reply.message);
      assert.ok(Math.abs(draws.at(-1).values.mouth - reply.mouth) < 1e-6);
    }
    return draws.at(-1).values;
  };
  const wink = { activeExpressions: ["wink"] };
  const fading = await draw(1, wink);
  assert.ok(fading.right > 0.25 && fading.right < 1);
  const posed = await draw(10, wink);
  assert.equal(posed.idle, 0, "reduced motion suppresses idle clips");
  assert.equal(posed.eye, 0);
  assert.equal(posed.right, 0.25);
  assert.ok(Math.abs(posed.smile - 0.8) < 1e-6);
  const speech = { ...wink, playing: true, rms: 0.26 };
  const spread = await draw(16, { ...speech, mouthForm: 1 });
  assert.ok(new Set(draws.slice(-16).map(d => d.values.hair)).size > 5);
  assert.equal(spread.smile, 1);
  assert.ok(Math.abs(spread.lip - (0.15 + 0.55 * spread.mouth)) < 1e-4, "shared lip IDs apply once");
  const rounded = await draw(20, { ...speech, mouthForm: -1 });
  assert.ok(rounded.smile > 0 && rounded.smile < 0.7);
  assert.ok(rounded.MouthPucker > 0.2);
  const silent = await draw(110, wink, false);
  const blink = draws.slice(-110).map(d => d.values);
  assert.ok(blink.every(p => p.eye === 0 && p.right <= 0.25));
  assert.ok(blink.some(p => p.right < 0.12), "a blink multiplies the remaining eye opening");
  assert.ok(Math.abs(silent.smile - 0.8) < 1e-6, "no accumulation across frames");
  const neutral = await draw(12, {});
  assert.deepEqual([neutral.smile, neutral.eye, neutral.right], [0, 1, 1]);
});

test("the packaged Worker and client enforce the same minimum and maximum framing", async () => {
  const { send, init, draws } = fixture();
  await send(init);
  for (const [input, expected] of [[0.25, FRAMING.min], [1.9, FRAMING.max]]) {
    const camera = { framing: input, offsetX: 0, offsetY: 0 };
    const clamped = avatarInput.boundCamera(camera);
    assert.equal(clamped.framing, expected);
    const frame = { type: "frame", state: {}, w: 720, h: 900 };
    await send({ ...frame, camera });
    const k = draws.at(-1).k;
    await send({ ...frame, camera: clamped });
    assert.equal(draws.at(-1).k, k);
  }
});

test("built bundles include only the legacy profile values used by each consumer", async () => {
  const browser = await read("lib/client.js");
  const renderer = worker.slice((await read("vendor/mochi2d/runtime.js")).length);
  assert.match(browser, /LEGACY_STUDIO/);
  assert.match(browser, /触控板/);
  assert.doesNotMatch(browser, /DEFAULT_AUTO_GESTURES|DEFAULT_REACTIONS/);
  assert.match(renderer, /DEFAULT_AUTO_GESTURES/);
  assert.match(renderer, /DEFAULT_REACTIONS/);
  assert.doesNotMatch(renderer, /LEGACY_STUDIO|触控板|trackpad|bodyType|eyeOverride|x-dsh-phone-call|__LIVE2DCALL_|\.\/phone\.cjs/);
  for (const bundle of [browser, renderer])
    assert.doesNotMatch(bundle, /默认手切举手|大肥鱼\.moc3|presetExclusions|\bavatarProfile\b/);
});

test("the built worker honors custom and disabled gesture orders with a legacy fallback", async () => {
  for (const mode of ["custom", "disabled", "legacy"]) {
    const { init, send, draws } = fixture();
    if (mode === "legacy") init.info.gestures = { explain: [2, 3] };
    else init.info.autoGestures = { order: mode === "disabled" ? [] : ["wave"], emphasis: null };
    const loaded = await send(init);
    assert.equal(loaded.type, "loaded", loaded.message);
    const state = { turn: 1, playing: true, rms: 0.25 };
    for (let i = 0; i < 16; i++) await send({ type: "frame", state, w: 480, h: 900 });
    assert.equal(draws.at(-1).values.arm > 0.9, mode !== "disabled", mode);
  }
});

test("the packaged worker uses reaction axes only for a model without expression definitions", async () => {
  for (const fallback of [true, false]) {
    const { init, send, draws } = fixture();
    if (fallback) init.info.expressions = [];
    Object.assign(init.info.axes, { expLoading: "arm", expBlush: "dress", expSweat: "right" });
    assert.equal((await send(init)).type, "loaded");
    for (const [state, axis] of [[{ thinking: true }, "arm"], [{ mood: "happy" }, "dress"], [{ mood: "concerned" }, "right"]]) {
      for (let i = 0; i < 24; i++) await send({ type: "frame", state, w: 480, h: 900 });
      assert.equal(draws.at(-1).values[axis] > 0.9, fallback, axis);
    }
  }
});
