// Only routing metadata is stored. DSH owns child execution and result content.
export class TaskLedger {
  constructor(table) {
    this.table = table;
    this.tail = Promise.resolve();
    this.rows = new Map(table.entries());
  }
  started(info, turn) {
    // A known child can resume after the initiating native turn is gone.
    if (turn?.isPurePhoneTurn || (!turn &&
      [...this.rows.values()].some(r => r.parent === info.parentSessionId && r.child === info.id)))
      return this.start(info);
  }
  save(id, values) {
    const row = { ...this.rows.get(id), ...values };
    this.rows.set(id, row);
    this.tail = this.tail.catch(() => {}).then(() => this.table.put(id, row));
    return this.tail;
  }
  start(info) {
    if (this.rows.has(info.runId)) return;
    return this.save(info.runId, {
      parent: info.parentSessionId,
      child: info.id,
      status: "running",
      delivered: false,
      hasOutput: false,
      at: Date.now(),
    });
  }
  end(info) {
    if (!this.rows.has(info.runId)) return;
    return this.save(info.runId, {
      status: info.stopReason,
      hasOutput: !!info.lastAssistantMessage?.some(
        (b) => b.type === "text" && b.text.trim(),
      ),
    });
  }
  delivered(sessionId, source, seq) {
    if (source?.kind !== "subagent-settled") return;
    const matching = [...this.rows].filter(([, r]) =>
      r.parent === sessionId && r.child === source.senderSessionId
    );
    if (matching.some(([, r]) => r.delivered && r.deliverySeq === seq)) return;
    const runs = matching.filter(([, r]) => !r.delivered);
    // Native settlement notices carry the child id, not the run id.
    if (runs.length === 1)
      return this.save(runs[0][0], { delivered: true, deliverySeq: seq });
  }
  knows(parent, child, seq) {
    return [...this.rows.values()].some((r) =>
      r.parent === parent && r.child === child && r.delivered && r.deliverySeq === seq &&
      r.status === "completed" && r.hasOutput
    );
  }
  list(parent) {
    return [...this.rows.entries()]
      .filter(([, r]) => r.parent === parent)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, 24)
      .map(([run, r]) => ({
        run,
        child: r.child,
        status: r.status,
        delivered: r.delivered,
      }));
  }
}
