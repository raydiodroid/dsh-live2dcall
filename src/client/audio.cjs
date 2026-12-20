"use strict";
const { cancelable } = require("./platform.cjs");
const { DUCK_GAIN } = require("../host/call-contract.mjs");
const { preferences, readAudio, inputConstraints, selectOutput, watchOutput, scalePcm } = require("./audio-preferences.cjs");
const { getNativeAudio } = require("./bridges.cjs");

function pcm16(frames, inputRate, outputRate) {
  const length = frames.reduce((sum, frame) => sum + frame.length, 0);
  if (!length) return new ArrayBuffer(0);
  const input = new Float32Array(length);
  let pos = 0;
  for (const frame of frames) {
    input.set(frame, pos);
    pos += frame.length;
  }
  const samples = Math.floor((length * outputRate) / inputRate);
  if (!samples) return new ArrayBuffer(0);
  const pcm = new ArrayBuffer(2 * samples);
  const v = new DataView(pcm);
  const ratio = inputRate / outputRate;
  for (let i = 0; i < samples; i++) {
    let x;
    if (ratio > 1) {
      const left = i * ratio;
      const right = Math.min(length, (i + 1) * ratio);
      const i0 = Math.floor(left);
      const i1 = Math.floor(right);
      let acc = 0;
      let weight = 0;
      for (let k = i0; k <= Math.min(length - 1, i1); k++) {
        const w = Math.min(right, k + 1) - Math.max(left, k);
        if (w > 0) {
          acc += input[k] * w;
          weight += w;
        }
      }
      x = weight > 0 ? acc / weight : input[Math.min(length - 1, i0)];
    } else {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = input[Math.min(length - 1, idx)];
      const s1 = input[Math.min(length - 1, idx + 1)];
      x = s0 + (s1 - s0) * frac;
    }
    const clamped = Math.max(-1, Math.min(1, x));
    v.setInt16(2 * i, Math.round(clamped * (clamped < 0 ? 32768 : 32767)), true);
  }
  return pcm;
}

function frameRms(frame) {
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
  return frame.length ? Math.sqrt(sum / frame.length) : 0;
}

const silentOutput = Object.freeze({ rms: 0, form: null, low: 0, mid: 0, high: 0, zcr: 0 });
const unit = (n) => Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;

function nativeOutput(level, features) {
  const value = unit(level);
  if (features?.scale !== "linear") {
    // Legacy CallAudio sends clamp((20 * log10(rms) + 50) / 40).
    return { ...silentOutput, rms: value ? 10 ** ((40 * value - 50) / 20) : 0 };
  }
  return {
    rms: value,
    form: Number.isFinite(features.form) ? Math.max(-1, Math.min(1, features.form)) : null,
    low: unit(features.low), mid: unit(features.mid), high: unit(features.high), zcr: unit(features.zcr),
  };
}

// getByteFrequencyData encodes decibels between the analyser's -90 and 0 dB limits.
const binPower = Float32Array.from({ length: 256 }, (_, i) => i ? 10 ** ((i / 255 - 1) * 9) : 0);

function spectralFeatures(bins, binHz, samples, rms) {
  let low = 0, mid = 0, high = 0, crossings = 0;
  let spread = 0, weightedPower = 0;
  for (let i = Math.ceil(200 / binHz); i < bins.length && i * binHz < 3900; i++) {
    const hz = i * binHz;
    const power = binPower[bins[i]];
    if (hz < 850) low += power;
    else if (hz < 2100) mid += power;
    else high += power;
    // Compensate the spectral tilt of voiced speech (+6 dB/octave). A weaker
    // second formant can distinguish /i/ from /u/ over the same low harmonics.
    const weighted = power * hz * hz;
    const shape = Math.max(-1, Math.min(1, (hz - 1300) / 450));
    spread += weighted * shape;
    weightedPower += weighted;
  }
  const total = low + mid + high;
  for (let i = 1; i < samples.length; i++) {
    if ((samples[i] < 0) !== (samples[i - 1] < 0)) crossings++;
  }
  return {
    rms,
    form: weightedPower ? spread / weightedPower : null,
    low: total ? low / total : 0,
    mid: total ? mid / total : 0,
    high: total ? high / total : 0,
    zcr: crossings / Math.max(1, samples.length - 1),
  };
}

