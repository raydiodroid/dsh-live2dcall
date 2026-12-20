import { isHostContext, isInteractionNotice } from "./dsh-adapter.mjs";

// The durable session log and a call's follow stream may advance at different
// speeds. Replay the same rules at each cursor. Keep no messages or media.
export class TurnTracker {
  inputs = new Map();
  current = new Map();

  expect(sessionId, id, epoch, owner) {
    this.inputs.set(sessionId + "\0" + id, { epoch, owner });
    if (this.inputs.size > 1024) this.inputs.delete(this.inputs.keys().next().value);
  }
  takeInput(sessionId, id, owner) {
    const key = sessionId + "\0" + id;
    const input = this.inputs.get(key);
    if (owner !== undefined && input?.owner !== owner) return;
    this.inputs.delete(key);
    return input;
  }
  discard(sessionId, id, owner) {
    return this.takeInput(sessionId, id, owner)?.epoch;
  }
  get(sessionId) {
    return this.current.get(sessionId);
  }
  reset(sessionId) {
    this.current.delete(sessionId);
  }
  observe(sessionId, { type, data, seq }) {
    if (type === "turn/start") {
      const turn = {
        number: data?.turn, inputs: 0, hadPhoneInput: false,
        isPurePhoneTurn: false, hasNotice: false,
      };
      this.current.set(sessionId, turn);
      return turn;
    }
    const turn = this.get(sessionId);
    if (type === "turn/end") this.reset(sessionId);
    if (!turn || type !== "user/message") return turn;
    const source = data.source;
    if (source && isHostContext(source)) {
      if (turn.isPurePhoneTurn && isInteractionNotice(source)) turn.hasNotice = true;
      return turn;
    }
    turn.inputs++;
    const input = source?.kind === "user" ? this.takeInput(sessionId, source.rpcId) : undefined;
    if (input) {
      turn.hadPhoneInput = true;
      turn.requestId = source.rpcId;
      turn.epoch = input.epoch;
      turn.owner = input.owner;
    }
    turn.isPurePhoneTurn = turn.inputs === 1 && turn.hadPhoneInput;
    turn.settlement = turn.inputs === 1 && source?.kind === "subagent-settled" && source.stopReason === "completed"
      ? { child: source.senderSessionId, seq } : undefined;
    return turn;
  }
}
