import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import {
  ClaudeBackgroundWorkBlocksQueryReplacementError,
  ClaudeCodeLaunchQuotaError,
} from "../src/orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import { limitRecoveryCommand } from "../src/orchestration-v2/usageLimitRecovery.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import { projectionOf } from "../testkit/story/ThreadCommands.ts";

const remoteChild = {
  environmentId: EnvironmentId.make("box"),
  threadId: Thread.ref("remote"),
  label: "Box",
};

const askQuestion = (thread: Parameters<typeof Provider.userInputRequest>[0], id: string) => {
  const request = Provider.userInputRequest(thread, { id, responseMode: "message" });
  const questions = [{ id, header: id, question: `Which ${id}?`, options: [] }];
  return Story.emit({
    ...request,
    build: (turn, ctx) =>
      Effect.map(request.build(turn, ctx), (built) => ({
        ...built,
        events: built.events.map((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "user_input_request"
            ? { ...event, turnItem: { ...event.turnItem, questions } }
            : event,
        ),
      })),
  });
};

/** An agent process that dies under a live session clears its roster, then reports what it lost. */
const loseBackgroundTasks = (
  thread: Parameters<typeof Provider.backgroundTasks>[0],
  tasks: Parameters<typeof Provider.backgroundTasks>[1],
) => {
  const cleared = Provider.backgroundTasks(thread, []);
  return Story.emit({
    ...cleared,
    build: (turn, ctx) =>
      Effect.map(cleared.build(turn, ctx), (built) => ({
        ...built,
        events: [
          ...built.events,
          {
            type: "background_work.lost" as const,
            driver: turn.driver,
            threadId: turn.threadId,
            providerThreadId: turn.providerThreadId,
            tasks,
          },
        ],
        ingested: (event) => event.type === "run.background-work-cancelled",
      })),
  });
};

describe("Spec: Delegated Completion Delivery", () => {
  const story = Story.make({ name: "delegated-completion" });

  const referenceStory = Story.make({
    name: "delegated-references",
    providers: { codex: { prefersMessageReferences: true } },
  });

  const failingSteers = Story.make({
    name: "delegated-failing-steers",
    expectedFailedEffects: ["provider-turn.steer"],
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

  it.effect("a peer's follow-up to a finished child leaves the settled parent settled", () => {
    const parent = Thread.ref("settled-followup-parent");
    const child = Thread.ref("settled-followup-child");
    const peer = Thread.ref("settled-followup-peer");
    return story(
      Story.runningTurn(parent, "delegate a build"),
      Story.when(Thread.delegate(parent, "build it", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /build it/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "BUILT")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /BUILT/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.settle(parent)),
      Story.call(Provider.unloadThread, { threadId: parent }),
      Story.succeed(Provider.unloadThread),
      Story.when(
        Thread.send(child, "clear the old copies", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: peer,
        }),
      ),
      Story.turnStarts(child, /clear the old copies/),
      Story.projection(parent, (p) => {
        assert.equal(p.thread.settledOverride, "settled");
        assert.equal(p.subagents[1]?.status, "running");
      }),
      Story.emit(Provider.assistantMessage(child, "CLEARED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[1]?.result, "CLEARED");
        assert.equal(p.thread.settledOverride, "settled");
        assert.isNotNull(p.thread.settledAt);
        assert.lengthOf(p.runs, 2);
      }),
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
    "[#25639] a card a linked child left open does not replace its parent's outcome",
    () => {
      const supervisor = Thread.ref("card-supervisor");
      const parent = Thread.ref("card-parent");
      return referenceStory(
        Story.runningTurn(supervisor, "run the release"),
        Story.when(Thread.delegate(supervisor, "prepare it", { as: parent })),
        Story.turnStarts(parent, /prepare it/),
        Story.emit(Provider.turnCompleted(supervisor)),
        Story.when(Thread.delegate(parent, "build it", { remoteChild })),
        Story.when(
          Thread.completeRemoteDelegated(parent, 0, RunId.make("run:build"), "BUILT", [
            RuntimeRequestId.make("node"),
          ]),
        ),
        // The result names the card, in the turn that is already running.
        Story.call(Provider.steerTurn, {
          threadId: parent,
          text: /^Delegated task \(….{4}\) left a question open\. .*"requestId":"node".*\n\nDelegated task finished\. /,
        }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.assistantMessage(parent, "RELEASE_READY")),
        Story.emit(Provider.turnCompleted(parent)),
        Story.turnStarts(supervisor, taskReference),
        Story.runs(parent, ["completed"]),
        Story.projection(supervisor, (p) => {
          assert.equal(p.subagents[0]?.result, "RELEASE_READY");
        }),
      );
    },
  );

  it.effect("[#69020] an idle parent is woken once, by the result that names the open card", () => {
    const parent = Thread.ref("idle-card-parent");
    return story(
      Story.runningTurn(parent, "delegate a build"),
      Story.when(Thread.delegate(parent, "build it", { remoteChild })),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(
        Thread.completeRemoteDelegated(parent, 0, RunId.make("run:build"), "BUILT", [
          RuntimeRequestId.make("node"),
        ]),
      ),
      Story.turnStarts(
        parent,
        /^Delegated task \(….{4}\) left a question open\. .*"requestId":"node".*\n\nDelegated task \[completed\] \(….{4}\):\nBUILT$/,
      ),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["completed", "completed"]),
    );
  });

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

  it.effect.each(["before", "after"] as const)(
    "wakes the parent for a result that arrives %s a failed steer's result is read",
    (arrives) => {
      const parent = Thread.ref("read-failed-steer-parent");
      const first = Thread.ref("read-failed-steer-first");
      const second = Thread.ref("read-failed-steer-second");
      const secondFinishes = [
        Story.emit(Provider.assistantMessage(second, "RESULT_TWO")),
        Story.emit(Provider.turnCompleted(second)),
      ];
      return failingSteers(
        Story.runningTurn(parent, "spawn two workers"),
        Story.when(Thread.delegate(parent, "worker one", { as: first, completionWake: "always" })),
        Story.turnStarts(first, /worker one/),
        Story.when(Thread.delegate(parent, "worker two", { as: second, completionWake: "always" })),
        Story.turnStarts(second, /worker two/),

        // The provider refuses every attempt to steer the first result into the running turn.
        Story.emit(Provider.assistantMessage(first, "RESULT_ONE")),
        Story.emit(Provider.turnCompleted(first)),
        ...Array.from({ length: 5 }, () => [
          Story.call(Provider.steerTurn, { threadId: parent, delegatedCompletion: true }),
          Story.fail(Provider.steerTurn, Provider.steerError("delivery failed")),
          Story.advance("1 minute"),
        ]).flat(),

        // The parent reads that result itself, such as with task_status.
        ...(arrives === "before" ? secondFinishes : []),
        Story.when(Thread.acknowledgeDelegated(parent, first)),
        ...(arrives === "after" ? secondFinishes : []),

        Story.call(Provider.steerTurn, { threadId: parent, text: /RESULT_TWO/ }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.turnCompleted(parent)),
        Story.projection(parent, (p) => {
          assert.deepEqual(
            p.subagents.map((task) => task.completionDelivery?.state),
            ["acknowledged", "delivered"],
          );
          assert.isNull(p.runs[0]?.delegatedCompletion?.delivery ?? null);
        }),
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

  const receiptStory = Story.make({
    name: "delegated-restart-receipts",
    continueThreadsAfterServerUpdate: false,
    providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
  });

  it.effect.each([
    { before: "nothing else" },
    { before: "the provider dropping it" },
    { before: "Stop" },
  ])(
    "resends an accepted result unread at a restart once, unless stopped ($before)",
    ({ before }) => {
      const parent = Thread.ref("unread-parent");
      const child = Thread.ref("unread-child");
      const stopped = before === "Stop";
      return receiptStory(
        Story.runningTurn(parent, "delegate a review"),
        Story.when(Thread.delegate(parent, "review", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.assistantMessage(child, "REVIEW_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.call(Provider.steerTurn, { threadId: parent, text: /REVIEW_RESULT/ }),
        Story.succeed(Provider.steerTurn),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
        }),
        ...(before === "the provider dropping it"
          ? [Story.emit(Provider.noWait(Provider.steerUpdated(parent, { status: "cancelled" })))]
          : []),
        ...(stopped
          ? [
              Story.when(Thread.stop(parent)),
              Story.call(Provider.interruptTurn, { threadId: parent }),
            ]
          : []),
        Story.reconcile("startup", { abortInFlightCalls: true }),
        ...(stopped
          ? []
          : [
              Story.turnStarts(parent, /REVIEW_RESULT/),
              Story.emit(Provider.turnCompleted(parent)),
            ]),
        Story.reconcile("startup"),
        Story.projection(parent, (p) => {
          assert.lengthOf(p.runs, stopped ? 1 : 2);
          // Nothing stays pending for a later restart to find.
          assert.deepEqual(
            p.turnItems.flatMap((item) => (item.type === "notification" ? [item.status] : [])),
            stopped ? ["cancelled"] : ["interrupted", "completed"],
          );
        }),
      );
    },
  );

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

  it.effect(
    "[#69159] holds a follow-up whose awaited command died with the agent process after a later follow-up",
    () => {
      const parent = Thread.ref("lost-wait-parent");
      const child = Thread.ref("lost-wait-child");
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

        loseBackgroundTasks(child, [{ taskId: "build", kind: "command", awaited: true }]),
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

  it.effect(
    "[#66954] the answer to a question a restart cut off still owes the turn's result",
    () => {
      const parent = Thread.ref("cut-question-parent");
      const child = Thread.ref("cut-question-child");
      const outputSchema = {
        type: "object",
        properties: { color: { type: "string" } },
        required: ["color"],
      };
      return noContinueStory(
        Story.runningTurn(parent, "delegate the choice"),
        Story.when(Thread.delegate(parent, "get ready", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /get ready/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(child, "READY")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /READY/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.send(child, "ask for a color", { outputSchema })),
        Story.turnStarts(child, /ask for a color/),
        askQuestion(child, "color"),
        askQuestion(child, "size"),

        Story.reconcile("startup"),
        Story.runs(child, ["completed", "cancelled"]),
        Story.when(Thread.respond(child, "color", { answers: { color: "Teal" } })),
        Story.turnStarts(child, /Which color\?\nTeal/),
        Story.projection(child, (p) => {
          assert.deepEqual(p.runs[2]?.outputSchema, outputSchema);
        }),
        // The turn that owes the result takes the other answer too.
        Story.when(Thread.respond(child, "size", { answers: { size: "Large" } })),
        Story.call(Provider.steerTurn, { threadId: child }),
        Story.succeed(Provider.steerTurn),
        Story.runs(child, ["completed", "cancelled", "running"]),
      );
    },
  );

  it.effect("[#66954] an answer joins the restart continuation that owes the result", () => {
    const thread = Thread.ref("continued-question");
    const outputSchema = { type: "object" };
    return autoContinueStory(
      Story.runningTurn(thread, "get ready"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(Thread.send(thread, "ask for a color", { outputSchema })),
      Story.turnStarts(thread, /ask for a color/),
      askQuestion(thread, "color"),
      Story.reconcile("startup"),
      Story.turnStarts(thread, /./),
      Story.when(Thread.respond(thread, "color", { answers: { color: "Teal" } })),
      Story.call(Provider.steerTurn, { threadId: thread }),
      Story.succeed(Provider.steerTurn),
      Story.projection(thread, (p) => {
        assert.lengthOf(p.runs, 3);
        assert.deepEqual(p.runs[2]?.outputSchema, outputSchema);
      }),
    );
  });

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
    "a usage-limited delegated child with automatic work queued settles the parent task once",
    () => {
      const parent = Thread.ref("stop-limit-agent-parent");
      const child = Thread.ref("stop-limit-agent-child");
      return noContinueStory(
        Story.runningTurn(parent, "Delegate the work"),
        Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(parent)),

        // An agent follow-up and a user's scheduled task are queued when the child hits its limit.
        Story.when(
          Thread.queue(child, "Check one more case", {
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
        Story.when(
          Thread.queue(child, "Hourly check", {
            scheduledTaskId: ScheduledTaskId.make("task:hourly"),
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
        Story.runs(child, ["failed", "queued", "queued"]),

        // Neither can start before the reset, so the parent receives the failure now.
        Story.turnStarts(parent, /Usage limit reached/),
        Story.emit(Provider.turnCompleted(parent)),

        // Stop then holds them, which must not wake the parent again.
        Story.when(Thread.stop(child)),
        Story.runs(child, ["failed", "queued:held", "queued:held"]),
        Story.runs(parent, ["completed", "completed"]),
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

  it.effect("a follow-up its child cannot start wakes the parent, whoever sent it", () => {
    const limited = Thread.ref("quiet-refused-limited");
    const parent = Thread.ref("quiet-refused-parent");
    const child = Thread.ref("quiet-refused-child");
    return noContinueStory(
      Story.runningTurn(limited, "Use up the plan"),
      Story.runningTurn(parent, "Delegate the work"),
      Story.when(
        Thread.delegate(parent, "Do the work", { as: child, completionWake: "settled_only" }),
      ),
      Story.turnStarts(child, /Do the work/),
      Story.emit(Provider.turnCompleted(child)),
      Story.emit(
        Provider.turnFailed(limited, {
          message: "Usage limit reached",
          class: "usage_limit",
          code: "usage_limit",
          resetInMs: 60 * 60_000,
        }),
      ),
      // Another agent's follow-up that runs reports to nobody. This one never does.
      Story.when(
        Thread.send(child, "Also lint", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: Thread.ref("quiet-refused-peer"),
        }),
      ),
      Story.runs(child, ["completed", "failed"]),
      Story.call(Provider.steerTurn, {
        threadId: parent,
        text: /has reached its usage limit/,
        delegatedCompletion: true,
      }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["completed"]),
    );
  });

  it.effect("a quiet follow-up refused before its prompt is sent wakes the parent", () => {
    const parent = Thread.ref("prompt-refused-parent");
    const child = Thread.ref("prompt-refused-child");
    return noContinueStory(
      Story.runningTurn(parent, "Delegate the work"),
      Story.when(
        Thread.delegate(parent, "Do the work", { as: child, completionWake: "settled_only" }),
      ),
      Story.turnStarts(child, /Do the work/),
      Story.emit(Provider.turnCompleted(child)),
      Story.when(
        Thread.send(child, "Also lint", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: Thread.ref("prompt-refused-peer"),
        }),
      ),
      Story.call(Provider.startTurn, { threadId: child, text: /Also lint/ }),
      Story.fail(
        Provider.startTurn,
        (call) =>
          new ProviderAdapter.ProviderAdapterTurnStartError({
            driver: call.driver,
            threadId: call.threadId,
            providerThreadId: call.providerThreadId,
            runId: call.runId,
            cause: new Error("The saved model is no longer offered."),
            refusedBeforePrompt: true,
          }),
      ),
      Story.call(Provider.steerTurn, { threadId: parent, delegatedCompletion: true }),
      Story.succeed(Provider.steerTurn),
      Story.projection(child, ({ runs, turnItems }) => {
        const error = turnItems.findLast((item) => item.type === "error");
        assert.equal(runs[1]?.status, "failed");
        assert.equal(error?.startFailure?.stage, "prompt-refused");
        assert.equal(error?.startFailure?.attemptId, runs[1]?.activeAttemptId);
      }),
    );
  });

  it.effect(
    "a usage limit met while starting fails the task at once and stops the next one",
    () => {
      const parent = Thread.ref("start-limit-parent");
      const child = Thread.ref("start-limit-child");
      const next = Thread.ref("start-limit-next");
      const limitStory = Story.make({
        name: "delegated-start-limit",
        providers: { codex: { driver: "codex", scriptEnsureThread: true } },
      });
      const wake = (taskIndex: number) => [
        Story.call(Provider.steerTurn, { threadId: parent, delegatedCompletion: true }),
        Story.succeed(Provider.steerTurn),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[taskIndex]?.status, "failed");
        }),
      ];
      return limitStory(
        Story.when(Thread.create(parent), Thread.send(parent, "Delegate two jobs")),
        Story.call(Provider.ensureThread, { threadId: parent }),
        Story.succeed(Provider.ensureThread),
        Story.turnStarts(parent, "Delegate two jobs"),
        Story.when(Thread.delegate(parent, "First", { as: child, completionWake: "always" })),
        Story.call(Provider.ensureThread, { threadId: child }),
        Story.fail(
          Provider.ensureThread,
          Provider.ensureThreadError(
            new ClaudeCodeLaunchQuotaError({ resetAt: "2099-01-01T00:00:00.000Z", cause: "quota" }),
          ),
        ),
        // The clock has not moved, so this was the first attempt.
        Story.runs(child, ["failed"]),
        Story.projection(child, ({ turnItems }) => {
          const error = turnItems.findLast((item) => item.type === "error");
          assert.equal(error?.failure.class, "usage_limit");
          assert.equal(error?.failure.resetAt, "2099-01-01T00:00:00.000Z");
        }),
        ...wake(0),
        Story.when(Thread.delegate(parent, "Second", { as: next, completionWake: "always" })),
        Story.runs(next, ["failed"]),
        Story.projection(next, ({ turnItems }) => {
          const error = turnItems.findLast((item) => item.type === "error");
          assert.equal(error?.startFailure?.stage, "launch-refused");
          assert.equal(error?.startFailure?.refusal?.reason, "usage_limit");
        }),
        ...wake(1),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect.each([{ met: "starting" }, { met: "running" }] as const)(
    "a limit met while $met does not stop the next agent once another account signs in",
    ({ met }) => {
      const parent = Thread.ref("late-limit-parent");
      const child = Thread.ref("late-limit-child");
      const next = Thread.ref("late-limit-next");
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const driver = ProviderDriverKind.make("claudeAgent");
      let auth: ServerProvider["auth"] = {
        status: "authenticated",
        type: "max",
        email: "a@example.com",
      };
      let checks = 0;
      const instance = {
        instanceId,
        driverKind: driver,
        auth: { credentialBinding: { owner: "provider", key: "cli" } },
        snapshot: {
          getSnapshot: Effect.sync(() => ({
            instanceId,
            driver,
            auth,
            checkedAt: DateTime.formatIso(DateTime.makeUnsafe(++checks)),
          })),
        },
      } as unknown as ProviderInstance;
      const lateLimitStory = Story.make({
        name: "delegated-late-limit",
        providers: { claudeAgent: { driver: "claudeAgent", scriptEnsureThread: true } },
        providerInstances: {
          getInstance: (id) => Effect.succeed(id === instanceId ? instance : undefined),
        },
      });
      const opens = (thread: typeof child, prompt: string | RegExp) => [
        Story.call(Provider.ensureThread, { threadId: thread }),
        Story.succeed(Provider.ensureThread),
        Story.turnStarts(thread, prompt),
      ];
      const switchSignIn = Story.projection(child, ({ runs }) => {
        assert.equal(runs[0]?.status, met);
        auth = { ...auth, email: "b@example.com" };
      });
      return lateLimitStory(
        Story.when(Thread.create(parent), Thread.send(parent, "Delegate two jobs")),
        ...opens(parent, "Delegate two jobs"),
        Story.when(Thread.delegate(parent, "First", { as: child, completionWake: "always" })),
        ...(met === "starting"
          ? [
              Story.call(Provider.ensureThread, { threadId: child }),
              switchSignIn,
              Story.fail(
                Provider.ensureThread,
                Provider.ensureThreadError(
                  new ClaudeCodeLaunchQuotaError({
                    resetAt: "2099-01-01T00:00:00.000Z",
                    cause: "quota",
                  }),
                ),
              ),
            ]
          : [
              ...opens(child, /First/),
              switchSignIn,
              Story.emit(
                Provider.turnFailed(child, {
                  message: "Usage limit reached",
                  class: "usage_limit",
                  code: "usage_limit",
                  resetInMs: 60 * 60_000,
                }),
              ),
            ]),
        // The task that met the limit keeps its own result, whoever is signed in now.
        Story.projection(child, ({ runs, turnItems }) => {
          assert.equal(runs[0]?.status, "failed");
          const error = turnItems.findLast((item) => item.type === "error");
          assert.equal(error?.failure.class, "usage_limit");
          assert.isString(error?.failure.resetAt);
        }),
        Story.call(Provider.steerTurn, { threadId: parent, delegatedCompletion: true }),
        Story.succeed(Provider.steerTurn),
        Story.when(Thread.delegate(parent, "Second", { as: next, completionWake: "always" })),
        ...opens(next, /Second/),
        Story.runs(next, ["running"]),
        Story.emit(Provider.turnCompleted(next)),
        Story.call(Provider.steerTurn, { threadId: parent, delegatedCompletion: true }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect.each([
    [
      "its own wake",
      "releases",
      {
        createdBy: "agent",
        creationSource: "server",
        notification: { source: { kind: "subagent" }, outcome: "completed", summary: "Done" },
      },
    ],
    ["an unread user steer", "keeps", undefined],
  ] as const)(
    "a usage-limited follow-up task with %s queued %s its parent's wait",
    ([, outcome, wake]) => {
      const parent = Thread.ref("limit-follow-up-parent");
      const child = Thread.ref("limit-follow-up-child");
      return noContinueStory(
        Story.runningTurn(parent, "Delegate the work"),
        Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(child, "FIRST_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /FIRST_RESULT/),
        Story.emit(Provider.turnCompleted(parent)),

        // Both the wake and the requeued steer join the open follow-up task as its newest run.
        Story.when(Thread.send(child, "Follow up")),
        Story.turnStarts(child, "Follow up"),
        ...(wake === undefined
          ? [
              Story.when(Thread.steer(child, "Check the tests too")),
              Story.call(Provider.steerTurn, { threadId: child }),
              Story.succeed(Provider.steerTurn),
              Story.emit(Provider.steerUpdated(child, { status: "pending" })),
            ]
          : [Story.when(Thread.queue(child, "Background work done", wake))]),
        Story.emit(
          Provider.turnFailed(child, {
            message: "Usage limit reached",
            class: "usage_limit",
            code: "usage_limit",
            resetInMs: 60 * 60_000,
          }),
        ),
        Story.runs(child, ["completed", "failed", "queued"]),
        ...(outcome === "releases"
          ? [
              Story.turnStarts(parent, /Usage limit reached/),
              Story.emit(Provider.turnCompleted(parent)),
            ]
          : [Story.projection(parent, (p) => assert.isNull(p.subagents[1]?.result))]),
      );
    },
  );

  const usageLimit = {
    message: "Usage limit reached",
    class: "usage_limit" as const,
    code: "usage_limit",
    resetInMs: 60 * 60_000,
  };

  // The recovery worker's own command: it arms the resume, then sends it after the reset.
  const recover = (thread: ThreadId, autoResume: boolean) =>
    Story.when({
      _tag: "CommandBuilder",
      label: autoResume ? "arm resume at reset" : "resume at reset",
      threadId: thread,
      build: Effect.fn("Story.limitRecovery")(function* (ctx, threadId) {
        const shell = ProjectionStore.threadShellFromProjection(
          yield* projectionOf(ctx.orchestrator, threadId),
        );
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const command = limitRecoveryCommand(shell, autoResume, now);
        assert.isNotNull(command);
        return command.type === "thread.metadata.update"
          ? { ...command, automaticLimitRecovery: true as const }
          : command;
      }),
    });

  it.effect.each([
    { limited: "parent", release: "resume at reset" },
    { limited: "parent", release: "a user message" },
    { limited: "delegated parent", release: "resume at reset" },
  ] as const)(
    "[#41583] a limited $limited keeps its children's results until $release",
    ({ limited, release }) => {
      const outer = Thread.ref("limited-parent-outer");
      const parent = Thread.ref("limited-parent");
      const first = Thread.ref("limited-parent-first");
      const second = Thread.ref("limited-parent-second");
      return noContinueStory(
        ...(limited === "parent"
          ? [Story.runningTurn(parent, "Delegate the work")]
          : [
              Story.runningTurn(outer, "Delegate the parent"),
              Story.when(
                Thread.delegate(outer, "Delegate the work", {
                  as: parent,
                  completionWake: "always",
                }),
              ),
              Story.turnStarts(parent),
              Story.emit(Provider.turnCompleted(outer)),
            ]),
        Story.when(
          Thread.delegate(parent, "First job", { as: first, completionWake: "always" }),
          Thread.delegate(parent, "Second job", { as: second, completionWake: "always" }),
        ),
        Story.turnStarts(first),
        Story.turnStarts(second),
        Story.emit(Provider.turnFailed(parent, usageLimit)),
        recover(parent, true),

        Story.emit(Provider.assistantMessage(first, "FIRST_DONE")),
        Story.emit(Provider.turnCompleted(first)),
        Story.emit(Provider.turnFailed(second, usageLimit)),
        Story.runs(parent, ["failed", "queued:held"]),
        Story.shell(parent, (shell) => assert.deepEqual(shell.pendingBackgroundTasks ?? [], [])),

        Story.advance("61 minutes"),
        ...(release === "resume at reset"
          ? [recover(parent, false), ...Story.turnStarts(parent, /Continue where you left off/)]
          : [Story.when(Thread.send(parent, "carry on")), ...Story.turnStarts(parent, "carry on")]),
        Story.emit(Provider.turnCompleted(parent)),
        // One turn delivers both results.
        Story.turnStarts(parent, /FIRST_DONE[\s\S]*Usage limit reached/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(parent, ["failed", "completed", "completed"]),
        Story.projection(parent, (p) => {
          assert.deepEqual(
            p.subagents.map((task) => task.completionDelivery?.state),
            ["delivered", "delivered"],
          );
        }),
        ...(limited === "parent" ? [] : [Story.turnStarts(outer)]),
      );
    },
  );

  it.effect.each([
    "whose reset has passed",
    "that lifted before its reset",
    "that ended an earlier resume",
    "without a reset time",
  ] as const)("a child's result starts its parent after a limit %s", (limit) => {
    const parent = Thread.ref("lifted-limit-parent");
    const child = Thread.ref("lifted-limit-child");
    return noContinueStory(
      Story.runningTurn(parent, "Delegate a job"),
      Story.when(Thread.delegate(parent, "Do it", { as: child, completionWake: "always" })),
      Story.turnStarts(child),
      Story.emit(
        Provider.turnFailed(
          parent,
          limit === "without a reset time"
            ? { class: "usage_limit", message: "Too many requests" }
            : usageLimit,
        ),
      ),
      ...(limit === "that ended an earlier resume"
        ? [
            recover(parent, true),
            Story.advance("61 minutes"),
            recover(parent, false),
            ...Story.turnStarts(parent, /Continue where you left off/),
            Story.emit(Provider.turnFailed(parent, usageLimit)),
          ]
        : []),
      ...(limit === "that lifted before its reset" ? [] : [Story.advance("61 minutes")]),
      Story.emit(Provider.assistantMessage(child, "CHILD_DONE")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /CHILD_DONE/),
    );
  });

  it.effect("a queued result cannot reopen a settled parent with an undated limit", () => {
    const parent = Thread.ref("settled-limited-parent");
    const child = Thread.ref("settled-limited-child");
    return noContinueStory(
      Story.runningTurn(parent, "Delegate a job"),
      Story.when(Thread.delegate(parent, "Do it", { as: child, completionWake: "always" })),
      Story.turnStarts(child),
      Story.emit(
        Provider.turnFailed(parent, { class: "usage_limit", message: "Sharing cap reached" }),
      ),
      Story.when(Thread.settle(parent)),
      Story.call(Provider.unloadThread, { threadId: parent }),
      Story.succeed(Provider.unloadThread),
      Story.emit(Provider.turnCompleted(child)),
      Story.runs(parent, ["failed", "queued:held"]),
      Story.projection(parent, ({ thread }) => assert.equal(thread.settledOverride, "settled")),
      Story.shell(parent, (shell) => assert.deepEqual(shell.pendingBackgroundTasks ?? [], [])),
    );
  });

  it.effect.each([
    "its auto-resume is cancelled",
    "its owner settles before reset",
    "its resumed turn fails",
    "a queued result hits a limit",
  ] as const)(
    "[#41583] a limited delegated parent holding a result reports to its own parent once %s",
    (ending) => {
      const outer = Thread.ref("held-ending-outer");
      const parent = Thread.ref("held-ending-parent");
      const child = Thread.ref("held-ending-child");
      return noContinueStory(
        Story.runningTurn(outer, "Delegate the parent"),
        Story.when(
          Thread.delegate(outer, "Delegate the work", { as: parent, completionWake: "always" }),
        ),
        Story.turnStarts(parent),
        Story.emit(Provider.turnCompleted(outer)),
        Story.when(Thread.delegate(parent, "Do it", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        ...(ending === "a queued result hits a limit"
          ? [
              Story.emit(Provider.turnCompleted(child)),
              Story.call(Provider.steerTurn, { threadId: parent, delegatedCompletion: true }),
              Story.fail(Provider.steerTurn, Provider.steerDeclined()),
              Story.runs(parent, ["running", "queued"]),
              Story.emit(Provider.turnFailed(parent, usageLimit)),
              Story.turnStarts(outer, /Usage limit reached/),
              Story.runs(parent, ["failed", "queued"]),
            ]
          : [
              Story.emit(Provider.turnFailed(parent, usageLimit)),
              recover(parent, true),
              Story.emit(Provider.turnCompleted(child)),
              Story.runs(parent, ["failed", "queued:held"]),
              Story.runs(outer, ["completed"]),
              ...(ending === "its owner settles before reset"
                ? [
                    Story.when(Thread.settle(outer)),
                    Story.call(Provider.unloadThread, { threadId: outer }),
                    Story.succeed(Provider.unloadThread),
                    Story.advance("61 minutes"),
                    recover(parent, false),
                    Story.projection(parent, (p) =>
                      assert.isFalse(p.thread.limitRecovery?.autoResume),
                    ),
                    Story.projection(outer, (p) => {
                      assert.equal(p.subagents[0]?.status, "failed");
                      assert.match(p.subagents[0]?.result ?? "", /Usage limit reached/);
                      assert.equal(p.subagents[0]?.completionDelivery?.state, "disposed");
                      assert.equal(p.thread.settledOverride, "settled");
                    }),
                    Story.runs(outer, ["completed"]),
                    Story.runs(parent, ["failed", "queued:held"]),
                  ]
                : ending === "its auto-resume is cancelled"
                  ? [
                      Story.when({
                        _tag: "CommandBuilder",
                        label: "cancel auto-resume",
                        threadId: parent,
                        build: Effect.fn("Story.cancelAutoResume")(function* (ctx, threadId) {
                          const { thread } = yield* projectionOf(ctx.orchestrator, threadId);
                          assert.isDefined(thread.limitRecovery);
                          assert.isNotNull(thread.limitRecovery);
                          const { runId, resetAt } = thread.limitRecovery;
                          return {
                            type: "thread.metadata.update",
                            commandId: ctx.nextCommandId("cancel-auto-resume"),
                            threadId,
                            limitRecovery: { runId, resetAt, autoResume: false },
                          };
                        }),
                      }),
                      Story.turnStarts(outer, /Usage limit reached/),
                      Story.runs(parent, ["failed", "queued:held"]),
                    ]
                  : [
                      Story.advance("61 minutes"),
                      recover(parent, false),
                      Story.turnStarts(parent, /Continue where you left off/),
                      Story.emit(
                        Provider.turnFailed(parent, {
                          message: "Server error",
                          class: "provider_error",
                        }),
                      ),
                      Story.turnStarts(outer, /Server error/),
                    ]),
            ]),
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
      Story.projection(child, ({ runs, attempts, thread, turnItems }) => {
        const error = turnItems.findLast((item) => item.type === "error");
        assert.equal(runs[0]?.startedAt, null);
        assert.isDefined(error?.startFailure);
        const { stage, attemptId, taskId, refusal } = error.startFailure;
        assert.deepEqual(
          [stage, attemptId, refusal],
          ["provider-thread-load-failure", attempts[0]!.id, undefined],
        );
        assert.equal(taskId, thread.forkedFrom?.type === "node" ? thread.forkedFrom.nodeId : null);
      }),
    );
  });

  it.effect.each([
    {
      cause: "an unknown internal error",
      error: new Error("dummy-internal: token=dummy-value at /srv/dummy/private.sqlite"),
      reason: "",
    },
    {
      cause: "a known provider error",
      error: new ProviderAdapter.ProviderAdapterThreadInUseError({
        driver: ProviderDriverKind.make("codex"),
        providerThreadId: ProviderThreadId.make("held"),
        detail: "This conversation is open in another Codex client.",
        cause: new Error("dummy-internal: writer"),
      }),
      reason: " (This conversation is open in another Codex client)",
    },
  ])("a start that gives up on $cause tells the parent only a safe reason", (scenario) => {
    const parent = Thread.ref("give-up-parent");
    const child = Thread.ref("give-up-child");
    let failingReads = 0;
    const message = `T3 Code could not start this turn${scenario.reason}. Send the message again; if it keeps failing, check the server logs.`;
    return Story.make({
      name: "delegated-give-up",
      wrapProjectionStore: (store) => ({
        ...store,
        getTurnStartContext: (threadId, runId) =>
          Effect.suspend(() => {
            if (threadId === parent || failingReads === 0)
              return store.getTurnStartContext(threadId, runId);
            failingReads -= 1;
            return Effect.fail(
              new ProjectionStore.ProjectionStoreReadError({ threadId, cause: scenario.error }),
            );
          }),
      }),
    })(
      Story.runningTurn(parent, "Delegate a review"),
      Story.projection(parent, () => {
        failingReads = 5;
      }),
      Story.when(Thread.delegate(parent, "Review the change", { as: child })),
      ...[1, 2, 4, 8].map((seconds) => Story.advance(`${seconds} seconds`)),
      Story.runs(child, ["failed"]),
      Story.projection(child, ({ turnItems }) => {
        assert.equal(failingReads, 0, "every start attempt failed");
        const error = turnItems.findLast((item) => item.type === "error");
        assert.equal(error?.failure.message, message);
        assert.notInclude(JSON.stringify(turnItems), "dummy");
      }),
      Story.projection(parent, ({ subagents, messages }) => {
        assert.equal(subagents[0]?.status, "failed");
        assert.equal(subagents[0]?.result, message);
        assert.notInclude(JSON.stringify([subagents, messages]), "dummy");
      }),
      Story.call(Provider.steerTurn, { threadId: parent, text: /could not start this turn/ }),
      Story.succeed(Provider.steerTurn),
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
    "[#66258] keeps a delegated result undelivered while background work refuses every wake",
    () => {
      const parent = Thread.ref("wake-refused-parent");
      const child = Thread.ref("wake-refused-child");
      const refusedStory = Story.make({ name: "delegated-wake-background-refusal" });
      const refuseWake = [
        Story.call(Provider.startTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
        Story.fail(
          Provider.startTurn,
          Provider.startError(new ClaudeBackgroundWorkBlocksQueryReplacementError()),
        ),
      ] as const;
      return refusedStory(
        Story.runningTurn(parent, "Delegate work"),
        Story.when(Thread.delegate(parent, "Run checks", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /Run checks/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(child, "CHECKS_PASSED")),
        Story.emit(Provider.turnCompleted(child)),

        ...refuseWake,
        Story.advance("5 seconds"),
        ...refuseWake,
        Story.advance("30 seconds"),
        ...refuseWake,

        Story.projection(parent, (p) => {
          assert.notEqual(p.subagents[0]?.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  const releases: ReadonlyArray<
    "refusal-clears" | "work-ends" | "turn-starts" | "sibling-finishes"
  > = ["refusal-clears", "work-ends", "turn-starts", "sibling-finishes"];
  it.effect.each(releases)(
    "[#66258] delivers a wake refused for background work once when %s",
    (release) => {
      const parent = Thread.ref(`wake-held-${release}-parent`);
      const child = Thread.ref(`wake-held-${release}-child`);
      const sibling = Thread.ref(`wake-held-${release}-sibling`);
      let working = true;
      const heldStory = Story.make({
        name: `delegated-wake-held-${release}`,
        providers: {
          codex: {
            driver: "codex",
            capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
            hasPendingBackgroundWork: Effect.sync(() => working),
          },
        },
      });
      const refuseWake = [
        Story.call(Provider.startTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
        Story.fail(
          Provider.startTurn,
          Provider.startError(new ClaudeBackgroundWorkBlocksQueryReplacementError()),
        ),
      ] as const;
      const heldAfterRetries = [
        ...refuseWake,
        Story.advance("30 seconds"),
        ...refuseWake,
        // Out of timed retries with the work still running, so nothing is tried on a timer.
        Story.advance("10 minutes"),
        Story.runs(parent, ["completed", "failed", "failed", "failed"]),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "claimed");
          if (release === "work-ends") working = false;
        }),
      ] as const;
      return heldStory(
        Story.runningTurn(parent, "Delegate work"),
        Story.when(Thread.delegate(parent, "Run checks", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /Run checks/),
        ...(release === "sibling-finishes"
          ? [
              Story.when(
                Thread.delegate(parent, "Run lint", { as: sibling, completionWake: "always" }),
              ),
              Story.turnStarts(sibling, /Run lint/),
            ]
          : []),
        Story.emit(Provider.backgroundTasks(parent, [{ taskId: "build", kind: "command" }])),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(child, "CHECKS_PASSED")),
        Story.emit(Provider.turnCompleted(child)),

        ...refuseWake,
        Story.advance("5 seconds"),
        ...(release === "refusal-clears"
          ? // A restored setting lets the live process take the wake while its work still runs.
            [Story.turnStarts(parent, /CHECKS_PASSED/)]
          : release === "work-ends"
            ? [
                ...heldAfterRetries,
                Story.emit(Provider.backgroundTasks(parent, [])),
                Story.turnStarts(parent, /CHECKS_PASSED/),
              ]
            : release === "sibling-finishes"
              ? [
                  ...heldAfterRetries,
                  // A new result is tried at once, with its own retries, and carries the held one.
                  Story.emit(Provider.assistantMessage(sibling, "LINT_PASSED")),
                  Story.emit(Provider.turnCompleted(sibling)),
                  Story.call(Provider.startTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
                  Story.fail(Provider.startTurn, Provider.startError("transient session busy")),
                  Story.advance("5 seconds"),
                  Story.turnStarts(parent, /CHECKS_PASSED[^]*LINT_PASSED/),
                ]
              : [
                  ...heldAfterRetries,
                  Story.when(Thread.send(parent, "How is it going?")),
                  Story.turnStarts(parent, /How is it going\?/),
                  Story.call(Provider.steerTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
                  Story.succeed(Provider.steerTurn),
                ]),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(
          parent,
          release === "refusal-clears"
            ? ["completed", "failed", "completed"]
            : release === "sibling-finishes"
              ? ["completed", "failed", "failed", "failed", "failed", "completed"]
              : ["completed", "failed", "failed", "failed", "completed"],
        ),
        Story.projection(parent, (p) => {
          assert.deepEqual(
            p.subagents.map((task) => task.completionDelivery?.state),
            release === "sibling-finishes" ? ["delivered", "delivered"] : ["delivered"],
          );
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

  it.effect.each([
    { sender: "another child", wakes: false },
    { sender: "a linked peer", wakes: false },
    { sender: "the parent", wakes: true },
    { sender: "the user", wakes: true },
  ])(
    "[#65934] tracks a follow-up from $sender on a finished child and wakes the parent: $wakes",
    ({ sender, wakes }) => {
      const id = sender.replaceAll(" ", "-");
      const parent = Thread.ref(`followup-parent-${id}`);
      const child = Thread.ref(`followup-child-${id}`);
      const from =
        sender === "the user"
          ? {}
          : sender === "a linked peer"
            ? {
                createdBy: "agent" as const,
                creationSource: "mcp" as const,
                linkedSender: {
                  environmentId: EnvironmentId.make("box"),
                  threadId: Thread.ref(`followup-linked-peer-${id}`),
                  title: "Box",
                },
              }
            : {
                createdBy: "agent" as const,
                creationSource: "mcp" as const,
                senderThreadId:
                  sender === "the parent" ? parent : Thread.ref(`followup-peer-${id}`),
              };
      return noContinueStory(
        Story.runningTurn(parent, "delegate a build"),
        Story.when(Thread.delegate(parent, "build it", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /build it/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(child, "BUILT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /BUILT/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.send(child, "clear the old copies", from)),
        Story.turnStarts(child, /clear the old copies/),
        // The parent still shows the child's work while it runs.
        Story.projection(parent, (p) => {
          assert.lengthOf(p.subagents, 2);
          assert.equal(p.subagents[1]?.status, "running");
        }),
        Story.emit(Provider.assistantMessage(child, "CLEARED")),
        Story.emit(Provider.turnCompleted(child)),
        ...(wakes
          ? [Story.turnStarts(parent, /CLEARED/), Story.emit(Provider.turnCompleted(parent))]
          : []),
        Story.runs(parent, ["completed", "completed", ...(wakes ? ["completed" as const] : [])]),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[1]?.status, "completed");
          assert.equal(p.subagents[1]?.result, "CLEARED");
          assert.equal(p.subagents[1]?.completionDelivery?.state, wakes ? "delivered" : "disposed");
        }),
      );
    },
  );

  it.effect.each([{ joined: false }, { joined: true }])(
    "[#65934] a peer follow-up on a stopped parent wakes it only when the user joins: $joined",
    ({ joined }) => {
      const parent = Thread.ref("followup-stopped-parent");
      const child = Thread.ref("followup-stopped-child");
      const peer = Thread.ref("followup-stopped-peer");
      return noContinueStory(
        Story.runningTurn(parent, "delegate a build"),
        Story.when(Thread.delegate(parent, "build it", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /build it/),
        Story.emit(Provider.assistantMessage(child, "BUILT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.when(Thread.stop(parent)),
        Story.call(Provider.interruptTurn, { threadId: parent }),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnCompleted(parent)),
        Story.call(Provider.steerTurn, { threadId: parent }),
        Story.fail(Provider.steerTurn, Provider.steerError("turn already completed")),
        Story.projection(parent, (p) => {
          assert.equal(p.runs[0]?.delegatedCompletion?.disposition, "stopped");
        }),
        Story.when(
          Thread.send(child, "peer check", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: peer,
          }),
        ),
        Story.turnStarts(child, /peer check/),
        Story.projection(parent, (p) => {
          assert.lengthOf(p.subagents, 2);
          assert.equal(p.subagents[1]?.status, "running");
          assert.equal(p.runs[0]?.delegatedCompletion?.disposition, "stopped");
        }),
        ...(joined
          ? [
              Story.when(Thread.steer(child, "also lint")),
              Story.call(Provider.steerTurn, { threadId: child }),
              Story.succeed(Provider.steerTurn),
            ]
          : []),
        Story.emit(Provider.assistantMessage(child, "PEER_OK")),
        Story.emit(Provider.turnCompleted(child)),
        ...(joined
          ? [Story.turnStarts(parent, /PEER_OK/), Story.emit(Provider.turnCompleted(parent))]
          : []),
        Story.runs(parent, ["interrupted", ...(joined ? ["completed" as const] : [])]),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[1]?.status, "completed");
          assert.equal(p.subagents[1]?.result, "PEER_OK");
          assert.equal(
            p.subagents[1]?.completionDelivery?.state,
            joined ? "delivered" : "disposed",
          );
          if (!joined) assert.equal(p.runs[0]?.delegatedCompletion?.disposition, "stopped");
        }),
      );
    },
  );

  it.effect("[#65934] the parent's steer into a peer's follow-up wakes the parent", () => {
    const parent = Thread.ref("followup-steered-parent");
    const child = Thread.ref("followup-steered-child");
    const agent = { createdBy: "agent", creationSource: "mcp" } as const;
    return noContinueStory(
      Story.runningTurn(parent, "delegate a build"),
      Story.when(Thread.delegate(parent, "build it", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /build it/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "BUILT")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /BUILT/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(
        Thread.send(child, "peer check", {
          ...agent,
          senderThreadId: Thread.ref("followup-steered-peer"),
        }),
      ),
      Story.turnStarts(child, /peer check/),
      Story.when(Thread.steer(child, "also lint", { ...agent, senderThreadId: parent })),
      Story.call(Provider.steerTurn, { threadId: child }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.assistantMessage(child, "LINTED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /LINTED/),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });

  it.effect.each(["before", "after"] as const)(
    "wakes the parent once when a wait task upgrades after the child finishes %s the parent",
    (order) => {
      const parent = Thread.ref(`late-upgrade-${order}-parent`);
      const child = Thread.ref(`late-upgrade-${order}-child`);
      const childFinishes = [
        Story.emit(Provider.assistantMessage(child, "WAIT_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
      ];
      return noContinueStory(
        Story.runningTurn(parent, "wait on a child"),
        Story.when(
          Thread.delegate(parent, "check status", { as: child, completionWake: "settled_only" }),
        ),
        Story.turnStarts(child, /check status/),
        ...(order === "before" ? childFinishes : []),
        Story.emit(Provider.turnCompleted(parent)),
        ...(order === "after" ? childFinishes : []),
        ...(order === "before"
          ? [Story.when(Thread.setDelegatedWakePolicy(parent, child, "always"))]
          : []),
        Story.turnStarts(parent, /WAIT_RESULT/),
        ...(order === "after"
          ? [Story.when(Thread.setDelegatedWakePolicy(parent, child, "always"))]
          : []),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(parent, ["completed", "completed"]),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionWake, "always");
          assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
        }),
      );
    },
  );
});
