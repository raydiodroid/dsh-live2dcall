import { CAMERA_PRESETS, GAZE_MODES, INTERACTION_KINDS, VIGOR_PRESETS } from "./avatar-contract.mjs";
import {
  EVENT_SENTENCE,
  EVENT_DROP,
  EVENT_DECISION,
  EVENT_AVATAR_CMD,
  EVENT_TURN_END,
  PROGRESS_MIN_INTERVAL_MS,
  isBackchannel,
} from "./call-contract.mjs";
import { compileGlossary } from "./asr-text.mjs";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { openTunnels } from "./tunnels.mjs";
import { PhoneError } from "./error.mjs";
import { isAttachmentInvalid, isDelegatedSession, saveCameraImage, warnFailure } from "./dsh-adapter.mjs";
import {
  providerMatches,
  resolveSettings,
  validId,
} from "./config.mjs";
import { TurnTracker } from "./turn-tracker.mjs";
import { hasSpeech, ReplyStream, SPEECH_SEGMENTS } from "./speech.mjs";
import { ReplyCoordinator, SPEECH_MODES } from "./reply-coordinator.mjs";
import { adapters } from "./adapters.mjs";
import { CallMetrics } from "./metrics.mjs";

const TTL = 45_000;
const CAMERA_FRAME_TTL = 10_000;
const INTERACTION_TTL = 30_000;
const EVENT_BUFFER_LIMIT = 120;
const UTTERANCE_LIMIT = 500;
const TEXT_MAX_CHARS = 5000;
const HEARTBEAT_MAX_BEATS = 4;
const noCameraCall = () => ({ ok: false, reason: "no_call", note: "当前会话没有有效的 Live2DCall 通话。" });

function spokenDuration(sec) {
  if (sec < 60) return `${sec}秒`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem ? `${min}分${rem}秒` : `${min}分钟`;
}

function heartbeatPhrase(toolName, elapsedSec, beatIndex = 0) {
  const raw = String(toolName || "").trim();
  const key = raw.toLowerCase();
  let label = "还在处理中";
  if (/(?:^|_)(?:bash|shell|exec|terminal|command|cmd)(?:$|_)/.test(key)) label = "还在跑命令";
  else if (/(?:^|_)(?:subagent|task|agent)(?:$|_)/.test(key)) label = "后台子任务还在跑";
  else if (/(?:^|_)(?:web|search|fetch|browser|http)(?:$|_)/.test(key)) label = "还在查资料";
  else if (/(?:^|_)(?:grep|find|glob|read|inspect|list)(?:$|_)/.test(key)) label = "还在翻代码";
  else if (/(?:^|_)(?:edit|write|patch|replace)(?:$|_)/.test(key)) label = "还在改代码";
  else if (/(?:^|_)(?:camera|look|pocket|screen)(?:$|_)/.test(key)) label = "还在看画面";
  else if (/^[A-Za-z0-9.\u4e00-\u9fff-]{1,20}$/u.test(raw)) label = "还在跑 " + raw;
  const duration = spokenDuration(elapsedSec);
  const tail = [
    `已经过了${duration}，再等我一下。`,
    `已经过去${duration}了，稍等一下就好。`,
    `已经跑了${duration}，我继续盯着。`,
    `已经过了${duration}，有结果我马上告诉你。`,
  ][beatIndex % 4];
  return `${label}，${tail}`;
}

const staleInput = () => ({ stale: true, accepted: false });
// Dialing reserves the slot before a native session id is available.
const hasLease = c => c && !c.abort.signal.aborted && c.until > Date.now();
function checkEpoch(epoch) {
  if (!Number.isSafeInteger(epoch) || epoch < 0)
    throw new PhoneError(400, "无效的播放代数");
}

// Legacy clients can write until the first versioned request for this field.
// Once ordered writes begin, an unversioned late delivery is always stale.
function revisionAction(current, revision, same) {
  if (revision === undefined) return current < 0 ? "apply" : "stale";
  if (!Number.isSafeInteger(revision) || revision < 0)
    throw new PhoneError(400, "无效的控制消息版本");
  if (revision < current) return "stale";
  if (revision > current) return "apply";
  if (!same) throw new PhoneError(409, "同一版本不能写入不同状态");
  return "repeat";
}

function receipt(revision, action) {
  return { ok: true, ...(revision >= 0 && { revision }), ...(action === "stale" && { stale: true }) };
}

class CallSession {
  // The session cursor may outlive this call. A symbol retains neither media
  // nor the call token, and cannot collide with epoch 1 of a redial.
  owner = Symbol();
  key = randomUUID();
  until = Date.now() + TTL;
  abort = new AbortController();

  // Camera and temporary avatar interactions.
  camera = { enabled: false, facing: "user", frame: null };
  cameraRevision = -1;
  speechModeRevision = -1;
  avatarStateRevision = -1;
  avatarState = null;
  pendingInteractions = [];
  inputEvents = new Map();
  lastInteraction = null;

  // Playback, bounded input receipts and live upstream streams.
  epoch = 0;
  playback = new AbortController();
  attempts = new Map();
  sayable = new Map();
  speechCount = 0;
  pending = new Map();
  asrStreams = new Map();
  cancelled = new Set();

  // Event log for the authenticated polling client.
  seq = 0;
  events = [];
  loggedSpeech = 0;
  waiters = new Set();
  seenDecisions = new Set();

  // Ephemeral tool-silence heartbeat tracking.
  heartbeatTimer = null;
  heartbeat = null;
  heartbeatPending = null;
  heartbeatSeq = 0;
  lastHeartbeatAt = 0;

  constructor({ openId, anchor, mode, media, speechMode }, workspace, config) {
    Object.assign(this, { openId, anchor, mode, media });
    this.workspaceId = workspace.id;
    this.project = workspace.title;
    this.speechMode = SPEECH_MODES.includes(speechMode) ? speechMode : config.speech.mode;
    this.asrGlossary = compileGlossary(config.asr?.glossary);
    for (const connection of Object.values(config)) {
      if (connection.ssh) Object.freeze(connection.ssh);
      Object.freeze(connection);
    }
    this.config = Object.freeze(config);
  }
}

