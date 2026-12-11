import { assert, describe, it } from "@effect/vitest";

import { Provider, Story, Thread } from "../Story.ts";

describe("Spec: Thread Stop & Held Queues", () => {
  const story = Story.make({ name: "thread-stop" });

  it.effect("interrupts the active turn, holds queued runs, and clears watched PRs", () => {
    const t1 = Thread.ref("stop-holds-queue");
    return story(
      Story.given(
        Story.when(Thread.create(t1)),
        Story.when(Thread.watchPr(t1, 42)),
        Story.when(Thread.send(t1, "first")),
        Story.call(Provider.startTurn, { threadId: t1, text: "first" }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.when(Thread.queue(t1, "second")),
      ),

      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),

      Story.runs(t1, ["interrupted", "queued:held"]),
      Story.projection(t1, (p) => {
        const watched = (p.thread.pullRequests ?? []).filter((link) => link.watch !== undefined);
        assert.deepEqual(watched, []);
      }),
    );
  });

  it.effect(
    "settles an unconfirmed stop after the 2s bound and holds a provider wake that raced it",
    () => {
      const t1 = Thread.ref("unconfirmed-stop-wake");
      return story(
        Story.runningTurn(t1, "start dev server"),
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
        Story.advance("2 seconds"),
        Story.action("resumeQueuedRuns", (ctx) => ctx.orchestrator.resumeQueuedRuns),
        Story.runs(t1, ["interrupted", "queued:held", "queued:held"]),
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
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(t1)),
        Story.runs(t1, ["interrupted", "queued:held"]),

        // An agent message runs on the idle thread without releasing the user's held queue.
        Story.when(
          Thread.queue(t1, "agent-followup", {
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
        Story.call(Provider.startTurn, { threadId: t1, text: /agent-followup/ }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["interrupted", "queued:held", "completed"]),

        // A user message runs immediately, releases the hold, and the held run follows it once done.
        Story.when(Thread.send(t1, "user-resume")),
        Story.call(Provider.startTurn, { threadId: t1, text: "user-resume" }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.runs(t1, ["interrupted", "queued", "completed", "running"]),

        Story.emit(Provider.turnCompleted(t1)),
        Story.call(Provider.startTurn, { threadId: t1, text: "held-item" }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(t1)),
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
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(t1)),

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
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),

      // A late delegated task request from the stopped run is rejected.
      Story.when(Thread.delegate(t1, "sneaky late task")),
      Story.rejected("OrchestratorDispatchError"),
      Story.projection(t1, (p) => {
        assert.equal(p.subagents.length, 0);
      }),
    );
  });
});
