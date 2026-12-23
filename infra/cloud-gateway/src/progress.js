// What a waiting person sees, in plain words, on the same card T3 shows while it prepares a worktree.
// Steps, in order, only those that apply: machine, restore (bring back files), checkout (copy the repository), agent.
const AGENTS = {
  claudeAgent: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  replay: "the test agent",
};
export const Progress = {
  progress(slot) {
    if (!this.setups.has(slot)) this.setups.set(slot, this.get(`setup:${slot}`) ?? null);
    const p = this.setups.get(slot);
    return p?.phase === "done" && Date.now() - p.end > 4000 ? null : p;
  }, // a finished card left over from before a restart is not shown again
  keepProgress(slot, p) {
    this.setups.set(slot, p);
    if (p) this.set(`setup:${slot}`, p);
    else this.q("delete from kv where k=?", `setup:${slot}`);
    this.showProgress(slot);
  },
  /** Someone started waiting. `work`: an agent will take over afterwards; otherwise they only want to look at files or a terminal. */
  waitStart(slot, { work, copyRepo }) {
    const old = this.progress(slot);
    if (old?.phase === "running") {
      if (work && !old.work) {
        old.work = true;
        if (!old.stages.some((x) => x.id === "agent"))
          old.stages.push({ id: "agent", status: "pending", detail: null });
        this.keepProgress(slot, { ...old, seq: old.seq + 1 });
      }
      return;
    }
    const back = this.q("select 1 from copy where slot=? limit 1", slot).length > 0,
      now = Date.now(),
      repo = this.slotRepoName(slot);
    this.keepProgress(slot, {
      at: now,
      seq: 1,
      attempt: crypto.randomUUID(),
      phase: "running",
      work,
      stages: [
        { id: "machine", status: "running", detail: "Finding you a machine", at: now },
        ...(back ? [{ id: "restore", status: "pending", detail: null }] : []),
        ...(copyRepo && repo && !back ? [{ id: "checkout", status: "pending", detail: null }] : []),
        { id: "agent", status: "pending", detail: null },
      ],
    });
  },
  /** A head start's progress becomes the new thread's own, with the clock started now. */
  takeOver(slot) {
    const p = this.progress(slot);
    if (p?.phase === "running") {
      const now = Date.now();
      for (const s of p.stages) {
        if (s.status !== "pending") s.at = now;
        if (s.end) s.end = now;
      }
      this.keepProgress(slot, { ...p, at: now, seq: p.seq + 1, attempt: crypto.randomUUID() });
    }
  },
  slotRepoName(slot) {
    const r = this.q(
      "select p.repo, p.title from slots s join projects p on p.id=s.project where s.name=?",
      slot,
    )[0];
    return r?.repo ? (/[/:]([^/:]+\/[^/]+?)(?:\.git)?$/.exec(r.repo)?.[1] ?? r.title) : null;
  },
  step(slot, id, status, detail, percent) {
    const p = this.progress(slot);
    if (p?.phase !== "running") return;
    const s = p.stages.find((x) => x.id === id);
    if (!s || ["done", "failed"].includes(s.status)) return;
    const now = Date.now();
    s.status = status;
    if (detail !== undefined) s.detail = detail;
    s.percent = percent ?? null;
    s.at ??= now;
    if (status === "done" || status === "failed") {
      s.end = now;
      s.percent = null;
    }
    this.keepProgress(slot, { ...p, seq: p.seq + 1 });
  },
  /** Done, or failed with a reason. The card stays a moment, then makes way. */
  waitEnd(slot, error = null) {
    const p = this.progress(slot);
    if (p?.phase !== "running") return;
    const now = Date.now();
    for (const s of p.stages)
      if (s.status !== "done") {
        s.at ??= now;
        s.end = now;
        s.status = error ? (s.status === "running" ? "failed" : "skipped") : "done";
        s.percent = null;
      }
    this.keepProgress(slot, {
      ...p,
      seq: p.seq + 1,
      phase: error ? "failed" : "done",
      end: now,
      error,
    });
    if (!error)
      setTimeout(() => {
        if (this.progress(slot)?.attempt === p.attempt) this.keepProgress(slot, null);
      }, 2500);
  },
  agentName(slot) {
    const r = this.q("select row from threads where slot=? and row is not null limit 1", slot)[0];
    return AGENTS[r && JSON.parse(r.row).modelSelection?.instanceId] ?? "the agent";
  },
  snapshot(thread, slot, full) {
    const p = slot && this.progress(slot);
    if (!p) return null;
    const iso = (t) => (t ? new Date(t).toISOString() : null),
      stage = (s) => ({
        id: s.id,
        status: s.status,
        startedAt: iso(s.at),
        endedAt: iso(s.end),
        percent: s.percent ?? null,
        detail: s.detail?.slice(0, 200) ?? null,
        tail: [],
      });
    const now =
        p.stages.find((s) => s.status === "running") ??
        p.stages.findLast((s) => s.status === "done"),
      agent = p.stages.find((s) => s.id === "agent");
    // An app that has not heard of the machine steps gets the same words on steps it knows.
    const stages = full
      ? p.stages.map(stage)
      : [
          stage({
            ...(now.id === "agent" ? { ...p.stages[0], status: "done", end: now.at } : now),
            id: "checkout",
            at: p.at,
          }),
          stage(agent ?? { id: "agent", status: "pending" }),
        ];
    return {
      threadId: thread,
      phase: p.phase,
      startedAt: iso(p.at),
      endedAt: iso(p.end),
      branch: null,
      baseRef: null,
      worktreePath: null,
      setupScript: null,
      stages,
      error: p.error ?? null,
      sequence: p.seq,
      attemptId: p.attempt,
      ...(full ? { purpose: "machine" } : {}),
    };
  },
  showProgress(slot) {
    for (const { id } of this.q("select id from threads where slot=?", slot))
      for (const s of this.q("select ws, req, once from subs where thread=?", `setup:${id}`))
        this.chunk(s.ws, s.req, [this.snapshot(id, slot, !!s.once)]);
  },
  watchSetup(ws, req, p) {
    this.q(
      "insert or replace into subs(ws,req,thread,once) values(?,?,?,?)",
      ws,
      req,
      `setup:${p.threadId}`,
      p.includeMachine ? 1 : 0,
    );
    return this.chunk(ws, req, [
      this.snapshot(
        p.threadId,
        this.q("select slot from threads where id=?", p.threadId)[0]?.slot,
        !!p.includeMachine,
      ),
    ]);
  },
};
