import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { FRAMING } from "./avatar-contract.mjs";
import {
  avatarProfile, gestureGroup, motionLabel, expressionMetadata, reactionMap,
} from "./avatar-presets.mjs";
import { PhoneError } from "./error.mjs";

const runtime = "mochi2d";
const workerFile = new URL("../../lib/avatar-mochi-worker.js", import.meta.url);
const assetLimit = 64 * 1024 * 1024;
const bad = (message) => new PhoneError(422, message);
function localPath(value) {
  if (typeof value !== "string" || !value)
    throw bad("请配置有效的本地形象文件路径");
  const p = value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
  if (!isAbsolute(p)) throw bad("形象素材须使用本机绝对路径");
  return p;
}

async function inside(root, name) {
  if (
    typeof name !== "string" ||
    !name ||
    isAbsolute(name) ||
    /[:\\\x00]/.test(name)
  )
    throw bad("模型引用了无效的素材路径");
  const p = await realpath(resolve(root, name));
  const rel = relative(root, p);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel))
    throw bad("模型素材超出已选目录");
  return p;
}
async function bytes(p, max = assetLimit) {
  const info = await stat(p);
  if (!info.isFile() || info.size > max) throw bad("形象文件过大或无效");
  return readFile(p);
}
const jsonFile = async (p) =>
  JSON.parse((await bytes(p, 4 * 1024 * 1024)).toString("utf8"));
const own = (o, k) => Object.hasOwn(o || {}, k);

function annotateExclusions(profile, expressions, moc, available) {
  function exclude(a, b) {
    if (!a || !b || a.id === b.id || a.category !== b.category) return;
    (a.excludes ??= new Set()).add(b.id);
    (b.excludes ??= new Set()).add(a.id);
  }
  // Only absolute targets conflict. Match the mixer's last write within
  // each expression, without turning shared additive channels into groups.
  const overwrites = new Map();
  for (const exp of expressions) {
    const targets = new Map();
    for (const p of exp.params) {
      if (p.blend === "Overwrite") targets.set(p.id, p.value);
    }
    for (const [id, value] of targets) {
      if (!overwrites.has(id)) overwrites.set(id, []);
      const writers = overwrites.get(id);
      for (const writer of writers) {
        if (value !== writer.value) exclude(exp, writer.exp);
      }
      writers.push({ exp, value });
    }
  }
  profile.exclusions?.(moc, available, expressions, exclude);
  for (const exp of expressions) {
    if (exp.excludes) exp.excludes = [...exp.excludes];
  }
}

function automaticGestures(profile, meta, settings) {
  const pairs = new Set(meta.filter(g => g.kind === "pair").map(g => g.id));
  const { order = profile.autoGestures.order, emphasis = profile.autoGestures.emphasis } = settings ?? {};
  if ((settings != null && (typeof settings !== "object" || Array.isArray(settings))) ||
      !Array.isArray(order) || !order.every(id => typeof id === "string") ||
      (emphasis !== null && typeof emphasis !== "string"))
    throw bad("自动手势需要动作名称列表和可选的强调动作");
  // A profile can describe more motions than this model actually ships.
  return { order: order.filter(id => pairs.has(id)), emphasis: pairs.has(emphasis) ? emphasis : null };
}

