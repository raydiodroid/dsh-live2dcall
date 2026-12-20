// DeepSeek-chan compatibility. Only exact asset pairs identify arm channels.
const GESTURE_PRESETS = {
  explain: { label: "举手", icon: "motion", group: "leftHand", files: ["默认手切举手.motion3.json", "举手切默认手.motion3.json"] },
  emphasize: { label: "竖指", icon: "point", group: "rightHand", files: ["竖手指切出来动画.motion3.json", "竖手指切回默认.motion3.json"] },
  playful: { label: "摇手", icon: "wave", group: "rightHand", files: ["狗尾草切换出来.motion3.json", "狗尾草切回默认手.motion3.json"] },
};

// Legacy clients and manifests may exchange only the semantic gesture ID.
const GESTURE_DISPLAY = Object.fromEntries(
  Object.entries(GESTURE_PRESETS).map(([id, { label, icon }]) => [id, { label, icon }]),
);

export function gestureGroup(profile, pair) {
  for (const { files, group } of Object.values(profile.pairs)) {
    if (files.every((file, i) => pair[i].split("/").pop() === file)) return group;
  }
  return "hand";
}

export function motionLabel(profile, stem, lostIdle) {
  return lostIdle && profile.idleLabels.has(stem) ? profile.idleLabels.get(stem) : stem;
}

export const DEFAULT_REACTIONS = Object.freeze({
  loading: "加载", blush: "脸红", sweat: "流冷汗", dizzy: "圈圈眼", happyEyes: "＞＜",
});
const REACTION_AXES = { expLoading: "key8", expBlush: "key7", expSweat: "key13" };

export function reactionMap(profile, overrides) {
  // Keep the manifest limited to supported semantics and expression IDs.
  const reactions = { ...profile.reactions };
  for (const key of Object.keys(DEFAULT_REACTIONS)) {
    const id = overrides?.[key];
    if (typeof id === "string") reactions[key] = id.trim();
  }
  return reactions;
}

const icons = new Map([
  ["兔牙", "teeth"], ["屑", "smirk"], ["屑屑眼", "smirk"], ["流泪", "tears"],
  ["爱心眼", "heart"], ["钢盆", "bowl"], ["黑脸", "shadow"], ["前倾", "lean"],
]);
const groups = {
  bodyType: ["默认体型", "体型1", "体型2"],
  glasses: ["黑框眼镜", "单片眼镜"],
  eyeOverride: ["爱心眼", "圈圈眼", "屑屑眼", "＞＜"],
};
const SKIP_EXPRESSIONS = new Set(["竖食指开", "竖食指关", "移除所有按键"]);

export function expressionMetadata(profile, id, label, params, reactions) {
  const { groups, icons } = profile;
  const outfit = params.some(p => /^Clothes/i.test(p.id)) || /体型|裙|衣|鞋|尾|眼镜|饰/.test(id + label);
  const group = Object.keys(groups).find(key => groups[key].includes(id) || groups[key].includes(label));
  const icon = Object.keys(reactions).find(key => reactions[key] === id) || icons.get(label) || icons.get(id);
  return { category: outfit ? "outfit" : "expression", group: group ?? null, ...(icon && { icon }) };
}

function presetExclusions(moc, available, expressions, exclude) {
  if (moc.split("/").pop() !== "大肥鱼.moc3" &&
      !Object.values(GESTURE_PRESETS).every(({ files }) => files.every(file => available.has(file)))) return;
  // The eye meshes hide tears or teeth pairwise. Heart eyes still support tears.
  const key = (id, param) => expressions.find(e => e.id === id &&
    e.params.some(p => p.id === param && p.blend === "Add" && p.value === 1));
  const tears = key("流泪", "key2");
  const smirk = key("屑屑眼", "key6");
  exclude(tears, key("圈圈眼", "key3"));
  exclude(tears, key("＞＜", "key5"));
  exclude(tears, smirk);
  exclude(key("兔牙", "key9"), smirk);
}

// Old manifests have no presentation or automatic gesture metadata. The
// bundler includes only the fallback values needed by each consumer.
export const LEGACY_STUDIO = {
  groups: {
    bodyType: { label: "体型" }, glasses: { label: "眼镜" },
    eyeOverride: { label: "眼型", stackIcons: true },
  },
  gestures: GESTURE_DISPLAY,
};
export const DEFAULT_AUTO_GESTURES = { order: ["explain", "emphasize", "playful"], emphasis: "emphasize" };

const profiles = {
  "deepseek-chan": {
    pairs: GESTURE_PRESETS, studio: LEGACY_STUDIO, autoGestures: DEFAULT_AUTO_GESTURES,
    reactions: DEFAULT_REACTIONS, axes: REACTION_AXES, icons, groups,
    skip: SKIP_EXPRESSIONS, idleLabels: new Map([["脱捕", "发呆"]]), exclusions: presetExclusions,
  },
  generic: {
    pairs: {}, studio: { groups: {}, gestures: {} }, autoGestures: { order: [], emphasis: null },
    reactions: {}, axes: {}, icons: new Map(), groups: {},
    skip: new Set(), idleLabels: new Map(),
  },
};

export function avatarProfile(id) {
  return typeof id === "string" && Object.hasOwn(profiles, id) ? profiles[id] : null;
}
