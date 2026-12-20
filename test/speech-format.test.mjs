import test from "node:test";
import assert from "node:assert/strict";
import { ReplyStream, Sentences, hasSpeech } from "../src/host/speech.mjs";
import { ReplyCoordinator } from "../src/host/reply-coordinator.mjs";
import { phoneReply } from "../src/host/interaction-output.mjs";
import { TurnTracker } from "../src/host/turn-tracker.mjs";

function split(chunks, mode = "brief", maxChars) {
  const heard = [];
  const sentences = new Sentences(t => heard.push(t), { mode, maxChars });
  for (const chunk of chunks) sentences.push(chunk);
  sentences.push("", true);
  return heard;
}

async function answer(steps, { mode = "brief", maxChars, chars = true, tools = false } = {}) {
  const input = { role: "user", source: { kind: "user", rpcId: "r" } };
  const turns = new TurnTracker(), heard = [], chat = [];
  turns.expect("s", "r", 1);
  turns.observe("s", { type: "turn/start", data: { turn: 1 } });
  turns.observe("s", { type: "user/message", data: input });
  const replies = new ReplyCoordinator({ say: t => heard.push(t) });
  for (const [index, text] of steps.entries()) {
    const tool = tools && index + 1 < steps.length;
    const channel = replies.channel(turns.get("s"), mode, maxChars, () => true);
    const stream = [
      ...(chars ? Array.from(text) : [text]).map(t => ({ type: "text-delta", index: 0, text: t })),
      { type: "block-end", index: 0, block: { type: "text", text } },
      ...(tool ? [{ type: "block-start", blockType: "tool-call", index: 1 },
        { type: "block-end", index: 1, block: { type: "tool-call" } }] : []),
      { type: "finish", reason: { kind: tool ? "tool-calls" : "stop" } },
    ];
    for await (const part of phoneReply(turns, { sessionId: "s", messages: [input] }, stream, channel))
      if (part.type === "block-end" && part.block.type === "text") chat.push(part.block.text);
    replies.settle(1, undefined, true);
  }
  replies.endTurn(1);
  return { heard, chat };
}

test("speech requires real content before and after clipping, including full mode", () => {
  for (const mode of ["brief", "full"]) {
    for (const text of ["”", "！！", "？！”", "…", "——", "👋", "👨‍👩‍👧", "1️⃣", " \n\t ", "✨\n！\n。"]) {
      assert.equal(hasSpeech(text), false);
      assert.deepEqual(split(Array.from(text), mode), []);
    }
    for (const text of ["嗯", "好。", "0", "ABC", "𠮷", "نعم", "2.5"])
      assert.deepEqual(split(Array.from(text), mode), [text]);
    const output = split(["好的！", "！", "”", "\n😊\n", "出发。"], mode);
    assert.ok(output.every(hasSpeech));
    assert.ok(output.join("").includes("出发。"));
  }
  const clipped = new Sentences(() => assert.fail("only punctuation fits"), { maxChars: 60 });
  clipped.say("—".repeat(60) + "好");
  assert.equal(clipped.output, 0);
});

test("a decorative voice track neither synthesizes noise nor hides the spoken fallback", async () => {
  for (const detail of ["！", "…", "”", "🙂", "  ", "？！", "1️⃣"]) {
    for (const chars of [true, false]) {
      const text = "行程排好了。";
      const result = await answer(["<voice>" + detail + "</voice>\n\n" + text], { chars });
      assert.deepEqual(result, { heard: [text], chat: [text] }, detail);
    }
  }
  assert.deepEqual((await answer(["<voice>嗯。</voice>详情。"])).heard, ["嗯。"]);
});

test("one brief limit covers all steps, both tracks and malformed tags, without truncating chat", async () => {
  for (const chars of [true, false]) {
    const steps = ["行程排好了。先到展馆。再去湖边。", "我看看地图。", "记得带水。"];
    const brief = await answer(steps, { chars, tools: true });
    assert.deepEqual(brief, { heard: ["行程排好了。", "记得带水。"], chat: steps });
    const full = await answer(steps, { chars, tools: true, mode: "full" });
    assert.equal(full.heard.join(""), steps.join(""));
    const raw = "字".repeat(400);
    for (const limit of [undefined, 60, 80, 160]) {
      for (const first of [raw, "<voice>" + raw, "<voice>" + raw + "</voice>正文。"]) {
        const r = await answer([first, "另一句。"], { maxChars: limit, chars });
        assert.equal(r.heard.join("").length, limit ?? 80);
        assert.equal(r.chat[0], first.endsWith("正文。") ? "正文。" : raw);
        assert.equal(r.chat[1], "另一句。");
      }
    }
    const two = await answer(["<voice>结论。第二句。第三句。</voice>细节。", "更多内容。"], { chars });
    assert.deepEqual(two, { heard: ["结论。", "第二句。"], chat: ["细节。", "更多内容。"] });
    assert.deepEqual((await answer(["一句", "二句", "三句"], { chars })).heard, ["一句", "二句"]);
    assert.deepEqual((await answer(["好。".repeat(80)], { chars })).heard, ["好。", "好。"]);
    assert.deepEqual((await answer(["<voice>好的。</voice>正文。", "再补一句。", "太多了。"], { chars })).heard,
      ["好的。", "再补一句。"]);
  }
});

