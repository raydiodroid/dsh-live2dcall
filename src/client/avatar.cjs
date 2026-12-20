"use strict";
const React = require("react");
const h = React.createElement;
const { host } = require("./api.cjs");
const { bindAvatarInput, boundCamera } = require("./avatar-input.cjs");

const { createAvatarState } = require("./avatar-state.cjs");

const INTERACTION_MS = 5000;
function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function avatarSyncPlan(now, active, sampleAt, fps, mobile, gazeUntil, lastInteraction) {
  const idleAt = lastInteraction + INTERACTION_MS;
  const recentlyTouched = now < idleAt;
  const activeFps = mobile ? Math.min(fps, 30) : fps;
  // Infinity leaves the main thread asleep until an external event.
  const nextAt = Math.min(
    sampleAt,
    now < gazeUntil ? gazeUntil : Infinity,
    !active && recentlyTouched ? idleAt : Infinity,
  );
  return {
    nextAt,
    fps: active || recentlyTouched ? activeFps : Math.min(fps, 20),
  };
}

// The worker animates the last snapshot autonomously. Camera, pointer, expression
// lists and commands are replaced, never mutated, when their values change.
function sameAvatarSync(last, next) {
  if (!last?.active || next.reattach || last.fps !== next.fps || last.reduced !== next.reduced ||
      last.insetTop !== next.insetTop || last.insetBottom !== next.insetBottom ||
      last.w !== next.w || last.h !== next.h || last.camera !== next.camera || last.pointer !== next.pointer)
    return false;
  for (const key in next.state) {
    if (last.state[key] !== next.state[key]) return false;
  }
  return true;
}

