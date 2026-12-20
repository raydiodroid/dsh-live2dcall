"use strict";
const React = require("react");
const { getNativeAudio } = require("./bridges.cjs");
const { defaultAudio, audioFields } = require("../host/audio-settings.mjs");
const { preferences, readAudio, saveAudio, switches } = require("./audio-preferences.cjs");
const { playPreview, listDevices, testTone } = require("./audio-preview.cjs");
const { useTrial, useRecording, feedbackNode } = require("./voice-trial.cjs");
const h = React.createElement;

const labels = {
  echoCancellation: "回声消除", noiseSuppression: "降噪", autoGainControl: "自动增益",
  threshold: "说话阈值", bargeInThreshold: "插话阈值", confirmMs: "起音确认",
  bargeInConfirmMs: "插话确认", preRollMs: "起音缓冲", silenceMs: "停顿收尾",
  chunkMs: "流式分片", maxUtteranceMs: "单次发言上限",
};
const profiles = [
  ["跟随宿主", {}],
  ["轻声说话", { threshold: 0.009, bargeInThreshold: 0.034, confirmMs: 90, bargeInConfirmMs: 190 }],
  ["嘈杂环境", { threshold: 0.024, bargeInThreshold: 0.072, confirmMs: 170, bargeInConfirmMs: 350 }],
];

function useDeviceList(media) {
  const [devices, setDevices] = React.useState([]);
  const [issue, setIssue] = React.useState("");
  const sequence = React.useRef(0);
  const refresh = async (signal, request = false) => {
    const seq = ++sequence.current;
    const next = await listDevices(media, signal, request);
    if (signal.aborted || seq !== sequence.current) return;
    setIssue("");
    setDevices(next);
  };
  React.useEffect(() => {
    if (!media?.enumerateDevices) return;
    const ac = new AbortController();
    const update = () => refresh(ac.signal).catch(() => {
      if (!ac.signal.aborted) setIssue("暂时无法读取设备名称，请检查系统权限。");
    });
    update();
    media.addEventListener?.("devicechange", update);
    return () => {
      ac.abort();
      media.removeEventListener?.("devicechange", update);
    };
  }, [media]);
  return { devices, issue, refresh };
}

function detectorFields(audio, draft, update, disabled) {
  const values = draft.detector, apply = detector => update({ detector });
  const profile = profiles.find(([, preset]) => Object.keys(preset).length === Object.keys(values).length &&
    Object.entries(preset).every(([k, value]) => Number(values[k]) === value));
  return h("section", { className: "dvp-voice-card" },
    h("div", { className: "dvp-voice-title" }, h("strong", null, "自由麦与插话")),
    h("div", { className: "dvp-profiles" }, profiles.map(([name, preset]) =>
      h("button", { key: name, type: "button", "aria-pressed": profile?.[0] === name,
        disabled, onClick: () => apply({ ...preset }) }, name))),
    h("p", { className: "dvp-voice-sub" },
      profile ? "轻声模式更易触发，嘈杂模式需要更明确的持续人声。" : "正在使用自定义参数。切换模式会替换下方参数。"),
    h("details", { className: "dvp-voice-extra" },
      h("summary", null, "调整检测参数"),
      h("p", { className: "dvp-voice-sub" }, "留空沿用宿主值。阈值越低越灵敏，确认越久越不容易误触。缓冲会自动覆盖两个确认窗口。"),
      h("div", { className: "dvp-voice-grid" },
        Object.entries(audioFields).map(([key, [, min, limit]]) => {
          const ms = key.endsWith("Ms");
          const max = key === "maxUtteranceMs" ? audio[key] : limit;
          const label = labels[key] + (ms ? " (ms)" : "");
          return h("label", { key }, label, h("input", {
            type: "number", inputMode: ms ? "numeric" : "decimal", min, max, step: "any", disabled,
            placeholder: String(audio[key]), value: values[key] ?? "", title: min + " – " + max,
            onChange: e => {
              const next = { ...values };
              if (e.target.value === "") delete next[key];
              else next[key] = e.target.value;
              apply(next);
            },
          }));
        })),
      h("p", { className: "dvp-voice-sub" }, "发言时长受宿主限制，当前最多 " + audio.maxUtteranceMs / 1000 + " 秒。")));
}