test("a failed attempt returns all its budget, and full mode cannot reset a brief budget", () => {
  for (const failure of ["stream", "settlement"]) {
    const heard = [], drops = [];
    const replies = new ReplyCoordinator({
      say: (text, epoch, id) => heard.push({ text, id }), drop: id => drops.push(id),
    });
    const run = (text, success, mode = "brief") => {
      const step = replies.channel({ number: 2, epoch: 1 }, mode, 60, () => true).beginStep();
      step.onText(text);
      step.finish(success || failure === "settlement");
      replies.settle(2, undefined, success);
    };
    run("甲".repeat(64), false);
    run("一。二。三。", true);
    run("全文。", true, "full");
    run("第四步。", true);
    assert.equal(drops.length, 1);
    assert.deepEqual(heard.filter(p => !drops.includes(p.id)).map(p => p.text), ["一。", "二。", "全文。"]);
  }
});

test("summaries before tools leave the last sentence for the final result, including body fallback", async () => {
  for (const chars of [false, true]) {
    for (const detail of ["<voice>已找到入口。南门关闭。</voice>从北门入园。",
      "<voice>！</voice>已找到入口。南门关闭。", "已找到入口。南门关闭。"]) {
      const result = await answer([
        "<voice>我去确认。需要一点时间。</voice>第一步。",
        "<voice>我在查。查到一条。</voice>第二步。",
        detail,
      ], { chars, tools: true });
      assert.deepEqual(result.heard, ["我去确认。", "已找到入口。"]);
      assert.deepEqual(result.chat, ["第一步。", "第二步。", detail.replace(/^<voice>.*?<\/voice>/u, "")]);
    }
    const code = await answer(["<voice>```js\n42\n```</voice>核对通过。"], { chars });
    assert.deepEqual(code.heard, ["核对通过。"]);
  }
});

test("unhooked stream, repaired stream and durable-only tools reserve the final sentence", () => {
  for (const kind of ["unframed", "frames", "gap"]) {
    const heard = [];
    const stream = new ReplyStream({ say: t => heard.push(t), drop() {} });
    const record = (seq, type, data) => stream.take({ type: "event", event: { seq, type, data } });
    const frame = data => stream.take({ type: "assistant-stream", frame: { attemptId: "try", ...data } });
    stream.own("id", 0);
    record(1, "turn/start", { turn: 1 });
    record(2, "user/message", { source: { kind: "user", rpcId: "id" } });
    const text = "我去查一下。稍等一会儿。";
    if (kind !== "unframed") {
      frame({ type: "start", turn: 1, step: 1 });
      frame({ type: "chunk", index: 0, chunk: { type: "text-delta", text: kind === "gap" ? text.slice(0, 6) : text } });
      if (kind === "frames") frame({ type: "chunk", index: 1, chunk: { type: "block-start", blockType: "tool-call" } });
    }
    record(3, "assistant/message", { step: 1, message: { content: [{ type: "text", text }, { type: "tool-call" }] } });
    if (kind !== "unframed") frame({ type: "end", index: 2, outcome: { kind: "committed", eventType: "assistant/message", seq: 3 } });
    record(4, "assistant/message", { step: 2, message: { content: [{ type: "text", text: "已经完成。还有细节。" }] } });
    assert.deepEqual(heard, ["我去查一下。", "已经完成。"], kind);
  }
});

test("stream and durable fallback share a turn with the hook and reset only on a new input", () => {
  const heard = [], actions = { say: s => heard.push(s), drop() {} };
  const hooks = new ReplyCoordinator(actions);
  const stream = new ReplyStream(actions, "s", {}, hooks);
  let seq = 0;
  const record = (type, data) => stream.take({ type: "event", event: { type, data, seq: ++seq } });
  const message = text => record("assistant/message", { message: { content: [{ type: "text", text }] } });
  for (const number of [1, 2]) {
    const requestId = String(number);
    stream.own(requestId, 0);
    // The live model can get ahead of the subscription's turn/start.
    const step = hooks.channel({ number, requestId, epoch: 0 }, "brief", 80, () => true).beginStep();
    step.onVoice("概要。", true);
    step.finish(true);
    record("turn/start", { turn: number });
    record("user/message", { source: { kind: "user", rpcId: requestId } });
    message("摘要对应的正文。");
    message("补充。余下文字。");
    message("后续的消息。");
    record("turn/end", { turn: number, reason: { kind: "completed" } });
  }
  assert.deepEqual(heard, ["概要。", "补充。", "概要。", "补充。"]);
});

