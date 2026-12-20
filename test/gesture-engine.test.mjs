import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createMochiEngine } from "../src/avatar/mochi.mjs";

const source = await readFile(new URL("../vendor/mochi2d/runtime.js", import.meta.url), "utf8");
const runtime = runInNewContext(source + "\nMochi2D", { Uint8Array, TextDecoder });

function fixture() {
  // Exercise the shipped parser and queue with no model assets or GL calls.
  const ids = ["left", "right", "finger", "smile", "eye", "mouth", "idle"];
  const params = new Float32Array(ids.length), parts = new Float32Array(1);
  const model = {
    parameters: { ids, min: ids.map(() => 0), max: ids.map(() => 1),
      defaults: ids.map(() => 0), repeat: ids.map(() => 0) },
    parts: { ids: ["hat"], initialOpacity: [0.75] },
  };
  const assets = [];
  function motion(duration, ...curves) {
    const n = curves.length;
    return assets.push(new TextEncoder().encode(JSON.stringify({
      Meta: { Duration: duration, Loop: true, Fps: 30, CurveCount: n,
        TotalSegmentCount: n, TotalPointCount: 2 * n },
      Curves: curves.map(([Id, from, to, Target = "Parameter"]) => ({
        Target, Id, Segments: [0, from, 0, duration, to], FadeInTime: 0.25, FadeOutTime: 0,
      })),
    }))) - 1;
  }
  const info = {
    idleMotion: motion(2, ["idle", 1, 1], ["smile", 0.25, 0.25]),
    gestures: {
      raise: [motion(1, ["left", 0, 1]), motion(1, ["left", 1, 0])],
      point: [motion(1, ["right", 0, 1], ["finger", 0, 1]), motion(1, ["right", 1, 0])],
      wave: [motion(1, ["right", 0, 0.5]), motion(1, ["right", 0.5, 0])],
      scene: [motion(5, ["EyeBlink", 0, 0, "Model"], ["LipSync", 1, 1, "Model"],
        ["smile", 1, 1], ["hat", 0, 0, "PartOpacity"])],
      broken: [assets.push(new Uint8Array([123])) - 1],
      zero: [motion(0, ["left", 0, 1])],
    },
    gestureMeta: [{ id: "raise", group: "left-arm" }],
  };
  const engine = createMochiEngine({ gl: { getParameter: () => 2048 }, info }, null, {
    ...runtime, loadMoc: () => model,
    ModelInstance: class {
      parameterValues = params;
      partOpacities = parts;
      evaluate() {}
    },
  });
  engine.set(ids.indexOf("eye"), 1);
  engine.prepare(assets, { eyes: [{ id: "eye" }], mouth: { id: "mouth" } });
  function draw(frames, poses = [], clip = null, reduced = false) {
    const ended = [];
    for (let i = 0; i < frames; i++) {
      const seq = engine.advance(0.05, reduced, poses, clip);
      if (seq !== undefined) ended.push(seq);
      engine.update();
      // Simulate later procedural/physics writes, which must never leak back.
      for (let j = 0; j < ids.length; j++) engine.set(j, 0.37);
    }
    return { ...Object.fromEntries(ids.map((id, i) => [id, params[i]])), hat: parts[0], ended };
  }
  draw.clipParameters = () => engine.clipParameters;
  return draw;
}

test("pair tracks hold exact final samples independently, then play authored returns without flashing", () => {
  const draw = fixture();
  const both = draw(140, ["raise", "point"]);
  assert.deepEqual([both.left, both.right, both.finger], [1, 1, 1]);
  const start = draw(2, ["point"]);
  assert.ok(start.left > 0.9 && start.left <= 1);
  const halfway = draw(9, ["point"]);
  assert.ok(Math.abs(halfway.left - 0.5) < 1e-6);
  const closed = draw(16, ["point"]);
  assert.deepEqual([closed.left, closed.right], [0, 1]);
  const switchPose = draw(1, ["wave"]);
  assert.deepEqual([switchPose.right, switchPose.finger], [1, 1]);
  const wave = draw(30, ["wave"]);
  assert.deepEqual([wave.right, wave.finger], [0.5, 0]);
});

test("rapid cancellation fades the partial pose instead of snapping to a full return", () => {
  const draw = fixture();
  const start = draw(6, ["raise"], null, true);
  assert.equal(start.idle, 0);
  assert.equal(start.left, 0.25);
  assert.equal(draw(1).left, start.left);
  const fading = draw(1);
  assert.ok(fading.left > 0 && fading.left < start.left);
  assert.equal(draw(6).left, 0);
  draw(35, ["point"]);
  const mid = draw(6);
  assert.ok(mid.right > 0.5);
  assert.equal(draw(1, ["point"]).right, mid.right);
  assert.equal(draw(30, ["point"]).right, 1);
});

test("a one-shot uses its real length, owns both hands and restores live idle, blink, lips and parts", () => {
  const draw = fixture(), clip = { name: "scene", seq: 5 };
  draw(35, ["raise", "point"]);
  draw(3, ["point"]); // A return is already in progress.
  const pose = draw(90, [], clip);
  assert.deepEqual(pose, { left: 0, right: 0, finger: 0, smile: 1, eye: 0, mouth: 1, idle: 1, hat: 0, ended: [] });
  const rest = draw(17, [], clip);
  assert.deepEqual(rest, { left: 0, right: 0, finger: 0, smile: 0.25, eye: 1, mouth: 0, idle: 1, hat: 0.75, ended: [5] });
  assert.deepEqual(draw(120, [], clip), { ...rest, ended: [] });
  draw(4);
  assert.deepEqual(draw(8, [], clip), { ...rest, ended: [] });
});

test("cancelling or replacing a clip fades cleanly without a stale completion, even under reduced motion", () => {
  const draw = fixture(), clip = { name: "scene", seq: 1 };
  assert.equal(draw(25, [], clip, true).hat, 0);
  assert.deepEqual(draw.clipParameters(), new Set(["eye", "mouth", "smile"]));
  const fading = draw(2, ["raise"]);
  assert.ok(fading.hat > 0 && fading.hat < 0.75);
  assert.ok(draw.clipParameters().has("mouth"));
  const done = draw(110, ["raise"]);
  assert.equal(draw.clipParameters(), null);
  assert.deepEqual([done.hat, done.left, done.smile, done.ended], [0.75, 1, 0.25, []]);
  draw(90, [], { name: "scene", seq: 2 });
  assert.deepEqual(draw(110, [], { name: "scene", seq: 3 }).ended, [3]);
});

test("missing, malformed or non-positive clips complete once and leave the engine usable", () => {
  const draw = fixture();
  for (const [seq, name] of ["missing", "broken", "zero", "point"].entries()) {
    assert.deepEqual(draw(4, [], { name, seq }).ended, [seq]);
  }
  assert.equal(draw(25, ["raise"]).left, 1);
});
