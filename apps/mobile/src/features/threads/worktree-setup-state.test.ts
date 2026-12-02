import { ThreadId, type WorktreeSetupSnapshot } from "@t3tools/contracts";
import { resolveVisibleWorktreeSetup } from "@t3tools/client-runtime/worktree-setup";
import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import { resolveWorktreeSetupSnapshot } from "./worktree-setup-state";

const threadId = ThreadId.make("setup-thread");
const running: WorktreeSetupSnapshot = {
  threadId,
  sequence: 1,
  phase: "running",
  startedAt: "2026-09-17T00:00:00.000Z",
  endedAt: null,
  branch: "feature",
  baseRef: "main",
  worktreePath: null,
  setupScript: null,
  stages: [],
  error: null,
};

describe("mobile worktree setup handoff", () => {
  it("keeps the setup identity after its card retires so the working header can take over", () => {
    const done = { ...running, phase: "done" as const, sequence: 2 };
    const held = resolveWorktreeSetupSnapshot(threadId, done, running);
    expect(held).toBe(done);
    expect(
      resolveVisibleWorktreeSetup({
        live: held,
        recorded: null,
        runs: [],
        followUpSent: false,
      }),
    ).toBe(done);
    expect(
      resolveVisibleWorktreeSetup({
        live: held,
        recorded: null,
        runs: [{ startedAt: DateTime.makeUnsafe(running.startedAt) }],
        followUpSent: false,
      }),
    ).toBeNull();
    const afterFirstMessageEdit = {
      live: held,
      recorded: null,
      followUpSent: false,
      runs: [{ startedAt: DateTime.makeUnsafe(running.startedAt) }, { startedAt: null }],
    };
    expect(resolveVisibleWorktreeSetup(afterFirstMessageEdit)).toBeNull();
    expect(resolveWorktreeSetupSnapshot(threadId, undefined, held)).toBe(done);
  });

  it.each(["failed", "cancelled"] as const)(
    "retains %s details after the stream closes",
    (phase) => {
      const settled = { ...running, phase, sequence: 3 };
      const held = resolveWorktreeSetupSnapshot(threadId, settled, running);
      expect(resolveWorktreeSetupSnapshot(threadId, null, held)).toBe(settled);
      expect(resolveWorktreeSetupSnapshot(threadId, running, held)).toBe(settled);
      expect(
        resolveVisibleWorktreeSetup({
          live: held,
          recorded: null,
          runs: [],
          followUpSent: false,
        }),
      ).toBe(settled);
      expect(
        resolveVisibleWorktreeSetup({
          live: held,
          recorded: null,
          runs: [],
          followUpSent: true,
        }),
      ).toBeNull();
    },
  );

  it("keeps a setup failure that settles after a follow-up started", () => {
    const failedScript: WorktreeSetupSnapshot = {
      ...running,
      phase: "done",
      sequence: 4,
      endedAt: "2026-09-17T00:02:00.000Z",
      stages: [
        {
          id: "setup-script",
          status: "failed",
          startedAt: null,
          endedAt: null,
          percent: null,
          detail: null,
          tail: [],
        },
      ],
    };
    const runs = (followUpStartedAt: string) => [
      { startedAt: DateTime.makeUnsafe(running.startedAt) },
      { startedAt: DateTime.makeUnsafe(followUpStartedAt) },
    ];
    const visible = (followUpStartedAt: string) =>
      resolveVisibleWorktreeSetup({
        live: failedScript,
        recorded: null,
        runs: runs(followUpStartedAt),
        followUpSent: true,
      });
    expect(visible("2026-09-17T00:01:00.000Z")).toBe(failedScript);
    expect(visible("2026-09-17T00:03:00.000Z")).toBeNull();
    expect(
      resolveVisibleWorktreeSetup({
        live: { ...failedScript, stages: [] },
        recorded: null,
        runs: runs("2026-09-17T00:01:00.000Z"),
        followUpSent: true,
      }),
    ).toBeNull();
  });

  it("does not carry a previous thread's progress across navigation", () => {
    const otherId = ThreadId.make("other-thread");
    expect(resolveWorktreeSetupSnapshot(otherId, running, running)).toBeNull();
    const other = { ...running, threadId: otherId };
    expect(resolveWorktreeSetupSnapshot(otherId, other, running)).toBe(other);
  });
});
