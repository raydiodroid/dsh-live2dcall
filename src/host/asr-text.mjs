import { PhoneError } from "./error.mjs";

const MAX_PROMPT_CHARS = 1000;
const MAX_HOTWORDS = 100;
const MAX_GLOSSARY_ENTRIES = 200;
const MAX_TERM_CHARS = 80;
const CONTROL_RE = /[\u0000-\u001f\u007f]/u;
const ASCII_WORD_START = /^[A-Za-z0-9_]/;
const ASCII_WORD_END = /[A-Za-z0-9_]$/;

function check(ok, message) {
  if (!ok) throw new PhoneError(422, message);
}

function cleanText(value, max, label) {
  check(typeof value === "string" && !CONTROL_RE.test(value), label + " 格式无效");
  const trimmed = value.trim();
  check(trimmed.length <= max, label + " 超出长度限制");
  return trimmed;
}

export function resolveAsrEnhancements(settings, workspaceId, connection) {
  const globalAsr = settings?.asr && typeof settings.asr === "object" && !Array.isArray(settings.asr)
    ? settings.asr : {};
  const scoped = globalAsr.workspaces && typeof globalAsr.workspaces === "object" &&
    !Array.isArray(globalAsr.workspaces) && globalAsr.workspaces[workspaceId] &&
    typeof globalAsr.workspaces[workspaceId] === "object" && !Array.isArray(globalAsr.workspaces[workspaceId])
    ? globalAsr.workspaces[workspaceId] : {};

  const layers = [connection, globalAsr, scoped].filter(Boolean);
  const prompts = [];
  const hotwordSet = new Set();
  const glossary = {};

  for (const layer of layers) {
    if (layer.prompt !== undefined && layer.prompt !== "") {
      const p = cleanText(layer.prompt, MAX_PROMPT_CHARS, "asr.prompt");
      if (p) prompts.push(p);
    }
    if (layer.hotwords !== undefined) {
      check(Array.isArray(layer.hotwords) && layer.hotwords.length <= MAX_HOTWORDS, "asr.hotwords 格式无效");
      for (const word of layer.hotwords) {
        const cleaned = cleanText(word, MAX_TERM_CHARS, "asr.hotwords");
        if (cleaned) hotwordSet.add(cleaned);
      }
    }
    if (layer.glossary !== undefined) {
      check(
        layer.glossary && typeof layer.glossary === "object" && !Array.isArray(layer.glossary),
        "asr.glossary 格式无效",
      );
      for (const [from, to] of Object.entries(layer.glossary)) {
        const key = cleanText(from, MAX_TERM_CHARS, "asr.glossary");
        const val = cleanText(to, MAX_TERM_CHARS, "asr.glossary");
        check(key.length > 0 && val.length > 0, "asr.glossary 键值不能为空");
        glossary[key] = val;
      }
      check(Object.keys(glossary).length <= MAX_GLOSSARY_ENTRIES, "asr.glossary 条目过多");
    }
  }

  const hotwords = [...hotwordSet];
  let prompt = prompts.join(" ");
  if (hotwords.length) {
    const joined = hotwords.join(", ");
    prompt = prompt ? prompt + " " + joined : joined;
  }
  if (prompt.length > MAX_PROMPT_CHARS) prompt = prompt.slice(0, MAX_PROMPT_CHARS).trim();

  return {
    prompt,
    glossary: Object.keys(glossary).length ? Object.freeze(glossary) : null,
  };
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function compileGlossary(glossary) {
  if (!glossary || typeof glossary !== "object") return null;
  const entries = Object.entries(glossary)
    .filter(([from, to]) => typeof from === "string" && from.length > 0 && typeof to === "string")
    .sort((a, b) => b[0].length - a[0].length);
  if (!entries.length) return null;

  const lookup = new Map();
  const patterns = [];
  for (const [from, to] of entries) {
    const key = from.toLowerCase();
    if (lookup.has(key)) continue;
    lookup.set(key, to);
    const escaped = escapeRegExp(from);
    const left = ASCII_WORD_START.test(from) ? "(?<![A-Za-z0-9_])" : "";
    const right = ASCII_WORD_END.test(from) ? "(?![A-Za-z0-9_])" : "";
    patterns.push(left + escaped + right);
  }
  const re = new RegExp(patterns.join("|"), "giu");
  return text => {
    if (typeof text !== "string" || !text) return text;
    return text.replace(re, match => lookup.get(match.toLowerCase()) ?? match);
  };
}

export function applyAsrGlossary(text, glossary) {
  const apply = typeof glossary === "function" ? glossary : compileGlossary(glossary);
  return apply ? apply(text) : text;
}
