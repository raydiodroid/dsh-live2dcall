"use strict";

// Hosts may install or replace these after plugin evaluation. Keep the original
// media object for the whole device lease (WeakMap identity is significant).
/** @returns {typeof fetch} */
function getTransport() {
  const carrier = globalThis.__DSH_TRANSPORT__;
  return typeof carrier?.fetch === "function" ? carrier.fetch.bind(carrier) : globalThis.fetch.bind(globalThis);
}

/** @returns {{start: Function, stop?: Function, onMicFrame?: Function, playPcmChunk?: Function}|null} */
function getNativeAudio() {
  const bridge = globalThis.__LIVE2DCALL_NATIVE_AUDIO__;
  return typeof bridge?.start === "function" ? bridge : null;
}

/** @returns {{start: Function, stop: Function, switchFacing: Function, captureFrame: Function}|null} */
function getNativeCamera() {
  const bridge = globalThis.window?.__LIVE2DCALL_NATIVE_CAMERA__ || globalThis.__LIVE2DCALL_NATIVE_CAMERA__;
  return ["start", "stop", "switchFacing", "captureFrame"].every(
    name => typeof bridge?.[name] === "function",
  ) ? bridge : null;
}

/** @returns {boolean} Whether the embedding app already handles the keyboard inset. */
function isNativeKeyboardInset() {
  return globalThis.window?.__LIVE2DCALL_NATIVE_KEYBOARD_INSET__ === true;
}

/** @param {{openTab: Function, setPaused: Function}} hooks */
function registerPanelHooks({ openTab, setPaused }) {
  const target = globalThis.window;
  if (!target) return () => {};
  target.__LIVE2DCALL_OPEN_TAB__ = openTab;
  target.__LIVE2DCALL_SET_PAUSED__ = setPaused;
  return () => {
    if (target.__LIVE2DCALL_OPEN_TAB__ === openTab) delete target.__LIVE2DCALL_OPEN_TAB__;
    if (target.__LIVE2DCALL_SET_PAUSED__ === setPaused) delete target.__LIVE2DCALL_SET_PAUSED__;
  };
}

module.exports = { getTransport, getNativeAudio, getNativeCamera, isNativeKeyboardInset, registerPanelHooks };
