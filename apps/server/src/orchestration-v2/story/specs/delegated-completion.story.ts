import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";

import { Provider, Story, Thread } from "../Story.ts";

describe("Spec: Delegated Completion Delivery", () => {
  const story = Story.make({ name: "delegated-completion" });

  it.effect("delivers a project helper's result to the originating bot chat", () => {
    const parent = Thread.ref("bot-owner");
    const child = Thread.ref("project-helper");
    const projectId = ProjectId.make("project:other");
    return story(
      Story.runningTurn(parent, "fix the app"),
      Story.when(Thread.delegate(parent, "fix in the repo", { as: child, projectId })),
      Story.turnStarts(child, /fix in the repo/),
      Story.projection(child, (p) => {
        assert.equal(p.thread.projectId, projectId);
        assert.isNull(p.thread.worktreePath);
        assert.isNull(p.thread.branch);
      }),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "FIX_VERIFIED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /FIX_VERIFIED/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, (p) => {
        assert.notEqual(p.thread.projectId, projectId);
        assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
      }),
    );
  });

  it.effect(
    "wakes an idle parent when an async delegated child finishes and marks delivery delivered",
    () => {
      const parent = Thread.ref("wake-parent");
      const child = Thread.ref("wake-child");
      return story(
        Story.runningTurn(parent, "delegate a review"),
        Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /review diff/),

        // Parent finishes its own turn while the child is still running.
        Story.emit(Provider.turnCompleted(parent)),

        // Child produces its answer and completes -> continuation worker automatically wakes parent.
        Story.emit(Provider.assistantMessage(child, "FOUND_BUG_42")),
        Story.emit(Provider.turnCompleted(child)),

        Story.turnStarts(parent, /FOUND_BUG_42/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.runs(parent, ["completed", "completed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.status, "completed");
          assert.equal(task.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect(
    "batches sibling completions into one queued wake, rewrites on partial ack, and cancels once all are acked",
    () => {
      const parent = Thread.ref("batch-parent");
      const first = Thread.ref("batch-first");
      const second = Thread.ref("batch-second");
      return story(
        Story.runningTurn(parent, "spawn two workers"),
        Story.when(Thread.delegate(parent, "worker one", { as: first, completionWake: "always" })),
        Story.turnStarts(first, /worker one/),

        Story.when(Thread.delegate(parent, "worker two", { as: second, completionWake: "always" })),
        Story.turnStarts(second, /worker two/),

        // First child finishes while parent is running; provider declines live steer -> queues wake.
        Story.emit(Provider.assistantMessage(first, "RESULT_ONE")),
        Story.emit(Provider.turnCompleted(first)),
        Story.call(Provider.steerTurn, { threadId: parent }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),

        // Second child finishes while wake is queued -> batched into the same queued wake.
        Story.emit(Provider.assistantMessage(second, "RESULT_TWO")),
        Story.emit(Provider.turnCompleted(second)),

        Story.runs(parent, ["running", "queued"]),

        // Acknowledging the first child rewrites the queued wake to contain only the second child.
        Story.when(Thread.acknowledgeDelegated(parent, first)),
        Story.projection(parent, (p) => {
          const queuedWake = p.runs.find((r) => r.status === "queued");
          assert.isDefined(queuedWake);
          const wakeMessage = p.messages.find((m) => m.id === queuedWake.userMessageId);
          assert.isDefined(wakeMessage);
          assert.notInclude(wakeMessage.text, "RESULT_ONE");
          assert.include(wakeMessage.text, "RESULT_TWO");
        }),

        // Acknowledging the second child cancels the queued wake completely.
        Story.when(Thread.acknowledgeDelegated(parent, second)),
        Story.runs(parent, ["running", "cancelled"]),
        Story.projection(parent, (p) => {
          assert.isNull(p.runs[0]?.delegatedCompletion?.delivery ?? null);
        }),

        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect(
    "treats repeated acknowledge and dispose with distinct command IDs as idempotent no-ops and never revives disposed",
    () => {
      const parent = Thread.ref("idempotent-parent");
      const child = Thread.ref("idempotent-child");
      return story(
        Story.runningTurn(parent, "start task"),
        Story.when(Thread.delegate(parent, "child job", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /child job/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "DONE_JOB")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /DONE_JOB/),
        Story.emit(Provider.turnCompleted(parent)),

        // Repeated acknowledge stays acknowledged.
        Story.when(Thread.acknowledgeDelegated(parent, child)),
        Story.when(Thread.acknowledgeDelegated(parent, child)),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "acknowledged");
        }),

        // Repeated dispose stays disposed, and a stale acknowledge after dispose never revives it.
        Story.when(Thread.disposeDelegated(parent, child)),
        Story.when(Thread.disposeDelegated(parent, child)),
        Story.when(Thread.acknowledgeDelegated(parent, child)),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "disposed");
        }),
      );
    },
  );

  it.effect(
    "interrupting a completion wake disposes both cohorts and ignores late child results",
    () => {
      const parent = Thread.ref("interrupt-wake-parent");
      const round1 = Thread.ref("interrupt-wake-round1");
      const round2 = Thread.ref("interrupt-wake-round2");
      return story(
        Story.runningTurn(parent, "kick off round 1"),
        Story.when(Thread.delegate(parent, "round 1", { as: round1, completionWake: "always" })),
        Story.turnStarts(round1, /round 1/),
        Story.emit(Provider.turnCompleted(parent)),

        // Round 1 finishes -> wake run starts on parent and delegates round 2.
        Story.emit(Provider.assistantMessage(round1, "ROUND_1_DONE")),
        Story.emit(Provider.turnCompleted(round1)),
        Story.turnStarts(parent, /ROUND_1_DONE/),
        Story.when(Thread.delegate(parent, "round 2", { as: round2, completionWake: "always" })),
        Story.turnStarts(round2, /round 2/),

        // User interrupts the wake run -> both cohorts are stopped and both tasks are disposed.
        Story.when(Thread.interrupt(parent)),
        Story.turnInterrupts(parent),
        Story.projection(parent, (p) => {
          assert.equal(p.runs[0]?.delegatedCompletion?.disposition, "stopped");
          assert.equal(p.runs[1]?.delegatedCompletion?.disposition, "stopped");
          assert.equal(p.subagents[0]?.completionDelivery?.state, "disposed");
          assert.equal(p.subagents[1]?.completionDelivery?.state, "disposed");
        }),

        // Round 2 finishes later -> records result while staying disposed and never wakes parent.
        Story.emit(Provider.assistantMessage(round2, "LATE_ROUND_2")),
        Story.emit(Provider.turnCompleted(round2)),
        Story.runs(parent, ["completed", "interrupted"]),
        Story.projection(parent, (p) => {
          const late = p.subagents[1];
          assert.equal(late?.status, "completed");
          assert.equal(late?.completionDelivery?.state, "disposed");
        }),
      );
    },
  );

  it.effect("waits for a child's self-queued run before settling and waking the parent", () => {
    const parent = Thread.ref("self-queued-parent");
    const child = Thread.ref("self-queued-child");
    return story(
      Story.runningTurn(parent, "delegate multi-step child"),
      Story.when(Thread.delegate(parent, "step 1", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /step 1/),
      Story.emit(Provider.turnCompleted(parent)),

      // Child queues a follow-up on its own thread before finishing step 1.
      Story.when(Thread.queue(child, "step 2")),
      Story.emit(Provider.assistantMessage(child, "INTERMEDIATE_STEP_1")),
      Story.emit(Provider.turnCompleted(child)),

      // Step 2 starts on child; parent's delegated task is still running (not settled on step 1).
      Story.turnStarts(child, "step 2"),
      Story.projection(parent, (p) => {
        assert.notEqual(p.subagents[0]?.status, "completed");
      }),

      // Once step 2 finishes, child settles and wakes parent with step 2's final answer.
      Story.emit(Provider.assistantMessage(child, "FINAL_STEP_2")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /FINAL_STEP_2/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["completed", "completed"]),
    );
  });

  it.effect(
    "distinguishes failed and interrupted delegates from completed ones while keeping disposed siblings quiet",
    () => {
      const parent = Thread.ref("mixed-parent");
      const failedChild = Thread.ref("mixed-failed");
      const interruptedChild = Thread.ref("mixed-interrupted");
      const okChild = Thread.ref("mixed-ok");
      const disposedChild = Thread.ref("mixed-disposed");
      const projectId = ProjectId.make("project:mixed");
      return story(
        Story.runningTurn(parent, "run four checks"),
        Story.when(Thread.delegate(parent, "check fail", { as: failedChild, projectId })),
        Story.turnStarts(failedChild, /check fail/),
        Story.when(Thread.delegate(parent, "check stop", { as: interruptedChild, projectId })),
        Story.turnStarts(interruptedChild, /check stop/),
        Story.when(Thread.delegate(parent, "check ok", { as: okChild, projectId })),
        Story.turnStarts(okChild, /check ok/),
        Story.when(Thread.delegate(parent, "check cancel", { as: disposedChild, projectId })),
        Story.turnStarts(disposedChild, /check cancel/),

        // Parent finishes its turn and becomes idle.
        Story.emit(Provider.turnCompleted(parent)),

        // Intentionally dispose one sibling before it finishes -> must never wake the parent.
        Story.when(Thread.disposeDelegated(parent, disposedChild)),
        Story.emit(Provider.assistantMessage(disposedChild, "DISPOSED_SHOULD_NOT_WAKE")),
        Story.emit(Provider.turnCompleted(disposedChild)),
        Story.runs(parent, ["completed"]),

        // Failed child wakes the idle parent with [failed] and its error text.
        Story.emit(Provider.turnFailed(failedChild, { message: "TESTS_FAILED_17" })),
        Story.turnStarts(parent, /\[failed\][\s\S]*TESTS_FAILED_17/),

        // Interrupted child ends while that wake runs -> waits and wakes next with [interrupted].
        Story.emit(Provider.turnInterrupted(interruptedChild)),
        Story.emit(Provider.turnCompleted(parent)),
        Story.turnStarts(parent, /\[interrupted\]/),
        Story.emit(Provider.turnCompleted(parent)),

        // Completed child wakes with [completed] and its answer.
        Story.emit(Provider.assistantMessage(okChild, "PATCH_OK")),
        Story.emit(Provider.turnCompleted(okChild)),
        Story.turnStarts(parent, /\[completed\][\s\S]*PATCH_OK/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.runs(parent, ["completed", "completed", "completed", "completed"]),
        Story.projection(parent, (p) => {
          const byChild = new Map(p.subagents.map((task) => [task.prompt, task]));
          assert.equal(byChild.get("check fail")?.status, "failed");
          assert.equal(byChild.get("check fail")?.completionDelivery?.state, "delivered");
          assert.equal(byChild.get("check stop")?.status, "interrupted");
          assert.equal(byChild.get("check stop")?.completionDelivery?.state, "delivered");
          assert.equal(byChild.get("check ok")?.status, "completed");
          assert.equal(byChild.get("check ok")?.completionDelivery?.state, "delivered");
          assert.equal(byChild.get("check cancel")?.completionDelivery?.state, "disposed");
          assert.isFalse(
            p.messages.some((message) => message.text.includes("DISPOSED_SHOULD_NOT_WAKE")),
          );
        }),
      );
    },
  );

  it.effect(
    "delivers a steered completion exactly once when the parent turn fails mid-steer",
    () => {
      const parent = Thread.ref("steer-fail-parent");
      const child = Thread.ref("steer-fail-child");
      return story(
        Story.runningTurn(parent, "delegate work"),
        Story.when(Thread.delegate(parent, "run job", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /run job/),

        // Child finishes while parent is still running; steer suspends at the provider boundary.
        Story.emit(Provider.assistantMessage(child, "STEER_SURVIVED_FAIL")),
        Story.emit(Provider.turnCompleted(child)),
        Story.call(Provider.steerTurn, { threadId: parent }),

        // Parent's turn fails before the steer lands and the provider rejects the late steer.
        Story.emit(Provider.turnFailed(parent, { message: "upstream 503" })),
        Story.fail(Provider.steerTurn, Provider.steerError("turn failed")),

        // Parent wakes exactly once with the child's result (no duplicate and no outbox retry stall).
        Story.turnStarts(parent, /\[completed\][\s\S]*STEER_SURVIVED_FAIL/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(parent, ["failed", "completed"]),
        Story.projection(parent, (p) => {
          const wakes = p.messages.filter((message) => message.delegatedCompletion !== undefined);
          assert.lengthOf(wakes, 1);
          assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect("respects intentional Stop when a steered delegated completion is in flight", () => {
    const parent = Thread.ref("steer-stop-parent");
    const child = Thread.ref("steer-stop-child");
    return story(
      Story.runningTurn(parent, "delegate work"),
      Story.when(Thread.delegate(parent, "run job", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /run job/),

      Story.emit(Provider.assistantMessage(child, "STOP_MUST_SUPPRESS")),
      Story.emit(Provider.turnCompleted(child)),
      Story.call(Provider.steerTurn, { threadId: parent }),

      // User stops the parent while the steer is still in flight.
      Story.when(Thread.stop(parent)),
      Story.turnInterrupts(parent),
      Story.fail(Provider.steerTurn, Provider.steerError("turn interrupted")),

      Story.runs(parent, ["interrupted"]),
      Story.projection(parent, (p) => {
        assert.equal(p.runs[0]?.delegatedCompletion?.disposition, "stopped");
        assert.equal(p.subagents[0]?.completionDelivery?.state, "disposed");
      }),
    );
  });

  it.effect(
    "preserves a pending sibling delegate when a wake run is interrupted without holdQueue",
    () => {
      const parent = Thread.ref("partial-interrupt-parent");
      const first = Thread.ref("partial-interrupt-first");
      const second = Thread.ref("partial-interrupt-second");
      return story(
        Story.runningTurn(parent, "spawn two workers"),
        Story.when(Thread.delegate(parent, "worker one", { as: first, completionWake: "always" })),
        Story.turnStarts(first, /worker one/),
        Story.when(Thread.delegate(parent, "worker two", { as: second, completionWake: "always" })),
        Story.turnStarts(second, /worker two/),
        Story.emit(Provider.turnCompleted(parent)),

        // First finishes and starts a wake run; second finishes while that wake is running.
        Story.emit(Provider.assistantMessage(first, "FIRST_RESULT")),
        Story.emit(Provider.turnCompleted(first)),
        Story.turnStarts(parent, /FIRST_RESULT/),
        Story.emit(Provider.assistantMessage(second, "SECOND_RESULT")),
        Story.emit(Provider.turnCompleted(second)),

        // Interrupting only the wake run (holdQueue: false) disposes first but delivers second.
        Story.when(Thread.interrupt(parent, { holdQueue: false })),
        Story.turnInterrupts(parent),
        Story.turnStarts(parent, /\[completed\][\s\S]*SECOND_RESULT/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.runs(parent, ["completed", "interrupted", "completed"]),
        Story.projection(parent, (p) => {
          const byPrompt = new Map(p.subagents.map((task) => [task.prompt, task]));
          assert.equal(byPrompt.get("worker one")?.completionDelivery?.state, "disposed");
          assert.equal(byPrompt.get("worker two")?.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect(
    "retries a delegated completion wake once after a transient start failure without false delivery",
    () => {
      const parent = Thread.ref("wake-retry-parent");
      const child = Thread.ref("wake-retry-child");
      return story(
        Story.runningTurn(parent, "delegate work"),
        Story.when(Thread.delegate(parent, "run task", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /run task/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "TRANSIENT_WAKE_RESULT")),
        Story.emit(Provider.turnCompleted(child)),

        // First wake fails before prompt reaches the provider -> must not be falsely marked delivered.
        Story.call(Provider.startTurn, { threadId: parent, text: /TRANSIENT_WAKE_RESULT/ }),
        Story.fail(Provider.startTurn, Provider.startError("transient start failure")),

        // Bounded retry wakes the parent and delivers the result.
        Story.turnStarts(parent, /TRANSIENT_WAKE_RESULT/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.runs(parent, ["completed", "failed", "completed"]),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect(
    "stops retrying a repeatedly failing delegated wake without falsely marking it delivered",
    () => {
      const parent = Thread.ref("wake-bounded-parent");
      const child = Thread.ref("wake-bounded-child");
      return story(
        Story.runningTurn(parent, "delegate work"),
        Story.when(Thread.delegate(parent, "run task", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /run task/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "BOUNDED_RETRY_RESULT")),
        Story.emit(Provider.turnCompleted(child)),

        // Attempt 1 fails before prompt delivery -> triggers 1 bounded retry.
        Story.call(Provider.startTurn, { threadId: parent, text: /BOUNDED_RETRY_RESULT/ }),
        Story.fail(
          Provider.startTurn,
          Provider.startError("prompt refused", { refusedBeforePrompt: true }),
        ),

        // Attempt 2 also fails before prompt delivery -> stops retrying, surfaces failure, stays pending.
        Story.call(Provider.startTurn, { threadId: parent, text: /BOUNDED_RETRY_RESULT/ }),
        Story.fail(
          Provider.startTurn,
          Provider.startError("prompt refused", { refusedBeforePrompt: true }),
        ),

        Story.runs(parent, ["completed", "failed", "failed"]),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "pending");
          assert.isNull(p.runs[0]?.delegatedCompletion?.delivery ?? null);
          assert.isTrue(p.turnItems.some((item) => item.type === "error"));
        }),
      );
    },
  );

  it.effect(
    "does not retry or falsely acknowledge a permanent refusal before prompt delivery",
    () => {
      const parent = Thread.ref("wake-perm-parent");
      const child = Thread.ref("wake-perm-child");
      return story(
        Story.runningTurn(parent, "delegate work"),
        Story.when(Thread.delegate(parent, "run task", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /run task/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "PERM_REFUSAL_RESULT")),
        Story.emit(Provider.turnCompleted(child)),

        // Permanent refusal with promptDropped: true -> zero retries, stays pending, failure surfaced.
        Story.turnStarts(parent, /PERM_REFUSAL_RESULT/),
        Story.emit(
          Provider.turnFailed(parent, {
            message: "permission denied",
            class: "permission_error",
            promptDropped: true,
          }),
        ),

        Story.runs(parent, ["completed", "failed"]),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "pending");
          assert.isNull(p.runs[0]?.delegatedCompletion?.delivery ?? null);
          assert.isTrue(
            p.turnItems.some(
              (item) => item.type === "error" && item.failure.class === "permission_error",
            ),
          );
        }),
      );
    },
  );

  it.effect.each(["completed", "failed"] as const)(
    "reconciles an unacknowledged settled_only child when the parent ends %s",
    (parentOutcome) => {
      const parent = Thread.ref(`settled-only-reconcile-${parentOutcome}-parent`);
      const child = Thread.ref(`settled-only-reconcile-${parentOutcome}-child`);
      return story(
        Story.runningTurn(parent, "blocking wait"),
        Story.when(
          Thread.delegate(parent, "wait task", { as: child, completionWake: "settled_only" }),
        ),
        Story.turnStarts(child, /wait task/),

        // Child finishes just before the parent ends without acknowledging the result.
        Story.emit(Provider.assistantMessage(child, "UNREAD_BLOCKING_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "completed");
          assert.isUndefined(p.subagents[0]?.completionDelivery);
        }),

        Story.emit(
          parentOutcome === "completed"
            ? Provider.turnCompleted(parent)
            : Provider.turnFailed(parent, { message: "upstream 502" }),
        ),
        Story.turnStarts(parent, /UNREAD_BLOCKING_RESULT/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.runs(parent, [parentOutcome, "completed"]),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionWake, "always");
          assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect(
    "does not duplicate feedback when an already-acknowledged settled_only child's parent completes",
    () => {
      const parent = Thread.ref("settled-only-acked-parent");
      const child = Thread.ref("settled-only-acked-child");
      return story(
        Story.runningTurn(parent, "blocking wait"),
        Story.when(
          Thread.delegate(parent, "wait task", { as: child, completionWake: "settled_only" }),
        ),
        Story.turnStarts(child, /wait task/),

        Story.emit(Provider.assistantMessage(child, "ALREADY_READ_BLOCKING")),
        Story.emit(Provider.turnCompleted(child)),
        Story.when(Thread.acknowledgeDelegated(parent, child)),

        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(parent, ["completed"]),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "acknowledged");
          assert.isFalse(p.messages.some((message) => message.delegatedCompletion !== undefined));
        }),
      );
    },
  );

  it.effect(
    "releases another cohort's unaccepted steer and siblings when interrupting a wake without holdQueue",
    () => {
      const parent = Thread.ref("cross-cohort-interrupt-parent");
      const childA = Thread.ref("cross-cohort-a");
      const childB1 = Thread.ref("cross-cohort-b1");
      const childB2 = Thread.ref("cross-cohort-b2");
      return story(
        // Cohort A (run 1) delegates childA and finishes.
        Story.runningTurn(parent, "cohort A"),
        Story.when(Thread.delegate(parent, "task A", { as: childA, completionWake: "always" })),
        Story.turnStarts(childA, /task A/),
        Story.emit(Provider.turnCompleted(parent)),

        // Cohort B (run 2) delegates childB1 and childB2 and finishes.
        Story.when(Thread.send(parent, "cohort B")),
        Story.turnStarts(parent, "cohort B"),
        Story.when(Thread.delegate(parent, "task B1", { as: childB1, completionWake: "always" })),
        Story.turnStarts(childB1, /task B1/),
        Story.when(Thread.delegate(parent, "task B2", { as: childB2, completionWake: "always" })),
        Story.turnStarts(childB2, /task B2/),
        Story.emit(Provider.turnCompleted(parent)),

        // Cohort A finishes -> wake run 3 starts on parent.
        Story.emit(Provider.assistantMessage(childA, "COHORT_A_RESULT")),
        Story.emit(Provider.turnCompleted(childA)),
        Story.turnStarts(parent, /COHORT_A_RESULT/),

        // While Cohort A's wake runs, Cohort B1 steers onto it (unaccepted) and B2 finishes pending.
        Story.emit(Provider.assistantMessage(childB1, "COHORT_B1_RESULT")),
        Story.emit(Provider.turnCompleted(childB1)),
        Story.call(Provider.steerTurn, { threadId: parent }),
        Story.emit(Provider.assistantMessage(childB2, "COHORT_B2_RESULT")),
        Story.emit(Provider.turnCompleted(childB2)),

        // Interrupting Cohort A's wake without holdQueue disposes A but releases B1 and sibling B2.
        Story.when(Thread.interrupt(parent, { holdQueue: false })),
        Story.turnInterrupts(parent),
        // Even if the stale steer returns late after interrupt, B1 and B2 must still be delivered once.
        Story.succeed(Provider.steerTurn),

        Story.turnStarts(parent, /COHORT_B1_RESULT/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.turnStarts(parent, /COHORT_B2_RESULT/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.runs(parent, ["completed", "completed", "interrupted", "completed", "completed"]),
        Story.projection(parent, (p) => {
          const byPrompt = new Map(p.subagents.map((task) => [task.prompt, task]));
          assert.equal(byPrompt.get("task A")?.completionDelivery?.state, "disposed");
          assert.equal(byPrompt.get("task B1")?.completionDelivery?.state, "delivered");
          assert.equal(byPrompt.get("task B2")?.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect(
    "does not revive another cohort's unaccepted steer when interrupting a wake with holdQueue",
    () => {
      const parent = Thread.ref("cross-cohort-hold-parent");
      const childA = Thread.ref("cross-cohort-hold-a");
      const childB1 = Thread.ref("cross-cohort-hold-b1");
      const childB2 = Thread.ref("cross-cohort-hold-b2");
      return story(
        Story.runningTurn(parent, "cohort A"),
        Story.when(Thread.delegate(parent, "task A", { as: childA, completionWake: "always" })),
        Story.turnStarts(childA, /task A/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.send(parent, "cohort B")),
        Story.turnStarts(parent, "cohort B"),
        Story.when(Thread.delegate(parent, "task B1", { as: childB1, completionWake: "always" })),
        Story.turnStarts(childB1, /task B1/),
        Story.when(Thread.delegate(parent, "task B2", { as: childB2, completionWake: "always" })),
        Story.turnStarts(childB2, /task B2/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(childA, "COHORT_A_HOLD")),
        Story.emit(Provider.turnCompleted(childA)),
        Story.turnStarts(parent, /COHORT_A_HOLD/),

        Story.emit(Provider.assistantMessage(childB1, "COHORT_B1_HOLD")),
        Story.emit(Provider.turnCompleted(childB1)),
        Story.call(Provider.steerTurn, { threadId: parent }),
        Story.emit(Provider.assistantMessage(childB2, "COHORT_B2_HOLD")),
        Story.emit(Provider.turnCompleted(childB2)),

        // Intentional stop with holdQueue: true disposes both cohorts and must not revive B.
        Story.when(Thread.interrupt(parent, { holdQueue: true })),
        Story.turnInterrupts(parent),
        Story.fail(Provider.steerTurn, Provider.steerError("turn interrupted")),

        Story.runs(parent, ["completed", "completed", "interrupted"]),
        Story.projection(parent, (p) => {
          const byPrompt = new Map(p.subagents.map((task) => [task.prompt, task]));
          assert.equal(p.runs[0]?.delegatedCompletion?.disposition, "stopped");
          assert.equal(p.runs[1]?.delegatedCompletion?.disposition, "stopped");
          assert.equal(byPrompt.get("task A")?.completionDelivery?.state, "disposed");
          assert.equal(byPrompt.get("task B1")?.completionDelivery?.state, "disposed");
          assert.equal(byPrompt.get("task B2")?.completionDelivery?.state, "disposed");
        }),
      );
    },
  );
});
