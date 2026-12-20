"use strict";

// Some native bridges ignore AbortSignal. Release our waiter immediately,
// and keep observing late rejection so it never becomes unhandled.
function cancelable(pending, signal) {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
    Promise.resolve(pending).then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", cancel));
  });
}

// Both property access and the storage call may throw in a restricted webview.
// Decode/encode inside the same guard, preserving raw strings for old keys.
function storageGet(key, decode) {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (raw == null) return null;
    return decode ? decode(raw) : raw;
  } catch { return null; }
}
function storageSet(key, value, encode) {
  try { globalThis.localStorage?.setItem(key, encode ? encode(value) : value); } catch {}
}

module.exports = { cancelable, storageGet, storageSet };
