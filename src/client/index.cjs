"use strict";
const { registerPanelHooks } = require("./bridges.cjs");
const React = require("react");
const { Phone } = require("./phone.cjs");
const { createAvatarRuntime } = require("./avatar.cjs");
const { ViewShell } = require("./shell.cjs");
const { createPanel } = require("./panel.cjs");
const { Compact } = require("./compact.cjs");
const { ICONS } = require("./icons.cjs");

const tabId = "dsh-live2dcall/panel",
  kind = "dsh-live2dcall";
const STYLE_ID = "dsh-live2dcall-styles";

module.exports.inject = [
  "slots",
  "sidebarRight",
  "sidebarRightTabs",
  "uiWorkspace",
];
module.exports.apply = function apply(ctx) {
  if (typeof document !== "undefined" && document.head) {
    let styleEl = document.getElementById(STYLE_ID);
    if (!styleEl) {
      styleEl = document.createElement("style");
      styleEl.id = STYLE_ID;
      document.head.appendChild(styleEl);
    }
    styleEl.textContent = require("./styles.css");
    ctx.effect(
      () => () => {
        document.getElementById(STYLE_ID)?.remove();
      },
      "dsh-live2dcall: styles",
    );
  }

  const phone = new Phone();
  const avatarRuntime = createAvatarRuntime(phone);
  const shell = new ViewShell(ctx, kind, phone, avatarRuntime);
  const Panel = createPanel(shell);
  function Overlay() {
    shell.useSessionFollow();
    return React.createElement(Compact, { shell });
  }

  ctx.effect(() => registerPanelHooks(shell), "dsh-live2dcall: panel hooks");

  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        id: tabId,
        kind,
        priority: "extension",
        title: () => "Live2DCall",
        guide: [
          {
            id: "live2dcall",
            order: 55,
            title: () => "Live2DCall",
            description: () => "Live2D 实时语音通话（自由麦 / 按键说话）",
            icon: () => ICONS.phone(),
          },
        ],
      }),
    "dsh-live2dcall: tab",
  );
  const slot = (name, options, component) =>
    ctx.effect(
      () =>
        ctx.slots.inject(name, () =>
          ctx.slots.register({ name, ...options }, component),
        ),
      "dsh-live2dcall: " + name,
    );
  slot("sidebar.right.pane.tab", { key: tabId }, Panel);
  slot("shell.overlay", { id: "dsh-live2dcall/active" }, Overlay);
  const onExit = () => phone.end();
  window.addEventListener("pagehide", onExit);
  ctx.effect(
    () => () => {
      window.removeEventListener("pagehide", onExit);
      avatarRuntime.dispose();
      phone.end();
    },
    "dsh-live2dcall: release media",
  );
};
