"use strict";
const { getTransport } = require("./bridges.cjs");

async function host(path, options = {}) {
  const {
    key,
    signal,
    body,
    headers: extra = {},
    method = body === undefined ? "GET" : "POST",
  } = options;
  const headers = { ...extra };
  let payload = body;
  if (body !== undefined && !(body instanceof ArrayBuffer)) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  if (key) headers["x-dsh-phone-call"] = key;
  const response = await getTransport()(
    new URL("api/dsh-live2dcall/" + path, document.baseURI).href,
    { method, headers, body: payload, signal, cache: "no-store", keepalive: options.keepalive },
  );
  if (!response.ok) {
    // The event loop needs to act on lease/auth failures even when the
    // carrier returns headers and never finishes the error body.
    let problem;
    if (options.statusOnly) {
      try { void response.body?.cancel().catch(() => {}); } catch {}
    } else {
      problem = await response.json().catch(() => null);
    }
    const error = new Error(problem?.error || "电话请求失败（HTTP " + response.status + "）");
    error.status = response.status;
    throw error;
  }
  return response;
}

module.exports = { host };
