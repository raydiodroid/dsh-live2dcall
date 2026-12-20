import { isDecisionEvent, committedMessage } from "./dsh-adapter.mjs";
import { TurnTracker } from "./turn-tracker.mjs";
import { InteractionTail, isToolChunk } from "./interaction-output.mjs";
import { BriefBudget, DEFAULT_BRIEF_CHARS } from "./brief-budget.mjs";
import { SpeechMarkup, safeCut, spokenCut, sentenceCut, terminalRe, expectedClosers } from "./speech-text.mjs";

// Some speech engines generate audible PCM even for a lone quote or emoji.
// A one-character answer ("好", "A", "0") is still a valid utterance.
export function hasSpeech(text) {
  return typeof text === "string" && /[\p{L}\p{N}]/u.test(text.replace(/[0-9]\uFE0F?\u20E3/gu, ""));
}

// Only visible assistant text reaches this module. Markdown stays intact in DSH.
export function spoken(text) {
  return text
    .replace(/\[([^\]]+)\]\((?:https?|file):\/\/[^)]+\)/gu, "$1")
    .replace(/(?:https?|file):\/\/[^\s，。！？)）]+/gu, "链接")
    .replace(/(^|[\s(（])(?:~\/|\/|[A-Za-z]:\\|[\w.-]+\/)(?:[\w.@-]+\/)+([\w.@-]*[A-Za-z][\w.@-]*)(?:#L\d+(?:-L\d+)?|:\d+(?::\d+)?)?/gu, "$1$2")
    .replace(/^\s*(?:[#>*+-]+|\d+[.)、])\s+/gmu, "")
    .replace(/([。！？!?；;])[。！？!?；;…]+/gu, "$1")
    .replace(/<\/?[A-Za-z][^>\n]*>/gu, "")
    .replace(/\|/gu, " ")
    .replace(/[*_#~`]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

const pendingLineMarker = /^(?:#{1,6}|\+|[-*_]{1,2}|[-*_]{3,}[ \t]*|\d{1,9}[.)、]?|`{1,2})$/;
const dividerLine = /^([-*_])\1{2,}[ \t]*\n/;
const dividerLineFinal = /^([-*_])\1{2,}[ \t]*(?:\n|$)/;
const headingStart = /^#{1,6}[ \t]+/;
const listStart = /^(?:[-*+]|\d{1,9}[.)、])[ \t]+/;
const quoteStart = /^>[ \t]?/;
const tableSepLine = /^\|[\s:|-]+\|[ \t]*\n/;
const tableSepLineFinal = /^\|[\s:|-]+\|[ \t]*(?:\n|$)/;

// The poll log and deferred model attempts share this bound. At capacity
// the last segment tells the listener where to find the remaining text.
export const SPEECH_SEGMENTS = 2048;

export class Sentences {
  constructor(emit, options = {}) {
    this.emit = emit;
    this.mode = options.mode === "full" ? "full" : "brief";
    if (this.mode === "brief") {
      this.allowance = options.allowance ?? new BriefBudget().attempt(options.maxChars);
      this.holdLast = options.holdLast;
      this.summary = options.summary;
    }
    this.batch = "";
    this.markup = new SpeechMarkup();
    this.closers = "";
    this.buffer = "";
    this.code = false;
    this.skipLine = false;
    this.lineStart = true;
    this.output = 0;
    this.endedSentence = false;
    this.skippedBlock = false;
    this.stopped = false;
  }
  get doneLead() {
    return this.output > 0 && (this.endedSentence || this.output >= 24);
  }
  say(words, lineEnd = false) {
    if (this.stopped || !hasSpeech(words)) return;
    const left = this.allowance?.left ?? Infinity;
    if (this.allowance?.done || (this.allowance?.nextSentence && words.length > left)) {
      this.stopped = true;
      this.buffer = "";
      return;
    }
    const clip = words.slice(0, spokenCut(words, left));
    // Clipping may remove the only pronounceable part. Do not mark a
    // symbol-only voice track as spoken or it would suppress the body.
    if (!hasSpeech(clip)) {
      this.stopped = true;
      this.buffer = "";
      return;
    }
    const separate = this.endedSentence || this.lastLineEnd;
    this.endedSentence = terminalRe.test(clip);
    this.lastLineEnd = lineEnd;
    this.allowance?.spend(clip.length, this.endedSentence || lineEnd);
    // Keep the first sentence immediate. Coalesce subsequent short sentences
    // in full mode so a paragraph of tiny clauses cannot exhaust the poll log.
    if (this.mode === "full" && this.output) {
      const gap = separate && /[a-z0-9.!?;]$/iu.test(this.batch) && /^[a-z0-9]/iu.test(clip) ? " " : "";
      if (this.batch && this.batch.length + gap.length + clip.length > 110) this.flushBatch();
      if (this.batch) this.batch += gap;
      this.batch += clip;
      if (this.batch.length >= 80) this.flushBatch();
    } else this.emit(clip);
    this.output += clip.length;
    if (clip.length < words.length || this.allowance?.done) {
      this.stopped = true;
      this.buffer = "";
    }
  }
  flushBatch() {
    if (this.batch) this.emit(this.batch);
    this.batch = "";
  }
  push(text, final = false, toolStep) {
    if (this.stopped) return;
    this.buffer += this.markup.push(text, final);
    while (this.buffer && !this.stopped) {
      if (this.allowance?.done) {
        this.stopped = true;
        this.buffer = "";
        return;
      }
      // A progress update may be followed by a tool call. Keep the last
      // sentence for the actual answer until we know this step is final.
      // Closing </voice> ends the text track, but the model can still call
      // a tool. Only a completed step can say definitively that it didn't.
      if (this.holdLast && this.allowance.nextSentence && toolStep !== false) {
        this.buffer = toolStep ? "" : this.buffer.slice(0, safeCut(this.buffer, 8192));
        return;
      }
      if (this.code) {
        const fence = this.buffer.indexOf("```");
        if (fence < 0) {
          this.buffer = this.buffer.slice(-2);
          break;
        }
        this.buffer = this.buffer.slice(fence + 3);
        this.code = false;
        this.lineStart = false;
        continue;
      }
      if (this.skipLine) {
        const nl = this.buffer.indexOf("\n");
        if (nl < 0) {
          this.buffer = "";
          break;
        }
        this.buffer = this.buffer.slice(nl + 1);
        this.skipLine = false;
        this.lineStart = true;
        continue;
      }
      if (this.lineStart) {
        const lead = /^[ \t\r\n]+/.exec(this.buffer);
        if (lead) {
          this.buffer = this.buffer.slice(lead[0].length);
          if (!this.buffer) break;
        }
        if (!final && pendingLineMarker.test(this.buffer)) break;
        if (this.buffer.startsWith("```")) {
          this.skippedBlock = true;
          if (this.mode === "brief") {
            if (this.doneLead) {
              this.stopped = true;
              this.buffer = "";
              break;
            }
            this.code = true;
            this.buffer = this.buffer.slice(3);
            continue;
          }
          this.say("代码已放在聊天里。");
          this.code = true;
          this.buffer = this.buffer.slice(3);
          continue;
        }
        const divider = (final ? dividerLineFinal : dividerLine).exec(this.buffer);
        if (divider) {
          if (this.mode === "brief" && this.output > 0) {
            this.stopped = true;
            this.buffer = "";
            break;
          }
          this.buffer = this.buffer.slice(divider[0].length);
          continue;
        }
        if (this.buffer.startsWith("|")) {
          if (this.mode === "brief") {
            this.skippedBlock = true;
            if (this.doneLead) {
              this.stopped = true;
              this.buffer = "";
              break;
            }
            this.skipLine = true;
            continue;
          }
          const sep = (final ? tableSepLineFinal : tableSepLine).exec(this.buffer);
          if (sep) {
            this.buffer = this.buffer.slice(sep[0].length);
            continue;
          }
          if (!final && /^\|[\s:|-]*$/.test(this.buffer)) break;
        }
        if (
          this.mode === "brief" &&
          this.doneLead &&
          (headingStart.test(this.buffer) || listStart.test(this.buffer) || quoteStart.test(this.buffer))
        ) {
          this.stopped = true;
          this.buffer = "";
          break;
        }
        // Strip the marker as a unit, before the dot in "1. " can end a sentence.
        this.buffer = this.buffer.replace(listStart, "");
        this.lineStart = false;
        if (!this.buffer) break;
      }
      if (!this.closers) {
        this.buffer = this.buffer.replace(/^[”’）)」』】]+/u, "");
        if (!this.buffer) break;
      }
      if (this.endedSentence) {
        // A preceding punctuation mark may already have been sent for
        // low-latency playback. Never start the next clause with its tail.
        this.buffer = this.buffer.replace(/^[。！？!?；;…”’）)」』】]+/u, "");
        if (!this.buffer) break;
        this.buffer = this.buffer.replace(/^[ \t]*\d{1,9}[.)、][ \t]+/u, "");
      }
      const fence = this.buffer.indexOf("```");
      const nl = this.buffer.indexOf("\n");
      const bound = fence >= 0 && (nl < 0 || fence < nl) ? fence : (nl >= 0 ? nl + 1 : this.buffer.length);
      const pending = this.buffer.slice(0, bound);
      const cut = sentenceCut(pending, !this.output, final || fence >= 0, this.allowance?.left, this.closers);
      if (cut) {
        const consumed = pending.slice(0, cut);
        this.closers = expectedClosers(consumed, this.closers);
        this.buffer = this.buffer.slice(cut);
        if (consumed.endsWith("\n")) this.lineStart = true;
        this.say(spoken(consumed), this.lineStart);
        continue;
      }
      if (fence === 0) {
        this.skippedBlock = true;
        if (this.mode === "brief") {
          if (this.doneLead) {
            this.stopped = true;
            this.buffer = "";
            break;
          }
        } else {
          this.say("代码已放在聊天里。");
        }
        this.code = true;
        this.buffer = this.buffer.slice(3);
        continue;
      }
      break;
    }
    if (final) this.flushBatch();
    if (final && !toolStep && !this.summary && this.mode === "brief" &&
        this.skippedBlock && !this.stopped && !this.endedSentence)
      this.say("详细内容已放在聊天里。");
  }
}

function hasTool(message) {
  return Array.isArray(message?.content) && message.content.some(b => b?.type === "tool-call");
}

function firstToolName(message) {
  const block = Array.isArray(message?.content)
    ? message.content.find(b => b?.type === "tool-call")
    : null;
  return typeof block?.name === "string" ? block.name : "";
}

function recordText(message, hasNotice) {
  if (!Array.isArray(message?.content)) return "";
  const text = message.content.filter(b => b?.type === "text" && typeof b.text === "string")
    .map(b => b.text).join("");
  return hasNotice ? new InteractionTail().push(text, true) : text;
}

export class ReplyStream {
  settled = new Set();
  spokenRecords = new Set();
  remember(set, value) {
    if (value == null) return;
    set.add(value);
    if (set.size > 256) set.delete(set.values().next().value);
  }
  resetReplay() {
    this.settled.clear();
    this.spokenRecords.clear();
  }
  constructor(actions, sessionId = "phone", speech = {}, replies) {
    this.sessionId = sessionId;
    this.actions = actions;
    this.speech = {
      mode: speech.mode === "full" ? "full" : "brief",
      maxChars: Number.isFinite(speech.maxChars) ? speech.maxChars : DEFAULT_BRIEF_CHARS,
    };
    this.turns = new TurnTracker();
    this.replies = replies;
    this.attempt = null;
    this.epoch = 0;
    this.budget = new BriefBudget();
  }
  settleAttempt(success) {
    const a = this.attempt;
    this.attempt = null;
    if (!a) return;
    this.remember(this.settled, a.id);
    const handled = a.kind === "voice" && a.handled !== false && this.replies?.settle(a.turn, a.id, success);
    if (handled) {
      if (handled.spoken) this.remember(this.spokenRecords, a.recordSeq);
      return;
    }
    if (!success || (a.incomplete && !a.recordText)) {
      a.sentences.allowance?.revoke();
      if (!a.dropped) this.actions.drop(a.id);
      return;
    }
    if (a.kind !== "voice") {
      this.resultText = a.draft.slice(0, safeCut(a.draft, 1200));
      return;
    }
    if (a.recordText && (a.incomplete || a.prefix === "")) {
      const text = a.recordText;
      if (!a.sentences.output) {
        this.speakRecord(text, a.requestId, a.recordSeq, a.format, a.toolStep);
        return;
      }
      // The ordered record is already bound to this attempt. Verify the
      // exact contiguous projection before appending only its missing suffix.
      if (a.prefix == null || !text.startsWith(a.prefix)) {
        a.sentences.allowance?.revoke();
        this.actions.drop(a.id);
        return;
      }
      a.sentences.push(text.slice(a.prefix.length), true, a.toolStep);
    } else a.sentences.push("", true, a.toolStep);
    if (a.sentences.output) this.remember(this.spokenRecords, a.recordSeq);
  }
  speakRecord(text, requestId, seq, speech = this.speech, toolStep = false) {
    if (!text || this.spokenRecords.has(seq)) return;
    this.actions.output?.(requestId, this.epoch, "text");
    new Sentences(words => {
      this.remember(this.spokenRecords, seq);
      this.actions.say(words, this.epoch, "msg-" + seq, requestId, { mode: speech.mode, source: "record" });
    }, { ...speech, allowance: this.budget.attempt(speech.maxChars), holdLast: true }).push(text, true, toolStep);
  }
  setSpeechMode(mode) {
    this.speech.mode = mode === "full" ? "full" : "brief";
  }
  own(id, epoch) {
    this.turns.expect(this.sessionId, id, epoch);
  }
  discard(id) {
    return this.turns.discard(this.sessionId, id);
  }
  get origin() {
    const turn = this.turns.get(this.sessionId);
    if (!turn || this.interrupted) return null;
    if (turn.isPurePhoneTurn && turn.epoch === this.epoch) return "voice";
    return turn.settlement ? "settled" : null;
  }
  interrupt(epoch) {
    if (epoch <= this.epoch) return;
    this.epoch = epoch;
    this.attempt = null;
    this.actions.toolActivity?.(null, epoch);
    this.resetReplay();
    this.replies?.reset();
    if (this.turns.get(this.sessionId)?.inputs) this.interrupted = true;
  }
  take(packet) {
    if (packet.type === "snapshot") {
      this.actions.snapshot?.();
      this.actions.toolActivity?.(null, this.epoch);
      this.settleAttempt(false);
      this.resetReplay();
      this.replies?.reset(true);
      this.turns.reset(this.sessionId);
      return; // Ignore opening history, including any partially spoken attempt.
    }
    if (packet.type === "event") return this.durable(packet.event);
    if (packet.type !== "assistant-stream" || this.interrupted) return;
    const frame = packet.frame;
    if (frame.type === "start") {
      const turn = this.turns.get(this.sessionId);
      if (frame.turn !== turn?.number || !this.origin) return;
      if (this.attempt?.id === frame.attemptId || this.settled.has(frame.attemptId)) return;
      // DSH appends the durable attempt/message before publishing end. If
      // that last frame was lost, a new start still closes the old attempt.
      this.settleAttempt(this.attempt?.recorded === true);
      const requestId = this.origin === "voice" ? turn.requestId : null;
      const format = { ...this.speech };
      this.attempt = {
        id: frame.attemptId,
        turn: frame.turn,
        step: frame.step,
        next: 0,
        kind: this.origin,
        toolStep: false,
        requestId,
        draft: "",
        prefix: "",
        format,
        sentences: new Sentences((text) =>
          this.actions.say(text, this.epoch, frame.attemptId, requestId, { mode: format.mode, source: "stream" }),
        { ...format, allowance: this.budget.attempt(format.maxChars), holdLast: true }),
      };
      return;
    }
    const a = this.attempt;
    if (!a || a.id !== frame.attemptId) return;
    if (frame.type === "chunk") {
      if (a.incomplete) return;
      if (frame.index < a.next) return;
      if (frame.index !== a.next) {
        // Missing data invalidates only this projection. The hook generated
        // speech independently, and the ordered log can still settle it.
        a.incomplete = true;
        a.handled ??= a.kind === "voice" && !!this.replies?.handles(a.turn, a.id);
        if (!a.handled && !a.sentences.output) {
          this.actions.drop(a.id);
          a.dropped = true;
        }
        return;
      }
      a.next++;
      const delta = frame.chunk;
      a.toolStep ||= isToolChunk(delta);
      if (delta?.type !== "text-delta" || typeof delta.text !== "string")
        return;
      if (a.kind === "voice") {
        if (delta.text.trim()) this.actions.toolActivity?.(null, this.epoch);
        // First text is observed after the lazy model iterator starts.
        a.handled ??= !!this.replies?.handles(a.turn, a.id);
        if (!a.handled) {
          if (delta.text.trim()) this.actions.output?.(a.requestId, this.epoch, "text");
          if (a.prefix != null)
            a.prefix = a.prefix.length + delta.text.length <= SPEECH_SEGMENTS * 110 ? a.prefix + delta.text : null;
          a.sentences.push(delta.text);
        }
      } else {
        // Keep one lookahead code unit until a split pair is complete.
        a.draft = (a.draft + delta.text).slice(0, 1201);
      }
    } else if (frame.type === "end") {
      a.incomplete ||= frame.index !== a.next;
      const sameRecord = a.recordSeq == null || frame.outcome?.seq == null || a.recordSeq === frame.outcome.seq;
      const success = sameRecord && a.recorded !== false && committedMessage(frame.outcome);
      if (success) a.recordSeq ??= frame.outcome.seq;
      this.settleAttempt(success);
    }
  }
  durable(event) {
    const d = event.data;
    const turn = this.turns.observe(this.sessionId, event);
    if (!turn) return;
    if (event.type === "turn/start") {
      this.actions.toolActivity?.(null, this.epoch);
      this.settleAttempt(this.attempt?.recorded === true);
      this.budget = this.replies?.budgetFor(turn.number) ?? new BriefBudget();
      this.interrupted = false;
      this.resetReplay();
      this.resultText = "";
      this.needsDecision = false;
    } else if (
      (event.type === "user/message" && turn.inputs > 1) ||
      (event.type === "assistant/message" && d?.interrupted === true)
    ) {
      if (event.type === "assistant/message") this.interrupted = true;
      this.actions.toolActivity?.(null, this.epoch);
      this.settleAttempt(false);
      this.replies?.endTurn(turn.number, true);
      this.resultText = "";
    } else if (event.type === "assistant/attempt" || event.type === "assistant/message") {
      if (d?.turn != null && d.turn !== turn.number) return;
      const success = event.type === "assistant/message";
      const startToolHeartbeat = () => {
        if (success && this.origin === "voice" && hasTool(d?.message))
          this.actions.toolActivity?.(firstToolName(d?.message), this.epoch, turn.requestId);
      };
      if (this.spokenRecords.has(event.seq)) {
        startToolHeartbeat();
        return;
      }
      // A retry can be entirely unframed, even after a missing end.
      if (this.attempt?.recordSeq != null && event.seq > this.attempt.recordSeq)
        this.settleAttempt(this.attempt.recorded === true);
      const a = this.attempt;
      if (a) {
        if (d?.step == null || a.step == null || a.step === d.step) {
          a.recordSeq = event.seq;
          a.recorded = success;
          if (success && a.kind === "voice" && !a.handled) {
            a.toolStep ||= hasTool(d?.message);
            a.recordText = recordText(d?.message, turn.hasNotice);
          }
        }
        startToolHeartbeat();
        return;
      }
      if (this.origin !== "voice") return;
      const handled = this.replies?.settleRecord(turn.number, event.seq, d?.step, success);
      if (handled) {
        if (handled.spoken) this.remember(this.spokenRecords, event.seq);
        startToolHeartbeat();
        return;
      }
      if (!success) return;
      this.speakRecord(recordText(d?.message, turn.hasNotice), turn.requestId, event.seq, this.speech, hasTool(d?.message));
      startToolHeartbeat();
    } else if (isDecisionEvent(event)) {
      this.actions.toolActivity?.(null, this.epoch);
      this.needsDecision = true;
      if (this.origin === "voice" || (this.origin === "settled" &&
          this.actions.knownChild(turn.settlement.child, turn.settlement.seq)))
        this.actions.decision(String(d.id ?? d.callId ?? event.seq), this.origin === "voice" ? turn.requestId : null);
    } else if (event.type === "tool/call") {
      if (this.origin === "voice")
        this.actions.toolActivity?.(typeof d?.name === "string" ? d.name : "", this.epoch, turn.requestId);
    } else if (event.type === "turn/end") {
      this.actions.toolActivity?.(null, this.epoch);
      const completed = !this.interrupted && d.reason?.kind === "completed";
      this.settleAttempt(completed && this.attempt?.recorded === true);
      if (
        completed && turn.settlement &&
        this.actions.knownChild(turn.settlement.child, turn.settlement.seq) &&
        !this.needsDecision &&
        this.resultText
      ) {
        new Sentences((text) =>
          this.actions.say(text, this.epoch, "result-" + event.seq, null, {
            mode: this.speech.mode, source: "stream", kind: "result",
          }),
        this.speech).push(this.resultText, true);
      }
      this.replies?.endTurn(turn.number, !completed);
      if (turn.hadPhoneInput && turn.epoch === this.epoch)
        this.actions.turnEnd?.(turn.epoch, turn.requestId, completed);
      this.resultText = "";
      this.resetReplay();
    }
  }
}
