import type { RefereeBlocking, RefereePresent, RefereeQueuedJob } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { refereeOverview } from "./referee.ts";

const job = (position: number, blocking: RefereeBlocking): RefereeQueuedJob => ({
  id: `job-${position}`,
  kind: "gate",
  sessionLabel: "rucode",
  cwd: "/home/dev/rucode",
  position,
  blocking,
  reason: "waiting",
  enqueuedAt: "2026-12-03T10:22:08-06:00",
});

const present = (
  fields: Partial<RefereePresent> & { readonly held?: boolean } = {},
): RefereePresent => {
  const { held = true, ...rest } = fields;
  return {
    status: "present",
    mode: { name: "3", kind: "full", held, reason: "manual", admitJobs: true },
    memory: { budgetBytes: 0, freeBytes: 0 },
    runningCount: 0,
    runningGateCount: 0,
    running: [],
    queuedCount: 0,
    queue: [],
    ...rest,
  };
};

describe("refereeOverview", () => {
  it("is calm with no head, running label or suggestion when idle", () => {
    expect(refereeOverview(present())).toEqual({
      tone: "calm",
      head: null,
      runningLabelKind: null,
      suggestModeAuto: false,
    });
  });

  it("warns exactly when something is queued and takes the first entry as head", () => {
    const first = job(1, "gate-turn");
    const overview = refereeOverview(present({ queuedCount: 2, queue: [first, job(2, "memory")] }));
    expect(overview.tone).toBe("warning");
    expect(overview.head).toBe(first);
    expect(refereeOverview(present({ runningCount: 3, runningGateCount: 3 })).tone).toBe("calm");
  });

  it.each([
    [1, 1, "gates"],
    [3, 3, "gates"],
    [3, 2, "jobs"],
    [1, 0, "jobs"],
    [0, 0, null],
  ] as const)("labels %i running with %i gates as %s", (runningCount, runningGateCount, label) => {
    expect(refereeOverview(present({ runningCount, runningGateCount })).runningLabelKind).toBe(
      label,
    );
  });

  it.each([
    [true, "mode", true],
    [true, "memory", true],
    [false, "mode", false],
    [false, "memory", false],
    [true, "gate-turn", false],
    [true, "reconciling", false],
    [true, "cpuset", false],
    [true, "thermal", false],
    [true, "other", false],
  ] as const)("held %s, head blocking %s suggests auto: %s", (held, blocking, suggested) => {
    const status = present({ held, queuedCount: 1, queue: [job(1, blocking)] });
    expect(refereeOverview(status).suggestModeAuto).toBe(suggested);
  });

  it("judges the suggestion by the head job only", () => {
    const status = present({ queuedCount: 2, queue: [job(1, "gate-turn"), job(2, "mode")] });
    expect(refereeOverview(status).suggestModeAuto).toBe(false);
  });
});
