// A queue owns one mutually exclusive limb, or the full-body clip. Keep the
// previous sample separate from the live values modified by speech and physics.
function gestureTrack(runtime, groups, values) {
  const queue = new runtime.MotionQueue(groups);
  const slots = new Map(), parameters = new Set();
  let current = null, held = false, elapsed = 0, duration = 0, fade = 0;

  function start(motion, opening) {
    queue.stopAll();
    queue.takeEnds();
    for (const slot of slots.values()) {
      slot.from = slot.last;
      slot.active = false;
    }
    held = false;
    elapsed = 0;
    duration = motion?.duration || 0;
    fade = motion ? Math.min(0.15, duration / 3) : 0.15;
    if (!motion) return;
    for (const id of motion.targets) {
      let slot = slots.get(id);
      if (!slot) {
        const i = values.index(id);
        const array = i < 0 ? values.partOpacities : values.values;
        const index = i < 0 ? values.partIndex(id) : i;
        if (index < 0) continue;
        slot = { array, index, from: array[index] };
        slots.set(id, slot);
        if (i >= 0) parameters.add(id);
      }
      slot.active = true;
    }
    // Fade the entire layer once, including PartOpacity and interrupted poses.
    // Force is needed because stopAll() retains the previous priority.
    queue.start(motion, { priority: 3, hold: opening, loop: false, fadeIn: 0, fadeOut: 0 });
  }

  return {
    wanted: null,
    parameters,
    step(dt, exclusive = false) {
      const next = this.wanted;
      this.wanted = null;
      if (next !== current || (exclusive && !queue.empty)) {
        // A return clip starts fully posed. Cancelling a partial opening must
        // instead fade from its *current* pose, without jumping to that frame.
        const motion = next ? next.open : !exclusive && held && current?.close;
        start(motion, Boolean(next?.pair));
        current = next;
        dt = 0;
      }
      if (held) {
        for (const slot of slots.values()) slot.array[slot.index] = slot.last;
        return;
      }
      if (queue.empty && !slots.size) return;
      elapsed += dt;
      const playing = !queue.empty;
      for (const slot of slots.values()) slot.base = slot.array[slot.index];
      if (playing) {
        queue.advance(dt, values);
        if (queue.takeEnds().length && current?.pair) held = true;
      }
      const weight = Math.min(1, elapsed / fade);
      const mix = weight * weight * (3 - 2 * weight);
      const out = playing && !current?.pair
        ? queue.empty ? 0 : Math.max(0, Math.min(1, (duration - elapsed) / fade))
        : 1;
      for (const [id, slot] of slots) {
        // Mochi2D writes PartOpacity to the free value with that ID.
        const sample = slot.active && slot.array === values.partOpacities
          ? values.get(id) : slot.array[slot.index];
        const target = out === 1 ? sample : slot.base + (sample - slot.base) * out;
        slot.last = slot.array[slot.index] = mix === 1 ? target : slot.from + (target - slot.from) * mix;
        if (!slot.active && mix === 1) {
          slots.delete(id);
          parameters.delete(id);
        }
      }
      if (playing && queue.empty) {
        slots.clear();
        parameters.clear();
        const done = current?.seq;
        current = null;
        return done;
      }
    },
  };
}

// Test the current pose only on clicks. A mesh may include transparent padding,
// but checking its triangles avoids both a GPU readback and a CPU texture copy.
function meshContainsPoint(v, indices, x, y) {
  let left = Infinity, right = -Infinity, bottom = Infinity, top = -Infinity;
  for (let i = 0; i < v.length; i += 2) {
    left = Math.min(left, v[i]);
    right = Math.max(right, v[i]);
    bottom = Math.min(bottom, v[i + 1]);
    top = Math.max(top, v[i + 1]);
  }
  if (x < left || x > right || y < bottom || y > top) return false;
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i] * 2, b = indices[i + 1] * 2, c = indices[i + 2] * 2;
    const ax = v[a] - x, ay = v[a + 1] - y;
    const bx = v[b] - x, by = v[b + 1] - y;
    const cx = v[c] - x, cy = v[c + 1] - y;
    const ab = ax * by - bx * ay, bc = bx * cy - cx * by, ca = cx * ay - ax * cy;
    // Accept either winding and points on the edge, excluding collapsed faces.
    if (ab + bc + ca !== 0 &&
        ((ab >= 0 && bc >= 0 && ca >= 0) || (ab <= 0 && bc <= 0 && ca <= 0))) return true;
  }
  return false;
}

