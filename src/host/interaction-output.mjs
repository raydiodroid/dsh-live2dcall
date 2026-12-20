import { INTERACTION_KINDS } from "./avatar-contract.mjs";
import { isHostContext, isInteractionNotice } from "./dsh-adapter.mjs";

const keys = ["live2dcall", "interaction", "cameraFacing", ...INTERACTION_KINDS.map(kind => kind + "_count")];

function isNotice(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch { return false; }
  if (data?.live2dcall && Object.keys(data).length === 1) data = data.live2dcall;
  if (!data?.interaction && !data?.cameraFacing) return false;
  return Object.entries(data).every(([key, value]) => {
    if (key === "interaction") return INTERACTION_KINDS.includes(value);
    if (key === "cameraFacing") return ["user", "environment"].includes(value);
    return key === data.interaction + "_count" && Number.isSafeInteger(value) && value >= 0;
  });
}

// Hold only a possible trailing notice, before a comma or a line break in JSON
// can trigger speech. Never remove a partial object, ordinary JSON or prose.
// The first key, or even the opening Markdown fence, can span several deltas.
const possible = /(?:```(?:json)?\s*|`)?\{\s*(?:"(\w*)"?\s*(:|$)|$)|`{1,3}([a-z]*)\s*$/gi;
// Notices contain only scalars and at most one live2dcall wrapper. Keep a
// run of adjacent candidates until the block ends or ordinary prose resumes.
function noticeRun(tail, final) {
  while (tail) {
    if (!final && /^`{1,3}(?:j|js|jso|json)?\s*$/i.test(tail)) return true;
    const fence = tail.startsWith("```") ? "```" : tail.startsWith("`") ? "`" : "";
    if (fence) tail = tail.slice(fence.length).replace(/^(?:json)?\s*/i, "");
    if (!tail.startsWith("{")) return false;
    const object = /^\{(?:[^{}]|\{[^{}]*\})*\}/.exec(tail)?.[0];
    if (!object) return !final;
    if (!isNotice(object)) return false;
    tail = tail.slice(object.length).trimStart();
    if (fence) {
      if (!tail.startsWith(fence)) return !final && fence.startsWith(tail);
      tail = tail.slice(fence.length).trimStart();
    }
  }
  return true;
}

