// Shared by the Host and the browser client. No platform APIs.
const EVENT_SENTENCE = "sentence";
const EVENT_DROP = "drop";
const EVENT_DECISION = "decision";
const EVENT_AVATAR_CMD = "avatar_cmd";
const EVENT_TURN_END = "turn_end";
const CALL_EVENT_TYPES = Object.freeze([
  EVENT_SENTENCE,
  EVENT_DROP,
  EVENT_DECISION,
  EVENT_AVATAR_CMD,
  EVENT_TURN_END,
]);

const SPEECH_KINDS = Object.freeze(["reply", "result", "decision", "heartbeat"]);
const HEARTBEAT_INTERVAL_MS = 12_000;
const PROGRESS_MIN_INTERVAL_MS = 8_000;
const SPEAKING_HANGOVER_MS = 800;
const DUCK_GAIN = 0.15;
const BACKCHANNEL_WINDOW_MS = 2_500;

const PUNCT_RE = /[\s，。！？,.!?、…~·\-—]+/gu;
const BACKCHANNEL_TRAILING_RE = /^(?:嗯+|哦+|噢+|喔+|啊+|呃+|额+|呵+|uh+h?u?h?|mm+|mhm+|hm+)$/u;
const BACKCHANNEL_PLAYING_RE = /^(?:嗯+|哦+|噢+|喔+|啊+|呃+|额+|对+|对呀|对的|好|好的|好呀|行|行吧|可以|懂了|明白|收到|知道了|ok|okay|yeah|yep|yes|uh+h?u?h?|mm+|mhm+|hm+)$/u;
const ASSISTANT_QUESTION_RE = /(?:[?？]|(?:吗|呢|好吗|行吗|可以吗|要不要|是否|需要吗|行不行|好不好)[。！~]?)\s*$/u;

function speechKind(event) {
  if (event && SPEECH_KINDS.includes(event.kind)) return event.kind;
  const attempt = String(event?.attempt || "");
  if (attempt.startsWith("heartbeat-")) return "heartbeat";
  if (attempt.startsWith("result-")) return "result";
  if (attempt.startsWith("decision-")) return "decision";
  return "reply";
}

function isAssistantQuestion(text) {
  return typeof text === "string" && ASSISTANT_QUESTION_RE.test(text.trim());
}

function isBackchannel(text, mode) {
  if (mode !== "playing" && mode !== "trailing") return false;
  if (typeof text !== "string") return false;
  const clean = text.trim().replace(PUNCT_RE, "").toLowerCase();
  if (!clean || clean.length > 10) return false;
  return mode === "playing"
    ? BACKCHANNEL_PLAYING_RE.test(clean)
    : BACKCHANNEL_TRAILING_RE.test(clean);
}

export {
  EVENT_SENTENCE,
  EVENT_DROP,
  EVENT_DECISION,
  EVENT_AVATAR_CMD,
  EVENT_TURN_END,
  CALL_EVENT_TYPES,
  SPEECH_KINDS,
  HEARTBEAT_INTERVAL_MS,
  PROGRESS_MIN_INTERVAL_MS,
  SPEAKING_HANGOVER_MS,
  DUCK_GAIN,
  BACKCHANNEL_WINDOW_MS,
  speechKind,
  isAssistantQuestion,
  isBackchannel,
};
