"use strict";
const React = require("react");
const { host } = require("./api.cjs");
const { DIRECT, protocol, initialDraft, formPayload } = require("./voice-form.cjs");
const { voiceEditor } = require("./voice-editor.cjs");
const { AudioPanel } = require("./audio-panel.cjs");
const { VoiceTrial } = require("./voice-trial.cjs");
const h = React.createElement;
const titles = { asr: "语音识别", tts: "语音合成" };

function connectionDetails(c, role) {
  const via = c.via === "ssh" ? "SSH 隧道" : c.via === "socket" ? "Unix Socket"
    : !c.address ? "HTTP(S)" : c.address.startsWith("https:") ? "HTTPS 直连" : "HTTP 直连";
  const rows = [
    ["模型", c.supportsModel === false ? "服务端选择" : c.model], ...(c.voice ? [["声线", c.voice]] : []),
    ["协议", protocol(role, c.adapter)?.[1] || c.adapter],
    ["连接", [c.name === DIRECT ? "自定义" : c.endpoint || c.name, via, c.authenticated && "已配置鉴权"].filter(Boolean).join(" · ")],
  ];
  return h(React.Fragment, null,
    h("div", { className: "dvp-voice-address" },
      c.via === "http" ? c.address || "尚未配置服务地址" : c.address + "\n" + c.path),
    h("dl", null, rows.map(([label, value]) =>
      h(React.Fragment, { key: label }, h("dt", null, label), h("dd", null, value)))));
}

