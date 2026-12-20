// Shared by the Host, the browser and the classic Worker. No platform APIs.
const defaultFrame = 0.52;
const fullFrame = 1;
const FRAMING = Object.freeze({
  min: 0.32, max: 1.25, default: defaultFrame, full: fullFrame,
  presets: Object.freeze({
    closeup: Object.freeze({ framing: 0.36, offsetX: 0, offsetY: 0.02 }),
    half: Object.freeze({ framing: defaultFrame, offsetX: 0, offsetY: 0 }),
    full: Object.freeze({ framing: fullFrame, offsetX: 0, offsetY: 0 }),
  }),
});
const CAMERA_PRESETS = Object.freeze([...Object.keys(FRAMING.presets), "reset"]);
const PROCEDURAL_ACTIONS = Object.freeze([
  { id: "nod", label: "点头", group: "head", duration: 1.15 },
  { id: "shake", label: "摇头", group: "head", duration: 1.2 },
  { id: "tilt", label: "歪头", group: "head", duration: 1.9 },
  { id: "lean_in", label: "凑近", group: "torso", duration: 2.1 },
].map(Object.freeze));
const GAZE_MODES = Object.freeze(["follow", "camera", "free"]);
const VIGOR_PRESETS = Object.freeze(["calm", "normal", "lively"]);
const INTERACTION_KINDS = Object.freeze(["head_pat", "poke", "dizzy"]);

function expressionsConflict(a, b) {
  return Boolean(a && b && a.category === b.category && (
    a.id === b.id || (a.group && a.group === b.group) ||
    a.excludes?.includes(b.id) || b.excludes?.includes(a.id)
  ));
}

// Older manifests supply asset IDs only. The Studio can also receive a list
// of gesture names before the model's metadata is available.
function normalizeGestures(info) {
  if (Array.isArray(info.gestureMeta) && info.gestureMeta.length) return info.gestureMeta;
  const gestures = info.gestures || {};
  const ids = Array.isArray(gestures) ? gestures : Object.keys(gestures);
  return ids.map(id => ({
    id, label: id,
    kind: Array.isArray(gestures[id]) && gestures[id].length === 1 ? "clip" : "pair",
  }));
}

export {
  FRAMING, CAMERA_PRESETS, PROCEDURAL_ACTIONS, GAZE_MODES, VIGOR_PRESETS,
  INTERACTION_KINDS, expressionsConflict, normalizeGestures,
};