async function catalog(cfg) {
  const profileId = cfg.profile ?? "deepseek-chan";
  const profile = avatarProfile(profileId);
  if (!profile) throw bad("未知的形象配置，请检查 avatar.profile");
  const model = await realpath(localPath(cfg.modelFile));
  if (!model.endsWith(".model3.json")) throw bad("请选择 .model3.json 模型");
  const root = dirname(model),
    manifest = await jsonFile(model);
  const refs = manifest.FileReferences,
    entries = [];
  async function asset(name, type, suffix) {
    if (!name?.toLowerCase().endsWith(suffix)) throw bad("模型引用格式错误");
    await inside(root, name);
    entries.push({ name, type });
    return entries.length - 1;
  }
  const moc = await asset(refs.Moc, "application/octet-stream", ".moc3");
  if (
    !Array.isArray(refs.Textures) ||
    !refs.Textures.length ||
    refs.Textures.length > 32
  )
    throw bad("模型纹理清单无效");
  const textures = [];
  for (const name of refs.Textures)
    textures.push(await asset(name, "image/png", ".png"));
  const physics = refs.Physics
    ? await asset(refs.Physics, "application/json", ".physics3.json")
    : null;
  const stem = relative(root, model).slice(0, -".model3.json".length);
  let tracker = {};
  try {
    tracker = await jsonFile(
      await inside(root, cfg.trackingFile || stem + ".vtube.json"),
    );
  } catch (e) {
    if (cfg.trackingFile || e.code !== "ENOENT") throw e;
  }
  const inputs = Array.isArray(tracker.ParameterSettings)
    ? tracker.ParameterSettings
    : [];
  const mapped = (input, fallback) =>
    inputs.find((v) => v.Input === input)?.OutputLive2D || fallback;
  const group = (name) =>
    manifest.Groups?.find((g) => g.Name === name)?.Ids || [];
  const eyes = group("EyeBlink").length ? group("EyeBlink") : [
    mapped("EyeOpenLeft", "ParamEyeLOpen"), mapped("EyeOpenRight", "ParamEyeROpen"),
  ];
  // VTube Studio can drive EyeSmile and the mouth from the same input.
  const smileMappings = inputs.filter(v =>
    ["MouthSmile", "VoiceFrequencyPlusMouthSmile"].includes(v.Input)
    && v.OutputLive2D && v.OutputLive2D !== "EyeSmile" && !eyes.includes(v.OutputLive2D));
  const smile = smileMappings.some(v => v.OutputLive2D === "ParamMouthForm")
    ? "ParamMouthForm" : smileMappings[0]?.OutputLive2D || "ParamMouthForm";
  const mouthOpen = mapped("MouthOpen", mapped("VoiceVolumePlusMouthOpen", "ParamMouthOpenY"));
  // A model can group several mouth controls together. A known opening
  // takes precedence over group order, and a smile/eye is never an opening.
  const otherFaceIds = new Set([...eyes, smile, "ParamMouthForm", cfg.bindings?.smile]);
  const lipIds = group("LipSync").filter(id => !otherFaceIds.has(id));
  const mouth = [mouthOpen, "ParamMouthOpenY", "ParamMouthOpen"].find(id => lipIds.includes(id))
    || lipIds[0] || mouthOpen;
  const axes = {
    mouth,
    eyes,
    breath: inputs.find((v) => v.UseBreathing)?.OutputLive2D || "ParamBreath",
    headX: mapped("FaceAngleX", "ParamAngleX"),
    headY: mapped("FaceAngleY", "ParamAngleY"),
    headZ: mapped("FaceAngleZ", "ParamAngleZ"),
    posX: "PositionX",
    posY: "PositionY",
    posZ: "PositionZ",
    lean: "LeanInput",
    gazeX: mapped("EyeRightX", "ParamEyeBallX"),
    gazeY: mapped("EyeRightY", "ParamEyeBallY"),
    bodyX: "ParamBodyAngleX",
    bodyY: "ParamBodyAngleY",
    bodyZ: "ParamBodyAngleZ",
    smile,
    eyeSmile:
      inputs.find((v) => v.OutputLive2D === "EyeSmile")?.OutputLive2D ||
      "EyeSmile",
    squintL: "LEyeSquint",
    squintR: "REyeSquint",
    jawOpen: mapped("JawOpen", "JawOpen"),
    mouthFunnel: mapped("MouthFunnel", "MouthFunnel"),
    mouthPucker: mapped("MouthPucker", "MouthPuckerWiden"),
    mouthSmileL: mapped("mouthSmileL", "MouthSmile_L"),
    mouthSmileR: mapped("mouthSmileR", "MouthSmile_R"),
    browL: "ParamBrowLY",
    browR: "ParamBrowRY",
    browInner: mapped("BrowInnerUp", "BrowInnerUp"),
    ...profile.axes,
    ...cfg.bindings,
  };
  const gestures = Object.create(null),
    gestureMeta = [],
    directory = cfg.motionDirectory || "Animation";
  const usedMotions = new Set();
  let idleMotion = null;
  const idleName =
    cfg.idleMotion === false
      ? null
      : cfg.idleMotion || directory + "/IDLE.motion3.json";
  if (idleName) {
    try {
      idleMotion = await asset(idleName, "application/json", ".motion3.json");
      usedMotions.add(idleName.split("/").pop().toLowerCase());
    } catch (e) {
      if (cfg.idleMotion || e.code !== "ENOENT") throw e;
    }
  }
  const triggerHotkeys = (tracker.Hotkeys || []).filter(
    (h) => h?.Action === "TriggerAnimation" && typeof h.File === "string",
  );
  const available = new Set(triggerHotkeys.map((h) => h.File));
  const hotkeyLabelByFile = new Map();
  for (const h of triggerHotkeys) {
    const base = h.File.split("/").pop().toLowerCase();
    if (typeof h.Name === "string" && h.Name.trim() && !hotkeyLabelByFile.has(base)) {
      hotkeyLabelByFile.set(base, h.Name.trim());
    }
  }
  const states = new Set([...Object.keys(profile.pairs), ...Object.keys(cfg.gestures || {})]);
  for (const state of states) {
    if (!state.trim() || state.length > 80 || state === "__proto__")
      throw bad("手势名称无效");
    const preset = own(profile.pairs, state) ? profile.pairs[state] : null;
    const explicit = own(cfg.gestures, state);
    const pair = explicit ? cfg.gestures[state] : preset.files;
    if (!pair || (!explicit && !pair.every((n) => available.has(n)))) continue;
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(file => typeof file === "string" && file))
      throw bad("手势需要一对进入和收回动作");
    gestures[state] = [];
    for (const file of pair) {
      const rel = file.includes("/") ? file : directory + "/" + file;
      gestures[state].push(
        await asset(rel, "application/json", ".motion3.json"),
      );
      usedMotions.add(rel.split("/").pop().toLowerCase());
    }
    gestureMeta.push({
      id: state,
      label: preset?.label ?? state,
      kind: "pair",
      group: gestureGroup(profile, pair),
    });
  }
  const extraMotionCandidates = [];
  const seenExtra = new Set();
  const lostIdle = tracker.FileReferences?.IdleAnimationWhenTrackingLost;
  const pushExtra = (rel, label) => {
    if (typeof rel !== "string" || !rel.toLowerCase().endsWith(".motion3.json"))
      return;
    const base = rel.split("/").pop();
    const key = base.toLowerCase();
    if (usedMotions.has(key) || seenExtra.has(key)) return;
    seenExtra.add(key);
    const stem = base.replace(/\.motion3\.json$/i, "");
    const fallback = motionLabel(profile, stem, typeof lostIdle === "string" &&
      lostIdle.split("/").pop().toLowerCase() === key);
    extraMotionCandidates.push({
      rel: rel.includes("/") ? rel : directory + "/" + rel,
      stem,
      label: (typeof label === "string" && label.trim()) || hotkeyLabelByFile.get(key) || fallback,
    });
  };
  for (const h of triggerHotkeys) pushExtra(h.File, h.Name);
  for (const list of Object.values(manifest.FileReferences?.Motions || {})) {
    if (!Array.isArray(list)) continue;
    for (const item of list) pushExtra(item?.File, item?.Name);
  }
  if (cfg.discoverExtraMotions !== false) {
    try {
      const motionDirPath = await inside(root, directory);
      const files = (await readdir(motionDirPath)).sort();
      for (const f of files) {
        if (f.toLowerCase().endsWith(".motion3.json")) pushExtra(f, "");
      }
    } catch (e) {
      if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e;
    }
  }
  for (const cand of extraMotionCandidates) {
    try {
      const id = cand.stem;
      if (!id || own(gestures, id)) continue;
      const assetId = await asset(cand.rel, "application/json", ".motion3.json");
      gestures[id] = [assetId];
      gestureMeta.push({ id, label: cand.label, kind: "clip" });
    } catch (e) {
      if (e.code === "ENOENT") continue;
      throw e;
    }
  }
  const expDir = cfg.expDirectory || "Exp3";
  const resolveExp = async (name) => {
    try {
      return await inside(root, name);
    } catch (e) {
      if (e.code !== "ENOENT" || name.includes("/")) throw e;
      return inside(root, expDir + "/" + name);
    }
  };
  const reactions = reactionMap(profile, cfg.reactions);
  const expCandidates = [];
  const seenExp = new Set();
  for (const h of tracker.Hotkeys || []) {
    if (h?.Action !== "ToggleExpression" || typeof h.File !== "string")
      continue;
    if (!h.File.toLowerCase().endsWith(".exp3.json")) continue;
    if (seenExp.has(h.File)) continue;
    seenExp.add(h.File);
    expCandidates.push({ file: h.File, name: h.Name });
  }
  for (const e of manifest.FileReferences?.Expressions || []) {
    if (typeof e?.File !== "string" || !e.File.toLowerCase().endsWith(".exp3.json"))
      continue;
    if (seenExp.has(e.File)) continue;
    seenExp.add(e.File);
    expCandidates.push({ file: e.File, name: e.Name });
  }
  const expressions = [];
  for (const cand of expCandidates) {
    const baseName = cand.file.split("/").pop().replace(/\.exp3\.json$/i, "");
    const label = (typeof cand.name === "string" && cand.name.trim()) || baseName;
    if (profile.skip.has(baseName) || profile.skip.has(label)) continue;
    let expPath;
    try {
      expPath = await resolveExp(cand.file);
    } catch (e) {
      if (e.code === "ENOENT") continue;
      throw e;
    }
    const expData = await jsonFile(expPath);
    const params = Array.isArray(expData.Parameters)
      ? expData.Parameters.filter(
          (p) => typeof p?.Id === "string" && Number.isFinite(Number(p.Value)),
        ).map((p) => ({
          id: p.Id,
          value: Number(p.Value),
          blend: p.Blend === "Multiply" || p.Blend === "Overwrite" ? p.Blend : "Add",
        }))
      : [];
    if (!params.length) continue;
    expressions.push({
      id: baseName,
      label,
      ...expressionMetadata(profile, baseName, label, params, reactions),
      fadeIn: Number(expData.FadeInTime) || 0.35,
      fadeOut: Number(expData.FadeOutTime) || 0.35,
      params,
    });
  }
  annotateExclusions(profile, expressions, refs.Moc, available);
  const presentation = {
    profile: profileId,
    studio: profile.studio,
    autoGestures: automaticGestures(profile, gestureMeta, cfg.autoGestures),
  };
  const tune = (k, fallback, lo, hi) => {
    const n = cfg[k] ?? fallback;
    if (typeof n !== "number" || !Number.isFinite(n) || n < lo || n > hi)
      throw bad("形象参数 " + k + " 超出范围");
    return n;
  };
  const style = {
    strength: tune("strength", 0.82, 0, 1.5),
    fps: tune("fps", 30, 10, 60),
    textureLimit: tune("textureLimit", 4096, 512, 8192),
    framing: Math.max(FRAMING.min, tune("framing", FRAMING.default, 0.25, FRAMING.max)),
    gestureInterval: tune("gestureInterval", 5.8, 2, 30),
    gazeHoldMs: tune("gazeHoldMs", 1400, 100, 10000),
    mouthGain: tune("mouthGain", 5, 1, 16),
  };
  // Serve the same bytes that identified this manifest, even during an upgrade.
  const worker = await bytes(workerFile, 4 * 1024 * 1024).catch(e => {
    if (e.code !== "ENOENT") throw e;
    throw bad("缺少 Mochi2D 渲染器，请重新安装 Live2DCall 并重启 DSH");
  });
  if (!worker.length) throw bad("Mochi2D 渲染器为空，请重新安装 Live2DCall 并重启 DSH");
  const revision = createHash("sha256")
    .update(worker)
    .update(
      JSON.stringify([
        model,
        entries,
        axes,
        style,
        presentation,
        gestures,
        gestureMeta,
        expressions,
        reactions,
        idleMotion,
        runtime,
      ]),
    )
    .digest("hex")
    .slice(0, 24);
  return {
    root,
    entries,
    worker,
    info: {
      enabled: true,
      runtime,
      revision,
      moc,
      textures,
      physics,
      idleMotion,
      axes,
      ...presentation,
      gestures,
      gestureMeta,
      expressions,
      reactions,
      style,
      count: entries.length,
      credit: String(cfg.credit ?? "").slice(0, 180),
    },
  };
}

