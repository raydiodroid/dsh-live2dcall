"use strict";
const { cancelable, storageGet, storageSet } = require("./platform.cjs");
const { bargeTiming, playbackTiming } = require("./timing.cjs");
const { eventReader } = require("./events.cjs");
const { host } = require("./api.cjs");
const { AudioDevice, pcm16, pcmWave } = require("./audio.cjs");
const {
  EVENT_SENTENCE,
  EVENT_DROP,
  EVENT_DECISION,
  EVENT_AVATAR_CMD,
  EVENT_TURN_END,
  PROGRESS_MIN_INTERVAL_MS,
  SPEAKING_HANGOVER_MS,
  BACKCHANNEL_WINDOW_MS,
  speechKind,
  isAssistantQuestion,
} = require("../host/call-contract.mjs");
const { readAudio, effectiveAudio } = require("./audio-preferences.cjs");
const { CameraSession, cameraOff } = require("./camera.cjs");

// Nonessential operations must not break the call. Never log transport
// errors, payloads, credentials or call identifiers.
function reportFailure(operation, signal) {
  if (signal?.aborted) return;
  try { globalThis.console?.debug?.("dsh-live2dcall: request failed", operation); } catch {}
}

function inferMood(text) {
  const s = String(text || "");
  if (!s) return "neutral";
  if (/[!！~]|哈哈|太好|棒|开心|完成|搞定|顺利|没问题|你好/.test(s)) return "happy";
  if (/断了|失败|报错|无法|抱歉|对不起|暂时不|听不清|没听清|未知/.test(s)) return "concerned";
  return "neutral";
}

const TALK_MODE_KEY = "dvp:talk-mode:v1";
const SPEECH_MODE_KEY = "dvp:speech-mode:v1";
const MODE_UNSYNCED = "播报模式未同步，点右上角重试或下次发言时自动重试";
function modeHeaders(change) {
  return change ? { "x-speech-mode": change.mode, "x-speech-revision": String(change.revision) } : {};
}
function utteranceHeaders(options) {
  if (!options) return {};
  return {
    ...(options.bargeOnSpeech ? { "x-barge-on-speech": "1" } : {}),
    ...(options.backchannelMode ? { "x-backchannel-mode": options.backchannelMode } : {}),
  };
}

function loadSpeechMode() {
  const value = storageGet(SPEECH_MODE_KEY);
  return value === "brief" || value === "full" ? value : null;
}

class Utterance {
  id = crypto.randomUUID();
  abort = new AbortController();
  failed = false;
  chain = Promise.resolve();
  constructor(epoch, options = {}) {
    this.epoch = epoch;
    this.bargeOnSpeech = Boolean(options.bargeOnSpeech);
    this.backchannelMode = options.backchannelMode || null;
  }
}

class Phone {
  constructor() {
    this.tapSeq = 0;
    this.tapZone = "body";
    this.tapBurst = false;
    this.avatarListeners = new Set();
    this.savedSpeechMode = loadSpeechMode();
    this.state = {
      phase: "idle",
      notice: "",
      transcript: "",
      assistantText: "",
      history: [],
      firstAudioMs: null,
      listening: false,
      pttActive: false,
      talkMode: storageGet(TALK_MODE_KEY) === "ptt" ? "ptt" : "free",
      speechMode: this.savedSpeechMode || "brief",
      speechChange: null,
      thinking: false,
      speaking: false,
      startedAt: 0,
      muted: false,
      ...cameraOff,
      tasks: null,
      sessionId: null,
      project: "",
    };
    this.listeners = new Set();
    this.subscribe = (fn) => {
      this.listeners.add(fn);
      return () => this.listeners.delete(fn);
    };
    this.snapshot = () => this.state;
  }
  get callKey() { return this.call?.key; }
  get draftScope() { return this.call?.draftScope ?? null; }
  get meterDevice() { return this.call?.device ?? null; }
  get cameraDevice() { return this.call?.camera?.device ?? null; }

