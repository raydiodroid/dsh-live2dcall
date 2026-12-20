"use strict";
const React = require("react");
const h = React.createElement;

function svg(d, size = 14) {
  return h(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.85,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "aria-hidden": "true",
    },
    ...(Array.isArray(d) ? d : [d]).map((path, idx) =>
      typeof path === "string"
        ? h("path", { key: idx, d: path })
        : h(path[0], { key: idx, ...path[1] }),
    ),
  );
}

const ICONS = {
  wave: () => svg("M3 10v4m4-9v14m5-17v20m5-15v10m4-7v4", 16),
  edit: () => svg("M14 5l5 5m-16 11 1-5L17 3q1-1 2 0l2 2q1 1 0 2L8 20Z"),
  speaker: () => svg("M3 9h4l5-5v16l-5-5H3Zm13-1q4 4 0 8m3-11q6 7 0 14", 17),
  sparkles: () =>
    svg([
      "M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9Z",
      "M19 15l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1L16 18l2.1-.9Z",
    ]),
  history: () =>
    svg([
      "M3 12a9 9 0 1 0 3-6.7L3 8",
      "M3 3v5h5",
      "M12 7v5l3 2",
    ]),
  keyboard: () =>
    svg([
      ["rect", { x: 2, y: 5, width: 20, height: 14, rx: 2 }],
      "M6 10h.01M10 10h.01M14 10h.01M18 10h.01M8 14h8",
    ]),
  camera: () =>
    svg([
      ["rect", { x: 2, y: 5, width: 14, height: 14, rx: 3 }],
      "m16 10 6-4v12l-6-4",
    ]),
  flip: () =>
    svg(["M3 10a9 9 0 0 1 15-5l3 3M21 3v5h-5", "M21 14a9 9 0 0 1-15 5l-3-3M3 21v-5h5"]),
  collapse: () => svg("m6 14 6-6 6 6"),
  tasks: () =>
    svg([
      "M9 6h11M9 12h11M9 18h11",
      "M4 6h.01M4 12h.01M4 18h.01",
    ]),
  external: () =>
    svg(["M7 17L17 7", "M9 7h8v8"]),
  close: () =>
    svg(["M18 6L6 18", "M6 6l12 12"]),
  mic: () =>
    svg([
      ["rect", { x: 9, y: 2, width: 6, height: 11, rx: 3 }],
      "M5 10a7 7 0 0 0 14 0",
      "M12 17v5M8 22h8",
    ]),
  micOff: () =>
    svg([
      "M9 9v3a3 3 0 0 0 5.12 2.12",
      "M15 9.34V5a3 3 0 0 0-5.94-.6",
      "M17 16.95A7 7 0 0 1 5 12v-2",
      "M19 10v2a7 7 0 0 1-.11 1.23",
      "M12 19v3M8 22h8M2 2l20 20",
    ]),
  phone: () =>
    svg(
      "M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z",
    ),
  hangup: () =>
    svg([
      "M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-3.33-2.67",
      "M5.5 11.5a19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91",
      "M2 2l20 20",
    ]),
  hand: () =>
    svg([
      "M18 11V6a2 2 0 0 0-4 0",
      "M14 10V4a2 2 0 0 0-4 0v2",
      "M10 10.5V6a2 2 0 0 0-4 0v8",
      "M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15",
    ]),
  grip: () =>
    svg(
      [
        ["circle", { cx: 9, cy: 7, r: 1.3, fill: "currentColor", stroke: "none" }],
        ["circle", { cx: 15, cy: 7, r: 1.3, fill: "currentColor", stroke: "none" }],
        ["circle", { cx: 9, cy: 12, r: 1.3, fill: "currentColor", stroke: "none" }],
        ["circle", { cx: 15, cy: 12, r: 1.3, fill: "currentColor", stroke: "none" }],
        ["circle", { cx: 9, cy: 17, r: 1.3, fill: "currentColor", stroke: "none" }],
        ["circle", { cx: 15, cy: 17, r: 1.3, fill: "currentColor", stroke: "none" }],
      ],
      12,
    ),
};