export function avatarService(settings) {
  let pending, last;
  async function current() {
    const cfg =
      typeof settings?.get === "function" ? settings.get() : settings || {};
    if (cfg.enabled === false || !cfg.modelFile) return null;
    // Accept the old runtime setting without consulting its external code.
    if (cfg.runtime !== undefined && cfg.runtime !== runtime && cfg.runtime !== "cubism")
      throw bad("avatar.runtime 仅支持 mochi2d，请删除或更正此设置");
    const key = JSON.stringify(Object.keys(cfg)
      .filter(k => k !== "runtime" && k !== "coreFile" && k !== "coreSha256")
      .map(k => [k, cfg[k]]));
    if (key !== last || !pending) {
      last = key;
      const building = catalog(cfg);
      pending = building;
      building.catch(() => {
        if (pending === building) pending = null;
      });
    }
    return pending;
  }
  return {
    async info() {
      return (await current())?.info || { enabled: false, runtime };
    },
    async file(id, revision) {
      if (id !== "worker" && !/^(0|[1-9]\d*)$/.test(id))
        throw new PhoneError(404, "未知形象素材");
      const c = await current();
      if (!c || c.info.revision !== revision)
        throw new PhoneError(409, "请重新加载形象");
      const response = (body, type) =>
        new Response(body, {
          headers: {
            "content-type": type,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
        });
      if (id === "worker") return response(c.worker, "application/javascript");
      const item = c.entries[Number(id)];
      if (!item) throw new PhoneError(404, "未知形象素材");
      return response(await bytes(await inside(c.root, item.name)), item.type);
    },
  };
}
