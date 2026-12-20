"use strict";

const DIRECT = "@direct";
const protocols = {
  asr: [
    ["openai-multipart-asr", "OpenAI 兼容 · 表单上传", "/v1/audio/transcriptions"],
    ["wav-body-asr", "WAV 音频上传", "/v1/audio/transcriptions"],
    ["paraformer-stream", "Paraformer · 流式分片", "/v1/audio/stream/chunk"],
  ],
  tts: [
    ["http-pcm-tts", "OpenAI 兼容 · PCM 流", "/v1/audio/speech"],
    ["http-wav-tts", "OpenAI 兼容 · WAV 文件", "/v1/audio/speech"],
  ],
};
const aliases = { "multipart-asr": "openai-multipart-asr", "stream-asr": "paraformer-stream", "stream-pcm": "http-pcm-tts" };
const canonical = adapter => aliases[adapter] || adapter;
const protocol = (role, adapter) => protocols[role].find(row => row[0] === canonical(adapter));

function initialDraft(section, choice) {
  const source = choice ?? (section.next ? section.choice || "" : DIRECT);
  const current = source === (section.choice || "") ? section.next : null;
  const c = current || section.choices.find(item => item.id === source).connection;
  return { ...c, choice: source, auth: c.authenticated ? "keep" : "none", secret: "" };
}

function changeProtocol(role, draft, adapter) {
  const previous = protocol(role, draft.adapter);
  const next = protocol(role, adapter);
  const patch = { adapter, supportsModel: role === "tts" || adapter === "openai-multipart-asr" };
  if (previous && next && draft.path === previous[2] && previous[2] !== next[2]) {
    patch.path = next[2];
    // Handle an entire endpoint pasted into the base field before switching.
    const base = draft.baseUrl?.trim().replace(/\/$/, "");
    if (base?.endsWith(previous[2])) patch.baseUrl = base.slice(0, -previous[2].length);
  }
  return patch;
}

// Keep the preview consistent with the Host join, without ever echoing a
// URL that might contain a pasted password or query string.
function destination(draft) {
  if (draft.via !== "http") return draft.address + " · " + draft.path;
  try {
    const base = draft.baseUrl.trim(), path = draft.path.trim();
    if (!/^https?:\/\/[^/\s]+/iu.test(base) || !/^\/(?!\/)/.test(path) ||
        /[?#@=\\]|%(?:25)*(?:23|3f|40|3d|0a|0d|5c)/iu.test(base + path) || /\s/u.test(path)) return "";
    const url = new URL(base);
    if (url.username || url.password) return "";
    const prefix = url.pathname.replace(/\/$/, "");
    url.pathname = path !== "/" && prefix.endsWith(path) ? prefix : prefix + path;
    return url.href;
  } catch { return ""; }
}

function formPayload(section, role, draft) {
  const fields = {
    ...(draft.via === "http" && { baseUrl: draft.baseUrl.trim() }),
    path: draft.path.trim(),
    ...(draft.supportsModel !== false && { model: draft.model.trim() }),
    ...(role === "tts" && { voice: draft.voice.trim() }),
  };
  const body = { role, fields, revision: section.revision };
  if (!section.choices) return body;
  Object.assign(body, { version: 2, choice: draft.choice });
  Object.assign(fields, {
    adapter: draft.adapter, sampleRate: Number(draft.sampleRate), timeoutMs: Number(draft.timeoutMs),
  });
  if (role === "asr") {
    if (draft.supportsModel) fields.language = draft.language.trim();
    if (canonical(draft.adapter) !== "paraformer-stream") fields.textField = draft.textField.trim();
  }
  if (draft.choice === DIRECT) {
    body.auth = draft.auth;
    if (draft.auth === "replace") body.secret = draft.secret.trim();
  }
  return body;
}

module.exports = { DIRECT, protocols, canonical, protocol, initialDraft, changeProtocol, destination, formPayload };
