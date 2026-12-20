"use strict";
const { cancelable } = require("./platform.cjs");
const { getNativeCamera } = require("./bridges.cjs");
const { host } = require("./api.cjs");

const MAX_EDGE = 896;
const QUALITY = 0.78;
const MAX_BASE64 = 4 * Math.ceil((2 * 1024 * 1024) / 3);
// Native capture is a singleton even when the next call has a new CameraDevice.
const pendingStops = new WeakMap();

function cameraFacing(value, fallback) {
  return value === "user" || value === "environment" ? value : fallback;
}

function jpegBase64(frame) {
  const raw = typeof frame === "string" ? frame : frame?.jpegBase64;
  if (typeof raw !== "string") return "";
  const data = raw.replace(/^data:image\/jpeg;base64,/i, "");
  return data.length <= MAX_BASE64 && data.startsWith("/9j/") ? data : "";
}

function stopTracks(stream) {
  stream?.getTracks().forEach((track) => track.stop());
}

async function acquireBrowserCamera(devices, facing, session) {
  const { signal } = session.abort;
  let stream;
  try {
    stream = await devices.getUserMedia({
      video: { facingMode: facing, width: { ideal: 960 }, height: { ideal: 720 } },
      audio: false,
    });
  } catch (err) {
    signal.throwIfAborted();
    if (err?.name !== "OverconstrainedError" && err?.name !== "ConstraintNotSatisfiedError") throw err;
    stream = await devices.getUserMedia({ video: true, audio: false });
  }
  if (signal.aborted) stopTracks(stream);
  else session.stream = stream;
}

function browserCameraError(err) {
  if (err?.name !== "NotAllowedError" && err?.name !== "PermissionDeniedError" &&
      !/permission denied/i.test(err?.message || err)) return err;
  const desktop = /Electron/i.test(globalThis.navigator?.userAgent) || globalThis.location?.protocol === "dsh-app:";
  return new Error(desktop
    ? "桌面客户端未获系统摄像头权限（macOS 宿主可能未签入摄像头权限，请改用浏览器打开 DSH Web 或在手机端使用）"
    : "未授予摄像头权限，请在浏览器或系统隐私设置中允许访问摄像头", { cause: err });
}

// Permission prompts and canvas encoders do not accept an AbortSignal.
function videoFor(stream) {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  return video;
}

class CameraDevice {
  constructor(onEnded) {
    this.onEnded = onEnded;
    this.facing = "user";
    this.session = null;
    this.container = null;
  }

  setPreview(container) {
    const session = this.session;
    if (this.container === container && session?.preview) return;
    this.removePreview();
    this.container = container;
    if (!container || !session?.ready) return;
    const preview = session.native ? document.createElement("img") : videoFor(session.stream);
    session.preview = preview;
    container.appendChild(preview);
    if (session.native) {
      preview.alt = "本机摄像头预览";
      if (session.photo) preview.src = "data:image/jpeg;base64," + session.photo;
    } else {
      // The encoder has its own video so collapsing the preview cannot pause capture.
      void preview.play().catch(() => {});
    }
  }

  removePreview() {
    const session = this.session;
    const preview = session?.preview;
    if (!preview) return;
    if (session.native) preview.removeAttribute("src");
    else {
      preview.pause();
      preview.srcObject = null;
    }
    preview.remove();
    session.preview = null;
  }

  start(facing = "user", signal) {
    if (this.session) return this.switchFacing(facing, signal);
    const native = getNativeCamera();
    return this.open(cameraFacing(facing, "user"), signal, native, false);
  }

  switchFacing(facing, signal) {
    signal?.throwIfAborted();
    if (!this.session) return this.start(facing, signal);
    if (!this.session.ready) throw new Error("摄像头正在开启");
    const { native } = this.session;
    this.release(false);
    return this.open(cameraFacing(facing, "user"), signal, native, true);
  }

