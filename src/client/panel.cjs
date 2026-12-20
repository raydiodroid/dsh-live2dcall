"use strict";
const { isNativeKeyboardInset } = require("./bridges.cjs");
const React = require("react");
const h = React.createElement;
const { Avatar } = require("./avatar.cjs");
const { VoiceSettings } = require("./voice.cjs");
const { panelStatus, historyAccess } = require("./shell.cjs");
const { ICONS } = require("./icons.cjs");
const { renderStudio } = require("./studio.cjs");

const names = {
  resume: {
    label: "续上次通话",
    hint: "接着聊本项目上次的独立语音，不改动左侧对话",
  },
  new: {
    label: "新开通话",
    hint: "另开一条独立语音，不会打断左侧当前对话",
  },
  current: {
    label: "当前会话",
    hint: "直接接管当前打开的对话，语音和文字共用上下文",
  },
};
const labels = {
  running: "执行中",
  completed: "已完成",
  aborted: "已中断",
  error: "出错",
  refusal: "未执行",
  "max-tokens": "达上限",
};
const routineNotices = new Set([
  "已接通",
  "文字通道已接通",
  "正在聆听",
  "聆听中",
  "正在回复",
  "已挂断",
  "已送入原生会话",
  "已忽略附和词",
]);

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = String(Math.floor(total / 60)).padStart(2, "0");
  const s = String(total % 60).padStart(2, "0");
  return m + ":" + s;
}

function watchMeters(device, micBar, ttsBar, aura) {
  let frame = null, nextSample = -Infinity;
  let micPct = 0, ttsPct = 0, scale = "1.000";
  const paint = () => {
    const { mic, tts } = device.levels();
    const input = Math.min(100, Math.round(mic * 420));
    const output = Math.min(100, Math.round(tts * 360));
    const glow = (1 + Math.min(0.45, Math.max(mic * 1.4, tts * 1.8))).toFixed(3);
    if (micPct !== input) micBar.style.transform = "scaleX(" + input / 100 + ")";
    if (ttsPct !== output) ttsBar.style.transform = "scaleX(" + output / 100 + ")";
    if (scale !== glow) aura.style.transform = "translate(-50%, -50%) scale(" + glow + ")";
    micPct = input;
    ttsPct = output;
    scale = glow;
  };
  // Coalesce mic and native output notifications before the next paint.
  // Only Web Audio needs another sample without a new level event.
  const schedule = () => {
    if (frame === null) frame = requestAnimationFrame(render);
  };
  const render = (now) => {
    frame = null;
    if (!device.needsLevelPolling) {
      nextSample = -Infinity;
      paint();
      return;
    }
    // Keep the first audible sample responsive on high-refresh displays.
    // Once playback is audible, limit analyser reads to about 60 Hz.
    if (now >= nextSample - 1) {
      paint();
      const interval = 1000 / 60;
      const onset = nextSample === -Infinity && !ttsPct;
      nextSample = onset ? now : (now - nextSample >= interval ? now : nextSample) + interval;
    }
    schedule();
  };
  const unsubscribe = device.subscribeLevels(schedule);
  if (device.needsLevelPolling) schedule();
  else paint();
  return () => {
    unsubscribe();
    if (frame !== null) cancelAnimationFrame(frame);
    micBar.style.transform = ttsBar.style.transform = aura.style.transform = "";
  };
}

const talkModeLabels = { free: "自由麦", ptt: "按键", muted: "闭麦" };

function focusTextInput(node) {
  node?.focus({ preventScroll: true });
}

function isEditableTarget(el) {
  if (!el || typeof el !== "object") return false;
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el.isContentEditable) return true;
  return Boolean(el.closest?.("[contenteditable='true'], [role='textbox']"));
}