  update(delta) {
    this.state = { ...this.state, ...delta };
    this.notifyListeners();
  }
  notifyListeners() {
    for (const fn of this.listeners) fn();
  }
  pushHistory(role, text, key = "", after) {
    const clean = String(text || "").trim();
    if (!clean) return;
    const prev = this.state.history;
    let next;
    if (role === "assistant" && key && prev.length && prev[prev.length - 1].key === key) {
      const last = prev[prev.length - 1];
      next = [...prev.slice(0, -1), { ...last, text: last.text + clean }];
    } else {
      const at = after === undefined ? prev.length : prev.findIndex(item => item.id === after) + 1;
      next = [...prev.slice(0, at), { id: key || crypto.randomUUID(), key, role, text: clean },
        ...prev.slice(at)].slice(-60);
    }
    this.update({ history: next });
  }
  onAvatarCommand(fn) {
    this.avatarListeners.add(fn);
    return () => this.avatarListeners.delete(fn);
  }
  reportAvatarState(snapshot) {
    const c = this.call;
    if (!c?.key || this.state.phase !== "active" || !snapshot) return;
    void host("avatar/state", {
      key: c.key,
      body: { ...snapshot, revision: ++c.avatarStateRevision },
      signal: c.abort.signal,
    }).catch(() => reportFailure("avatar/state", c.abort.signal));
  }
  tapAvatar(zone = "body", burst = false) {
    this.tapSeq++;
    this.tapZone = zone === "head" ? "head" : "body";
    this.tapBurst = !!burst;
    const c = this.call;
    if (!c?.key || this.state.phase !== "active") return;
    const now = Date.now();
    const kind = burst ? "dizzy" : this.tapZone === "head" ? "head_pat" : "poke";
    if (kind === "dizzy") {
      if (now - c.lastDizzyAt < 6000) return;
      c.lastDizzyAt = now;
      c.lastInteractAt = now;
    } else {
      if (now - c.lastInteractAt < 4000) return;
      c.lastInteractAt = now;
    }
    void host("avatar/interact", {
      key: c.key,
      body: { kind },
      signal: c.abort.signal,
    }).catch(() => reportFailure("avatar/interact", c.abort.signal));
  }
  interrupt() {
    const c = this.call;
    if (!c || this.state.phase !== "active") return;
    this.advance(c);
    this.update({
      speaking: false,
      thinking: false,
      assistantText: "",
      notice: c.media ? "已打断播报" : "已打断回复",
    });
  }
  setSpeechMode(mode) {
    const next = mode === "full" ? "full" : "brief";
    this.savedSpeechMode = next;
    storageSet(SPEECH_MODE_KEY, next);
    const c = this.call;
    if (!c?.key) {
      this.update({ speechMode: next, speechChange: null });
      return;
    }
    if (!c.modeChange && this.state.speechMode === next) return;
    if (c.modeChange?.mode === next && !this.state.speechChange?.failed) return;
    void this.syncSpeechMode(c, next);
  }
  confirmSpeechMode(c, change, result) {
    // Both the POST and the next input may acknowledge this exact change.
    // Whichever arrives first wins. Never update a redial or a newer click.
    if (!change || this.call !== c || c.abort.signal.aborted || c.modeChange !== change) return;
    const valid = result?.ok === true && ["brief", "full"].includes(result.speechMode) &&
      (result.revision === change.revision ||
        (result.stale && Number.isSafeInteger(result.revision) && result.revision > change.revision));
    if (valid && (result.stale || result.speechMode === change.mode)) {
      c.speechModeRevision = result.revision;
      c.modeChange = null;
      if (this.savedSpeechMode !== result.speechMode) {
        this.savedSpeechMode = result.speechMode;
        storageSet(SPEECH_MODE_KEY, result.speechMode);
      }
      this.update({ speechMode: result.speechMode, speechChange: null,
        ...(this.state.notice === MODE_UNSYNCED ? { notice: "" } : {}) });
      return;
    }
    this.update({ speechChange: { mode: change.mode, failed: true }, notice: MODE_UNSYNCED });
  }
  async syncSpeechMode(c, mode) {
    const change = c.modeChange = { mode, revision: ++c.speechModeRevision };
    this.update({ speechChange: { mode, failed: false },
      ...(this.state.notice === MODE_UNSYNCED ? { notice: "" } : {}) });
    const signal = AbortSignal.any([c.abort.signal, AbortSignal.timeout(3000)]);
    let result;
    try {
      result = await cancelable(host("speech/mode", {
        key: c.key, body: change, signal,
      }).then(response => response.json()), signal);
    } catch { /* The server may still have applied this revision. */ }
    this.confirmSpeechMode(c, change, result);
  }
  setTalkMode(mode) {
    const next = mode === "ptt" ? "ptt" : "free";
    if (this.state.talkMode === next) return;
    storageSet(TALK_MODE_KEY, next);
    const c = this.call;
    if (c) {
      c.talkMode = next;
      c.device?.setMode(next);
      this.cancelUtterance(c);
      c.listening = false;
      c.pttActive = false;
      c.onsetActive = false;
      c.onsetPlaying = false;
      this.scheduleGateFlush(c);
    }
    this.update({ talkMode: next, listening: false, pttActive: false });
  }
  pttStart() {
    const c = this.call;
    if (
      !c ||
      !c.device ||
      this.state.phase !== "active" ||
      this.state.muted ||
      this.state.talkMode !== "ptt" ||
      c.pttActive
    ) {
      return;
    }
    if (c.device.pttStart()) {
      c.pttActive = true;
      this.update({ pttActive: true });
    }
  }
  pttStop() {
    const c = this.call;
    if (!c || !c.device || !c.pttActive) return;
    c.pttActive = false;
    const flushed = c.device.pttStop();
    if (!flushed) {
      c.listening = false;
      this.cancelUtterance(c);
      this.update({ pttActive: false, listening: false });
    } else {
      this.update({ pttActive: false });
    }
  }
  avatarState(sync) {
    const c = this.call, d = c?.device;
    const playback = d?.playbackState || "blocked";
    const playing = playback === "playing";
    const listening = !!c?.listening;
    const thinking = !!c?.thinking && !listening && !playing;
    const metering = playing || listening;
    const turn = c ? c.avatarId + "/" + c.epoch : "";
    const pttIdle = c?.talkMode === "ptt" && !c?.pttActive;
    // Between samples keep the levels from this turn, subject to live mute/playback gates.
    const previous = metering && sync?.previous?.turn === turn ? sync.previous : null;
    const sample = metering && (!sync || sync.sample);
    let micRms = 0;
    const output = playing && sample ? d.playbackFeatures() : null;
    const held = playing && !sample ? previous : null;
    if (d && !d.dead && !this.state.muted && !d.muted && !pttIdle) {
      micRms = sample ? d.micLevel || 0 : previous?.micRms || 0;
    }
    return {
      turn,
      blocked: playback === "blocked",
      listening,
      thinking,
      playing,
      rms: output?.rms ?? held?.rms ?? 0,
      mouthForm: output?.form ?? held?.mouthForm ?? null,
      micRms,
      emphasis: !!c?.playing?.startsWith("decision-"),
      mood: c?.mood || "neutral",
      tapId: this.tapSeq,
      tapZone: this.tapZone,
      tapBurst: this.tapBurst,
    };
  }
  async preview(anchor, mode, signal) {
    const params = new URLSearchParams({ anchor, mode });
    return (await host("preview?" + params, { signal })).json();
  }
  toggleCamera() {
    const c = this.call;
    if (!c?.key || this.state.phase !== "active") return;
    c.camera ??= new CameraSession(c.key, patch => {
      if (this.call === c) this.update(patch);
    });
    return c.camera.toggle();
  }
  flipCamera() {
    return this.call?.camera?.flip();
  }
  async dial(anchor, mode, media, initialText = "") {
    if (this.call || !anchor) return;
    const c = {
      abort: new AbortController(),
      epoch: 0,
      avatarId: crypto.randomUUID(),
      // Stable across panel changes, including the time before open returns.
      draftScope: Object.freeze({}),
      avatarStateRevision: 0,
      speechModeRevision: 0,
      lastInteractAt: -Infinity,
      lastDizzyAt: -Infinity,
      media,
      dropped: new Set(),
      heldSpeech: [],
      gateTimer: null,
      onsetActive: false,
      onsetPlaying: false,
      hangoverUntil: 0,
      lastPlaybackEndedAt: 0,
      lastSpokenText: "",
      lastHeartbeatAt: 0,
      pendingHeartbeatAttempt: null,
      tentativeTurn: null,
      tentativePending: 0,
      utteranceOptions: null,
      speech: Promise.resolve(),
      inputs: Promise.resolve(),
      queued: 0,
      talkMode: this.state.talkMode,
      pttActive: false,
    };
    this.call = c;
    this.update({
      phase: "dialing",
      speechChange: null,
      notice: "",
      transcript: "",
      assistantText: "",
      history: [],
      firstAudioMs: null,
      listening: false,
      pttActive: false,
      speaking: false,
      startedAt: 0,
      tasks: null,
      sessionId: null,
      muted: false,
      media,
      mode,
    });
    try {
      if (media) {
        // PCM may arrive after the UI has already announced the reply.
        c.audioPreferences = readAudio();
        c.device = new AudioDevice(() => {
          if (this.call === c) this.notifyListeners();
        }, c.audioPreferences);
        await c.device.ctx?.resume?.();
      }
      c.abort.signal.throwIfAborted();
      const result = await (
        await host("open", {
          body: {
            anchor, mode, media, openId: crypto.randomUUID(),
            ...(this.savedSpeechMode ? { speechMode: this.savedSpeechMode } : {}),
          },
          signal: c.abort.signal,
        })
      ).json();
      c.key = result.key;
      c.rate = result.sampleRate;
      c.asrMode = result.asrMode || "utterance";
      if (c.abort.signal.aborted) {
        void host("close", {
          key: c.key,
          body: {},
          signal: AbortSignal.timeout(2000),
        }).catch(() => reportFailure("close"));
        return;
      }
      // A mode toggle during open has no key yet. Share the same sequence
      // with subsequent clicks so this compensation can never roll them back.
      this.update({ speechMode: result.speechMode === "full" ? "full" : "brief" });
      if (this.savedSpeechMode && result.speechMode && this.savedSpeechMode !== result.speechMode)
        void this.syncSpeechMode(c, this.savedSpeechMode);
      if (media) {
        await c.device.prepare(c.abort.signal);
        c.abort.signal.throwIfAborted();
        this.listen(c, effectiveAudio(result.audio, c.audioPreferences));
      }
      this.update({
        phase: "active",
        startedAt: Date.now(),
        sessionId: result.sessionId,
        workspaceId: result.workspaceId,
        project: result.project,
        title: result.title,
        notice: this.state.speechChange?.failed ? MODE_UNSYNCED : media ? "已接通" : "文字通道已接通",
      });
      if (initialText && String(initialText).trim()) {
        this.text(String(initialText));
      }
      await this.observe(c);
    } catch (e) {
      if (this.call === c)
        this.end(
          e.name === "NotAllowedError"
            ? "麦克风未获授权，可点击右下角文字按钮输入"
            : e.message,
        );
    }
  }
  listen(c, config) {
    const streaming = c.asrMode === "stream";
    const done = (patch = {}) => {
      c.listening = c.pttActive = false;
      this.update({ listening: false, pttActive: false, ...patch });
    };
    c.device.listen(config, {
      duck: (active, playing, frameMs) => {
        if (active) {
          c.onsetActive = true;
          c.onsetPlaying = Boolean(playing);
        } else {
          const wasOnset = c.onsetActive;
          c.onsetActive = false;
          if (wasOnset && !c.listening) {
            c.onsetPlaying = false;
            c.hangoverUntil = Math.max(c.hangoverUntil, performance.now() + SPEAKING_HANGOVER_MS);
            this.scheduleGateFlush(c);
          }
        }
        const at = active && playing ? performance.now() - frameMs : null;
        const applied = c.device.duck(active);
        c.onset = at == null ? null : { at, duck: applied ? performance.now() : null };
      },
      voiced: () => { c.voicedAt = performance.now(); },
      start: frames => {
        const confirmedAt = performance.now();
        const free = c.talkMode === "free";
        const wasPlaying = free && Boolean(c.onsetPlaying || c.device?.playbackState === "playing");
        const backchannelMode = !free ? null
          : wasPlaying ? "playing"
          : (c.lastPlaybackEndedAt && confirmedAt - c.lastPlaybackEndedAt <= BACKCHANNEL_WINDOW_MS &&
             !isAssistantQuestion(c.lastSpokenText)) ? "trailing"
          : null;
        const bargeOnSpeech = free && Boolean(c.thinking) && !wasPlaying;
        c.onsetActive = false;
        c.onsetPlaying = false;
        c.voicedAt = free ? confirmedAt : undefined;
        c.listening = true;
        c.utteranceOptions = { bargeOnSpeech, backchannelMode };
        if (!bargeOnSpeech) this.advance(c);
        else this.cancelUtterance(c);
        bargeTiming(c.onset, confirmedAt);
        this.update({ transcript: "", listening: true, speaking: false });
        if (streaming) {
          c.asr = new Utterance(c.epoch, { bargeOnSpeech, backchannelMode });
          this.sendAsrChunk(c, c.asr, frames, false);
        }
      },
      chunk: streaming ? frames => {
        if (c.asr) this.sendAsrChunk(c, c.asr, frames, false);
      } : undefined,
      end: frames => {
        const now = performance.now();
        const timing = { voicedAt: c.voicedAt, endedAt: now };
        const options = c.utteranceOptions || {};
        c.utteranceOptions = null;
        c.hangoverUntil = Math.max(c.hangoverUntil, (c.voicedAt ?? now) + SPEAKING_HANGOVER_MS);
        done(streaming ? {} : options.bargeOnSpeech ? {} : { notice: "识别中…" });
        if (streaming) {
          if (c.asr) {
            if (options.bargeOnSpeech) c.tentativePending++;
            this.sendAsrChunk(c, c.asr, frames, true, timing);
          }
        } else {
          if (options.bargeOnSpeech) c.tentativePending++;
          const rate = c.device.ctx?.sampleRate || c.device.native?.sampleRate || 16000;
          this.queue(c, pcmWave(frames, rate, c.rate), true, timing, options);
        }
        if (!options.bargeOnSpeech) this.scheduleGateFlush(c);
      },
      cancel: () => {
        c.utteranceOptions = null;
        this.cancelUtterance(c);
        done();
        this.scheduleGateFlush(c);
      },
    }, reason => {
      if (this.call === c) this.end(typeof reason === "string" ? reason : "麦克风设备已断开");
    }, this.state.talkMode);
  }
  clearGateTimer(c) {
    if (c?.gateTimer != null) {
      clearTimeout(c.gateTimer);
      c.gateTimer = null;
    }
  }
  isSpeakingNow(c) {
    return Boolean(c.listening || c.pttActive || c.onsetActive ||
      c.device?.detector?.active || c.device?.detector?.loud > 0);
  }
  isTentativePending(c) {
    return Boolean(c.tentativePending > 0 || c.tentativeTurn);
  }
  shouldHoldSpeech(c, kind) {
    if (!c.media) return false;
    if (this.isSpeakingNow(c) || this.isTentativePending(c)) return true;
    if (kind === "reply" && c.heldSpeech.some(item => speechKind(item) === "reply")) return true;
    return kind !== "reply" && c.hangoverUntil > performance.now();
  }
  scheduleGateFlush(c) {
    if (!c?.heldSpeech?.length || this.call !== c || c.abort.signal.aborted) return;
    if (this.isSpeakingNow(c) || this.isTentativePending(c)) return;
    const hasReply = c.heldSpeech.some(item => speechKind(item) === "reply");
    const delay = hasReply ? 0 : Math.max(0, Math.ceil(c.hangoverUntil - performance.now()));
    if (delay <= 0) {
      this.flushHeldSpeech(c);
      return;
    }
    this.clearGateTimer(c);
    c.gateTimer = setTimeout(() => {
      c.gateTimer = null;
      this.flushHeldSpeech(c);
    }, delay);
  }
  flushHeldSpeech(c) {
    if (this.call !== c || c.abort.signal.aborted || !c.heldSpeech.length) return;
    if (this.isSpeakingNow(c) || this.isTentativePending(c)) return;
    const now = performance.now();
    const remaining = [];
    let earliestWait = Infinity;
    for (const item of c.heldSpeech) {
      if (item.epoch < c.epoch || c.dropped.has(item.attempt)) continue;
      const kind = speechKind(item);
      if (kind !== "reply" && c.hangoverUntil > now) {
        remaining.push(item);
        earliestWait = Math.min(earliestWait, c.hangoverUntil - now);
        continue;
      }
      if (kind === "heartbeat") {
        if (remaining.some(other => speechKind(other) !== "heartbeat")) continue;
        if (c.lastHeartbeatAt && now - c.lastHeartbeatAt < PROGRESS_MIN_INTERVAL_MS) continue;
        c.lastHeartbeatAt = now;
        c.pendingHeartbeatAttempt = item.attempt;
      }
      this.enqueueSpeech(c, item);
    }
    c.heldSpeech = remaining;
    if (remaining.length && Number.isFinite(earliestWait)) {
      this.clearGateTimer(c);
      c.gateTimer = setTimeout(() => {
        c.gateTimer = null;
        this.flushHeldSpeech(c);
      }, Math.max(1, Math.ceil(earliestWait)));
    }
  }
  promoteEpoch(c, epoch) {
    if (epoch <= c.epoch) return;
    c.epoch = epoch;
    c.dropped?.clear();
    c.heldSpeech = c.heldSpeech.filter(item => item.epoch >= epoch);
    if (!c.heldSpeech.length) this.clearGateTimer(c);
    c.pendingHeartbeatAttempt = null;
    c.tentativePending = 0;
    c.play?.abort();
    c.device?.stopSound();
    if (this.state.firstAudioMs !== null) this.update({ firstAudioMs: null });
  }
  cancelUtterance(c) {
    const u = c.asr;
    if (!u) return;
    if (this.call === c && c.turn?.id === u.id && c.turn.settled) return;
    c.asr = null;
    u.failed = true;
    u.abort.abort();
    if (c.tentativeTurn?.id === u.id) c.tentativeTurn = null;
    if (u.bargeOnSpeech && u.finalPending) {
      u.finalPending = false;
      c.tentativePending = Math.max(0, c.tentativePending - 1);
    }
    // Advance also closes an idle upstream stream between two HTTP requests.
    if (this.call === c && c.epoch === u.epoch) {
      if (!u.bargeOnSpeech) this.nextEpoch(c);
      else void host("barge", {
        key: c.key,
        body: { epoch: u.epoch, abortAsrId: u.id },
        signal: c.abort.signal,
      }).catch(() => reportFailure("barge/abort-asr", c.abort.signal));
    }
  }
  nextEpoch(c) {
    const epoch = ++c.epoch;
    c.dropped?.clear();
    c.heldSpeech = [];
    this.clearGateTimer(c);
    c.pendingHeartbeatAttempt = null;
    c.tentativeTurn = null;
    c.tentativePending = 0;
    c.turn = null;
    void host("barge", {
      key: c.key,
      body: { epoch },
      signal: c.abort.signal,
    }).catch((e) => {
      if (this.call === c && c.epoch === epoch) this.end(e.message);
    });
  }
  advance(c) {
    this.nextEpoch(c);
    this.cancelUtterance(c);
    c.thinking = false;
    c.play?.abort();
    c.device?.stopSound();
    this.update({ firstAudioMs: null, speaking: false, thinking: false, assistantText: "", notice: "正在聆听" });
  }
  beginInput(c, id, timing, tentative = false) {
    // The events poll can beat the POST. Reserve a position without showing
    // a bubble for a rejected utterance or an empty transcription.
    const entry = { id, epoch: c.epoch, settled: false, after: this.state.history.at(-1)?.id ?? null,
      ...timing, sentAt: performance.now() };
    if (tentative) c.tentativeTurn = entry;
    else c.turn = entry;
  }
  receiveInput(c, id, receipt, text = receipt.text, tentative = false) {
    if (tentative) {
      if (this.call !== c || receipt.stale) {
        if (c.tentativeTurn?.id === id) c.tentativeTurn = null;
        this.scheduleGateFlush(c);
        return;
      }
      if (!receipt.accepted) {
        if (c.tentativeTurn?.id === id) c.tentativeTurn = null;
        if (receipt.ignored === "backchannel" && !c.thinking) {
          this.update({ transcript: "", notice: "已忽略附和词" });
        }
        this.scheduleGateFlush(c);
        return;
      }
      if (Number.isSafeInteger(receipt.epoch) && receipt.epoch > c.epoch)
        this.promoteEpoch(c, receipt.epoch);
      if (c.tentativeTurn?.id === id) {
        c.turn = { ...c.tentativeTurn, epoch: c.epoch };
        c.tentativeTurn = null;
      }
    }
    const turn = c.turn;
    if (this.call !== c || turn?.id !== id || turn.epoch !== c.epoch || receipt.stale) return;
    if (receipt.accepted) this.pushHistory("user", text, id, turn.after);
    const transcript = receipt.accepted ? text || "" : "";
    if (turn.settled) {
      this.update({ transcript });
      return;
    }
    c.thinking = Boolean(receipt.accepted);
    this.update({
      thinking: c.thinking, transcript,
      notice: receipt.accepted ? "已送入原生会话"
        : receipt.ignored === "backchannel" ? "已忽略附和词" : "没有识别到人声",
    });
    if (!receipt.accepted) this.scheduleGateFlush(c);
  }
  sendAsrChunk(c, u, frames, final, timing) {
    const current = () => !u.failed && !u.abort.signal.aborted && !c.abort.signal.aborted &&
      this.call === c && c.asr === u && c.epoch === u.epoch;
    const releaseTentative = () => {
      if (final && u.bargeOnSpeech && u.finalPending) {
        u.finalPending = false;
        c.tentativePending = Math.max(0, c.tentativePending - 1);
      }
    };
    if (final && u.bargeOnSpeech) u.finalPending = true;
    if (!current()) {
      releaseTentative();
      return;
    }
    const body = pcm16(
      frames,
      c.device.ctx?.sampleRate || c.device.native?.sampleRate || 16000,
      c.rate,
    );
    if (!final && body.byteLength === 0) return;
    u.chain = u.chain
      .then(async () => {
        if (!current()) return;
        const revision = final ? await c.camera?.beforeInput() : null;
        if (!current()) return;
        if (final) this.beginInput(c, u.id, timing, u.bargeOnSpeech);
        const change = final && c.modeChange;
        const res = await (
          await host("asr/chunk", {
            body,
            headers: {
              "content-type": "application/octet-stream",
              "x-utterance-id": u.id,
              "x-playback-epoch": String(u.epoch),
              "x-asr-final": final ? "1" : "0",
              ...utteranceHeaders(u),
              ...modeHeaders(change),
              ...(final ? { "x-camera-revision": revision ?? "off" } : {}),
            },
            key: c.key,
            signal: u.abort.signal,
          })
        ).json();
        if (u.failed || u.abort.signal.aborted || c.abort.signal.aborted || this.call !== c || c.asr !== u) return;
        const epochMatches = c.epoch === u.epoch || (u.bargeOnSpeech && res.epoch === c.epoch);
        if (!epochMatches) return;
        if (change && res.speech) this.confirmSpeechMode(c, change, res.speech);
        if (final || res.stale) c.asr = null;
        if (final) {
          releaseTentative();
          this.receiveInput(c, u.id, res, res.text, u.bargeOnSpeech);
        } else if (!res.stale && res.partial) this.update({ transcript: res.partial });
      })
      .catch((e) => {
        if (!current()) return;
        if (c.turn?.id === u.id && c.turn.settled) {
          c.asr = null;
          return;
        }
        this.cancelUtterance(c);
        this.update({ notice: e.message });
      })
      .finally(() => {
        const hadTentative = Boolean(final && u.bargeOnSpeech && u.finalPending);
        releaseTentative();
        if (hadTentative) this.scheduleGateFlush(c);
      });
  }
  text(text) {
    const c = this.call;
    if (!c?.key || !text.trim()) return;
    this.advance(c);
    this.queue(c, text.trim(), false);
  }
  queue(c, payload, voice, timing = { endedAt: performance.now() }, options = {}) {
    const tentative = Boolean(voice && options?.bargeOnSpeech);
    let tentativeHeld = tentative;
    const releaseTentative = () => {
      if (tentativeHeld) {
        tentativeHeld = false;
        c.tentativePending = Math.max(0, c.tentativePending - 1);
      }
    };
    if (c.queued >= 5) {
      releaseTentative();
      this.update({ notice: "语音正在排队，请稍后再说" });
      if (tentative) this.scheduleGateFlush(c);
      return;
    }
    const id = crypto.randomUUID(),
      epoch = c.epoch;
    c.queued++;
    c.inputs = c.inputs
      .then(async () => {
        if (c.abort.signal.aborted || c.epoch !== epoch) return;
        const revision = await c.camera?.beforeInput();
        if (c.abort.signal.aborted || c.epoch !== epoch) return;
        const request = voice
          ? {
              body: payload,
              headers: {
                "content-type": "audio/wav",
                "x-utterance-id": id,
                "x-playback-epoch": String(epoch),
                ...utteranceHeaders(options),
              },
            }
          : { body: { text: payload, id, epoch } };
        this.beginInput(c, id, timing, tentative);
        const change = c.modeChange;
        const receipt = await (
          await host(voice ? "utterance" : "text", {
            ...request,
            headers: { ...request.headers, "x-camera-revision": revision ?? "off", ...modeHeaders(change) },
            key: c.key,
            signal: c.abort.signal,
          })
        ).json();
        if (change && receipt.speech) this.confirmSpeechMode(c, change, receipt.speech);
        releaseTentative();
        this.receiveInput(c, id, receipt, voice ? receipt.text : payload, tentative);
      })
      .catch((e) => {
        if (tentative && c.tentativeTurn?.id === id) c.tentativeTurn = null;
        if (this.call === c && c.epoch === epoch && !c.turn?.settled)
          this.update({ notice: e.message });
      })
      .finally(() => {
        c.queued--;
        const wasHeld = tentativeHeld;
        releaseTentative();
        if (wasHeld || tentative) this.scheduleGateFlush(c);
      });
  }
  async observe(c) {
    const next = eventReader(c.key, c.abort.signal);
    while (this.call === c && !c.abort.signal.aborted) {
      const batch = await next();
      if (this.call !== c) return;
      if (batch.gap) {
        this.advance(c);
        this.update({ notice: "已恢复会话，跳过旧音频" });
        continue;
      }
      for (const e of batch.events) {
        if (this.call !== c) return;
        if ((e.type === EVENT_SENTENCE || e.type === EVENT_TURN_END) &&
            c.tentativeTurn && e.requestId === c.tentativeTurn.id && e.epoch > c.epoch) {
          this.promoteEpoch(c, e.epoch);
          c.turn = { ...c.tentativeTurn, epoch: e.epoch, settled: !e.ephemeral };
          c.tentativeTurn = null;
        }
        if ((e.type === EVENT_SENTENCE || e.type === EVENT_TURN_END) && c.turn && e.requestId && e.requestId !== c.turn.id)
          continue;
        if ((e.type === EVENT_SENTENCE || e.type === EVENT_TURN_END) &&
            !e.ephemeral && e.epoch === c.epoch && c.turn && e.requestId === c.turn.id)
          c.turn.settled = true;
        if (e.type === EVENT_DROP) {
          this.dropSpeech(c, e.attempt);
        } else if (e.type === EVENT_DECISION)
          this.update({ notice: "请在原会话查看待决定事项" });
        else if (e.type === EVENT_AVATAR_CMD && e.command) {
          for (const fn of this.avatarListeners) {
            try {
              fn(e.command);
            } catch {}
          }
        } else if (e.type === EVENT_TURN_END && e.epoch === c.epoch) {
          if (c.thinking) {
            c.thinking = false;
            this.update({ thinking: false });
          }
        } else if (e.type === EVENT_SENTENCE && e.epoch === c.epoch) {
          this.handleSentence(c, e);
        }
      }
    }
  }
  handleSentence(c, e) {
    if (c.dropped.has(e.attempt)) return;
    const kind = speechKind(e);
    const ephemeral = Boolean(e.ephemeral || kind === "heartbeat");
    if (!ephemeral) {
      c.heldSpeech = c.heldSpeech.filter(item => speechKind(item) !== "heartbeat");
      if (c.pendingHeartbeatAttempt) {
        const staleAttempt = c.pendingHeartbeatAttempt;
        c.pendingHeartbeatAttempt = null;
        this.dropSpeech(c, staleAttempt);
      }
      if (c.media) {
        if (this.shouldHoldSpeech(c, kind)) {
          c.heldSpeech.push(e);
          this.scheduleGateFlush(c);
        } else {
          this.enqueueSpeech(c, e);
        }
      } else {
        c.thinking = false;
        c.mood = inferMood(e.text);
        const sameAttempt = c.lastTextAttempt === e.attempt;
        c.lastTextAttempt = e.attempt;
        const nextText =
          sameAttempt && this.state.assistantText
            ? this.state.assistantText + e.text
            : e.text || this.state.assistantText;
        this.update({
          thinking: false,
          speaking: false,
          assistantText: nextText,
          notice: "文字通道已接通",
        });
        if (e.text) this.pushHistory("assistant", e.text, e.attempt);
      }
      return;
    }
    // Ephemeral heartbeat/progress: never pollute history or assistantText.
    if (!c.media) {
      if (e.text) this.update({ notice: e.text });
      return;
    }
    if (c.heldSpeech.some(item => speechKind(item) !== "heartbeat")) return;
    const now = performance.now();
    if (c.lastHeartbeatAt && now - c.lastHeartbeatAt < PROGRESS_MIN_INTERVAL_MS) return;
    c.heldSpeech = c.heldSpeech.filter(item => speechKind(item) !== "heartbeat");
    if (this.shouldHoldSpeech(c, kind)) {
      c.heldSpeech.push(e);
      this.scheduleGateFlush(c);
      return;
    }
    if (c.pendingHeartbeatAttempt && c.pendingHeartbeatAttempt !== e.attempt) {
      const old = c.pendingHeartbeatAttempt;
      c.pendingHeartbeatAttempt = null;
      this.dropSpeech(c, old);
    }
    c.lastHeartbeatAt = now;
    c.pendingHeartbeatAttempt = e.attempt;
    this.enqueueSpeech(c, e);
  }
  dropSpeech(c, attempt) {
    c.dropped.add(attempt);
    if (c.pendingHeartbeatAttempt === attempt) c.pendingHeartbeatAttempt = null;
    if (c.heldSpeech.length)
      c.heldSpeech = c.heldSpeech.filter(item => item.attempt !== attempt);
    const patch = {};
    const history = this.state.history.filter(h => h.role !== "assistant" || h.key !== attempt);
    if (history.length !== this.state.history.length) patch.history = history;
    if (c.turn && c.turn.playedBy === attempt) {
      c.turn.playedBy = null;
      patch.firstAudioMs = null;
    }
    if (c.lastTextAttempt === attempt || c.playing === attempt) {
      c.lastTextAttempt = null;
      if (!String(attempt || "").startsWith("heartbeat-")) patch.assistantText = "";
    }
    if (c.playing === attempt) {
      if (!String(attempt || "").startsWith("heartbeat-")) {
        c.thinking = false;
        patch.thinking = false;
      }
      c.play?.abort();
    }
    c.device?.stopSound(attempt);
    if (Object.keys(patch).length) this.update(patch);
  }
  enqueueSpeech(c, e) {
    const kind = speechKind(e);
    const ephemeral = Boolean(e.ephemeral || kind === "heartbeat");
    c.speech = c.speech.then(async () => {
      if (this.call !== c || e.epoch !== c.epoch || c.dropped.has(e.attempt))
        return;
      const play = new AbortController();
      c.play = play;
      c.playing = e.attempt;
      const signal = AbortSignal.any([c.abort.signal, play.signal]);
      if (ephemeral) {
        this.update({
          speaking: true,
          notice: e.text || "正在处理…",
        });
      } else {
        c.thinking = false;
        c.mood = inferMood(e.text);
        if (e.text) c.lastSpokenText = e.text;
        this.update({
          speaking: true,
          thinking: false,
          assistantText: e.text || this.state.assistantText,
          notice: "正在回复",
        });
        if (e.text) this.pushHistory("assistant", e.text, e.attempt);
      }
      const turn = !ephemeral && e.requestId && e.requestId === c.turn?.id ? c.turn : null;
      const timing = ephemeral ? undefined : playbackTiming(turn,
        () => !signal.aborted && this.call === c && c.turn === turn && !turn.playedBy,
        firstAudioMs => {
          turn.playedBy = e.attempt;
          this.update({ firstAudioMs });
        });
      try {
        const request = host("audio?id=" + encodeURIComponent(e.id), { key: c.key, signal });
        // Custom carriers may ignore fetch cancellation. Release the queue
        // now and discard a body if it nevertheless arrives later.
        const audio = await cancelable(request.then(response => {
          if (signal.aborted) void response.body?.cancel().catch(() => {});
          return response;
        }), signal);
        signal.throwIfAborted();
        const rate = Number(audio.headers.get("x-sample-rate"));
        if (
          !audio.body ||
          !Number.isFinite(rate) ||
          rate < 8000 ||
          rate > 48000
        )
          throw new Error("返回的语音格式无效");
        await c.device.play(audio.body, rate, signal, e.attempt, timing);
        timing?.empty();
      } catch (err) {
        timing?.failed();
        if (!signal.aborted && this.call === c && !ephemeral)
          this.update({ notice: err.message });
      } finally {
        if (ephemeral && c.pendingHeartbeatAttempt === e.attempt)
          c.pendingHeartbeatAttempt = null;
        if (!ephemeral && !signal.aborted && this.call === c)
          c.lastPlaybackEndedAt = performance.now();
        if (this.call === c && c.play === play) {
          const restore = ephemeral
            ? (!signal.aborted && !c.listening && this.state.notice === e.text
              ? { notice: c.thinking ? "已送入原生会话" : "聆听中" } : {})
            : (!signal.aborted && !c.listening && this.state.notice === "正在回复"
              ? { notice: "聆听中" } : {});
          this.update({ speaking: false, ...restore });
        }
      }
    });
  }
  mute() {
    if (this.call?.device) {
      const muted = !this.state.muted;
      this.call.device.mute(muted);
      if (muted) {
        this.call.listening = false;
        this.call.pttActive = false;
        this.call.onsetActive = false;
        this.call.onsetPlaying = false;
        this.cancelUtterance(this.call);
        this.scheduleGateFlush(this.call);
      }
      this.update({ muted, ...(muted ? { listening: false, pttActive: false } : {}) });
    }
  }
  async tasks() {
    const c = this.call;
    if (!c?.key) return;
    try {
      const tasks = await (
        await host("tasks", { key: c.key, signal: c.abort.signal })
      ).json();
      if (this.call === c) this.update({ tasks });
    } catch (e) {
      if (this.call === c) this.update({ notice: e.message });
    }
  }
  end(notice = "已挂断") {
    const c = this.call;
    if (!c) return;
    this.call = null;
    this.tapBurst = false;
    this.clearGateTimer(c);
    c.heldSpeech = [];
    this.cancelUtterance(c);
    void c.camera?.close();
    c.abort.abort();
    c.play?.abort();
    c.device?.close();
    if (c.key)
      void host("close", {
        key: c.key,
        body: {},
        keepalive: true,
        signal: AbortSignal.timeout(2000),
      }).catch(() => reportFailure("close"));
    this.update({
      phase: "idle",
      speechMode: this.savedSpeechMode || this.state.speechMode,
      speechChange: null,
      ...cameraOff,
      notice,
      transcript: "",
      assistantText: "",
      firstAudioMs: null,
      listening: false,
      pttActive: false,
      thinking: false,
      speaking: false,
      startedAt: 0,
      muted: false,
      tasks: null,
    });
  }
}
module.exports = { Phone, Utterance };
