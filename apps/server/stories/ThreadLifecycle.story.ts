import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
} from "@t3tools/contracts";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { threadShellFromProjection } from "../src/orchestration-v2/ProjectionStore.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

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

  it.effect("keeps a finished thread working in its shell while a PR watch is active", () => {
    const story = Story.make({ name: "lifecycle-pr-watch-shell" });
    const t1 = Thread.ref("watched-pr");
    const environmentId = EnvironmentId.make("environment:watched-pr");
    return story(
      Story.runningTurn(t1, "babysit the PR"),
      Story.emit(Provider.assistantMessage(t1, "Watching CI")),
      Story.emit(Provider.turnCompleted(t1)),

      Story.when(Thread.watchPr(t1, 7)),
      Story.shell(t1, (shell) => {
        assert.deepEqual(shell.pendingBackgroundTasks, [
          {
            taskId: "pull-request-watch:github.com/pingdotgg/t3code#7",
            description: "Watching pull request #7",
            kind: "monitor",
            awaited: true,
          },
        ]);
        assert.equal(
          projectThreadAwarenessV2({ environmentId, project: { title: "Project" }, thread: shell })
            ?.phase,
          "running",
        );
      }),

      Story.when(Thread.unwatchPr(t1, 7)),
      Story.shell(t1, (shell) => {
        assert.deepEqual(shell.pendingBackgroundTasks, []);
        assert.equal(
          projectThreadAwarenessV2({ environmentId, project: { title: "Project" }, thread: shell })
            ?.phase,
          "completed",
        );
      }),
    );
  });

  it.effect(
    "dates completion at background-work release rather than the earlier root turn end",
    () => {
      const story = Story.make({ name: "lifecycle-held-completion" });
      const t1 = Thread.ref("held-completion");
      const environmentId = EnvironmentId.make("environment:held-completion");
      let turnCompletedAt: DateTime.Utc | null = null;
      return story(
        Story.runningTurn(t1, "watch the build"),
        Story.emit(
          Provider.backgroundTasks(t1, [{ taskId: "watch", kind: "monitor", awaited: true }]),
        ),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          turnCompletedAt = p.runs[0]?.completedAt ?? null;
        }),
        Story.shell(t1, (shell) => {
          assert.equal(
            projectThreadAwarenessV2({
              environmentId,
              project: { title: "Project" },
              thread: shell,
            })?.phase,
            "running",
          );
        }),

        Story.advance("30 seconds"),
        Story.emit(Provider.backgroundTasks(t1, [])),
        Story.shell(t1, (shell) => {
          const awareness = projectThreadAwarenessV2({
            environmentId,
            project: { title: "Project" },
            thread: shell,
          });
          assert.equal(awareness?.phase, "completed");
          assert.isNotNull(turnCompletedAt);
          assert.isDefined(awareness?.updatedAt);
          assert.isTrue(
            DateTime.toEpochMillis(DateTime.makeUnsafe(awareness!.updatedAt)) >
              DateTime.toEpochMillis(turnCompletedAt!),
          );
        }),
      );
    },
  );

  it.effect("keeps visit and mark-unread updates out of thread updatedAt", () => {
    const story = Story.make({ name: "lifecycle-visit-updated-at" });
    const t1 = Thread.ref("visit-updated-at");
    let completedUpdatedAt: DateTime.Utc | null = null;
    return story(
      Story.runningTurn(t1, "finish a turn"),
      Story.emit(Provider.assistantMessage(t1, "Done")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.shell(t1, (shell) => {
        completedUpdatedAt = shell.updatedAt;
      }),

      Story.advance("5 minutes"),
      Story.when(Thread.visit(t1)),
      Story.shell(t1, (shell) => {
        assert.isNotNull(shell.lastVisitedAt);
        assert.deepEqual(shell.updatedAt, completedUpdatedAt);
      }),

      Story.advance("5 minutes"),
      Story.when(Thread.markUnread(t1)),
      Story.shell(t1, (shell) => {
        assert.isNotNull(shell.lastVisitedAt);
        assert.isNotNull(completedUpdatedAt);
        assert.isTrue(
          DateTime.toEpochMillis(shell.lastVisitedAt!) <
            DateTime.toEpochMillis(completedUpdatedAt!),
        );
        assert.deepEqual(shell.updatedAt, completedUpdatedAt);
      }),
    );
  });

  it.effect(
    "exposes only interruptible active runs and clears stale rate limits once a later turn succeeds",
    () => {
      const story = Story.make({ name: "lifecycle-shell-active-and-limit" });
      const t1 = Thread.ref("shell-active-and-limit");
      return story(
        Story.runningTurn(t1, "hit rate limit"),
        Story.shell(t1, (shell) => {
          assert.isNotNull(shell.activeRunId);
        }),
        Story.emit(
          Provider.turnFailed(t1, {
            message: "Plan limit reached.",
            class: "usage_limit",
            resetInMs: 60_000,
          }),
        ),
        Story.shell(t1, (shell) => {
          assert.isNull(shell.activeRunId);
          assert.equal(shell.lastError, "Plan limit reached.");
          assert.equal(shell.lastErrorClass, "usage_limit");
          assert.isNotNull(shell.usageLimitResetAt ?? null);
        }),

        // A subsequent successful turn clears the failed-turn limit from the shell.
        Story.when(Thread.send(t1, "retry after limit")),
        Story.turnStarts(t1, "retry after limit"),
        Story.emit(Provider.assistantMessage(t1, "Recovered")),
        Story.emit(Provider.turnCompleted(t1)),
        Story.shell(t1, (shell) => {
          assert.isNull(shell.activeRunId);
          assert.isNull(shell.lastError ?? null);
          assert.isNull(shell.lastErrorClass ?? null);
          assert.isNull(shell.usageLimitResetAt ?? null);
        }),
      );
    },
  );

  it.effect(
    "onlyIfSettledSubagentBefore skips pinned, archived, worktree-bound, or resumed subagents under the lock and deletes once settled past the cutoff",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const worktreeDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-retention-wt-" });
        const story = Story.make({ name: "lifecycle-settled-subagent-retention-lock" });
        const parent = Thread.ref("retention-parent");
        const child = Thread.ref("retention-child");
        const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1_000;
        yield* story(
          Story.runningTurn(parent, "delegate work"),
          Story.when(Thread.delegate(parent, "inspect", { as: child, completionWake: "always" })),
          Story.turnStarts(child),
          Story.emit(Provider.turnCompleted(parent)),
          Story.emit(Provider.assistantMessage(child, "DONE")),
          Story.emit(Provider.turnCompleted(child)),
          Story.turnStarts(parent, /DONE/),
          Story.emit(Provider.turnCompleted(parent)),
          Story.when(Thread.settle(child)),
          Story.advance("10 days"),

          // Archived subagent is kept untouched under the deletion lock while still settled past the cutoff.
          Story.when(Thread.archive(child)),
          Story.when(Thread.delete(child, { onlyIfSettledSubagentOlderThanMs: SEVEN_DAYS_MS })),
          Story.projection(child, (p) => {
            assert.isNull(p.thread.deletedAt);
            assert.isNotNull(p.thread.archivedAt);
            assert.isNotNull(p.thread.settledAt);
          }),

          // Unshared live worktree bound after the sweep snapshot keeps the settled subagent when worktreeOnDelete is off.
          Story.when(Thread.unarchive(child)),
          Story.when(Thread.updateMetadata(child, { worktreePath: worktreeDir })),
          Story.when(Thread.delete(child, { onlyIfSettledSubagentOlderThanMs: SEVEN_DAYS_MS })),
          Story.projection(child, (p) => {
            assert.isNull(p.thread.deletedAt);
            assert.isNull(p.thread.archivedAt);
            assert.isNotNull(p.thread.settledAt);
            assert.equal(p.thread.worktreePath, worktreeDir);
          }),

          // Pinned subagent is kept untouched under the deletion lock.
          Story.when(Thread.updateMetadata(child, { worktreePath: null })),
          Story.when(Thread.pin(child)),
          Story.when(Thread.delete(child, { onlyIfSettledSubagentOlderThanMs: SEVEN_DAYS_MS })),
          Story.projection(child, (p) => {
            assert.isNull(p.thread.deletedAt);
            assert.isNotNull(p.thread.pinnedAt);
          }),

          // Newly resumed subagent keeps its active run and history.
          Story.when(Thread.unpin(child)),
          Story.when(Thread.settle(child)),
          Story.advance("10 days"),
          Story.when(Thread.send(child, "keep working")),
          Story.turnStarts(child, "keep working"),
          Story.when(Thread.delete(child, { onlyIfSettledSubagentOlderThanMs: SEVEN_DAYS_MS })),
          Story.projection(child, (p) => {
            assert.isNull(p.thread.deletedAt);
            assert.equal(p.runs.at(-1)?.status, "running");
          }),

          // Once the resumed run completes, delivers to the parent, settles past the cutoff, and has no live worktree, retention deletes it.
          Story.emit(Provider.assistantMessage(child, "FINISHED")),
          Story.emit(Provider.turnCompleted(child)),
          Story.turnStarts(parent, /FINISHED/),
          Story.emit(Provider.turnCompleted(parent)),
          Story.when(Thread.settle(child)),
          Story.advance("10 days"),
          Story.when(Thread.updateMetadata(child, { worktreePath: `${worktreeDir}/removed` })),
          Story.when(Thread.delete(child, { onlyIfSettledSubagentOlderThanMs: SEVEN_DAYS_MS })),
          Story.projection(child, (p) => {
            assert.isNotNull(p.thread.deletedAt);
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