function useKeyboardInset(panelRef, drawer) {
  React.useEffect(() => {
    if ((drawer !== "text" && drawer !== "voice") || typeof window === "undefined" || isNativeKeyboardInset()) return;
    const vv = window.visualViewport;
    const panel = panelRef.current;
    if (!vv || !panel) return;
    // A late native inline inset takes precedence over this class. Cleanup
    // only removes the viewport measurement owned by this panel.
    const clearInset = () => {
      panel.classList.remove("has-viewport-inset");
      panel.style.removeProperty("--dvp-viewport-inset");
    };
    const updateInset = () => {
      if (isNativeKeyboardInset()) {
        clearInset();
        return;
      }
      const height = window.innerHeight;
      const viewportInset = Math.max(0, height - vv.height - vv.offsetTop);
      // Some hosts also shorten the panel. Only lift the input by the
      // portion of the keyboard that still overlaps the panel itself.
      const panelGap = viewportInset > 0 ? Math.max(0, height - panel.getBoundingClientRect().bottom) : 0;
      const inset = Math.max(0, viewportInset - panelGap);
      panel.style.setProperty("--dvp-viewport-inset", inset + "px");
      panel.classList.add("has-viewport-inset");
    };
    updateInset();
    vv.addEventListener("resize", updateInset);
    vv.addEventListener("scroll", updateInset);
    window.addEventListener("resize", updateInset);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updateInset);
    observer?.observe(panel);
    return () => {
      observer?.disconnect();
      vv.removeEventListener("resize", updateInset);
      vv.removeEventListener("scroll", updateInset);
      window.removeEventListener("resize", updateInset);
      clearInset();
    };
  }, [drawer]);
}

function usePushToTalk(phone, state, shown, drawer, studioTrigger, voiceTrigger) {
  const active = state.phase === "active";
  React.useEffect(() => {
    if (
      typeof window === "undefined" ||
      !active ||
      !state.media ||
      !shown ||
      state.talkMode !== "ptt" ||
      state.muted ||
      drawer === "text" || drawer === "voice"
    ) {
      return;
    }
    const onKeyDown = (e) => {
      if (e.code !== "Space" || e.ctrlKey || e.metaKey || e.altKey) return;
      const activeEl = typeof document !== "undefined" ? document.activeElement : null;
      if (isEditableTarget(e.target) || isEditableTarget(activeEl)) return;
      // Space on studio controls should activate the button, never the mic.
      if (e.target === studioTrigger.current || e.target === voiceTrigger.current || e.target?.closest?.(".dvp-studio")) return;
      e.preventDefault();
      if (!e.repeat) phone.pttStart();
    };
    const onKeyUp = (e) => {
      if (e.code !== "Space" || !phone.snapshot().pttActive) return;
      e.preventDefault();
      phone.pttStop();
    };
    const onStop = () => phone.pttStop();
    const onVisibility = () => {
      if (typeof document !== "undefined" && document.hidden) phone.pttStop();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onStop);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onStop);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      phone.pttStop();
    };
  }, [active, state.media, shown, state.talkMode, state.muted, drawer]);
}

function useScope(phone, selected, mode, busy, shown) {
  const [preview, setPreview] = React.useState(null);
  React.useEffect(() => {
    if (!shown || busy || !selected) {
      setPreview(null);
      return;
    }
    const ac = new AbortController();
    phone
      .preview(selected, mode, ac.signal)
      .then((info) => {
        if (!ac.signal.aborted) setPreview({ selected, mode, info });
      })
      .catch((err) => {
        if (!ac.signal.aborted) setPreview({ selected, mode, error: err.message });
      });
    return () => ac.abort();
  }, [shown, busy, selected, mode]);
  return shown && !busy && preview?.selected === selected && preview?.mode === mode ? preview : null;
}

