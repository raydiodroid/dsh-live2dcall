"use strict";
const { storageGet, storageSet } = require("./platform.cjs");
const React = require("react");
const h = React.createElement;
const { ICONS } = require("./icons.cjs");
const { panelStatus } = require("./shell.cjs");

const COMPACT_POS_KEY = "dvp:compact:pos:v1";
function loadCompactPos() {
  const p = storageGet(COMPACT_POS_KEY, JSON.parse);
  return Number.isFinite(p?.x) && Number.isFinite(p?.y) ? { x: p.x, y: p.y } : null;
}
function saveCompactPos(pos) {
  if (pos) storageSet(COMPACT_POS_KEY, pos, JSON.stringify);
}

function Compact({ shell }) {
  const { phone } = shell;
  const state = React.useSyncExternalStore(phone.subscribe, phone.snapshot, phone.snapshot);
  const view = React.useSyncExternalStore(shell.subscribe, shell.snapshot, shell.snapshot);
  const visible = state.phase !== "idle" && !view.panelVisible;
  const [pos, setPos] = React.useState(loadCompactPos);
  const [dragging, setDragging] = React.useState(false);
  const pillRef = React.useRef(null);
  const dragCleanupRef = React.useRef(null);
  const suppressClickRef = React.useRef(false);

  const clampPos = React.useCallback((x, y) => {
    if (typeof window === "undefined") return { x, y };
    const rect = pillRef.current?.getBoundingClientRect();
    const w = rect?.width || 220;
    const h = rect?.height || 42;
    return {
      x: Math.round(Math.max(8, Math.min(window.innerWidth - w - 8, x))),
      y: Math.round(Math.max(8, Math.min(window.innerHeight - h - 8, y))),
    };
  }, []);

  React.useEffect(() => {
    if (!visible || typeof window === "undefined") return;
    const syncBounds = () => {
      setPos((cur) => (cur ? clampPos(cur.x, cur.y) : cur));
    };
    const raf = requestAnimationFrame(syncBounds);
    window.addEventListener("resize", syncBounds);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", syncBounds);
    };
  }, [visible, clampPos]);

  React.useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
    };
  }, []);

  if (!visible) return null;

  const onPointerDown = (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    if (e.target?.closest?.('[data-no-drag="true"]')) return;
    const el = pillRef.current;
    if (!el || typeof window === "undefined") return;
    const rect = el.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const baseX = rect.left;
    const baseY = rect.top;
    const pointerId = e.pointerId;
    let moved = false;
    let latest = { x: baseX, y: baseY };

    const onMove = (ev) => {
      if (ev.pointerId !== pointerId) return;
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      if (!moved) {
        moved = true;
        suppressClickRef.current = true;
        setDragging(true);
      }
      latest = clampPos(baseX + dx, baseY + dy);
      setPos(latest);
    };
    const finish = (ev) => {
      if (ev && ev.pointerId !== undefined && ev.pointerId !== pointerId) return;
      cleanup();
      if (moved) {
        setDragging(false);
        saveCompactPos(latest);
        setTimeout(() => {
          suppressClickRef.current = false;
        }, 0);
      }
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      dragCleanupRef.current = null;
    };
    dragCleanupRef.current?.();
    dragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };

  const [dotClass] = panelStatus(state);
  const style = pos
    ? { left: pos.x + "px", top: pos.y + "px", right: "auto", bottom: "auto" }
    : undefined;
  return h(
    "aside",
    {
      ref: pillRef,
      className: "dvp-compact" + (dragging ? " is-dragging" : ""),
      style,
      onPointerDown,
      title: "拖动可移动位置，点击展开通话面板",
      "aria-label": "Live2DCall 活动通话",
    },
    h("span", { className: "dvp-compact-grip", "aria-hidden": "true" }, ICONS.grip()),
    h("span", { className: "dvp-dot " + dotClass }),
    h(
      "button",
      {
        type: "button",
        className: "dvp-btn dvp-btn-icon",
        onClick: () => {
          if (suppressClickRef.current) {
            suppressClickRef.current = false;
            return;
          }
          shell.restore(state.sessionId);
        },
      },
      state.phase === "dialing"
        ? "Live2DCall 正在拨号"
        : state.muted
          ? "Live2DCall 已静音"
          : "Live2DCall 通话中 · 展开",
    ),
    h(
      "button",
      {
        type: "button",
        "data-no-drag": "true",
        className: "dvp-btn dvp-btn-icon dvp-btn-muted",
        onClick: () => phone.end(),
      },
      "挂断",
    ),
  );
}

module.exports = { Compact };
