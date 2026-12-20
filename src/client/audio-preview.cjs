"use strict";
const { AudioDevice, frameRms, pcm16, pcmWave, bytesToBase64 } = require("./audio.cjs");
const { readAudio, selectOutput, watchOutput } = require("./audio-preferences.cjs");
const { getNativeAudio } = require("./bridges.cjs");
const { cancelable } = require("./platform.cjs");

function deviceMessage(error) {
  switch (error?.name) {
    case "NotAllowedError": case "SecurityError": return "请在系统或浏览器中允许麦克风访问，然后重试";
    case "OverconstrainedError": case "NotFoundError": return "找不到所选麦克风，请刷新设备列表或改用系统默认";
    case "NotReadableError": return "无法读取麦克风，请检查连接和其他程序的占用";
    default: return error?.message || "音频设备暂不可用";
  }
}

// Only record upon a user gesture. Both the sample count and wall clock
// are bounded, even if a worklet or native bridge stops delivering frames.
async function recordSample(signal, onMeter, onReady, preferences) {
  signal.throwIfAborted();
  const device = new AudioDevice(undefined, preferences);
  let timer;
  try {
    await cancelable(Promise.all([device.ctx.resume(), device.prepare(signal, { inputOnly: true })]), signal);
    signal.throwIfAborted();
    const rate = device.ctx.sampleRate;
    const frames = [];
    let count = 0, lastUpdate = -rate;
    await cancelable(new Promise((resolve, reject) => {
      const finish = () => resolve();
      timer = setTimeout(finish, 6000);
      device.captureFrames(samples => {
        const size = Math.min(samples.length, 6 * rate - count);
        if (size <= 0) return;
        // The bridge may reuse its input buffer.
        const frame = Float32Array.from(samples).subarray(0, size);
        frames.push(frame);
        count += size;
        if (count - lastUpdate >= rate / 20) {
          lastUpdate = count;
          onMeter(frameRms(frame), count / rate);
        }
        if (count >= 6 * rate) finish();
      }, () => reject(new Error("录音设备已断开，请重新选择麦克风")));
      onReady(finish);
    }), signal);
    signal.throwIfAborted();
    if (count < rate / 10) throw new Error("没有收到足够的音频，请检查麦克风后重新录制");
    return { frames, rate, seconds: count / rate };
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw new Error(deviceMessage(error));
  } finally {
    clearTimeout(timer);
    device.close();
  }
}

function waveSample(recording, rate) {
  if (!Number.isInteger(rate) || rate < 8000 || rate > 48000) throw new Error("请检查识别采样率");
  return bytesToBase64(new Uint8Array(pcmWave(recording.frames, recording.rate, rate)));
}

function localSample({ frames, rate }) {
  return { bytes: pcm16(frames, rate, rate), rate };
}

// Unlock playback on the original click, before requesting remote audio.
// Output checks never start an input device or request a mic permission.
async function playPreview(load, parent, preferences = readAudio()) {
  parent.throwIfAborted();
  const lost = new AbortController();
  const signal = AbortSignal.any([parent, lost.signal]);
  const Context = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!Context) throw new Error("此设备不支持网页试听");
  const ctx = new Context();
  let source, gain, timer, offOutput;
  try {
    await cancelable(ctx.resume(), signal);
    signal.throwIfAborted();
    if (!getNativeAudio()) {
      const id = preferences.outputId;
      offOutput = watchOutput(id, message => lost.abort(new Error(message)));
      await selectOutput(ctx, id, signal);
    }
    signal.throwIfAborted();
    const clip = await cancelable(load(signal), signal);
    signal.throwIfAborted();
    const { bytes, rate } = clip;
    if (!bytes?.byteLength || bytes.byteLength % 2 || !Number.isFinite(rate) || rate < 8000 || rate > 192000)
      throw new Error("试听音频格式错误，请检查协议和采样率");
    const pcm = new DataView(bytes);
    const buffer = ctx.createBuffer(1, pcm.byteLength / 2, rate);
    const track = buffer.getChannelData(0);
    for (let i = 0; i < track.length; i++) track[i] = pcm.getInt16(i * 2, true) / 32768;
    source = ctx.createBufferSource();
    source.buffer = buffer;
    gain = ctx.createGain();
    gain.gain.value = preferences.volume ?? 1;
    gain.connect(ctx.destination);
    source.connect(gain);
    await cancelable(new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("播放超时，请检查输出设备")), 3000 + track.length * 1000 / rate);
      source.onended = () => resolve();
      source.start();
    }), signal);
    return { ...clip, muted: gain.gain.value === 0 };
  } finally {
    offOutput?.();
    clearTimeout(timer);
    if (source) {
      source.onended = null;
      try { source.stop(); } catch {}
      source.disconnect();
    }
    gain?.disconnect();
    void ctx.close().catch(() => {});
  }
}

function testTone() {
  const rate = 24000;
  const samples = new Float32Array(rate * 0.8);
  for (let i = 0; i < samples.length; i++) {
    const t = i / rate, x = t % 0.4, hz = t < 0.4 ? 440 : 660;
    const envelope = Math.min(1, x / 0.02) * Math.max(0, 1 - x / 0.37);
    samples[i] = Math.sin(2 * Math.PI * hz * x) * envelope * 0.14;
  }
  return localSample({ frames: [samples], rate });
}

async function listDevices(media, signal, authorize = false) {
  signal.throwIfAborted();
  let stream;
  try {
    if (authorize) {
      // Some browsers reveal names only while the caller holds a track.
      const pending = media.getUserMedia({ audio: true, video: false }).then(value => {
        if (signal.aborted) value.getTracks().forEach(track => track.stop());
        else stream = value;
      });
      await cancelable(pending, signal);
    }
    signal.throwIfAborted();
    const devices = await cancelable(media.enumerateDevices(), signal);
    return devices.filter(d => d.deviceId && ["audioinput","audiooutput"].includes(d.kind));
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw new Error(deviceMessage(error));
  } finally {
    stream?.getTracks().forEach(track => track.stop());
  }
}

module.exports = { recordSample, playPreview, waveSample, localSample, deviceMessage, testTone, listDevices };
