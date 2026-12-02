import { ThreadId, type WorktreeSetupSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { resolveWorktreeSetupSnapshot } from "./worktreeSetupState.ts";

function snapshot(threadId: ThreadId, sequence: number): WorktreeSetupSnapshot {
  return {
    threadId,
    sequence,
    branch: "feat/test",
    baseRef: "main",
    worktreePath: "/tmp/wt",
    phase: "running",
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: null,
    error: null,
    setupScript: null,
    stages: [],
  };
}

describe("resolveWorktreeSetupSnapshot", () => {
  it("keeps the newer held snapshot when an older sequence replays", () => {
    const id = ThreadId.make("thread-1");
    const held = snapshot(id, 4);
    expect(resolveWorktreeSetupSnapshot(id, snapshot(id, 2), held)).toBe(held);
    expect(resolveWorktreeSetupSnapshot(id, null, held)).toBe(held);
  });

  it("accepts a newer snapshot for the same thread and ignores other threads", () => {
    const id1 = ThreadId.make("thread-1");
    const id2 = ThreadId.make("thread-2");
    const held = snapshot(id1, 4);
    const newer = snapshot(id1, 5);
    expect(resolveWorktreeSetupSnapshot(id1, newer, held)).toBe(newer);
    expect(resolveWorktreeSetupSnapshot(id2, snapshot(id1, 6), held)).toBeNull();
  });
});