// These are static line drawings. Opening the studio never creates extra model
// instances or reads the live framebuffer to make previews.
const studioIcons = {
  expression: [["circle", { cx: 12, cy: 12, r: 9 }], "M9 10v.5m6-.5v.5M8.5 14q3.5 5 7 0"],
  outfit: "M8 4 2 7l2 5 3-1v9h10v-9l3 1 2-5-6-3a4 4 0 0 1-8 0Z",
  motion: ["M4 14V9a1.5 1.5 0 0 1 3 0v3-7a1.5 1.5 0 0 1 3 0v6-8a1.5 1.5 0 0 1 3 0v8-6a1.5 1.5 0 0 1 3 0v8l2-2q3-2 3 1l-4 7a7.5 7.5 0 0 1-13-5Z"],
  lens: ["M3 9V5h5m8 0h5v4M3 15v4h5m8 0h5v-4", ["circle", { cx: 12, cy: 12, r: 4 }]],
  reset: "M4 4v5h5M4.5 9a8 8 0 1 1 0 6",
  closeup: [["circle", { cx: 12, cy: 10, r: 5.5 }], "M4 21q1-4 8-4t8 4"],
  half: [["circle", { cx: 12, cy: 8, r: 3.5 }], "M6 21v-3a6 5 0 0 1 12 0v3M9 21v-3m6 3v-3"],
  full: [["circle", { cx: 12, cy: 5, r: 2 }], "M7 14l2-5h6l2 5m-7-5-1 12m5-12 1 12m-6-6h6"],
  nod: "M12 3v17m-6-6 6 6 6-6",
  shake: "M2 12h20M7 7l-5 5 5 5m10-10 5 5-5 5",
  tilt: "M6 20Q4 4 20 6m-4-4 4 4-4 4",
  lean_in: "M3 10h7V3m4 18v-7h7M3 3l7 7m4 4 7 7",
  point: "M7 13V4a2 2 0 0 1 4 0v6l7 1q2 .5 2 3l-1 6q0 1-2 1h-7q-2 0-3-2l-4-5q-1-3 2-2l2 1Z",
  wave: "M3 9q0-5 5-6m8 18q5-1 5-6M9 18l-4-5q0-2 2-1l2 1-2-6q0-2 2-1l2 4-1-6q1-2 2 0l1 5v-4q1-2 2 0l.5 5 1-2q2-1 2 1l-1 6q-2 6-8.5 3Z",
  play: "M6 5q0-2 2-1l12 7q1.5 1 0 2L8 20q-2 1-2-1Z",
};

// Metadata comes from each model. Unknown expressions keep their original
// name and get the same neutral face regardless of language.
const faces = {
  teeth: ["#9ce2fa", "M7 10v1m10-1v1M7 14q5 2 10 0m-7 1v3h4v-3m-2 0v3"],
  loading: ["#9ce2fa", "M12 6v2m0 8v2M6 12h2m8 0h2M8 8l1 1m6 6 1 1m0-8-1 1m-6 6-1 1"],
  dizzy: ["#c4adff", "M10 10a2 2 0 1 1-4 0 2 2 0 1 1 4 0m8 0a2 2 0 1 1-4 0 2 2 0 1 1 4 0M10 16h4"],
  smirk: ["#c4adff", "M6 9l4 1m4 0 4-1M8 10v1m8-1v1M10 16q4 1 6-2"],
  tears: ["#8dccff", "M6 10q2-2 4 0m4 0q2-2 4 0M7 12v4m10-4v4M10 16q2-2 4 0"],
  heart: ["#ff9fb9", "M8 12 6 10q-1.2-3 2-2 3.2-1 2 2Zm8 0-2-2q-1.2-3 2-2 3.2-1 2 2ZM9 15q3 3 6 0"],
  blush: ["#ffb0bc", "M8 9v1m8-1v1M6 13l-1 2m3-2-1 2m10-2-1 2m3-2-1 2M10 15q2 2 4 0"],
  bowl: ["#b3d7eb", "M4 8h16M8 12v1m8-1v1m-6 3h4"],
  shadow: ["#b7bcee", "M4 8h16M7 8v4m3-4v3m4-3v3m3-3v4M10 16h4"],
  happyEyes: ["#ffce8e", "M6 8l4 3-4 1m12-4-4 3 4 1M9 15q3 5 6 0"],
  lean: ["#8edacc", "M7 10h3M8 8l2 2-2 2m9-2h-3m2-2-2 2 2 2M10 15q2 2 4 0"],
  sweat: ["#96dcee", "M6 9h4m4 0h3M8 10v1m8-1v1M9 16h5m3-3q-3 4 0 4t0-4Z"],
};
function faceIcon(name) {
  if (!Object.hasOwn(faces, name)) return svg(studioIcons.expression, 24);
  const [color, path] = faces[name];
  return svg([
    ["circle", { cx: 12, cy: 12, r: 9.6, stroke: color, strokeWidth: 1.5 }],
    ["path", { d: path, stroke: color, strokeWidth: 1.55 }],
  ], 24);
}

module.exports = { ICONS, svg, faceIcon, studioIcons };
