import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  RunAttemptId,
  RuntimeRequestId,
  ScheduledTaskId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";

describe("Spec: Steering & Completion Races", () => {
  const story = Story.make({ name: "steering-completion" });

  const composerSteer = (threadId: ReturnType<typeof Thread.ref>, text: string) =>
    Thread.send(threadId, text, { deliveryIntent: "steer", stageSteer: true });

  it.effect("holds a pending steer past its deadline and hands off only the saved text", () => {
    const thread = Thread.ref("edit-steer");
    const queuedId = derive.run({ threadId: thread, ordinal: 2 });
    return story(
      Story.runningTurn(thread, "first"),
      Story.when(composerSteer(thread, "original")),
      Story.runs(thread, ["running", "queued"]),
      Story.when(Thread.holdLatestSteer(thread)),
      Story.advance("10 seconds"),
      Story.runs(thread, ["running", "queued:held"]),
      Story.when(Thread.editQueued(thread, 0, { text: "edited" })),
      Story.advance("5 seconds"),
      Story.call(Provider.steerTurn, { threadId: thread, text: "edited" }),
      // A pending provider receipt is already too late, even while steerTurn is in flight.
      Story.when(Thread.holdLatestSteer(thread)),
      Story.rejected("OrchestratorDispatchError", /no longer waiting to steer/),
      Story.when(Thread.cancelQueued(thread, queuedId)),
      Story.rejected("OrchestratorDispatchError", /is not queued/),
      Story.when(Thread.editQueued(thread, queuedId, { text: "too late" })),
      Story.rejected("OrchestratorCommandRejectedError", /is not queued/),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(thread)),
    );
  });

  it.effect("a stale hold cannot stop a newer pending steer or deliver the old text", () => {
    const thread = Thread.ref("replace-steer");
    return story(
      Story.runningTurn(thread, "first"),
      Story.when(Thread.send(thread, "old", { deliveryIntent: "auto", stageSteer: true })),
      Story.advance("4 seconds"),
      Story.when(Thread.holdLatestSteer(thread)),
      Story.when(Thread.editQueued(thread, 0, { text: "new" })),
      Story.when(Thread.holdLatestSteer(thread, CommandId.make("stale"))),
      Story.rejected("OrchestratorDispatchError", /no longer waiting to steer/),
      Story.advance("2 seconds"),
      Story.runs(thread, ["running", "queued"]),
      Story.advance("3 seconds"),
      Story.call(Provider.steerTurn, { threadId: thread, text: "new" }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed", "cancelled"]),
    );
  });

  it.effect("canceling an edit restores the original steer once, even on receipt replay", () => {
    const thread = Thread.ref("discard-edit");
    const revision = CommandId.make("original-steer");
    const original = Thread.send(thread, "original", {
      commandId: revision,
      deliveryIntent: "steer",
      stageSteer: true,
    });
    return story(
      Story.runningTurn(thread, "first"),
      Story.when(original),
      Story.when(Thread.holdLatestSteer(thread)),
      Story.advance("6 seconds"),
      Story.when(Thread.holdLatestSteer(thread, revision, true)),
      Story.advance("3 seconds"),
      Story.when(original),
      Story.advance("2 seconds"),
      Story.call(Provider.steerTurn, { threadId: thread, text: "original" }),
      Story.succeed(Provider.steerTurn),
      Story.advance("6 seconds"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed", "cancelled"]),
    );
  });

  it.effect("a delayed Cancel from another client cannot release a newer edit", () => {
    const thread = Thread.ref("stale-cancel");
    const revision = CommandId.make("first-revision");
    return story(
      Story.runningTurn(thread, "first"),
      Story.when(
        Thread.send(thread, "original", {
          commandId: revision,
          deliveryIntent: "steer",
          stageSteer: true,
        }),
      ),
      Story.when(Thread.holdLatestSteer(thread)),
      Story.when(Thread.editQueued(thread, 0, { text: "saved" })),
      Story.when(Thread.holdLatestSteer(thread)),
      Story.when(Thread.holdLatestSteer(thread, revision, true)),
      Story.advance("6 seconds"),
      Story.runs(thread, ["running", "queued:held"]),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed", "queued:held"]),
      Story.when(Thread.holdLatestSteer(thread, undefined, true)),
      Story.turnStarts(thread, "saved"),
    );
  });

  it.effect("saving a different model releases the edited message for the next turn", () => {
    const thread = Thread.ref("edit-steer-model");
    const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
    return story(
      Story.runningTurn(thread, "first"),
      Story.when(composerSteer(thread, "original")),
      Story.when(Thread.holdLatestSteer(thread)),
      Story.when(Thread.editQueued(thread, 0, { text: "edited", modelSelection })),
      Story.runs(thread, ["running", "queued"]),
      Story.emit(Provider.turnCompleted(thread)),
      Story.turnStarts(thread, "edited"),
    );
  });

  it.effect("starting a later message keeps a reordered command ahead of an open edit", () => {
    const thread = Thread.ref("start-around-edit");
    const id = (ordinal: number) => derive.run({ threadId: thread, ordinal });
    return story(
      Story.runningTurn(thread, "first"),
      Story.when(composerSteer(thread, "A")),
      Story.when(Thread.holdLatestSteer(thread)),
      Story.when(Thread.queue(thread, "/review")),
      Story.when(Thread.queue(thread, "C")),
      // Move the two front messages into adjacent positions, with the newer one first.
      Story.when(Thread.promoteQueued(thread, id(3))),
      Story.when(Thread.reorderQueued(thread, id(2), id(3))),
      Story.when(Thread.reorderQueued(thread, id(3), id(2))),
      Story.when(Thread.stop(thread)),
      Story.turnInterrupts(thread),
      Story.when(Thread.startQueued(thread, id(4))),
      Story.turnStarts(thread, "C"),
      Story.when(Thread.editQueued(thread, id(2), { text: "A saved" })),
      Story.when(Thread.resumeQueue(thread)),
      Story.emit(Provider.turnCompleted(thread)),
      Story.turnStarts(thread, "/review"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.turnStarts(thread, "A saved"),
    );
  });

  it.effect("canceling an edit after Stop leaves a resumable message", () => {
    const thread = Thread.ref("stop-discard-edit");
    return story(
      Story.runningTurn(thread, "first"),
      Story.when(composerSteer(thread, "original")),
      Story.when(Thread.holdLatestSteer(thread)),
      Story.when(Thread.stop(thread)),
      Story.turnInterrupts(thread),
      Story.when(Thread.holdLatestSteer(thread, undefined, true)),
      Story.advance("6 seconds"),
      Story.runs(thread, ["interrupted", "queued:held"]),
      Story.when(Thread.resumeQueue(thread)),
      Story.turnStarts(thread, "original"),
    );
  });

  it.effect("a stale editor cannot overwrite or remove a newer pending steer", () => {
    const thread = Thread.ref("stale-editor");
    const revision = CommandId.make("original-steer");
    return story(
      Story.runningTurn(thread, "first"),
      Story.when(
        Thread.send(thread, "original", {
          commandId: revision,
          deliveryIntent: "steer",
          stageSteer: true,
        }),
      ),
      Story.when(Thread.holdLatestSteer(thread, revision)),
      Story.when(Thread.editQueued(thread, 0, { text: "saved", expectedSteerRevision: revision })),
      Story.when(Thread.editQueued(thread, 0, { text: "stale", expectedSteerRevision: revision })),
      Story.rejected("OrchestratorCommandRejectedError", /has changed/),
      Story.when(Thread.cancelQueued(thread, 0, revision)),
      Story.rejected("OrchestratorDispatchError", /has changed/),
      Story.advance("5 seconds"),
      Story.call(Provider.steerTurn, { threadId: thread, text: "saved" }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(thread)),
    );
  });

  it.effect("promoting a pending steer preserves a newer model pick", () => {
    const thread = Thread.ref("steer-model");
    const picked = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
    return story(
      Story.runningTurn(thread, "first"),
      Story.when(composerSteer(thread, "update")),
      Story.when(Thread.setModel(thread, picked)),
      Story.call(Provider.applyModelSelection, { threadId: thread, model: picked.model }),
      Story.succeed(Provider.applyModelSelection),
      Story.advance("5 seconds"),
      Story.call(Provider.steerTurn, { threadId: thread, text: "update" }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(thread)),
      Story.projection(thread, (projection) => {
        assert.deepEqual(projection.thread.modelSelection, picked);
      }),
    );
  });

  it.effect("Stop then Resume keeps a pending steer held until the edit is saved", () => {
    const thread = Thread.ref("resume-before-save");
    return story(
      Story.runningTurn(thread, "first"),
      Story.when(composerSteer(thread, "original")),
      Story.when(Thread.holdLatestSteer(thread)),
      Story.when(Thread.stop(thread)),
      Story.call(Provider.interruptTurn, { threadId: thread }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(thread)),
      Story.when(Thread.resumeQueue(thread)),
      Story.advance("6 seconds"),
      Story.runs(thread, ["interrupted", "queued:held"]),
      Story.when(Thread.editQueued(thread, 0, { text: "edited" })),
      Story.when(Thread.resumeQueue(thread)),
      Story.turnStarts(thread, "edited"),
    );
  });

  it.effect("a pending steer held for editing stays put when another message is queued", () => {
    const thread = Thread.ref("hold-only-steer");
    return story(
      Story.runningTurn(thread, "first"),
      Story.when(composerSteer(thread, "original")),
      Story.when(Thread.holdLatestSteer(thread)),
      Story.when(Thread.queue(thread, "independent")),
      Story.when(Thread.resumeQueue(thread)),
      Story.runs(thread, ["running", "queued:held", "queued"]),
      Story.emit(Provider.turnCompleted(thread)),
      Story.turnStarts(thread, "independent"),
      Story.advance("6 seconds"),
      Story.runs(thread, ["completed", "queued:held", "running"]),
      Story.when(Thread.editQueued(thread, 0, { text: "edited" })),
      Story.emit(Provider.turnCompleted(thread)),
      Story.turnStarts(thread, "edited"),
    );
  });

  it.effect("cancelling a pending steer prevents both steering and follow-up delivery", () => {
    const thread = Thread.ref("retract-steer");
    return story(
      Story.runningTurn(thread, "first"),
      Story.when(composerSteer(thread, "withdraw")),
      Story.when(Thread.cancelQueued(thread)),
      Story.advance("6 seconds"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed", "cancelled"]),
    );
  });

  it.effect("Send now wins once over the pending steer timer", () => {
    const thread = Thread.ref("send-steer-now");
    return story(
      Story.runningTurn(thread, "first"),
      Story.when(composerSteer(thread, "go")),
      Story.when(Thread.promoteQueued(thread, 0)),
      Story.call(Provider.steerTurn, { threadId: thread, text: "go" }),
      Story.succeed(Provider.steerTurn),
      Story.advance("6 seconds"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed", "cancelled"]),
    );
  });

  it.effect("a pending steer becomes one follow-up if the target finishes first", () => {
    const thread = Thread.ref("finish-before-steer");
    const picked = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
    return story(
      Story.runningTurn(thread, "first"),
      Story.when(composerSteer(thread, "follow up")),
      Story.when(Thread.setModel(thread, picked)),
      Story.call(Provider.applyModelSelection, { threadId: thread, model: picked.model }),
      Story.succeed(Provider.applyModelSelection),
      Story.emit(Provider.turnCompleted(thread)),
      Story.turnStarts(thread, "follow up"),
      Story.projection(thread, ({ runs, thread }) => {
        assert.deepEqual(thread.modelSelection, picked);
        assert.deepEqual(runs[1]?.modelSelection, picked);
      }),
      Story.advance("6 seconds"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed", "completed"]),
    );
  });

  it.effect("a save racing Stop leaves the pending steer on hold", () => {
    const thread = Thread.ref("stop-edit");
    return story(
      Story.runningTurn(thread, "first"),
      Story.when(composerSteer(thread, "original")),
      Story.when(Thread.holdLatestSteer(thread)),
      Story.when(Thread.stop(thread)),
      Story.call(Provider.interruptTurn, { threadId: thread }),
      Story.when(Thread.editQueued(thread, 0, { text: "edited" })),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(thread)),
      Story.advance("6 seconds"),
      Story.runs(thread, ["interrupted", "queued:held"]),
      Story.when(Thread.resumeQueue(thread)),
      Story.turnStarts(thread, "edited"),
    );
  });

  const askQuestion = (thread: Parameters<typeof Provider.userInputRequest>[0]) =>
    Story.emit(
      Provider.userInputRequest(thread, {
        id: "question",
        responseMode: "message",
        questions: [{ id: "q", header: "Confirm", question: "Continue?", options: [] }],
      }),
    );

  it.effect("a question arriving during a pending steer leaves it in the ordinary queue", () => {
    const thread = Thread.ref("question-before-steer");
    return story(
      Story.runningTurn(thread, "first"),
      Story.when(composerSteer(thread, "later")),
      askQuestion(thread),
      Story.advance("6 seconds"),
      Story.runs(thread, ["running", "queued"]),
      Story.projection(thread, (projection) => {
        assert.isUndefined(projection.runs.at(-1)?.pendingSteer);
      }),
      Story.when(Thread.cancelQueued(thread)),
    );
  });

  const caller = Thread.ref("launcher");
  const launchNotice = (outcome: "completed" | "failed" | "cancelled") =>
    Thread.queue(caller, `launch ${outcome}`, {
      createdBy: "agent",
      creationSource: "server",
      notification: {
        source: { kind: "system", launchedThreadId: Thread.ref("launched") },
        outcome,
        summary: `Launched thread ${outcome}`,
      },
    });

  // Launch notices are steered only into sessions whose steer receipts prove the model read them.
  const receipts = Story.make({
    name: "launch-receipts",
    providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
  });

  it.effect("[#59277] steers launch completions while other system notices stay queued", () =>
    receipts(
      Story.runningTurn(caller, "coordinate"),
      Story.when(
        Thread.queue(caller, "other notice", {
          createdBy: "agent",
          creationSource: "server",
          notification: { source: { kind: "system" }, outcome: "completed", summary: "Done" },
        }),
        launchNotice("completed"),
      ),
      // The adapter learns the notice is requeued if unread from the steer, not its origin.
      Story.call(Provider.steerTurn, {
        threadId: caller,
        text: "launch completed",
        requeuedIfUnread: true,
      }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(caller, { status: "completed" })),
      Story.emit(Provider.turnCompleted(caller)),
      Story.turnStarts(caller, "other notice"),
      Story.emit(Provider.turnCompleted(caller)),
      Story.runs(caller, ["completed", "completed"]),
    ),
  );

  it.effect("queues a launch notice for a provider without steer receipts", () =>
    story(
      Story.runningTurn(caller, "coordinate"),
      Story.when(launchNotice("completed")),
      Story.runs(caller, ["running", "queued"]),
    ),
  );

  it.effect("awaits only launch notices from a provider that reports only their reads", () => {
    const noticeReads = Story.make({
      name: "launch-notice-reads",
      providers: { codex: { driver: "codex", reportsLaunchNoticeReads: true } },
    });
    return noticeReads(
      Story.runningTurn(caller, "coordinate"),
      Story.when(Thread.steer(caller, "also this")),
      Story.call(Provider.steerTurn, { threadId: caller, text: "also this" }),
      Story.succeed(Provider.steerTurn),
      Story.when(launchNotice("completed")),
      Story.call(Provider.steerTurn, { threadId: caller, text: "launch completed" }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(caller)),
      // Only the unread notice is sent again; the user's steer never waited for a receipt.
      Story.turnStarts(caller, "launch completed"),
      Story.emit(Provider.turnCompleted(caller)),
      Story.runs(caller, ["completed", "completed"]),
    );
  });

  it.effect("sends a launch notice the provider refused as the next turn, once", () =>
    receipts(
      Story.runningTurn(caller, "coordinate"),
      Story.when(launchNotice("failed")),
      Story.call(Provider.steerTurn, { threadId: caller, text: "launch failed" }),
      // The adapters report an automatic steer they could not submit as dropped unread.
      Story.emit(Provider.steerUpdated(caller, { status: "cancelled" })),
      Story.fail(Provider.steerTurn, Provider.steerError("delivery failed")),
      // Still unread, so a restart before the follow-up commits finds it.
      Story.projection(caller, (p) => {
        assert.equal(p.turnItems.find((item) => item.type === "notification")?.status, "pending");
      }),
      Story.emit(Provider.turnCompleted(caller)),
      Story.advance("1 second"),
      Story.turnStarts(caller, "launch failed"),
      Story.emit(Provider.turnCompleted(caller)),
      Story.runs(caller, ["completed", "completed"]),
      Story.projection(caller, (p) => {
        assert.lengthOf(
          p.messages.filter((message) => message.notification !== undefined),
          1,
        );
        assert.equal(p.turnItems.find((item) => item.type === "notification")?.outcome, "failed");
      }),
    ),
  );

  for (const receipt of ["pending", "cancelled"] as const) {
    it.effect(`holds a launch notice the provider reported ${receipt} across Stop`, () =>
      receipts(
        Story.runningTurn(caller, "coordinate"),
        Story.when(launchNotice("completed")),
        Story.call(Provider.steerTurn, { threadId: caller }),
        Story.emit(Provider.steerUpdated(caller, { status: "pending" })),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(caller, { status: receipt })),
        Story.projection(caller, (p) => {
          assert.equal(p.turnItems.find((item) => item.type === "notification")?.status, "pending");
        }),
        Story.when(Thread.stop(caller)),
        Story.turnInterrupts(caller),
        Story.runs(caller, ["interrupted", "queued:held"]),
        Story.when(Thread.resumeQueue(caller)),
        Story.turnStarts(caller, "launch completed"),
        Story.emit(Provider.turnCompleted(caller)),
        Story.runs(caller, ["interrupted", "completed"]),
      ),
    );
  }

  it.effect("never interrupts tools to report a launch completion", () => {
    const interrupting = Story.make({
      name: "interrupting-steer",
      providers: {
        codex: {
          driver: "codex",
          reportsSteerAcceptance: true,
          capabilities: { turns: { activeSteeringInterruptsTools: true } },
        },
      },
    });
    return interrupting(
      Story.runningTurn(caller, "coordinate"),
      Story.when(launchNotice("completed")),
      Story.runs(caller, ["running", "queued"]),
    );
  });

  it.effect(
    "promotes a steering message to the next run when completion wins during delivery",
    () => {
      const t1 = Thread.ref("steer-race-delivery");
      return story(
        Story.runningTurn(t1, "first"),

        // User steers while turn 1 is running; steerTurn suspends at the provider boundary.
        Story.when(Thread.steer(t1, "follow-up")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "follow-up" }),

        // Before steerTurn responds, turn 1 finishes and the provider rejects the late steer.
        Story.emit(Provider.turnCompleted(t1)),
        Story.fail(Provider.steerTurn, Provider.steerError("turn already completed")),

        // Server automatically starts a fresh run for the steering message.
        Story.turnStarts(t1, "follow-up"),
        Story.runs(t1, ["completed", "running"]),
      );
    },
  );

  it.effect("[PR #67574] queues an answer to an async question while Stop is in flight", () => {
    const stopping = Thread.ref("answer-question-stopping");
    const held = Thread.ref("answer-question-held");
    return story(
      Story.runningTurn(stopping, "first"),
      askQuestion(stopping),
      Story.when(Thread.stop(stopping)),
      Story.call(Provider.interruptTurn, { threadId: stopping }),
      Story.when(Thread.respond(stopping, "question", { answers: { q: "Yes" } })),
      Story.runs(stopping, ["running", "queued"]),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(stopping)),
      Story.turnStarts(stopping, /Continue\?\nYes/),
      Story.runs(stopping, ["interrupted", "running"]),

      Story.runningTurn(held, "first"),
      askQuestion(held),
      Story.when(Thread.queue(held, "already queued")),
      Story.when(Thread.stop(held)),
      Story.call(Provider.interruptTurn, { threadId: held }),
      Story.when(Thread.respond(held, "question", { answers: { q: "Yes" } })),
      Story.runs(held, ["running", "queued:held", "queued:held"]),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(held)),
      Story.runs(held, ["interrupted", "queued:held", "queued:held"]),
    );
  });

  it.effect("a failed run's unanswered steer does not block the next send", () => {
    const t1 = Thread.ref("failed-with-unanswered-steer");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.steer(t1, "follow-up")),
      Story.call(Provider.steerTurn, { threadId: t1 }),
      Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
      Story.emit(Provider.turnFailed(t1, { message: "provider disconnected" })),
      Story.runs(t1, ["failed", "queued:held"]),

      Story.when(Thread.send(t1, "retry")),
      Story.turnStarts(t1, "retry"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "follow-up"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "completed", "completed"]),
    );
  });

  it.effect("keeps the queue held when a steer fails after Stop and provider completion", () => {
    const t1 = Thread.ref("stop-before-steer-failure");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "later")),
      Story.when(Thread.steer(t1, "redirect")),
      Story.call(Provider.steerTurn, { threadId: t1 }),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnCompleted(t1)),
      Story.fail(Provider.steerTurn, Provider.steerError("turn already completed")),
      Story.runs(t1, ["interrupted", "queued:held"]),
    );
  });

  it.effect(
    "queues a steering message until turn completion when the provider declines steering",
    () => {
      const t1 = Thread.ref("steer-declined");
      return story(
        Story.runningTurn(t1, "first"),

        Story.when(Thread.steer(t1, "second")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "second" }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),

        // Still on turn 1 while running, with the declined steer queued behind it.
        Story.runs(t1, ["running", "queued"]),

        // Once turn 1 finishes, the queued steer starts automatically.
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "second"),
        Story.runs(t1, ["completed", "running"]),
      );
    },
  );

  it.effect("returns declined promotions to their places ahead of a newer message", () => {
    const t1 = Thread.ref("promote-declined-overlap");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "one")),
      Story.when(Thread.queue(t1, "two")),

      Story.when(Thread.promoteQueued(t1, 1)),
      Story.call(Provider.steerTurn, { threadId: t1, text: "two" }),
      Story.when(Thread.promoteQueued(t1, 0)),
      Story.when(Thread.queue(t1, "three")),
      Story.fail(Provider.steerTurn, Provider.steerDeclined()),
      Story.call(Provider.steerTurn, { threadId: t1, text: "one" }),
      Story.fail(Provider.steerTurn, Provider.steerDeclined()),

      ...["one", "two", "three"].flatMap((text) => [
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, text),
      ]),
    );
  });

  it.effect("moves only the message the user moves while a promotion is in flight", () => {
    const t1 = Thread.ref("promote-declined-move");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "one")),
      Story.when(Thread.queue(t1, "two")),
      Story.when(Thread.queue(t1, "three")),
      Story.when(Thread.queue(t1, "four")),

      Story.when(Thread.promoteQueued(t1, 1)),
      Story.call(Provider.steerTurn, { threadId: t1, text: "two" }),
      // The queue shows "one", "three", "four".
      Story.when(Thread.reorderQueued(t1, 1, 0)),
      Story.fail(Provider.steerTurn, Provider.steerDeclined()),

      ...["three", "one", "two", "four"].flatMap((text) => [
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, text),
      ]),
    );
  });

  it.effect("keeps a promoted command ahead of an earlier promotion that declines", () => {
    const t1 = Thread.ref("promote-declined-command-priority");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "one")),
      Story.when(Thread.queue(t1, "two")),
      Story.when(Thread.queue(t1, "/help")),

      Story.when(Thread.promoteQueued(t1, 0)),
      Story.call(Provider.steerTurn, { threadId: t1, text: "one" }),
      // Promoting a command moves it to the front even while "one" is in flight.
      Story.when(Thread.promoteQueued(t1, 1)),
      Story.fail(Provider.steerTurn, Provider.steerDeclined()),

      ...["/help", "one", "two"].flatMap((text) => [
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, text),
      ]),
    );
  });

  it.effect(
    "keeps a declined ordinary steer ahead of later queued messages after a reorder",
    () => {
      const t1 = Thread.ref("ordinary-steer-declined-after-reorder");
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "one")),
        Story.when(Thread.steer(t1, "steer")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "steer" }),
        Story.when(Thread.queue(t1, "two")),
        Story.when(Thread.queue(t1, "three")),
        // Moving "three" before "two" leaves "steer" between "one" and both later messages.
        Story.when(Thread.reorderQueued(t1, 2, 1)),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),

        ...["one", "steer", "three", "two"].flatMap((text) => [
          Story.emit(Provider.turnCompleted(t1)),
          Story.turnStarts(t1, text),
        ]),
      );
    },
  );

  it.effect(
    "queues a steering message when the provider supports neither native steering nor interrupt-restart",
    () => {
      const noSteerStory = Story.make({
        name: "no-native-steer",
        providers: {
          codex: {
            driver: "codex",
            capabilities: {
              turns: {
                supportsActiveSteering: false,
                supportsSteeringByInterruptRestart: false,
              },
            },
          },
        },
      });
      const t1 = Thread.ref("no-steer");
      return noSteerStory(
        Story.runningTurn(t1, "first"),

        // No steerTurn or interruptTurn call is made; the message queues directly behind the active turn.
        Story.when(Thread.steer(t1, "queued-instead")),
        Story.runs(t1, ["running", "queued"]),

        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "queued-instead"),
        Story.runs(t1, ["completed", "running"]),
      );
    },
  );

  it.effect(
    "restarts the active turn when native steering is unsupported but interrupt-restart is",
    () => {
      const restartStory = Story.make({
        name: "steer-interrupt-restart",
        providers: {
          codex: {
            driver: "codex",
            capabilities: {
              turns: {
                supportsActiveSteering: false,
                supportsSteeringByInterruptRestart: true,
              },
            },
          },
        },
      });
      const t1 = Thread.ref("steer-restart");
      return restartStory(
        Story.runningTurn(t1, "first"),

        Story.when(Thread.steer(t1, "redirect")),
        Story.turnInterrupts(t1),
        Story.turnStarts(t1, "redirect"),
        Story.runs(t1, ["running"]),
      );
    },
  );

  it.effect("drains queued messages in FIFO order after each turn completes", () => {
    const t1 = Thread.ref("fifo-queue");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "second")),
      Story.when(Thread.queue(t1, "third")),
      Story.runs(t1, ["running", "queued", "queued"]),

      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "second"),
      Story.runs(t1, ["completed", "running", "queued"]),

      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "third"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed", "completed"]),
      Story.projection(t1, (p) => {
        assert.deepEqual(
          p.messages.filter((m) => m.role === "user").map((m) => m.text),
          ["first", "second", "third"],
        );
      }),
    );
  });

  it.effect("starts a selected held message once and preserves the remaining queue order", () => {
    const t1 = Thread.ref("start-selected-held");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "second")),
      Story.when(Thread.queue(t1, "third")),
      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),
      Story.runs(t1, ["interrupted", "queued:held", "queued:held"]),

      // Explicitly start the second held message ("third"); starting it releases the hold so "second" runs next.
      Story.when(Thread.startQueued(t1, 1)),
      Story.turnStarts(t1, "third"),
      Story.emit(Provider.turnCompleted(t1)),

      Story.turnStarts(t1, "second"),
      Story.runs(t1, ["interrupted", "completed", "running"]),
    );
  });

  it.effect("keeps a start_immediately send queued when it races an already-running turn", () => {
    const t1 = Thread.ref("send-races-running");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.send(t1, "raced-second")),
      Story.runs(t1, ["running", "queued"]),

      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "raced-second"),
      Story.runs(t1, ["completed", "running"]),
    );
  });

  it.effect(
    "moves a promoted message that needs its own turn to the front instead of steering",
    () => {
      const ownTurnStory = Story.make({
        name: "needs-own-turn",
        providers: {
          codex: {
            driver: "codex",
            needsOwnTurn: ({ text }) => Effect.succeed(text.startsWith("/review")),
          },
        },
      });
      const t1 = Thread.ref("promote-own-turn");
      return ownTurnStory(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "ordinary")),
        Story.when(Thread.queue(t1, "/review changes")),
        Story.runs(t1, ["running", "queued", "queued"]),

        // Promoting "/review changes" does NOT call steerTurn; it jumps ahead of "ordinary".
        Story.when(Thread.promoteQueued(t1, 1)),
        Story.runs(t1, ["running", "queued", "queued"]),

        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "/review changes"),
        Story.emit(Provider.turnCompleted(t1)),

        Story.turnStarts(t1, "ordinary"),
        Story.runs(t1, ["completed", "completed", "running"]),
      );
    },
  );

  it.effect("only an explicit restart of the same attempt interrupts for a queued skill", () => {
    const t1 = Thread.ref("restart-skill");
    return Story.make({
      name: "restart-skill",
      providers: {
        codex: {
          driver: "codex",
          needsOwnTurn: ({ text }) => Effect.succeed(text.includes("$review")),
        },
      },
    })(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "$review changes")),
      Story.when(Thread.queue(t1, "$review tests")),
      Story.when(Thread.promoteQueued(t1)),
      Story.rejected("OrchestratorDispatchError", /Skills can't join/),
      Story.when(Thread.promoteQueued(t1, 0, { restartForSkill: RunAttemptId.make("stale") })),
      Story.rejected("OrchestratorDispatchError", /turn or queue changed/),
      Story.when(Thread.promoteQueued(t1, 1, { restartForSkill: "current" })),
      Story.rejected("OrchestratorDispatchError", /turn or queue changed/),
      Story.runs(t1, ["running", "queued", "queued"]),
      Story.when(Thread.promoteQueued(t1, 0, { restartForSkill: "current" })),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.turnStarts(t1, "$review changes"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "$review tests"),
      Story.runs(t1, ["interrupted", "completed", "running"]),
    );
  });

  it.effect("steers a promoted reply whose quoted response names a skill", () => {
    const skillStory = Story.make({
      name: "reply-quotes-skill",
      providers: {
        codex: {
          driver: "codex",
          needsOwnTurn: ({ text }) => Effect.succeed(text.includes("$review")),
        },
      },
    });
    const t1 = Thread.ref("reply-quotes-skill");
    return skillStory(
      Story.runningTurn(t1, "first"),
      Story.when(
        Thread.queue(t1, "[$review was blocked](t3-context://v1/response/response_m1) Why?"),
      ),
      Story.when(Thread.promoteQueued(t1, 0)),
      Story.call(Provider.steerTurn, { threadId: t1 }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect(
    "delivers approval decline with feedback to the provider and rejects responses to expired requests",
    () => {
      const t1 = Thread.ref("runtime-request-respond");
      return story(
        Story.runningTurn(t1, "run command"),
        Story.emit(Provider.approvalRequest(t1, { id: "req-decline", supportsFeedback: true })),
        Story.when(
          Thread.respond(t1, "req-decline", {
            decision: "decline",
            feedback: "Use an explicit path.",
          }),
        ),
        Story.call(Provider.respondToRuntimeRequest, {
          threadId: t1,
          requestId: RuntimeRequestId.make("req-decline"),
          decision: "decline",
          feedback: "Use an explicit path.",
        }),
        Story.succeed(Provider.respondToRuntimeRequest),

        // A pending live request expires when its session stream ends; responding afterwards is rejected.
        Story.emit(Provider.approvalRequest(t1, { id: "req-expired", supportsFeedback: true })),
        Story.emit(Provider.streamEnded(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.succeed(Provider.interruptTurn),
        Story.when(
          Thread.respond(t1, "req-expired", {
            decision: "decline",
            feedback: "Too late.",
          }),
        ),
        Story.rejected("OrchestratorDispatchError", /is expired/),
      );
    },
  );
});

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

  it.effect.each(["new turn", "steering restart"] as const)(
    "[#65727] Stop interrupts earlier background work during a %s",
    (start) => {
      const thread = Thread.ref("stop-during-start");
      return story(
        Story.runningTurn(thread, "start background work"),
        ...(start === "new turn"
          ? [
              // A nested subagent can appear only in the provider's roster.
              Story.emit(
                Provider.backgroundTasks(thread, [{ taskId: "review", kind: "subagent" }]),
              ),
              Story.emit(Provider.turnCompleted(thread, { childTurnsContinue: true })),
              Story.when(Thread.send(thread, "next")),
            ]
          : [
              Story.emit(Provider.commandItem(thread, { id: "build", command: "vp build" })),
              Story.when(Thread.restart(thread, "change direction")),
              Story.turnInterrupts(thread),
            ]),
        Story.call(Provider.startTurn, { threadId: thread }),
        Story.when(Thread.stop(thread)),
        Story.call(Provider.interruptTurn, { threadId: thread, requestRuntimeRestart: true }),
        Story.runs(thread, start === "new turn" ? ["completed", "interrupted"] : ["interrupted"]),
        // A send can claim the thread before the interrupt finishes clearing older work.
        Story.when(Thread.send(thread, "follow-up")),
        Story.succeed(Provider.interruptTurn),
        Story.turnStarts(thread, /follow-up$/),
        Story.emit(Provider.turnCompleted(thread)),
        Story.shell(thread, (shell) => assert.deepEqual(shell.pendingBackgroundTasks, [])),
      );
    },
  );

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

  it.effect("keeps interrupting a turn that starts after Stop until it ends", () => {
    const t1 = Thread.ref("stop-late-turn-refused");
    const refused = Story.fail(
      Provider.interruptTurn,
      (call) =>
        new ProviderAdapter.ProviderAdapterInterruptError({
          driver: call.driver,
          providerThreadId: call.providerThreadId,
          providerTurnId: call.providerTurnId,
          cause: "Provider is busy.",
        }),
    );
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "work")),
      Story.call(Provider.startTurn, { threadId: t1, text: "work" }),
      Story.succeed(Provider.startTurn),
      Story.when(Thread.stop(t1)),
      Story.runs(t1, ["interrupted"]),

      Story.emit(Provider.noWait(Provider.turnRunning(t1))),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      refused,
      Story.advance("15 seconds"),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      refused,

      // A turn that ends by itself is not asked again; an extra call fails the story.
      Story.emit(Provider.noWait(Provider.turnCompleted(t1))),
      Story.advance("15 seconds"),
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

/**
 * High-consequence regression guards migrated from legacy SteeringCompletion / ThreadStop suites.
 * Each test names the exact user-visible symptom it guards against.
 */
describe("Regressions: Steering & Stop Safety", () => {
  const story = Story.make({
    name: "steering-stop-regressions",
    providers: { codex: { prefersMessageReferences: true } },
  });

  it.effect(
    "a restart delivers pending agent steers once and leaves the sender free to continue",
    () => {
      const t = Thread.ref("restart-steers");
      const sender = {
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: Thread.ref("worker"),
        deliveryIntent: "auto",
      } as const;
      const steer = (text: string, expected: RegExp) => [
        Story.when(Thread.send(t, text, sender)),
        Story.call(Provider.steerTurn, { threadId: t, text: expected }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(t, { status: "pending" })),
      ];
      return story(
        Story.runningTurn(t, "first"),
        ...steer("update one", /update one$/),
        ...steer("long update ".repeat(200), /t3_thread_read .*"itemId":"turn-item:message:/),
        Story.when(Thread.restart(t, "replacement")),
        Story.turnInterrupts(t),
        Story.turnStarts(
          t,
          /worker[^\n]*\n\nupdate one\n\n[^\n]*worker[^\n]*\n\n[^\n]*t3_thread_read [^\n]*\n\nUser message:\nreplacement$/,
        ),
        Story.emit(Provider.restartPromptRecorded(t)),
        Story.emit(Provider.turnCompleted(t)),
        Story.runs(t, ["completed"]),
        Story.when(Thread.send(t, "next", sender)),
        Story.turnStarts(t, /next$/),
        Story.runs(t, ["completed", "running"]),
      );
    },
  );

  it.effect("requeues an unread steer when the replacement drops its prompt", () => {
    const t = Thread.ref("dropped-restart");
    return story(
      Story.runningTurn(t, "first"),
      Story.when(Thread.steer(t, "update")),
      Story.call(Provider.steerTurn, { threadId: t }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(t, { status: "pending" })),
      Story.when(Thread.restart(t, "replacement")),
      Story.turnInterrupts(t),
      Story.turnStarts(t, "update\n\nreplacement"),
      Story.emit(Provider.turnInterrupted(t, { promptDropped: true })),
      Story.turnStarts(t, /update$/),
      Story.runs(t, ["interrupted", "running"]),
    );
  });

  it.effect("a linked agent's queued command only holds back its own auto sends", () => {
    const target = Thread.ref("target");
    const agent = { createdBy: "agent", creationSource: "mcp", deliveryIntent: "auto" } as const;
    const sender = {
      environmentId: EnvironmentId.make("one"),
      threadId: Thread.ref("sender"),
      title: "Sender",
    };
    const send = (text: string, linkedSender = sender) =>
      Story.when(Thread.send(target, text, { ...agent, linkedSender }));
    return story(
      Story.runningTurn(target, "first"),
      send("/context"),
      send("same sender", { ...sender, title: "Renamed" }),
      Story.runs(target, ["running", "queued", "queued"]),

      send("other thread", { ...sender, threadId: Thread.ref("other") }),
      Story.call(Provider.steerTurn, { threadId: target, text: /other thread$/ }),
      Story.succeed(Provider.steerTurn),
      send("other environment", { ...sender, environmentId: EnvironmentId.make("two") }),
      Story.call(Provider.steerTurn, { threadId: target, text: /other environment$/ }),
      Story.succeed(Provider.steerTurn),

      Story.when(Thread.send(target, "/help", agent)),
      Story.when(Thread.send(target, "unknown sender", agent)),
      Story.runs(target, ["running", "queued", "queued", "queued", "queued"]),
    );
  });

  it.effect(
    "queued automatic notifications do not trip the same-sender barrier for agent auto sends",
    () => {
      const target = Thread.ref("notice-same-sender-barrier");
      const agent = { createdBy: "agent", creationSource: "mcp", deliveryIntent: "auto" } as const;
      return story(
        Story.runningTurn(target, "first"),
        Story.when(
          Thread.queue(target, "launch completed", {
            createdBy: "agent",
            creationSource: "server",
            notification: {
              source: { kind: "system", launchedThreadId: Thread.ref("launched-child") },
              outcome: "completed",
              summary: "Launched thread completed",
            },
          }),
          Thread.queue(target, "Handoff succeeded.", {
            createdBy: "agent",
            creationSource: "server",
            senderThreadId: target,
            notification: {
              source: { kind: "system" },
              outcome: "updated",
              summary: "Resumed thread",
            },
          }),
        ),
        Story.when(
          Thread.send(target, "scheduled check", {
            ...agent,
            scheduledTaskId: ScheduledTaskId.make("task:agent-scheduled"),
          }),
        ),
        Story.call(Provider.steerTurn, { threadId: target, text: /scheduled check$/ }),
        Story.succeed(Provider.steerTurn),
        Story.when(Thread.send(target, "same thread check", { ...agent, senderThreadId: target })),
        Story.call(Provider.steerTurn, { threadId: target, text: /same thread check$/ }),
        Story.succeed(Provider.steerTurn),
        Story.runs(target, ["running", "queued", "queued"]),
      );
    },
  );

  it.effect("[#58176] agent auto sends stop overtaking a turn queued for too long", () => {
    const target = Thread.ref("queued-turn-fairness");
    const agent = { createdBy: "agent", creationSource: "mcp", deliveryIntent: "auto" } as const;
    const from = (sender: string) => ({ ...agent, senderThreadId: Thread.ref(sender) });
    return story(
      Story.runningTurn(target, "first"),
      Story.when(
        Thread.queue(target, "next task", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: Thread.ref("lead"),
          explicitQueue: true,
        }),
      ),
      Story.when(Thread.send(target, "lead fix", from("lead"))),
      Story.call(Provider.steerTurn, { threadId: target }),
      Story.succeed(Provider.steerTurn),
      Story.when(Thread.send(target, "worker ping", from("worker"))),
      Story.call(Provider.steerTurn, { threadId: target }),
      Story.succeed(Provider.steerTurn),
      Story.runs(target, ["running", "queued"]),

      Story.advance("5 minutes"),
      Story.when(Thread.send(target, "late ping", from("worker"))),
      Story.when(
        Thread.steer(target, "explicit steer", { ...from("worker"), deliveryIntent: "steer" }),
      ),
      Story.call(Provider.steerTurn, { threadId: target }),
      Story.succeed(Provider.steerTurn),
      Story.runs(target, ["running", "queued", "queued"]),

      Story.emit(Provider.turnCompleted(target)),
      Story.turnStarts(target, /next task/),
      Story.emit(Provider.turnCompleted(target)),
      Story.turnStarts(target, /late ping/),
    );
  });

  it.effect("[PR #16926] refuses explicit steers after Stop and queues a composer steer", () => {
    const t1 = Thread.ref("no-steer-after-stop");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),

      // Stop is already committed (interrupt in flight); explicit target-run and agent steers fail.
      Story.when(Thread.steer(t1, "too late")),
      Story.rejected("OrchestratorDispatchError", /is stopping and cannot be steered/),
      Story.when(
        Thread.send(t1, "agent too late", {
          createdBy: "agent",
          creationSource: "mcp",
          deliveryIntent: "steer",
        }),
      ),
      Story.rejected("OrchestratorDispatchError", /is stopping and cannot be steered/),

      // A user composer steer in the same window queues cleanly instead of failing.
      Story.when(Thread.send(t1, "follow up after stop", { deliveryIntent: "steer" })),
      Story.runs(t1, ["running", "queued"]),

      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.turnStarts(t1, "follow up after stop"),
      Story.runs(t1, ["interrupted", "running"]),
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
        Story.call(Provider.steerTurn, { threadId: t1 }),
        Story.succeed(Provider.steerTurn),
      );
    },
  );

  it.effect(
    "requeues an unread steer between older and newer queued messages, preserving its model even when promoted again",
    () => {
      const t1 = Thread.ref("unread-steer-order");
      const codex = ProviderInstanceId.make("codex");
      const altModel = { instanceId: codex, model: "alt-model" };
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "before")),
        Story.when(Thread.steer(t1, "steer")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "steer" }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
        Story.when(Thread.queue(t1, "after", { modelSelection: altModel })),

        // Turn 1 ends without consuming the steer: "before" runs first, "steer" waits behind it on its own model.
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "before"),
        Story.projection(t1, (p) => {
          const queued = p.runs
            .filter((run) => run.status === "queued")
            .toSorted(
              (left, right) =>
                (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
            );
          assert.deepEqual(
            queued.map((run) => p.messages.find((m) => m.id === run.userMessageId)?.text),
            ["steer", "after"],
          );
          assert.equal(queued[0]?.modelSelection.model, "test-model");
          assert.equal(queued[1]?.modelSelection.model, "alt-model");
        }),

        // Promoting the requeued steer into "before" and leaving it unread again still runs it before "after".
        Story.when(Thread.promoteQueued(t1, 0)),
        Story.call(Provider.steerTurn, { threadId: t1, text: "steer" }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "steer"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "after", { model: "alt-model" }),
        Story.emit(Provider.turnCompleted(t1)),
      );
    },
  );

  it.effect("tells the sending thread when Stop drops its unread MCP steer", () => {
    const sender = Thread.ref("mcp-steer-sender");
    const target = Thread.ref("mcp-steer-target");
    const handoff = "Please review the auth module and reply to me";
    return story(
      Story.when(Thread.create(sender)),
      Story.runningTurn(target, "busy work"),
      Story.when(
        Thread.steer(target, handoff, {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: sender,
        }),
      ),
      Story.call(Provider.steerTurn, { threadId: target }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(target, { status: "pending" })),

      Story.when(Thread.stop(target)),
      Story.call(Provider.interruptTurn, { threadId: target }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnCompleted(target)),

      // The target thread records the dropped steer.
      Story.projection(target, (p) => {
        assert.isTrue(
          p.turnItems.some(
            (item) =>
              item.type === "system_notice" && item.title === "Steer delivery not confirmed",
          ),
        );
      }),
      // The sending thread already moved on; it must learn the handoff was dropped.
      Story.projection(sender, (p) => {
        const mentionsHandoff = (text: string | undefined) =>
          text !== undefined && text.includes(handoff);
        assert.isTrue(
          p.messages.some((message) => mentionsHandoff(message.text)) ||
            p.turnItems.some(
              (item) => item.type === "system_notice" && mentionsHandoff(item.message),
            ),
          "sender thread got no notice that its steer was dropped",
        );
      }),
      // The notice wakes the sending agent so it can resend.
      Story.turnStarts(sender, /may not have been delivered/),
    );
  });

  it.effect("tells the sending thread when the provider drops its unread MCP steer at Stop", () => {
    const sender = Thread.ref("adapter-steer-sender");
    const target = Thread.ref("adapter-steer-target");
    return story(
      Story.when(Thread.create(sender)),
      Story.runningTurn(target, "busy work"),
      Story.when(
        Thread.steer(target, "Review the README", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: sender,
        }),
      ),
      Story.call(Provider.steerTurn, { threadId: target }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(target, { status: "pending" })),

      Story.when(Thread.stop(target)),
      Story.call(Provider.interruptTurn, { threadId: target }),
      Story.succeed(Provider.interruptTurn),
      // Like Pi clearing its queue, the adapter itself reports the steer dropped.
      Story.emit(Provider.steerUpdated(target, { status: "cancelled" })),
      Story.emit(Provider.turnCompleted(target)),

      Story.turnStarts(sender, /Review the README/),
    );
  });

  it.effect(
    "holds queued messages including an unread steer in order when the provider stream ends",
    () => {
      const t1 = Thread.ref("unread-steer-stream-exit");
      const codex = ProviderInstanceId.make("codex");
      const altModel = { instanceId: codex, model: "alt-model" };
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "before")),
        Story.when(Thread.steer(t1, "steer")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "steer" }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
        Story.when(Thread.queue(t1, "after", { modelSelection: altModel })),

        Story.emit(Provider.streamEnded(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.succeed(Provider.interruptTurn),
        Story.projection(t1, (p) => {
          const queued = p.runs
            .filter((run) => run.status === "queued")
            .toSorted(
              (left, right) =>
                (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
            );
          assert.deepEqual(
            queued.map((run) => [
              p.messages.find((m) => m.id === run.userMessageId)?.text,
              run.queueHeld === true,
            ]),
            [
              ["before", true],
              ["steer", true],
              ["after", true],
            ],
          );
        }),
      );
    },
  );

  it.effect(
    "[#66535] a completion reported while a stopped turn's history is checked is kept",
    () => {
      const thread = Thread.ref("stopped-history-check");
      const completed = Story.projection(thread, ({ providerTurns }) => {
        assert.equal(providerTurns[0]?.status, "completed");
        assert.isUndefined(providerTurns[0]?.promptDropped);
      });
      return Story.make({
        name: "stopped-history-check",
        providers: { codex: { scriptNativeTurnKept: true } },
      })(
        Story.runningTurn(thread, "first"),
        Story.when(Thread.stop(thread)),
        Story.call(Provider.interruptTurn, { threadId: thread }),
        Story.succeed(Provider.interruptTurn),
        Story.advance("3 seconds"),
        Story.runs(thread, ["interrupted"]),
        Story.when(Thread.send(thread, "second")),
        Story.call(Provider.nativeTurnKept, { threadId: thread }),
        Story.emit(Provider.turnCompleted(thread)),
        completed,
        Story.succeed(Provider.nativeTurnKept, false),
        completed,
        Story.turnStarts(thread, /second/),
        Story.emit(Provider.turnCompleted(thread)),
      );
    },
  );

  it.effect(
    "[#66630] stopped prompts found lost one start at a time do not strand the next",
    () => {
      const thread = Thread.ref("stopped-checkpoints");
      const stop = [Story.when(Thread.stop(thread)), ...Story.turnInterrupts(thread)];
      const read = Story.call(Provider.nativeTurnKept, { threadId: thread });
      const kept = [read, Story.succeed(Provider.nativeTurnKept, true)];
      const lost = [read, Story.succeed(Provider.nativeTurnKept, false)];
      return Story.make({
        name: "stopped-checkpoints",
        providers: { codex: { scriptNativeTurnKept: true } },
      })(
        Story.runningTurn(thread, "first"),
        stop,
        Story.when(Thread.send(thread, "second")),
        kept,
        Story.turnStarts(thread, "second"),
        stop,
        Story.when(Thread.send(thread, "third")),
        kept,
        Story.turnStarts(thread, "third"),
        stop,
        Story.when(Thread.send(thread, "fourth")),
        // Each start drops one prompt and stops at the next one still in native history.
        lost,
        kept,
        lost,
        kept,
        lost,
        Story.when(Thread.queue(thread, "fifth")),
        Story.turnStarts(thread, /fourth$/),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(thread, "fifth"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(thread, ["interrupted", "interrupted", "interrupted", "completed", "completed"]),
      );
    },
  );
});
