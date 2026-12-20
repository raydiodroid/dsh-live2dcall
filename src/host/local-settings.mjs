import { readFileSync, statSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { PhoneError } from "./error.mjs";

export const UNBOUND_CREDENTIAL_MSG = "请在声明凭据的同一层配置中绑定服务地址或命名端点";
const addressFields = ["baseUrl", "socketPath", "endpointRef", "ssh"];
const unbound = Symbol("unbound credential");

export function destinationKey(entry, endpoints) {
  const target = entry?.endpointRef ? endpoints?.[entry.endpointRef] : entry;
  if (!target) return;
  if (target.ssh) {
    const { host, port } = target.ssh;
    if (host && port) return `ssh:${host}:${port}`;
    return;
  }
  if (target.socketPath) return "socket:" + target.socketPath;
  try {
    const url = new URL(target.baseUrl);
    if (url.protocol === "http:" || url.protocol === "https:") return url.origin;
  } catch { /* The selected connection is validated during resolution. */ }
}

export function checkBinding(entry) {
  if (entry?.[unbound])
    throw new PhoneError(422, UNBOUND_CREDENTIAL_MSG);
}

function mergeEntries(local, host, key, endpoints) {
  const lower = local[key] || {};
  const upper = host[key] || {};
  return Object.fromEntries(Object.keys({ ...lower, ...upper }).map(name => {
    const before = lower[name];
    const override = upper[name] || {};
    const base = { ...before };
    if (addressFields.some(field => override[field] !== undefined))
      for (const field of addressFields) delete base[field];
    if (key === "connections") {
      if (override.providerId !== undefined) delete base.providerPrefix;
      if (override.providerPrefix !== undefined) delete base.providerId;
    }
    const entry = { ...base, ...override };
    if (entry.credentialRef && key !== "workspaces") {
      // Authorize only the destination named in the credential's own layer.
      // A bad entry must not prevent inspecting or editing the other service.
      const owner = override.credentialRef !== undefined ? host : local;
      const bound = destinationKey(owner[key][name], key === "connections" ? owner.endpoints : undefined);
      if (!bound) entry[unbound] = true;
      else if (bound !== destinationKey(entry, endpoints)) delete entry.credentialRef;
    }
    return [name, entry];
  }));
}

function value(item) {
  return typeof item?.get === "function" ? item.get() : item;
}

const connectionFields = ["defaults", "workspaces", "connections", "endpoints", "allowedHosts", "audio", "speech", "asr"];
export function settingsSnapshot(config, verify = false) {
  if (typeof config.snapshot === "function") return config.snapshot(verify);
  return Object.fromEntries(connectionFields.map(key => [key, value(config[key])]));
}

function mergeAsrScope(lower, upper) {
  const a = lower && typeof lower === "object" && !Array.isArray(lower) ? lower : {};
  const b = upper && typeof upper === "object" && !Array.isArray(upper) ? upper : {};
  const out = { ...a, ...b };
  if (Array.isArray(a.hotwords) || Array.isArray(b.hotwords))
    out.hotwords = [...new Set([...(Array.isArray(a.hotwords) ? a.hotwords : []), ...(Array.isArray(b.hotwords) ? b.hotwords : [])])];
  if ((a.glossary && typeof a.glossary === "object") || (b.glossary && typeof b.glossary === "object"))
    out.glossary = { ...(a.glossary || {}), ...(b.glossary || {}) };
  return out;
}

function mergeAsr(localAsr, hostAsr) {
  const merged = mergeAsrScope(localAsr, hostAsr);
  const lw = localAsr?.workspaces && typeof localAsr.workspaces === "object" ? localAsr.workspaces : {};
  const hw = hostAsr?.workspaces && typeof hostAsr.workspaces === "object" ? hostAsr.workspaces : {};
  const ids = Object.keys({ ...lw, ...hw });
  if (ids.length)
    merged.workspaces = Object.fromEntries(ids.map(id => [id, mergeAsrScope(lw[id], hw[id])]));
  return merged;
}

function mergeSettings(local, host) {
  const endpoints = mergeEntries(local, host, "endpoints");
  const strings = list => Array.isArray(list) ? list : [];
  return {
    endpoints,
    connections: mergeEntries(local, host, "connections", endpoints),
    workspaces: mergeEntries(local, host, "workspaces"),
    allowedHosts: [...new Set([...strings(local.allowedHosts), ...strings(host.allowedHosts)])],
    defaults: { ...local.defaults, ...host.defaults },
    audio: { ...local.audio, ...host.audio },
    speech: { ...local.speech, ...host.speech },
    asr: mergeAsr(local.asr, host.asr),
  };
}

export async function localSettings(config) {
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  const primaryFile = join(home, "dsh-live2dcall", "settings.json");
  const legacyFile = join(home, "dsh-voice-phone", "settings.json");
  let activeFile = primaryFile;
  let local = null;
  let lastMtime = -1;
  try {
    const [info, raw] = await Promise.all([stat(primaryFile), readFile(primaryFile, "utf8")]);
    local = JSON.parse(raw);
    lastMtime = info.mtimeMs;
  } catch (e) {
    if (e.code !== "ENOENT")
      throw new Error("电话本机 settings.json 无法读取或解析");
    // Auto-migrate legacy $DSH_HOME/dsh-voice-phone/settings.json on first run.
    try {
      const [info, raw] = await Promise.all([stat(legacyFile), readFile(legacyFile, "utf8")]);
      local = JSON.parse(raw);
      try {
        await mkdir(dirname(primaryFile), { recursive: true, mode: 0o700 });
        await writeFile(primaryFile, raw, { flag: "wx", mode: 0o600 });
        lastMtime = (await stat(primaryFile)).mtimeMs;
        activeFile = primaryFile;
      } catch {
        // Fallback to reading legacyFile if primary dir is read-only or created concurrently.
        try {
          const [curInfo, curRaw] = await Promise.all([stat(primaryFile), readFile(primaryFile, "utf8")]);
          local = JSON.parse(curRaw);
          lastMtime = curInfo.mtimeMs;
          activeFile = primaryFile;
        } catch {
          lastMtime = info.mtimeMs;
          activeFile = legacyFile;
        }
      }
    } catch (legacyErr) {
      if (legacyErr.code !== "ENOENT")
        throw new Error("电话本机 settings.json 无法读取或解析");
    }
  }
  const currentLocal = (verify = false) => {
    try {
      // A save can span a file replacement. Verify the file directly after
      // storage commits, without a second stat or poisoning the mtime cache.
      if (verify) return JSON.parse(readFileSync(activeFile, "utf8")) || {};
      const mtime = statSync(activeFile).mtimeMs;
      if (mtime !== lastMtime) {
        local = JSON.parse(readFileSync(activeFile, "utf8"));
        lastMtime = mtime;
      }
    } catch (e) {
      if (e?.code !== "ENOENT")
        throw new PhoneError(422, "电话本机 settings.json 无法读取或解析");
      local = null;
      lastMtime = -1;
    }
    return local || {};
  };
  const snapshot = verify => mergeSettings(currentLocal(verify), settingsSnapshot(config));
  return {
    snapshot,
    avatar: { get: () => ({ ...currentLocal().avatar, ...value(config.avatar) }) },
    allowedHosts: { get: () => snapshot().allowedHosts },
  };
}