export class InteractionTail {
  pending = "";
  push(text, final = false) {
    if (!this.pending && !/[{`]/.test(text)) return text;
    const all = this.pending + text;
    this.pending = "";
    const offset = Math.max(0, all.length - 4096);
    for (const match of all.slice(offset).matchAll(possible)) {
      const [, firstKey, colon, fence] = match;
      if (fence && !"json".startsWith(fence.toLowerCase())) continue;
      if (firstKey && !keys.some(key => colon ? key === firstKey : key.startsWith(firstKey))) continue;
      const at = offset + match.index;
      const tail = all.slice(at);
      if (!noticeRun(tail, final)) continue;
      if (!final) this.pending = tail;
      return all.slice(0, at);
    }
    return all;
  }
}

const openVoiceTag = /^<voice[ \t]*>/i;
const partialOpenVoice = /^<(?:v(?:o(?:i(?:c(?:e[ \t]*)?)?)?)?)?$/i;
const closeVoiceTag = /<\/voice[ \t]*>/i;
const partialCloseVoice = /<(?:\/(?:v(?:o(?:i(?:c(?:e[ \t]*)?)?)?)?)?)?$/i;

// Extract an optional leading <voice>...</voice> spoken track while keeping
// the visible DSH chat body clean. If no body follows, fall back to showing
// the spoken text so DSH never commits an empty assistant message.
function stripVoiceTag(text, stripNotice) {
  return new VoiceTrack(null, stripNotice).push(text, true);
}

class VoiceTrack {
  state = "init";
  lead = "";
  buf = "";
  voiceText = "";
  bodyStarted = false;
  flushed = false;

  constructor(onVoice, stripNotice) {
    this.onVoice = onVoice;
    this.voiceTail = stripNotice ? new InteractionTail() : null;
  }
  emitVoice(text, final = false) {
    // This is also the only copy of a voice-only block before block-end.
    // Apply speech budgets in Sentences, never to the chat fallback.
    if (this.voiceTail) text = this.voiceTail.push(text, final);
    this.voiceText += text;
    if (text || final) this.onVoice?.(text, final);
  }
  push(text, final = false) {
    if (this.flushed) return "";
    if (final) this.flushed = true;
    if (this.state === "pass") return text;
    if (this.state === "after") return this.emitBody(text, final);
    let out = "";
    this.buf += text;
    if (this.state === "init") {
      if (!this.buf.startsWith("<")) {
        const ws = /^\s+/u.exec(this.buf);
        if (ws) {
          this.lead += ws[0];
          this.buf = this.buf.slice(ws[0].length);
        }
      }
      if (!this.buf) {
        if (final) {
          const all = this.lead;
          this.lead = "";
          this.state = "pass";
          return all;
        }
        return "";
      }
      const open = openVoiceTag.exec(this.buf);
      if (open) {
        this.state = "voice";
        this.lead = "";
        this.buf = this.buf.slice(open[0].length);
      } else if (!final && partialOpenVoice.test(this.buf)) {
        return "";
      } else {
        const all = this.lead + this.buf;
        this.lead = "";
        this.buf = "";
        this.state = "pass";
        return all;
      }
    }
    if (this.state === "voice") {
      const close = closeVoiceTag.exec(this.buf);
      if (close) {
        this.emitVoice(this.buf.slice(0, close.index), true);
        const after = this.buf.slice(close.index + close[0].length);
        this.buf = "";
        this.state = "after";
        out += this.emitBody(after, final);
      } else if (final) {
        this.emitVoice(this.buf, true);
        this.buf = "";
        this.state = "after";
        out += this.emitBody("", true);
      } else {
        const keep = partialCloseVoice.exec(this.buf)?.[0].length || 0;
        const safe = this.buf.length - keep;
        if (safe > 0) {
          this.emitVoice(this.buf.slice(0, safe), false);
          this.buf = this.buf.slice(safe);
        }
      }
    }
    return out;
  }
  emitBody(text, final) {
    if (this.bodyStarted) return text;
    // Wait for the first non-space, then strip the separator exactly once.
    // Trimming each incoming chunk separately loses Markdown indentation.
    if (!text.trim()) {
      if (final) return this.voiceText.trim();
      this.buf += text;
      return "";
    }
    this.bodyStarted = true;
    this.voiceText = "";
    const chunk = this.buf + text;
    this.buf = "";
    return chunk.replace(/^[ \t]*(?:\r?\n)+/, "");
  }
}

export function isToolChunk(chunk) {
  return chunk?.blockType === "tool-call" || chunk?.type === "tool-call-delta" ||
    chunk?.block?.type === "tool-call" || chunk?.reason?.kind === "tool-calls";
}

// DSH assembles both the visible deltas and block-end's authoritative text.
// Keep both in sync, leaving reasoning, tool arguments and usage untouched.
async function* filterText(stream, { stripNotice = false, voice = null } = {}) {
  const tails = new Map();
  let track = null;
  let trackIndex = null;
  const step = voice?.beginStep?.() ?? null;
  const received = new Set();
  let completed = false, failed = false, toolStep = false;
  function transform(index, text, final = false) {
    let out = text;
    // Discard a trailing notice before deciding whether there is a visible
    // body. A notice alone must not suppress the voice-only chat fallback.
    if (stripNotice) {
      if (!tails.has(index)) tails.set(index, new InteractionTail());
      out = tails.get(index).push(out, final);
    }
    if (voice && (trackIndex === null || trackIndex === index)) {
      if (trackIndex === null) {
        trackIndex = index;
        track = new VoiceTrack(step ? (part, done) => step.onVoice(part, done) : null, stripNotice);
      }
      out = track.push(out, final);
    }
    return out;
  }
  function* flush(index) {
    const text = transform(index, "", true);
    tails.delete(index);
    if (text) {
      step?.onText(text);
      yield { type: "text-delta", index, text };
    }
  }
  try {
    for await (const chunk of stream) {
      toolStep ||= isToolChunk(chunk);
      if (chunk.type === "text-delta") {
        // Keep the block-only adapter fallback available after heartbeats.
        if (chunk.text === "") continue;
        received.add(chunk.index);
        const text = transform(chunk.index, chunk.text, false);
        if (text) {
          step?.onText(text);
          yield text === chunk.text ? chunk : { ...chunk, text };
        }
        continue;
      }
      if (chunk.type === "block-end" && chunk.block.type === "text") {
        let text = chunk.block.text;
        if (!received.has(chunk.index)) {
          // Some adapters only supply the completed block.
          text = transform(chunk.index, text, true);
          tails.delete(chunk.index);
          if (text) step?.onText(text);
        } else {
          yield* flush(chunk.index);
          if (stripNotice) text = new InteractionTail().push(text, true);
          if (voice && trackIndex === chunk.index) text = stripVoiceTag(text, stripNotice);
        }
        yield text === chunk.block.text ? chunk : { ...chunk, block: { ...chunk.block, text } };
        continue;
      }
      if (chunk.type === "finish") {
        failed ||= chunk.reason?.kind === "error" || chunk.reason?.kind === "aborted";
        const indices = new Set(tails.keys());
        if (trackIndex !== null) indices.add(trackIndex);
        for (const index of indices) yield* flush(index);
      }
      yield chunk;
    }
    const indices = new Set(tails.keys());
    if (trackIndex !== null) indices.add(trackIndex);
    for (const index of indices) yield* flush(index);
    // A normal EOF is stop in DSH. A throw or iterator.return never gets here.
    completed = !failed;
  } finally {
    step?.finish(completed, toolStep);
  }
}

export function phoneReply(turns, options, stream, voice = null) {
  if (options.purpose !== undefined || !Array.isArray(options.messages)) return stream;
  const turn = turns.get(options.sessionId);
  let stripNotice = false;
  if (turn?.isPurePhoneTurn) {
    // Only a notice following this exact input counts. Previous turns can
    // still contain notices in the model's conversation history.
    let notice = false, owned = false;
    for (let i = options.messages.length - 1; i >= 0; i--) {
      const { role, source } = options.messages[i];
      if (role !== "user") continue;
      if (isInteractionNotice(source)) notice = true;
      if (source && isHostContext(source)) continue;
      owned = source?.kind === "user" && source.rpcId === turn.requestId;
      stripNotice = notice && owned;
      break;
    }
    if (voice && !owned) voice = { stripOnly: true };
  }
  if (!stripNotice && !voice) return stream;
  return filterText(stream, { stripNotice, voice });
}
