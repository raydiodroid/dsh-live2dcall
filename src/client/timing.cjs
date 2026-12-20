"use strict";

// Client clock only. None of these timestamps indicate when a human heard
// the audio. Native timing needs explicit acceptance or an output callback.
const ms = (from, to) => from == null || to == null ? null : Math.max(0, Math.round(to - from));
function report(value) {
  try { globalThis.console?.debug?.("dsh-live2dcall: timing", value); } catch {}
}

function bargeTiming(onset, confirmedAt) {
  if (!onset) return;
  report({
    result: "barge",
    duckMs: ms(onset.at, onset.duck),
    confirmMs: ms(onset.at, confirmedAt),
    stopMs: ms(onset.at, performance.now()),
  });
}

function playbackTiming(turn, active, display) {
  let pcmAt, played = false;
  function complete(result) {
    if (played || !turn || !active()) return;
    played = true;
    const now = performance.now();
    const origin = turn.voicedAt ?? turn.endedAt ?? turn.sentAt;
    const firstAudioMs = result === "play" ? ms(origin, now) : null;
    report({
      result, firstAudioMs,
      silenceMs: ms(turn.voicedAt, turn.endedAt),
      preparationMs: ms(turn.endedAt, turn.sentAt),
      submitToPcmMs: ms(turn.sentAt, pcmAt),
      pcmToPlayMs: result === "play" ? ms(pcmAt, now) : null,
    });
    if (firstAudioMs != null) display(firstAudioMs);
  }
  return {
    firstPcm() { pcmAt ??= performance.now(); },
    firstPlay() { complete("play"); },
    empty() { complete("no_audio"); },
    unconfirmed() { complete("play_unconfirmed"); },
    failed() { complete("play_error"); },
  };
}

module.exports = { bargeTiming, playbackTiming };