function allSplits(text, expected, mode = "brief", maxChars) {
  const check = (parts, position) =>
    assert.deepEqual(split(parts, mode, maxChars), expected, mode + " split " + position + " in " + text.slice(0, 32));
  check([text], "whole");
  check(text.split(""), "units");
  for (let i = 0; i <= text.length; i++) check([text.slice(0, i), text.slice(i)], i);
}

test("quotes and repeated terminal marks stay with speech, never on their own", () => {
  for (const mode of ["brief", "full"]) {
    allSplits("他说：“好的。”", ["他说：“好的。”"], mode);
    allSplits("她说：「可以出发了！」然后走过来。", ["她说：「可以出发了！」", "然后走过来。"], mode);
    allSplits("真的吗？！太好了！！", ["真的吗？", "太好了！"], mode);
    allSplits("已经完成。……", ["已经完成。"], mode);
    allSplits("他说：“好了吗？！”接着笑了。", ["他说：“好了吗？”", "接着笑了。"], mode);
    allSplits("好的。😊\n结果如下。", ["好的。", "结果如下。"], mode);
  }
});

test("only matching closers travel with the sentence, even across an earlier pause", () => {
  for (const mode of ["brief", "full"]) {
    allSplits("（他说：“好了！”）然后走了。", ["（他说：“好了！”）", "然后走了。"], mode);
    allSplits("“明白了。”）第二句。", ["“明白了。”", "第二句。"], mode);
    allSplits("！！”好了。", ["好了。"], mode);
    allSplits('HELLO!"New".', ["HELLO!", '"New".'], mode);
    const prefix = "他说：“这份报告我们其实已经准备了很久了，";
    allSplits(prefix + "现在终于完成了。”", [prefix, "现在终于完成了。”"], mode);
  }
});

test("list structure and early commas give the same boundaries for all chunk sizes", () => {
  allSplits("已完成！\n+ 新增功能。\n+ 下一项。", ["已完成！"]);
  allSplits("已完成！\n+ 新增功能。\n+ 下一项。", ["已完成！", "新增功能。下一项。"], "full");
  allSplits("1. 打开面板。\n2. 选择服务。", ["打开面板。"]);
  allSplits("1. 打开面板。\n2. 选择服务。", ["打开面板。", "选择服务。"], "full");
  allSplits("1. Alpha\n2. Beta\n3. Gamma", ["Alpha", "Beta Gamma"], "full");
  allSplits("1. 开始。2. 结束。", ["开始。", "结束。"]);
  const start = "好的，接下来我们从第一条记录开始依次核对这些内容，";
  const end = "然后按照现在的顺序整理完整的过程并在这个问题确认以后给你一个详细的说明。";
  allSplits(start + end, [start, end]);
  allSplits("版本 0.3.6，等待 1.5 秒即可。", ["版本 0.3.6，等待 1.5 秒即可。"]);
});

test("a link is removed before segmentation even if the URL or query crosses many chunks", () => {
  const url = "https://example.test/path(1)/" + "a".repeat(172) + "?q=read&lang=zh";
  for (const mode of ["brief", "full"]) {
    allSplits("已经看完[接口说明](" + url + ")。", ["已经看完接口说明。"], mode);
    allSplits("请看" + url + "，谢谢。", ["请看链接，谢谢。"], mode);
    allSplits("文档 [说明](file:///public/docs.txt#L20)。", ["文档 说明。"], mode);
    allSplits("示例是 `if (ok) { return 1; }`。请看 `README.md`。", ["示例是 代码。", "请看 README.md。"], mode);
  }
});

test("numeric expressions survive forced boundaries and never become a different value at the brief limit", () => {
  for (const value of ["12.34", "1,234.56", "v0.3.6", "20:30", "2026-12-19", "12.5%"]) {
    const prefix = "甲".repeat(56);
    const rest = value + "，请核实。";
    allSplits(prefix + rest, [prefix, rest], "full");
    allSplits(prefix + rest, [prefix, rest], "brief", 160);
    allSplits("甲".repeat(78) + rest, ["甲".repeat(78)]);
  }
  allSplits("甲".repeat(100), ["甲".repeat(60)], "brief", 60);
  allSplits("字".repeat(100), ["字".repeat(80)]);
});
