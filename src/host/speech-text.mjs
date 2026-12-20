// Speech-only preprocessing. Never change the Markdown stored by DSH.
const protocols = ["http://", "https://", "file://"];
const urlEnd = /[\s，。！？；、）】”’<>\x60]/u;
const maxLabel = 1024;

// Replace a link before its question mark, colon or length can trigger a
// split. Targets are discarded as they arrive, including across deltas.
export class SpeechMarkup {
  pending = "";
  target = null;
  fenced = false;
  push(delta, final) {
    const text = this.pending + delta;
    this.pending = "";
    let out = "", i = 0;
    while (i < text.length) {
      if (this.target) {
        const c = text[i];
        if (c === "(") this.target.depth++;
        if (c === ")" && !this.target.depth) {
          if (this.target.link) i++;
          this.target = null;
          continue;
        }
        if (c === ")") this.target.depth--;
        if (this.target.link ? c === "\n" : urlEnd.test(c)) {
          this.target = null;
          continue;
        }
        i++;
        continue;
      }
      if (text[i] === "`") {
        if (!final && /^`{1,2}$/.test(text.slice(i, i + 3))) break;
        if (text.startsWith("```", i)) {
          this.fenced = !this.fenced;
          out += "```";
          i += 3;
          continue;
        }
        if (!this.fenced) {
          const prefix = text.slice(i + 1, i + maxLabel + 1);
          const end = prefix.search(/[`\n]/u);
          if (end === -1 && !final && prefix.length < maxLabel) break;
          if (end >= 0 && prefix[end] === "`") {
            const code = prefix.slice(0, end);
            out += /[;?=]|:\/\//u.test(code) ? "代码" : code;
            i += end + 2;
            continue;
          }
        }
      }
      if (this.fenced) { i++; continue; }
      if (text[i] === "[") {
        const prefix = text.slice(i + 1, i + maxLabel + 1);
        const close = prefix.search(/[\]\n]/u);
        if (!final && prefix.length < maxLabel && (close < 0 || close === prefix.length - 1)) break;
        if (close >= 0 && prefix[close] === "]" && text[i + close + 2] === "(") {
          const label = prefix.slice(0, close);
          out += /(?:https?|file):\/\//iu.test(label) ? "链接" : label || "链接";
          this.target = { link: true, depth: 0 };
          i += close + 3;
          continue;
        }
      }
      if (/[hf]/i.test(text[i])) {
        const head = text.slice(i, i + 8).toLowerCase();
        const protocol = protocols.find(p => head.startsWith(p));
        if (protocol) {
          this.target = { link: false, depth: 0 };
          out += "链接";
          i += protocol.length;
          continue;
        }
        if (!final && protocols.some(p => p.startsWith(head))) break;
      }
      out += text[i++];
    }
    this.pending = text.slice(i);
    return out;
  }
}

// Never split a UTF-16 pair. Preserve the original offsets for transcript
// recovery, even if a spoken boundary needs to move farther back.
export function safeCut(text, at) {
  return at > 0 && at < text.length && /[\uD800-\uDBFF]/.test(text[at - 1]) &&
    /[\uDC00-\uDFFF]/.test(text[at]) ? at - 1 : at;
}

// A number touching a character ceiling must fit in full. If the entire
// token is longer than one buffer, only full mode may force its subdivision.
export function spokenCut(text, at, forced = false) {
  if (at >= text.length) return text.length;
  at = safeCut(text, at);
  if (/[“‘「『（(【]/u.test(text[at - 1])) at--;
  const window = text.slice(0, at + 2);
  for (const m of window.matchAll(/[vV]?[+-]?\d+(?:[.,:/-]\d+)*[%％]?/gu)) {
    if (m.index < at && m.index + m[0].length > at)
      return m.index || (forced ? at : 0);
  }
  return at;
}

export const terminalRe = /[。！？!?；;.…][”’"'）)」』】]*$/u;
const sentenceMark = /[。！？!?；;\n]|[.](?=[\s”’"'）)」』】])|…{2}/u;
const finalMark = /[。！？!?；;\n]|[.](?=[\s”’"'）)」』】]|$)|…{2}/u;
const pairs = { "“": "”", "‘": "’", "「": "」", "『": "』", "（": "）", "(": ")", "【": "】", '"': '"', "'": "'" };

// Carry matched delimiters across a comma or length split. Never attach a
// stray closer or the following sentence's opening quote to the last one.
export function expectedClosers(text, previous = "") {
  let stack = previous;
  for (const m of text.matchAll(/[“”‘’「」『』（）()【】"']/gu)) {
    const c = m[0];
    if (c === "'" && /[a-z]/iu.test(text[m.index - 1] ?? "") && /[a-z]/iu.test(text[m.index + 1] ?? "")) continue;
    if (stack[0] === c) stack = stack.slice(1);
    else if (pairs[c] && stack.length < 16) stack = pairs[c] + stack;
  }
  return stack;
}

export function sentenceCut(pending, first, final, left, closers) {
  // When the whole remaining brief response would fit in one request,
  // avoid forcing a 58 + 2 split just before the character limit.
  const max = first ? (left <= 80 ? Math.max(58, left) : 58) : 110;
  const head = pending.slice(0, max + 2);
  const end = (final && head.length === pending.length ? finalMark : sentenceMark).exec(head);
  // Choose the first useful pause in order of arrival. An earlier "好的，"
  // must not mask a later pause, or change the result with SSE chunk size.
  if (first) {
    for (const p of head.matchAll(/[，,：:]/gu)) {
      const i = p.index;
      if (i >= max || (end && i > end.index)) break;
      if (i < 18) continue;
      if (head[i - 1] === '"' && head[i] === ":") continue;
      if (/\d/u.test(head[i - 1]) && (/\d/u.test(head[i + 1]) || (!final && i + 1 === head.length))) continue;
      return i + 1;
    }
  }
  if (end && end.index < max) {
    let cut = end.index + end[0].length;
    if (end[0] === "\n") return cut;
    const tail = pending.slice(cut, 110);
    const repeated = /^[。！？!?；;…]+/u.exec(tail)?.[0].length ?? 0;
    cut += repeated;
    const expected = expectedClosers(head.slice(0, end.index), closers);
    let i = 0;
    while (i < expected.length && tail[repeated + i] === expected[i]) i++;
    if (!final && i < expected.length && cut + i === pending.length) return 0;
    return cut + i;
  }
  if (pending.length >= max + 2 || (final && pending.length > max)) {
    const cut = spokenCut(pending, max, true);
    if (cut < max) return cut;
    // Keep some context with a trailing symbol instead of orphaning it.
    if (!/[\p{L}\p{N}]/u.test(head.slice(max))) return spokenCut(pending, max - 4, true);
    return cut;
  }
  return final ? pending.length : 0;
}