export class Calls {
  turns = new TurnTracker();
  shutdown = new AbortController();
  recentTail = Promise.resolve();
  pendingRecent = new Map();
  constructor(ctx, config, recent, tasks, voiceEdits) {
    Object.assign(this, { ctx, config, recent, tasks, voiceEdits });
    this.credentials = () => ctx.get?.("credentials");
    this.active = null;
    this.closed = false;
    this.timer = setInterval(() => {
      if (this.active && !hasLease(this.active))
        this.close(this.active);
      else this.active?.metrics.expire();
    }, 5000);
    this.timer.unref?.();
  }
  workspace(anchor) {
    return this.ctx.workspaceRegistry
      .list()
      .find((w) => w.sessionIds.includes(anchor));
  }
  target(w, mode, anchor) {
    const id = mode === "current" ? anchor : mode === "resume" ?
      (this.pendingRecent.has(w.id) ? this.pendingRecent.get(w.id) : this.recent.get(w.id)) : undefined;
    return id && w.sessionIds.includes(id) && !this.ctx.workspaceRegistry.archivedSessionIds.includes(id) ? id : undefined;
  }
  title(session) {
    return session && this.ctx.get?.("sessionTitle")?.get(session)?.title;
  }
  preview(anchor, mode) {
    if (!validId(anchor) || !["resume", "current", "new"].includes(mode))
      throw new PhoneError(400, "无效的拨号预览");
    const w = this.workspace(anchor);
    if (!w || this.ctx.workspaceRegistry.archivedSessionIds.includes(anchor))
      throw new PhoneError(409, "请先打开项目中的普通会话");
    const id = this.target(w, mode, anchor);
    return { project: w.title, workspaceId: w.id, sessionId: id || null,
      title: id ? this.title(this.ctx.get?.("sessions")?.get(id)) || id : null };
  }
  async open(params, signal) {
    signal?.throwIfAborted();
    const { anchor, mode, media, openId, speechMode } = params || {};
    if (
      !validId(anchor) ||
      !validId(openId) ||
      !["resume", "new", "current"].includes(mode) ||
      typeof media !== "boolean" ||
      (speechMode !== undefined && !SPEECH_MODES.includes(speechMode))
    )
      throw new PhoneError(400, "无效的拨号请求");
    if (this.closed) throw new PhoneError(503, "电话插件已停用");
    const old = this.active;
    if (hasLease(old)) {
      if (
        old.openId === openId &&
        old.anchor === anchor &&
        old.mode === mode &&
        old.media === media
      ) {
        if (old.sessionId) this.get(old.key, false);
        return old.opening;
      }
      throw new PhoneError(409, "已有通话，请先挂断");
    }
    if (old) this.close(old);
    const w = this.workspace(anchor);
    if (!w || this.ctx.workspaceRegistry.archivedSessionIds.includes(anchor))
      throw new PhoneError(409, "请先打开项目中的普通会话");
    const config = resolveSettings(this.config, w.id, media, media ? this.voiceEdits?.get(w.id) : undefined);
    const c = new CallSession(params, w, config);
    c.metrics = new CallMetrics(media, value => this.ctx.logger?.debug?.("dsh-live2dcall: timing %j", value), SPEECH_SEGMENTS);
    this.active = c;
    const onAbort = () => this.close(c);
    signal?.addEventListener("abort", onAbort, { once: true });
    c.opening = this.connect(c, w).catch((e) => {
      this.close(c);
      throw e;
    }).finally(() => signal?.removeEventListener("abort", onAbort));
    return c.opening;
  }
  accessible(c, id) {
    const registry = this.ctx.workspaceRegistry;
    return !!id && !registry.archivedSessionIds.includes(id) &&
      !!registry.get(c.workspaceId)?.sessionIds.includes(id);
  }
  async connect(c, w) {
    const checkDial = (target = c.anchor) => {
      c.abort.signal.throwIfAborted();
      if (this.active !== c || !hasLease(c) || !this.accessible(c, c.anchor) ||
          (c.anchor !== target && !this.accessible(c, target)))
        throw new PhoneError(410, "通话已结束或原会话已不可访问");
    };
    if (c.media) {
      const [asr, tts] = await openTunnels([c.config.asr, c.config.tts], c.abort.signal);
      checkDial();
      c.services = { asr, tts };
    }
    const native = c.native = adapters.dialogue[c.config.dialogue.adapter](this.ctx);
    const route = c.config.dialogue;
    const autoModel = route.model === "auto";
    const selectionMatches = selection => Boolean(selection?.model) &&
      (autoModel || selection.model === route.model) && providerMatches(route, selection.provider);
    const defaultSel = this.ctx.agentDefaultModel.currentSelection();
    let target = this.target(w, c.mode, c.anchor);
    let found = target ? await native.resolveAgent(target) : null;
    checkDial(target);
    if (found?.agent && c.mode === "resume" && !selectionMatches(found.agent.model.current() || defaultSel)) {
      target = undefined;
      found = null;
    }
    const fresh = !target;
    let provider;
    let freshModel;
    const selectionPayload = (p, m) => ({
      provider: p,
      model: autoModel ? m : route.model,
      ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
    });
    if (fresh) {
      provider = route.providerId || defaultSel?.provider;
      freshModel = autoModel ? defaultSel?.model : route.model;
      if (!selectionMatches({ provider, model: freshModel }))
        throw new PhoneError(
          409,
          "请在插件对话连接中指定已有 DSH 模型 providerId",
        );
      // Validate before creating a visible empty session. No default model is changed.
      await this.ctx.llm.resolveCallConfig(selectionPayload(provider, freshModel));
      checkDial();
      const result = await native.create({
        workspaceId: w.id,
        ...(route.agentPreset ? { agentPreset: route.agentPreset } : {}),
      });
      target = result.sessionId;
      checkDial(target);
      found = await native.resolveAgent(target);
      checkDial(target);
    }
    if (!found?.agent || isDelegatedSession(found.agent.session.header))
      throw new PhoneError(409, "该会话无法用于电话");
    const selected = found.agent.model.current() || defaultSel;
    const activeModel = autoModel ? (fresh ? freshModel : selected?.model) : route.model;
    if (fresh)
      found.agent.model.select(selectionPayload(provider, activeModel));
    else if (!selectionMatches(selected))
      throw new PhoneError(
        409,
        "会话的模型与电话连接不一致，请选择新独立电话或调整连接配置",
      );
    // Keep user-chosen reasoningEffort intact on existing sessions (current/resume);
    // route.reasoningEffort only serves as the initial default for newly created sessions.
    c.selection = { provider: fresh ? provider : selected.provider, model: activeModel };
    const actions = {
      // A replacement snapshot includes the current durable turn as history.
      // Keep its text filtering, but never admit a late model iterator for it.
      snapshot: () => { c.ignoredTurn = this.turns.get(target); },
      say: (text, epoch, attempt, requestId, speech) => this.say(c, text, epoch, attempt, requestId, speech),
      output: (id, epoch, stage) => {
        this.clearHeartbeat(c, { dropPending: false });
        c.metrics.mark(id, epoch, stage);
      },
      toolActivity: (toolName, epoch, requestId) => this.toolActivity(c, toolName, epoch, requestId),
      turnEnd: (epoch, id, completed) => this.turnEnd(c, epoch, id, completed),
      drop: (attempt) => this.drop(c, attempt),
      knownChild: (id, seq) => this.tasks.knows(target, id, seq),
      decision: (id, requestId) => {
        if (c.seenDecisions.has(id)) return;
        c.seenDecisions.add(id);
        this.clearHeartbeat(c, { dropPending: true });
        this.emit(c, { type: EVENT_DECISION });
        this.say(
          c,
          "有一项需要你决定，请打开原会话查看。",
          c.epoch,
          "decision-" + id,
          requestId,
          { kind: "decision", source: "notice" },
        );
      },
    };
    c.replies = new ReplyCoordinator(actions);
    c.stream = new ReplyStream(actions, target, {
      mode: c.speechMode, maxChars: c.config.speech.maxChars,
    }, c.replies);
    const iterator = native
      .follow(
        {
          address: { kind: "session", sessionId: target },
          assistantStream: true,
          maxMessages: 1,
        },
        c.abort.signal,
      )
      [Symbol.asyncIterator]();
    try {
      const first = await iterator.next();
      if (
        first.done ||
        first.value.type !== "snapshot" ||
        first.value.header.id !== target
      )
        throw new PhoneError(503, "无法建立 DSH 会话订阅");
      c.stream.take(first.value);
      checkDial(target);
      if (c.mode === "current") c.sessionId = target;
      else await this.publishIndependent(c, target, checkDial);
    } catch (e) {
      c.abort.abort();
      try { await iterator.return?.(); }
      catch (error) { warnFailure(this.ctx, "follow.cleanup", error); }
      throw e;
    }
    void this.observe(c, iterator).catch(error => warnFailure(this.ctx, "follow.cleanup", error));
    return {
      key: c.key,
      sessionId: target,
      workspaceId: w.id,
      project: w.title,
      title: this.title(found.agent.session) || target,
      audio: c.config.audio,
      sampleRate: c.config.asr.sampleRate,
      asrMode: adapters.asr[c.config.asr.adapter]?.stream ? "stream" : "utterance",
      speechMode: c.speechMode,
    };
  }
  async publishIndependent(c, target, checkDial) {
    // Another dial may already own the slot while storage is completing.
    // Serialize the write AND any compensation, keeping previews on the
    // last committed target. Never undo a newer successful dial.
    const id = c.workspaceId;
    const before = this.recentTail;
    const gate = Promise.withResolvers();
    this.recentTail = gate.promise;
    try {
      await before;
      checkDial(target);
      const old = this.pendingRecent.has(id) ? this.pendingRecent.get(id) : this.recent.get(id);
      this.pendingRecent.set(id, old);
      try {
        if (this.recent.get(id) !== target) await this.recent.put(id, target);
        checkDial(target);
        c.sessionId = target;
        this.pendingRecent.delete(id);
      } catch (failure) {
        try {
          if (old !== target && this.recent.get(id) === target) {
            if (old === undefined) await this.recent.delete(id);
            else await this.recent.put(id, old);
          }
          this.pendingRecent.delete(id);
        } catch (error) {
          // Preserve the correct in-memory preview until a later write succeeds.
          warnFailure(this.ctx, "recent.restore", error);
        }
        throw failure;
      }
    } finally {
      gate.resolve();
    }
  }
  async observe(c, iterator) {
    try {
      while (!c.abort.signal.aborted) {
        const packet = await iterator.next();
        if (c.abort.signal.aborted) break;
        if (packet.done) {
          warnFailure(this.ctx, "follow.ended");
          break;
        }
        c.stream.take(packet.value);
      }
    } catch (error) {
      if (!c.abort.signal.aborted) warnFailure(this.ctx, "follow", error);
    } finally {
      this.close(c);
      await iterator.return?.();
    }
  }
  activeForSession(sessionId, { closeOnDeny = false } = {}) {
    const c = this.active;
    if (!sessionId || c?.sessionId !== sessionId || !hasLease(c)) return null;
    if (!this.accessible(c, sessionId)) {
      if (closeOnDeny) this.close(c);
      return null;
    }
    return c;
  }
  get(key, renew = true) {
    const c = this.active;
    if (!c || c.key !== key || !c.sessionId || !hasLease(c))
      throw new PhoneError(410, "通话已结束，请重新拨号");
    if (!this.activeForSession(c.sessionId, { closeOnDeny: true }))
      throw new PhoneError(410, "原会话已不可访问");
    if (renew) c.until = Date.now() + TTL;
    return c;
  }
  setSpeechMode(c, mode, revision) {
    if (!SPEECH_MODES.includes(mode))
      throw new PhoneError(400, "无效的语音播报模式");
    const action = revisionAction(c.speechModeRevision, revision, c.speechMode === mode);
    if (action === "apply") {
      c.speechModeRevision = revision ?? -1;
      c.speechMode = mode;
      c.stream?.setSpeechMode(mode);
    }
    return { ...receipt(c.speechModeRevision, action), speechMode: c.speechMode };
  }
  assistantFrame(sessionId, frame) {
    if (frame?.type !== "start" && frame?.type !== "end") return;
    this.activeForSession(sessionId)?.replies?.frame(frame);
  }
  voiceChannel(sessionId) {
    const c = this.activeForSession(sessionId);
    if (!c) return null;
    const turn = this.turns.get(sessionId);
    if (!turn?.isPurePhoneTurn || turn === c.ignoredTurn || turn.owner !== c.owner || turn.epoch !== c.epoch)
      return { stripOnly: true };
    return c.replies.channel(turn, c.speechMode, c.config.speech.maxChars, () =>
      this.activeForSession(sessionId) === c && c.epoch === turn.epoch &&
      this.turns.get(sessionId) === turn && turn !== c.ignoredTurn && turn.isPurePhoneTurn);
  }
  setCameraState(c, state) {
    if (typeof state?.enabled !== "boolean" ||
      (state.facing !== undefined && !["user", "environment"].includes(state.facing)))
      throw new PhoneError(400, "无效的摄像头状态");
    const { enabled, facing = c.camera.facing, revision } = state;
    const changed = enabled !== c.camera.enabled || facing !== c.camera.facing;
    if (revision !== undefined) {
      if (!Number.isSafeInteger(revision) || revision < 0)
        throw new PhoneError(400, "无效的摄像头状态版本");
      if (revision < c.cameraRevision || (revision === c.cameraRevision && changed))
        throw new PhoneError(409, "摄像头状态已经改变");
    }
    if (!changed && (revision === undefined || revision === c.cameraRevision)) return;
    c.camera.frame = null;
    c.camera = { enabled, facing, frame: null };
    c.cameraRevision = revision ?? c.cameraRevision + 1;
  }
  checkCameraFrameMeta(c, { revision, facing, width, height }) {
    this.get(c.key, false);
    const camera = c.camera;
    if (!camera.enabled) throw new PhoneError(409, "通话摄像头已关闭");
    if (revision !== String(c.cameraRevision))
      throw new PhoneError(409, "摄像头状态已经改变");
    if (facing !== null && facing !== camera.facing)
      throw new PhoneError(409, "摄像头方向与当前通话不符");
    if ([width, height].some(n => n !== null && (!Number.isInteger(n) || n <= 0 || n > 65535)))
      throw new PhoneError(400, "摄像头画面尺寸无效");
    return camera;
  }
  storeCameraFrame(c, meta, bytes) {
    const camera = this.checkCameraFrameMeta(c, meta);
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff)
      throw new PhoneError(400, "摄像头画面缺少 JPEG 文件头");
    camera.frame = { data: bytes, width: meta.width, height: meta.height, facing: camera.facing, atMs: Date.now() };
    return { ok: true };
  }
  cameraCall(sessionId) {
    return this.activeForSession(sessionId, { closeOnDeny: true });
  }
  async cameraImage(sessionId) {
    const c = this.cameraCall(sessionId);
    if (!c) return noCameraCall();
    const camera = c.camera;
    const frame = camera.frame;
    if (!camera.enabled)
      return { ok: false, reason: "camera_off", note: "用户尚未开启通话摄像头。" };
    if (!frame)
      return { ok: false, reason: "no_frame", note: "摄像头已开启，正在等待首帧。" };
    const stale = () => ({ ok: false, reason: "stale_frame", note: "画面已过期，请等待摄像头刷新后再查看。" });
    if (Date.now() - frame.atMs > CAMERA_FRAME_TTL) return stale();
    const saved = await saveCameraImage(this.ctx, frame.data);
    if (!saved.ok) return saved;
    if (this.cameraCall(sessionId) !== c) return noCameraCall();
    const ageMs = Math.max(0, Date.now() - frame.atMs);
    if (camera !== c.camera || !camera.enabled || ageMs > CAMERA_FRAME_TTL) return stale();
    return { ...saved, facing: frame.facing, ageMs };
  }
  emit(c, event) {
    if (c.abort.signal.aborted) return;
    c.events.push({ seq: ++c.seq, ...event });
    // A fast model may finish a long reply before the first poll. Keep
    // bounded speech separately accounted for, retaining contiguous seqs.
    if (event.type === EVENT_SENTENCE) c.loggedSpeech++;
    while (c.events.length - c.loggedSpeech > EVENT_BUFFER_LIMIT || c.loggedSpeech > SPEECH_SEGMENTS) {
      if (c.events.shift().type === EVENT_SENTENCE) c.loggedSpeech--;
    }
    for (const wake of c.waiters) wake();
  }
  toolActivity(c, toolName, epoch, requestId) {
    if (toolName === null) {
      this.clearHeartbeat(c, { dropPending: false });
      return;
    }
    const interval = c.config.speech.heartbeatMs;
    if (!interval || interval <= 0 || c.abort.signal.aborted || epoch !== c.epoch ||
        this.activeForSession(c.sessionId) !== c)
      return;
    if (c.heartbeat && c.heartbeat.epoch === epoch && c.heartbeat.requestId === requestId) {
      c.heartbeat.toolName = toolName || c.heartbeat.toolName;
      return;
    }
    this.clearHeartbeat(c, { dropPending: false });
    c.heartbeat = { toolName: toolName || "", epoch, requestId: requestId ?? null, startedAt: Date.now(), count: 0 };
    this.scheduleHeartbeat(c, interval);
  }
  scheduleHeartbeat(c, delay) {
    if (c.heartbeatTimer) clearTimeout(c.heartbeatTimer);
    c.heartbeatTimer = setTimeout(() => this.fireHeartbeat(c), delay);
    c.heartbeatTimer.unref?.();
  }
  fireHeartbeat(c) {
    c.heartbeatTimer = null;
    const hb = c.heartbeat;
    if (!hb || c.abort.signal.aborted || hb.epoch !== c.epoch || this.activeForSession(c.sessionId) !== c)
      return;
    const interval = c.config.speech.heartbeatMs;
    if (!interval || interval <= 0) return;
    const minGap = interval >= PROGRESS_MIN_INTERVAL_MS ? PROGRESS_MIN_INTERVAL_MS : interval;
    const since = c.lastHeartbeatAt ? Date.now() - c.lastHeartbeatAt : Infinity;
    if (since < minGap) {
      this.scheduleHeartbeat(c, minGap - since);
      return;
    }
    this.dropPendingHeartbeat(c);
    const elapsedSec = Math.max(1, Math.round((Date.now() - hb.startedAt) / 1000));
    this.sayHeartbeat(c, heartbeatPhrase(hb.toolName, elapsedSec, hb.count), hb.epoch, hb.requestId);
    c.lastHeartbeatAt = Date.now();
    hb.count++;
    if (hb.count < HEARTBEAT_MAX_BEATS && c.heartbeat === hb)
      this.scheduleHeartbeat(c, interval);
  }
  sayHeartbeat(c, text, epoch, requestId) {
    if (epoch !== c.epoch || this.activeForSession(c.sessionId) !== c || !hasSpeech(text)) return;
    const id = randomUUID();
    const attempt = "heartbeat-" + (++c.heartbeatSeq);
    if (c.media) c.sayable.set(id, { text, epoch, attempt, requestId, ephemeral: true });
    c.heartbeatPending = { id, attempt, epoch };
    this.emit(c, {
      type: EVENT_SENTENCE, id, epoch, attempt, text,
      kind: "heartbeat", ephemeral: true, ...(requestId ? { requestId } : {}),
    });
  }
  dropPendingHeartbeat(c) {
    if (!c.heartbeatPending) return;
    const { attempt } = c.heartbeatPending;
    c.heartbeatPending = null;
    this.drop(c, attempt);
  }
  clearHeartbeat(c, { dropPending = true } = {}) {
    if (c.heartbeatTimer) {
      clearTimeout(c.heartbeatTimer);
      c.heartbeatTimer = null;
    }
    c.heartbeat = null;
    if (dropPending) this.dropPendingHeartbeat(c);
  }
  say(c, text, epoch, attempt, requestId, speech) {
    if (epoch !== c.epoch || this.activeForSession(c.sessionId) !== c || !hasSpeech(text)) return;
    this.clearHeartbeat(c, { dropPending: true });
    if (c.speechCount >= SPEECH_SEGMENTS) return;
    if (++c.speechCount === SPEECH_SEGMENTS) text = "回复较长，剩余内容请在聊天里查看。";
    const id = randomUUID();
    const kind = speech?.kind ?? (String(attempt || "").startsWith("result-") ? "result"
      : String(attempt || "").startsWith("decision-") ? "decision" : "reply");
    c.metrics.sentence(requestId, epoch, id, attempt, text.length,
      speech?.mode ?? c.speechMode, speech?.source ?? "notice");
    if (c.media) c.sayable.set(id, { text, epoch, attempt, requestId });
    this.emit(c, { type: EVENT_SENTENCE, id, epoch, attempt, text, kind, ...(requestId ? { requestId } : {}) });
  }
  turnEnd(c, epoch, requestId, completed = true) {
    if (epoch !== c.epoch) return;
    this.clearHeartbeat(c, { dropPending: true });
    c.metrics.generated(requestId, epoch, completed);
    this.emit(c, { type: EVENT_TURN_END, epoch, requestId });
  }
  emitAvatarCommand(c, command) {
    if (!c || !command || typeof command !== "object") return;
    this.emit(c, { type: EVENT_AVATAR_CMD, command });
  }
  updateAvatarState(c, snapshot) {
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot))
      throw new PhoneError(400, "无效的形象状态");
    const strList = (v) =>
      Array.isArray(v)
        ? v.filter((x) => typeof x === "string" && x.length <= 80).slice(0, 32)
        : [];
    const pick = (v, allowed, fallback) => (allowed.includes(v) ? v : fallback);
    const state = {
      activeExpressions: strList(snapshot.activeExpressions),
      activeOutfits: strList(snapshot.activeOutfits),
      activeGestures: strList(snapshot.activeGestures),
      activeActions: strList(snapshot.activeActions),
      gazeMode: pick(snapshot.gazeMode, GAZE_MODES, "follow"),
      vigor: pick(snapshot.vigor, VIGOR_PRESETS, "normal"),
      cameraPreset: pick(
        snapshot.cameraPreset,
        [...CAMERA_PRESETS, "custom"],
        "custom",
      ),
    };
    const { updatedAt, ...previous } = c.avatarState ?? {};
    const action = revisionAction(c.avatarStateRevision, snapshot.revision, isDeepStrictEqual(previous, state));
    if (action === "apply") {
      c.avatarStateRevision = snapshot.revision ?? -1;
      c.avatarState = { ...state, updatedAt: Date.now() };
    }
    return receipt(c.avatarStateRevision, action);
  }
  recordInteraction(c, event) {
    if (!c) return false;
    const kind = event?.kind;
    if (!INTERACTION_KINDS.includes(kind))
      throw new PhoneError(400, "无效的形象互动类型");
    const now = Date.now();
    c.pendingInteractions = c.pendingInteractions.filter(
      (item) => now - item.at <= INTERACTION_TTL,
    );
    const last = c.pendingInteractions[c.pendingInteractions.length - 1];
    if (last && last.kind === kind && now - last.at < 2000) {
      last.at = now;
    } else {
      c.pendingInteractions.push({ kind, at: now });
      if (c.pendingInteractions.length > 4) c.pendingInteractions.shift();
    }
    c.lastInteraction = { kind, at: now };
    return true;
  }
  takeInteraction(c) {
    const now = Date.now();
    const fresh = c.pendingInteractions.filter((item) => now - item.at <= INTERACTION_TTL);
    c.pendingInteractions.length = 0;
    return fresh.findLast(item => item.kind === "dizzy")
      ?? fresh.findLast(item => item.kind === "head_pat")
      ?? fresh.at(-1);
  }
  // DSH can queue a call behind an unrelated keyboard turn or a tool step.
  // Join only the inputs actually admitted by the host, preserving their order.
  withInputContext(sessionId, decision, createUserMessage) {
    const c = this.activeForSession(sessionId);
    if (!c || decision.kind !== "enter") return decision;
    const messages = [];
    for (const message of decision.messages) {
      messages.push(message);
      const source = message.source;
      if (source?.kind !== "user") continue;
      c.metrics.admitted(source.rpcId);
      const event = c.inputEvents.get(source.rpcId);
      if (!event) continue;
      c.inputEvents.delete(source.rpcId);
      const live2dcall = {};
      if (event.interaction && Date.now() - event.interaction.at <= INTERACTION_TTL)
        live2dcall.interaction = event.interaction.kind;
      if (event.cameraFacing && message.content.some(part => part.type === "image"))
        live2dcall.cameraFacing = event.cameraFacing;
      if (!live2dcall.interaction && !live2dcall.cameraFacing) continue;
      messages.push(createUserMessage({
        source: { kind: "plugin:dsh-live2dcall", form: "notice", summary: "Live2DCall 互动与画面" },
        content: [{ type: "text", text: JSON.stringify({ live2dcall }) }],
      }));
    }
    return messages.length === decision.messages.length ? decision : { ...decision, messages };
  }
  drop(c, attempt) {
    if (c.heartbeatPending?.attempt === attempt) c.heartbeatPending = null;
    c.metrics.drop(attempt);
    for (const [id, sentence] of c.sayable) if (sentence.attempt === attempt) c.sayable.delete(id);
    if (c.media) {
      let count = 0;
      for (const sentence of c.sayable.values()) if (!sentence.ephemeral) count++;
      c.speechCount = count;
    }
    for (const controller of c.attempts.get(attempt) || []) controller.abort();
    this.emit(c, { type: EVENT_DROP, attempt });
  }
  async streamAudio(c, sentenceId, requestSignal) {
    const sentence = c.sayable.get(sentenceId);
    if (!sentence || sentence.epoch !== c.epoch)
      throw new PhoneError(410, "语音片段已失效");
    const abort = new AbortController();
    const key = sentence.attempt;
    const group = c.attempts.get(key) || new Set();
    c.attempts.set(key, group);
    group.add(abort);
    const signal = AbortSignal.any([requestSignal, c.abort.signal, c.playback.signal, abort.signal]);
    let stop, timing;
    const release = result => {
      timing?.end(result);
      if (stop) signal.removeEventListener("abort", stop);
      group.delete(abort);
      if (!group.size && c.attempts.get(key) === group) c.attempts.delete(key);
      if (sentence.ephemeral) {
        c.sayable.delete(sentenceId);
        if (c.heartbeatPending?.id === sentenceId) c.heartbeatPending = null;
      }
    };
    try {
      signal.throwIfAborted();
      const { synthesize } = adapters.tts[c.config.tts.adapter];
      if (!sentence.ephemeral)
        timing = c.metrics.tts(sentence.requestId, sentence.epoch, sentenceId, c.config.tts.sampleRate);
      const audio = await synthesize(c.services.tts, sentence.text, signal, this.credentials);
      const reader = audio.body.getReader();
      const body = new ReadableStream({
        start(controller) {
          // A stalled upstream or buffered frame may never trigger another pull.
          stop = () => {
            controller.error(signal.reason);
            release("cancelled");
            void reader.cancel(signal.reason).catch(() => {});
          };
          if (signal.aborted) stop();
          else signal.addEventListener("abort", stop, { once: true });
        },
        async pull(controller) {
          try {
            const part = await reader.read();
            if (signal.aborted) return;
            if (part.done) { controller.close(); release(); }
            else {
              if (part.value.byteLength) timing?.byte(part.value.byteLength);
              controller.enqueue(part.value);
            }
          } catch (e) { release(signal.aborted ? "cancelled" : "tts_error"); controller.error(e); }
        },
        cancel(reason) { release("cancelled"); abort.abort(); return reader.cancel(reason); },
      });
      return new Response(body, { headers: audio.headers });
    } catch (e) { release(signal.aborted ? "cancelled" : "tts_error"); throw e; }
  }
  submitWave(c, id, epoch, read, signal, cameraRevision, speechChange, options) {
    if (!c.media) throw new PhoneError(409, "当前为文字试通");
    const { asr, audio } = c.config;
    const { transcribe } = adapters.asr[asr.adapter];
    if (!transcribe) throw new PhoneError(409, "当前 ASR 连接不支持整句识别模式");
    const limit = Math.ceil(asr.sampleRate * (audio.maxUtteranceMs + audio.preRollMs + 1000) / 1000) * 2 + 44;
    return this.submit(c, id, epoch, async () => {
      const wav = await read(limit);
      if (epoch < c.epoch || c.abort.signal.aborted) return "";
      this.get(c.key, false);
      return transcribe(c.services.asr, wav, AbortSignal.any([signal, c.abort.signal]), this.credentials);
    }, cameraRevision, signal, "wav", speechChange, options);
  }
  abortUtteranceStream(c, id, epoch = c.epoch) {
    const u = c.asrStreams.get(id);
    if (!u || u.aborted || epoch !== c.epoch) return;
    u.aborted = true;
    c.asrStreams.delete(id);
    c.cancelled.add(id);
    c.metrics.stop(id, epoch, "cancelled");
    u.abort.abort();
    const adapter = adapters.asr[c.config.asr.adapter];
    // Teardown is best effort. A failed upstream abort must not block hangup.
    void this.abortUpstream(adapter, c.services.asr, u.streamId);
  }
  async abortUpstream(adapter, connection, streamId) {
    try { await adapter.abort(connection, streamId, this.credentials); }
    catch (error) { warnFailure(this.ctx, "asr.cleanup", error); }
  }
  clearAsrStreams(c) {
    for (const id of c.asrStreams.keys()) this.abortUtteranceStream(c, id);
    c.cancelled.clear();
  }
  async pushAsrChunk(c, { id, epoch, pcm, isFinal, cameraRevision, receivedAt, speechChange, bargeOnSpeech, backchannelMode }, signal) {
    if (!c.media) throw new PhoneError(409, "当前为文字试通");
    const adapter = adapters.asr[c.config.asr.adapter];
    if (!adapter.stream) throw new PhoneError(409, "当前 ASR 连接未启用流式分片识别");
    if (!validId(id)) throw new PhoneError(400, "无效的语句标识");
    checkEpoch(epoch);
    const stale = () => ({ ...staleInput(), partial: "", text: "", done: true });
    if (epoch < c.epoch || c.abort.signal.aborted || c.cancelled.has(id)) return stale();
    if (c.pending.has(id)) return { ...await c.pending.get(id), done: true };
    if (signal.aborted) {
      this.abortUtteranceStream(c, id, epoch);
      return stale();
    }
    if (!bargeOnSpeech) this.advance(c, epoch);
    if (!isFinal && !pcm.length) return { partial: "", delta: "", done: false };
    let u = c.asrStreams.get(id);
    if (!u) {
      if (c.asrStreams.size + c.cancelled.size + c.pending.size >= UTTERANCE_LIMIT)
        throw new PhoneError(429, "单次通话已达语句上限，请重新拨号");
      u = { streamId: randomUUID(), aborted: false, abort: new AbortController() };
      c.asrStreams.set(id, u);
      c.metrics.begin(id, epoch, "stream", receivedAt);
    }
    if (u.busy) {
      this.abortUtteranceStream(c, id);
      throw new PhoneError(409, "请按顺序发送语音分片");
    }
    u.busy = true;
    const cancel = () => {
      if (c.asrStreams.get(id) === u) this.abortUtteranceStream(c, id);
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const res = await adapter.chunk(c.services.asr, {
        streamId: u.streamId, pcm, final: isFinal,
      }, u.abort.signal, this.credentials);
      if (u.aborted || epoch !== c.epoch || c.abort.signal.aborted) return stale();
      if (!isFinal) {
        const partial = c.asrGlossary ? c.asrGlossary(res.partial) : res.partial;
        return { partial, delta: res.delta, done: false };
      }
      c.asrStreams.delete(id);
      const receipt = await this.submit(
        c, id, epoch, async () => res.text, cameraRevision, signal, "stream", speechChange,
        { bargeOnSpeech, backchannelMode },
      );
      if (receipt.stale) return stale();
      const text = receipt.text ?? (c.asrGlossary ? c.asrGlossary(res.text) : res.text);
      return { ...receipt, text, partial: text, done: true };
    } catch (e) {
      c.metrics.stop(id, epoch, signal.aborted ? "cancelled" : "error");
      cancel();
      throw e;
    } finally {
      signal.removeEventListener("abort", cancel);
      u.busy = false;
    }
  }
  advance(c, epoch, keepMetricsId) {
    checkEpoch(epoch);
    if (c.abort.signal.aborted) return;
    if (epoch > c.epoch) {
      this.clearHeartbeat(c, { dropPending: false });
      c.heartbeatPending = null;
      c.metrics.interrupt(keepMetricsId, epoch);
      c.epoch = epoch;
      c.playback.abort();
      c.playback = new AbortController();
      c.stream.interrupt(epoch);
      c.sayable.clear();
      c.speechCount = 0;
      c.attempts.clear();
      this.clearAsrStreams(c);
    }
  }
  discardInput(sessionId, source) {
    if (source?.kind !== "user") return;
    const id = source.rpcId;
    this.turns.discard(sessionId, id);
    // Discard is cleanup, including between lease expiry and the next sweep.
    const c = this.active;
    if (c?.sessionId !== sessionId) return;
    const epoch = c.stream.discard(id);
    if (epoch === undefined) return;
    c.inputEvents.delete(id);
    c.pending.delete(id);
    c.metrics.stop(id, epoch, "discarded");
    this.turnEnd(c, epoch, id);
  }
  async submit(c, id, epoch, getText, cameraRevision = null, signal, input = "text", speechChange, options = {}) {
    if (!validId(id)) throw new PhoneError(400, "无效的语句标识");
    checkEpoch(epoch);
    if (c.pending.has(id)) return c.pending.get(id);
    if (c.pending.size >= UTTERANCE_LIMIT)
      throw new PhoneError(429, "单次通话已达语句上限，请重新拨号");
    const { bargeOnSpeech = false, backchannelMode = null } = options || {};
    // A final ASR result ends the upstream stream, but cancellation still
    // matters while preparing the message for the native inbox.
    const stale = () => c.abort.signal.aborted || signal?.aborted || epoch < c.epoch;
    if (stale()) return staleInput();
    if (!bargeOnSpeech) this.advance(c, epoch);
    if (input !== "stream") c.metrics.begin(id, epoch, input);
    let activeEpoch = epoch;
    const action = (async () => {
      let text = (await getText()).trim();
      if (input !== "text" && c.asrGlossary && text) text = c.asrGlossary(text).trim();
      if (input !== "text") c.metrics.mark(id, activeEpoch, "asr");
      if (stale()) return staleInput();
      if (!text || !text.replace(/[\s，。！？,.!?、…~·\-—]+/gu, ""))
        return { accepted: false };
      if (input !== "text" && backchannelMode && isBackchannel(text, backchannelMode))
        return { accepted: false, ignored: "backchannel", text };
      if (text.length > TEXT_MAX_CHARS) throw new PhoneError(413, "发言过长");
      c.abort.signal.throwIfAborted();
      this.get(c.key, false);
      const { agent } = await c.native.resolveAgent(c.sessionId);
      if (stale()) return staleInput();
      const current = agent?.model.current() || this.ctx.agentDefaultModel.currentSelection();
      if (!agent || current?.provider !== c.selection.provider || current?.model !== c.selection.model)
        throw new PhoneError(409, "通话期间会话模型已改变，请重新拨号");
      const camera = c.camera;
      const cameraMatches = cameraRevision === null || cameraRevision === String(c.cameraRevision);
      const image = cameraMatches && camera.frame && await this.cameraImage(c.sessionId);
      if (stale()) return staleInput();
      this.get(c.key, false);
      if (bargeOnSpeech) {
        activeEpoch = c.epoch + 1;
        this.advance(c, activeEpoch, id);
      }
      // A rejected, cancelled or superseded input cannot switch modes.
      const speech = speechChange && this.setSpeechMode(c, speechChange.mode, speechChange.revision);
      c.stream.own(id, activeEpoch);
      this.turns.expect(c.sessionId, id, activeEpoch, c.owner);
      const content = [{ type: "text", text }];
      const interaction = this.takeInteraction(c);
      let cameraFacing;
      if (image?.ok && c.camera === camera && camera.enabled) {
        cameraFacing = image.facing;
        content.push({
          type: "image", attachment: image.attachment,
          ...(image.encodedBytes === undefined ? {} : { encodedBytes: image.encodedBytes }),
        });
      }
      const request = { sessionId: c.sessionId, requestId: id, mode: "queue", content };
      // A synchronous admission can reach agent/pre-step before prompt resolves.
      if (interaction || cameraFacing) c.inputEvents.set(id, { interaction, cameraFacing });
      c.metrics.mark(id, activeEpoch, "prompt", c.speechMode);
      try {
        await c.native.prompt(request, c.abort.signal);
      } catch (error) {
        // A text-only model can reject image admission before queuing the message.
        if (content.length < 2 || !isAttachmentInvalid(error)) throw error;
        c.abort.signal.throwIfAborted();
        this.get(c.key, false);
        if (c.abort.signal.aborted || signal?.aborted || activeEpoch < c.epoch) {
          this.discardInput(c.sessionId, { kind: "user", rpcId: id });
          return staleInput();
        }
        await c.native.prompt({ ...request, content: [content[0]] }, c.abort.signal);
      }
      return { accepted: true, text, ...(bargeOnSpeech && { epoch: activeEpoch }), ...(speech && { speech }) };
    })();
    c.pending.set(id, action);
    try {
      const result = await action;
      if (!result.accepted) {
        c.metrics.stop(id, activeEpoch, result.stale ? "cancelled" : result.ignored ? "ignored" : "empty");
      }
      return result;
    } catch (e) {
      c.metrics.stop(id, activeEpoch, signal?.aborted ? "cancelled" : "error");
      this.turns.discard(c.sessionId, id, c.owner);
      c.stream.discard(id);
      c.pending.delete(id);
      const interaction = c.inputEvents.get(id)?.interaction;
      c.inputEvents.delete(id);
      if (interaction && this.active === c && c.pendingInteractions.length < 4)
        c.pendingInteractions.unshift(interaction);
      throw e;
    }
  }
  async poll(c, after, signal) {
    if (!Number.isSafeInteger(after) || after < 0 || after > c.seq)
      throw new PhoneError(400, "无效的通话游标");
    if (c.seq === after) {
      if (c.waiters.size >= 3) throw new PhoneError(429, "通话观察者过多");
      await new Promise((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          c.waiters.delete(wake);
          signal.removeEventListener("abort", wake);
          resolve();
        };
        const timer = setTimeout(wake, 10000);
        c.waiters.add(wake);
        signal.addEventListener("abort", wake, { once: true });
        if (signal.aborted || c.abort.signal.aborted) wake();
      });
    }
    signal.throwIfAborted();
    this.get(c.key, false);
    const offset = after - (c.seq - c.events.length);
    if (offset < 0) return { cursor: c.seq, gap: true, events: [] };
    const events = c.events.slice(offset, offset + EVENT_BUFFER_LIMIT);
    return { cursor: after + events.length, gap: false, events };
  }
  close(c) {
    if (this.active === c) this.active = null;
    this.clearHeartbeat(c, { dropPending: false });
    c.heartbeatPending = null;
    c.camera.enabled = false;
    c.camera.frame = null;
    c.metrics.close();
    this.clearAsrStreams(c);
    c.playback.abort();
    c.abort.abort();
    c.replies?.reset();
    c.attempts.clear();
    c.pending.clear();
    c.seenDecisions.clear();
    c.avatarState = c.lastInteraction = null;
    for (const wake of [...c.waiters]) wake();
    c.sayable.clear();
    c.inputEvents.clear();
    c.pendingInteractions.length = 0;
    c.events.length = 0;
    c.loggedSpeech = c.speechCount = 0;
  }
  dispose() {
    this.closed = true;
    this.shutdown.abort();
    clearInterval(this.timer);
    if (this.active) this.close(this.active);
  }
}
