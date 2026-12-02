import { ThreadId, type WorktreeSetupSnapshot, type WorktreeSetupStage } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { worktreeSetupCancellable } from "./worktreeSetup.ts";

const stage = (id: WorktreeSetupStage["id"], status: WorktreeSetupStage["status"]) =>
  ({
    id,
    status,
    startedAt: null,
    endedAt: null,
    percent: null,
    detail: null,
    tail: [],
  }) satisfies WorktreeSetupStage;

const snapshot = (
  phase: WorktreeSetupSnapshot["phase"],
  agent: WorktreeSetupStage["status"],
): WorktreeSetupSnapshot => ({
  threadId: ThreadId.make("thread-1"),
  phase,
  startedAt: "2026-10-26T12:00:00.000Z",
  endedAt: null,
  branch: null,
  baseRef: null,
  worktreePath: null,
  setupScript: null,
  stages: [stage("setup-script", "running"), stage("agent", agent)],
  error: null,
  sequence: 0,
});

describe("worktreeSetupCancellable", () => {
  it("allows cancelling only while the agent stage is pending", () => {
    expect(worktreeSetupCancellable(snapshot("running", "pending"))).toBe(true);
    expect(worktreeSetupCancellable(snapshot("running", "running"))).toBe(false);
    // The setup script can keep running after the agent has been handed the worktree.
    expect(worktreeSetupCancellable(snapshot("running", "done"))).toBe(false);
  });
});
