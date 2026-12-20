"use strict";
const React = require("react");
const { DIRECT, protocols, canonical, initialDraft, changeProtocol, destination } = require("./voice-form.cjs");
const h = React.createElement;

function voiceEditor({ role, section, draft, update, locked }) {
  const change = patch => update({ ...draft, ...patch });
  const input = (field, label, props = {}) => h("label", { key: field }, label,
    h("input", {
      value: draft[field] ?? "", required: true, spellCheck: false, autoComplete: "off",
      autoCapitalize: "none", disabled: locked, maxLength: ["model","voice"].includes(field) ? 256 : 2048,
      onChange: e => change({ [field]: e.target.value }), ...props,
    }));
  const select = (label, value, options, fn) => h("label", null, label,
    h("select", { "aria-label": label, value, disabled: locked, onChange: e => fn(e.target.value) },
      options.map(([id, text]) => h("option", { key: id, value: id }, text))));
  const extended = !!section.choices;
  const direct = draft.choice === DIRECT;
  const preview = destination(draft);
  const http = draft.via === "http";
  const hostKey = draft.authenticated && !direct;
  const asr = role === "asr";
  const info = !http ? "由宿主管理 · " + draft.address
    : hostKey ? "已关联宿主密钥。切换主机、端口或 HTTP 协议时，请改用自定义直连。"
      : "可使用本机、私网或宿主已允许的地址。请勿把密钥填进网址。";
  return h(React.Fragment, null,
    extended && select("服务来源", draft.choice, section.choices.map(({ id, connection }) =>
      [id, id === DIRECT ? "自定义直连 · 可填写密钥" : id || "跟随宿主 · " + connection.name]),
      value => update(initialDraft(section, value))),
    extended && select("接口协议", canonical(draft.adapter), protocols[role],
      value => change(changeProtocol(role, draft, value))),
    h("p", { className: "dvp-voice-sub" }, info),
    http && input("baseUrl", "服务地址", {
      type: "url", inputMode: "url", placeholder: asr ? "http://127.0.0.1:10096" : "http://127.0.0.1:8099",
    }),
    input("path", "请求路径", { placeholder: "/v1/audio/…" }),
    http && draft.baseUrl && h("div", { className: "dvp-endpoint" },
      h("span", null, "实际请求地址"), h("code", null, preview || "请检查服务地址和路径，路径应以 / 开头")),
    h("div", { className: "dvp-voice-grid" },
      draft.supportsModel !== false ? input("model", "模型") : h("p", { className: "dvp-voice-sub" }, "此协议由服务端选择模型"),
      !asr && input("voice", "声线")),
    extended && direct && select("鉴权方式", draft.auth, [
      ...(draft.authenticated ? [["keep", "沿用已保存的密钥"]] : []),
      ["none", draft.authenticated ? "无需鉴权 · 保存后移除密钥" : "无需鉴权"],
      ["replace", draft.authenticated ? "更换 API 密钥" : "填写 API 密钥"],
    ], auth => change({ auth, secret: "" })),
    extended && http && !direct && !hostKey && h("button", {
      type: "button", disabled: locked, className: "dvp-to-direct",
      onClick: () => change({ choice: DIRECT, auth: "replace", secret: "", authenticated: false }),
    }, "使用自定义密钥"),
    direct && draft.auth === "replace" && h(React.Fragment, null,
      input("secret", "API 密钥", { type: "password", autoComplete: "new-password", placeholder: "仅填写密钥，无需 Bearer 前缀" }),
      h("p", { className: "dvp-voice-sub" }, "保存时交给宿主的凭据服务。密钥只用于本项目的此项服务。")),
    direct && draft.auth !== "none" && preview.startsWith("http:") &&
      h("p", { className: "dvp-voice-live" }, "此连接使用明文 HTTP。发送密钥前请确认网络可信，建议使用 HTTPS。"),
    extended && h("details", { className: "dvp-voice-extra" },
      h("summary", null, "高级参数 · " + (draft.sampleRate || "—") + " Hz"),
      h("div", { className: "dvp-voice-grid" },
        input("sampleRate", "采样率 (Hz)", { type: "number", min: 8000, max: 48000, step: 1 }),
        input("timeoutMs", "超时 (ms)", { type: "number", min: 500, max: 120000, step: 1 }),
        asr && draft.supportsModel && input("language", "语言代码", { required: false, maxLength: 32, placeholder: "留空则不发送" }),
        asr && canonical(draft.adapter) !== "paraformer-stream" && input("textField", "文字字段", { maxLength: 64 })),
      h("p", { className: "dvp-voice-sub" }, asr
        ? "使用单声道 PCM16。采样率应与识别服务的输入要求一致。"
        : "使用单声道 PCM16。请填写服务实际输出的采样率，避免变调或无法播放。")));
}
module.exports = { voiceEditor };
