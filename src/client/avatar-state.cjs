"use strict";
const { storageGet, storageSet } = require("./platform.cjs");
const {
  FRAMING, PROCEDURAL_ACTIONS, GAZE_MODES, VIGOR_PRESETS,
  expressionsConflict, normalizeGestures,
} = require("../host/avatar-contract.mjs");

const PREF_KEY = "dvp:avatar:prefs:v1";
const inputModes = Object.freeze({ auto: "自动", mouse: "鼠标", trackpad: "触控板" });
const isInputMode = mode => typeof mode === "string" && Object.hasOwn(inputModes, mode);
const actionGroups = new Map(PROCEDURAL_ACTIONS.map(a => [a.id, a.group]));

const loadPrefs = () => storageGet(PREF_KEY, JSON.parse);
const savePrefs = prefs => storageSet(PREF_KEY, prefs, JSON.stringify);

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

// The runtime supplies invalidation and reporting. Editing preferences and
// handling short-lived commands require neither a mounted panel nor a canvas.
function createAvatarState({ isMobile, report, sync, interact, cancelPick }) {
  const prefs = loadPrefs() || {};
  const listeners = new Set();
  let disposed = false;
  let expById = new Map();
  let motionSeq = 0;
  let poses = [], manualGesture = null, actions = [];
  const pulseTimers = new Map();
  // Only the preset is rendered by React. Pointer gestures and the worker
  // must see the latest transform without rerendering the panel on every move.
  let camera = prefs.camera || { framing: FRAMING.default, offsetX: 0, offsetY: 0 };
  let cameraSave = null;
  let state = {
    phase: "loading",
    message: "",
    expressions: [],
    gestures: [],
    gestureMeta: [],
    activeGestures: [],
    activeActions: [],
    activeExpressions: Array.isArray(prefs.outfits) ? prefs.outfits : [],
    autoExp: prefs.autoExp !== false,
    gazeMode: GAZE_MODES.includes(prefs.gazeMode)
      ? prefs.gazeMode
      : "follow",
    vigor: VIGOR_PRESETS.includes(prefs.vigor)
      ? prefs.vigor
      : "normal",
    cameraPreset: "custom",
    inputMode: isMobile ? null : isInputMode(prefs.inputMode) ? prefs.inputMode : "auto",
    revision: "",
    defaultFraming: FRAMING.default,
  };

  function setState(patch) {
    state = { ...state, ...patch };
    for (const fn of listeners) fn();
  }

  function reportHostState() {
    const expressions = [], outfits = [];
    for (const id of state.activeExpressions) {
      const category = expById.get(id)?.category;
      if (category === "outfit") outfits.push(id);
      if (category === "expression") expressions.push(id);
    }
    report({
      activeExpressions: expressions, activeOutfits: outfits,
      activeGestures: state.activeGestures, activeActions: state.activeActions,
      gazeMode: state.gazeMode, vigor: state.vigor, cameraPreset: state.cameraPreset,
    });
  }

  const clearPulseTimer = (id) => {
    const t = pulseTimers.get(id);
    if (t !== undefined) {
      clearTimeout(t);
      pulseTimers.delete(id);
    }
  };

  const clearAllPulseTimers = () => {
    for (const t of pulseTimers.values()) clearTimeout(t);
    pulseTimers.clear();
  };

  const persist = () => {
    if (cameraSave !== null) clearTimeout(cameraSave);
    cameraSave = null;
    const outfits = state.activeExpressions.filter(
      (id) => expById.get(id)?.category === "outfit",
    );
    savePrefs({
      camera,
      inputMode: state.inputMode ?? prefs.inputMode,
      outfits,
      autoExp: state.autoExp,
      gazeMode: state.gazeMode,
      vigor: state.vigor,
    });
  };

  const flushCamera = () => {
    if (cameraSave !== null) persist();
  };

  function select(current, id) {
    const target = expById.get(id);
    if (!target) return current;
    return [...current.filter(x => !expressionsConflict(target, expById.get(x))), id];
  }

  function loadCatalog(info) {
    const expressions = Array.isArray(info.expressions) ? info.expressions : [];
    expById = new Map(expressions.map(e => [e.id, e]));
    let kept = [];
    for (const id of state.activeExpressions) {
      if (!state.revision && expById.get(id)?.category !== "outfit") continue;
      kept = select(kept, id);
    }
    const defaultFraming = clamp(info.style?.framing || FRAMING.default, FRAMING.min, FRAMING.max);
    const savedCam = state.revision ? camera : prefs.camera;
    // Desktop bounds are refined when the model aspect becomes available.
    const maxOffset = isMobile ? 0.35 : 4;
    // v0.3.2 stored presets as raw transforms. Only migrate its centered
    // full-body preset, preserving manually panned views and model defaults.
    const oldFull = !state.revision && savedCam?.framing === 0.94 &&
      savedCam.offsetX === 0 && savedCam.offsetY === 0;
    camera = savedCam
      ? {
          framing: oldFull ? FRAMING.full : clamp(Number(savedCam.framing) || defaultFraming, FRAMING.min, FRAMING.max),
          offsetX: clamp(Number(savedCam.offsetX) || 0, -maxOffset, maxOffset),
          offsetY: clamp(Number(savedCam.offsetY) || 0, -maxOffset, maxOffset),
        }
      : { framing: defaultFraming, offsetX: 0, offsetY: 0 };
    const gestureMeta = normalizeGestures(info);
    // Restore pins after a context rebuild, but never replay old one-shots.
    if (state.revision !== info.revision) poses = [];
    manualGesture = null;
    actions = [];
    setState({
      expressions,
      gestures: Object.keys(info.gestures || {}),
      gestureMeta,
      studio: info.studio,
      activeExpressions: kept,
      activeGestures: poses,
      activeActions: [],
      cameraPreset: savedCam && camera.framing === FRAMING.full && !camera.offsetX && !camera.offsetY
        ? "full" : state.cameraPreset,
      defaultFraming,
      revision: info.revision,
    });
    reportHostState();
  }

  function commit(patch) {
    if (patch.activeExpressions) {
      for (const id of pulseTimers.keys()) {
        if (!patch.activeExpressions.includes(id)) clearPulseTimer(id);
      }
    }
    setState(patch);
    persist();
    reportHostState();
    interact();
  }

  function setPreset(preset) {
    if (preset !== "reset" && !Object.hasOwn(FRAMING.presets, preset)) return;
    cancelPick();
    camera = preset === "reset" ? { ...FRAMING.presets.half, framing: state.defaultFraming }
      : FRAMING.presets[preset];
    commit({ cameraPreset: preset });
  }

  function moveCamera(next, manual) {
    if (next.framing === camera.framing && next.offsetX === camera.offsetX && next.offsetY === camera.offsetY)
      return false;
    camera = next;
    if (manual) {
      cancelPick();
      if (state.cameraPreset !== "custom") {
        setState({ cameraPreset: "custom" });
        reportHostState();
      }
      if (cameraSave === null) cameraSave = setTimeout(persist, 200);
      interact();
    }
    return true;
  }

  function publishMotions(interaction = true) {
    setState({
      activeGestures: manualGesture ? [...poses, manualGesture.name] : poses,
      activeActions: actions.map(a => a.name),
    });
    reportHostState();
    if (interaction) interact();
    else sync();
  }

  function finishMotion(seq) {
    // An end event can race with a new selection on the main thread.
    if (manualGesture?.seq === seq) manualGesture = null;
    else if (actions.some(a => a.seq === seq)) actions = actions.filter(a => a.seq !== seq);
    else return;
    publishMotions(false);
  }

  function triggerGestureById(name, agent = false) {
    const meta = id => state.gestureMeta.find(g => g.id === id);
    const target = meta(name);
    if (!target) return;
    const sameHand = id => {
      const group = meta(id)?.group || "hand";
      return group === "hand" || !target.group || target.group === "hand" || group === target.group;
    };
    if (agent) {
      // A temporary tool command cannot displace a user's clip or held hand.
      if (manualGesture && !manualGesture.agent) return;
      if (target.kind === "clip" ? poses.length : poses.some(sameHand)) return;
      manualGesture = { name, kind: target.kind, seq: ++motionSeq, agent: true };
    } else if (manualGesture?.name === name) {
      manualGesture = null;
    } else if (target.kind === "clip") {
      manualGesture = { name, kind: "clip", seq: ++motionSeq };
    } else {
      if (manualGesture && (manualGesture.kind === "clip" || sameHand(manualGesture.name)))
        manualGesture = null;
      const selected = poses.includes(name);
      poses = poses.filter(id => !sameHand(id));
      if (!selected) poses.push(name);
    }
    publishMotions();
  }

  function triggerActionById(name, agent = false) {
    if (!actionGroups.has(name)) return;
    const current = actions.find(a => actionGroups.get(a.name) === actionGroups.get(name));
    if (agent && current && !current.agent) return;
    actions = actions.filter(a => a !== current);
    if (agent || current?.name !== name) actions.push({ name, seq: ++motionSeq, agent });
    publishMotions();
  }

  function pulse(id, seconds) {
    const ms = Math.round(clamp(Number(seconds) || 5, 1.5, 30) * 1000);
    const timer = setTimeout(() => {
      if (disposed || pulseTimers.get(id) !== timer) return;
      pulseTimers.delete(id);
      setState({ activeExpressions: state.activeExpressions.filter(x => x !== id) });
      reportHostState();
      interact();
    }, ms);
    pulseTimers.set(id, timer);
  }

  function applyLooks(current, category, command) {
    if (!command) return current;
    const { mode, ids = [], durationSec } = command;
    const matches = id => expById.get(id)?.category === category;
    if (mode === "reset" || (mode === "clear" && !ids.length))
      return current.filter(id => !matches(id));
    let next = current;
    for (const id of ids) {
      if (!matches(id)) continue;
      if (mode === "clear" || mode === "off" || (mode === "toggle" && next.includes(id))) {
        next = next.filter(x => x !== id);
        continue;
      }
      if (!["set", "on", "toggle", "pulse"].includes(mode)) continue;
      // A temporary reaction must not replace a pinned expression.
      if (mode === "pulse" && next.some(x =>
        !pulseTimers.has(x) && expressionsConflict(expById.get(id), expById.get(x)))) continue;
      clearPulseTimer(id);
      next = select(next, id);
      if (mode === "pulse") pulse(id, durationSec);
    }
    return next;
  }

  function applyAgentCommand(cmd) {
    if (disposed || !cmd || typeof cmd !== "object") return;
    const patch = {};
    const expressions = applyLooks(state.activeExpressions, "expression", cmd.expressions);
    const next = applyLooks(expressions, "outfit", cmd.outfits);
    if (next !== state.activeExpressions) patch.activeExpressions = next;
    if (GAZE_MODES.includes(cmd.gaze)) patch.gazeMode = cmd.gaze;
    if (VIGOR_PRESETS.includes(cmd.vigor)) patch.vigor = cmd.vigor;
    if (Object.keys(patch).length) commit(patch);
    if (cmd.camera) setPreset(cmd.camera);
    if (cmd.action) triggerActionById(cmd.action, true);
    if (cmd.gesture) triggerGestureById(cmd.gesture, true);
  }

  function resetCallState() {
    const activeExpressions = state.activeExpressions.filter(id => !pulseTimers.has(id));
    clearAllPulseTimers();
    actions = [];
    if (manualGesture?.agent) manualGesture = null;
    setState({ activeExpressions, activeActions: [],
      activeGestures: manualGesture ? [...poses, manualGesture.name] : poses });
  }

  const controls = {
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getState: () => state,
    getCamera: () => camera,
    toggleExpression(id) {
      if (!expById.has(id)) return;
      const active = state.activeExpressions;
      commit({ activeExpressions: active.includes(id) ? active.filter(x => x !== id) : select(active, id) });
    },
    clearExpressions(category) {
      commit({ activeExpressions: category
        ? state.activeExpressions.filter(id => expById.get(id)?.category !== category) : [] });
    },
    setAutoExp: autoExp => commit({ autoExp: !!autoExp }),
    setGazeMode(gazeMode) {
      if (GAZE_MODES.includes(gazeMode)) commit({ gazeMode });
    },
    setInputMode(inputMode) {
      if (isMobile || !isInputMode(inputMode) || inputMode === state.inputMode) return;
      setState({ inputMode });
      persist();
    },
    setVigor(vigor) {
      if (VIGOR_PRESETS.includes(vigor)) commit({ vigor });
    },
    triggerGesture: triggerGestureById,
    triggerAction: triggerActionById,
    clearMotions() {
      poses = [];
      manualGesture = null;
      actions = [];
      publishMotions();
    },
    applyAgentCommand,
    setPreset,
  };
  return {
    controls, loadCatalog, setState, reportHostState, finishMotion, moveCamera, flushCamera, resetCallState,
    motions: () => ({ poses, manualGesture, actions }),
    dispose() {
      disposed = true;
      flushCamera();
      clearAllPulseTimers();
      listeners.clear();
    },
  };
}

module.exports = { createAvatarState, inputModes };
