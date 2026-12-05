import {
  CommandId,
  EnvironmentId,
  MessageId,
  ThreadId,
  type WorktreeSetupSnapshot,
} from "@t3tools/contracts";
import { resolveVisibleWorktreeSetup } from "@t3tools/client-runtime/worktree-setup";
import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import { appendPendingThreadMessages } from "./pending-thread-feed";
import {
  resolveWorktreeSetupAnchorIndex,
  resolveWorktreeSetupSnapshot,
  worktreeSetupCardMode,
} from "./worktree-setup-state";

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

  it.each(["failed", "cancelled"] as const)(
    "retains %s details after the stream closes",
    (phase) => {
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
    },
  );

  it("keeps a setup failure that settles after the latest follow-up was sent", () => {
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
    const visible = (
      snapshot: WorktreeSetupSnapshot,
      followUp: { sentAt: string; startedAt: string | null; status?: "running" | "queued" },
      shown = true,
    ) =>
      resolveVisibleWorktreeSetup({
        live: snapshot,
        recorded: null,
        runs: [firstRun, run("follow-up", followUp.sentAt, followUp.startedAt, followUp.status)],
        userMessages: shown
          ? [firstMessage, { id: "follow-up", createdAt: followUp.sentAt }]
          : [firstMessage],
      });
    // Sent before the failure, its run started only afterwards.
    expect(
      visible(failedScript, {
        sentAt: "2026-09-17T00:01:00.000Z",
        startedAt: "2026-09-17T00:03:00.000Z",
      }),
    ).toBe(failedScript);
    // Still queued and only shown in the queue, not the transcript.
    expect(
      visible(
        failedScript,
        { sentAt: "2026-09-17T00:01:00.000Z", startedAt: null, status: "queued" },
        false,
      ),
    ).toBe(failedScript);
    // A follow-up sent after the failure, such as a steer into the running turn, retires it.
    expect(
      visible(failedScript, {
        sentAt: "2026-09-17T00:03:00.000Z",
        startedAt: "2026-09-17T00:03:00.000Z",
      }),
    ).toBeNull();
    expect(
      visible(
        failedScript,
        { sentAt: "2026-09-17T00:03:00.000Z", startedAt: null, status: "queued" },
        false,
      ),
    ).toBeNull();
    expect(
      visible(
        { ...failedScript, stages: [] },
        { sentAt: "2026-09-17T00:01:00.000Z", startedAt: "2026-09-17T00:01:00.000Z" },
      ),
    ).toBeNull();
  });

  it("anchors a setup that settles after a follow-up at the end of that turn", () => {
    const queued = (id: string, createdAt: string) => ({
      environmentId: EnvironmentId.make("env"),
      threadId,
      messageId: MessageId.make(id),
      commandId: CommandId.make(id),
      text: id,
      attachments: [],
      createdAt,
    });
    const [first, followUp] = appendPendingThreadMessages(
      [],
      [],
      [queued("first", running.startedAt), queued("follow-up", "2026-09-17T00:01:00.000Z")],
    );
    if (first?.type !== "message" || followUp?.type !== "message") {
      throw new Error("Expected message rows");
    }
    const reply = (id: string) => ({
      ...first,
      id,
      message: { ...first.message, id: MessageId.make(id), role: "assistant" as const },
    });
    const feed = [first, reply("reply-1"), followUp, reply("reply-2")];
    const settled = (endedAt: string) => ({ ...running, phase: "done" as const, endedAt });
    expect(resolveWorktreeSetupAnchorIndex(feed, settled("2026-09-17T00:02:00.000Z"))).toBe(3);
    expect(resolveWorktreeSetupAnchorIndex(feed, settled("2026-09-17T00:00:30.000Z"))).toBe(0);
    expect(resolveWorktreeSetupAnchorIndex(feed, null)).toBe(0);
  });

  it("keeps handed-off running setup in view when no Working fold carries its chip", () => {
    expect(worktreeSetupCardMode(running, true, true)).toBeNull();
    expect(worktreeSetupCardMode(running, true, false)).toBe("card");
    expect(worktreeSetupCardMode({ ...running, phase: "done" }, true, false)).toBeNull();
  });

  it("does not carry a previous thread's progress across navigation", () => {
    const otherId = ThreadId.make("other-thread");
    expect(resolveWorktreeSetupSnapshot(otherId, running, hold(running))).toBeNull();
    const other = { ...running, threadId: otherId };
    expect(resolveWorktreeSetupSnapshot(otherId, other, hold(running))?.snapshot).toBe(other);
  });

  it("lets a retry replace a failure the tracker dropped after its sequence reset", () => {
    const failed = { ...running, phase: "failed" as const, sequence: 9 };
    const retry = { ...running, sequence: 0 };
    const dropped = resolveWorktreeSetupSnapshot(threadId, null, hold(failed));
    expect(dropped?.snapshot).toBe(failed);
    expect(resolveWorktreeSetupSnapshot(threadId, retry, dropped)?.snapshot).toBe(retry);
  });
});
