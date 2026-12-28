import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { ClaudeBackgroundWorkBlocksQueryReplacementError } from "../src/orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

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

        // Parent's turn fails before the steer lands. TruCode ends the pending delegated steer
        // when the turn ends (turnEnded) rather than waiting for the provider to reject it.
        Story.emit(Provider.turnFailed(parent, { message: "upstream 503" })),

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
        // TruCode keeps a result the parent never saw pending, with the failure surfaced.
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.completionDelivery?.state, "pending");
          assert.isNull(p.runs[0]?.delegatedCompletion?.delivery ?? null);
          assert.isTrue(p.turnItems.some((item) => item.type === "error"));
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
});
