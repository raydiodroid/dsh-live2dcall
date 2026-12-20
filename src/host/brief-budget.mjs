export const DEFAULT_BRIEF_CHARS = 80;
const MAX_SENTENCES = 2;

// One budget per user turn, shared by the live model hook and ordered replay.
// Each attempt owns just its own counters so a revoked attempt cannot undo
// speech that belongs to a different, already committed model step.
export class BriefBudget {
  chars = 0;
  sentences = 0;

  attempt(maxChars = DEFAULT_BRIEF_CHARS) {
    const turn = this;
    maxChars = Math.floor(maxChars);
    let chars = 0, sentences = 0, atStart = true;
    return {
      get left() { return Math.max(0, maxChars - turn.chars); },
      get done() { return this.left === 0 || (atStart && turn.sentences >= MAX_SENTENCES); },
      get nextSentence() { return atStart && turn.sentences > 0; },
      spend(length, ends) {
        chars += length;
        turn.chars += length;
        if (atStart) {
          sentences++;
          turn.sentences++;
        }
        atStart = ends;
      },
      revoke() {
        turn.chars -= chars;
        turn.sentences -= sentences;
        chars = sentences = 0;
        atStart = true;
      },
    };
  }
}
