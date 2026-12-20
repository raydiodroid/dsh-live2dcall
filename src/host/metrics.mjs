// One monotonic clock and one map per call. IDs only join events in memory.
// Log a fixed schema once, even if follow ends before the client asks for PCM.
const MAX_PENDING = 32;
const IDLE_MS = 120_000;
const elapsed = (from, to) => from == null || to == null ? null : Math.max(0, Math.round(to - from));
const modeOf = value => ["brief", "full"].includes(value) ? value : null;
function classification(parts, field) {
  const values = new Set(parts.map(part => part[field]).filter(Boolean));
  return values.size > 1 ? "mixed" : values.values().next().value ?? null;
}

export class CallMetrics {
  #pending = new Map();

  constructor(media, report, limit, now = () => performance.now()) {
    this.limit = limit;
    this.media = media;
    this.report = report;
    this.now = now;
  }
  #find(id, epoch) {
    const row = this.#pending.get(id);
    if (row?.epoch === epoch) return row;
  }
  begin(id, epoch, input, at = this.now()) {
    if (this.#find(id, epoch)) return;
    if (this.#pending.has(id)) this.stop(id, this.#pending.get(id).epoch, "interrupted");
    if (this.#pending.size >= MAX_PENDING)
      this.#finish(this.#pending.values().next().value, "evicted");
    this.#pending.set(id, { id, epoch, input, at, touched: at, audio: new Map() });
  }
  mark(id, epoch, stage, mode) {
    const row = this.#find(id, epoch);
    if (!row || row[stage] != null) return;
    if (stage === "prompt") row.mode = modeOf(mode);
    row[stage] = row.touched = this.now();
  }
  admitted(id) {
    const row = this.#pending.get(id);
    if (row?.prompt != null) this.mark(id, row.epoch, "entered");
  }
  sentence(id, epoch, sentenceId, attempt, chars, mode, source) {
    const row = this.#find(id, epoch);
    if (!row) return;
    row.touched = this.now();
    row.queued ??= row.touched;
    if (row.audio.size >= this.limit) return this.#finish(row, "evicted");
    row.audio.set(sentenceId, {
      attempt, at: row.touched, result: this.media ? undefined : "text",
      chars: Number.isSafeInteger(chars) && chars > 0 ? chars : 0,
      mode: modeOf(mode), bytes: 0,
      source: ["summary", "body", "stream", "record", "notice"].includes(source) ? source : null,
    });
  }
  // Only the first fetch for each sentence owns its timings. An old reader
  // completing after a drop, timeout or hangup cannot settle another request.
  tts(id, epoch, sentenceId, sampleRate) {
    const row = this.#find(id, epoch);
    const part = row?.audio.get(sentenceId);
    if (!part || part.result || part.start != null) return;
    if (Number.isFinite(sampleRate) && sampleRate > 0) part.sampleRate = sampleRate;
    part.start = row.touched = this.now();
    return {
      byte: length => {
        if (part.result || row.audio.get(sentenceId) !== part) return;
        if (part.byte == null) part.byte = row.touched = this.now();
        if (Number.isSafeInteger(length) && length > 0) part.bytes += length;
      },
      end: result => {
        if (part.result || row.audio.get(sentenceId) !== part) return;
        part.result = result ?? (part.byte == null ? "no_audio" : "audio");
        row.touched = this.now();
        this.#settle(row);
      },
    };
  }
  drop(attempt) {
    for (const row of this.#pending.values()) {
      for (const [id, part] of row.audio) {
        if (part.attempt !== attempt) continue;
        row.audio.delete(id);
        row.drop = row.touched = this.now();
      }
      this.#settle(row);
    }
  }
  generated(id, epoch, completed) {
    const row = this.#find(id, epoch);
    if (!row) return;
    row.generated = row.touched = this.now();
    if (!completed) this.#finish(row, "interrupted");
    else this.#settle(row);
  }
  #settle(row) {
    if (row.generated == null) return;
    const parts = [...row.audio.values()];
    if (parts.some(p => !p.result)) return;
    const audio = parts.some(p => p.result === "audio");
    const result = !this.media ? "text"
      : audio ? (parts.every(p => p.result === "audio") ? "audio" : "partial")
      : parts.find(p => p.result !== "no_audio")?.result ?? (row.drop != null ? "dropped" : "no_audio");
    this.#finish(row, result);
  }
  stop(id, epoch, result) {
    const row = this.#find(id, epoch);
    if (row) this.#finish(row, result);
  }
  interrupt(keepId, nextEpoch) {
    const now = this.now();
    for (const row of this.#pending.values()) {
      if (keepId !== undefined && row.id === keepId) {
        if (nextEpoch !== undefined) row.epoch = nextEpoch;
        continue;
      }
      row.barge = now;
      this.#finish(row, "interrupted");
    }
  }
  expire() {
    const now = this.now();
    for (const row of this.#pending.values())
      if (now - row.touched >= IDLE_MS) this.#finish(row, "expired");
  }
  close() {
    for (const row of this.#pending.values()) this.#finish(row, "closed");
  }
  #finish(row, result) {
    if (this.#pending.get(row.id) !== row) return;
    this.#pending.delete(row.id);
    const parts = [...row.audio.values()];
    const first = parts.filter(p => p.byte != null).sort((a, b) => a.byte - b.byte)[0]
      ?? parts.find(p => p.start != null);
    const output = [row.voice, row.text].filter(Number.isFinite);
    try {
      this.report({
        input: row.input, result,
        speechMode: classification(parts, "mode") ?? row.mode ?? null,
        speechSource: classification(parts, "source"),
        speechSegments: parts.length,
        speechChars: parts.reduce((n, p) => n + p.chars, 0),
        audioSegments: parts.filter(p => p.result === "audio").length,
        // PCM16 mono. Sum bytes before rounding so odd transport chunks
        // and short fragments do not accumulate duration errors.
        pcmMs: Math.round(parts.reduce((ms, p) =>
          ms + (p.sampleRate ? Math.floor(p.bytes / 2) * 1000 / p.sampleRate : 0), 0)),
        asrMs: elapsed(row.at, row.asr),
        promptMs: elapsed(row.at, row.prompt),
        queueMs: elapsed(row.prompt, row.entered),
        llmWaitMs: elapsed(row.prompt, output.length ? Math.min(...output) : null),
        firstVoiceMs: elapsed(row.prompt, row.voice),
        firstTextMs: elapsed(row.prompt, row.text),
        sentenceMs: elapsed(row.prompt, row.queued),
        generatedMs: elapsed(row.prompt, row.generated),
        ttsStartMs: elapsed(row.at, first?.start),
        ttsQueueMs: elapsed(first?.at, first?.start),
        ttsTtfbMs: elapsed(first?.start, first?.byte),
        ttfaMs: elapsed(row.at, first?.byte),
        bargeMs: elapsed(row.at, row.barge),
        dropMs: elapsed(row.at, row.drop),
        totalMs: elapsed(row.at, this.now()),
      });
    } catch {
      // Diagnostics must never interrupt delivery or cleanup.
    }
  }
}