function useStageInsets(runtime, shown, drawer, busy, showPttPill) {
  const stage = React.useRef(null);
  const hud = React.useRef(null);
  const bottom = React.useRef(null);
  React.useEffect(() => {
    if (!shown || !stage.current) return;
    // Only fixed controls affect framing. Captions never move the camera.
    const surface = stage.current, topBar = hud.current, lower = bottom.current;
    const measure = () => {
      const height = surface.clientHeight;
      if (!height) return;
      runtime.setInsets(
        topBar ? (topBar.offsetTop + topBar.offsetHeight) / height : 0,
        lower ? 1 - lower.offsetTop / height : 0,
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    for (const el of [surface, topBar, lower]) if (el) observer.observe(el);
    return () => observer.disconnect();
  }, [runtime, shown, drawer, busy, showPttPill]);
  return { stage, hud, bottom };
}

function useMeters(phone, state, shown) {
  const timerRef = React.useRef(null);
  const micBarRef = React.useRef(null);
  const ttsBarRef = React.useRef(null);
  const auraRef = React.useRef(null);
  const active = state.phase === "active";
  const meterDevice = shown && active && state.media ? phone.meterDevice : null;
  React.useEffect(() => {
    const clock = timerRef.current;
    if (!clock || !shown || !active || !state.startedAt) return;
    let timer;
    const tick = () => {
      const elapsed = Math.max(0, Date.now() - state.startedAt);
      clock.textContent = formatDuration(elapsed);
      timer = setTimeout(tick, 1000 - elapsed % 1000);
    };
    tick();
    return () => clearTimeout(timer);
  }, [shown, active, state.startedAt]);
  React.useEffect(() => {
    if (!meterDevice) return;
    return watchMeters(meterDevice, micBarRef.current, ttsBarRef.current, auraRef.current);
  }, [meterDevice]);
  return { timerRef, micBarRef, ttsBarRef, auraRef };
}

function renderHud({ shell, state, drawer, avatar, access, status, refs }) {
  const { phone, toggleDrawer } = shell;
  const { canOpenSession, canShowHistory } = access;
  const { studioTrigger, voiceTrigger, studioId, timerRef, hud } = refs;
  const active = state.phase === "active", busy = state.phase !== "idle";
  const [dotClass, phaseLabel] = status;
  const latencyLabel = active && state.firstAudioMs != null
    ? "首块播放调度 " + (state.firstAudioMs / 1000).toFixed(1) + "s"
    : "";
  const toastText =
    state.phase === "dialing"
      ? state.media
        ? "正在接通语音通道…"
        : "正在接通文字通道…"
      : state.notice && !routineNotices.has(state.notice)
        ? state.notice
        : "";
  const hasStudio = avatar.phase === "ready" || avatar.gestures.length > 0 ||
    avatar.expressions.some(e => e.category === "expression" || e.category === "outfit");
  const brief = state.speechMode !== "full";
  const change = state.speechChange;
  const confirmed = brief ? "精简" : "全文";
  const target = change?.mode === "full" ? "全文" : "精简";
  const speechAction = change
    ? change.failed
      ? target + "播报未同步，最后确认的是" + confirmed + "，点击重试"
      : "正在同步" + target + "播报，点击切换为" + (change.mode === "full" ? "精简" : "全文")
    : brief
      ? "当前为精简播报（每轮最多两句，详情留在聊天区），点击切换为全文朗读"
      : "当前为全文朗读，点击切换为精简播报";
  return h(
    "div",
    {
      ref: hud, className: "dvp-hud" + (state.cameraEnabled ? "" : " dvp-no-camera"),
      inert: drawer === "voice" || undefined,
      onPointerDown: (e) => e.stopPropagation(),
    },
    h("button", {
      type: "button", ref: voiceTrigger, className: "dvp-hud-btn dvp-voice-trigger",
      disabled: state.phase === "dialing", "aria-expanded": drawer === "voice",
      onClick: () => toggleDrawer("voice"),
    }, ICONS.wave(), "语音连接"),
    h(
      "div",
      {
        className: "dvp-hud-status",
        title: [phaseLabel, latencyLabel].filter(Boolean).join(" · ") || undefined,
      },
      h("span", { className: "dvp-dot " + dotClass }),
      phaseLabel && h("span", { className: "dvp-phase-text" }, phaseLabel),
      active && h("span", { className: "dvp-timer", ref: timerRef }, "00:00"),
    ),
    h(
      "div",
      { className: "dvp-hud-actions" },
      h(
        "button",
        {
          type: "button",
          className: "dvp-hud-btn dvp-speech-btn" + (change?.failed ? " is-unsynced" : brief ? " is-on" : ""),
          "aria-pressed": change ? "mixed" : brief,
          "aria-busy": change ? !change.failed : undefined,
          title: speechAction,
          "aria-label": speechAction,
          onClick: () => phone.setSpeechMode(change?.failed ? change.mode :
            (change?.mode || state.speechMode) === "full" ? "brief" : "full"),
        },
        change ? (change.failed ? "重试" : "同步") + target : confirmed,
      ),
      hasStudio &&
        h(
          "button",
          {
            type: "button",
            className: "dvp-hud-btn" + (drawer === "studio" ? " is-on" : ""),
            ref: studioTrigger,
            "aria-expanded": drawer === "studio",
            "aria-controls": drawer === "studio" ? studioId : undefined,
            title: "形象与镜头",
            "aria-label": "形象与镜头",
            onClick: () => toggleDrawer("studio"),
          },
          ICONS.sparkles(),
        ),
      canShowHistory &&
        h(
          "button",
          {
            type: "button",
            className: "dvp-hud-btn" + (drawer === "log" ? " is-on" : ""),
            title: "通话记录",
            "aria-label": "通话记录",
            onClick: () => toggleDrawer("log"),
          },
          ICONS.history(),
        ),
      active &&
        h(
          "button",
          {
            type: "button",
            className: "dvp-hud-btn" + (drawer === "tasks" ? " is-on" : ""),
            title: "后台子代理任务",
            "aria-label": "后台子代理任务",
            onClick: () => {
              const next = drawer !== "tasks";
              toggleDrawer("tasks");
              if (next) void phone.tasks();
            },
          },
          ICONS.tasks(),
        ),
      canOpenSession &&
        h(
          "button",
          {
            type: "button",
            className: "dvp-hud-btn",
            title: busy ? "查看本次语音对应的会话" : "查看上次语音对应的会话",
            "aria-label": busy ? "查看本次语音对应的会话" : "查看上次语音对应的会话",
            onClick: () => shell.workspace.openSession(state.sessionId),
          },
          ICONS.external(),
        ),
    ),
    toastText &&
      h("div", {
        className: "dvp-toast" + (toastText.startsWith("摄像头未开启：") ? " is-camera-error" : ""),
        role: "status",
        "aria-live": "polite",
      }, toastText),
  );
}

function renderCameraPip({ phone, state, drawer, cameraFolded, setCameraFolded, cameraPreview }) {
  const active = state.phase === "active";
  const flipAction = state.cameraFacing === "user" ? "切换到后置摄像头" : "切换到前置摄像头";
  return active && (state.cameraEnabled || state.cameraIssue) &&
    h(
      "div",
      { className: "dvp-camera-pip", inert: drawer === "voice" || undefined, onPointerDown: (e) => e.stopPropagation() },
      state.cameraEnabled && (cameraFolded
        ? h("button", {
            type: "button",
            className: "dvp-pip-btn",
            onClick: () => setCameraFolded(false),
          }, "展开预览")
        : h(
            "div",
            { className: "dvp-camera-frame" },
            h("span", { className: "dvp-camera-preview", ref: cameraPreview }),
            h(
              "div",
              { className: "dvp-camera-tools" },
              h("button", {
                type: "button",
                className: "dvp-pip-btn",
                title: flipAction,
                "aria-label": flipAction,
                disabled: state.cameraBusy,
                onClick: () => void phone.flipCamera(),
              }, ICONS.flip()),
              h("button", {
                type: "button",
                className: "dvp-pip-btn",
                title: "收起摄像头预览",
                "aria-label": "收起摄像头预览",
                onClick: () => setCameraFolded(true),
              }, ICONS.collapse()),
            ),
          )),
      state.cameraIssue && h("small", { className: "dvp-camera-issue", role: "status" }, state.cameraIssue),
    );
}

function renderCaptions(state, drawer) {
  const modalDrawer = ["studio", "log", "tasks", "voice"].includes(drawer);
  return !modalDrawer && (state.transcript || state.assistantText) && h(
    "div",
    { className: "dvp-captions" + (drawer === "text" ? " is-text-open" : "") },
    state.transcript &&
      h("div", { className: "dvp-cap dvp-cap-user", "aria-live": "polite" }, state.transcript),
    state.assistantText &&
      h("div", { className: "dvp-cap dvp-cap-ai", "aria-live": "polite" }, state.assistantText),
  );
}

function renderModeCard(mode, setMode, selected, scope, ref) {
  const scopeLine = !selected
    ? "请先在左侧打开一个项目会话"
    : scope?.error
      ? scope.error
      : mode === "resume" && scope?.info && !scope.info.sessionId
        ? "本项目还没打过独立语音，接通后会自动新建"
        : names[mode].hint;
  return h(
    "div",
    { ref, className: "dvp-mode-card", onPointerDown: (e) => e.stopPropagation() },
    h(
      "div",
      { className: "dvp-seg", role: "radiogroup", "aria-label": "通话会话模式" },
      Object.entries(names).map(([id, item]) =>
        h(
          "button",
          {
            key: id,
            type: "button",
            role: "radio",
            "aria-checked": mode === id,
            title: item.hint,
            className: "dvp-seg-btn" + (mode === id ? " is-active" : ""),
            onClick: () => setMode(id),
          },
          item.label,
        ),
      ),
    ),
    h("div", { className: "dvp-scope-line", title: scopeLine }, scopeLine),
  );
}

function renderStageFooter({ phone, state, selected, showPttPill, toggleDrawer, setCameraFolded, bottom }) {
  const active = state.phase === "active";
  const cameraAction = state.cameraBusy ? "取消并关闭摄像头" : state.cameraEnabled ? "关闭摄像头" : "开启本机摄像头";
  const showFloatingTextBtn = Boolean((selected || active) && state.phase !== "dialing");
  return (showPttPill || showFloatingTextBtn) &&
  h(
    "div",
    {
      ref: showPttPill ? bottom : null, className: "dvp-stage-footer",
      onPointerDown: (e) => e.stopPropagation(),
    },
    active &&
      h("button", {
        type: "button",
        className: "dvp-fab-camera" + (state.cameraEnabled ? " is-on" : ""),
        title: cameraAction,
        "aria-label": cameraAction,
        "aria-pressed": state.cameraEnabled,
        onClick: () => {
          setCameraFolded(false);
          void phone.toggleCamera();
        },
      }, state.cameraBusy ? ICONS.close() : ICONS.camera()),
    showPttPill &&
      h(
        "button",
        {
          type: "button",
          className: "dvp-ptt-pill" + (state.pttActive ? " is-holding" : ""),
          title: "按住说话（也可按住空格键）",
          onPointerDown: (e) => {
            if (e.button !== undefined && e.button !== 0) return;
            e.preventDefault();
            e.currentTarget.setPointerCapture?.(e.pointerId);
            phone.pttStart();
          },
          onPointerUp: (e) => {
            e.currentTarget.releasePointerCapture?.(e.pointerId);
            phone.pttStop();
          },
          onPointerCancel: () => phone.pttStop(),
          onLostPointerCapture: () => phone.pttStop(),
        },
        ICONS.mic(),
        state.pttActive ? "松开发送" : "按住说话",
      ),
    showFloatingTextBtn &&
      h(
        "button",
        {
          type: "button",
          className: "dvp-fab-text",
          title: active ? "文字输入 / 插话" : "文字输入对话",
          "aria-label": active ? "文字输入 / 插话" : "文字输入对话",
          onClick: () => toggleDrawer("text"),
        },
        ICONS.keyboard(),
      ),
  );
}

function renderSheets({ shell, state, drawer, selected, canOpenSession, avatar, studioTab, refs }) {
  const { phone, avatarRuntime, setDrawer } = shell;
  const { voiceTrigger, studioTrigger, studioId, logRef, bottom } = refs;
  const active = state.phase === "active";
  if (drawer === "voice") return h(VoiceSettings, {
    key: active ? "call-" + phone.callKey : "session-" + selected,
    anchor: selected, callKey: active ? phone.callKey : undefined, icons: ICONS,
    close: () => {
      setDrawer(null);
      window.requestAnimationFrame?.(() => voiceTrigger.current?.focus({ preventScroll: true }));
    },
  });
  if (drawer === "studio")
    return renderStudio(avatar, avatarRuntime, studioId, studioTab, studioTab => shell.update({ studioTab }), () => {
      setDrawer(null);
      studioTrigger.current?.focus({ preventScroll: true });
    }, bottom);

  const log = drawer === "log";
  if (!log && !(active && drawer === "tasks")) return null;
  const title = log ? "本通对话" +
    (state.history.length ? " (" + state.history.length + ")" : "") +
    (active && state.firstAudioMs != null ? " · 首块播放 " + (state.firstAudioMs / 1000).toFixed(1) + "s" : "")
    : "后台子代理任务";
  const empty = text => h("span", { style: { fontSize: 12, opacity: 0.72 } }, text);
  const history = () => state.history.length
    ? h("div", { className: "dvp-log" }, state.history.map(item =>
        h("div", {
          key: item.id,
          className: "dvp-log-item " + (item.role === "user" ? "dvp-log-user" : "dvp-log-ai"),
        }, item.text)))
    : empty("接通说话或打字后，这里会记下对话");
  const tasks = () => {
    if (!state.tasks) return empty("读取中…");
    if (!state.tasks.length) return empty("本通话尚无已派任务");
    return h("ul", { className: "dvp-tasks-list" }, state.tasks.map(t =>
      h("li", { key: t.run }, (labels[t.status] || t.status) + " · " + t.child.slice(0, 8) +
        (t.status === "running" ? "" : t.delivered ? " · 已回报" : " · 待核对"))));
  };
  return h("div", { ref: bottom, className: "dvp-sheet" },
    h("div", { className: "dvp-sheet-head" },
      h("span", { className: "dvp-sheet-title" }, title),
      h("div", { style: { display: "flex", alignItems: "center", gap: 4 } },
        log && canOpenSession && h("button", {
          type: "button", className: "dvp-chip", onClick: () => shell.workspace.openSession(state.sessionId),
        }, ICONS.external(), "语音会话"),
        !log && h("button", {
          type: "button", className: "dvp-chip", onClick: () => void phone.tasks(),
        }, "刷新"),
        h("button", {
          type: "button", className: "dvp-btn dvp-btn-icon", onClick: () => setDrawer(null),
        }, ICONS.close()))),
    h("div", { className: "dvp-sheet-body", ref: log ? logRef : null }, log ? history() : tasks()));
}

function renderTextBar({ phone, state, mode, selected, draft, setDraft, setDrawer, captions }) {
  const active = state.phase === "active", busy = state.phase !== "idle";
  const submit = (e) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    if (active) {
      phone.text(text);
      setDraft("");
    } else if (!busy && selected) {
      setDraft("");
      void phone.dial(selected, mode, false, text);
    }
  };
  return h(
    "form",
    {
      onSubmit: submit,
      className: "dvp-text-bar",
      onPointerDown: (e) => e.stopPropagation(),
    },
    captions,
    h("input", {
      className: "dvp-text-input",
      value: draft,
      onChange: (e) => setDraft(e.target.value),
      onKeyDown: (e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          setDrawer(null);
        }
      },
      placeholder: active
        ? state.media
          ? "文字插话（回车发送）…"
          : "继续输入文字（回车发送）…"
        : "输入文字直接对话（回车发送）…",
      "aria-label": "文字输入",
      maxLength: 5000,
      ref: focusTextInput,
    }),
    h(
      "button",
      {
        type: "submit",
        disabled: !draft.trim() || state.phase === "dialing" || (!active && !selected),
        className: "dvp-text-send",
      },
      "发送",
    ),
    h(
      "button",
      {
        type: "button",
        className: "dvp-btn dvp-btn-icon",
        title: "收起文字输入",
        "aria-label": "收起文字输入",
        onClick: () => setDrawer(null),
      },
      ICONS.close(),
    ),
  );
}

