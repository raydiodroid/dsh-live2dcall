import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { clientLoader } from "./helpers/client-loader.mjs";

const hung = () => new Promise(() => {});
const batch = (cursor, events = [], gap = false) => Response.json({ cursor, events, gap });
const sentence = (seq, text) => ({ seq, text, type: "sentence", attempt: "reply", epoch: 0, id: "id" + seq });
const status = code => ({ ok: false, status: code, json: hung });

function fixture(t, reads) {
  let now = 0, serial = 0;
  const timers = new Map(), polls = [], posts = [], devices = [];
  function schedule(fn, delay) {
    timers.set(++serial, { at: now + delay, fn });
    return serial;
  }
  async function advance(ms) {
    const end = now + ms;
    for (;;) {
      const first = [...timers].sort(([, a], [, b]) => a.at - b.at)[0];
      if (!first || first[1].at > end) break;
      timers.delete(first[0]);
      now = first[1].at;
      first[1].fn();
      await flush();
    }
    now = end;
    await flush();
  }
  const { Phone } = clientLoader({
    crypto, AbortSignal, AbortController, URL,
    setTimeout: schedule, clearTimeout: id => timers.delete(id),
    performance: { now: () => now },
    document: { baseURI: "https://fixture.invalid/" },
    __DSH_TRANSPORT__: {
      async fetch(url, { headers, body, method, signal }) {
        const { pathname, searchParams } = new URL(url);
        const path = pathname.split("/dsh-live2dcall/")[1];
        if (path === "events") {
          assert.equal(method, "GET");
          const p = { key: headers["x-dsh-phone-call"], after: Number(searchParams.get("after")), now, signal };
          polls.push(p);
          return (reads.shift() ?? hung)(p);
        }
        posts.push(path);
        if (path === "open") return Response.json({ key: JSON.parse(body).anchor });
        if (path === "text") throw Error("offline");
        return Response.json({});
      },
    },
  }, {
    "./audio.cjs": { AudioDevice: class {
      prepare() {} listen() {} stopSound() {} close() { devices.push("audio"); }
    } },
    "./camera.cjs": { CameraSession: class {
      toggle() {} close() { devices.push("camera"); }
    } },
  })("./phone.cjs");
  const phone = new Phone();
  t.after(() => phone.end());
  const dial = async (media = false, anchor = "A") => {
    void phone.dial(anchor, "current", media);
    await flush();
  };
  return { phone, dial, advance, polls, posts, timers, devices };
}

test("poll recovers after transport errors and 503, de-duplicates overlaps and resets retry budget", async t => {
  const f = fixture(t, [
    () => batch(1, [sentence(1, "一")]),
    () => { throw Error("network"); }, () => status(503),
    () => batch(2, [sentence(1, "一"), sentence(2, "二")]),
    () => status(502), () => status(504),
    () => batch(3, [sentence(3, "三")]),
  ]);
  await f.dial();
  await f.advance(2600);
  assert.equal(f.phone.state.phase, "active");
  assert.equal(f.phone.state.assistantText, "一二三");
  assert.deepEqual(f.polls.map(p => p.after), [0, 1, 1, 1, 2, 2, 2, 3]);
  assert.deepEqual(f.polls.map(p => p.now), [0, 0, 300, 1300, 1300, 1600, 2600, 2600]);
  assert.deepEqual(f.posts, ["open"]);
});

test("permanent failures do not retry or wait for a stalled HTTP error body", async t => {
  for (const code of [400, 401, 403, 410, 429, 500]) {
    const f = fixture(t, [() => status(code)]);
    await f.dial();
    assert.equal(f.phone.state.phase, "idle", String(code));
    assert.match(f.phone.state.notice, new RegExp(String(code)));
    assert.deepEqual(f.posts, ["open", "close"]);
    assert.equal(f.timers.size, 0);
  }
});

test("a normal 10s long poll resets the total deadline, even with an empty batch", async t => {
  const ok = Promise.withResolvers();
  const f = fixture(t, [() => ok.promise, hung, () => ({ ok: true, json: hung })]);
  await f.dial(true);
  await f.phone.toggleCamera();
  await f.advance(10000);
  ok.resolve(batch(0));
  await flush();
  await f.advance(29999);
  assert.equal(f.phone.state.phase, "active");
  await f.advance(1);
  assert.equal(f.phone.state.phase, "idle");
  assert.deepEqual(f.devices, ["camera", "audio"]);
  assert.deepEqual(f.polls.map(p => p.now), [0, 10000, 25300]);
  assert.equal(f.polls[1].signal.aborted, true);
  assert.equal(f.polls[2].signal.aborted, true);
  assert.equal(f.timers.size, 0);
});

