import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorktreeSetupSnapshot } from "@t3tools/contracts/worktreeSetup";
import { resolveVisibleWorktreeSetup } from "@t3tools/client-runtime/worktree-setup";
import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import { resolveWorktreeSetupSnapshot } from "./worktree-setup-state";

const threadId = ThreadId.make("setup-thread");
const hold = (snapshot: WorktreeSetupSnapshot) => ({ snapshot, released: false });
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

const run = (
  userMessageId: string,
  requestedAt: string,
  startedAt: string | null,
  status: "running" | "queued" | "completed" = "completed",
) => ({
  userMessageId: MessageId.make(userMessageId),
  status,
  requestedAt: DateTime.makeUnsafe(requestedAt),
  startedAt: startedAt === null ? null : DateTime.makeUnsafe(startedAt),
});
const firstMessage = { id: "first", createdAt: running.startedAt };
const firstRun = run("first", running.startedAt, running.startedAt);

describe("mobile worktree setup handoff", () => {
  it("keeps the setup identity after its card retires so the working header can take over", () => {
    const done = { ...running, phase: "done" as const, sequence: 2 };
    const held = resolveWorktreeSetupSnapshot(threadId, done, hold(running));
    expect(held?.snapshot).toBe(done);
    expect(
      resolveVisibleWorktreeSetup({
        live: done,
        recorded: null,
        runs: [],
        userMessages: [firstMessage],
      }),
    ).toBe(done);
    expect(
      resolveVisibleWorktreeSetup({
        live: done,
        recorded: null,
        runs: [firstRun],
        userMessages: [firstMessage],
      }),
    ).toBeNull();
    const afterFirstMessageEdit = {
      live: done,
      recorded: null,
      userMessages: [firstMessage],
      runs: [firstRun, run("first", running.startedAt, null)],
    };
    expect(resolveVisibleWorktreeSetup(afterFirstMessageEdit)).toBeNull();
    expect(resolveWorktreeSetupSnapshot(threadId, undefined, held)).toBe(held);
  });

  it.each(["failed"] as const)("retains %s details after the stream closes", (phase) => {
    const settled = { ...running, phase, sequence: 3, endedAt: "2026-09-17T00:00:30.000Z" };
    const held = resolveWorktreeSetupSnapshot(threadId, settled, hold(running));
    expect(resolveWorktreeSetupSnapshot(threadId, null, held)?.snapshot).toBe(settled);
    expect(resolveWorktreeSetupSnapshot(threadId, running, held)).toBe(held);
    expect(
      resolveVisibleWorktreeSetup({
        live: settled,
        recorded: null,
        runs: [],
        userMessages: [firstMessage],
      }),
    ).toBe(settled);
    expect(
      resolveVisibleWorktreeSetup({
        live: settled,
        recorded: null,
        runs: [],
        userMessages: [firstMessage, { id: "follow-up", createdAt: "2026-09-17T00:01:00.000Z" }],
      }),
    ).toBeNull();
    const afterStart = (workspacePreparation: { type: "root" } | undefined) =>
      resolveVisibleWorktreeSetup({
        live: settled,
        recorded: null,
        runs: [{ ...firstRun, workspacePreparation }],
        userMessages: [firstMessage],
      });
    expect(afterStart(undefined), "a later turn ran in the kept worktree").toBe(settled);
    expect(afterStart({ type: "root" }), "the run went on in the project folder").toBeNull();
  });

  it("does not carry a previous thread's progress across navigation", () => {
    const otherId = ThreadId.make("other-thread");
    expect(resolveWorktreeSetupSnapshot(otherId, running, hold(running))).toBeNull();
    const other = { ...running, threadId: otherId };
    expect(resolveWorktreeSetupSnapshot(otherId, other, hold(running))?.snapshot).toBe(other);
  });
});