function trimTrailingSilence(frames, threshold, keepTailMs = 220, rate = 16000) {
  if (!frames.length) return frames;
  const keepThreshold = threshold * 0.7;
  let lastVoiced = -1;
  for (let i = frames.length - 1; i >= 0; i--) {
    if (frameRms(frames[i]) >= keepThreshold) {
      lastVoiced = i;
      break;
    }
  }
  let tailMs = 0;
  let end = lastVoiced + 1;
  while (end < frames.length && tailMs < keepTailMs) {
    tailMs += (frames[end].length * 1000) / rate;
    end++;
  }
  return end < frames.length ? frames.slice(0, end) : frames;
}

function pcmWave(frames, inputRate, outputRate) {
  const pcm = new Uint8Array(pcm16(frames, inputRate, outputRate));
  const wav = new ArrayBuffer(44 + pcm.byteLength);
  const v = new DataView(wav);
  function tag(offset, text) {
    for (let i = 0; i < text.length; i++)
      v.setUint8(offset + i, text.charCodeAt(i));
  }
  tag(0, "RIFF");
  v.setUint32(4, 36 + pcm.byteLength, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, outputRate, true);
  v.setUint32(28, 2 * outputRate, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  tag(36, "data");
  v.setUint32(40, pcm.byteLength, true);
  new Uint8Array(wav, 44).set(pcm);
  return wav;
}

class Detector {
  constructor(config, rate, on, mode = "free") {
    this.cfg = config;
    this.rate = rate;
    this.on = on;
    this.streaming = typeof on.chunk === "function";
    this.mode = mode === "ptt" ? "ptt" : "free";
    this.pttPreMaxMs = Math.min(240, config.preRollMs || 240);
    this.freePreMaxMs = Math.max(config.preRollMs, config.confirmMs, config.bargeInConfirmMs ?? 240);
    this.noiseFloor = 0.004;
    this.reset();
  }
  reset() {
    this.pre = [];
    this.preMs = 0;
    this.active = null;
    this.chunkMs = 0;
    this.loud = 0;
    this.quiet = 0;
    this.duration = 0;
    this.pttDuration = 0;
    this.on.duck(false);
  }
  setMode(mode) {
    const next = mode === "ptt" ? "ptt" : "free";
    if (this.mode === next) return false;
    const wasActive = Boolean(this.active);
    this.mode = next;
    this.reset();
    return wasActive;
  }
  remember(frame, ms) {
    const limit = this.mode === "ptt" ? this.pttPreMaxMs : this.freePreMaxMs;
    this.pre.push({ frame, ms });
    this.preMs += ms;
    while (this.pre.length > 1 && this.preMs - this.pre[0].ms >= limit)
      this.preMs -= this.pre.shift().ms;
  }
  begin() {
    const initial = this.pre.map(item => item.frame);
    this.duration = this.preMs;
    this.pre = [];
    this.preMs = this.loud = 0;
    // In both modes active holds exactly the frames not yet delivered.
    this.active = this.streaming ? [] : initial;
    if (this.streaming) this.on.start(initial);
    else this.on.start();
    this.on.duck(false);
  }
  finish() {
    const tail = trimTrailingSilence(this.active, this.cfg.threshold, 220, this.rate);
    this.reset();
    this.on.end(tail);
  }
  pttStart() {
    if (this.mode !== "ptt" || this.active) return false;
    this.begin();
    return true;
  }
  pttStop() {
    if (this.mode !== "ptt" || !this.active) return false;
    if (!this.streaming && (!this.active.length || (this.pttDuration < 120 &&
        !this.active.some(frame => frameRms(frame) >= this.cfg.threshold)))) {
      this.reset();
      this.on.cancel?.();
      return false;
    }
    this.finish();
    return true;
  }
  detectStart(rms, ms) {
    // Ducking changes playbackState to "blocked". Keep the onset's echo
    // threshold and confirmation window until it is confirmed or rejected.
    if (!this.loud) this.onsetPlaying = Boolean(this.on.isPlaying?.());
    const playing = this.onsetPlaying;
    if (!playing && rms < this.cfg.threshold * 1.5) {
      this.noiseFloor = Math.max(0.002, Math.min(0.025, this.noiseFloor * 0.97 + rms * 0.03));
    }
    const threshold = playing
      ? Math.max(this.cfg.bargeInThreshold ?? 0.048, this.cfg.threshold * 2.2, this.noiseFloor * 3)
      : Math.max(this.cfg.threshold, this.noiseFloor * 2.2);
    if (rms < threshold) {
      if (this.loud) {
        this.loud = 0;
        this.on.duck(false);
      }
      return;
    }
    if (!this.loud) this.on.duck(true, playing, ms);
    this.loud += ms;
    if (this.loud >= (playing ? this.cfg.bargeInConfirmMs ?? 240 : this.cfg.confirmMs))
      this.begin();
  }
  push(frame) {
    const ms = (frame.length * 1000) / this.rate;
    const rms = frameRms(frame);
    this.on.level?.(rms);
    if (!this.active) {
      this.remember(frame, ms);
      if (this.mode === "free") this.detectStart(rms, ms);
      return;
    }
    this.active.push(frame);
    this.duration += ms;
    const voiced = rms >= Math.max(this.cfg.threshold * 0.65, this.noiseFloor * 1.7);
    if (voiced) this.on.voiced?.();
    if (this.mode === "ptt") this.pttDuration += ms;
    else this.quiet = voiced ? 0 : this.quiet + ms;
    if (this.duration >= this.cfg.maxUtteranceMs ||
        (this.mode === "free" && this.quiet >= this.cfg.silenceMs)) {
      this.finish();
      return;
    }
    if (!this.streaming) return;
    this.chunkMs += ms;
    if (this.chunkMs >= (this.cfg.chunkMs || 320)) {
      const part = this.active;
      this.active = [];
      this.chunkMs = 0;
      this.on.chunk(part);
    }
  }
}

// A complete AudioWorklet module is served from an in-memory Blob; no recording file is produced.
function registerCapture() {
  class PhoneCapture extends AudioWorkletProcessor {
    constructor() {
      super();
      this.frame = new Float32Array(Math.round(sampleRate / 50));
      this.pos = 0;
      this.muted = false;
      this.port.onmessage = ({ data }) => {
        this.muted = data;
        // A partial block from before mute must never enter the next utterance.
        if (this.muted) this.pos = 0;
      };
    }
    process(inputs) {
      if (this.muted) return true;
      const mono = inputs[0]?.[0];
      if (mono)
        for (let i = 0; i < mono.length; i++) {
          this.frame[this.pos++] = mono[i];
          if (this.pos === this.frame.length) {
            const block = this.frame;
            this.frame = new Float32Array(block.length);
            this.pos = 0;
            this.port.postMessage(block, [block.buffer]);
          }
        }
      return true;
    }
  }
  registerProcessor("dsh-phone-capture", PhoneCapture);
}
const captureSource = "(" + registerCapture.toString() + ")();";

function bytesToBase64(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(out);
}

// PCM16 can split between the two bytes of any sample, even on native.
async function* readPcmPairs(body, signal) {
  const reader = body.getReader();
  let spare, done = false;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    while (!signal.aborted) {
      const result = await reader.read();
      if (signal.aborted) return;
      if (result.done) {
        done = true;
        if (spare !== undefined) throw new Error("PCM 音频不完整");
        return;
      }
      let bytes = result.value;
      if (spare !== undefined) {
        bytes = new Uint8Array(result.value.length + 1);
        bytes[0] = spare;
        bytes.set(result.value, 1);
        spare = undefined;
      }
      if (bytes.length % 2) {
        spare = bytes[bytes.length - 1];
        bytes = bytes.subarray(0, -1);
      }
      if (bytes.length) yield bytes;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!done && !signal.aborted) cancel();
    reader.releaseLock();
  }
}

