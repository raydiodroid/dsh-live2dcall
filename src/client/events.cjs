"use strict";
const { host } = require("./api.cjs");
const { cancelable } = require("./platform.cjs");

// Host polls for 10 s and expires a call after 45 s. A transport that
// ignores abort must not keep the mic alive by stalling a response body.
const POLL_MS = 15_000;
const SILENCE_MS = 30_000;
const RETRY_MS = [300, 1000];
const retryStatus = new Set([502, 503, 504]);

function backoff(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
  });
}

function checkBatch(batch, after) {
  const invalid = () => { throw new Error("通话事件格式无效，请重新拨号"); };
  if (!Number.isSafeInteger(batch?.cursor) || batch.cursor < after ||
      !Array.isArray(batch.events) || (batch.gap !== undefined && typeof batch.gap !== "boolean")) invalid();
  if (batch.gap) {
    if (batch.cursor === after) invalid();
    return { gap: true, cursor: batch.cursor, events: [] };
  }
  const events = [];
  let cursor = after;
  for (const event of batch.events) {
    if (!Number.isSafeInteger(event?.seq) || event.seq < 1 || typeof event.type !== "string") invalid();
    if (event.seq <= cursor) continue;
    if (event.seq !== cursor + 1) invalid();
    cursor = event.seq;
    events.push(event);
  }
  if (cursor !== batch.cursor) invalid();
  return { cursor, events };
}

function discard(stream) {
  try { void stream?.cancel().catch(() => {}); } catch {}
}

async function readBatch(response, signal) {
  // Some embedded carriers only supply a json() method. For a Fetch
  // Response, own the reader so cancellation can actually release it.
  if (!response.body?.getReader) return cancelable(response.json(), signal);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "", bytes = 0, done = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      const part = await cancelable(reader.read(), signal);
      if (part.done) {
        done = true;
        return JSON.parse(text + decoder.decode());
      }
      bytes += part.value.byteLength;
      if (bytes > 4 * 1024 * 1024) throw new SyntaxError("通话事件过大");
      text += decoder.decode(part.value, { stream: true });
    }
  } finally {
    if (!done) discard(reader);
    reader.releaseLock();
  }
}

async function read(key, after, signal, remaining) {
  const timeout = new AbortController();
  const poll = AbortSignal.any([signal, timeout.signal]);
  const timer = setTimeout(() => timeout.abort(), Math.min(remaining, POLL_MS));
  const cleanup = () => clearTimeout(timer);
  signal.addEventListener("abort", cleanup, { once: true });
  try {
    const request = host("events?after=" + after, { key, signal: poll, statusOnly: true });
    return await cancelable(request.then(response => {
      if (poll.aborted) {
        discard(response.body);
        poll.throwIfAborted();
      }
      return readBatch(response, poll);
    }), poll);
  } finally {
    cleanup();
    signal.removeEventListener("abort", cleanup);
  }
}

function eventReader(key, signal) {
  let cursor = 0;
  let deadline = performance.now() + SILENCE_MS;
  return async function next() {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      let batch;
      try {
        batch = await read(key, cursor, signal, remaining);
      } catch (error) {
        signal.throwIfAborted();
        if (error?.status && !retryStatus.has(error.status)) throw error;
        if (error?.name === "SyntaxError") throw new Error("通话事件格式无效，请重新拨号");
        const delay = RETRY_MS[attempt];
        if (delay === undefined || performance.now() + delay >= deadline) break;
        await backoff(delay, signal);
        continue;
      }
      signal.throwIfAborted();
      if (performance.now() >= deadline) break;
      const checked = checkBatch(batch, cursor);
      cursor = checked.cursor;
      deadline = performance.now() + SILENCE_MS;
      return checked;
    }
    throw new Error("通话连接已中断，请重新拨号");
  };
}

module.exports = { eventReader };
