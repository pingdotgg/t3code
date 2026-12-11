import { describe, it } from "@effect/vitest";
import { ScheduledTaskId } from "@t3tools/contracts";

import { Provider, Story, Thread } from "../Story.ts";

/**
 * High-consequence regression guards migrated from legacy SteeringCompletion / ThreadStop suites.
 * Each test names the exact user-visible symptom it guards against.
 */
describe("Regressions: Steering & Stop Safety", () => {
  const story = Story.make({ name: "steering-stop-regressions" });

  it.effect("[PR #16926] refuses a steer after Stop so a stopped run is never resurrected", () => {
    const t1 = Thread.ref("no-steer-after-stop");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),

      // Stop is already committed (interrupt in flight); steering the stopped run must be refused.
      Story.when(Thread.steer(t1, "too late")),
      Story.rejected("OrchestratorDispatchError", /is stopping and cannot be steered/),

      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.runs(t1, ["interrupted"]),
    );
  });

  it.effect(
    "[PR #52085] refuses an agent steer into a turn waiting on a live user question",
    () => {
      const t1 = Thread.ref("no-agent-steer-on-question");
      return story(
        Story.runningTurn(t1, "ask user"),
        Story.emit(Provider.userInputRequest(t1, { id: "q-live" })),

        Story.when(
          Thread.steer(t1, "agent nudge", {
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
        Story.rejected("OrchestratorSteerBlockedByQuestionError"),

        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed"]),
      );
    },
  );

  it.effect(
    "[#32891] starts a restart_active as a fresh run when the target turn finishes before interrupt",
    () => {
      const t1 = Thread.ref("restart-missed-turn");
      return story(
        Story.runningTurn(t1, "first"),

        // Turn 1 finishes right as restart_active is dispatched targeting run 1.
        Story.emit(Provider.turnCompleted(t1)),
        Story.when(Thread.restart(t1, "fresh replacement")),

        Story.turnStarts(t1, "fresh replacement"),
        Story.runs(t1, ["completed", "running"]),
      );
    },
  );

  it.effect(
    "[PR #16926] queues a plain send behind a stopped queue and releases the hold without dropping items",
    () => {
      const t1 = Thread.ref("plain-send-releases-stopped-queue");
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "held-first")),
        Story.when(Thread.stop(t1)),
        Story.turnInterrupts(t1),
        Story.runs(t1, ["interrupted", "queued:held"]),

        // Plain user send runs immediately, releases the hold, and held-first runs right after.
        Story.when(Thread.send(t1, "second-after-stop")),
        Story.turnStarts(t1, "second-after-stop"),
        Story.runs(t1, ["interrupted", "queued", "running"]),

        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "held-first"),
        Story.runs(t1, ["interrupted", "completed", "running"]),
      );
    },
  );

  it.effect(
    "[#49789] keeps a scheduled steer queued behind a request that lands after the scheduler's check",
    () => {
      const t1 = Thread.ref("scheduled-steer-waits-on-request");
      return story(
        Story.runningTurn(t1, "coordinate"),
        Story.emit(Provider.approvalRequest(t1, { id: "approval" })),

        // The scheduler read an idle turn, but the request now counts under the thread lock.
        Story.when(
          Thread.steer(t1, "check on the subagents", {
            scheduledTaskId: ScheduledTaskId.make("task:watchdog"),
            deliveryIntent: "auto",
            creationSource: "mcp",
          }),
        ),
        Story.runs(t1, ["running", "queued"]),

        // The next occurrence's retry leaves the copy queued, in place.
        Story.when(Thread.promoteQueued(t1, 0, { unattended: true })),
        Story.rejected("OrchestratorDispatchError", /stays queued/),
        Story.runs(t1, ["running", "queued"]),

        // Send now from a person still steers it.
        Story.when(Thread.promoteQueued(t1, 0)),
        Story.call(Provider.steerTurn, { threadId: t1, text: "check on the subagents" }),
        Story.succeed(Provider.steerTurn),
      );
    },
  );
});
