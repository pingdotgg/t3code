import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import { MessageId, NodeId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const remoteChild = {
  environmentId: EnvironmentId.make("box"),
  threadId: Thread.ref("remote"),
  label: "Box",
};

describe("Spec: Delegated Completion Delivery", () => {
  const story = Story.make({ name: "delegated-completion" });

  const referenceStory = Story.make({
    name: "delegated-references",
    providers: { codex: { prefersMessageReferences: true } },
  });

  const taskReference = /^.*task_status .*"taskId":"node:delegated-task:[^"]+"}$/;

  it.effect("waits for an unread child steer before waking the parent", () => {
    const parent = Thread.ref("steer-parent");
    const child = Thread.ref("steer-child");
    return story(
      Story.runningTurn(parent, "delegate a review"),
      Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
      Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "DIFF_REVIEWED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /DIFF_REVIEWED/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.send(child, "review the follow-up")),
      Story.turnStarts(child, "review the follow-up"),
      Story.when(Thread.steer(child, "check the tests too")),
      Story.call(Provider.steerTurn, { threadId: child }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(child, { status: "pending" })),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(child, "check the tests too"),
      Story.projection(parent, (p) => {
        assert.lengthOf(p.subagents, 2);
        assert.isNull(p.subagents[1]?.result);
      }),
      Story.emit(Provider.assistantMessage(child, "TESTS_REVIEWED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /TESTS_REVIEWED/),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });

  it.effect(
    "wakes an idle parent when an async delegated child finishes and marks delivery delivered",
    () => {
      const parent = Thread.ref("wake-parent");
      const child = Thread.ref("wake-child");
      return referenceStory(
        Story.runningTurn(parent, "delegate a review"),
        Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /review diff/),

        // Parent finishes its own turn while the child is still running.
        Story.emit(Provider.turnCompleted(parent)),

        // Child produces its answer and completes -> continuation worker automatically wakes parent.
        Story.emit(Provider.assistantMessage(child, "FOUND_BUG_42")),
        Story.emit(Provider.turnCompleted(child)),

        Story.turnStarts(parent, taskReference),
        Story.emit(Provider.turnCompleted(parent)),

        Story.runs(parent, ["completed", "completed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.status, "completed");
          assert.equal(task.result, "FOUND_BUG_42");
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
      return referenceStory(
        Story.runningTurn(parent, "spawn two workers"),
        Story.when(Thread.delegate(parent, "worker one", { as: first, completionWake: "always" })),
        Story.turnStarts(first, /worker one/),

        Story.when(Thread.delegate(parent, "worker two", { as: second, completionWake: "always" })),
        Story.turnStarts(second, /worker two/),

        // First child finishes while parent is running; provider declines live steer -> queues wake.
        Story.emit(Provider.assistantMessage(first, "RESULT_ONE")),
        Story.emit(Provider.turnCompleted(first)),
        Story.call(Provider.steerTurn, {
          threadId: parent,
          text: taskReference,
          delegatedCompletion: true,
        }),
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

  it.effect.each(["interrupt", "stop"] as const)(
    "[#64596] a shared remote reply survives a turn interrupt but not Stop (%s)",
    (action) => {
      const parent = Thread.ref("shared-reply");
      const answer = RunId.make("run:answer");
      const stop = action === "stop";
      return story(
        Story.runningTurn(parent, "ask about docs"),
        Story.when(Thread.delegate(parent, "docs", { remoteChild })),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.send(parent, "ask about tests")),
        Story.turnStarts(parent),
        Story.when(Thread.delegate(parent, "tests", { remoteChild })),

        // Both follow-ups landed in one remote turn. The second caller claims its reply first.
        Story.when(Thread.completeRemoteDelegated(parent, 1, answer, "BOTH_DONE")),
        Story.call(Provider.steerTurn, { threadId: parent, delegatedCompletion: true }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.when(Thread.completeRemoteDelegated(parent, 0, answer, "BOTH_DONE")),
        Story.when(Thread.interrupt(parent, { holdQueue: stop })),
        Story.turnInterrupts(parent),
        ...(stop
          ? []
          : [Story.turnStarts(parent, /BOTH_DONE/), Story.emit(Provider.turnCompleted(parent))]),
        Story.projection(parent, ({ subagents }) => {
          assert.deepEqual(
            subagents.map((task) => task.completionDelivery?.state),
            [stop ? "disposed" : "delivered", "disposed"],
          );
        }),
      );
    },
  );

  it.effect(
    "[#64596] an interrupted wake hands its shared remote reply back to its parent run",
    () => {
      const parent = Thread.ref("shared-wake-reply");
      const answer = RunId.make("run:answer");
      return story(
        Story.runningTurn(parent, "ask about docs and build"),
        Story.when(Thread.delegate(parent, "docs", { remoteChild })),
        Story.when(Thread.delegate(parent, "build", { remoteChild })),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(
          Thread.completeRemoteDelegated(parent, 1, RunId.make("run:build"), "BUILD_DONE"),
        ),
        Story.turnStarts(parent, /BUILD_DONE/),
        Story.when(Thread.delegate(parent, "tests", { remoteChild })),

        // The wake's own follow-up claims the reply that the first run also waits for.
        Story.when(Thread.completeRemoteDelegated(parent, 2, answer, "BOTH_DONE")),
        Story.call(Provider.steerTurn, { threadId: parent, delegatedCompletion: true }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.when(Thread.completeRemoteDelegated(parent, 0, answer, "BOTH_DONE")),
        Story.when(Thread.interrupt(parent, { holdQueue: false })),
        Story.turnInterrupts(parent),
        Story.turnStarts(parent, /BOTH_DONE/),
        Story.emit(Provider.turnCompleted(parent)),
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

  it.effect.each([
    { action: "interrupting a later turn keeps", stop: false, rows: ["running"] },
    { action: "Stop on a later turn ends", stop: true, rows: ["interrupted"] },
  ])("[#64706] $action the row of a task an earlier turn delegated", ({ stop, rows }) => {
    const parent = Thread.ref(`interrupt-later-parent-${stop}`);
    const child = Thread.ref(`interrupt-later-child-${stop}`);
    return story(
      Story.runningTurn(parent, "delegate a review"),
      Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /review diff/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.send(parent, "something else")),
      Story.turnStarts(parent, "something else"),

      Story.when(Thread.interrupt(parent, { holdQueue: stop })),
      Story.turnInterrupts(parent),
      ...(stop ? [Story.turnInterrupts(child)] : []),
      Story.runs(parent, ["completed", "interrupted"]),
      Story.projection(parent, (p) => {
        assert.deepEqual(
          p.turnItems.flatMap((item) => (item.type === "subagent" ? [item.status] : [])),
          rows,
        );
      }),
      ...(stop
        ? []
        : [
            Story.emit(Provider.assistantMessage(child, "DIFF_REVIEWED")),
            Story.emit(Provider.turnCompleted(child)),
            Story.turnStarts(parent, /DIFF_REVIEWED/),
            Story.emit(Provider.turnCompleted(parent)),
          ]),
    );
  });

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
});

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

  it.effect(
    "[#63204] holds a follow-up whose awaited command a restart cut after a later follow-up",
    () => {
      const parent = Thread.ref("cut-wait-parent");
      const child = Thread.ref("cut-wait-child");
      return autoContinueStory(
        Story.runningTurn(parent, "delegate the build"),
        Story.when(Thread.delegate(parent, "get ready", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /get ready/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(child, "READY")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /READY/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.send(child, "build and wait")),
        Story.turnStarts(child, "build and wait"),
        Story.emit(
          Provider.backgroundTasks(child, [{ taskId: "build", kind: "command", awaited: true }]),
        ),
        Story.emit(Provider.assistantMessage(child, "INTERIM")),
        Story.emit(Provider.turnCompleted(child)),

        Story.when(Thread.send(child, "one more note")),
        Story.turnStarts(child, "one more note"),
        Story.emit(Provider.assistantMessage(child, "NOTED")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /NOTED/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.reconcile("startup"),
        Story.turnStarts(child, /build/),
        Story.projection(parent, (p) => {
          assert.deepEqual(
            p.subagents.map((task) => task.result),
            ["READY", null, "NOTED"],
          );
        }),
        Story.emit(Provider.assistantMessage(child, "FINAL")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /FINAL/),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect.each([
    { asked: "only the first follow-up", first: { required: ["built"] }, second: undefined },
    { asked: "only the second follow-up", first: undefined, second: { required: ["note"] } },
  ])(
    "[#65222] a cut command's rerun owes its own follow-up's result when $asked asked for one",
    ({ first, second }) => {
      const parent = Thread.ref("cut-schema-parent");
      const child = Thread.ref("cut-schema-child");
      return autoContinueStory(
        Story.runningTurn(parent, "delegate the build"),
        Story.when(Thread.delegate(parent, "get ready", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /get ready/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(child, "READY")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /READY/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(
          Thread.send(child, "build and wait", first === undefined ? {} : { outputSchema: first }),
        ),
        Story.turnStarts(child, /build and wait/),
        Story.emit(
          Provider.backgroundTasks(child, [{ taskId: "build", kind: "command", awaited: true }]),
        ),
        Story.emit(Provider.assistantMessage(child, "INTERIM")),
        Story.emit(Provider.turnCompleted(child)),

        Story.when(
          Thread.send(child, "one more note", second === undefined ? {} : { outputSchema: second }),
        ),
        Story.turnStarts(child, /one more note/),
        Story.emit(Provider.assistantMessage(child, "NOTED")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /NOTED/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.reconcile("startup"),
        Story.turnStarts(child, /build/),
        Story.projection(child, (p) => {
          const rerun = p.runs.find((run) => run.restartContinuationOfRunId !== undefined);
          assert.isDefined(rerun);
          assert.deepEqual(rerun.outputSchema, first);
        }),
        Story.emit(Provider.assistantMessage(child, "FINAL")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /FINAL/),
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
    "stopping a delegated child with a queued message does not report the task ended until discarded",
    () => {
      const parent = Thread.ref("stop-race-parent");
      const child = Thread.ref("stop-race-child");
      return noContinueStory(
        Story.runningTurn(parent, "Delegate the work"),
        Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(parent)),

        // User queues a follow-up in the child pane, then presses Stop there.
        Story.when(
          Thread.queue(child, "Actually, do it this way"),
          Thread.interrupt(child, { holdQueue: true }),
        ),
        Story.turnInterrupts(child),
        Story.runs(child, ["interrupted", "queued:held"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.notInclude(["completed", "failed", "cancelled", "interrupted"], task.status);
          assert.isFalse(
            p.messages.some((message) => message.delegatedCompletion?.taskIds.includes(task.id)),
          );
        }),

        // Discarding the held message leaves the stopped run as the task's result.
        Story.when(Thread.cancelQueued(child)),
        Story.turnStarts(parent),
        Story.emit(Provider.turnCompleted(parent)),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "interrupted");
        }),
      );
    },
  );

  it.effect(
    "stopping a usage-limited delegated child with a queued agent follow-up settles the parent task",
    () => {
      const parent = Thread.ref("stop-limit-agent-parent");
      const child = Thread.ref("stop-limit-agent-child");
      return noContinueStory(
        Story.runningTurn(parent, "Delegate the work"),
        Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(parent)),

        // An agent follow-up (no delegatedTaskId) is queued while the child hits its usage limit.
        Story.when(
          Thread.queue(child, "Check one more case", {
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
        Story.emit(
          Provider.turnFailed(child, {
            message: "Usage limit reached",
            class: "usage_limit",
            code: "usage_limit",
            resetInMs: 60 * 60_000,
          }),
        ),
        Story.runs(child, ["failed", "queued"]),

        // Stopping the child holds the queued agent run, so the parent must receive the failure.
        Story.when(Thread.stop(child)),
        Story.runs(child, ["failed", "queued:held"]),
        Story.turnStarts(parent),
        Story.emit(Provider.turnCompleted(parent)),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.status, "failed");
          assert.isTrue(
            p.messages.some((message) => message.delegatedCompletion?.taskIds.includes(task.id)),
          );
        }),
      );
    },
  );

  it.effect("a delegated child that fails to start reaches its parent after a failed read", () => {
    const parent = Thread.ref("terminal-retry-parent");
    const child = Thread.ref("terminal-retry-child");
    const childError = "Failed to initialize session: No space left on device";
    let failNextRead = false;
    const retryStory = Story.make({
      name: "delegated-terminal-retry",
      providers: { codex: { driver: "codex", scriptEnsureThread: true } },
      wrapProjectionStore: (store) => ({
        ...store,
        getThreadRecords: Effect.fn("test.getThreadRecords")(function* (threadId, fields, filter) {
          if (failNextRead && filter?.subagentChildThreadIds !== undefined) {
            failNextRead = false;
            return yield* new ProjectionStore.ProjectionStoreReadError({ threadId });
          }
          return yield* store.getThreadRecords(threadId, fields, filter);
        }),
      }),
    });
    return retryStory(
      Story.when(Thread.create(parent), Thread.send(parent, "Delegate a review")),
      Story.call(Provider.ensureThread, { threadId: parent }),
      Story.succeed(Provider.ensureThread),
      Story.turnStarts(parent, "Delegate a review"),

      Story.when(
        Thread.delegate(parent, "Review the change", { as: child, completionWake: "always" }),
      ),
      Story.call(Provider.ensureThread, { threadId: child }),
      Story.projection(parent, () => {
        failNextRead = true;
      }),
      // Child startup attempts fail until retries exhaust, and the first parent lookup fails once.
      Story.fail(Provider.ensureThread, Provider.ensureThreadError(new Error(childError))),
      ...[1, 2, 4, 8].flatMap((seconds) => [
        Story.advance(`${seconds} seconds`),
        Story.call(Provider.ensureThread, { threadId: child }),
        Story.fail(Provider.ensureThread, Provider.ensureThreadError(new Error(childError))),
      ]),
      Story.emit(Provider.turnCompleted(parent)),
      Story.advance("30 seconds"),

      Story.turnStarts(parent),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, (p) => {
        assert.isFalse(failNextRead, "the injected read failed once");
        const task = p.subagents[0];
        assert.isDefined(task);
        assert.equal(task.status, "failed");
        assert.equal(task.result, childError);
        assert.isTrue(
          p.messages.some((message) => message.delegatedCompletion?.taskIds.includes(task.id)),
        );
      }),
    );
  });

  it.effect(
    "retries a delegated completion wake after backoff when the delivery run fails before its prompt lands",
    () => {
      const parent = Thread.ref("wake-retry-parent");
      const child = Thread.ref("wake-retry-child");
      const startStory = Story.make({ name: "delegated-wake-start-retry" });
      return startStory(
        Story.runningTurn(parent, "Delegate work"),
        Story.when(Thread.delegate(parent, "Run checks", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /Run checks/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "CHECKS_PASSED")),
        Story.emit(Provider.turnCompleted(child)),

        // First wake run fails before the provider accepts the prompt.
        Story.call(Provider.startTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
        Story.fail(Provider.startTurn, Provider.startError("transient session busy")),

        // Still claimed (not falsely marked delivered) while waiting for backoff.
        Story.runs(parent, ["completed", "failed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.completionDelivery?.state, "claimed");
        }),

        // After 5s backoff, the retry wake starts and delivers the child result.
        Story.advance("5 seconds"),
        Story.turnStarts(parent, /CHECKS_PASSED/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.runs(parent, ["completed", "failed", "completed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect(
    "stops retrying a delegated completion wake after the retry budget is exhausted",
    () => {
      const parent = Thread.ref("wake-retry-cap-parent");
      const child = Thread.ref("wake-retry-cap-child");
      const capStory = Story.make({ name: "delegated-wake-start-retry-cap" });
      return capStory(
        Story.runningTurn(parent, "Delegate work"),
        Story.when(Thread.delegate(parent, "Run checks", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /Run checks/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "CHECKS_PASSED")),
        Story.emit(Provider.turnCompleted(child)),

        // Attempt 1 fails -> 5s backoff.
        Story.call(Provider.startTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
        Story.fail(
          Provider.startTurn,
          Provider.startError("transient failure 1", { refusedBeforePrompt: true }),
        ),
        Story.advance("5 seconds"),

        // Attempt 2 fails -> 30s backoff.
        Story.call(Provider.startTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
        Story.fail(
          Provider.startTurn,
          Provider.startError("transient failure 2", { refusedBeforePrompt: true }),
        ),
        Story.advance("30 seconds"),

        // Attempt 3 fails -> budget exhausted, no further retry.
        Story.call(Provider.startTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
        Story.fail(
          Provider.startTurn,
          Provider.startError("transient failure 3", { refusedBeforePrompt: true }),
        ),
        Story.advance("10 minutes"),

        Story.runs(parent, ["completed", "failed", "failed", "failed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect(
    "does not retry a delegated completion wake that failed after the provider accepted its prompt",
    () => {
      const parent = Thread.ref("wake-delivered-fail-parent");
      const child = Thread.ref("wake-delivered-fail-child");
      const deliveredFailStory = Story.make({ name: "delegated-wake-delivered-fail" });
      return deliveredFailStory(
        Story.runningTurn(parent, "Delegate work"),
        Story.when(Thread.delegate(parent, "Run checks", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /Run checks/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "CHECKS_PASSED")),
        Story.emit(Provider.turnCompleted(child)),

        Story.turnStarts(parent, /CHECKS_PASSED/),
        Story.emit(Provider.turnFailed(parent, { message: "mid-turn provider failure" })),
        Story.advance("1 minute"),

        Story.runs(parent, ["completed", "failed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect("keeps a finished delegate's session until its detached command ends", () => {
    let commandRunning = true;
    const detachedCommandStory = Story.make({
      name: "delegate-detached-command",
      providers: {
        codex: {
          capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
          backgroundTasksEndWithProcess: true,
          idleTimeoutMs: 30 * 60_000,
          hasPendingBackgroundWork: Effect.succeed(false),
          hasRunningDetachedCommand: Effect.sync(() => commandRunning),
        },
      },
    });
    const parent = Thread.ref("detached-command-parent");
    const child = Thread.ref("detached-command-child");
    return detachedCommandStory(
      Story.runningTurn(parent, "delegate a build"),
      Story.when(Thread.delegate(parent, "start build", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /start build/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(
        Provider.turnItem(child, {
          id: "build",
          type: "command_execution",
          status: "running",
          input: "make",
        }),
      ),
      Story.emit(Provider.assistantMessage(child, "BUILD_STARTED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /BUILD_STARTED/),
      Story.emit(Provider.turnCompleted(parent)),

      Story.when(Thread.autoSettle(child)),
      Story.rejected("OrchestratorDispatchError", /still has a running background command/),
      Story.projection(child, (p) => {
        assert.isNull(p.thread.settledAt);
        assert.lengthOf(p.providerSessions, 1);
        commandRunning = false;
      }),
      Story.when(Thread.autoSettle(child)),
      Story.projection(child, (p) => {
        assert.isNotNull(p.thread.settledAt);
        assert.isEmpty(p.providerSessions);
      }),
    );
  });

  it.effect(
    "[#58127] wakes the initiating fork (and nested fork) when reusing a parent's subagent without waking the idle original parent",
    () => {
      const parent = Thread.ref("fork-reuse-parent");
      const child = Thread.ref("fork-reuse-child");
      const fork = Thread.ref("fork-reuse-fork");
      const nestedFork = Thread.ref("fork-reuse-nested-fork");
      const forkStory = Story.make({
        name: "delegated-fork-reuse",
        continueThreadsAfterServerUpdate: true,
      });
      let childId: string | undefined;
      return forkStory(
        Story.runningTurn(parent, "delegate initial analysis"),
        Story.when(
          Thread.delegate(parent, "analyze repo", { as: child, completionWake: "always" }),
        ),
        Story.turnStarts(child, /analyze repo/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "INITIAL_ANALYSIS")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /INITIAL_ANALYSIS/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(parent, ["completed", "completed"]),
        Story.projection(child, (p) => {
          childId = p.thread.id;
        }),

        // Fork the idle parent, start a turn in the fork, and reuse the parent's subagent.
        Story.when(Thread.fork(parent, fork, { title: "Forked investigation" })),
        Story.when(Thread.send(fork, "follow up with subagent")),
        Story.call(Provider.forkThread, { threadId: fork }),
        Story.succeed(Provider.forkThread),
        Story.turnStarts(fork, /follow up with subagent/),

        Story.when(
          Thread.send(child, "check fork edge case", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: fork,
            deliveryIntent: "auto",
          }),
        ),
        Story.turnStarts(child, /check fork edge case/),
        Story.emit(Provider.turnCompleted(fork)),

        // Child finishes -> wakes the fork, NOT the idle original parent.
        Story.emit(Provider.assistantMessage(child, "FORK_FOLLOWUP_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(fork, /FORK_FOLLOWUP_RESULT/),
        Story.emit(Provider.turnCompleted(fork)),

        Story.runs(parent, ["completed", "completed"]),
        Story.runs(fork, ["completed", "completed"]),
        Story.projection(parent, (p) => {
          assert.lengthOf(p.subagents, 1);
          assert.equal(p.subagents[0]?.result, "INITIAL_ANALYSIS");
        }),
        Story.projection(fork, (p) => {
          assert.lengthOf(p.subagents, 1);
          assert.equal(p.subagents[0]?.childThreadId, childId);
          assert.equal(p.subagents[0]?.status, "completed");
          assert.equal(p.subagents[0]?.result, "FORK_FOLLOWUP_RESULT");
          assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
        }),
        Story.projection(child, (p) => {
          assert.equal(p.thread.lineage.parentThreadId, parent);
          assert.equal(p.thread.lineage.relationshipToParent, "subagent");
        }),

        // Fork of a fork reusing the same subagent survives restart recovery and wakes only the nested fork.
        Story.when(Thread.fork(fork, nestedFork, { title: "Nested fork" })),
        Story.when(Thread.send(nestedFork, "check nested case")),
        Story.call(Provider.forkThread, { threadId: nestedFork }),
        Story.succeed(Provider.forkThread),
        Story.turnStarts(nestedFork, /check nested case/),

        Story.when(
          Thread.send(child, "nested fork follow-up", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: nestedFork,
            deliveryIntent: "auto",
          }),
        ),
        Story.turnStarts(child, /nested fork follow-up/),
        Story.emit(Provider.turnCompleted(nestedFork)),

        // Server restarts while child runs the nested fork's follow-up -> continues and wakes nestedFork.
        Story.reconcile("startup"),
        Story.turnStarts(child),
        Story.emit(Provider.assistantMessage(child, "NESTED_FORK_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(nestedFork, /NESTED_FORK_RESULT/),
        Story.emit(Provider.turnCompleted(nestedFork)),

        Story.runs(parent, ["completed", "completed"]),
        Story.runs(fork, ["completed", "completed"]),
        Story.runs(nestedFork, ["completed", "completed"]),

        // Original parent sending a follow-up still wakes the original parent.
        Story.when(
          Thread.send(child, "original parent follow-up", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: parent,
            deliveryIntent: "auto",
          }),
        ),
        Story.turnStarts(child, /original parent follow-up/),
        Story.emit(Provider.assistantMessage(child, "PARENT_FOLLOWUP_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /PARENT_FOLLOWUP_RESULT/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.runs(parent, ["completed", "completed", "completed"]),
        Story.runs(fork, ["completed", "completed"]),
        Story.runs(nestedFork, ["completed", "completed"]),
        Story.projection(parent, (p) => {
          assert.lengthOf(p.subagents, 2);
          assert.equal(p.subagents[1]?.result, "PARENT_FOLLOWUP_RESULT");
        }),
      );
    },
  );

  it.effect(
    "[#58127] keeps sibling subagent follow-ups on the shared parent and does not wake the parent for unrelated threads",
    () => {
      const parent = Thread.ref("sibling-and-unrelated-parent");
      const child = Thread.ref("sibling-and-unrelated-child");
      const sibling = Thread.ref("sibling-and-unrelated-sibling");
      const unrelated = Thread.ref("sibling-and-unrelated-other");
      const routingStory = Story.make({ name: "delegated-sibling-and-unrelated" });
      return routingStory(
        Story.runningTurn(parent, "spawn two siblings"),
        Story.when(Thread.delegate(parent, "worker A", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /worker A/),
        Story.when(Thread.delegate(parent, "worker B", { as: sibling, completionWake: "always" })),
        Story.turnStarts(sibling, /worker B/),
        Story.emit(Provider.turnCompleted(parent)),

        // First worker finishes and wakes parent while sibling is still running.
        Story.emit(Provider.assistantMessage(child, "WORKER_A_DONE")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /WORKER_A_DONE/),
        Story.emit(Provider.turnCompleted(parent)),

        // Sibling subagent sends a follow-up to the finished child -> counts as parent's work.
        Story.when(
          Thread.send(child, "sibling follow-up task", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: sibling,
            deliveryIntent: "auto",
          }),
        ),
        Story.turnStarts(child, /sibling follow-up task/),
        Story.emit(Provider.assistantMessage(child, "SIBLING_FOLLOWUP_DONE")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /SIBLING_FOLLOWUP_DONE/),
        Story.emit(Provider.turnCompleted(parent)),

        // Finish sibling so parent is completely idle.
        Story.emit(Provider.assistantMessage(sibling, "WORKER_B_DONE")),
        Story.emit(Provider.turnCompleted(sibling)),
        Story.turnStarts(parent, /WORKER_B_DONE/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(parent, ["completed", "completed", "completed", "completed"]),

        // An unrelated top-level thread messaging the subagent must NOT wake the idle parent (or itself).
        Story.runningTurn(unrelated, "unrelated conversation"),
        Story.when(
          Thread.send(child, "unrelated message", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: unrelated,
            deliveryIntent: "auto",
          }),
        ),
        Story.turnStarts(child, /unrelated message/),
        Story.emit(Provider.turnCompleted(unrelated)),

        Story.emit(Provider.assistantMessage(child, "UNRELATED_REPLY")),
        Story.emit(Provider.turnCompleted(child)),

        Story.runs(parent, ["completed", "completed", "completed", "completed"]),
        Story.runs(unrelated, ["completed"]),
        Story.projection(parent, (p) => {
          assert.lengthOf(p.subagents, 3);
        }),
        Story.projection(unrelated, (p) => {
          assert.lengthOf(p.subagents, 0);
        }),
        Story.projection(child, (p) => {
          assert.isUndefined(p.runs.at(-1)?.delegatedTaskId);
        }),
      );
    },
  );

  it.effect(
    "[#58127] handles unsettled fork follow-ups and fork-subagent chains without waking idle parent, and keeps composer follow-ups on the lineage parent",
    () => {
      const parent = Thread.ref("fork-edges-parent");
      const child = Thread.ref("fork-edges-child");
      const fork = Thread.ref("fork-edges-fork");
      const forkSubagent = Thread.ref("fork-edges-fork-subagent");
      const edgesStory = Story.make({ name: "delegated-fork-edge-cases" });
      return edgesStory(
        // Parent delegates child asynchronously and finishes its turn while child is still running.
        Story.runningTurn(parent, "delegate async analysis"),
        Story.when(
          Thread.delegate(parent, "initial work", { as: child, completionWake: "always" }),
        ),
        Story.turnStarts(child, /initial work/),
        Story.emit(Provider.turnCompleted(parent)),

        // Fork the parent BEFORE the child finishes (original.result === null) and queue a follow-up.
        Story.when(Thread.fork(parent, fork, { title: "Early fork" })),
        Story.when(Thread.send(fork, "queue fork work")),
        Story.call(Provider.forkThread, { threadId: fork }),
        Story.succeed(Provider.forkThread),
        Story.turnStarts(fork, /queue fork work/),
        Story.when(
          Thread.queue(child, "fork follow-up while initial unsettled", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: fork,
            explicitQueue: true,
          }),
        ),
        Story.emit(Provider.turnCompleted(fork)),

        // Initial run finishes -> settles parent's original task and wakes parent, while fork's queued run starts.
        Story.emit(Provider.assistantMessage(child, "INITIAL_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /INITIAL_RESULT/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.turnStarts(child, /fork follow-up while initial unsettled/),

        // Fork's queued follow-up finishes -> wakes ONLY fork, never parent.
        Story.emit(Provider.assistantMessage(child, "FORK_QUEUED_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(fork, /FORK_QUEUED_RESULT/),
        Story.emit(Provider.turnCompleted(fork)),

        Story.runs(parent, ["completed", "completed"]),
        Story.runs(fork, ["completed", "completed"]),
        Story.projection(parent, (p) => {
          assert.lengthOf(p.subagents, 1);
          assert.equal(p.subagents[0]?.result, "INITIAL_RESULT");
        }),
        Story.projection(fork, (p) => {
          assert.lengthOf(p.subagents, 1);
          assert.equal(p.subagents[0]?.result, "FORK_QUEUED_RESULT");
        }),

        // The user's own composer send on the child belongs to its lineage parent, even after the fork used it.
        Story.when(
          Thread.send(child, "direct user composer follow-up", {
            createdBy: "user",
            creationSource: "web",
          }),
        ),
        Story.turnStarts(child, /direct user composer follow-up/),
        Story.emit(Provider.assistantMessage(child, "USER_COMPOSER_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /USER_COMPOSER_RESULT/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.runs(parent, ["completed", "completed", "completed"]),
        Story.runs(fork, ["completed", "completed"]),

        // A subagent spawned by the fork (A -> B -> D) messaging child routes to B, NOT idle A.
        Story.when(Thread.send(fork, "delegate helper under fork")),
        Story.turnStarts(fork, /delegate helper under fork/),
        Story.when(
          Thread.delegate(fork, "helper under fork", {
            as: forkSubagent,
            completionWake: "always",
          }),
        ),
        Story.turnStarts(forkSubagent, /helper under fork/),
        Story.emit(Provider.turnCompleted(fork)),

        Story.when(
          Thread.send(child, "from fork subagent", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: forkSubagent,
            deliveryIntent: "auto",
          }),
        ),
        Story.turnStarts(child, /from fork subagent/),
        Story.emit(Provider.assistantMessage(child, "FORK_SUBAGENT_CHAIN_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(fork, /FORK_SUBAGENT_CHAIN_RESULT/),
        Story.emit(Provider.turnCompleted(fork)),

        Story.runs(parent, ["completed", "completed", "completed"]),
        Story.runs(fork, ["completed", "completed", "completed", "completed"]),
      );
    },
  );

  it.effect(
    "[#58127] keeps nested-subagent completion wakes and message-mode question replies on the initiating fork",
    () => {
      const parent = Thread.ref("fork-nested-parent");
      const child = Thread.ref("fork-nested-child");
      const fork = Thread.ref("fork-nested-fork");
      const grandchild = Thread.ref("fork-nested-grandchild");
      const nestedStory = Story.make({ name: "delegated-fork-nested-wake" });
      let forkTaskId: string | undefined;
      return nestedStory(
        Story.runningTurn(parent, "initial delegate"),
        Story.when(Thread.delegate(parent, "initial job", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /initial job/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(child, "INITIAL_DONE")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /INITIAL_DONE/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.fork(parent, fork, { title: "Fork with nested work" })),
        Story.when(Thread.send(fork, "run nested follow-up")),
        Story.call(Provider.forkThread, { threadId: fork }),
        Story.succeed(Provider.forkThread),
        Story.turnStarts(fork, /run nested follow-up/),
        Story.when(
          Thread.send(child, "spawn grandchild", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: fork,
            deliveryIntent: "auto",
          }),
        ),
        Story.turnStarts(child, /spawn grandchild/),
        Story.emit(Provider.turnCompleted(fork)),
        Story.projection(fork, (p) => {
          forkTaskId = p.subagents[0]?.id;
          assert.isDefined(forkTaskId);
        }),

        // Child spawns nested grandchild during fork's follow-up and ends its turn awaiting it.
        Story.when(
          Thread.delegate(child, "grandchild job", { as: grandchild, completionWake: "always" }),
        ),
        Story.turnStarts(grandchild, /grandchild job/),
        Story.emit(Provider.turnCompleted(child)),
        // Its requests roll up to the fork even when the shared child later runs the parent's work.
        Story.shell(grandchild, (shell) => {
          assert.equal(shell.parentTaskOwnerThreadId, fork);
        }),

        // Grandchild finishes -> wakes child with delegatedCompletion carrying fork's task id.
        Story.emit(Provider.assistantMessage(grandchild, "GRANDCHILD_DONE")),
        Story.emit(Provider.turnCompleted(grandchild)),
        Story.turnStarts(child, /GRANDCHILD_DONE/),
        Story.projection(child, (p) => {
          assert.equal(p.runs.at(-1)?.delegatedTaskId, forkTaskId);
        }),

        // Child asks a message-mode question during the nested wake run, then completes.
        Story.emit(
          Provider.userInputRequest(child, {
            id: "nested-wake-q",
            responseMode: "message",
            questions: [{ id: "q1", header: "Choice", question: "Proceed?", options: [] }],
          }),
        ),
        Story.emit(Provider.assistantMessage(child, "NEEDS_ANSWER")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(fork, /NEEDS_ANSWER/),
        Story.emit(Provider.turnCompleted(fork)),

        // Answering the message-mode question from the nested wake run wakes fork, NOT idle parent.
        Story.when(Thread.respond(child, "nested-wake-q", { answers: { q1: "Proceed" } })),
        Story.turnStarts(child, /Proceed/),
        Story.emit(Provider.assistantMessage(child, "AFTER_ANSWER_DONE")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(fork, /AFTER_ANSWER_DONE/),
        Story.emit(Provider.turnCompleted(fork)),

        Story.runs(parent, ["completed", "completed"]),
        Story.runs(fork, ["completed", "completed", "completed"]),
      );
    },
  );

  // A fork's follow-up on the shared child starts an async grandchild and ends its turn awaiting it.
  const forkGrandchildSetup = (prefix: string, forkTask: { id?: string | undefined }) => {
    const parent = Thread.ref(`${prefix}-parent`);
    const child = Thread.ref(`${prefix}-child`);
    const fork = Thread.ref(`${prefix}-fork`);
    const grandchild = Thread.ref(`${prefix}-grandchild`);
    const steps = [
      Story.runningTurn(parent, "initial delegate"),
      Story.when(Thread.delegate(parent, "initial job", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /initial job/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "INITIAL_DONE")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /INITIAL_DONE/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.fork(parent, fork, { title: "Fork with nested work" })),
      Story.when(Thread.send(fork, "run nested follow-up")),
      Story.call(Provider.forkThread, { threadId: fork }),
      Story.succeed(Provider.forkThread),
      Story.turnStarts(fork, /run nested follow-up/),
      Story.when(
        Thread.send(child, "spawn grandchild", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: fork,
          deliveryIntent: "auto",
        }),
      ),
      Story.turnStarts(child, /spawn grandchild/),
      Story.emit(Provider.turnCompleted(fork)),
      Story.projection(fork, (p) => {
        forkTask.id = p.subagents[0]?.id;
        assert.isDefined(forkTask.id);
      }),
      Story.when(
        Thread.delegate(child, "grandchild job", { as: grandchild, completionWake: "always" }),
      ),
      Story.turnStarts(grandchild, /grandchild job/),
      Story.emit(Provider.turnCompleted(child)),
    ] as const;
    return { parent, child, fork, grandchild, steps };
  };

  const parentFollowup = (parent: ThreadId, child: ThreadId, text: string) =>
    Thread.send(child, text, {
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: parent,
      deliveryIntent: "auto",
    });

  it.effect(
    "[#58127] queues a fork's nested result behind the original parent's turn on the shared child",
    () => {
      const forkTask: { id?: string | undefined } = {};
      const { parent, child, fork, grandchild, steps } = forkGrandchildSetup(
        "fork-nested-busy",
        forkTask,
      );
      return Story.make({ name: "delegated-fork-nested-busy" })(
        ...steps,
        Story.when(parentFollowup(parent, child, "parent follow-up")),
        Story.turnStarts(child, /parent follow-up/),

        // The grandchild finishes during the parent's turn; its result waits for its own turn.
        Story.emit(Provider.assistantMessage(grandchild, "GRANDCHILD_DONE")),
        Story.emit(Provider.turnCompleted(grandchild)),
        Story.emit(Provider.assistantMessage(child, "PARENT_FOLLOWUP_DONE")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(child, /GRANDCHILD_DONE/),
        Story.projection(child, (p) => {
          assert.equal(p.runs.at(-1)?.delegatedTaskId, forkTask.id);
        }),
        Story.turnStarts(parent, /PARENT_FOLLOWUP_DONE/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(child, "NESTED_REPORTED")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(fork, /NESTED_REPORTED/),
        Story.emit(Provider.turnCompleted(fork)),
      );
    },
  );

  it.effect(
    "[#58127] binds a grandchild's question wake to the fork follow-up that started it",
    () => {
      const forkTask: { id?: string | undefined } = {};
      const question: { requestId?: string | undefined; taskId?: string | undefined } = {};
      const { parent, child, grandchild, steps } = forkGrandchildSetup(
        "fork-nested-question",
        forkTask,
      );
      return Story.make({ name: "delegated-fork-nested-question" })(
        ...steps,
        // The original parent's later follow-up is active when the grandchild asks; the wake must
        // queue instead of steering into the parent's turn, then bind to the fork follow-up.
        Story.when(parentFollowup(parent, child, "parent follow-up")),
        Story.turnStarts(child, /parent follow-up/),

        // The wake DelegatedTaskQuestionReactor sends when the grandchild asks a live question.
        Story.emit(Provider.userInputRequest(grandchild, { id: "grandchild-q" })),
        Story.projection(grandchild, (p) => {
          question.requestId = p.runtimeRequests[0]?.id;
        }),
        Story.projection(child, (p) => {
          question.taskId = p.subagents.find((task) => task.origin === "app_owned")?.id;
        }),
        Story.when({
          _tag: "CommandBuilder",
          label: "question wake",
          threadId: child,
          build: (ctx, childThreadId) =>
            Effect.succeed({
              type: "message.dispatch",
              commandId: ctx.nextCommandId("question"),
              threadId: childThreadId,
              messageId: MessageId.make(
                `message:delegated-task-question:${childThreadId}:${question.requestId}`,
              ),
              text: "Delegated task has a question",
              attachments: [],
              notification: {
                source: { kind: "delegated_task", taskIds: [NodeId.make(question.taskId!)] },
                outcome: "updated",
                summary: "Delegated task has a question",
              },
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "server",
            }),
        }),
        Story.emit(Provider.assistantMessage(child, "PARENT_FOLLOWUP_DONE")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /PARENT_FOLLOWUP_DONE/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.turnStarts(child, /has a question/),
        Story.projection(child, (p) => {
          assert.equal(p.runs.at(-1)?.delegatedTaskId, forkTask.id);
        }),
      );
    },
  );
});
