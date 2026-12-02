import { ThreadId, type WorktreeSetupSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { resolveWorktreeSetupSnapshot, worktreeSetupCardMode } from "./worktreeSetupState.ts";

const hold = (value: WorktreeSetupSnapshot) => ({ snapshot: value, released: false });

function snapshot(
  threadId: ThreadId,
  sequence: number,
  phase: WorktreeSetupSnapshot["phase"] = "running",
): WorktreeSetupSnapshot {
  return {
    threadId,
    sequence,
    branch: "feat/test",
    baseRef: "main",
    worktreePath: "/tmp/wt",
    phase,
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
    const held = hold(snapshot(id, 4));
    expect(resolveWorktreeSetupSnapshot(id, snapshot(id, 2), held)).toBe(held);
    expect(resolveWorktreeSetupSnapshot(id, null, held)?.snapshot).toBe(held.snapshot);
  });

  it("accepts a newer snapshot for the same thread and ignores other threads", () => {
    const id1 = ThreadId.make("thread-1");
    const id2 = ThreadId.make("thread-2");
    const held = hold(snapshot(id1, 4));
    const newer = snapshot(id1, 5);
    expect(resolveWorktreeSetupSnapshot(id1, newer, held)?.snapshot).toBe(newer);
    expect(resolveWorktreeSetupSnapshot(id2, snapshot(id1, 6), held)).toBeNull();
  });

  it("lets a retry replace a failure the tracker dropped after its sequence reset", () => {
    const id = ThreadId.make("thread-1");
    const failed = snapshot(id, 9, "failed");
    const retry = snapshot(id, 0, "running");
    const dropped = resolveWorktreeSetupSnapshot(id, null, hold(failed));
    expect(dropped?.snapshot).toBe(failed);
    expect(resolveWorktreeSetupSnapshot(id, retry, dropped)?.snapshot).toBe(retry);
  });

  it("keeps handed-off running setup in view when no Working fold carries its chip", () => {
    const id = ThreadId.make("thread-1");
    const running = snapshot(id, 1, "running");
    expect(worktreeSetupCardMode(running, true, true)).toBeNull();
    expect(worktreeSetupCardMode(running, true, false)).toBe("card");
    expect(worktreeSetupCardMode({ ...running, phase: "done" }, true, false)).toBeNull();
  });
});
