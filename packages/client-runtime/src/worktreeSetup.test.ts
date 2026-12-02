import { ThreadId, type WorktreeSetupSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import { resolveHeldWorktreeSetup, resolveVisibleWorktreeSetup } from "./worktreeSetup.ts";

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

describe("worktree setup handoff", () => {
  it("keeps the setup identity after its card retires so the working header can take over", () => {
    const done = { ...running, phase: "done" as const, sequence: 2 };
    const held = resolveHeldWorktreeSetup(running, done);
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
    expect(resolveHeldWorktreeSetup(held, undefined)).toBe(done);
  });

  it.each(["failed", "cancelled"] as const)(
    "retains %s details after the stream closes",
    (phase) => {
      const settled = { ...running, phase, sequence: 3 };
      const held = resolveHeldWorktreeSetup(running, settled);
      expect(resolveHeldWorktreeSetup(held, null)).toBe(settled);
      expect(resolveHeldWorktreeSetup(held, running)).toBe(settled);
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

  it("forgets an expired running snapshot so a retry with a restarted sequence shows", () => {
    const expired = { ...running, sequence: 7 };
    const retry = { ...running, sequence: 0 };
    expect(resolveHeldWorktreeSetup(expired, undefined)).toBe(expired);
    expect(resolveHeldWorktreeSetup(expired, null)).toBeNull();
    expect(resolveHeldWorktreeSetup(resolveHeldWorktreeSetup(expired, null), retry)).toBe(retry);
    expect(resolveHeldWorktreeSetup(expired, { ...running, sequence: 3 })).toBe(expired);
  });
});