  async open(facing, signal, native, switching) {
    signal?.throwIfAborted();
    const session = { native, abort: new AbortController() };
    const lifetime = session.abort.signal;
    this.session = session;
    this.facing = facing;
    const stop = () => { void this.stop().catch(() => {}); };
    signal?.addEventListener("abort", stop, { once: true });
    session.offAbort = () => signal?.removeEventListener("abort", stop);
    try {
      if (native) {
        const closing = pendingStops.get(native);
        if (closing) await cancelable(closing, lifetime);
        lifetime.throwIfAborted();
        session.nativeStarted = true;
        session.opening = Promise.resolve(switching
          ? native.switchFacing(facing, lifetime)
          : native.start(facing, lifetime));
        const started = await cancelable(session.opening, lifetime);
        session.opening = null;
        lifetime.throwIfAborted();
        this.facing = cameraFacing(started?.facing, facing);
        session.offPreview = native.onPreviewFrame?.((frame) => {
          if (session !== this.session || !session.preview) return;
          const photo = jpegBase64(frame);
          if (photo) session.preview.src = "data:image/jpeg;base64," + photo;
        });
        session.offEnded = native.onEnded?.((reason) => {
          if (this.session !== session) return;
          void this.release(false).catch(() => {});
          this.onEnded?.(reason);
        });
      } else {
        const devices = globalThis.navigator?.mediaDevices;
        if (!devices?.getUserMedia) throw new Error("当前浏览器无法访问摄像头");
        try {
          await cancelable(acquireBrowserCamera(devices, facing, session), lifetime);
        } catch (err) {
          throw browserCameraError(err);
        }
        lifetime.throwIfAborted();
        const track = session.stream.getVideoTracks()[0];
        if (!track || track.readyState === "ended") throw new Error("摄像头设备已断开");
        session.track = track;
        session.onEnded = () => {
          if (this.session !== session) return;
          void this.stop().catch(() => {});
          this.onEnded?.();
        };
        track.addEventListener?.("ended", session.onEnded);
        this.facing = cameraFacing(track.getSettings?.().facingMode, facing);
        session.video = videoFor(session.stream);
        await cancelable(session.video.play(), lifetime);
      }
      lifetime.throwIfAborted();
      session.ready = true;
      session.offAbort();
      this.setPreview(this.container);
    } catch (err) {
      if (this.session === session) await this.stop();
      throw err;
    }
  }

  async captureFrame(signal) {
    const session = this.session;
    if (!session?.ready) throw new Error("摄像头尚未就绪");
    const lifetime = signal ? AbortSignal.any([signal, session.abort.signal]) : session.abort.signal;
    lifetime.throwIfAborted();
    if (session.native) {
      const frame = await cancelable(session.native.captureFrame(MAX_EDGE, QUALITY, lifetime), lifetime);
      lifetime.throwIfAborted();
      const photo = jpegBase64(frame);
      const { width, height } = frame || {};
      if (!photo || ![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= MAX_EDGE)) {
        throw new Error("原生摄像头返回的 JPEG 画面无效");
      }
      const decoded = atob(photo);
      const bytes = new Uint8Array(decoded.length);
      for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
      this.facing = cameraFacing(frame.facing, this.facing);
      // Bridges without preview events can still show the latest captured frame.
      session.photo = photo;
      if (session.preview) session.preview.src = "data:image/jpeg;base64," + photo;
      return { data: bytes.buffer, width, height, facing: this.facing };
    }
    const { video } = session;
    if (session.track.readyState === "ended" || session.track.muted ||
        !video.videoWidth || !video.videoHeight || video.readyState < 2) {
      throw new Error("摄像头尚无可用画面");
    }
    const scale = Math.min(1, MAX_EDGE / Math.max(video.videoWidth, video.videoHeight));
    const width = Math.max(1, Math.round(video.videoWidth * scale));
    const height = Math.max(1, Math.round(video.videoHeight * scale));
    const canvas = session.canvas ||= document.createElement("canvas");
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("浏览器无法抓取摄像头画面");
    ctx.drawImage(video, 0, 0, width, height);
    const jpeg = await cancelable(new Promise((resolve) => {
      canvas.toBlob(resolve, "image/jpeg", QUALITY);
    }), lifetime);
    lifetime.throwIfAborted();
    if (jpeg?.type !== "image/jpeg") throw new Error("浏览器无法编码 JPEG 画面");
    const data = await cancelable(jpeg.arrayBuffer(), lifetime);
    lifetime.throwIfAborted();
    return { data, width, height, facing: this.facing };
  }

  stop() {
    return this.release(true);
  }

  async release(stopNative) {
    const session = this.session;
    if (!session) return;
    this.removePreview();
    this.session = null;
    session.offAbort();
    session.abort.abort();
    try {
      if (typeof session.offPreview === "function") session.offPreview();
    } catch {}
    try {
      if (typeof session.offEnded === "function") session.offEnded();
    } catch {}
    session.photo = null;
    session.track?.removeEventListener?.("ended", session.onEnded);
    stopTracks(session.stream);
    if (session.video) {
      session.video.pause();
      session.video.srcObject = null;
    }
    if (stopNative && session.nativeStarted) {
      const stopped = Promise.resolve(session.native.stop());
      // A bridge may finish opening after its permission sheet closes, even
      // after stop(). Release that late acquisition before another caller opens.
      const closing = session.opening
        ? Promise.allSettled([session.opening, stopped]).then(([opened, released]) => {
            if (opened.status === "fulfilled") return session.native.stop();
            if (released.status === "rejected") throw released.reason;
          })
        : stopped;
      pendingStops.set(session.native, closing);
      try { await closing; }
      finally {
        if (pendingStops.get(session.native) === closing) pendingStops.delete(session.native);
      }
    }
  }
}

