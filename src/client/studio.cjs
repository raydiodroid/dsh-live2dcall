"use strict";
const React = require("react");
const h = React.createElement;
const { ICONS, svg, faceIcon, studioIcons } = require("./icons.cjs");
const {
  FRAMING, PROCEDURAL_ACTIONS, GAZE_MODES, VIGOR_PRESETS, normalizeGestures,
} = require("../host/avatar-contract.mjs");

const { inputModes } = require("./avatar-state.cjs");
const { LEGACY_STUDIO } = require("../host/avatar-presets.mjs");

const options = (ids, labels) => ids.map(id => [id, labels[id] || id]);
const gazeModeList = options(GAZE_MODES, { follow: "跟随鼠标", camera: "直视镜头", free: "自由眼神" });
const vigorPresetList = options(VIGOR_PRESETS, { calm: "安静", normal: "自然", lively: "活泼" });
const framingList = options(Object.keys(FRAMING.presets), { closeup: "近景", half: "半身", full: "全身" });
const inputModeList = Object.entries(inputModes);

function studioRow(label, content, className = "") {
  return h("div", { key: label, className: "dvp-studio-row" + className, role: "group", "aria-label": label },
    h("span", null, label), h("div", { className: "dvp-segments" }, content));
}

function studioOptions(label, options, value, choose) {
  return studioRow(label, options.map(([id, text]) =>
    h("button", { key: id, type: "button", "aria-pressed": value === id, onClick: () => choose(id) }, text)));
}

function resetButton(label, onClick, disabled = false) {
  return h("button", { className: "dvp-reset", type: "button", "aria-label": label, onClick, disabled },
    svg(studioIcons.reset, 14), label);
}

function studioTile(key, label, icon, pressed, onClick, hint) {
  return h("button", {
    type: "button", key, className: label.length > 10 ? "dvp-long" : undefined,
    "aria-pressed": pressed, title: hint, "aria-description": hint, onClick,
  }, icon, label, pressed && h("span", { className: "dvp-pick" }, svg("m5 12 4 4 10-10", 13)));
}

function studioLooks(avatar, runtime, items, category) {
  const isFace = category === "expression";
  const active = new Set(avatar.activeExpressions);
  const selected = items.some(e => active.has(e.id));
  const labels = new Map(items.map(e => [e.id, e.label]));
  const groups = new Map(), toggles = [];
  for (const e of items) {
    const pressed = active.has(e.id);
    const conflicts = e.excludes?.map(id => labels.get(id)).filter(Boolean);
    const hint = conflicts?.length ? "与" + conflicts.join("、") + "互斥" : undefined;
    const click = () => runtime.toggleExpression(e.id);
    const icon = isFace && faceIcon(e.icon);
    if (!e.group) {
      toggles.push(studioTile(e.id, e.label, icon, pressed, click, hint));
      continue;
    }
    if (!groups.has(e.group)) groups.set(e.group, []);
    groups.get(e.group).push(h("button", {
      key: e.id, type: "button", "aria-pressed": pressed, title: hint,
      "aria-description": hint, onClick: click,
    }, icon, e.label));
  }
  const rows = Array.from(groups, ([group, buttons]) => {
    const meta = (avatar.studio ?? LEGACY_STUDIO).groups?.[group];
    return studioRow(meta?.label || group, buttons, meta?.stackIcons ? " dvp-eye-row" : "");
  });
  const grid = toggles.length > 0 && h("div", {
    key: "toggles", className: "dvp-studio-grid " + (isFace ? "dvp-faces" : "dvp-wardrobe"),
  }, toggles);
  return [
    h("div", { className: "dvp-studio-tools", key: "tools" },
      isFace ? h("button", {
        className: "dvp-auto", type: "button", role: "switch", "aria-checked": avatar.autoExp,
        onClick: () => runtime.setAutoExp(!avatar.autoExp),
      }, "自动表情") : h("span", null, "装扮与体型"),
      resetButton(isFace ? "清除表情" : "重置装扮", () => runtime.clearExpressions(category), !selected)),
    ...(isFace ? [...rows, grid] : [grid, ...rows]),
  ];
}

