import assert from "node:assert/strict";
import test from "node:test";
import { phoneReply } from "../src/host/interaction-output.mjs";
import { ReplyCoordinator } from "../src/host/reply-coordinator.mjs";
import { ReplyStream } from "../src/host/speech.mjs";
import { TurnTracker } from "../src/host/turn-tracker.mjs";

const input = { role: "user", source: { kind: "user", rpcId: "request" } };
const notice = { role: "user", source: { kind: "plugin:dsh-live2dcall", form: "notice" } };
const delta = text => ({ type: "text-delta", index: 0, text });
const block = text => ({ type: "block-end", index: 0, block: { type: "text", text } });

function turn(messages) {
  const turns = new TurnTracker();
  turns.expect("session", "request", 1);
  turns.observe("session", { type: "turn/start", data: { turn: 1 } });
  for (const data of messages) turns.observe("session", { type: "user/message", data });
  return turns;
}

// Whole, single UTF-16 units, and four deterministic irregular chunkings.
function split(text, seed) {
  if (!seed) return [text];
  const parts = [];
  while (text.length) {
    const count = seed === 1 ? 1 : 1 + seed % 23;
    parts.push(text.slice(0, count));
    text = text.slice(count);
    if (seed !== 1) seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  }
  return parts;
}

test("3,240 transcript variants match independent expected text in both deltas and block-end", async () => {
  const options = { sessionId: "session", messages: [input, notice] };
  const turns = turn(options.messages);
  const current = '{"live2dcall":{"interaction":"head_pat","cameraFacing":"user"}}';
  const old = '{"interaction":"poke","poke_count":1}';
  const fence = "\x60\x60\x60";
  const trailers = ["", old, current, current + " " + old, fence + "json\n" + current + "\n" + fence];
  const track = { beginStep: () => ({ onVoice() {}, onText() {}, finish: ok => assert.equal(ok, true) }) };
  for (const seed of [0, 1, 53, 139, 2307, 7818]) for (const voice of [track, { stripOnly: true }]) {
    async function check(raw, expected) {
      const chunks = [...split(raw, seed).map(delta), block(raw)];
      if (seed % 2 === 0) chunks.push({ type: "finish", reason: { kind: "stop" } });
      const out = await Array.fromAsync(phoneReply(turns, options, chunks, voice));
      assert.equal(out.filter(e => e.type === "text-delta").map(e => e.text).join(""), expected);
      assert.equal(out.find(e => e.type === "block-end").block.text, expected);
    }
    for (const prefix of ["", " \t\n", "\uFEFF\u2002"])
      for (const v of ["回答。", "多字节🙂人声。", "甲".repeat(1999) + "🙂尾字。"])
        for (const trailer of trailers) {
          const start = prefix + "<Voice \t>" + v;
          const tagged = start + "</VOICE >";
          await check(start + trailer, v);
          await check(tagged + "\r\n\n  " + trailer, v);
          await check(start + old + "</voice>\n正文" + trailer, "正文");
          await check(tagged + "\n\n  * 重点🙂" + trailer, "  * 重点🙂");
          await check(tagged + "\r\n正文" + trailer, "正文");
          await check(prefix + v + trailer, prefix + v);
        }
  }
});

const visible = "完全相同的正文".repeat(5) + "。";
async function replay({ live, lag, loss, modes }) {
  const history = [], dropped = new Set(), pending = [];
  let seq = 0, ended = 0;
  const actions = {
    say(text, epoch, attempt, id) {
      assert.equal(epoch, 1);
      assert.equal(id, "request");
      history.push({ text, attempt });
    },
    drop(attempt) { dropped.add(attempt); },
    turnEnd() { ended++; },
  };
  const turns = turn([input]);
  const replies = new ReplyCoordinator(actions);
  const stream = new ReplyStream(actions, "session", {}, replies);
  stream.interrupt(1);
  stream.own("request", 1);
  function drain() { for (const p of pending.splice(0)) stream.take(p); }
  function send(p) {
    pending.push(p);
    if (lag === "immediate") drain();
  }
  function record(type, data) { send({ type: "event", event: { type, data, seq: ++seq } }); }
  record("turn/start", { turn: 1 });
  record("user/message", input);
  record("user/message", { source: { kind: "working-directory" } });
  // Failed attempt, same-step retry and a second step with identical visible text.
  for (let i = 0; i < 3; i++) {
    const step = i === 2 ? 2 : 1;
    const fail = i === 0;
    function emit(data) {
      const frame = { attemptId: "host-" + i, ...data };
      if (live[i] === "all" || (live[i] === "start" && data.type === "start")) replies.frame(frame);
      if (loss[i] === "all" || (loss[i] === "end" && data.type === "end") ||
          (data.type === "chunk" && loss[i] === data.index)) return;
      send({ type: "assistant-stream", frame });
    }
    const raw = "<voice>播报" + i + "。</voice>\n" + visible;
    const voice = replies.channel(turns.get("session"), modes[i], 160, () => true);
    const filtered = phoneReply(turns, { sessionId: "session", messages: [input] }, [
      { type: "block-start", index: 0, blockType: "text" },
      delta(raw.slice(0, 10)), delta(raw.slice(10)), block(raw),
      { type: "finish", reason: { kind: fail ? "error" : "stop" } },
    ], voice);
    stream.setSpeechMode(modes[i]);
    emit({ type: "start", turn: 1, step });
    let index = 0;
    for await (const chunk of filtered) emit({ type: "chunk", index: index++, chunk });
    const eventType = fail ? "assistant/attempt" : "assistant/message";
    record(eventType, { turn: 1, step, ...(!fail && { message: { content: [{ type: "text", text: visible }] } }) });
    emit({ type: "end", index, outcome: { kind: "committed", eventType, seq } });
    if (lag === "step") drain();
  }
  record("turn/end", { turn: 1, reason: { kind: "completed" } });
  drain();
  return {
    ended, speeches: history.length, dropped: dropped.size,
    retained: history.filter(e => !dropped.has(e.attempt)).map(e => e.text),
  };
}

