import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Performance } from "../src/avatar/performance.mjs";
import { FRAMING, expressionsConflict } from "../src/host/avatar-contract.mjs";
import { avatarService } from "../src/host/avatar.mjs";

async function fixture(t, { motions = [], expressions = {}, moc = "rig.moc3", tracker }) {
  const root = await mkdtemp(join(tmpdir(), "avatar-metadata-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = (file, data) => writeFile(join(root, file), JSON.stringify(data));
  await put(moc, {});
  await put("texture.png", {});
  await mkdir(join(root, "Animation"));
  for (const file of motions) await put("Animation/" + file, {});
  await put("rig.vtube.json", tracker ?? {
    Hotkeys: motions.map(File => ({ Action: "TriggerAnimation", File })),
  });
  const Expressions = [];
  for (const [Name, Parameters] of Object.entries(expressions)) {
    const File = Name + ".exp3.json";
    await put(File, { Parameters });
    Expressions.push({ Name, File });
  }
  await put("rig.model3.json", { FileReferences: { Moc: moc, Textures: ["texture.png"], Expressions } });
  return (gestures, options = {}) => avatarService({ modelFile: join(root, "rig.model3.json"), gestures, ...options }).info();
}

const builtInMotions = [
  "默认手切举手.motion3.json", "举手切默认手.motion3.json",
  "竖手指切出来动画.motion3.json", "竖手指切回默认.motion3.json",
  "狗尾草切换出来.motion3.json", "狗尾草切回默认手.motion3.json",
];

test("the tracking-loss idle has a readable fallback label without changing its gesture ID", async t => {
  const File = "脱捕.motion3.json";
  const FileReferences = { IdleAnimationWhenTrackingLost: File };
  for (const [tracker, label] of [
    [{ FileReferences }, "发呆"],
    [{}, "脱捕"],
    [{ FileReferences, Hotkeys: [{ Action: "TriggerAnimation", File, Name: "愣住" }] }, "愣住"],
  ]) {
    const read = await fixture(t, { motions: [File], tracker });
    assert.deepEqual((await read()).gestureMeta, [{ id: "脱捕", label, kind: "clip" }]);
  }
});

test("known gesture pairs split by arm, custom pairs share a group, clips stay independent", async t => {
  const custom = ["举手打开.motion3.json", "举手关闭.motion3.json"];
  const read = await fixture(t, { motions: [...builtInMotions, ...custom, "wave.motion3.json"] });
  const { gestureMeta } = await read();
  assert.deepEqual(gestureMeta.filter(g => g.kind === "pair"), [
    { id: "explain", label: "举手", kind: "pair", group: "leftHand" },
    { id: "emphasize", label: "竖指", kind: "pair", group: "rightHand" },
    { id: "playful", label: "摇手", kind: "pair", group: "rightHand" },
  ]);
  assert.deepEqual(gestureMeta.find(g => g.id === "wave"), { id: "wave", label: "wave", kind: "clip" });
  const changed = await read({
    explain: custom,
    emphasize: [builtInMotions[2], custom[1]],
    playful: builtInMotions.slice(0, 2).map(file => "Animation/" + file),
  });
  assert.deepEqual(changed.gestureMeta.filter(g => g.kind === "pair").map(g => g.group),
    ["hand", "hand", "leftHand"]);
});

test("only the matching model and switches exclude tears or teeth, without transitive exclusions", async t => {
  const key = (Id, Value = 1) => ({ Id, Value, Blend: "Add" });
  const expressions = {
    流泪: [key("key2")], 兔牙: [key("key9")], 圈圈眼: [key("key3"), key("key6", 0)],
    "＞＜": [key("key5")], 屑屑眼: [key("key3", 0), key("key6")], 爱心眼: [key("key4")],
    脸红: [key("key7")], 黑脸: [key("key1")],
  };
  const read = await fixture(t, { motions: builtInMotions, expressions });
  const byId = Object.fromEntries((await read()).expressions.map(e => [e.id, e]));
  assert.deepEqual(byId.流泪.excludes, ["圈圈眼", "＞＜", "屑屑眼"]);
  assert.deepEqual(byId.兔牙.excludes, ["屑屑眼"]);
  assert.deepEqual(byId.屑屑眼.excludes, ["流泪", "兔牙"]);
  for (const id of ["圈圈眼", "＞＜"]) assert.deepEqual(byId[id].excludes, ["流泪"]);
  for (const id of ["爱心眼", "脸红", "黑脸"]) assert.equal(byId[id].excludes, undefined);
  assert.equal(byId.爱心眼.group, "eyeOverride");
  const other = await fixture(t, { expressions });
  assert.ok((await other()).expressions.every(e => !e.excludes));
  const remapped = await fixture(t, { moc: "大肥鱼.moc3", expressions: { ...expressions, 流泪: [key("alt")] } });
  assert.deepEqual((await remapped()).expressions.filter(e => e.excludes).map(e => e.id), ["兔牙", "屑屑眼"]);
});

test("only distinct Overwrite targets in the same category conflict, once per pair", async t => {
  const write = (Id, Value, Blend = "Overwrite") => ({ Id, Value, Blend });
  const read = await fixture(t, { expressions: {
    first: [write("x", 1), write("y", 1)], second: [write("x", 0), write("y", -1)],
    same: [write("x", 0), write("x", 1)], extra: [write("x", -1, "Add"), write("y", 2, "Multiply")],
    眼镜: [write("x", 2)], 鞋子: [write("x", 3)],
  } });
  const edges = Object.fromEntries((await read()).expressions.map(e => [e.id, e.excludes]));
  assert.deepEqual(edges, {
    first: ["second"], second: ["first", "same"], same: ["second"], extra: undefined,
    眼镜: ["鞋子"], 鞋子: ["眼镜"],
  });
});

test("manifest clamps legacy framing and pins semantic reactions to the model revision", async t => {
  const read = await fixture(t, { expressions: {
    spiral: [{ Id: "eyes", Value: 1 }], warm: [{ Id: "cheek", Value: 1 }],
    coat: [{ Id: "Clothes1", Value: 1 }],
  } });
  const initial = await read();
  const info = await read(null, { framing: 0.25, reactions: { dizzy: "spiral", blush: "warm", unknown: "ignored" } });
  assert.equal(info.style.framing, FRAMING.min);
  assert.equal(initial.style.framing, FRAMING.default);
  assert.deepEqual(info.reactions, { ...initial.reactions, dizzy: "spiral", blush: "warm" });
  assert.equal(info.expressions.find(exp => exp.id === "warm").icon, "blush");
  assert.notEqual((await read(null, { reactions: { blush: "warm" } })).revision, initial.revision);
  for (const id of ["expHeart", "expHappyEyes", "expTooth"]) assert.ok(!Object.hasOwn(info.axes, id));

  const performer = new Performance(info.style, () => 0.4, info.expressions, undefined, info.reactions);
  const input = { callEpoch: 1, tapId: 0, activeExpressions: ["coat"] };
  const step = delta => performer.step(0.1, Object.assign(input, delta), null);
  step({});
  step({ tapId: 1, tapBurst: true });
  for (let i = 0; i < 5; i++) step({});
  assert.ok(performer.targets.has("spiral"));
  assert.ok(performer.targets.has("warm"));
  const next = step({ callEpoch: 2, tapBurst: false });
  assert.deepEqual([...performer.targets], ["coat"]);
  assert.ok(next.expParams.Clothes1);
  assert.ok(!next.expParams.eyes && !next.expParams.cheek);
});

test("expression conflicts are symmetric across manual choices and automatic reactions", () => {
  const a = { id: "one", category: "expression", excludes: ["two"] };
  const b = { id: "two", category: "expression" };
  assert.ok(expressionsConflict(a, b));
  assert.ok(expressionsConflict(b, a));
  assert.ok(!expressionsConflict(a, { ...b, category: "outfit" }));
  const performer = new Performance({ strength: 1 }, Math.random, [a, b], undefined, { loading: "two" });
  for (let i = 0; i < 15; i++) performer.step(0.1, { activeExpressions: ["one"], thinking: true }, null);
  assert.deepEqual([...performer.targets], ["one"]);
});

test("the generic profile uses only explicit pairs, mappings and reaction axes", async t => {
  const key = Id => [{ Id, Value: 1 }];
  const motions = [...builtInMotions, "custom-in.motion3.json", "custom-out.motion3.json", "one.motion3.json"];
  const read = await fixture(t, { moc: "大肥鱼.moc3", motions, expressions: {
    圈圈眼: key("key3"), 流泪: key("key2"), 竖食指开: key("alternate"), warm: key("custom"),
  } });
  const legacy = await read();
  assert.equal(legacy.profile, "deepseek-chan");
  assert.equal(legacy.studio.groups.eyeOverride.label, "眼型");
  assert.equal(legacy.axes.expBlush, "key7");
  assert.deepEqual(legacy.autoGestures, { order: ["explain", "emphasize", "playful"], emphasis: "emphasize" });
  assert.equal(legacy.revision, (await read(null, { profile: "deepseek-chan" })).revision);
  const gestures = { greet: motions.slice(6, 8), hold: motions.slice(0, 2) };
  const options = { profile: "generic", bindings: { expBlush: "custom" }, reactions: { blush: "warm" } };
  const generic = await read(gestures, options);
  assert.equal(generic.profile, "generic");
  assert.deepEqual(generic.autoGestures.order, []);
  assert.deepEqual(generic.studio, { groups: {}, gestures: {} });
  assert.deepEqual(generic.reactions, { blush: "warm" });
  assert.equal(generic.axes.expBlush, "custom");
  assert.equal(generic.axes.expSweat, undefined);
  assert.equal(generic.gestures.emphasize, undefined);
  assert.ok(generic.expressions.some(e => e.id === "竖食指开"));
  assert.ok(generic.expressions.every(e => e.group === null && !e.excludes));
  assert.deepEqual(generic.gestureMeta.filter(g => g.kind === "pair").map(g => g.group), ["hand", "hand"]);
  const configured = await read(gestures, { ...options,
    autoGestures: { order: ["hold", "one", "missing", "greet"], emphasis: "greet" },
  });
  assert.notEqual(configured.revision, generic.revision);
  assert.deepEqual(configured.autoGestures, { order: ["hold", "greet"], emphasis: "greet" });
  assert.deepEqual(configured.gestures, generic.gestures);
  const speak = (info, emphasis) => {
    const director = new Performance(info.style, () => 0.4, info.expressions, undefined, info.reactions, info.autoGestures);
    return director.step(0.05, { turn: 1, playing: true, rms: 0.25, emphasis }, null).poses;
  };
  assert.deepEqual(speak(generic, true), []);
  assert.deepEqual(speak(configured, false), ["hold"]);
  assert.deepEqual(speak(configured, true), ["greet"]);
  await assert.rejects(read(null, { profile: "constructor" }), { status: 422 });
  await assert.rejects(read(gestures, { autoGestures: { order: "greet" } }), { status: 422 });
  await assert.rejects(read({ greet: [null, "invalid"] }), { status: 422 });
});

test("automatic gestures never reference a disabled pair", async t => {
  const read = await fixture(t, { motions: builtInMotions });
  const info = await read({ emphasize: null });
  assert.deepEqual(info.autoGestures, { order: ["explain", "playful"], emphasis: null });
});
