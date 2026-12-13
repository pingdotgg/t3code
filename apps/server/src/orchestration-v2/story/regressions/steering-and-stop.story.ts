import { assert, describe, it } from "@effect/vitest";
import { ElevationRequestId, type RunId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { ThreadLeaseRevocation } from "../../../elevation/LatchRevocation.ts";
import { ElevationRunCancellation } from "../../../elevation/runCancellation.ts";

import { Provider, Story, Thread } from "../Story.ts";

/**
 * High-consequence regression guards migrated from legacy SteeringCompletion / ThreadStop suites.
 * Each test names the exact user-visible symptom it guards against.
 */
describe("Regressions: Steering & Stop Safety", () => {
  const story = Story.make({ name: "steering-stop-regressions" });

  it.effect.each(["stop", "interrupt"] as const)(
    "%s cancels waiting device approvals once per run",
    (action) => {
      const thread = Thread.ref("approval");
      const cancelled: RunId[] = [];
      const revoked: ThreadId[] = [];
      const approval = (id: string) =>
        Story.emit(
          Provider.turnItem(thread, {
            id,
            type: "elevation_request",
            requestId: ElevationRequestId.make(id),
            kind: "sudo",
            host: "test",
            status: "waiting",
            elevationStatus: "pending",
            resolvedBy: null,
            argv: ["sudo", "true"],
            runAs: "root",
            cwd: "/repo",
            warnings: [],
            explanation: null,
            payload: null,
          }),
        );
      return story(
        Story.runningTurn(thread, "first"),
        approval("first-card"),
        approval("second-card"),
        Story.shell(thread, (shell) => {
          assert.isTrue(shell.pendingRuntimeRequest?.elevation);
        }),
        Story.when(Thread[action](thread)),
        Story.turnInterrupts(thread),
        Story.runs(thread, ["interrupted"]),
        Story.projection(thread, (projection) => {
          assert.deepEqual(cancelled, [projection.runs[0]!.id]);
          assert.deepEqual(revoked, action === "stop" ? [thread] : []);
        }),
      ).pipe(
        Effect.provideService(ElevationRunCancellation, {
          cancelRun: (id) =>
            Effect.sync(() => {
              cancelled.push(id);
            }),
        }),
        Effect.provideService(ThreadLeaseRevocation, (id) =>
          Effect.sync(() => {
            revoked.push(id);
          }),
        ),
      );
    },
  );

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
});
