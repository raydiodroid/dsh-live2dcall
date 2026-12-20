import assert from "node:assert/strict";
import test from "node:test";
import { clientLoader } from "./helpers/client-loader.mjs";
import { setImmediate as flush } from "node:timers/promises";

async function scenario(taps, delayedPick = false) {
  let now = 100000, worker, pendingPick;
  const records = [];
  const document = Object.assign(new EventTarget(), {
    baseURI: "https://fixture.invalid/",
    createElement: () => ({ style: {}, setAttribute() {}, remove() {}, transferControlToOffscreen: () => ({}) }),
  });
  const transport = {
    async fetch(url, { headers, body, signal }) {
      const parsed = new URL(url);
      const path = parsed.pathname.split("/dsh-live2dcall/")[1];
      const key = headers["x-dsh-phone-call"];
      if (path === "avatar") return Response.json({ enabled: true, runtime: "mochi2d", revision: "1", count: 0,
          gestures: { left: [1, 2], right: [3, 4] },
          gestureMeta: [{ id: "left", kind: "pair", group: "leftHand" }, { id: "right", kind: "pair", group: "rightHand" }],
          expressions: [{ id: "blush", category: "expression" }, { id: "coat", category: "outfit" }] });
      if (path === "avatar/file") return new Response("fixture");
      if (path === "open") return Response.json({ key: JSON.parse(body).anchor });
      if (path === "events") {
        if (key === "A" && parsed.searchParams.get("after") === "0") {
          return Response.json({cursor: 1, events: [{seq: 1, type: "avatar_cmd", command: {
            action: "nod", gesture: "right", expressions: {mode: "pulse", ids: ["blush"], durationSec: 5},
          }}]});
        }
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }
      records.push({ key, path, value: body && JSON.parse(body) });
      return Response.json({});
    },
  };
  const load = clientLoader({
    document, __DSH_TRANSPORT__: transport,
    Date: { now: () => now }, performance: { now: () => now }, setTimeout, clearTimeout,
    URL, URLSearchParams, Blob, AbortController, AbortSignal, crypto, Worker: class {
      constructor() { worker = this; }
      postMessage(message) {
        if (message.type === "init") {
          this.onmessage({ data: { type: "loaded" } });
          this.onmessage({ data: { type: "ready" } });
        }
        if (message.type === "pick") pendingPick = { ...message, hit: true, zone: "head" };
      }
      terminate() {}
    }
  }, { react: {} });
  const { Phone } = load("./phone.cjs");
  const phone = new Phone();
  const runtime = load("./avatar.cjs").createAvatarRuntime(phone);
  const calls = [];
  try {
    runtime.attach({ isConnected: true, clientWidth: 400, clientHeight: 640, append(el) { el.parentElement = this; } });
    await flush();
    assert.equal(runtime.getState().phase, "ready");
    calls.push(phone.dial("A", "current", false));
    await flush();
    assert.equal(phone.state.phase, "active");
    assert.deepEqual(Array.from(runtime.getState().activeActions), ["nod"]);
    assert.deepEqual(Array.from(runtime.getState().activeExpressions), ["blush"]);
    runtime.toggleExpression("coat");
    runtime.triggerGesture("left");
    assert.ok(runtime.getState().activeGestures.includes("right"));
    for (let i = 0; i < taps; i++) { now += 100; runtime.tapAt(0, 0.8, "head"); }
    if (delayedPick) runtime.pickAt(0, 0.8, 10, 20);
    phone.end();
    now += 250;
    calls.push(phone.dial("B", "current", false));
    await flush();
    assert.equal(phone.state.phase, "active");
    if (delayedPick) worker.onmessage({ data: pendingPick });
    else runtime.tapAt(0, 0.8, "head");
    await flush();
    const first = records.find(e => e.key === "B" && e.path === "avatar/state").value;
    const tapsB = records.filter(e => e.key === "B" && e.path === "avatar/interact").map(e => e.value.kind);
    assert.deepEqual(first.activeActions, []);
    assert.deepEqual(first.activeExpressions, []);
    assert.deepEqual(first.activeGestures, ["left"]);
    assert.deepEqual(first.activeOutfits, ["coat"]);
    assert.deepEqual(tapsB, delayedPick ? [] : ["head_pat"]);
  } finally {
    phone.end();
    runtime.dispose();
    await Promise.all(calls);
  }
}


test("P2-04 redial resets burst counting but keeps the manual pose and outfit", () => scenario(3));
test("P2-04 a new call has its own head-pat cooldown", () => scenario(1));
test("P2-04 a late worker pick never becomes an interaction on the next call", () => scenario(0, true));
