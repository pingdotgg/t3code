import { assert, describe, it } from "@effect/vitest";
import {
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
} from "@t3tools/contracts";

import { threadShellFromProjection } from "../../ProjectionStore.ts";
import { Provider, Story, Thread } from "../Story.ts";

describe("Spec: Thread Lifecycle (Settle and Archive)", () => {
  it.effect("rejects settling and expectedEmpty metadata claims while a run is active", () => {
    const story = Story.make({ name: "lifecycle-active-settle" });
    const t1 = Thread.ref("active-settle");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.settle(t1)),
      Story.when(Thread.send(t1, "keep running")),
      Story.turnStarts(t1, "keep running"),

      Story.when(
        Thread.updateMetadata(t1, { worktreePath: "/tmp/reassigned", expectedEmpty: true }),
      ),
      Story.rejected("OrchestratorDispatchError", /is no longer empty/),

      Story.when(Thread.settle(t1)),
      Story.rejected("OrchestratorDispatchError", /is still running\. Stop it before settling/),
      Story.projection(t1, (p) => {
        assert.isNull(p.thread.settledOverride);
        assert.isNull(p.thread.settledAt);
        assert.isNotNull(p.thread.unsettledAt);
      }),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect.each([
    { name: "a native subagent", work: "subagent" as const, settles: false },
    { name: "an awaited background command", work: "awaited-command" as const, settles: false },
    { name: "an unmarked background command", work: "command" as const, settles: true },
    { name: "a task delegated to another thread", work: "delegated" as const, settles: true },
  ])("settling a completed turn with $name running settles: $settles", ({ work, settles }) => {
    const story = Story.make({ name: `lifecycle-settle-bg-${work}` });
    const t1 = Thread.ref(`settle-bg-${work}`);
    const child = Thread.ref(`settle-bg-child-${work}`);
    return story(
      Story.runningTurn(t1, "start background work"),
      ...(work === "subagent"
        ? [
            Story.emit(
              Provider.turnItem(t1, {
                id: "native-subagent",
                type: "subagent",
                status: "running",
                subagentId: NodeId.make("node:settle-bg-subagent"),
                origin: "provider_native",
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: ProviderInstanceId.make("codex"),
                childThreadId: null,
                prompt: "Review the change",
                result: null,
              }),
            ),
            Story.emit(Provider.turnCompleted(t1, { childTurnsContinue: true })),
          ]
        : work === "delegated"
          ? [
              Story.when(Thread.delegate(t1, "delegated work", { as: child })),
              Story.call(Provider.startTurn, { threadId: child, text: /delegated work/ }),
              Story.succeed(Provider.startTurn),
              Story.emit(Provider.turnRunning(child)),
              Story.emit(Provider.turnCompleted(t1)),
            ]
          : [
              Story.emit(
                Provider.backgroundTasks(t1, [
                  {
                    taskId: "bg-cmd",
                    kind: "command",
                    ...(work === "awaited-command" ? { awaited: true } : {}),
                  },
                ]),
              ),
              Story.emit(Provider.turnCompleted(t1)),
            ]),

      Story.when(Thread.settle(t1)),
      ...(settles
        ? [
            Story.call(Provider.unloadThread, { threadId: t1 }),
            Story.succeed(Provider.unloadThread),
            Story.projection(t1, (p) => {
              assert.equal(p.thread.settledOverride, "settled");
            }),
          ]
        : [
            Story.rejected(
              "OrchestratorDispatchError",
              /still running background agents or commands/,
            ),
            Story.projection(t1, (p) => {
              assert.isNull(p.thread.settledOverride);
            }),
          ]),
      ...(work === "delegated"
        ? [
            Story.emit(Provider.turnCompleted(child)),
            Story.call(Provider.startTurn, { threadId: t1 }),
            Story.succeed(Provider.startTurn),
            Story.emit(Provider.turnRunning(t1)),
            Story.emit(Provider.turnCompleted(t1)),
          ]
        : []),
    );
  });

  it.effect("unsettles a settled native child when the parent resumes its task", () => {
    const story = Story.make({ name: "lifecycle-native-child-resume" });
    const parent = Thread.ref("native-resume-parent");
    const child = Thread.ref("native-resume-child");
    return story(
      Story.runningTurn(parent, "spawn a subagent"),
      Story.emit(Provider.nativeChild(parent, { child, status: "running" })),
      Story.emit(Provider.nativeChild(parent, { child, status: "completed", result: "done" })),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.settle(child)),
      Story.projection(child, (p) => {
        assert.equal(p.thread.settledOverride, "settled");
      }),

      // Claude's SendMessage continues the same native task on a later parent turn.
      Story.when(Thread.send(parent, "continue that subagent")),
      Story.turnStarts(parent, "continue that subagent"),
      Story.emit(Provider.nativeChild(parent, { child, status: "running" })),
      Story.projection(child, (p) => {
        assert.isNull(p.thread.settledOverride);
        assert.isNull(p.thread.settledAt);
        // The child has no runs, so its shell presents the runless work as its activity.
        assert.lengthOf(p.runs, 0);
        assert.equal(threadShellFromProjection(p).activityRunStatus, "running");
      }),
      Story.shell(child, (shell, index) => {
        assert.isNull(shell.latestRunId);
        assert.equal(shell.activityRunStatus, "running");
        assert.isNotNull(shell.activityRunStartedAt);
        // Snapshots that omit idle subagents keep it.
        assert.isTrue(index?.mayBeLive);
      }),

      Story.emit(Provider.nativeChild(parent, { child, status: "completed", result: "again" })),
      Story.projection(child, (p) => {
        assert.isNull(threadShellFromProjection(p).activityRunStatus);
      }),
      Story.shell(child, (shell) => {
        assert.isNull(shell.activityRunStatus);
        assert.isNull(shell.activityRunStartedAt);
      }),
    );
  });

  it.effect("settles past held automatic messages but preserves a held user queue", () => {
    const story = Story.make({ name: "lifecycle-settle-held-queue" });
    const t1 = Thread.ref("settle-held");
    const sender = Thread.ref("settle-sender");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(
        Thread.queue(t1, "bg-wake", {
          createdBy: "agent",
          creationSource: "provider",
          notification: {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: "Background activity updated",
          },
        }),
        Thread.queue(t1, "agent-msg", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: sender,
        }),
        Thread.queue(t1, "scheduled-msg", {
          scheduledTaskId: ScheduledTaskId.make("schedule:settle"),
        }),
      ),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),

      // A stale expectedLatestRunId rejects settling; the latest run id settles and cancels held automatic runs.
      Story.when(Thread.settle(t1, { expectedLatestRunIndex: 0 })),
      Story.rejected("OrchestratorDispatchError", /received another run before settlement/),
      Story.when(Thread.settle(t1, { expectedLatestRunIndex: 3 })),
      Story.call(Provider.unloadThread, { threadId: t1 }),
      Story.succeed(Provider.unloadThread),
      Story.projection(t1, (p) => {
        assert.isNotNull(p.thread.settledAt);
        assert.isTrue(
          p.runs.every((run) => run.status === "interrupted" || run.status === "cancelled"),
        );
      }),

      // A held user message blocks settling and stays queued.
      Story.when(Thread.unsettle(t1)),
      Story.when(Thread.send(t1, "active-2")),
      Story.call(Provider.startTurn, { threadId: t1, text: /active-2/ }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.when(
        Thread.queue(t1, "user-queued"),
        Thread.queue(t1, "agent-queued-2", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: sender,
        }),
      ),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.when(Thread.settle(t1)),
      Story.rejected("OrchestratorDispatchError", /has a queued message/),
      Story.projection(t1, (p) => {
        assert.isNull(p.thread.settledAt);
        assert.lengthOf(
          p.runs.filter((run) => run.status === "queued"),
          2,
        );
      }),
    );
  });

  it.effect("tracks a branch switch without restoring an archived worktree draft", () => {
    const story = Story.make({ name: "archived-worktree-branch" });
    const draft = Thread.ref("archived-draft");
    const worktreePath = "/worktree";
    return story(
      Story.when(Thread.create(draft, { branch: "main", worktreePath })),
      Story.when(Thread.archive(draft)),
      Story.when(
        Thread.updateMetadata(draft, { branch: "feature", expectedWorktreePath: worktreePath }),
      ),
      Story.projection(draft, ({ thread }) => {
        assert.equal(thread.branch, "feature");
        assert.isNotNull(thread.archivedAt);
      }),
    );
  });

  it.effect("rejects archiving an idle parent until its delegated child completes", () => {
    const story = Story.make({ name: "lifecycle-archive-delegated-parent" });
    const parent = Thread.ref("archive-parent");
    const child = Thread.ref("archive-child");
    return story(
      Story.runningTurn(parent, "delegate work"),
      Story.when(Thread.delegate(parent, "keep working", { as: child })),
      Story.call(Provider.startTurn, { threadId: child, text: /keep working/ }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(child)),
      Story.emit(Provider.turnCompleted(parent)),

      Story.when(Thread.archive(parent)),
      Story.rejected("OrchestratorDispatchError", /has running delegated tasks/),
      Story.projection(parent, (p) => {
        assert.isNull(p.thread.archivedAt);
      }),

      Story.emit(Provider.assistantMessage(child, "Done")),
      Story.emit(Provider.turnCompleted(child)),
      Story.call(Provider.startTurn, { threadId: parent, text: /Done/ }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(parent)),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.archive(parent)),
      Story.call(Provider.unloadThread, { threadId: parent }),
      Story.succeed(Provider.unloadThread),
      Story.projection(parent, (p) => {
        assert.isNotNull(p.thread.archivedAt);
      }),
    );
  });
});
