import { assert, describe, it } from "@effect/vitest";

import { Provider, Story, Thread } from "../Story.ts";

describe("Spec: Server Restart Continuation & Recovery", () => {
  const autoContinueStory = Story.make({
    name: "restart-continuation-on",
    continueThreadsAfterServerUpdate: true,
  });

  const noContinueStory = Story.make({
    name: "restart-continuation-off",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect(
    "cancels an interrupted turn on startup and automatically continues it when enabled",
    () => {
      const t1 = Thread.ref("restart-auto");
      return autoContinueStory(
        Story.runningTurn(t1, "refactor parser"),

        // Server restarts while turn is running -> old run is cancelled, continuation turn starts.
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        Story.runs(t1, ["cancelled", "completed"]),
      );
    },
  );

  it.effect("cancels an interrupted turn without continuing when continuation is disabled", () => {
    const t1 = Thread.ref("restart-disabled");
    return noContinueStory(
      Story.runningTurn(t1, "refactor parser"),

      // Server restarts with continuation disabled -> cancelled, no new startTurn.
      Story.reconcile("startup"),
      Story.runs(t1, ["cancelled"]),
    );
  });

  it.effect(
    "upgrades a cut blocking delegate_task to completionWake=always so it wakes its parent",
    () => {
      const parent = Thread.ref("cut-blocking-parent");
      const waited = Thread.ref("cut-blocking-waited");
      const asyncTask = Thread.ref("cut-blocking-async");
      return autoContinueStory(
        Story.runningTurn(parent, "coordinate tasks"),
        Story.when(
          Thread.delegate(parent, "blocking child", {
            as: waited,
            completionWake: "settled_only",
          }),
        ),
        Story.turnStarts(waited, /blocking child/),

        Story.when(
          Thread.delegate(parent, "async child", {
            as: asyncTask,
            completionWake: "always",
          }),
        ),
        Story.turnStarts(asyncTask, /async child/),

        // Restart cuts parent and both children; blocking child is upgraded to wake its parent.
        Story.reconcile("startup"),
        Story.projection(parent, (p) => {
          const waitedTask = p.subagents.find((task) => task.prompt === "blocking child");
          const asyncSub = p.subagents.find((task) => task.prompt === "async child");
          assert.equal(waitedTask?.completionWake, "always");
          assert.equal(asyncSub?.completionWake, "always");
        }),

        // Answer continuations spawned by startup recovery.
        Story.call(Provider.startTurn, { threadId: parent }),
        Story.succeed(Provider.startTurn),
        Story.call(Provider.startTurn, { threadId: waited }),
        Story.succeed(Provider.startTurn),
        Story.call(Provider.startTurn, { threadId: asyncTask }),
        Story.succeed(Provider.startTurn),
      );
    },
  );

  it.effect("delivers queued follow-ups in order once the restart continuation succeeds", () => {
    const t1 = Thread.ref("restart-queued");
    return autoContinueStory(
      Story.runningTurn(t1, "first task"),
      Story.when(Thread.queue(t1, "first follow-up"), Thread.queue(t1, "second follow-up")),
      Story.reconcile("startup"),
      Story.turnStarts(t1, /Continue where/),
      Story.runs(t1, ["cancelled", "queued:held", "queued:held", "running"]),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "first follow-up"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "second follow-up"),
      Story.when(Thread.send(t1, "late follow-up")),
      Story.projection(t1, ({ runs }) => {
        // A restart at the second follow-up's checkpoint sees only this new message waiting.
        const late = runs.find((run) => run.status === "queued");
        assert.isFalse(late?.queueHeld);
        assert.deepEqual(late?.queueHoldOwner, { reason: "restart", runId: runs[0]!.id });
      }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "late follow-up"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["cancelled", "completed", "completed", "completed", "completed"]),
    );
  });

  it.effect("a later recovery cannot pass the first follow-up of an interrupted one", () => {
    const t1 = Thread.ref("restart-interrupted");
    return autoContinueStory(
      Story.runningTurn(t1, "first task"),
      Story.reconcile("startup"),
      Story.turnStarts(t1, /Continue where/),
      Story.when(Thread.send(t1, "follow-up")),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.runs(t1, ["cancelled", "interrupted", "queued:held"]),
      Story.when(Thread.send(t1, "agent work", { createdBy: "agent", creationSource: "server" })),
      Story.turnStarts(t1, "agent work"),
      Story.advance("1 second"),
      Story.reconcile("startup"),
      Story.turnStarts(t1, /Continue where/),
      Story.when(Thread.queue(t1, "later message")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, [
        "cancelled",
        "interrupted",
        "queued:held",
        "cancelled",
        "completed",
        "queued:held",
      ]),
      Story.when(Thread.resumeQueue(t1)),
      Story.turnStarts(t1, "follow-up"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "later message"),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect("a later success releases unattended work after a failed continuation", () => {
    const t1 = Thread.ref("restart-unattended");
    const agent = { createdBy: "agent", creationSource: "server" } as const;
    return autoContinueStory(
      Story.runningTurn(t1, "task"),
      Story.when(Thread.queue(t1, "user message"), Thread.queue(t1, "agent message", agent)),
      Story.reconcile(),
      Story.turnStarts(t1, /Continue where/),
      Story.emit(Provider.turnFailed(t1, { message: "unavailable" })),
      Story.when(Thread.send(t1, "later work", agent)),
      Story.turnStarts(t1, "later work"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "agent message"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["cancelled", "queued:held", "failed", "completed", "completed"]),
    );
  });

  it.effect("a send during recovery waits behind a message paused by Stop", () => {
    const t1 = Thread.ref("cut-manual");
    return autoContinueStory(
      Story.runningTurn(t1, "task"),
      Story.when(Thread.queue(t1, "review me")),
      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),
      Story.when(Thread.send(t1, "agent work", { createdBy: "agent", creationSource: "server" })),
      Story.turnStarts(t1, "agent work"),
      Story.when(Thread.queue(t1, "wake", { createdBy: "agent", creationSource: "provider" })),
      Story.reconcile(),
      Story.turnStarts(t1),
      Story.when(Thread.queue(t1, "later message")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "wake"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, [
        "interrupted",
        "queued:held",
        "cancelled",
        "completed",
        "queued:held",
        "completed",
      ]),
      Story.when(Thread.resumeQueue(t1)),
      Story.turnStarts(t1, "review me"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "later message"),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect("does not continue a run the user already asked to stop before the restart", () => {
    const t1 = Thread.ref("restart-after-stop");
    return autoContinueStory(
      Story.runningTurn(t1, "stop me before restart"),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),

      // Process dies while interruptTurn is in flight; startup recovery must NOT resume the stopped run.
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.projection(t1, (p) => {
        assert.equal(p.runs.length, 1);
        assert.notEqual(p.runs[0]?.status, "running");
      }),
    );
  });
});