function renderDock({ phone, state, selected, mode, drawer, setDrawer, talkMode, micBarRef, ttsBarRef }) {
  const active = state.phase === "active", busy = state.phase !== "idle";
  const voiceCall = active && state.media;
  const nextTalkMode = talkMode === "free" ? "ptt"
    : voiceCall && talkMode === "ptt" ? "muted" : "free";
  const modeAction = "当前为" + talkModeLabels[talkMode] + "，点击切换为" + talkModeLabels[nextTalkMode];
  const toggleTalkMode = () => {
    if (nextTalkMode === "muted") {
      phone.mute();
      return;
    }
    phone.setTalkMode(nextTalkMode);
    if (talkMode === "muted") phone.mute();
  };
  return h(
    "footer",
    { className: "dvp-dock" },
    h(
      "div",
      { className: "dvp-meter-strip", "aria-hidden": "true" },
      active && state.media && h(
        React.Fragment,
        null,
        h("div", { className: "dvp-meter-half" }, h("div", { ref: micBarRef, className: "dvp-meter-fill dvp-meter-mic" })),
        h("div", { className: "dvp-meter-half" }, h("div", { ref: ttsBarRef, className: "dvp-meter-fill dvp-meter-tts" })),
      ),
    ),
    h(
      "div",
      { className: "dvp-controls" },
      h(
        "button",
        {
          type: "button",
          className:
            "dvp-btn dvp-btn-mode" + (talkMode === "muted" ? " dvp-btn-muted" : talkMode === "ptt" ? " is-ptt" : ""),
          title: modeAction,
          "aria-label": modeAction,
          onClick: toggleTalkMode,
        },
        talkMode === "muted" ? ICONS.micOff() : ICONS.mic(),
        talkModeLabels[talkMode],
      ),
      active &&
        h(
          "button",
          {
            type: "button",
            className:
              "dvp-btn dvp-btn-ghost dvp-btn-interrupt" +
              (state.speaking || state.thinking ? " is-ready" : ""),
            title: "立即打断当前回复",
            onClick: () => phone.interrupt(),
          },
          ICONS.hand(),
          "打断",
        ),
      !busy
        ? h(
            "button",
            {
              type: "button",
              className: "dvp-btn dvp-btn-dial",
              disabled: !selected,
              onClick: () => {
                if (drawer === "text") setDrawer(null);
                void phone.dial(selected, mode, true);
              },
            },
            ICONS.phone(),
            "开始通话",
          )
        : h(
            "button",
            {
              type: "button",
              className: "dvp-btn dvp-btn-hangup",
              onClick: () => phone.end(),
            },
            ICONS.hangup(),
            state.phase === "dialing" ? "取消拨号" : state.media ? "挂断" : "结束",
          ),
    ),
  );
}