function createAvatarRuntime(phone) {
  const isMobile =
    typeof navigator !== "undefined" &&
    (/iPhone|iPad|iPod|Android/i.test(navigator.userAgent || "") ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));
  let insetTop = 0, insetBottom = 0;
  let modelAspect = 0;
  let pickEpoch = 0, lastBlank = null, callEpoch = 0;
  function cancelPick() {
    pickEpoch++;
    lastBlank = null;
  }
  const model = createAvatarState({
    isMobile, report: snapshot => phone.reportAvatarState?.(snapshot),
    sync: pushSync, interact: syncInteraction, cancelPick,
  });
  const { setState, flushCamera } = model;
  const { getState, getCamera } = model.controls;

  let containerEl = null;
  let parkingEl = null;
  const containers = new Map();
  let pendingReattach = false;
  let canvas = null;
  let worker = null;
  let url = null;
  let abort = null;
  let info = null;
  let loaded = false;
  let opening = false;
  let disposed = false;
  let contextLost = false;
  let hostPaused = false;
  let restoreTimer = 0;
  let syncTimer = 0;
  let nextSyncAt = Infinity;
  let nextVoiceAt = -Infinity;
  let previousVoice = null;
  let lastSync = null;
  let nextPointerAt = -Infinity;
  let pointerBox = null;
  let boxExpires = -Infinity;
  let pointer = null;
  let gazeUntil = -Infinity;
  let lastInteraction = -Infinity;
  let lastPhonePhase = phone.snapshot?.()?.phase || "idle";
  const tapTimes = [];

  const parkCanvas = () => {
    if (!canvas || typeof document === "undefined" || !document.body) return;
    if (!parkingEl || !parkingEl.isConnected) {
      parkingEl = document.createElement("div");
      parkingEl.setAttribute("aria-hidden", "true");
      Object.assign(parkingEl.style, {
        position: "fixed",
        left: "-9999px",
        top: "-9999px",
        width: "1px",
        height: "1px",
        overflow: "hidden",
        visibility: "hidden",
        pointerEvents: "none",
      });
      document.body.append(parkingEl);
    }
    if (canvas.parentElement !== parkingEl) {
      parkingEl.append(canvas);
    }
  };

  const invalidatePointerBox = () => { pointerBox = null; };
  const clearPointer = () => {
    invalidatePointerBox();
    pointer = null;
    gazeUntil = -Infinity;
  };

  const syncContainer = (entry) => {
    if (disposed) return;
    invalidatePointerBox();
    const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
    const ratio = Math.min(dpr, 2);
    let activeEl = null;
    for (const [el, layout] of containers) {
      const width = el.isConnected ? el.clientWidth : 0;
      const height = el.isConnected ? el.clientHeight : 0;
      const observed = el === entry?.target ? entry : null;
      const box = observed?.devicePixelContentBoxSize;
      const pixels = box?.[0] || box;
      if (pixels?.inlineSize && pixels.blockSize) {
        const scale = ratio / dpr;
        layout.pixelWidth = Math.round(pixels.inlineSize * scale);
        layout.pixelHeight = Math.round(pixels.blockSize * scale);
      } else if (observed || width !== layout.width || height !== layout.height || dpr !== layout.dpr) {
        layout.pixelWidth = Math.round((observed?.contentRect?.width ?? width) * ratio);
        layout.pixelHeight = Math.round((observed?.contentRect?.height ?? height) * ratio);
      }
      layout.aspect = layout.pixelHeight ? layout.pixelWidth / layout.pixelHeight : 0;
      layout.modelAspect = modelAspect;
      layout.width = width;
      layout.height = height;
      layout.dpr = dpr;
      layout.insetTop = insetTop;
      layout.insetBottom = insetBottom;
      if (width && height) activeEl = el;
    }
    if (activeEl) {
      const switched = containerEl !== activeEl || (canvas && canvas.parentElement !== activeEl);
      if (switched) {
        clearPointer();
        cancelPick();
      }
      if (!isMobile && modelAspect)
        model.moveCamera(boundCamera(getCamera(), containers.get(activeEl)), false);
      containerEl = activeEl;
      if (canvas && canvas.parentElement !== activeEl) {
        activeEl.append(canvas);
        pendingReattach = true;
      } else if (switched) {
        pendingReattach = true;
      }
      if (!loaded && !opening && getState().phase !== "error" && getState().phase !== "disabled") {
        void ensureStarted();
      } else {
        pushSync();
      }
    } else {
      containerEl = null;
      if (canvas) parkCanvas();
      pushSync();
    }
  };

  const isVisible = () =>
    !disposed &&
    !contextLost &&
    !hostPaused &&
    loaded &&
    !!containerEl &&
    containerEl.isConnected &&
    typeof document !== "undefined" &&
    !document.hidden;

  const motionQuery = typeof window !== "undefined"
    ? window.matchMedia?.("(prefers-reduced-motion: reduce)")
    : null;
  let reduced = !!motionQuery?.matches;

  function wakeAt(at, now) {
    // Moving a deadline later can reuse the pending wakeup. It will check the
    // current deadlines before sending anything, even during a long hover.
    if (at === nextSyncAt || (at !== Infinity && nextSyncAt < at)) return;
    clearTimeout(syncTimer);
    nextSyncAt = at;
    if (at !== Infinity) {
      syncTimer = setTimeout(() => {
        nextSyncAt = Infinity;
        pushSync();
      }, Math.ceil(at - now));
    }
  }

  function pushSync(now = typeof performance !== "undefined" ? performance.now() : Date.now()) {
    if (!isVisible() || !worker || !info) {
      clearPointer();
      wakeAt(Infinity, now);
      if (worker && loaded && !contextLost && lastSync?.active !== false) {
        lastSync = { type: "sync", active: false };
        worker.postMessage(lastSync);
      }
      return;
    }
    const sample = now >= nextVoiceAt;
    const baseState = phone.avatarState({ sample, previous: previousVoice });
    const metering = baseState.playing || baseState.listening;
    if (sample && metering) nextVoiceAt = now + 32;
    previousVoice = baseState;
    const state = getState();
    const motions = model.motions();
    if (state.gazeMode !== "follow" || now >= gazeUntil) clearPointer();
    // Thinking keeps the animation active. Playback and mic transitions wake
    // us through phone.subscribe, so only live audio needs periodic samples.
    const plan = avatarSyncPlan(
      now, metering || baseState.thinking || motions.manualGesture?.kind === "clip", metering ? nextVoiceAt : Infinity,
      info.style?.fps || 30, isMobile, gazeUntil, lastInteraction,
    );
    wakeAt(plan.nextAt, now);
    const { pixelWidth, pixelHeight, insetTop, insetBottom } = containers.get(containerEl);
    const sync = {
      type: "sync",
      active: true,
      reattach: pendingReattach,
      fps: plan.fps,
      state: {
        ...baseState,
        callEpoch,
        activeExpressions: state.activeExpressions,
        autoExp: state.autoExp,
        gazeMode: state.gazeMode,
        vigor: state.vigor,
        ...motions,
      },
      camera: getCamera(),
      pointer,
      reduced,
      w: pixelWidth,
      h: pixelHeight,
      insetTop,
      insetBottom,
    };
    if (sameAvatarSync(lastSync, sync)) return;
    pendingReattach = false;
    lastSync = sync;
    nextPointerAt = now + 1000 / plan.fps;
    worker.postMessage(sync);
  }

  function syncInteraction(now = performance.now()) {
    lastInteraction = now;
    pushSync(now);
  }

  function extendInteraction(now) {
    const wasIdle = now >= lastInteraction + INTERACTION_MS;
    lastInteraction = now;
    if (wasIdle) pushSync(now);
  }

  function updatePointer(x, y, now) {
    if (getState().gazeMode !== "follow") return false;
    gazeUntil = now + (info?.style?.gazeHoldMs || 1400);
    x = clamp(x, -1, 1);
    y = clamp(y, -1, 1);
    if (pointer?.x === x && pointer.y === y) return false;
    pointer = { x, y };
    return true;
  }

  const teardownWorker = () => {
    wakeAt(Infinity);
    if (restoreTimer) {
      clearTimeout(restoreTimer);
      restoreTimer = 0;
    }
    contextLost = false;
    modelAspect = 0;
    cancelPick();
    lastSync = null;
    clearPointer();
    abort?.abort();
    abort = null;
    worker?.terminate();
    worker = null;
    if (url && typeof URL !== "undefined") URL.revokeObjectURL(url);
    url = null;
    canvas?.remove();
    canvas = null;
    loaded = false;
    opening = false;
  };

  const fail = (err) => {
    if (disposed) return;
    teardownWorker();
    setState({
      phase: "error",
      message: err?.message || "形象暂时不可用",
    });
  };

  async function ensureStarted() {
    if (disposed || opening || loaded) return;
    if (typeof document === "undefined" || typeof Worker === "undefined") {
      setState({ phase: "disabled", message: "" });
      return;
    }
    opening = true;
    abort = new AbortController();
    const { signal } = abort;
    setState({ phase: "loading", message: "" });
    try {
      const manifest = await (await host("avatar", { signal })).json();
      if (signal.aborted) return;
      if (manifest?.runtime !== "mochi2d")
        throw new Error("形象服务与 Mochi2D 客户端版本不兼容，请刷新页面或重启 DSH");
      info = manifest;
      if (!info.enabled) {
        opening = false;
        setState({ phase: "disabled", message: "" });
        return;
      }
      canvas = document.createElement("canvas");
      if (typeof canvas.transferControlToOffscreen !== "function")
        throw new Error("此窗口不支持形象渲染");
      canvas.setAttribute("aria-label", "实时通话形象");
      canvas.setAttribute("role", "img");
      Object.assign(canvas.style, {
        display: "block",
        width: "100%",
        height: "100%",
        touchAction: "none",
      });
      const read = async (id) =>
        (
          await host(
            "avatar/file?" +
              new URLSearchParams({ id: String(id), revision: manifest.revision }),
            { signal },
          )
        ).arrayBuffer();
      const script = await read("worker");
      const assets = [];
      let index = 0;
      async function take() {
        while (!signal.aborted && index < manifest.count) {
          const id = index++;
          assets[id] = await read(id);
        }
      }
      await Promise.all([take(), take()]);
      if (signal.aborted) return;
      model.loadCatalog(info);
      syncContainer();
      url = URL.createObjectURL(
        new Blob([script], { type: "application/javascript" }),
      );
      worker = new Worker(url, { name: "dsh-phone-avatar" });
      worker.onerror = () => {
        if (!signal.aborted) fail(new Error("形象渲染线程无法启动"));
      };
      worker.onmessage = ({ data }) => {
        if (signal.aborted) return;
        if (data.type === "pick") {
          if (data.epoch !== pickEpoch || !isVisible()) return;
          const prev = lastBlank;
          lastBlank = null;
          if (data.hit) tapAt(data.nx, data.ny, data.zone);
          else if (prev && data.time - prev.time <= 400 &&
              Math.hypot(data.x - prev.x, data.y - prev.y) <= 6) model.controls.setPreset("reset");
          else lastBlank = data;
          return;
        }
        if (data.type === "motionend") return model.finishMotion(data.seq);
        if (data.type === "error") return fail(new Error(data.message));
        if (data.type === "contextlost") {
          contextLost = true;
          lastSync = null;
          clearPointer();
          wakeAt(Infinity);
          scheduleRestore();
          return;
        }
        if (data.type === "loaded") {
          modelAspect = data.modelAspect || 0;
          loaded = true;
          opening = false;
          contextLost = false;
          syncContainer();
          return;
        }
        if (data.type === "ready") {
          setState({ phase: "ready", message: "" });
        }
      };
      const offscreen = canvas.transferControlToOffscreen();
      // Labels and icons belong to the control panel only.
      const { studio, ...renderInfo } = info;
      worker.postMessage(
        { type: "init", canvas: offscreen, info: renderInfo, assets, mobile: isMobile },
        [offscreen, ...assets],
      );
    } catch (err) {
      if (err?.name === "AbortError" || signal.aborted) return;
      fail(err);
    }
  }

  const onWindowPointerMove = (ev) => {
    if (!isVisible() || (ev.pointerType === "mouse" && (ev.buttons & 4))) return;
    const onCanvas = ev.target === canvas || ev.target === containerEl;
    if (getState().gazeMode !== "follow") {
      if (onCanvas) extendInteraction(performance.now());
      return;
    }
    const now = performance.now();
    // Resize, scroll and reattachment invalidate the box immediately. Limit
    // its lifetime too, for panels translated without a resize or scroll.
    if (!pointerBox || now >= boxExpires) {
      pointerBox = containerEl.getBoundingClientRect();
      boxExpires = now + 200;
    }
    const b = pointerBox;
    if (!b.width || !b.height) return;
    const x = ((ev.clientX - b.left) / b.width) * 2 - 1;
    const y = 1 - ((ev.clientY - b.top) / b.height) * 2;
    const changed = updatePointer(x, y, now);
    if (onCanvas || (Math.abs(x) <= 1 && Math.abs(y) <= 1)) {
      if (changed) syncInteraction(now);
      else extendInteraction(now);
    } else if (changed) {
      // Keep following the cursor outside the panel at the current render
      // rate, without treating unrelated window activity as avatar input.
      if (lastSync?.pointer && now < nextPointerAt) wakeAt(nextPointerAt, now);
      else pushSync(now);
    }
  };

  const onWindowBlur = () => {
    clearPointer();
    pushSync();
  };

  function scheduleRestore() {
    if (disposed || !contextLost || document.hidden || restoreTimer) return;
    restoreTimer = setTimeout(() => {
      restoreTimer = 0;
      if (!disposed && contextLost && !document.hidden) {
        teardownWorker();
        void ensureStarted();
      }
    }, 650);
  }

  const onVisibility = () => {
    if (document.hidden) flushCamera();
    else scheduleRestore();
    syncContainer();
  };

  const onMotionChange = (ev) => {
    reduced = ev.matches;
    pushSync();
  };
  if (motionQuery?.addEventListener) motionQuery.addEventListener("change", onMotionChange);
  else motionQuery?.addListener?.(onMotionChange);
  if (typeof window !== "undefined") {
    window.addEventListener("pointermove", onWindowPointerMove, { capture: true, passive: true });
    window.addEventListener("scroll", invalidatePointerBox, { capture: true, passive: true });
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("pagehide", flushCamera);
    window.addEventListener("resize", syncContainer);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibility);
  }

  const attach = (el) => {
    if (disposed || !el) return;
    if (!containers.has(el)) {
      let observer = null;
      if (typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver(([entry]) => syncContainer(entry));
        try {
          observer.observe(el, { box: "device-pixel-content-box" });
        } catch {
          observer.observe(el);
        }
      }
      containers.set(el, { observer, width: 0, height: 0 });
    }
    syncContainer();
  };

  const detach = (el) => {
    containers.get(el)?.observer?.disconnect();
    containers.delete(el);
    syncContainer();
  };

  // The panel measures its own fixed controls. Insets are fractions of the
  // stage height and never become part of the saved camera transform.
  function setInsets(top, bottom) {
    top = clamp(Number(top) || 0, 0, 1);
    bottom = clamp(Number(bottom) || 0, 0, 1);
    if (insetTop === top && insetBottom === bottom) return;
    insetTop = top;
    insetBottom = bottom;
    syncContainer();
  }

  function tapAt(normX, normY, zone = normY >= 0.15 ? "head" : "body") {
    const now = performance.now();
    updatePointer(normX, normY, now);
    tapTimes.push(now);
    while (tapTimes.length && now - tapTimes[0] > 1200) tapTimes.shift();
    const burst = tapTimes.length >= 4;
    if (burst) tapTimes.length = 0;
    phone.tapAvatar?.(zone, burst);
    syncInteraction(now);
  }

  function resetCallState() {
    callEpoch++;
    cancelPick();
    tapTimes.length = 0;
    model.resetCallState();
    pushSync();
  }

  const unsubCmd = phone.onAvatarCommand?.(model.controls.applyAgentCommand);
  const unsubPhone = phone.subscribe?.(() => {
    const phase = phone.snapshot?.()?.phase || "idle";
    if (phase !== lastPhonePhase) {
      lastPhonePhase = phase;
      if (phase === "active") model.reportHostState();
      else resetCallState();
    }
    pushSync();
  });

  return {
    ...model.controls,
    setInsets,
    getLayout: (el) => containers.get(el),
    attach,
    detach,
    notifyVisibility: syncContainer,
    tapAt,
    resetCallState,
    cancelPick,
    pickAt(nx, ny, x, y) {
      if (!isVisible() || getState().phase !== "ready") return;
      worker.postMessage({ type: "pick", nx, ny, x, y, time: performance.now(), epoch: pickEpoch });
    },
    lookAt: (normX, normY) => {
      const now = performance.now();
      updatePointer(normX, normY, now);
      syncInteraction(now);
    },
    setCamera(patch) {
      const next = boundCamera({ ...getCamera(), ...patch }, isMobile ? null : containers.get(containerEl));
      if (!model.moveCamera(next, true)) extendInteraction(performance.now());
    },
    reload: () => {
      teardownWorker();
      void ensureStarted();
    },
    setHostPaused: (paused) => {
      const next = Boolean(paused);
      if (hostPaused === next) return;
      hostPaused = next;
      if (hostPaused) {
        cancelPick();
        flushCamera();
      }
      pushSync();
    },
    dispose: () => {
      disposed = true;
      model.dispose();
      unsubCmd?.();
      unsubPhone?.();
      for (const { observer } of containers.values()) observer?.disconnect();
      containers.clear();
      containerEl = null;
      parkingEl?.remove();
      parkingEl = null;
      if (motionQuery?.removeEventListener) motionQuery.removeEventListener("change", onMotionChange);
      else motionQuery?.removeListener?.(onMotionChange);
      if (typeof window !== "undefined") {
        window.removeEventListener("pointermove", onWindowPointerMove, true);
        window.removeEventListener("scroll", invalidatePointerBox, true);
        window.removeEventListener("blur", onWindowBlur);
        window.removeEventListener("pagehide", flushCamera);
        window.removeEventListener("resize", syncContainer);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      teardownWorker();
    },
  };
}

