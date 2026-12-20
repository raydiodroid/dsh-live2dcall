import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { PhoneError } from "./error.mjs";
import { settingsSnapshot, checkBinding, destinationKey, UNBOUND_CREDENTIAL_MSG } from "./local-settings.mjs";
import { adapters } from "./adapters.mjs";
import { SPEECH_MODES } from "./reply-coordinator.mjs";
import { DEFAULT_BRIEF_CHARS } from "./brief-budget.mjs";
import { HEARTBEAT_INTERVAL_MS } from "./call-contract.mjs";
import { resolveAsrEnhancements } from "./asr-text.mjs";
import { defaultAudio, audioFields } from "./audio-settings.mjs";
import { isAbsolute } from "node:path";

const defaultNames = {
  asr: "voice-asr",
  tts: "voice-tts",
  dialogue: "dsh-default",
  transport: "dsh-fetch",
};
const defaultConnections = {
  "voice-asr": {
    adapter: "openai-multipart-asr",
    path: "/v1/audio/transcriptions",
    model: "whisper-1",
    language: "auto",
    sampleRate: 16000,
    timeoutMs: 15000,
  },
  "voice-tts": {
    adapter: "http-pcm-tts",
    path: "/v1/audio/speech",
    model: "tts-1",
    voice: "alloy",
    sampleRate: 24000,
    timeoutMs: 20000,
  },
  "dsh-default": {
    adapter: "dsh-session",
    model: "auto",
    providerPrefix: "*",
  },
  "dsh-fetch": { adapter: "dsh-auth-fetch" },
};
export { defaultAudio };
const defaultSpeech = {
  mode: "brief",
  maxChars: DEFAULT_BRIEF_CHARS,
  heartbeatMs: HEARTBEAT_INTERVAL_MS,
};

