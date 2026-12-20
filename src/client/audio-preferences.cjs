"use strict";
const { audioFields } = require("../host/audio-settings.mjs");
const { storageGet, storageSet, cancelable } = require("./platform.cjs");

const key = "dvp:audio-devices:v1";
const switches = ["echoCancellation", "noiseSuppression", "autoGainControl"];
const identity = id => typeof id === "string" && id.length <= 512 && !/[\x00-\x1f]/.test(id) ? id : "";
const bounded = (value, min, max) => Number.isFinite(value) && min <= value && value <= max;
let session;

function preferences(raw) {
  const prefs = {
    inputId: identity(raw?.inputId), outputId: identity(raw?.outputId),
    volume: bounded(raw?.volume, 0, 1) ? raw.volume : 1,
    micGain: bounded(raw?.micGain, 0.1, 2) ? raw.micGain : 1,
    detector: {},
  };
  for (const name of switches) prefs[name] = raw?.[name] !== false;
  for (const [name, [, min, max]] of Object.entries(audioFields)) {
    const value = raw?.detector?.[name];
    if (bounded(value, min, max)) prefs.detector[name] = value;
  }
  return prefs;
}

function readAudio() {
  return preferences(session ?? storageGet(key, JSON.parse));
}
function saveAudio(value) {
  const clean = preferences(value);
  storageSet(key, clean, JSON.stringify);
  const stored = storageGet(key) === JSON.stringify(clean);
  session = stored ? undefined : clean;
  return stored;
}

// Dial keeps the Host's hard upload limit and takes a per-call snapshot.
// Leaving a field blank means follow the current Host, including hot reloads.
function effectiveAudio(config, prefs) {
  const result = { ...config, ...prefs?.detector };
  if (Number.isFinite(config?.maxUtteranceMs))
    result.maxUtteranceMs = Math.min(result.maxUtteranceMs, config.maxUtteranceMs);
  return result;
}

function inputConstraints(prefs) {
  return {
    audio: {
      channelCount: 1,
      ...(prefs.inputId ? { deviceId: { exact: prefs.inputId } } : {}),
      echoCancellation: prefs.echoCancellation, noiseSuppression: prefs.noiseSuppression,
      autoGainControl: prefs.autoGainControl,
    },
    video: false,
  };
}

async function selectOutput(ctx, id, signal) {
  if (!id) return;
  signal.throwIfAborted();
  try { await cancelable(ctx.setSinkId(id), signal); }
  catch {
    signal.throwIfAborted();
    throw new Error("所选输出设备不可用，请在音频设备中刷新列表或选择系统默认");
  }
}

// Calls, local playback and TTS previews must all stop when an explicitly
// selected sink disappears. Ignore late device lists after a closer change.
function watchOutput(id, lost) {
  const media = globalThis.navigator?.mediaDevices;
  if (!id || !media?.enumerateDevices) return;
  let version = 0;
  const changed = async () => {
    const current = ++version;
    let devices;
    try { devices = await media.enumerateDevices(); } catch { return; }
    if (version === current && !devices.some(d => d.kind === "audiooutput" && d.deviceId === id))
      lost("所选输出设备已断开，请重新选择");
  };
  media.addEventListener?.("devicechange", changed);
  return () => {
    version++;
    media.removeEventListener?.("devicechange", changed);
  };
}

function scalePcm(bytes, volume) {
  if (volume === 1) return bytes;
  const scaled = new Uint8Array(bytes.byteLength);
  const input = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const output = new DataView(scaled.buffer);
  for (let i = 0; i < bytes.byteLength; i += 2)
    output.setInt16(i, Math.round(input.getInt16(i, true) * volume), true);
  return scaled;
}

module.exports = { switches, preferences, readAudio, saveAudio, effectiveAudio, inputConstraints, selectOutput, watchOutput, scalePcm };
