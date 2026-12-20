import { FRAMING } from "../host/avatar-contract.mjs";
import { avatarFrame } from "./framing.mjs";
import { Performance, createAvatarContext } from "./performance.mjs";
import { createMochiEngine } from "./mochi.mjs";

// Each Worker owns exactly one engine and one transferred canvas.
function installAvatarWorker() {
  let canvas, gl, info, engine, modelBox, cam = null,
    params, rig, faceParams, physicsFaceValues, director;
  let reduced = false,
    pointer = null,
    last = 0,
    first = true,
    contextLost = false,
    mobile = false,
    syncActive = false,
    latestSync = null,
    loopHandle = null,
    lastLoopDraw = 0;
  const motionEnd = seq => self.postMessage({ type: "motionend", seq });
  function camera(nextCam, insetTop = 0, insetBottom = 0) {
    if (nextCam) {
      cam = {
        framing: Number(nextCam.framing) || info.style.framing || FRAMING.default,
        offsetX: Number(nextCam.offsetX) || 0,
        offsetY: Number(nextCam.offsetY) || 0,
      };
    }
    cam.insetTop = insetTop;
    cam.insetBottom = insetBottom;
    const framing = Math.max(FRAMING.min, Math.min(FRAMING.max, cam.framing));
    const { height, left, right, top, bottom } = modelBox;
    const frame = avatarFrame(framing, {
      aspect: Math.max(1, canvas.width) / Math.max(1, canvas.height),
      modelAspect: modelBox.aspect, insetTop, insetBottom,
    });
    const size = height * frame.size;
    // The old half-body head zone spans roughly the top 20% of the model.
    // Move that boundary with the pose's projection instead of the screen.
    cam.headY = 2 * ((0.3 - frame.y) / frame.size - cam.offsetY);
    engine.camera({
      x: (left + right) / 2 - cam.offsetX * size,
      y: (top + bottom) / 2 + frame.y * height + cam.offsetY * size,
      size,
    });
  }

  async function uploadTextures(assets) {
    const maxTexSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    const texCap = mobile ? Math.min(info.style.textureLimit, 2048, maxTexSize) : info.style.textureLimit;
    const anisotropy = gl.getExtension("EXT_texture_filter_anisotropic") ||
      gl.getExtension("WEBKIT_EXT_texture_filter_anisotropic") ||
      gl.getExtension("MOZ_EXT_texture_filter_anisotropic");
    const maxAnisotropy = anisotropy &&
      Math.min(mobile ? 4 : 8, gl.getParameter(anisotropy.MAX_TEXTURE_MAX_ANISOTROPY_EXT));
    for (const [index, id] of info.textures.entries()) {
      const raw = assets[id],
        dv = new DataView(raw);
      const w = dv.getUint32(16),
        h = dv.getUint32(20),
        scale = mobile
          ? Math.min(1, texCap / Math.max(w, h))
          : Math.min(1, texCap / Math.sqrt(w * h), maxTexSize / Math.max(w, h));
      const width = Math.max(1, Math.round(w * scale));
      const height = Math.max(1, Math.round(h * scale));
      const blob = new Blob([raw], { type: "image/png" });
      let image,
        unpackPremultiply = false;
      try {
        const bmpOpts = { premultiplyAlpha: "premultiply" };
        if (scale < 1) {
          bmpOpts.resizeWidth = width;
          bmpOpts.resizeHeight = height;
          bmpOpts.resizeQuality = "high";
        }
        image = await createImageBitmap(blob, bmpOpts);
      } catch {
        image = await createImageBitmap(blob);
        unpackPremultiply = true;
      }
      try {
        if (contextLost || gl.isContextLost()) return false;
        // Some decoders reject or ignore resize options. Bound their uploads too.
        if (image.width !== width || image.height !== height) {
          const surface = new OffscreenCanvas(width, height);
          const ctx = surface.getContext("2d");
          ctx.imageSmoothingQuality = "high";
          ctx.drawImage(image, 0, 0, width, height);
          image.close();
          image = surface.transferToImageBitmap();
        }
        const tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, unpackPremultiply);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
        if (unpackPremultiply)
          gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        gl.hint?.(gl.GENERATE_MIPMAP_HINT, gl.NICEST);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        if (anisotropy)
          gl.texParameterf(gl.TEXTURE_2D, anisotropy.TEXTURE_MAX_ANISOTROPY_EXT, maxAnisotropy);
        const error = gl.getError();
        if (error === gl.CONTEXT_LOST_WEBGL || gl.isContextLost()) return false;
        if (error !== gl.NO_ERROR) throw Error("纹理加载失败");
        engine.bindTexture(index, tex, width, height);
      } finally {
        image.close();
      }
    }
    return !contextLost && !gl.isContextLost();
  }
  async function setup(data) {
    ({ canvas, info } = data);
    mobile = Boolean(data.mobile);
    const assets = data.assets;
    try {
      gl = createAvatarContext(canvas, mobile);
      canvas.addEventListener("webglcontextlost", () => {
        contextLost = true;
        stopLoop();
        self.postMessage({ type: "contextlost", fatal: true });
      });
      engine = createMochiEngine({ canvas, gl, mobile, info }, assets[info.moc]);
      const { ids, min, max, defaults } = engine.parameters;
      params = new Map(ids.map((id, i) => [
        id, { id, i, min: min[i], max: max[i], base: defaults[i] },
      ]));
      const a = info.axes;
      rig = Object.fromEntries(
        Object.entries(a).map(([k, v]) => [
          k,
          k === "eyes"
            ? (Array.isArray(v) ? v : [])
                .map((id) => params.get(id))
                .filter(Boolean)
            : params.get(v),
        ]),
      );
      if (!rig.mouth) throw Error("找不到嘴型参数，请检查 bindings.mouth");
      if (!rig.mouthPucker && a.mouthPucker === "MouthPuckerWiden")
        rig.mouthPucker = params.get("MouthPucker");
      rig.eyes = [...new Set(rig.eyes)].filter(p => p !== rig.mouth);
      for (const eye of rig.eyes) {
        // Start default-closed rigs with open eyes. Motions and expressions can
        // then close them fully and fade out against a stable resting pose.
        if (eye.base === eye.min && engine.get(eye.i) === eye.min)
          engine.set(eye.i, eye.max);
      }
      const assigned = new Set([rig.mouth, ...rig.eyes]);
      for (const key of ["smile", "jawOpen", "mouthFunnel", "mouthPucker", "mouthSmileL", "mouthSmileR"]) {
        const p = rig[key];
        if (!p) continue;
        if (assigned.has(p)) rig[key] = undefined;
        else assigned.add(p);
      }
      faceParams = [...assigned];
      physicsFaceValues = new Float32Array(faceParams.length);
      engine.prepare(assets, rig);
      director = new Performance(info.style, Math.random, info.expressions, motionEnd, info.reactions, info.autoGestures);
      engine.update();
      const { vertices, opacities } = engine;
      let left = Infinity,
        right = -Infinity,
        top = -Infinity,
        bottom = Infinity;
      for (let i = 0; i < vertices.length; i++) {
        if (opacities[i] < 0.05) continue;
        const v = vertices[i];
        for (let k = 0; k < v.length; k += 2) {
          left = Math.min(left, v[k]);
          right = Math.max(right, v[k]);
          top = Math.max(top, v[k + 1]);
          bottom = Math.min(bottom, v[k + 1]);
        }
      }
      const height = top - bottom;
      modelBox = { left, right, top, bottom, height, aspect: (right - left) / height };
      if (!(height > 0 && Number.isFinite(height))) throw Error("模型没有可见的网格");
      camera({ framing: info.style.framing, offsetX: 0, offsetY: 0 });
      return await uploadTextures(assets);
    } finally {
      assets.length = 0;
      data.assets = null;
    }
  }
  function write(p, x, bipolar) {
    if (!p) return;
    const value = bipolar
      ? p.base + x * (x < 0 ? p.base - p.min : p.max - p.base)
      : p.min + x * (p.max - p.min);
    // Retain authored movement underneath gaze and procedural offsets.
    const offset = engine.clipParameters?.has(p.id) ? engine.get(p.i) - p.base : 0;
    engine.set(p.i, value + offset);
  }
  function addFace(p, delta) {
    if (!p || !delta) return;
    const range = (delta < 0 ? p.base - p.min : p.max - p.base) || p.max - p.min;
    const value = engine.get(p.i) + range * delta;
    engine.set(p.i, Math.max(p.min, Math.min(value, p.max)));
  }
  // A full-body motion may turn on an eye effect that would hide a selected
  // expression. Only suppress conflicting binary switches.
  function maskClipEffects(channels) {
    for (const exp of director.expDefs.values()) {
      if (director.targets.has(exp.id) || !director.conflictsWithSelection(exp)) continue;
      for (const entry of exp.params) {
        if (entry.blend !== "Add" || entry.value !== 1 || !channels.has(entry.id)) continue;
        const p = params.get(entry.id);
        if (p?.base === 0 && p.min === 0 && p.max === 1) engine.set(p.i, 0);
      }
    }
  }
  function mixFace(a) {
    // Expression-owned smile parameters already carry the model author's pose.
    // Speech offsets vanish at silence. Demeanor only drives unclaimed smiles.
    if (rig.smile && !a.expParams[rig.smile.id] && !engine.clipParameters?.has(rig.smile.id))
      addFace(rig.smile, a.smile);
    addFace(rig.smile, a.mouthForm);
    for (const key of ["mouthSmileL", "mouthSmileR"]) {
      const p = rig[key];
      if (p && !a.expParams[p.id]) addFace(p, a.restingMouthSmile);
      addFace(p, a[key]);
    }
    addFace(rig.mouthFunnel, a.mouthFunnel);
    addFace(rig.mouthPucker, a.mouthPucker);
    for (const key of ["mouth", "jawOpen"]) {
      const p = rig[key];
      if (!p) continue;
      if (a.expParams[p.id]) addFace(p, a[key]);
      else if (!engine.clipParameters?.has(p.id) || a.speaking)
        engine.set(p.i, p.min + a[key] * (p.max - p.min));
    }
    for (const p of rig.eyes) {
      const open = engine.get(p.i);
      engine.set(p.i, p.min + a.eye * (open - p.min));
    }
  }
  function evaluatePhysics(dt) {
    // The blended face can drive physics. Protect these same channels when a
    // model also lists them as physics outputs.
    for (let i = 0; i < faceParams.length; i++)
      physicsFaceValues[i] = engine.get(faceParams[i].i);
    engine.physics(dt);
    for (let i = 0; i < faceParams.length; i++)
      engine.set(faceParams[i].i, physicsFaceValues[i]);
  }
  function applyViewportAndCamera(data, reattach = false) {
    pointer = data.pointer;
    reduced = data.reduced;
    const sizeChanged =
      data.w > 0 &&
      data.h > 0 &&
      (reattach || canvas.width !== data.w || canvas.height !== data.h);
    const camIn = data.camera;
    const camChanged =
      camIn &&
      (!cam ||
        camIn.framing !== cam.framing ||
        camIn.offsetX !== cam.offsetX ||
        camIn.offsetY !== cam.offsetY);
    const controlsChanged = (data.insetTop ?? 0) !== cam.insetTop ||
      (data.insetBottom ?? 0) !== cam.insetBottom;
    if (sizeChanged || camChanged || controlsChanged) {
      if (sizeChanged) {
        canvas.width = data.w;
        canvas.height = data.h;
      }
      camera(camIn, data.insetTop, data.insetBottom);
    }
  }
  function stopLoop() {
    if (loopHandle === null) return;
    if (typeof self.requestAnimationFrame === "function") self.cancelAnimationFrame(loopHandle);
    else clearTimeout(loopHandle);
    loopHandle = null;
  }
  function frameInterval() {
    const fps = Number(latestSync.fps) || info.style?.fps || 30;
    return 1000 / Math.max(10, Math.min(60, fps));
  }
  function stepLoop(now) {
    loopHandle = null;
    if (!syncActive || !engine || !latestSync || contextLost || gl.isContextLost()) {
      return;
    }
    try {
      // A refresh just before the nominal deadline still belongs to this frame.
      if (first || now - lastLoopDraw >= frameInterval() - 2) {
        lastLoopDraw = now;
        applyViewportAndCamera(latestSync);
        frame(latestSync, true);
      }
      startLoop();
    } catch (err) {
      stopLoop();
      if (gl.isContextLost()) return;
      self.postMessage({
        type: "error",
        message:
          (err && err.message) ||
          "形象渲染失败，请检查模型、渲染环境和参数映射",
      });
    }
  }
  function startLoop() {
    if (loopHandle !== null || !syncActive || !engine || !latestSync || contextLost) return;
    if (typeof self.requestAnimationFrame === "function") {
      loopHandle = self.requestAnimationFrame(stepLoop);
    } else {
      // Older workers need their own clock for idle animation between UI events.
      const delay = first ? 0 : Math.max(0, lastLoopDraw + frameInterval() - performance.now());
      loopHandle = setTimeout(() => stepLoop(performance.now()), Math.ceil(delay));
    }
  }
  function frame(data, autonomous = false) {
    const now = performance.now(),
      dt = last ? Math.min(0.09, (now - last) / 1000) : 1 / 30;
    last = now;
    const a = director.step(dt, data.state, pointer, reduced);
    const finished = engine.advance(dt, reduced, a.poses, a.clip);
    if (finished !== undefined) motionEnd(finished);
    if (engine.clipParameters && director.targets.size) maskClipEffects(engine.clipParameters);
    for (const k of [
      "gazeX",
      "gazeY",
      "headX",
      "headY",
      "headZ",
    ])
      write(rig[k], a[k], true);
    if (rig.posX || rig.posY || rig.posZ) {
      write(rig.posX, a.posX, true);
      write(rig.posY, a.posY, true);
      write(rig.posZ, a.posZ, true);
      write(rig.lean, a.lean, true);
    } else {
      write(rig.bodyX, a.bodyX, true);
      write(rig.bodyY, a.bodyY, true);
      write(rig.bodyZ, a.bodyZ, true);
    }
    write(rig.browL, a.brow, true);
    write(rig.browR, a.brow, true);
    write(rig.browInner, a.browInner, false);
    write(rig.breath, a.breath, false);
    write(rig.eyeSmile, a.eyeSmile, false);
    write(rig.squintL, a.squint, false);
    write(rig.squintR, a.squint, false);
    if (!info.expressions?.length) {
      write(rig.expLoading, a.expLoading, false);
      write(rig.expBlush, a.expBlush, false);
      write(rig.expSweat, a.expSweat, false);
    }
    for (const [id, entry] of Object.entries(a.expParams || {})) {
      const p = params.get(id);
      if (!p) continue;
      let v = (engine.get(p.i) + entry.add) * entry.multiply;
      if (entry.weight > 0)
        v += (entry.overwrite / entry.weight - v) * Math.min(1, entry.weight);
      engine.set(p.i, Math.max(p.min, Math.min(p.max, v)));
    }
    mixFace(a);
    if (engine.physics) evaluatePhysics(dt);
    engine.update();
    engine.draw();
    if (first) {
      // The loss event can be queued behind this draw. Let it drive recovery.
      const error = gl.getError();
      if (error === gl.CONTEXT_LOST_WEBGL || gl.isContextLost()) return;
      if (error !== gl.NO_ERROR) throw Error("形象首帧渲染失败");
      self.postMessage({ type: "ready", mouth: a.mouth });
    } else if (!autonomous) {
      self.postMessage({ type: "drawn", mouth: a.mouth });
    }
    first = false;
  }
  self.onmessage = async ({ data }) => {
    try {
      if (data.type === "init") {
        if (await setup(data)) self.postMessage({ type: "loaded", modelAspect: modelBox.aspect });
      } else if (data.type === "pick" && engine && !first && !contextLost) {
        // Test against the last displayed pose, without forcing a redraw.
        const hit = engine.hitTest(data.nx, data.ny);
        self.postMessage({ ...data, hit, zone: data.ny >= cam.headY ? "head" : "body" });
      } else if (data.type === "sync" && engine) {
        if (data.active === false) {
          syncActive = false;
          stopLoop();
          return;
        }
        syncActive = true;
        latestSync = data;
        if (contextLost || gl.isContextLost()) return;
        if (data.reattach && data.w > 0 && data.h > 0) {
          // Re-commit OffscreenCanvas compositor surface after DOM reparenting.
          applyViewportAndCamera(data, true);
          lastLoopDraw = performance.now();
          frame(data, true);
        }
        startLoop();
      } else if (data.type === "frame" && engine) {
        // Deterministic single-frame test entry. Live calls use sync and the worker loop.
        if (contextLost || gl.isContextLost()) {
          self.postMessage({ type: "skipped" });
          return;
        }
        applyViewportAndCamera(data);
        frame(data, false);
      }
    } catch (err) {
      if (gl?.isContextLost()) return;
      self.postMessage({
        type: "error",
        message:
          (err && err.message) ||
          "形象渲染失败，请检查模型、渲染环境和参数映射",
      });
    }
  };
}

installAvatarWorker();
