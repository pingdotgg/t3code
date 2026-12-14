import { assert, it } from "@effect/vitest";
import { CommandId, forkInboxRequestId, type ForkInboxCommand } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import { Provider, Story, Thread } from "./Story.ts";
import { projectionOf, type CommandBuilder } from "./ThreadCommands.ts";

const story = Story.make({ name: "fork-inbox", continueThreadsAfterServerUpdate: false });

it.effect.each(["active", "unread", "recovered"] as const)(
  "delivers an Inbox answer once and rejects a competing submission (%s turn)",
  (delivery) => {
    const threadId = Thread.ref("inbox");
    const askId = CommandId.make("ask-four");
    const question = {
      question: "Which version?",
      header: "Mix",
      context: "Compare **both** versions.",
      options: [],
    };
    const command = (id: CommandId, change: ForkInboxCommand["change"]): CommandBuilder => ({
      _tag: "CommandBuilder",
      threadId,
      label: id,
      build: (ctx, tid) =>
        Effect.gen(function* () {
          const p = yield* projectionOf(ctx.orchestrator, tid);
          return {
            type: "fork.inbox.record" as const,
            threadId: tid,
            commandId: id,
            session: p.providerSessions[0]!.id,
            change,
          };
        }),
    });
    const ask = command(askId, {
      type: "ask",
      questions: [
        question,
        { ...question, header: "Timing" },
        { ...question, header: "Intro" },
        { ...question, header: "Release" },
      ],
    });
    const third = forkInboxRequestId(askId, 2);
    const snooze = (snoozedUntil: string | null, revision = 1): CommandBuilder => ({
      _tag: "CommandBuilder",
      threadId,
      label: "snooze",
      build: (ctx, tid) =>
        Effect.succeed({
          type: "thread.user-input.snooze",
          commandId: ctx.nextCommandId("snooze"),
          threadId: tid,
          requestId: third,
          revision,
          snoozedUntil,
        }),
    });
    const until = "2038-01-01T00:00:00.000Z";
    const checkWake = (expected: string | null | undefined) =>
      Story.projection(threadId, (p) => {
        const item = p.turnItems.find(
          (i) => i.type === "user_input_request" && i.requestId === third,
        );
        assert.ok(item?.type === "user_input_request");
        assert.equal(item.questions[0]?.forkSnoozedUntil, expected);
      });
    const open = (...indices: number[]) =>
      Story.projection(threadId, (projection) => {
        const ids = indices.map((i) => forkInboxRequestId(askId, i)).toSorted();
        assert.deepEqual(
          projection.runtimeRequests
            .filter((r) => r.status === "pending")
            .map((r) => r.id)
            .toSorted(),
          ids,
        );
        assert.deepEqual(
          projection.visibleTurnItems
            .flatMap(({ item }) =>
              item.type === "user_input_request" && item.status === "waiting"
                ? [item.requestId]
                : [],
            )
            .toSorted(),
          ids,
        );
      });
    let beforeRevision = 0;
    return story(
      Story.runningTurn(threadId, "Prepare a mix"),
      Story.when(ask),
      Story.when(ask),
      open(0, 1, 2, 3),
      Story.when(snooze(until)),
      checkWake(until),
      open(0, 1, 2, 3),
      Story.when(snooze(null)),
      checkWake(null),
      Story.when(snooze(until)),
      Story.when(Thread.steer(threadId, "Also check the track lengths.")),
      Story.call(Provider.steerTurn, { threadId }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(threadId, { status: "pending" })),
      Story.emit(Provider.steerUpdated(threadId, { status: "completed" })),
      Story.runs(threadId, ["running"]),
      Story.shell(threadId, (shell) => {
        assert.equal(shell.pendingRuntimeRequest?.kind, "user_input");
        assert.equal(shell.pendingRuntimeRequest?.blocking, false);
        beforeRevision = DateTime.toEpochMillis(shell.updatedAt);
      }),
      Story.advance("100 millis"),
      Story.when(
        command(CommandId.make("revise"), {
          type: "update",
          requestId: third,
          revision: 1,
          replacement: { ...question, question: "Which intro?" },
        }),
      ),
      Story.shell(threadId, (shell) =>
        assert.isAbove(DateTime.toEpochMillis(shell.updatedAt), beforeRevision),
      ),
      checkWake(undefined),
      Story.when(snooze(until)),
      Story.rejected("OrchestratorDispatchError", /revision/i),
      Story.when(Thread.respond(threadId, third, { decision: "cancel" })),
      Story.rejected("OrchestratorDispatchError", /revision/i),
      Story.when(Thread.respond(threadId, third, { answers: { "decision-1": "First" } })),
      Story.rejected("OrchestratorDispatchError", /answer|question/i),
      Story.when(
        command(CommandId.make("withdraw"), {
          type: "update",
          requestId: forkInboxRequestId(askId, 0),
          revision: 1,
          withdrawReason: "Found the original.",
        }),
      ),
      open(1, 2, 3),
      ...(delivery !== "recovered"
        ? [
            Story.when(Thread.respond(threadId, third, { answers: { "decision-2": "Second" } })),
            Story.call(Provider.steerTurn, { threadId }),
            Story.succeed(Provider.steerTurn),
            Story.emit(Provider.steerUpdated(threadId, { status: "pending" })),
            ...(delivery === "active"
              ? [Story.emit(Provider.steerUpdated(threadId, { status: "completed" }))]
              : []),
            Story.runs(threadId, ["running"]),
          ]
        : [
            Story.emit(Provider.turnCompleted(threadId)),
            Story.reconcile("shutdown"),
            Story.reconcile("startup"),
            Story.projection(threadId, (p) =>
              assert.lengthOf(
                p.runtimeRequests.filter((r) => r.status === "pending"),
                3,
              ),
            ),
            Story.when(Thread.respond(threadId, third, { answers: { "decision-2": "Second" } })),
            Story.turnStarts(threadId, "Which intro?\nSecond"),
          ]),
      Story.when(Thread.respond(threadId, third, { answers: { "decision-2": "Other device" } })),
      Story.rejected("OrchestratorDispatchError", /resolved/i),
      Story.emit(Provider.turnCompleted(threadId)),
      ...(delivery === "unread"
        ? [
            Story.turnStarts(threadId, "Which intro?\nSecond"),
            Story.emit(Provider.turnCompleted(threadId)),
          ]
        : []),
      open(1, 3),
      Story.projection(threadId, (p) => {
        const revised = p.turnItems.find(
          (i) => i.type === "user_input_request" && i.requestId === third,
        );
        assert.ok(revised?.type === "user_input_request");
        assert.equal(revised.forkPriorQuestions?.[0]?.question, "Which version?");
        assert.equal(revised.questions[0]?.question, "Which intro?");
        assert.lengthOf(
          p.messages.filter((m) => m.text === "Which intro?\nSecond"),
          1,
        );
      }),
    );
  },
);