function studioMotion(avatar, runtime) {
  const gestures = normalizeGestures(avatar);
  const actions = new Set(avatar.activeActions);
  const active = new Set(avatar.activeGestures);
  return h(React.Fragment, null,
    h("div", { className: "dvp-studio-grid dvp-motions", role: "group", "aria-label": "短动作" },
      PROCEDURAL_ACTIONS.map(({ id, label }) =>
        studioTile(id, label, svg(studioIcons[id], 20), actions.has(id), () => runtime.triggerAction(id)))),
    gestures.length > 0 && h("div", {
      className: "dvp-studio-grid dvp-motions", role: "group", "aria-label": "模型动作",
    }, gestures.map(g => {
      const preset = (avatar.studio ?? LEGACY_STUDIO).gestures?.[g.id];
      const icon = g.kind === "clip" ? "play" : preset?.icon || "motion";
      // Normalizing an old manifest synthesizes a label equal to its ID.
      const label = (g.label !== g.id && g.label) || preset?.label || g.label || g.id;
      return studioTile(g.id, label, svg(studioIcons[icon], 20),
        active.has(g.id), () => runtime.triggerGesture(g.id));
    })),
    h("div", { className: "dvp-studio-tools dvp-motion-tools" },
      studioOptions("活力", vigorPresetList, avatar.vigor, runtime.setVigor),
      resetButton("全部收回", () => runtime.clearMotions(), !actions.size && !active.size)));
}

function studioLens(avatar, runtime) {
  const framing = avatar.cameraPreset;
  return h(React.Fragment, null,
    h("div", { className: "dvp-studio-tools" },
      h("span", null, framing === "custom" ? "自定义镜头" : framing === "reset" ? "默认镜头" : "景别"),
      resetButton("复位", () => runtime.setPreset("reset"))),
    h("div", { className: "dvp-studio-grid dvp-framings" },
      framingList.map(([id, text]) =>
        h("button", { key: id, type: "button", "aria-pressed": framing === id, onClick: () => runtime.setPreset(id) },
          svg(studioIcons[id], 24), text))),
    studioOptions("眼神模式", gazeModeList, avatar.gazeMode, runtime.setGazeMode),
    inputModeList.some(([id]) => id === avatar.inputMode) &&
      studioOptions("鼠标与触控板", inputModeList, avatar.inputMode, runtime.setInputMode));
}

function renderStudio(avatar, runtime, id, preferred, select, close, ref) {
  const expressions = avatar.expressions.filter(e => e.category === "expression");
  const outfits = avatar.expressions.filter(e => e.category === "outfit");
  const tabs = [
    expressions.length && ["expression", "表情", () => studioLooks(avatar, runtime, expressions, "expression")],
    outfits.length && ["outfit", "装扮", () => studioLooks(avatar, runtime, outfits, "outfit")],
    ["motion", "动作", () => studioMotion(avatar, runtime)],
    ["lens", "镜头", () => studioLens(avatar, runtime)],
  ].filter(Boolean);
  const [current, , content] = tabs.find(([name]) => name === preferred) || tabs[0];
  const move = (event, i) => {
    const n = tabs.length;
    const index = { ArrowLeft: (i + n - 1) % n, ArrowRight: (i + 1) % n, Home: 0, End: n - 1 }[event.key];
    if (!Number.isInteger(index)) return;
    event.preventDefault();
    event.stopPropagation();
    select(tabs[index][0]);
    event.currentTarget.parentElement.children[index].focus({ preventScroll: true });
  };
  return h("section", {
    ref, className: "dvp-sheet dvp-studio", "aria-label": "形象控制", id,
    onKeyDown: e => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      close();
    },
  },
  h("div", { className: "dvp-studio-head" },
    h("div", { className: "dvp-studio-tabs", role: "tablist", "aria-label": "形象与镜头" },
      tabs.map(([name, text], i) =>
        h("button", {
          key: name, type: "button", role: "tab", id: id + "-" + name, tabIndex: name === current ? 0 : -1,
          "aria-selected": name === current, "aria-controls": id + "-page", autoFocus: name === current,
          onKeyDown: e => move(e, i), onClick: () => select(name),
        }, svg(studioIcons[name], 17), text))),
    h("button", { type: "button", className: "dvp-studio-close", "aria-label": "关闭形象控制", onClick: close },
      ICONS.close())),
  h("div", {
    key: current, role: "tabpanel", className: "dvp-studio-body dvp-" + (current === "expression" ? "face" : current) + "-body", id: id + "-page",
    "aria-labelledby": id + "-" + current,
  }, content()));
}

module.exports = { renderStudio };