function createPanel(shell) {
  const { phone, avatarRuntime, toggleDrawer, setDrawer } = shell;
  return function Panel({ sessionId, useTabInfo } = {}) {
    const state = React.useSyncExternalStore(phone.subscribe, phone.snapshot, phone.snapshot);
    const avatar = React.useSyncExternalStore(avatarRuntime.subscribe, avatarRuntime.getState, avatarRuntime.getState);
    const view = React.useSyncExternalStore(shell.subscribe, shell.snapshot, shell.snapshot);
    const { mode, cameraFolded, studioTab } = view;
    const selected = shell.useAnchor();
    const tab = useTabInfo?.().tab;
    const owner = sessionId ?? selected;
    const tabVisible = owner === selected && tab?.visible !== false;
    const panelRef = React.useRef(null);
    const [shown, setShown] = React.useState(false);
    React.useEffect(() => tabVisible ? shell.follow(owner) : undefined, [owner, tabVisible]);
    React.useEffect(() => {
      if (tabVisible && panelRef.current) return shell.watchPanel(panelRef.current, setShown);
      setShown(false);
    }, [tabVisible]);

    const busy = state.phase !== "idle", active = state.phase === "active";
    const scope = useScope(phone, selected, mode, busy, shown && tabVisible);
    const access = historyAccess(state, scope, selected);
    const drawer = view.drawer === "log" && !access.canShowHistory ? null : view.drawer;
    React.useEffect(() => {
      if (!tabVisible) return;
      if ((view.drawer === "tasks" && !active) || (view.drawer === "log" && access.closeLog))
        setDrawer(null);
    }, [tabVisible, view.drawer, active, access.closeLog]);

    const talkMode = active && state.media && state.muted ? "muted" : state.talkMode;
    const showPttPill = active && state.media && talkMode === "ptt";
    const [draft, setDraft] = shell.useDraft(tab?.signal ?? panelRef, owner);
    const cameraDevice = shown && state.cameraEnabled ? phone.cameraDevice : null;
    const cameraPreview = React.useCallback(node => shell.preview(panelRef, cameraDevice, node), [cameraDevice]);
    const setCameraFolded = cameraFolded => shell.update({ cameraFolded });
    const refs = {
      studioTrigger: React.useRef(null), voiceTrigger: React.useRef(null), studioId: React.useId(),
      logRef: React.useRef(null),
      ...useStageInsets(avatarRuntime, shown && tabVisible, drawer, busy, showPttPill),
      ...useMeters(phone, state, shown),
    };
    useKeyboardInset(panelRef, drawer);
    usePushToTalk(phone, state, shown, drawer, refs.studioTrigger, refs.voiceTrigger);
    React.useEffect(() => {
      const log = refs.logRef.current;
      if (drawer === "log" && log) log.scrollTop = log.scrollHeight;
    }, [drawer, state.history]);

    const status = panelStatus(state);
    const captions = renderCaptions(state, drawer);
    return h("section", { className: "dvp-panel", ref: panelRef, "aria-label": "Live2DCall" },
      h("div", { className: "dvp-stage", ref: refs.stage },
        h("div", { className: "dvp-aura " + status[0], ref: refs.auraRef }),
        tabVisible && h(Avatar, { runtime: avatarRuntime }),
        renderHud({ shell, state, drawer, avatar, access, status, refs }),
        renderCameraPip({ phone, state, drawer, cameraFolded, setCameraFolded, cameraPreview }),
        drawer !== "text" && captions,
        !busy && !drawer && renderModeCard(mode, mode => shell.update({ mode }), selected, scope, refs.bottom),
        !drawer && renderStageFooter({ phone, state, selected, showPttPill, toggleDrawer, setCameraFolded, bottom: refs.bottom }),
        tabVisible && renderSheets({ shell, state, drawer, selected, canOpenSession: access.canOpenSession, avatar, studioTab, refs })),
      drawer === "text" && renderTextBar({ phone, state, mode, selected, draft, setDraft, setDrawer, captions }),
      (drawer !== "voice" || busy) && renderDock({ phone, state, selected, mode, drawer, setDrawer, talkMode, micBarRef: refs.micBarRef, ttsBarRef: refs.ttsBarRef }));
  };
}

module.exports = { createPanel };