function Avatar({ runtime }) {
  const container = React.useRef(null);
  const [grabbing, setGrabbing] = React.useState(false);
  const state = React.useSyncExternalStore(
    runtime.subscribe,
    runtime.getState,
    runtime.getState,
  );

  React.useEffect(() => {
    const el = container.current;
    if (!el) return;
    runtime.attach(el);
    const unbind = bindAvatarInput(el, runtime, setGrabbing);
    return () => {
      unbind();
      runtime.detach(el);
    };
  }, [runtime]);

  const show = state.phase === "ready" || state.phase === "loading";
  return h(
    "figure",
    {
      style: {
        margin: 0,
        position: "relative",
        width: "100%",
        height: "100%",
        touchAction: "none",
        userSelect: "none",
        WebkitUserSelect: "none",
        WebkitTouchCallout: "none",
      },
    },
    h("div", {
      ref: container,
      "data-avatar-state": state.phase,
      style: {
        width: "100%",
        height: show ? "100%" : 0,
        overflow: "hidden",
        cursor: grabbing ? "grabbing" : "default",
        touchAction: "none",
        userSelect: "none",
        WebkitUserSelect: "none",
        WebkitTouchCallout: "none",
      },
    }),
    state.phase === "loading" &&
      h(
        "small",
        {
          className: "dvp-avatar-loading",
          style: {
            position: "absolute",
            bottom: 16,
            left: "50%",
            transform: "translateX(-50%)",
            padding: "5px 12px",
            borderRadius: 999,
            fontSize: 11,
            color: "#e2e8f0",
            border: "1px solid rgba(255, 255, 255, 0.14)",
            pointerEvents: "none",
          },
        },
        "形象加载中…",
      ),
    state.phase === "error" &&
      h(
        "div",
        {
          role: "status",
          style: {
            position: "absolute",
            inset: 0,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 10,
            fontSize: 12,
            opacity: 0.85,
            padding: 16,
            textAlign: "center",
          },
        },
        h("span", null, state.message),
        h(
          "button",
          {
            type: "button",
            className: "dvp-btn dvp-btn-ghost",
            onClick: () => runtime.reload(),
          },
          "重试形象",
        ),
      ),
  );
}

module.exports = { Avatar, createAvatarRuntime };