const cameraOff = Object.freeze({
  cameraEnabled: false, cameraBusy: false, cameraFacing: "user", cameraIssue: "",
});

// One revision sequence for the whole call, including lens changes and
// repeated open/close. The device owns the shorter hardware lease.
class CameraSession {
  revision = 0;
  ready = false;
  constructor(key, publish) {
    this.key = key;
    this.publish = publish;
  }
  state(enabled, facing, signal, keepalive = false) {
    return host("camera/state", {
      key: this.key, signal, keepalive, body: { enabled, facing, revision: ++this.revision },
    });
  }
  toggle() {
    if (this.device) return this.close();
    const device = new CameraDevice(reason => {
      if (device !== this.device) return;
      void this.close();
      this.publish({ notice: typeof reason === "string" && reason ? reason : "摄像头设备已断开" });
    });
    this.device = device;
    return this.open("user", false);
  }
  flip() {
    if (this.ready) return this.open(this.facing === "user" ? "environment" : "user", true);
  }
  async open(facing, flip) {
    clearInterval(this.timer);
    this.operation?.abort();
    this.operation = new AbortController();
    const { signal } = this.operation;
    this.upload = null;
    this.ready = this.issue = false;
    this.publish({ cameraBusy: true, cameraIssue: "" });
    try {
      if (flip) {
        await this.state(false, facing, signal);
        signal.throwIfAborted();
        await this.device.switchFacing(facing, signal);
      } else {
        await this.device.start(facing, signal);
      }
      signal.throwIfAborted();
      this.facing = this.device.facing;
      await this.state(true, this.facing, signal);
      signal.throwIfAborted();
      this.ready = true;
      this.timer = setInterval(() => void this.refresh(), 4000);
      this.publish({ cameraEnabled: true, cameraBusy: false, cameraFacing: this.facing });
      await this.refresh();
    } catch (err) {
      if (signal.aborted) return;
      void this.close();
      this.publish({ notice: "摄像头未开启：" + err.message });
    }
  }
  close() {
    const device = this.device;
    if (!device) return;
    this.device = null;
    this.ready = false;
    clearInterval(this.timer);
    const operation = this.operation;
    operation.abort();
    void device.stop().catch(() => {});
    this.publish(cameraOff);
    return this.state(false, device.facing, AbortSignal.timeout(2000), true).catch(() => {
      if (operation === this.operation) this.publish({ notice: "摄像头已关闭，宿主未确认" });
    });
  }
  refresh() {
    if (!this.ready) return;
    if (this.upload) return this.upload;
    const operation = this.operation;
    const signal = AbortSignal.any([operation.signal, AbortSignal.timeout(4000)]);
    this.upload = this.sendFrame(signal).then(() => {
      if (!operation.signal.aborted && this.issue) {
        this.issue = false;
        this.publish({ cameraIssue: "" });
      }
    }).catch(() => {
      if (!operation.signal.aborted && !this.issue) {
        this.issue = true;
        this.publish({ cameraIssue: "画面未送达，将重试" });
      }
    }).finally(() => {
      if (this.operation === operation) this.upload = null;
    });
    return this.upload;
  }
  async sendFrame(signal) {
    const frame = await this.device.captureFrame(signal);
    signal.throwIfAborted();
    // Some bridges first report the physical lens in captureFrame().
    if (frame.facing !== this.facing) {
      await this.state(true, frame.facing, signal);
      signal.throwIfAborted();
      this.facing = frame.facing;
      this.publish({ cameraFacing: this.facing });
    }
    await host("camera/frame", {
      key: this.key, signal, body: frame.data,
      headers: {
        "content-type": "image/jpeg", "x-camera-facing": frame.facing,
        "x-camera-width": String(frame.width), "x-camera-height": String(frame.height),
        "x-camera-revision": String(this.revision),
      },
    });
  }
  async beforeInput() {
    const upload = this.refresh();
    if (!upload) return "off";
    const operation = this.operation;
    let timer;
    try {
      await Promise.race([upload, new Promise(resolve => { timer = setTimeout(resolve, 800); })]);
      // Never attach frames from a camera opened while the input was waiting.
      return operation.signal.aborted ? "off" : String(this.revision);
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = { CameraDevice, CameraSession, cameraOff };
