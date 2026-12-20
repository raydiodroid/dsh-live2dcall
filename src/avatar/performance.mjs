import { PROCEDURAL_ACTIONS, expressionsConflict } from "../host/avatar-contract.mjs";
import { DEFAULT_REACTIONS, DEFAULT_AUTO_GESTURES } from "../host/avatar-presets.mjs";

const approach = (a, b, speed, dt) => a + (b - a) * (1 - Math.exp(-speed * dt));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function createAvatarContext(canvas, mobile) {
  const glOpts = {
    alpha: true,
    antialias: !mobile,
    premultipliedAlpha: true,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: false,
    powerPreference: mobile ? "default" : "low-power",
  };
  let gl;
  try {
    gl = canvas.getContext("webgl2", glOpts);
  } catch {
    // Older WebViews may throw instead of returning null.
  }
  if (!gl) throw Error("Mochi2D 需要 WebGL 2，请检查硬件加速或更新浏览器");
  return gl;
}

const actionDurations = new Map(PROCEDURAL_ACTIONS.map(a => [a.id, a.duration]));
const emptyList = [];

// A single clock blends eye, head, torso and gesture responses. It never gates audio.
class Performance {
  constructor(style, random = Math.random, expressions = [], motionEnd = () => {},
      reactions = DEFAULT_REACTIONS, autoGestures = DEFAULT_AUTO_GESTURES) {
    this.autoGestures = autoGestures;
    this.reactions = reactions;
    this.style = style;
    this.random = random;
    this.expDefs = new Map();
    this.expWeights = new Map();
    this.targets = new Set();
    this.motionEnd = motionEnd;
    for (const exp of expressions || []) {
      if (!exp?.id) continue;
      // Within one expression the last absolute write wins. Between
      // expressions, blend absolute writes by weight during a switch.
      const params = exp.params || emptyList;
      const absolute = new Map();
      for (const p of params) if (p.blend === "Overwrite") absolute.set(p.id, p);
      this.expDefs.set(exp.id, { ...exp, params: params.filter(p =>
        p.blend !== "Overwrite" || absolute.get(p.id) === p) });
      this.expWeights.set(exp.id, 0);
    }
    this.t = 0;
    this.lookAt = 0;
    this.blinkAt = 1 + random() * 2;
    this.blinkStart = -10;
    this.doubleBlinked = false;
    this.breathePhase = random() * 6;
    this.eyeX =
      this.eyeY =
      this.headX =
      this.headY =
      this.roll =
      this.shoulder =
      this.posX =
      this.posY =
      this.posZ =
      this.lean =
      this.brow =
      this.smile =
        0;
    this.gazeX =
      this.gazeY =
      this.energy =
      this.vowelForm =
      this.accent =
      this.attention =
      this.thinking =
      this.talking =
      this.happy =
      this.concerned =
      this.tapGlow =
        0;
    this.nodAt = -10;
    this.lastNod = -10;
    this.tapAt = -10;
    this.dizzyAt = -10;
    this.lastTapId = undefined;
    this.lastTapZone = "body";
    this.gesture = null;
    this.pulse = null;
    this.tracks = new Map();
    this.nextGesture = 0;
    this.handUntil = 0;
    this.lastGate = null;
    this.turn = 0;
  }
  conflictsWithSelection(candidate) {
    for (const active of this.targets) {
      if (expressionsConflict(candidate, this.expDefs.get(active))) return true;
    }
    return false;
  }
  addReaction(id) {
    const candidate = this.expDefs.get(id);
    if (candidate && !this.conflictsWithSelection(candidate)) this.targets.add(id);
  }
  resetCall(s) {
    // A hidden Worker can resume directly in another call. Drop even the
    // fading weights of old reactions, while leaving pinned choices intact.
    this.callEpoch = s.callEpoch;
    this.lastTapId = s.tapId;
    this.tapAt = this.dizzyAt = this.nodAt = this.lastNod = -10;
    this.tapGlow = this.happy = this.concerned = this.thinking = this.talking = 0;
    this.pulse = this.gesture = null;
    this.turn = this.nextGesture = 0;
    this.tracks.clear();
    for (const id of this.expWeights.keys())
      if (!s.activeExpressions?.includes(id)) this.expWeights.set(id, 0);
  }
  step(dt, s, pointer, reduced = false) {
    if (s.callEpoch !== this.callEpoch) this.resetCall(s);
    dt = clamp(dt, 0, 0.1);
    const t = (this.t += dt);
    const gate = s.turn;
    const cut = this.lastGate !== null && this.lastGate !== gate;
    this.lastGate = gate;
    if (s.tapId !== undefined && this.lastTapId !== s.tapId) {
      if (this.lastTapId !== undefined) {
        this.tapAt = t;
        this.lastTapZone = s.tapZone === "head" ? "head" : "body";
        if (s.tapBurst) this.dizzyAt = t;
      }
      this.lastTapId = s.tapId;
    }
    const tapAge = t - this.tapAt;
    const tapping = tapAge >= 0 && tapAge < 1.8;
    const dizzying = t - this.dizzyAt >= 0 && t - this.dizzyAt < 2.2;
    this.tapGlow = approach(
      this.tapGlow,
      tapping ? Math.sin((tapAge / 1.8) * Math.PI) : 0,
      tapping ? 14 : 5,
      dt,
    );
    if (t >= this.lookAt) {
      this.gazeX = (this.random() - 0.5) * 0.72;
      this.gazeY = (this.random() - 0.5) * 0.28;
      this.lookAt = t + 1.2 + this.random() * 2.8;
    }
    if (t >= this.blinkAt) {
      this.blinkStart = t;
      if (!this.doubleBlinked && this.random() < 0.2) {
        this.doubleBlinked = true;
        this.blinkAt = t + 0.26;
      } else {
        this.doubleBlinked = false;
        this.blinkAt = t + 2.0 + this.random() * 3.6;
      }
    }
    const blinkAge = t - this.blinkStart;
    const rawEye =
      blinkAge < 0.068
        ? 1 - blinkAge / 0.068
        : Math.min(1, (blinkAge - 0.068) / 0.14);
    const focus = s.listening ? 1 : 0;
    this.attention = approach(this.attention, focus, 4.5, dt);
    const thinkTarget = s.thinking && !s.playing && !s.listening ? 1 : 0;
    this.thinking = approach(this.thinking, thinkTarget, 3.6, dt);
    const speaking = s.playing && !s.blocked;
    const rms = speaking && Number.isFinite(s.rms) ? clamp(s.rms, 0, 1) : 0;
    // The input is linear RMS. A soft knee keeps accented syllables distinct
    // even when the user's mouth gain takes them above unity.
    const driven = Math.max(0, rms - 0.008) * (this.style.mouthGain ?? 5);
    const amp = Math.pow(driven / (1 + driven), 0.72);
    if (cut || !speaking) {
      this.energy = 0;
      this.vowelForm = 0;
    }
    const prevEnergy = this.energy;
    this.energy = approach(this.energy, amp, amp > this.energy ? 24 : 10, dt);
    if (!amp && this.energy < 0.001) this.energy = 0;
    const rise = Math.max(0, this.energy - prevEnergy);
    this.accent = approach(this.accent, clamp(rise * 6, 0, 1), 16, dt);
    const mouth = clamp(this.energy * (1 + 0.045 * this.accent), 0, 1);
    const form = Number.isFinite(s.mouthForm)
      ? clamp(s.mouthForm, -1, 1)
      : 0.18 * this.accent - 0.08 * this.energy;
    this.vowelForm = approach(this.vowelForm, speaking ? form : 0, 22, dt);
    const vowel = mouth * this.vowelForm;
    this.talking = approach(
      this.talking,
      !s.blocked && s.playing ? 1 : 0,
      s.playing ? 8 : 3.5,
      dt,
    );
    this.happy = approach(this.happy, s.mood === "happy" ? 1 : 0, 4, dt);
    this.concerned = approach(
      this.concerned,
      s.mood === "concerned" ? 1 : 0,
      4,
      dt,
    );
    if (s.listening && (s.micRms || 0) > 0.024 && t - this.lastNod > 1.35) {
      this.nodAt = t;
      this.lastNod = t;
    }
    const nodAge = t - this.nodAt;
    const nodWave =
      nodAge >= 0 && nodAge < 0.52
        ? -Math.sin((nodAge / 0.52) * Math.PI) * 0.22
        : 0;
    // Commands are immutable snapshots. Keep time on the Worker clock so a
    // hidden panel pauses playback and a late completion cannot cancel a replay.
    const actions = s.actions || emptyList;
    for (const seq of this.tracks.keys()) {
      if (!actions.some(a => a.seq === seq)) this.tracks.delete(seq);
    }
    let actHeadX = 0, actHeadY = 0, actRoll = 0, actPosY = 0,
      actLean = 0, actBrow = 0, actSmile = 0, acting = false;
    for (const { name, seq } of actions) {
      if (!this.tracks.has(seq)) this.tracks.set(seq, t);
      const start = this.tracks.get(seq);
      if (start === null) continue;
      const p = (t - start) / actionDurations.get(name);
      if (!(p < 1) || reduced || !this.style.strength) {
        this.tracks.set(seq, null);
        this.motionEnd(seq);
        continue;
      }
      acting = true;
      const env = Math.sin(p * Math.PI);
      if (name === "nod") {
        const wave = -Math.sin(p * Math.PI * 2) * env;
        actHeadY += 0.36 * wave;
        actPosY += 0.14 * wave;
        actSmile += 0.22 * env;
      } else if (name === "shake") {
        const wave = Math.sin(p * Math.PI * 3) * env;
        actHeadX += 0.44 * wave;
        actRoll -= 0.14 * wave;
      } else if (name === "tilt") {
        actRoll += 0.48 * env;
        actHeadX += 0.14 * env;
        actHeadY += 0.12 * env;
        actBrow += 0.22 * env;
        actLean -= 0.16 * env;
      } else if (name === "lean_in") {
        actLean -= 0.68 * env;
        actHeadY += 0.08 * env;
        actPosY += 0.16 * env;
        actSmile += 0.28 * env;
      }
    }
    const vigorMul =
      s.vigor === "calm" ? 0.45 : s.vigor === "lively" ? 1.4 : 1;
    const strength = reduced
      ? 0
      : clamp(this.style.strength * vigorMul, 0, 1.5);
    const breath = (1 - Math.cos(t * 1.42 + this.breathePhase)) * 0.5;
    const driftX =
      0.22 * Math.sin(0.57 * t) +
      0.13 * Math.sin(1.19 * t + 1.1) +
      0.07 * Math.cos(0.31 * t + 2.3);
    const driftY =
      0.14 * Math.sin(0.73 * t + 0.4) + 0.08 * Math.cos(1.37 * t);
    const driftZ =
      0.2 * Math.sin(0.49 * t + 0.8) + 0.1 * Math.cos(1.07 * t + 1.9);
    const thinkX = this.thinking * 0.34;
    const thinkY = this.thinking * 0.24;
    const gazeMode = s.gazeMode || "follow";
    const activePointer = gazeMode === "follow" ? pointer : null;
    const targetX =
      gazeMode === "camera"
        ? this.thinking > 0.25
          ? thinkX * 0.45
          : 0
        : activePointer
          ? activePointer.x * 0.72
          : this.thinking > 0.25
            ? thinkX
            : this.gazeX * (1 - 0.65 * this.attention);
    const targetY =
      gazeMode === "camera"
        ? this.thinking > 0.25
          ? thinkY * 0.45
          : 0.04
        : activePointer
          ? activePointer.y * 0.48
          : this.thinking > 0.25
            ? thinkY
            : this.gazeY + 0.08 * this.attention;
    this.eyeX = approach(this.eyeX, targetX, 14, dt);
    this.eyeY = approach(this.eyeY, targetY, 14, dt);
    const prosodyX = this.talking * (0.2 * Math.sin(2.1 * t) + 0.08 * this.accent);
    const prosodyY =
      this.talking * (0.24 * this.energy + 0.16 * this.accent * Math.sin(3.7 * t));
    const prosodyZ =
      this.talking * 0.18 * Math.sin(1.65 * t + 0.5) +
      this.tapGlow * 0.32 * Math.sin(tapAge * 7);
    this.headX = approach(
      this.headX,
      this.eyeX * 0.64 + driftX * 0.5 + prosodyX + 0.22 * thinkX + actHeadX,
      acting ? 9.5 : 4.2,
      dt,
    );
    const headPat = tapping && this.lastTapZone === "head" ? this.tapGlow : 0;
    this.headY = approach(
      this.headY,
      this.eyeY * 0.48 +
        0.1 * this.attention +
        prosodyY +
        nodWave +
        0.06 * (breath - 0.5) +
        driftY * 0.38 +
        0.16 * this.thinking -
        0.12 * this.concerned -
        0.14 * headPat +
        actHeadY,
      acting ? 9.5 : 4.8,
      dt,
    );
    const dizzyRoll = dizzying ? 0.36 * Math.sin(t * 14) : 0;
    this.roll = approach(
      this.roll,
      -this.headX * 0.4 +
        this.attention * 0.14 -
        this.thinking * 0.28 +
        prosodyZ +
        driftZ * 0.45 +
        dizzyRoll +
        actRoll,
      acting ? 7.5 : 3.4,
      dt,
    );
    this.shoulder = approach(
      this.shoulder,
      this.headX * 0.36 + 0.08 * Math.sin(0.61 * t),
      2.3,
      dt,
    );
    this.posX = approach(
      this.posX,
      clamp(this.headX * 0.48 + driftX * 0.35 + prosodyX * 0.4, -1, 1),
      3.2,
      dt,
    );
    this.posY = approach(
      this.posY,
      clamp(
        (breath - 0.5) * 0.24 +
          this.energy * 0.24 * Math.abs(Math.sin(t * 4.5)) +
          this.tapGlow * 0.26 * Math.abs(Math.sin(tapAge * 8)) +
          nodWave * 0.4 +
          actPosY,
        -1,
        1,
      ),
      4.6,
      dt,
    );
    this.posZ = approach(
      this.posZ,
      clamp(this.roll * 0.44 + driftZ * 0.28, -1, 1),
      3.0,
      dt,
    );
    // Negative LeanInput leans forward attentively; positive leans back slightly when pondering.
    this.lean = approach(
      this.lean,
      clamp(
        -0.34 * this.attention -
          0.14 * this.talking +
          0.2 * this.thinking -
          0.22 * this.tapGlow +
          actLean,
        -1,
        1,
      ),
      acting ? 5.5 : 2.8,
      dt,
    );
    // Pinned hands survive speech interruptions. Tool gestures are temporary,
    // and speech-driven gestures only run when the user has left both hands free.
    const manual = s.manualGesture;
    const clip = manual?.kind === "clip" ? manual : null;
    let poses = clip ? emptyList : s.poses || emptyList;
    if (manual || poses.length) {
      this.gesture = null;
      this.nextGesture = t + 0.5;
      if (manual && !clip) {
        if (this.pulse?.seq !== manual.seq)
          this.pulse = { seq: manual.seq, until: t + 2.2 };
        if (this.pulse.until && (t >= this.pulse.until || cut || reduced)) {
          this.pulse.until = 0;
          this.motionEnd(manual.seq);
        }
        if (this.pulse.until) poses = [...poses, manual.name];
      }
    } else if (this.gesture &&
        (!strength || t >= this.handUntil || cut || s.blocked || s.listening || !s.playing)) {
      this.gesture = null;
      this.nextGesture = t +
        (cut ? 0.35 : this.style.gestureInterval * (0.65 + 0.45 * this.random()));
    } else if (!this.gesture && strength && amp > 0.1 && !s.listening &&
        t >= this.nextGesture && this.autoGestures.order.length) {
      const { order, emphasis } = this.autoGestures;
      const next = order[this.turn++ % order.length];
      this.gesture = [s.emphasis && emphasis ? emphasis : next];
      this.handUntil = t + 1.3 + this.random() * 1.3;
    }
    if (this.gesture) poses = this.gesture;
    const targetBrow =
      this.attention * 0.14 +
      this.energy * 0.2 +
      this.accent * 0.15 +
      this.thinking * 0.18 -
      this.concerned * 0.22 +
      actBrow;
    this.brow = approach(this.brow, targetBrow, 7, dt);
    const targetSmile =
      this.attention * 0.08 +
      this.happy * 0.4 +
      this.tapGlow * 0.45 -
      this.concerned * 0.25 +
      actSmile;
    this.smile = approach(this.smile, targetSmile, 8, dt);
    const eyeSmile = clamp(
      (this.energy * 0.16 +
        this.attention * 0.08 +
        this.happy * 0.42 +
        this.tapGlow * 0.6 +
        headPat * 0.3) *
        strength,
      0,
      1,
    );
    const squint = clamp(
      (eyeSmile * 0.45 + this.thinking * 0.18 + headPat * 0.25) * strength,
      0,
      0.7,
    );
    const expLoading = this.thinking * strength > 0.45 ? 1 : 0;
    const expBlush =
      this.tapGlow * strength > 0.25 || this.happy * strength > 0.6 ? 1 : 0;
    const expSweat = this.concerned * strength > 0.5 ? 1 : 0;
    const targets = this.targets;
    targets.clear();
    for (const id of s.activeExpressions || emptyList) targets.add(id);
    if (s.autoExp !== false && strength > 0) {
      if (expLoading) this.addReaction(this.reactions.loading);
      if (expBlush || headPat > 0.25) this.addReaction(this.reactions.blush);
      if (expSweat) this.addReaction(this.reactions.sweat);
      if (dizzying) this.addReaction(this.reactions.dizzy);
      else if (headPat > 0.22) this.addReaction(this.reactions.happyEyes);
    }
    const expParams = Object.create(null);
    for (const [id, exp] of this.expDefs) {
      const target = targets.has(id) ? 1 : 0;
      const cur = this.expWeights.get(id) || 0;
      const fade = target > cur ? exp.fadeIn : exp.fadeOut;
      const next =
        dt > 0 ? approach(cur, target, 3.2 / Math.max(0.08, fade || 0.35), dt) : target;
      const w = next < 0.002 ? 0 : next > 0.998 ? 1 : next;
      this.expWeights.set(id, w);
      if (w <= 0) continue;
      for (const p of exp.params) {
        const slot = (expParams[p.id] ||= { add: 0, overwrite: 0, weight: 0, multiply: 1 });
        if (p.blend === "Overwrite") {
          slot.overwrite += p.value * w;
          slot.weight += w;
        } else if (p.blend === "Multiply") slot.multiply *= 1 + (p.value - 1) * w;
        else slot.add += p.value * w;
      }
    }
    const z = (v) => (v === 0 ? 0 : v);
    return {
      mouth,
      speaking,
      jawOpen: mouth * 0.68,
      mouthForm: vowel * 0.8,
      mouthFunnel: Math.max(0, -vowel) * 0.68,
      mouthPucker: Math.max(0, -vowel) * 0.48,
      mouthSmileL: Math.max(0, vowel) * 0.55,
      mouthSmileR: Math.max(0, vowel) * 0.55,
      restingMouthSmile: clamp((0.1 + this.smile * 0.65) * strength, 0, 1),
      eye: reduced ? 1 : clamp(rawEye * (1 - eyeSmile * 0.22), 0, 1),
      breath: breath * strength,
      gazeX: z(this.eyeX * strength),
      gazeY: z(this.eyeY * strength),
      headX: z(this.headX * strength),
      headY: z(this.headY * strength),
      headZ: z(this.roll * strength),
      posX: z(this.posX * strength),
      posY: z(this.posY * strength),
      posZ: z(this.posZ * strength),
      lean: z(this.lean * strength),
      bodyX: z(this.shoulder * strength),
      bodyY: z(this.posY * 0.5 * strength),
      bodyZ: z(-this.roll * 0.28 * strength),
      brow: z(this.brow * strength),
      browInner: clamp((this.thinking * 0.25 + this.concerned * 0.5) * strength, 0, 1),
      smile: z(clamp(this.smile, -1, 1) * strength),
      eyeSmile,
      squint,
      expLoading,
      expBlush,
      expSweat,
      expParams,
      poses,
      clip,
    };
  }
}

export { createAvatarContext, Performance };
