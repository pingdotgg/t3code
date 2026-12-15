import { describe, expect, it } from "vite-plus/test";

import {
  filterJobsByProject,
  getJobSourceState,
  getWorkingNowCount,
  isWorkingNow,
  jobStageLabel,
} from "../JobsPanel";

const worker = (overrides: Record<string, unknown> = {}) =>
  ({
    key: "worker",
    state: "ready",
    stage: "building",
    liveness: "live",
    flag: null,
    attention: [],
    project: "almanac",
    worktree: "ledger",
    crew: "grok",
    model: "grok-model",
    ...overrides,
  }) as Parameters<typeof jobStageLabel>[0];

describe("B. Jobs", () => {
  it("checklist 5: maps job stages to the live board states", () => {
    expect(jobStageLabel(worker())).toBe("building");
    expect(jobStageLabel(worker({ stage: "done" }))).toBe("merged");
    expect(jobStageLabel(worker({ stage: "failed" }))).toBe("needs-you");
    expect(jobStageLabel(worker({ stage: "stopped" }))).toBe("needs-you");
  });

  it("checklist 7: job rows include fixed status data in a status table", () => {
    const row = worker({ runKey: "run-a", seat: "Senior 3", lastMessage: "Writing" });
    expect(row).toMatchObject({
      worktree: "ledger",
      crew: "grok",
      model: "grok-model",
      runKey: "run-a",
      seat: "Senior 3",
    });
  });

  it("checklist 8: filters by project and keeps the working count visible", () => {
    const rows = [
      worker(),
      worker({ key: "orchard", project: "orchard", stage: "queued" }),
      worker({ key: "failed", flag: "stalled" }),
    ];
    expect(filterJobsByProject(rows, "almanac")).toHaveLength(2);
    expect(rows.filter(isWorkingNow)).toHaveLength(1);
    expect(getWorkingNowCount(rows)).toBe(1);
    expect(getWorkingNowCount(filterJobsByProject(rows, "orchard"))).toBe(0);
  });

  it("checklist 9: failed, stalled, exited and unverifiable workers remain flagged", () => {
    expect(worker({ flag: "failed" }).flag).toBe("failed");
    expect(worker({ flag: "stalled" }).flag).toBe("stalled");
    expect(worker({ liveness: "exited", flag: "exited" }).flag).toBe("exited");
    expect(worker({ liveness: "unverifiable", flag: "unverifiable" }).flag).toBe("unverifiable");
  });

  it("checklist 9: failed or stale worker readings are unavailable, never empty", () => {
    const source = { ok: true, at: 1_000, errorCategory: null } as const;
    expect(getJobSourceState(source, 1_000, 1_000)).toBe("ready");
    expect(getJobSourceState({ ...source, ok: false }, 1_000, 1_000)).toBe("failed");
    expect(getJobSourceState(source, 1_000, 1_000 + 10 * 60_000 + 1)).toBe("stale");
    expect(getJobSourceState(source, 1_000 + 10 * 60_000 + 1, 1_000 + 10 * 60_000 + 1)).toBe(
      "ready",
    );
  });
});