export function validId(value) {
  return typeof value === "string" && /^[\w.-]{1,160}$/.test(value);
}
function check(ok, message) {
  if (!ok) throw new PhoneError(422, message);
}
function number(value, min, max, label) {
  check(
    Number.isFinite(value) && value >= min && value <= max,
    label + " 超出范围",
  );
}
function localAddress(host) {
  if (host === "localhost" || host === "::1") return true;
  if (isIP(host) === 6) return /^(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):/i.test(host);
  if (isIP(host) !== 4) return false;
  const [a, b] = host.split(".").map(Number);
  return (
    a === 127 ||
    a === 10 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}
function mediaURL(c, allowed) {
  if (!c.baseUrl && !c.socketPath)
    throw new PhoneError(
      422,
      "请打开电话里的「语音连接」，填写识别和合成服务地址",
    );
  check(
    typeof c.path === "string" &&
      /^\/(?!\/)/.test(c.path) &&
      !/[?#\\\s]/.test(c.path),
    "媒体请求路径无效",
  );
  check(!(c.baseUrl && c.socketPath), "每个媒体连接只选一种地址");
  if (c.socketPath)
    check(
      typeof c.socketPath === "string" && isAbsolute(c.socketPath),
      "Unix Socket 需要绝对路径",
    );
  let base;
  try {
    base = new URL(c.baseUrl || "http://localhost");
  } catch {
    throw new PhoneError(422, "媒体服务地址无效");
  }
  const host = base.hostname.replace(/^\[|\]$/g, "");
  check(
    ["http:", "https:"].includes(base.protocol) &&
      !base.username &&
      !base.password &&
      !base.search &&
      !base.hash,
    "媒体地址须为无凭据的 HTTP(S) 地址",
  );
  check(
    localAddress(host) || (Array.isArray(allowed) && allowed.includes(host)),
    "媒体地址未在 Host 的自有服务允许清单内，请使用本机或私网 IP，或让宿主管理员将域名加入 allowedHosts",
  );
  if (c.credentialRef)
    check(/^[A-Za-z_][A-Za-z0-9_]*$/.test(c.credentialRef), "凭据引用名称无效");
  // Users often paste a complete endpoint. Match the entire path (never
  // just "/v1") so a reverse proxy's own prefix survives.
  const prefix = base.pathname.replace(/\/$/u, "");
  base.pathname = c.path !== "/" && prefix.endsWith(c.path) ? prefix : prefix + c.path;
  return base.href;
}

function selectConnection(settings, workspaceId, key) {
  const names = {
    ...defaultNames,
    ...settings.defaults,
    ...settings.workspaces?.[workspaceId],
  };
  const supplied = settings.connections || {};
  let name = names[key];
  // A single custom name is unambiguous. Never route audio by declaration order.
  if (
    (key === "asr" || key === "tts") &&
    !Object.hasOwn(supplied, name) &&
    settings.defaults?.[key] === undefined &&
    settings.workspaces?.[workspaceId]?.[key] === undefined
  ) {
    const candidates = Object.entries(supplied).filter(
      ([, val]) => val && typeof val === "object" && Object.hasOwn(adapters[key], val.adapter),
    );
    check(candidates.length <= 1, "存在多个 " + key + " 连接，请在 defaults 或 workspaces 显式指定");
    if (candidates.length) name = candidates[0][0];
  }
  check(
    validId(name) &&
      (Object.hasOwn(supplied, name) ||
        Object.hasOwn(defaultConnections, name)),
    "未找到连接 " + key,
  );
  checkBinding(supplied[name]);
  const c = structuredClone({
    ...defaultConnections[defaultNames[key]],
    ...defaultConnections[name],
    ...supplied[name],
  });
  if (
    key === "dialogue" &&
    supplied[name]?.providerId !== undefined &&
    supplied[name]?.providerPrefix === undefined
  )
    delete c.providerPrefix;
  check(
    typeof c.adapter === "string" && Object.hasOwn(adapters[key], c.adapter),
    "不支持的 " + key + " 协议",
  );
  if (key === "asr" && adapters.asr[c.adapter].stream && supplied[name]?.path === undefined)
    c.path = "/v1/audio/stream/chunk";
  return { name, connection: c };
}

// Bind project edits to the selected Host configuration. A name, endpoint,
// model or authentication change must not redirect a newly configured service.
export const DIRECT = "@direct";

// Credentials written by the project editor have an opaque random ID.
// Resolve only within their original project, role and HTTP origin.
export function projectKeyRef(workspaceId, role, edit) {
  if (edit?.choice !== DIRECT || !edit.keyId || !edit.baseUrl) return;
  const identity = [workspaceId, role, new URL(edit.baseUrl).origin, edit.keyId];
  return "LIVE2DCALL_" + createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

export function voiceSource(settings, workspaceId, role, choice = "") {
  if (choice && choice !== DIRECT) {
    const registry = settings.connections || {};
    check(validId(choice) && Object.hasOwn(registry, choice) &&
      Object.hasOwn(adapters[role], registry[choice]?.adapter), "此服务已不可用，请重新选择");
    settings = { ...settings, workspaces: { [workspaceId]: { [role]: choice } } };
  }
  const { name, connection: c } = choice === DIRECT
    ? { name: DIRECT, connection: { ...defaultConnections[defaultNames[role]] } }
    : selectConnection(settings, workspaceId, role);
  if (c.endpointRef) {
    const endpoints = settings.endpoints || {};
    check(validId(c.endpointRef) && Object.hasOwn(endpoints, c.endpointRef), "未找到自有服务地址引用");
    check(!c.baseUrl && !c.socketPath && !c.ssh, "请只选择命名端点或直接地址");
    const endpoint = endpoints[c.endpointRef];
    check(endpoint && typeof endpoint === "object", "命名端点无效");
    checkBinding(endpoint);
    c.baseUrl = endpoint.baseUrl;
    c.socketPath = endpoint.socketPath;
    c.ssh = structuredClone(endpoint.ssh);
    c.credentialRef ??= endpoint.credentialRef;
  }
  check(!c.credentialRef || destinationKey(c, settings.endpoints), UNBOUND_CREDENTIAL_MSG);
  const source = createHash("sha256").update(JSON.stringify([
    workspaceId, role, name, c.adapter, c.endpointRef, c.baseUrl, c.socketPath,
    c.ssh?.host, c.ssh?.port, c.path, c.model, c.voice, c.credentialRef || false,
  ])).digest("hex");
  return { name, connection: c, source, workspaceId, allowed: settings.allowedHosts || [] };
}

export function resolveVoice(base, role, edit, allowEmpty = false) {
  const { name, connection, source, allowed } = base;
  const c = { ...connection, name };
  const customized = edit?.source === source;
  if (customized) {
    if (edit.adapter !== undefined) {
      check(Object.hasOwn(adapters[role], edit.adapter), "不支持的语音协议");
      c.adapter = edit.adapter;
    }
    for (const key of ["sampleRate", "timeoutMs", ...(role === "asr" ? ["language", "textField"] : [])])
      if (edit[key] !== undefined) c[key] = edit[key];
    // Recheck the same restrictions on every dial, including stored edits.
    if (edit.baseUrl !== undefined) {
      check(!c.ssh && !c.socketPath, "SSH 与 Unix Socket 由宿主管理");
      if (c.credentialRef) {
        check(c.baseUrl, "请先在宿主指定凭据绑定的服务地址");
        const original = mediaURL(c, allowed);
        const changed = mediaURL({ ...c, baseUrl: edit.baseUrl }, allowed);
        check(new URL(original).origin === new URL(changed).origin,
          "此连接使用宿主凭据，不能更改协议、主机或端口。请在宿主配置新服务及其凭据。");
      }
      c.baseUrl = edit.baseUrl;
    }
    if (edit.path !== undefined) c.path = edit.path;
    if (edit.model !== undefined && adapters[role][c.adapter].supportsModel) c.model = edit.model;
    if (role === "tts" && edit.voice !== undefined) c.voice = edit.voice;
    if (edit.keyId) {
      check(name === DIRECT && edit.choice === DIRECT && !!c.baseUrl, "请重新设置本项目的服务密钥");
      c.credentialRef = projectKeyRef(base.workspaceId, role, edit);
    }
  }
  if (c.ssh) {
    check(!c.baseUrl && !c.socketPath && typeof c.ssh.host === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(c.ssh.host), "SSH 端点需要本机已有的主机别名");
    check(Number.isInteger(c.ssh.port) && c.ssh.port >= 1 && c.ssh.port <= 65535, "SSH 远端端口无效");
    c.url = mediaURL({ ...c, baseUrl: "http://localhost" }, allowed);
  } else if (allowEmpty && !c.baseUrl && !c.socketPath) {
    // Expose a blank form on a fresh installation. Never trust a supplied url.
    c.url = null;
  } else c.url = mediaURL(c, allowed);
  number(c.sampleRate, 8000, 48000, role + " 采样率");
  number(c.timeoutMs, 500, 120000, role + " 超时");
  check(Number.isInteger(c.sampleRate) && typeof c.model === "string" && !!c.model, role + " 模型或音频格式无效");
  if (role === "tts") check(typeof c.voice === "string" && !!c.voice, "请配置 TTS 声线");
  return c;
}

export function resolveSettings(settings, workspaceId, withAudio, edits) {
  settings = settingsSnapshot(settings);
  const output = {};
  for (const key of Object.keys(defaultNames)) {
    if (key === "asr" || key === "tts") {
      // Text trials expose no upstream configuration and never need to
      // resolve a destination, protocol, credential, or media permission.
      output[key] = withAudio ? resolveVoice(voiceSource(settings, workspaceId, key, edits?.[key]?.choice), key, edits?.[key])
        : { ...defaultConnections[defaultNames[key]] };
    } else output[key] = selectConnection(settings, workspaceId, key).connection;
  }
  if (withAudio) {
    const enhanced = resolveAsrEnhancements(settings, workspaceId, output.asr);
    if (enhanced.prompt) output.asr.prompt = enhanced.prompt;
    else delete output.asr.prompt;
    if (enhanced.glossary) output.asr.glossary = enhanced.glossary;
    else delete output.asr.glossary;
    delete output.asr.hotwords;
  }
  check(
    typeof output.dialogue.model === "string" && !!output.dialogue.model,
    "请配置对话模型",
  );
  check(
    !!(output.dialogue.providerId || output.dialogue.providerPrefix),
    "请选择获准的 DSH 模型路由",
  );
  if (output.dialogue.reasoningEffort !== undefined) {
    check(
      ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(
        output.dialogue.reasoningEffort,
      ),
      "dialogue.reasoningEffort 无效",
    );
  }
  const audio = { ...defaultAudio, ...settings.audio };
  if (withAudio) for (const [key, [, min, max]] of Object.entries(audioFields)) {
    number(audio[key], min, max, key);
  }
  if (withAudio) check(audio.preRollMs >= audio.confirmMs, "起音缓冲应覆盖确认窗口");
  const speech = { ...defaultSpeech, ...settings.speech };
  check(SPEECH_MODES.includes(speech.mode), "speech.mode 只能是 brief 或 full");
  number(speech.maxChars, 60, 1200, "speech.maxChars");
  number(speech.heartbeatMs, 0, 120000, "speech.heartbeatMs");
  return { ...output, audio, speech };
}
export function providerMatches(route, provider) {
  return (
    typeof provider === "string" &&
    !!provider &&
    (route.providerId
      ? provider === route.providerId
      : route.providerPrefix === "*" || provider.startsWith(route.providerPrefix))
  );
}
