import test from "node:test";
import assert from "node:assert/strict";
import { createMochiEngine } from "../src/avatar/mochi.mjs";

function fixture() {
  const canvas = { width: 800, height: 400 };
  const gl = { getParameter: () => 2048 };
  const indices = new Uint16Array([0, 1, 2]);
  const vertices = new Float32Array([2, 1, 4, 1, 2, 3]);
  const visible = new Uint8Array([1]);
  const opacity = new Float32Array([1]);
  const runtime = {
    loadMoc: () => ({ meshes: { triangles: [indices] } }),
    ModelInstance: class {
      drawableVertices = [vertices];
      drawableVisible = visible;
      drawableOpacity = opacity;
    },
    AnimationValues: class { partOpacities = []; },
  };
  const engine = createMochiEngine({ canvas, gl }, null, runtime);
  return { engine, canvas, indices, vertices, visible, opacity };
}

test("picking inverts the current pan, zoom and canvas aspect with positive y up", () => {
  const { engine, canvas } = fixture();
  assert.equal(engine.hitTest(0, 0), false, "before initial framing");
  engine.camera({ x: 1, y: 1, size: 4 });
  assert.equal(engine.hitTest(0.375, 0.25), true); // (2.5, 1.5)
  assert.equal(engine.hitTest(0.375, -0.25), false);
  assert.equal(engine.hitTest(-0.375, 0.25), false);
  canvas.width = 400;
  engine.camera({ x: 2, y: 2, size: 2 });
  assert.equal(engine.hitTest(0.5, -0.5), true); // same model point
  assert.equal(engine.hitTest(1.25, -0.5), false, "outside the canvas");
});

test("picking uses triangles in both windings and excludes empty or degenerate regions", () => {
  const { engine, indices, vertices } = fixture();
  engine.camera({ x: 1, y: 1, size: 4 });
  for (let i = 0; i < 2; i++) {
    assert.equal(engine.hitTest(0.375, 0.25), true);
    assert.equal(engine.hitTest(0.5, 0.5), true, "on an edge");
    assert.equal(engine.hitTest(0.625, 0.75), false, "inside bounds but outside triangle");
    indices.reverse();
  }
  vertices.set([2, 1, 3, 2, 4, 3]);
  assert.equal(engine.hitTest(0.5, 0.5), false, "collapsed onto a line");
});

test("picking follows live vertex, visibility and opacity changes without a redraw", () => {
  const { engine, vertices, visible, opacity } = fixture();
  engine.camera({ x: 1, y: 1, size: 4 });
  const hit = () => engine.hitTest(0.375, 0.25);
  visible[0] = 0;
  assert.equal(hit(), false, "inactive with stale opacity");
  visible[0] = 1;
  opacity[0] = 0.01;
  assert.equal(hit(), false);
  opacity[0] = 1;
  assert.equal(hit(), true);
  vertices.set([-2, 1, 0, 1, -2, 3]);
  assert.equal(hit(), false);
  assert.equal(engine.hitTest(-0.625, 0.25), true);
});