function VoiceSettings({ anchor, callKey, close, icons }) {
  const [devices, setDevices] = React.useState(false);
  const [view, setView] = React.useState(null);
  const [role, setRole] = React.useState(null);
  const [draft, setDraft] = React.useState(null);
  const [error, setError] = React.useState("");
  const [saved, setSaved] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [reload, setReload] = React.useState(0);
  const [requests] = React.useState({});
  const scope = callKey ? "" : "?anchor=" + encodeURIComponent(anchor);
  React.useEffect(() => {
    const ac = new AbortController();
    host("voice" + scope, { key: callKey, signal: ac.signal })
      .then(res => res.json())
      .then(result => { if (!ac.signal.aborted) setView(result); })
      .catch(err => { if (!ac.signal.aborted) setError(err.message); });
    return () => { ac.abort(); requests.save?.abort(); };
  }, [scope, callKey, reload]);
  const cancel = () => { setRole(null); setDraft(null); setError(""); setBusy(false); };
  const refresh = () => {
    cancel(); setSaved(""); setView(null); setReload(n => n + 1);
  };
  const save = async (key, body) => {
    if (busy || requests.save) return;
    const ac = requests.save = new AbortController();
    setSaving(true);
    setError("");
    try {
      const result = await host("voice/save" + scope, {
        key: callKey, signal: ac.signal, headers: { "x-dsh-voice-settings": "1" },
        body: body || { role: key, fields: null, revision: view[key].revision },
      });
      const updated = await result.json();
      if (ac.signal.aborted) return;
      setView(updated);
      setSaved(titles[key] + (body ? "已保存" : "已恢复宿主设置"));
      cancel();
    } catch (err) { if (!ac.signal.aborted) setError(err.message); }
    finally {
      requests.save = null;
      if (!ac.signal.aborted) setSaving(false);
    }
  };
  const problem = error && h("div", { role: "alert",
    ref: el => { el?.scrollIntoView?.({ block: "nearest" }); }, className: "dvp-voice-error" },
    error, " ", h("button", { type: "button", disabled: busy, onClick: refresh }, "重新读取"));
  const payload = () => formPayload(view[role], role, draft);
  const card = key => {
    const section = view[key];
    const { next, live, liveError, customized, error: issue } = section;
    const editing = role === key;
    const title = titles[key];
    const canEdit = next || section.choices?.length;
    const configured = !!next?.address;
    const edit = () => {
      setSaved(""); setError(""); setDraft(initialDraft(section)); setRole(key);
    };
    const reset = h("button", { type: "button", className: "dvp-voice-reset",
      disabled: saving || busy, onClick: () => save(key) }, "恢复宿主设置");
    return h("section", { className: "dvp-voice-card", "data-role": key, key, "aria-label": title },
      h("div", { className: "dvp-voice-title" },
        key === "asr" ? icons.mic() : icons.speaker(),
        h("strong", null, title), key.toUpperCase(),
        !editing && canEdit && h("button", {
          type: "button", disabled: saving, "aria-label": "编辑" + title, onClick: edit,
        }, icons.edit(), configured ? "编辑与测试" : "去配置")),
      liveError && h("p", { className: "dvp-voice-error" }, liveError),
      !editing && live && h(React.Fragment, null,
        h("p", { className: "dvp-voice-live" }, "本次通话"), connectionDetails(live, key),
        next && h("p", { className: "dvp-voice-note" }, "重拨后使用")),
      !editing && issue && h("p", { className: "dvp-voice-error" }, issue),
      !editing && issue && customized && reset,
      !editing && next && (configured ? connectionDetails(next, key)
        : h("p", { className: "dvp-voice-sub" }, key === "asr"
          ? "把麦克风录音转成文字。填写服务地址后，可试录并查看识别结果。"
          : "把回答读出来。填写服务地址和声线后，可输入文字试听。")),
      !editing && !live && next && customized && h("p", { className: "dvp-voice-note" }, "已为此项目单独设置"),
      editing && h(React.Fragment, null,
        voiceEditor({ role, section, draft, locked: saving || busy,
          update: value => { setDraft(value); setError(""); } }),
        section.choices && h(VoiceTrial, { key: draft.choice, role, scope, callKey, draft,
          active: view.inCall, payload, onBusy: setBusy, saving }),
        problem,
        h("div", { className: "dvp-voice-actions" },
          customized && reset,
          h("button", { type: "button", onClick: cancel, disabled: saving }, "取消"),
          h("button", { type: "submit", className: "dvp-voice-save", disabled: saving || busy },
            saving ? "保存中…" : "保存"))));
  };
  return h("section", {
    className: "dvp-voice", "data-idle": !callKey, "aria-label": "语音连接",
    onPointerDown: e => e.stopPropagation(),
    onKeyDown: e => {
      e.stopPropagation();
      if (e.key === "Escape" && !saving && !e.nativeEvent.isComposing) role ? cancel() : close();
    },
  },
  h("div", { className: "dvp-voice-head" }, icons.wave(),
    h("strong", null, "语音连接"),
    h("button", { type: "button", "aria-label": "关闭语音连接", autoFocus: true, disabled: saving, onClick: close }, icons.close())),
  !role && h("div", { className: "dvp-voice-tabs", role: "group", "aria-label": "设置分类" },
    ["语音服务", "音频设备"].map((name, i) => h("button", { type: "button", key: name,
      "aria-pressed": devices === Boolean(i), disabled: saving, onClick: () => setDevices(Boolean(i)) }, name))),
  devices ? h(AudioPanel, { active: view?.inCall ?? !!callKey, audio: view?.audio, icons }) :
  h(role ? "form" : "div", {
    className: "dvp-voice-body", key: role || "overview",
    onInvalid: e => { const group = e.target.closest("details"); if (group) group.open = true; },
    onSubmit: role ? e => { e.preventDefault(); if (!saving && !busy) void save(role, payload()); } : undefined,
  }, !view ? problem || "正在读取语音连接…" : h(React.Fragment, null,
    h("p", { className: "dvp-voice-sub" }, view.project, " · 仅对本项目生效"),
    !role && problem,
    view.inCall && h("p", { className: "dvp-voice-live", role: "status" }, "本次通话继续使用原连接，挂断重拨后生效。"),
    saved && h("p", { className: "dvp-voice-note", role: "status" }, saved + (view.inCall ? "" : "，下次拨号生效")),
    role ? card(role) : ["asr", "tts"].map(card),
    !role && !saved && !view.inCall && h("p", { className: "dvp-voice-sub" }, "更改将在下次拨号时生效。"))));
}
module.exports = { VoiceSettings };
