import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { INTERACTION_KINDS, CAMERA_PRESETS, GAZE_MODES, VIGOR_PRESETS } from "../src/host/avatar-contract.mjs";
import {
  CALL_EVENT_TYPES,
  SPEECH_KINDS,
  HEARTBEAT_INTERVAL_MS,
  PROGRESS_MIN_INTERVAL_MS,
  SPEAKING_HANGOVER_MS,
  DUCK_GAIN,
  BACKCHANNEL_WINDOW_MS,
} from "../src/host/call-contract.mjs";
import { DEFAULT_BRIEF_CHARS, BriefBudget } from "../src/host/brief-budget.mjs";
import { conversationGuidance, SPEECH_MODES } from "../src/host/reply-coordinator.mjs";
import { InteractionTail, phoneReply } from "../src/host/interaction-output.mjs";
import { createCameraLookTool, createLive2DTool } from "../src/host/live2d-tool.mjs";
import { TurnTracker } from "../src/host/turn-tracker.mjs";

const read = rel => readFile(new URL("../" + rel, import.meta.url), "utf8");

test("Prompt-to-Code contract: conversationGuidance matches tool names, schemas, voice tag, interactions and budget", async () => {
  const brief = conversationGuidance("brief");
  const full = conversationGuidance("full");
  assert.equal(conversationGuidance(""), "");
  assert.deepEqual(SPEECH_MODES, ["brief", "full"]);

  // 1. Tool names and key parameter enums match createLive2DTool / createCameraLookTool.
  const live2dTool = createLive2DTool({}, {});
  const cameraTool = createCameraLookTool({});
  for (const prompt of [brief, full]) {
    assert.ok(prompt.includes(live2dTool.name), "prompt must name live2d_perform tool");
    assert.ok(prompt.includes(cameraTool.name), "prompt must name live2d_camera_look tool");
    assert.ok(prompt.includes("action='status'"));
    assert.ok(live2dTool.parameters.properties.action.enum.includes("status"));
    assert.ok(prompt.includes("pulse"));
    assert.ok(live2dTool.parameters.properties.expression_mode.enum.includes("pulse"));
  }
  assert.deepEqual(live2dTool.parameters.properties.camera.enum, [...CAMERA_PRESETS]);
  assert.deepEqual(live2dTool.parameters.properties.gaze.enum, [...GAZE_MODES]);
  assert.deepEqual(live2dTool.parameters.properties.vigor.enum, [...VIGOR_PRESETS]);

  // 2. Every INTERACTION_KINDS value and cameraFacing value is documented in guidance AND stripped by InteractionTail.
  for (const kind of INTERACTION_KINDS) {
    assert.ok(brief.includes(kind), `prompt missing interaction kind ${kind}`);
    assert.ok(full.includes(kind), `full prompt missing interaction kind ${kind}`);
    const stripped = new InteractionTail().push(`好的。{"live2dcall":{"interaction":"${kind}"}}`, true);
    assert.equal(stripped, "好的。");
  }
  for (const facing of ["user", "environment"]) {
    assert.ok(brief.includes(facing), `prompt missing cameraFacing ${facing}`);
    const stripped = new InteractionTail().push(`看到了。{"live2dcall":{"cameraFacing":"${facing}"}}`, true);
    assert.equal(stripped, "看到了。");
  }

  // 3. <voice>...</voice> contract in brief guidance matches VoiceTrack parsing in phoneReply.
  assert.ok(brief.includes("<voice>...</voice>"));
  const turns = new TurnTracker();
  turns.expect("s", "r1", 1);
  turns.observe("s", { type: "turn/start", data: { turn: 1 } });
  turns.observe("s", { type: "user/message", data: { source: { kind: "user", rpcId: "r1" } } });
  const spoken = [];
  const voice = {
    beginStep: () => ({
      onVoice: text => spoken.push(text),
      onText() {},
      finish() {},
    }),
  };
  const stream = [
    { type: "text-delta", index: 0, text: "<voice>核心结论。</voice>\n\n```js\n1+1\n```" },
    { type: "block-end", index: 0, block: { type: "text", text: "<voice>核心结论。</voice>\n\n```js\n1+1\n```" } },
  ];
  const out = await Array.fromAsync(phoneReply(turns, {
    sessionId: "s",
    messages: [{ role: "user", source: { kind: "user", rpcId: "r1" } }],
  }, stream, voice));
  assert.equal(spoken.join(""), "核心结论。");
  assert.equal(out.find(e => e.type === "block-end").block.text, "```js\n1+1\n```");

  // 4. Prompt brief guidance stays within BriefBudget's hard limits (so hard cap never truncates prompt target).
  const sentenceMatch = brief.match(/最多说\s*(\d+)\s*句/);
  const charMatch = brief.match(/(\d+)\s*字内/);
  assert.ok(sentenceMatch && charMatch);
  const budget = new BriefBudget().attempt();
  budget.spend(10, true);
  budget.spend(10, true);
  assert.equal(budget.done, true, "BriefBudget must cap at 2 sentences");
  assert.equal(Number(sentenceMatch[1]), 2);
  assert.ok(Number(charMatch[1]) <= DEFAULT_BRIEF_CHARS, "prompt char target must not exceed DEFAULT_BRIEF_CHARS");
});

test("Host-Client protocol contract: shared events, speech kinds, pacing constants and build bundle stay aligned", async () => {
  assert.deepEqual(CALL_EVENT_TYPES, ["sentence", "drop", "decision", "avatar_cmd", "turn_end"]);
  assert.deepEqual(SPEECH_KINDS, ["reply", "result", "decision", "heartbeat"]);
  assert.ok(HEARTBEAT_INTERVAL_MS >= PROGRESS_MIN_INTERVAL_MS && PROGRESS_MIN_INTERVAL_MS > 0);
  assert.ok(SPEAKING_HANGOVER_MS > 0);
  assert.ok(DUCK_GAIN > 0 && DUCK_GAIN < 1);
  assert.ok(BACKCHANNEL_WINDOW_MS > 0);

  // Host, Client and build script all import the shared call-contract module.
  const [callsSrc, phoneSrc, audioSrc, buildSrc] = await Promise.all([
    read("src/host/calls.mjs"),
    read("src/client/phone.cjs"),
    read("src/client/audio.cjs"),
    read("scripts/build.mjs"),
  ]);
  assert.match(callsSrc, /from "\.\/call-contract\.mjs"/);
  assert.match(phoneSrc, /require\("\.\.\/host\/call-contract\.mjs"\)/);
  assert.match(audioSrc, /require\("\.\.\/host\/call-contract\.mjs"\)/);
  assert.match(buildSrc, /"\.\.\/host\/call-contract\.mjs"/);

  // Every event constant is emitted/handled across Host and Client.
  for (const sym of ["EVENT_SENTENCE", "EVENT_DROP", "EVENT_DECISION", "EVENT_AVATAR_CMD", "EVENT_TURN_END"]) {
    assert.ok(callsSrc.includes(sym), `calls.mjs missing ${sym}`);
    assert.ok(phoneSrc.includes(sym), `phone.cjs missing ${sym}`);
  }
});
