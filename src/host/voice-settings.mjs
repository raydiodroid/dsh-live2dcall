import { createHash, randomUUID } from "node:crypto";
import { PhoneError } from "./error.mjs";
import { DIRECT, projectKeyRef, resolveVoice, voiceSource } from "./config.mjs";
import { audioDefaults } from "./audio-settings.mjs";
import { adapters } from "./adapters.mjs";
import { settingsSnapshot } from "./local-settings.mjs";
import { warnFailure } from "./dsh-adapter.mjs";
import { testVoice } from "./voice-test.mjs";

const roles = ["asr", "tts"];
const record = value => value && typeof value === "object" && !Array.isArray(value);
const invalid = () => new PhoneError(422, "语音连接的字段或格式无效");
const conflict = () => new PhoneError(409, "语音连接已变化，请重新读取后再保存");

// Only copy displayable values. In particular, never serialize a connection,
// endpoint, credentials result, raw URL or the temporary SSH tunnel path.
function safeField(key, value) {
  if (typeof value !== "string" || !value.trim() || /[\u0000-\u001f\u007f]/u.test(value))
    throw invalid();
  if (key === "model" || key === "voice") {
    if (value.length > 256 || !/^[\p{L}\p{M}\p{N}._:+ /()\-]+$/u.test(value) || value.includes("://"))
      throw new PhoneError(422, "请填写有效的模型或声线名称");
  } else if (value.length > 2048 || /[?#@=\\]|%(?:25)*(?:23|3f|40|3d|0a|0d|5c)/iu.test(value)) {
    throw new PhoneError(422, "地址和路径不能包含凭据、查询参数或片段");
  }
  return value;
}

function publicBase(value) {
  if (!value) return "";
  const url = new URL(safeField("baseUrl", value));
  return url.pathname === "/" ? url.origin : url.href;
}

function publicConnection(c, role) {
  const via = c.ssh ? "ssh" : c.socketPath ? "socket" : "http";
  const baseUrl = via === "http" ? publicBase(c.baseUrl) : "";
  const address = c.ssh ? c.ssh.host + ":" + c.ssh.port
    : c.socketPath ? safeField("socketPath", c.socketPath) : c.url;
  return {
    name: c.name, adapter: c.adapter, via, address, baseUrl,
    sampleRate: c.sampleRate, timeoutMs: c.timeoutMs,
    ...(role === "asr" ? {
      language: c.language ? safeField("language", c.language) : "",
      textField: safeField("textField", c.textField || "text"),
    } : {}),
    path: safeField("path", c.path), model: safeField("model", c.model),
    ...(role === "tts" ? { voice: safeField("voice", c.voice) } : {}),
    ...(c.endpointRef ? { endpoint: c.endpointRef } : {}),
    authenticated: Boolean(c.credentialRef), supportsModel: adapters[role][c.adapter].supportsModel,
  };
}

// Derive the menu and the revision from one snapshot. Never expose the
// underlying endpoint or any identifier for a credential. Even a broken
// default can be recovered by selecting a valid source or a new direct URL.
function catalog(settings, workspaceId, role, edit) {
  const bases = new Map(), choices = [], versions = [];
  const ids = ["", ...Object.keys(settings.connections || {}).filter(name =>
    Object.hasOwn(adapters[role], settings.connections[name]?.adapter)), DIRECT];
  for (const id of new Set(ids)) {
    try {
      const base = voiceSource(settings, workspaceId, role, id);
      bases.set(id, base);
      const { sampleRate, timeoutMs, language, textField } = base.connection;
      versions.push([id, base.source, sampleRate, timeoutMs, language, textField]);
      const connection = publicConnection(resolveVoice(base, role, null, true), role);
      if (id && id === bases.get("")?.name && id !== edit?.choice) continue;
      choices.push({ id, connection });
    } catch {
      // Only the selected source should surface an error.
    }
  }
  const revision = createHash("sha256").update(JSON.stringify([workspaceId, role, versions, edit])).digest("hex");
  return { bases, choices, revision };
}

function view(settings, workspaceId, role, edit, current) {
  const { choices, revision } = catalog(settings, workspaceId, role, edit);
  const result = { choices, revision, choice: edit?.choice ?? "", customized: !!edit };
  if (current) {
    try { result.live = publicConnection(current, role); }
    catch { result.liveError = "本次通话的连接包含无法显示的字段"; }
  }
  try {
    const base = voiceSource(settings, workspaceId, role, result.choice);
    result.customized = edit?.source === base.source;
    result.next = publicConnection(resolveVoice(base, role, edit, true), role);
    if (JSON.stringify(result.live) === JSON.stringify(result.next)) delete result.live;
  } catch (e) {
    result.error = e instanceof PhoneError ? e.message : "请检查宿主的语音连接配置";
  }
  return result;
}

function advancedFields(edit, original, role, fields, adapter) {
  for (const key of ["sampleRate", "timeoutMs"]) {
    if (!Number.isSafeInteger(fields[key])) throw invalid();
    if (fields[key] !== original[key]) edit[key] = fields[key];
  }
  if (adapter !== original.adapter) edit.adapter = adapter;
  if (role === "asr") {
    const { language, textField } = fields;
    if (language !== undefined) {
      if (typeof language !== "string" || !/^[a-zA-Z0-9_-]{0,32}$/.test(language))
        throw new PhoneError(422, "识别语言请填语言代码或留空");
      if (language !== original.language) edit.language = language;
    }
    if (textField !== undefined) {
      if (typeof textField !== "string" || !/^[\p{L}\p{N}_.-]{1,64}$/u.test(textField))
        throw new PhoneError(422, "请填写识别结果的文字字段");
      if (textField !== (original.textField || "text")) edit.textField = textField;
    }
  }
}

function connectionEdit(base, data, old) {
  const { role, fields, choice = "" } = data;
  if (!record(fields)) throw invalid();
  const original = base.connection, extended = data.version === 2;
  if (!extended && (old?.choice || old?.adapter || old?.keyId)) throw conflict();
  const adapter = extended ? fields.adapter : original.adapter;
  if (typeof adapter !== "string" || !Object.hasOwn(adapters[role], adapter)) throw invalid();
  const definition = adapters[role][adapter];
  const strings = ["path"];
  if (definition.supportsModel) strings.push("model");
  if (role === "tts") strings.push("voice");
  if (!original.socketPath && !original.ssh) strings.push("baseUrl");
  const keys = new Set(strings);
  if (extended) {
    for (const key of ["adapter","sampleRate","timeoutMs"]) keys.add(key);
    if (role === "asr" && definition.supportsModel) keys.add("language");
    if (role === "asr" && !definition.stream) keys.add("textField");
  } else if (!definition.supportsModel && fields.model === original.model) {
    keys.add("model"); // An old form may echo the unmodified server model.
  }
  if (Object.keys(fields).some(key => !keys.has(key))) throw invalid();
  const edit = { source: base.source, ...(choice && { choice }) };
  if (extended) advancedFields(edit, original, role, fields, adapter);
  else if (old?.source === base.source) {
    for (const k of ["sampleRate","timeoutMs","language","textField"]) if (old[k] !== undefined) edit[k] = old[k];
  }
  for (const key of strings) {
    const value = safeField(key, fields[key]).trim();
    if (key === "baseUrl" && !/^https?:\/\/[^/\s]+/iu.test(value))
      throw new PhoneError(422, "请填写以 http:// 或 https:// 开头的服务地址");
    if (value !== (key === "baseUrl" ? publicBase(original.baseUrl) : original[key])) edit[key] = value;
  }
  // Validate the destination (including Host credentials and policy) before
  // accessing the credentials service or accepting a project key.
  const effective = resolveVoice(base, role, edit);
  publicConnection(effective, role);
  if (choice === DIRECT) {
    if (data.auth === "replace") {
      if (typeof data.secret !== "string" || !/^[\x21-\x7e]{1,2048}$/.test(data.secret))
        throw new PhoneError(422, "请填写有效的服务密钥，不要包含空格或鉴权前缀");
      edit.keyId = randomUUID();
    } else if (data.auth === "keep") {
      if (!old?.keyId || old.choice !== DIRECT || old.source !== base.source ||
          new URL(old.baseUrl).origin !== new URL(effective.url).origin)
        throw new PhoneError(422, "更换服务后请重新填写密钥，或选择无需鉴权");
      edit.keyId = old.keyId;
    } else if (data.auth !== "none") throw invalid();
  } else if (data.auth !== undefined) throw invalid();
  if (data.secret !== undefined && data.auth !== "replace") throw invalid();
  return Object.keys(edit).length > 1 ? edit : null;
}

function prepare(settings, workspaceId, data, previous, testing) {
  if (!record(data) || !roles.includes(data.role)) throw invalid();
  const allowed = ["role","revision","fields"];
  if (data.version === 2) allowed.push("version","choice","auth","secret");
  if (testing) allowed.push("sample");
  if (Object.keys(data).some(key => !allowed.includes(key))) throw invalid();
  const { role, fields, choice = "" } = data;
  const { bases, revision } = catalog(settings, workspaceId, role, previous);
  if (revision !== data.revision) throw conflict();
  if (fields === null && !testing) {
    if (data.auth !== undefined || data.secret !== undefined || choice) throw invalid();
    return { edit: null };
  }
  const base = bases.get(choice);
  if (!base) throw new PhoneError(422, "请选择当前可用的语音连接");
  const edit = connectionEdit(base, data, previous);
  return { edit, connection: resolveVoice(base, role, edit) };
}

async function removeKey(calls, ref) {
  try {
    await calls.credentials().unset(ref);
  } catch (error) { warnFailure(calls.ctx, "voice.keyCleanup", error); }
}

function retireKey(calls, role, ref) {
  const call = calls.active;
  if (call?.media && !call.abort.signal.aborted && call.config[role].credentialRef === ref)
    call.abort.signal.addEventListener("abort", () => void removeKey(calls, ref), { once: true });
  else return removeKey(calls, ref);
}

export function voiceSettings(calls) {
  function scope(req) {
    const key = req.headers.get("x-dsh-phone-call");
    if (key !== null) {
      const c = calls.get(key, false);
      return { workspaceId: c.workspaceId, project: c.project, current: c.media ? c.config : null };
    }
    const anchor = new URL(req.url).searchParams.get("anchor");
    return calls.preview(anchor, "current");
  }
  const read = ({ workspaceId, project, current }, settings = settingsSnapshot(calls.config)) => {
    const edits = calls.voiceEdits.get(workspaceId);
    return {
      project, inCall: Boolean(current), audio: audioDefaults(settings.audio),
      asr: view(settings, workspaceId, "asr", edits?.asr, current?.asr),
      tts: view(settings, workspaceId, "tts", edits?.tts, current?.tts),
    };
  };
  let testing = false;
  return {
    get: req => read(scope(req)),
    async test(req, data) {
      if (testing) throw new PhoneError(409, "已有语音测试正在进行");
      const { workspaceId } = scope(req);
      const previous = calls.voiceEdits.get(workspaceId);
      const { connection } = prepare(settingsSnapshot(calls.config), workspaceId, data, previous?.[data?.role], true);
      testing = true;
      try {
        return await testVoice(calls, req.signal, connection, data);
      } finally { testing = false; }
    },
    async save(req, data) {
      if (calls.voiceWrite) throw conflict();
      const pending = write(req, data);
      calls.voiceWrite = pending;
      try { return await pending; }
      finally { calls.voiceWrite = undefined; }
    },
  };
  async function write(req, data) {
    const signal = calls.shutdown ? AbortSignal.any([req.signal, calls.shutdown.signal]) : req.signal;
    signal.throwIfAborted();
    const target = scope(req);
    const { workspaceId } = target, role = data?.role;
    const previous = calls.voiceEdits.get(workspaceId) || {};
    const { edit } = prepare(settingsSnapshot(calls.config), workspaceId, data, previous[role], false);
    const edits = { ...previous };
    if (edit) edits[role] = edit;
    else delete edits[role];
    const oldRef = projectKeyRef(workspaceId, role, previous[role]);
    const newRef = projectKeyRef(workspaceId, role, edit);
    let created = false, saved = false;
    try {
      if (newRef && newRef !== oldRef) {
        const store = calls.credentials();
        if (!store?.set || !store?.unset || !store?.resolve)
          throw new PhoneError(503, "宿主暂不支持保存密钥，请选择已配置的连接");
        await store.set(newRef, data.secret);
        created = true;
      }
      signal.throwIfAborted();
      await calls.voiceEdits.put(workspaceId, edits);
      let after;
      try {
        signal.throwIfAborted();
        after = settingsSnapshot(calls.config, true);
        if (scope(req).workspaceId !== workspaceId ||
            catalog(after, workspaceId, role, previous[role]).revision !== data.revision) throw conflict();
        if (edit) resolveVoice(voiceSource(after, workspaceId, role, edit.choice), role, edit);
      } catch {
        await calls.voiceEdits.put(workspaceId, previous);
        throw conflict();
      }
      saved = true;
      if (oldRef && oldRef !== newRef) await retireKey(calls, role, oldRef);
      return read(target, after);
    } catch (e) {
      if (created && !saved) await removeKey(calls, newRef);
      if (e instanceof PhoneError || e?.name === "AbortError") throw e;
      throw new PhoneError(503, "语音连接未保存，请检查宿主存储后重试");
    }
  }
}