// One native bridge is shared by all devices. A pending permission prompt
// may resolve after hangup, so keep the lease until both releases finish.
const audioLeases = new WeakMap();

async function releaseNative(bridge, lease) {
  try {
    const stopped = (async () => bridge.stop?.())();
    if (!lease.opening) return await stopped;
    const [start] = await Promise.allSettled([lease.opening, stopped]);
    if (start.status === "fulfilled" && audioLeases.get(bridge) === lease)
      await bridge.stop?.();
  } finally {
    if (audioLeases.get(bridge) === lease) audioLeases.delete(bridge);
  }
}

class AudioDevice {
  constructor(onPlaybackChange, prefs = readAudio()) {
    this.preferences = preferences(prefs);
    this.native = getNativeAudio();
    this.nativeSequence = 0;
    this.nativePlayback = null;
    this.sources = new Map();
    this.meter = null;
    this.micLevel = 0;
    this.nativeOutput = silentOutput;
    this.nativePlaying = false;
    this.ducked = false;
    this.nextTime = 0;
    this.dead = false;
    this.onPlaybackChange = onPlaybackChange;
    this.levelListeners = new Set();
    this.lastPlaybackState = "idle";
    this.nativeOffs = [];
    if (this.native) {
      this.ctx = {
        sampleRate: Number(this.native.sampleRate) || 16000,
        resume: async () => {},
        close: async () => {},
      };
    } else {
      const Context = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!Context) throw new Error("此设备不支持网页通话音频");
      this.ctx = new Context();
      this.output = this.ctx.createGain();
      this.output.gain.value = this.preferences.volume;
      this.output.connect(this.ctx.destination);
    }
  }
  get playbackState() {
    if (this.dead || this.ducked) return "blocked";
    const playing = this.native ? this.nativePlaying : this.sources.size > 0;
    return playing ? "playing" : "idle";
  }
  notifyPlaybackChange() {
    const next = this.playbackState;
    if (this.lastPlaybackState === next) return;
    const wasPlaying = this.lastPlaybackState === "playing";
    this.lastPlaybackState = next;
    this.onPlaybackChange?.();
    if (wasPlaying || next === "playing") this.notifyLevels();
  }
  // Level changes must not wake React or the avatar's voice scheduler.
  subscribeLevels(listener) {
    this.levelListeners.add(listener);
    return () => this.levelListeners.delete(listener);
  }
  notifyLevels() {
    for (const listener of this.levelListeners) listener();
  }
  get needsLevelPolling() {
    return !this.native && this.playbackState === "playing";
  }
  levels() {
    return {
      mic: this.dead || this.muted ? 0 : this.micLevel,
      tts: this.playbackLevel(),
    };
  }
  playbackLevel() {
    if (this.playbackState !== "playing") return 0;
    if (this.native) return this.nativeOutput.rms;
    if (!this.meter) {
      this.meter = this.ctx.createAnalyser();
      this.meter.fftSize = 1024;
      this.meter.minDecibels = -90;
      this.meter.maxDecibels = 0;
      this.meter.smoothingTimeConstant = 0.35;
      this.samples = new Float32Array(this.meter.fftSize);
      this.bins = new Uint8Array(this.meter.frequencyBinCount);
      this.output.connect(this.meter);
    }
    this.meter.getFloatTimeDomainData(this.samples);
    return unit(frameRms(this.samples));
  }
  playbackFeatures() {
    if (this.playbackState !== "playing") return silentOutput;
    if (this.native) return this.nativeOutput;
    const rms = this.playbackLevel();
    this.meter.getByteFrequencyData(this.bins);
    return spectralFeatures(this.bins, this.ctx.sampleRate / this.meter.fftSize, this.samples, rms);
  }
  async prepare(signal, { inputOnly = false } = {}) {
    signal.throwIfAborted();
    if (this.native) {
      let closing;
      while ((closing = audioLeases.get(this.native)?.closing))
        await cancelable(closing, signal);
      signal.throwIfAborted();
      if (this.dead) throw new DOMException("已结束", "AbortError");
      if (audioLeases.has(this.native)) throw new Error("原生音频设备正在使用中");
      const lease = this.lease = {};
      audioLeases.set(this.native, lease);
      try {
        let opening;
        try { opening = this.native.start(signal); }
        catch (error) {
          if (audioLeases.get(this.native) === lease) audioLeases.delete(this.native);
          if (this.lease === lease) this.lease = null;
          throw error;
        }
        lease.opening = Promise.resolve(opening);
        await cancelable(lease.opening, signal);
        lease.opening = null;
        signal.throwIfAborted();
        if (this.ctx) this.ctx.sampleRate = Number(this.native.sampleRate) || 16000;
        if (this.dead) throw new DOMException("已结束", "AbortError");
      } catch (error) {
        this.close();
        throw error;
      }
      return;
    }
    const media = globalThis.navigator?.mediaDevices;
    if (!media?.getUserMedia) throw new Error("当前环境不支持麦克风，请在 DSH 或受信任的页面中打开");
    let trackStream;
    try { trackStream = await media.getUserMedia(inputConstraints(this.preferences)); }
    catch (error) {
      if (["OverconstrainedError", "NotFoundError"].includes(error?.name))
        throw new Error("找不到麦克风，请在音频设备中刷新列表或选择系统默认");
      throw error;
    }
    if (signal.aborted || this.dead) {
      trackStream.getTracks().forEach((t) => t.stop());
      throw new DOMException("已结束", "AbortError");
    }
    this.stream = trackStream;
    if (!inputOnly) {
      try {
        await selectOutput(this.ctx, this.preferences.outputId, signal);
        this.selectedOutput = this.preferences.outputId;
      } catch (error) {
        this.close();
        throw error;
      }
    }
    signal.throwIfAborted();
    const url = URL.createObjectURL(
      new Blob([captureSource], { type: "text/javascript" }),
    );
    try {
      await this.ctx.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    signal.throwIfAborted();
  }
  listen(config, on, ended, mode = "free") {
    const hooks = {
      ...on,
      isPlaying: () => this.playbackState === "playing",
      level: (rms) => {
        if (this.micLevel !== rms) {
          this.micLevel = rms;
          this.notifyLevels();
        }
        on.level?.(rms);
      },
    };
    const rate = this.native ? Number(this.native.sampleRate) || 16000 : this.ctx.sampleRate;
    if (this.native && this.ctx) this.ctx.sampleRate = rate;
    this.detector = new Detector(config, rate, hooks, mode);
    this.offOutput = watchOutput(this.selectedOutput, message => ended?.(message));
    this.captureFrames(samples => this.detector.push(samples), ended);
  }
  // A local recording shares the same lease, worklet and teardown but
  // deliberately bypasses all VAD, dialogue and network callbacks.
  captureFrames(onFrame, ended) {
    const gain = this.preferences.micGain;
    const accept = gain === 1 ? onFrame : samples => onFrame(Float32Array.from(samples,
      sample => Math.max(-1, Math.min(1, sample * gain))));
    if (this.native) {
      const offMic = this.native.onMicFrame?.((samples) => {
        if (!this.dead && !this.muted && samples?.length) {
          accept(samples);
        }
      });
      const offOut = this.native.onOutputLevel?.((lvl, playing, features) => {
        if (this.dead) return;
        if (playing === true) this.nativePlayback?.observeOutput?.();
        const previous = this.nativeOutput.rms;
        this.nativeOutput = playing === false ? silentOutput : nativeOutput(lvl, features);
        if (typeof playing === "boolean") this.nativePlaying = playing;
        if (this.playbackState !== this.lastPlaybackState) this.notifyPlaybackChange();
        else if (this.playbackState === "playing" && previous !== this.nativeOutput.rms) this.notifyLevels();
      });
      const offEnd = this.native.onEnded?.(() => {
        if (!this.dead) ended?.();
      });
      for (const off of [offMic, offOut, offEnd]) {
        if (typeof off === "function") this.nativeOffs.push(off);
      }
      return;
    }
    this.mic = this.ctx.createMediaStreamSource(this.stream);
    this.capture = new AudioWorkletNode(this.ctx, "dsh-phone-capture");
    this.zero = this.ctx.createGain();
    this.zero.gain.value = 0;
    this.capture.port.onmessage = (e) => {
      if (!this.dead && !this.muted) accept(e.data);
    };
    this.stream.getAudioTracks().forEach((t) => {
      t.onended = ended;
    });
    this.mic.connect(this.capture);
    this.capture.connect(this.zero);
    this.zero.connect(this.ctx.destination);
  }
  setMode(mode) {
    return this.detector ? this.detector.setMode(mode) : false;
  }
  pttStart() {
    return !this.dead && !this.muted && this.detector ? this.detector.pttStart() : false;
  }
  pttStop() {
    return !this.dead && this.detector ? this.detector.pttStop() : false;
  }
  mute(value) {
    this.muted = value;
    if (value && this.micLevel) {
      this.micLevel = 0;
      this.notifyLevels();
    }
    if (this.native) {
      this.native.setMuted?.(Boolean(value));
    } else {
      this.stream?.getAudioTracks().forEach((t) => {
        t.enabled = !value;
      });
      // Disabled tracks still feed silence to the worklet. Stop packing and
      // transferring it, retaining the main-thread gate for in-flight blocks.
      this.capture?.port.postMessage(Boolean(value));
    }
    this.detector?.reset();
  }
  duck(on) {
    if (this.dead) return false;
    // Legacy Fish Pocket maps setDuck(true) to flush and then discards
    // incoming PCM. Only opt-in bridges can safely attenuate a candidate.
    // The actual cut is performed by advance() on confirmed speech.
    if (this.native && (this.native.reversibleDuck !== true || !this.native.setDuck)) return false;
    this.ducked = Boolean(on);
    if (this.native) {
      this.native.setDuck?.(this.ducked);
    } else if (this.output) {
      this.output.gain.value = on ? this.preferences.volume * DUCK_GAIN : this.preferences.volume;
    }
    this.notifyPlaybackChange();
    return true;
  }
  stopSound(attempt) {
    if (this.native) {
      // Some bridges implement cut as a global flush, ignoring its tag.
      // Filter stale drops before crossing that boundary.
      const current = this.nativePlayback;
      if (attempt !== undefined && current?.attempt !== attempt) return;
      this.nativePlayback = null;
      if (this.lease && audioLeases.get(this.native) === this.lease)
        this.native.stopPlayback?.(attempt === undefined ? undefined : current.tag);
      this.nativePlaying = false;
      this.nativeOutput = silentOutput;
      this.notifyPlaybackChange();
      return;
    }
    for (const [source, owner] of this.sources) {
      if (attempt !== undefined && owner !== attempt) continue;
      try {
        source.stop();
      } catch {}
      source.disconnect();
      this.sources.delete(source);
    }
    if (!this.sources.size) this.nextTime = 0;
    this.notifyPlaybackChange();
  }
  async play(body, rate, signal, attempt, { firstPcm, firstPlay, unconfirmed } = {}) {
    if (this.native) {
      // iOS expects a numeric playback tag, whereas DSH and local attempts
      // can have string IDs. A native finish can arrive long after a cut.
      const tag = Number.isSafeInteger(attempt) ? attempt : ++this.nativeSequence;
      const playback = this.nativePlayback = { attempt, tag };
      const valid = () => this.nativePlayback === playback && !signal.aborted && !this.dead;
      let sent = false, acknowledged = false, observed = false;
      const confirm = () => {
        if (!valid() || !acknowledged) return;
        firstPlay?.();
        firstPlay = null;
      };
      // The older bridge's void resolution only confirms message delivery.
      // A playback-level event can arrive on either side of that resolution.
      playback.observeOutput = () => {
        if (sent && valid()) {
          observed = true;
          confirm();
        }
      };
      try {
        for await (const bytes of readPcmPairs(body, signal)) {
          if (!valid()) return;
          firstPcm?.();
          firstPcm = null;
          sent = true;
          const pcm = scalePcm(bytes, this.preferences.volume);
          const ack = await cancelable(this.native.playPcmChunk(bytesToBase64(pcm), rate, tag, signal), signal);
          if (!valid()) return;
          if (ack === false || ack?.accepted === false) throw new Error("原生音频设备未接收播放数据");
          acknowledged = true;
          if (observed || ack === true || ack?.accepted === true) confirm();
          if (!this.nativePlaying) {
            this.nativePlaying = true;
            this.notifyPlaybackChange();
          }
        }
        if (valid() && this.native.finishPlayback)
          await cancelable(this.native.finishPlayback(tag, signal), signal);
        if (valid() && sent && firstPlay) unconfirmed?.();
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally {
        if (this.nativePlayback === playback) {
          playback.observeOutput = null;
          if (signal.aborted || this.dead) this.stopSound(attempt);
          else {
            this.nativePlaying = false;
            this.nativeOutput = silentOutput;
            this.notifyPlaybackChange();
          }
        }
      }
      return;
    }
    for await (const bytes of readPcmPairs(body, signal)) {
      if (signal.aborted || this.dead) return;
      firstPcm?.();
      firstPcm = null;
      const v = new DataView(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      );
      for (let start = 0; start < bytes.length; start += 4096) {
        while (
          this.nextTime - this.ctx.currentTime > 0.32 &&
          !signal.aborted &&
          !this.dead
        )
          await new Promise((r) => setTimeout(r, 12));
        if (signal.aborted || this.dead) return;
        const count = Math.min(4096, bytes.length - start) / 2;
        const data = this.ctx.createBuffer(1, count, rate);
        const ch = data.getChannelData(0);
        for (let i = 0; i < count; i++)
          ch[i] = v.getInt16(start + 2 * i, true) / 32768;
        const s = this.ctx.createBufferSource();
        s.buffer = data;
        s.connect(this.output);
        s.onended = () => {
          this.sources.delete(s);
          s.disconnect();
          this.notifyPlaybackChange();
        };
        const when = Math.max(this.ctx.currentTime + 0.012, this.nextTime);
        s.start(when);
        this.sources.set(s, attempt);
        this.nextTime = when + data.duration;
        firstPlay?.();
        firstPlay = null;
        this.notifyPlaybackChange();
      }
    }
  }
  close() {
    if (this.dead) return;
    this.dead = true;
    this.micLevel = 0;
    this.nativePlaying = false;
    this.stopSound();
    this.levelListeners.clear();
    if (this.native) {
      for (const off of this.nativeOffs.splice(0)) {
        try { off(); } catch {}
      }
      const lease = this.lease;
      if (lease && audioLeases.get(this.native) === lease) {
        lease.closing = releaseNative(this.native, lease).catch(() => {});
        this.lease = null;
      }
      return;
    }
    this.offOutput?.();
    this.stream?.getTracks().forEach((t) => {
      t.onended = null;
      t.stop();
    });
    if (this.capture) {
      this.capture.port.onmessage = null;
      this.capture.port.close();
    }
    for (const n of [this.mic, this.capture, this.zero, this.meter, this.output])
      n?.disconnect();
    void this.ctx.close().catch(() => {});
  }
}
module.exports = { AudioDevice, Detector, pcm16, pcmWave, frameRms, bytesToBase64 };