// The offline build prepends the standalone MIT runtime to this Worker only.
function createMochiEngine({ canvas, gl, mobile, info }, bytes, runtime = Mochi2D) {
  const model = runtime.loadMoc(bytes);
  const instance = new runtime.ModelInstance(model);
  const values = new runtime.AnimationValues(model);
  // The atlas can grow to 4096 even when the fallback mask is smaller.
  // Skip the empty atlas, and use per-drawable masks on smaller WebGL2 devices.
  const limit = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), gl.getParameter(gl.MAX_RENDERBUFFER_SIZE));
  const useAtlas = limit >= 4096 && model.meshes.masks.some(mask => mask.length);
  const gestures = new Map(), tracks = new Map();
  const restParts = values.partOpacities.slice();
  const textures = [];
  const frame = { framing: {}, target: null };
  let idle, single, activeClip, lastSeq, renderer;

  return {
    parameters: model.parameters,
    get clipParameters() {
      return single?.parameters.size ? single.parameters : null;
    },
    vertices: instance.drawableVertices,
    opacities: instance.drawableOpacity,
    get: i => values.values[i],
    set: (i, value) => values.setAt(i, value),
    prepare(assets, rig) {
      values.save(); // Includes the stage's initial open eyes.
      const groups = { eyeBlink: rig.eyes.map(p => p.id), lipSync: [rig.mouth.id] };
      // Keep the breathing/idle layer independent of one-shot gestures.
      if (info.idleMotion != null) {
        idle = new runtime.MotionQueue(groups);
        idle.start(runtime.parseMotion(new Uint8Array(assets[info.idleMotion])), {
          priority: 1, loop: true, loopFadeIn: false, fadeIn: 0.4, fadeOut: 0.4,
        });
      }
      const clips = new Map();
      function parse(id) {
        if (id == null || clips.has(id)) return clips.get(id);
        let motion;
        try {
          motion = runtime.parseMotion(new Uint8Array(assets[id]));
        } catch {
          return; // An invalid optional gesture must not disable the avatar.
        }
        if (!(motion.duration > 0 && Number.isFinite(motion.duration)) || !motion.curves.length) return;
        const targets = new Set();
        for (const c of motion.curves) {
          if (c.target === "Model") {
            if (c.id === "EyeBlink") for (const p of groups.eyeBlink) targets.add(p);
            if (c.id === "LipSync") for (const p of groups.lipSync) targets.add(p);
          } else targets.add(c.id);
          c.fadeIn = c.fadeOut = undefined;
        }
        motion.targets = targets;
        clips.set(id, motion);
        return motion;
      }
      single = gestureTrack(runtime, groups, values);
      const groupById = new Map(info.gestureMeta?.map(g => [g.id, g.group]));
      for (const [name, ids] of Object.entries(info.gestures)) {
        const open = parse(ids[0]);
        if (!open) continue;
        const pair = ids.length > 1;
        const group = groupById.get(name) || "hand";
        if (pair && !tracks.has(group)) tracks.set(group, gestureTrack(runtime, groups, values));
        gestures.set(name, { open, close: parse(ids[1]), pair, track: tracks.get(group) });
      }
      if (info.physics != null) {
        const file = runtime.parsePhysics(new Uint8Array(assets[info.physics]));
        const physics = new runtime.PhysicsRig(file, values);
        this.physics = dt => physics.frame(dt);
      }
    },
    advance(dt, reduced, poses = [], clip = null) {
      values.restore();
      values.partOpacities.set(restParts);
      if (idle && !reduced) idle.advance(dt, values);
      let failed;
      if (clip) {
        if (clip.seq !== lastSeq) {
          lastSeq = clip.seq;
          const gesture = gestures.get(clip.name);
          if (!gesture || gesture.pair) {
            activeClip = null;
            failed = clip.seq;
          } else activeClip = { open: gesture.open, seq: clip.seq };
        }
      } else {
        activeClip = null;
        for (const name of poses) {
          const gesture = gestures.get(name);
          if (gesture?.pair) gesture.track.wanted = gesture;
        }
      }
      for (const track of tracks.values()) track.step(dt, Boolean(clip));
      single.wanted = activeClip;
      const done = single.step(dt);
      if (done !== undefined) activeClip = null;
      return done ?? failed;
    },
    update() {
      instance.parameterValues.set(values.values);
      instance.partOpacities.set(values.partOpacities);
      instance.evaluate();
    },
    camera({ x, y, size }) {
      frame.framing = {
        width: canvas.width, height: canvas.height,
        centerX: x, centerY: y, k: canvas.height / size,
      };
    },
    hitTest(nx, ny) {
      const { width, height, centerX, centerY, k } = frame.framing;
      if (!(k > 0 && Math.abs(nx) <= 1 && Math.abs(ny) <= 1)) return false;
      const x = centerX + nx * width / (2 * k);
      const y = centerY + ny * height / (2 * k);
      const { drawableVertices, drawableVisible, drawableOpacity } = instance;
      for (let i = 0; i < drawableVertices.length; i++) {
        // Inactive meshes can retain opacity from their last visible frame.
        if (!drawableVisible[i] || drawableOpacity[i] < 0.05) continue;
        if (meshContainsPoint(drawableVertices[i], model.meshes.triangles[i], x, y)) return true;
      }
      return false;
    },
    bindTexture(index, texture, width, height) {
      textures[index] = { texture, width, height, alpha: "premultiplied", premultiplied: true, bytes: width * height * 4 };
    },
    draw() {
      renderer ??= new runtime.ModelRenderer(gl, model, textures, {
        masks: useAtlas ? "atlas" : "per-drawable",
        maskMeshes: "all",
        maskSize: Math.min(limit, mobile ? 512 : 2048),
      });
      renderer.update(instance);
      renderer.draw(frame);
    },
  };
}

export { createMochiEngine };
