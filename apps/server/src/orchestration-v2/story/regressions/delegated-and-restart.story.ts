import { assert, describe, it } from "@effect/vitest";

import { Provider, Story, Thread } from "../Story.ts";

/**
 * High-consequence regression guards migrated from DelegatedCompletionDelivery & RestartContinuation.
 */
describe("Regressions: Delegated Completion & Restart Recovery", () => {
  const autoContinueStory = Story.make({
    name: "delegated-restart-regressions-on",
    continueThreadsAfterServerUpdate: true,
  });

  const noContinueStory = Story.make({
    name: "delegated-restart-regressions-off",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect(
    "[PR #15323] holds a restart-cancelled child for its continuation's result before waking the parent",
    () => {
      const parent = Thread.ref("hold-child-parent");
      const child = Thread.ref("hold-child-worker");
      return autoContinueStory(
        Story.runningTurn(parent, "delegate resilient worker"),
        Story.when(Thread.delegate(parent, "deep audit", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /deep audit/),
        Story.emit(Provider.turnCompleted(parent)),

        // Server restarts while child is running -> child continues; parent does NOT prematurely settle it.
        Story.reconcile("startup"),
        Story.turnStarts(child),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "running");
          assert.equal(p.runs.length, 1);
        }),

        // Continuation finishes -> parent wakes with the continuation's result.
        Story.emit(Provider.assistantMessage(child, "RESUMED_AUDIT_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /RESUMED_AUDIT_RESULT/),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect("[PR #15323] settles a restart-cancelled child when continuation is disabled", () => {
    const parent = Thread.ref("no-cont-child-parent");
    const child = Thread.ref("no-cont-child-worker");
    return noContinueStory(
      Story.runningTurn(parent, "delegate worker"),
      Story.when(Thread.delegate(parent, "work", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /work/),
      Story.emit(Provider.turnCompleted(parent)),

      // Restart with continuation disabled cancels child -> child settles and wakes parent.
      Story.reconcile("startup"),
      Story.turnStarts(parent),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, (p) => {
        assert.notEqual(p.subagents[0]?.status, "running");
      }),
    );
  });

  it.effect(
    "[PR #27222] chains continuation across repeated restarts and never duplicates or cancels a completed run",
    () => {
      const t1 = Thread.ref("chained-restart-cont");
      return autoContinueStory(
        Story.runningTurn(t1, "long analysis"),

        // First restart -> continuation #1 starts and is running when a second restart hits.
        Story.reconcile("startup"),
        Story.turnStarts(t1),

        // Second restart -> server chains continuation #2 cleanly and completes.
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        // Shutdown/startup after completion never cancels or duplicates the completed run.
        Story.advance("1 second"),
        Story.reconcile("shutdown"),
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.runs(t1, ["cancelled", "cancelled", "completed"]),
      );
    },
  );

  it.effect(
    "delivers an already-terminal settled_only child failure to a parent cut by a server restart",
    () => {
      const parent = Thread.ref("settled-only-cut-parent");
      const child = Thread.ref("settled-only-cut-child");
      return noContinueStory(
        Story.runningTurn(parent, "wait on helper"),
        Story.when(
          Thread.delegate(parent, "verify build", { as: child, completionWake: "settled_only" }),
        ),
        Story.turnStarts(child, /verify build/),

        // Child fails while parent is still live on the blocking wait -> no delivery reserved yet.
        Story.emit(Provider.turnFailed(child, { message: "BUILD_BROKEN_9" })),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "failed");
          assert.isUndefined(p.subagents[0]?.completionDelivery);
        }),

        // Server restarts while parent was still waiting -> recovery reserves and wakes parent once.
        Story.reconcile("startup"),
        Story.turnStarts(parent, /\[failed\][\s\S]*BUILD_BROKEN_9/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(parent, ["cancelled", "completed"]),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionWake, "always");
          assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect(
    "reopens an accepted-but-unread steered delegated completion after a server restart without duplicating",
    () => {
      const parent = Thread.ref("unread-steer-restart-parent");
      const child = Thread.ref("unread-steer-restart-child");
      return noContinueStory(
        Story.runningTurn(parent, "delegate async helper"),
        Story.when(
          Thread.delegate(parent, "inspect logs", { as: child, completionWake: "always" }),
        ),
        Story.turnStarts(child, /inspect logs/),

        // Child completes while parent is running; steer is accepted at transport level but buffered unread.
        Story.emit(Provider.assistantMessage(child, "BUFFERED_STEER_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.call(Provider.steerTurn, { threadId: parent }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(parent, { status: "pending" })),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
          assert.isNull(p.runs[0]?.delegatedCompletion?.delivery ?? null);
        }),

        // Server restarts before provider reads the buffered steer -> reopened and delivered once.
        Story.reconcile("startup"),
        Story.turnStarts(parent, /\[completed\][\s\S]*BUFFERED_STEER_RESULT/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(parent, ["cancelled", "completed"]),

        // A later restart does not re-open or duplicate the delivered completion.
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.runs(parent, ["cancelled", "completed"]),
      );
    },
  );

  it.effect(
    "does not resume a delegated child whose task was disposed before a server restart",
    () => {
      const parent = Thread.ref("disposed-restart-parent");
      const child = Thread.ref("disposed-restart-child");
      return autoContinueStory(
        Story.runningTurn(parent, "delegate helper"),
        Story.when(Thread.delegate(parent, "long task", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /long task/),
        Story.emit(Provider.turnCompleted(parent)),

        // Task is disposed after parent run 1 already ended (no run_interrupt_request on run 1).
        Story.when(Thread.disposeDelegated(parent, child)),
        Story.reconcile("startup"),

        Story.runs(child, ["cancelled"]),
        Story.runs(parent, ["completed"]),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "disposed");
        }),
      );
    },
  );
});