function AudioPanel({ active, audio = defaultAudio, icons }) {
  const native = !!getNativeAudio();
  const media = !native && globalThis.navigator?.mediaDevices;
  const canList = !!media?.enumerateDevices;
  const output = canList && !!(globalThis.AudioContext || globalThis.webkitAudioContext)?.prototype.setSinkId;
  const supported = media?.getSupportedConstraints?.() || {};
  const { devices, issue, refresh } = useDeviceList(media);
  const [draft, setDraft] = React.useState(readAudio);
  const missingOutput = !native && !output && draft.outputId;
  const missingInput = !native && !canList && draft.inputId;
  const [notice, setNotice] = React.useState("");
  const trial = useTrial();
  const { controls } = useRecording(trial, draft);
  const locked = !!trial.stage;
  const [area, setArea] = React.useState("mic");
  const update = change => {
    trial.clear();
    setDraft({ ...draft, ...change });
    setNotice("有更改尚未保存");
  };
  const save = e => {
    e.preventDefault();
    if (locked) return;
    const detector = Object.fromEntries(Object.entries(draft.detector).map(([k,v]) => [k, Number(v)]));
    const stored = saveAudio({ ...draft, detector });
    setDraft(readAudio());
    setNotice(stored ? "已保存到本机，下次通话生效" : "无法写入本机存储，仅在当前页面生效");
  };
  const authorize = () => {
    setArea("mic");
    return trial.start("授权", async signal => {
      await refresh(signal, true);
      return "已刷新设备列表";
    });
  };
  const tone = () => {
    setArea("speaker");
    return trial.start("试音", async signal => {
      await playPreview(testTone, signal, draft);
      return draft.volume ? "已播放两声提示音，请确认能否听清" : "播放音量为零，请调高后重试";
    });
  };
  const picker = (kind, name, label) => {
    const available = devices.filter(d => d.kind === kind && d.deviceId !== "default");
    const current = draft[name];
    const missing = current && !available.some(d => d.deviceId === current);
    return h(React.Fragment, null, h("label", null, label, h("select", {
      "aria-label": label, value: current, disabled: locked,
      onChange: e => update({ [name]: e.target.value }),
    },
    h("option", { value: "" }, "系统默认"),
    missing && h("option", { value: current }, "所选设备暂不可见"),
    available.map((device, i) => h("option", { key: device.deviceId, value: device.deviceId },
      device.label || label + " " + (i + 1))))),
    missing && h("p", { className: "dvp-voice-live" }, "请授权并刷新，或切回系统默认。"));
  };
  const slider = (name, label, min, max) => {
    const value = Math.round(draft[name] * 100);
    return h("label", { className: "dvp-gain" },
      h("span", null, label, h("output", null, value + "%")),
      h("input", { type: "range", min, max, value, disabled: locked, "aria-label": label,
        "aria-valuetext": value + "%", onChange: e => update({ [name]: Number(e.target.value) / 100 }) }));
  };
  const testArea = trial.stage === "试音" ? "speaker" : locked ? "mic" : area;
  return h("form", { className: "dvp-device-form", onSubmit: save,
    onInvalid: e => { const group = e.target.closest("details"); if (group) group.open = true; } },
    h("div", { className: "dvp-voice-body" },
      h("p", { className: "dvp-voice-sub" }, "此设备上的所有项目共用。可以先测试，再保存。"),
      active && h("p", { className: "dvp-voice-live" }, "通话中暂停测试，保存后重拨生效。"),
      h("section", { className: "dvp-voice-card" },
        h("div", { className: "dvp-voice-title" }, icons.mic(), h("strong", null, "麦克风"),
          canList && media.getUserMedia && h("button", { type: "button", disabled: locked || active,
            onClick: authorize }, "授权并刷新")),
        issue && h("p", { className: "dvp-voice-error" }, issue),
        canList ? picker("audioinput", "inputId", "输入设备")
          : h("p", { className: "dvp-voice-sub" }, "输入由系统管理，请在系统设置中选择麦克风。"),
        missingInput && h("button", { type: "button", disabled: locked,
          onClick: () => update({ inputId: "" }) }, "改用系统默认麦克风"),
        slider("micGain", "麦克风增益", 10, 200),
        canList && h("div", { className: "dvp-filters" }, switches.map(name =>
          h("label", { key: name }, h("input", { type: "checkbox", checked: !!supported[name] && draft[name],
            disabled: locked || !supported[name], onChange: e => update({ [name]: e.target.checked }) }),
          labels[name], !supported[name] && "（不可用）"))),
        !active && h(React.Fragment, null,
          h("p", { className: "dvp-voice-sub" }, "本地录制最多 6 秒，可观察电平并回听。录音不会上传。"),
          trial.stage !== "试音" && h("div", { className: "dvp-trial-actions", onClick: () => setArea("mic") }, controls),
          testArea === "mic" && feedbackNode(trial.feedback))),
      h("section", { className: "dvp-voice-card", "data-role": "tts" },
        h("div", { className: "dvp-voice-title" }, icons.speaker(), h("strong", null, "扬声器与耳机")),
        output ? picker("audiooutput", "outputId", "输出设备")
          : h("p", { className: "dvp-voice-sub" }, "此环境使用系统音频路由，请在系统中选择耳机或扬声器。"),
        missingOutput && h("button", { type: "button", disabled: locked,
          onClick: () => update({ outputId: "" }) }, "改用系统默认输出"),
        slider("volume", "播放音量", 0, 100),
        !active && h("button", { type: "button", disabled: locked && trial.stage !== "试音",
          onClick: trial.stage === "试音" ? trial.stop : tone }, trial.stage === "试音" ? "停止测试" : "播放测试音"),
        testArea === "speaker" && feedbackNode(trial.feedback)),
      detectorFields(audio, draft, update, locked)),
    h("div", { className: "dvp-device-footer" },
      notice && h("p", { role: "status", className: "dvp-voice-sub" }, notice),
      h("div", { className: "dvp-voice-actions" },
        h("button", { type: "button", disabled: locked, className: "dvp-voice-reset", onClick: () => update(preferences()) }, "恢复默认"),
        h("button", { type: "submit", className: "dvp-voice-save", disabled: locked }, "保存设备设置"))));
}

module.exports = { AudioPanel };