test("a held response body times out, late audio is ignored across recovery and redial", async t => {
  const body = Promise.withResolvers(), old = Promise.withResolvers();
  const f = fixture(t, [() => ({ ok: true, json: () => body.promise }), () => old.promise, () => batch(1, [sentence(1, "新")])]);
  await f.dial();
  await f.advance(15300);
  assert.equal(f.polls.length, 2);
  f.phone.end();
  await f.dial(false, "B");
  assert.equal(f.polls[1].signal.aborted, true);
  body.resolve({ cursor: 1, events: [sentence(1, "旧")] });
  old.resolve(batch(1, [sentence(1, "旧")]));
  await flush();
  assert.deepEqual(f.polls.map(p => p.key), ["A", "A", "B", "B"]);
  assert.equal(f.phone.state.assistantText, "新");
  f.phone.end();
  assert.equal(f.timers.size, 0);
});

test("hangup immediately cancels backoff, input is never replayed", async t => {
  const f = fixture(t, [() => status(503)]);
  await f.dial();
  f.phone.text("只发一次");
  await flush();
  f.phone.end();
  assert.equal(f.timers.size, 0);
  await f.advance(15000);
  assert.equal(f.polls.length, 1);
  assert.deepEqual(f.posts, ["open", "barge", "text", "close"]);
});

test("exhaustion ends the call after exactly three attempts", async t => {
  const f = fixture(t, Array(3).fill(() => status(503)));
  await f.dial();
  await f.advance(1300);
  assert.equal(f.phone.state.phase, "idle");
  assert.equal(f.polls.length, 3);
  assert.equal(f.timers.size, 0);
});

test("explicit gaps skip old audio, advance once and resume at the returned cursor", async t => {
  const f = fixture(t, [() => batch(123, [sentence(123, "过时")], true), () => batch(124, [
    { ...sentence(124, "当前"), epoch: 1 },
  ])]);
  await f.dial();
  assert.deepEqual(f.posts, ["open", "barge"]);
  assert.equal(f.phone.state.assistantText, "当前");
  assert.deepEqual(f.polls.map(p => p.after), [0, 123, 124]);
});

test("malformed batches do not replay old events or spin on an invalid cursor", async t => {
  for (const bad of [() => batch(2, [sentence(2, "跳号")]), () => batch(2, []), () => batch(-1), () => new Response("{")]) {
    const f = fixture(t, [bad]);
    await f.dial();
    assert.equal(f.phone.state.phase, "idle");
    assert.equal(f.polls.length, 1);
    assert.equal(f.timers.size, 0);
  }
});

test("a text-only retry removes only the dropped attempt from captions and history", async t => {
  const f = fixture(t, [() => batch(4, [
    { ...sentence(1, "保留。"), attempt: "ok" }, sentence(2, "撤销。"),
    { type: "drop", seq: 3, attempt: "reply" }, { ...sentence(4, "重试。"), attempt: "retry" },
  ])]);
  await f.dial();
  assert.equal(f.phone.state.assistantText, "重试。");
  assert.deepEqual(Array.from(f.phone.state.history, h => h.text), ["保留。", "重试。"]);
});

test("timeout and hangup release held bodies even with a transport that ignores abort", async t => {
  let cancelled=0;
  const stalled = () => new Response(new ReadableStream({cancel() {cancelled++;}}));
  const first=stalled(), second=stalled();
  const f=fixture(t,[()=>first,()=>second]);
  await f.dial();
  assert.equal(first.body.locked,true);
  await f.advance(15300);
  assert.equal(first.body.locked,false);
  assert.equal(second.body.locked,true);
  f.phone.end();
  await flush();
  assert.equal(second.body.locked,false);
  assert.equal(cancelled,2);
});

test("a late header discards its body and the next poll decodes split UTF-8", async t => {
  const headers=Promise.withResolvers();
  const bytes=new TextEncoder().encode(JSON.stringify({cursor:1,events:[sentence(1,"中文🙂")]}));
  const f=fixture(t,[()=>headers.promise,()=>new Response(new ReadableStream({
    start(c){ for (const b of bytes) c.enqueue(Uint8Array.of(b)); c.close(); }
  }))]);
  await f.dial();
  await f.advance(15300);
  assert.equal(f.phone.state.assistantText,"中文🙂");
  let cancelled=0;
  headers.resolve(new Response(new ReadableStream({cancel(){cancelled++;}})));
  await flush();
  assert.equal(cancelled,1);
});
