// The record of every step, written before the step runs. It outlives the machine and is what a resumed agent is told.
export const Steps = {
  onStep(slot, epoch, m) {
    const s = m.s,
      sig = JSON.stringify(s.input?.command ?? s.input).slice(0, 2000);
    if (s.kind === "outside" && !this.get(`plain:${slot}`)) {
      // the same thing again, after a crash left its outcome unknown: an agent's own check can be wrong, so only the user can let it through
      const [u] = this.q(
        "select id, at from steps where thread=? and state='unknown' and tool=? and sig=? and coalesce(held,0)>=0 limit 1",
        s.thread,
        s.tool,
        sig,
      );
      if (u) {
        this.q("update steps set held=? where id=?", Date.now(), u.id);
        this.log("held a repeat", { slot, id: s.id });
        return {
          k: "hold",
          n: m.n,
          why: `T3 Cloud is holding this step. Exactly this was already started at ${new Date(u.at).toISOString().slice(11, 19)} UTC, just before the previous machine died, and nobody knows whether it took effect. Only the user can release it. Do not work around this or do the same thing another way. Finish everything that does not depend on it, then tell the user what is uncertain and what you found, and ask whether to run it again. When they answer, it will be allowed.`,
        };
      }
    }
    this.q(
      "insert or replace into steps(id, thread, slot, epoch, agent, tool, kind, input, sig, cwd, state, at) values(?,?,?,?,?,?,?,?,?,?,'running',?)",
      s.id,
      s.thread,
      slot,
      epoch,
      s.agent,
      s.tool,
      s.kind,
      JSON.stringify(s.input),
      sig,
      s.cwd ?? null,
      s.at,
    );
    return m.n ? { k: "ok", n: m.n } : null;
  },
  onStepDone(m) {
    this.q(
      "update steps set state=?, exit=coalesce(?, exit), out=case when ?='' then out else ? end, ended=? where id=? and state in('running','done','failed')",
      m.state,
      m.exit ?? null,
      m.out ?? "",
      m.out ?? "",
      m.at,
      m.id,
    );
  },
  onOut(m) {
    this.q("update steps set out=?, bytes=? where id=?", m.out, m.bytes, m.id);
  },
  /** A replaced machine that is still alive says how its last steps really ended. That can settle what the new one could not know. */
  onLate(slot, m) {
    for (const x of m.steps) {
      const [s] = this.q("select * from steps where id=? and state='unknown'", x.id);
      if (!s) continue;
      this.q(
        "update steps set state=?, exit=?, out=case when ?='' then out else ? end, late=? where id=?",
        x.state === "killed" ? "unknown" : x.state,
        x.exit,
        x.out,
        x.out,
        x.at,
        x.id,
      );
      this.log("old machine reported", { slot, id: x.id, state: x.state, exit: x.exit });
      const what =
        s.tool === "Bash"
          ? `the command \`${JSON.parse(s.input).command?.slice(0, 300)}\``
          : s.tool;
      this.slotSocket(slot)?.send(
        JSON.stringify({
          k: "late",
          step: x,
          text: `News from the machine that was replaced, about ${what} started at ${new Date(s.at).toISOString().slice(11, 19)} UTC: ${x.state === "killed" ? "it was stopped part-way" : `it ended with exit code ${x.exit}${x.exit === 0 ? ", so it DID take effect. Do not repeat it" : ""}`}.${x.out ? ` Its last output:\n${x.out.slice(-600)}` : ""}`,
        }),
      );
    }
  },
  /** Every step since the first message whose turn has not finished. */
  stepsToTell(slot) {
    const [f] = this.q("select min(at) t from inbox where slot=? and state<>'done'", slot);
    if (!f?.t) return [];
    return this.q("select * from steps where slot=? and at>=? order by at", slot, f.t - 1500).map(
      (s) => ({
        id: s.id,
        thread: s.thread,
        agent: s.agent,
        tool: s.tool,
        kind: s.kind,
        input: JSON.parse(s.input),
        cwd: s.cwd,
        state: s.state,
        at: s.at,
        ended: s.ended,
        exit: s.exit,
        out: s.out,
        lateAt: s.late,
      }),
    );
  },
};