function* triples(values) {
  for (const a of values) for (const b of values) for (const c of values) yield [a, b, c];
}
test("8,748 live/replay delivery variants retain exactly the two successful replies in order", async () => {
  for (const live of triples(["none", "start", "all"]))
    for (const loss of triples(["none", "end", "all"]))
      for (const lag of ["immediate", "step", "turn"])
        for (const a of ["brief", "full"]) for (const b of ["brief", "full"]) {
          const config = { live, lag, loss, modes: ["brief", a, b] };
          const retained = [1, 2].map(i => config.modes[i] === "full" ? visible : "播报" + i + "。");
          assert.deepEqual(await replay(config), { ended: 1, speeches: 3, dropped: 1, retained }, JSON.stringify(config));
        }
});

test("a gap in follow affects neither a committed hook nor revocation of the failed attempt", async () => {
  for (const source of ["none", "start", "all"])
    for (const lag of ["immediate", "turn"])
      for (const mode of ["brief", "full"])
        for (const missing of [0, 1, 2, 3, 4]) {
          const result = await replay({
            live: Array(3).fill(source), lag, loss: Array(3).fill(missing), modes: Array(3).fill(mode),
          });
          assert.deepEqual(result, {
            ended: 1, speeches: 3, dropped: 1, retained: mode === "full" ? [visible, visible] : ["播报1。", "播报2。"],
          });
        }
});

test("a silent tool step does not capture unrelated durable messages or a replay of the same host attempt", async () => {
  const events = [], actions = {
    say(text) { events.push(text); }, drop() { assert.fail("unexpected drop"); },
  };
  const replies = new ReplyCoordinator(actions);
  const stream = new ReplyStream(actions, "session", {}, replies);
  const event = (seq, type, data) => stream.take({type:"event", event:{seq, type, data}});
  stream.own("request", 0);
  event(1, "turn/start", {turn:1});
  event(2, "user/message", input);
  const turns = turn([input]);
  const start = {type:"start", attemptId:"tools", step:1, turn:1};
  const end = {type:"end", attemptId:"tools", index:0,
    outcome:{kind:"committed", seq:3, eventType:"assistant/message"}};
  replies.frame(start);
  replies.channel(turns.get("session"), "brief", 160, () => true).beginStep().finish(true);
  replies.frame(end);
  stream.take({type:"assistant-stream", frame:start});
  event(3, "assistant/message", {turn:1, step:1, message:{content:[{type:"tool-call"}]}});
  stream.take({type:"assistant-stream", frame:end});
  for (const seq of [4, 4, 5]) event(seq, "assistant/message", {
    turn:1, step:seq - 2, message:{content:[{type:"text", text:"仅日志。"}]},
  });
  assert.deepEqual(events, ["仅日志。","仅日志。"]);
});

test("empty text heartbeats leave the final block usable, including a summary and trailing notice", async () => {
  const messages = [input, notice], text = "<voice>只读一次。</voice>正文。" + '{"interaction":"poke"}';
  const spoken = [], replies = new ReplyCoordinator({ say: words => spoken.push(words) });
  const turns = turn(messages);
  const out = await Array.fromAsync(phoneReply(turns, {sessionId:"session", messages},
    [delta(""), delta(""), block(text)], replies.channel(turns.get("session"), "brief", 160, () => true)));
  assert.deepEqual(out.at(-1), block("正文。"));
  assert.deepEqual(spoken, ["只读一次。"]);
});
