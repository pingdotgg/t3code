import { assert, describe, it } from "@effect/vitest";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";

import { Provider, Story, Thread } from "../Story.ts";

describe("Spec: Thread Stop & Held Queues", () => {
  const story = Story.make({ name: "thread-stop" });

  it.effect("interrupts the active turn, holds queued runs, and clears watched PRs", () => {
    const t1 = Thread.ref("stop-holds-queue");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.watchPr(t1, 42)),
      Story.when(Thread.send(t1, "first")),
      Story.turnStarts(t1, "first"),
      Story.when(Thread.queue(t1, "second")),

      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),

      Story.runs(t1, ["interrupted", "queued:held"]),
      Story.projection(t1, (p) => {
        const watched = (p.thread.pullRequests ?? []).filter((link) => link.watch !== undefined);
        assert.deepEqual(watched, []);
      }),
    );
  });

  it.effect("Stop holds the first buffered provider wake until the queue resumes", () => {
    const t1 = Thread.ref("stop-empty-queue");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.when(
        Thread.queue(t1, "wake", {
          createdBy: "agent",
          creationSource: "provider",
          notification: {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: "Background activity updated",
          },
        }),
      ),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.resumeQueuedRuns(),
      Story.runs(t1, ["interrupted", "queued:held"]),
      Story.when(Thread.resumeQueue(t1)),
      Story.turnStarts(t1, "wake"),
    );
  });

  it.effect(
    "settles an unconfirmed stop after the 2s bound and holds a provider wake that raced it",
    () => {
      const t1 = Thread.ref("unconfirmed-stop-wake");
      return story(
        Story.runningTurn(t1, "start dev server"),
        Story.when(Thread.steer(t1, "progress?")),
        Story.call(Provider.steerTurn, { threadId: t1 }),
        Story.when(Thread.queue(t1, "follow-up")),

        // Stop commits and reaches the provider, but has not settled yet.
        Story.when(Thread.stop(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),

        // A provider wake queues while Stop is still in flight; both queued runs stay held.
        Story.when(
          Thread.queue(t1, "Background task completed.", {
            createdBy: "agent",
            creationSource: "provider",
          }),
        ),
        Story.runs(t1, ["running", "queued:held", "queued:held"]),

        // Provider accepts interruptTurn but never sends turn.terminal; 2s timeout settles it.
        Story.succeed(Provider.interruptTurn),
        Story.advance("1999 millis"),
        Story.runs(t1, ["running", "queued:held", "queued:held"]),
        Story.advance("1 millis"),
        Story.resumeQueuedRuns(),
        Story.runs(t1, ["interrupted", "queued:held", "queued:held"]),

        // The provider never acknowledges the steer. A new send must still reach it.
        Story.when(Thread.send(t1, "resume")),
        Story.turnStarts(t1, "resume"),
      );
    },
  );

  it.effect(
    "a user message releases a held queue after Stop, while an agent message keeps it held",
    () => {
      const t1 = Thread.ref("stop-release-hold");
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "held-item")),
        Story.when(Thread.stop(t1)),
        Story.turnInterrupts(t1),
        Story.runs(t1, ["interrupted", "queued:held"]),

        // An agent message runs on the idle thread without releasing the user's held queue.
        Story.when(
          Thread.queue(t1, "agent-followup", {
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
        Story.turnStarts(t1, /agent-followup/),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["interrupted", "queued:held", "completed"]),

        // A user message runs immediately, releases the hold, and the held run follows it once done.
        Story.when(Thread.send(t1, "user-resume")),
        Story.turnStarts(t1, "user-resume"),
        Story.runs(t1, ["interrupted", "queued", "completed", "running"]),

        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "held-item"),
        Story.runs(t1, ["interrupted", "completed", "completed", "running"]),
      );
    },
  );

  it.effect(
    "reaches the provider with Stop even while a steer on the same turn is still in flight",
    () => {
      const t1 = Thread.ref("stop-overtakes-steer");
      return story(
        Story.runningTurn(t1, "first"),

        // A slow steer is suspended at the provider boundary.
        Story.when(Thread.steer(t1, "slow steer")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "slow steer" }),

        // Stop must NOT wait for steerTurn to return; interruptTurn reaches the provider immediately.
        Story.when(Thread.stop(t1)),
        Story.turnInterrupts(t1),

        // Once the slow steer RPC eventually returns, the thread stays cleanly interrupted.
        Story.succeed(Provider.steerTurn),
        Story.runs(t1, ["interrupted"]),
      );
    },
  );

  it.effect("interrupts active background work items and holds queued follow-ups on Stop", () => {
    const t1 = Thread.ref("stop-background-work");
    return story(
      Story.runningTurn(t1, "start server"),
      Story.emit(Provider.commandItem(t1, { id: "cmd:dev-server", command: "vp dev" })),
      Story.when(Thread.queue(t1, "next task")),

      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.advance("2 seconds"),

      Story.runs(t1, ["interrupted", "queued:held"]),
      Story.projection(t1, (p) => {
        const cmd = p.turnItems.find((item) => item.id === "cmd:dev-server");
        assert.equal(cmd?.status, "interrupted");
      }),
    );
  });

  it.effect("prevents a stopped run from delegating new tasks even after it ends", () => {
    const t1 = Thread.ref("stopped-cannot-delegate");
    return story(
      Story.runningTurn(t1, "parent work"),
      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),

      // A late delegated task request from the stopped run is rejected.
      Story.when(Thread.delegate(t1, "sneaky late task")),
      Story.rejected("OrchestratorDispatchError", /Parent run .* is not active/),
      Story.projection(t1, (p) => {
        assert.equal(p.subagents.length, 0);
      }),
    );
  });

  it.effect("settles a stopped run when the adapter has already lost the native turn", () => {
    const t1 = Thread.ref("stop-lost-native-turn");
    return story(
      Story.runningTurn(t1, "work"),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.fail(
        Provider.interruptTurn,
        (call) =>
          new ProviderAdapter.ProviderAdapterInterruptError({
            driver: call.driver,
            providerThreadId: call.providerThreadId,
            providerTurnId: call.providerTurnId,
            cause: "Provider turn is not active.",
          }),
      ),

      Story.runs(t1, ["interrupted"]),
    );
  });

  it.effect(
    "leaves the run running and flags Stop when the provider times out on interrupt",
    () => {
      const t1 = Thread.ref("stop-unresponsive-timeout");
      return story(
        Story.runningTurn(t1, "stuck work"),
        Story.when(Thread.stop(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.fail(
          Provider.interruptTurn,
          (call) =>
            new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
              driver: call.driver,
              providerThreadId: call.providerThreadId,
              providerTurnId: call.providerTurnId,
              timeoutMs: 10_000,
            }),
        ),

        Story.runs(t1, ["running"]),
        Story.projection(t1, (p) => {
          assert.isTrue(
            p.turnItems.some(
              (item) => item.type === "run_interrupt_request" && item.unresponsiveAt !== undefined,
            ),
          );
        }),
      );
    },
  );

  const claudeStory = Story.make({
    name: "thread-stop-claude",
    providers: { claudeAgent: { driver: "claudeAgent" } },
  });

  it.effect("settles a stopped native subagent only when the provider confirms its outcome", () => {
    const confirmedParent = Thread.ref("stop-native-confirmed-parent");
    const confirmedChild = Thread.ref("stop-native-confirmed-child");
    const unconfirmedParent = Thread.ref("stop-native-unconfirmed-parent");
    const unconfirmedChild = Thread.ref("stop-native-unconfirmed-child");
    const confirmedAt = DateTime.makeUnsafe("2026-10-19T12:00:00.000Z");

    return claudeStory(
      Story.runningTurn(confirmedParent, "spawn confirmed child"),
      Story.emit(
        Provider.nativeChild(confirmedParent, {
          child: confirmedChild,
          status: "running",
          nativeTaskId: "native-task-confirmed",
        }),
      ),
      Story.when(Thread.stopSubagent(confirmedParent, confirmedChild)),
      Story.call(Provider.stopSubagent, {
        threadId: confirmedParent,
        nativeTaskId: "native-task-confirmed",
      }),
      Story.succeed(Provider.stopSubagent, {
        status: "cancelled",
        completedAt: confirmedAt,
        result: "Stopped by Claude",
      }),
      Story.projection(confirmedParent, (p) => {
        const subagent = p.subagents[0];
        assert.equal(subagent?.status, "cancelled");
        assert.equal(subagent?.result, "Stopped by Claude");
      }),

      Story.runningTurn(unconfirmedParent, "spawn unconfirmed child"),
      Story.emit(
        Provider.nativeChild(unconfirmedParent, {
          child: unconfirmedChild,
          status: "running",
          nativeTaskId: "native-task-unconfirmed",
        }),
      ),
      Story.when(Thread.stopSubagent(unconfirmedParent, unconfirmedChild)),
      Story.call(Provider.stopSubagent, {
        threadId: unconfirmedParent,
        nativeTaskId: "native-task-unconfirmed",
      }),
      Story.succeed(Provider.stopSubagent, undefined),
      Story.projection(unconfirmedParent, (p) => {
        assert.equal(p.subagents[0]?.status, "running");
      }),
    );
  });
});
