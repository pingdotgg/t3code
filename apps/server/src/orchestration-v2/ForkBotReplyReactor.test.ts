import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ForkBotReplyReactor from "./ForkBotReplyReactor.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const THREAD_ID = ThreadId.make("thread:ops");
const RUN_ID = RunId.make("run:5");
const DONE = DateTime.makeUnsafe("2026-12-04T10:00:00.000Z");
const INSTANCE_ID = ProviderInstanceId.make("claude");

const run: OrchestrationV2Run = {
  id: RUN_ID,
  threadId: THREAD_ID,
  ordinal: 5,
  providerInstanceId: INSTANCE_ID,
  modelSelection: { instanceId: INSTANCE_ID, model: "test" },
  providerThreadId: null,
  userMessageId: MessageId.make("message:ask"),
  rootNodeId: null,
  activeAttemptId: null,
  status: "completed",
  requestedAt: DONE,
  startedAt: DONE,
  completedAt: DONE,
  checkpointId: null,
  contextHandoffId: null,
};

const completed = {
  type: "run.updated",
  id: EventId.make("event:run:5"),
  threadId: THREAD_ID,
  runId: RUN_ID,
  occurredAt: DONE,
  payload: run,
} as OrchestrationV2DomainEvent;

const opening = (rest: Partial<OrchestrationV2ConversationMessage> = {}) =>
  ({
    id: MessageId.make("message:ask"),
    createdBy: "user",
    creationSource: "web",
    ...rest,
  }) as OrchestrationV2ConversationMessage;

/** Completes run 5 on a bot thread opened by `message`, and returns what the reactor dispatched. */
const recordAfter = (message: OrchestrationV2ConversationMessage) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const [id, at] of [
      ["message:first", "2026-12-04T09:59:00.000Z"],
      ["message:answer", "2026-12-04T09:59:30.000Z"],
    ] as const) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at,
          payload_json, search_text
        ) VALUES (${id}, ${THREAD_ID}, ${RUN_ID}, NULL, 'assistant', 0, ${at}, ${at}, '{}', '')
      `;
    }
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const reads = yield* Queue.unbounded<void>();
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const layer = ForkBotReplyReactor.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: 1, storedEvents: [] };
              }),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadRecords: () =>
              Queue.offer(reads, undefined).pipe(
                Effect.as({
                  thread: { id: THREAD_ID, botId: "ops-watch" },
                  messages: [message],
                } as never),
              ),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const reactor = yield* ForkBotReplyReactor.ForkBotReplyReactor;
      yield* reactor.start();
      yield* Queue.offer(events, completed);
      yield* Queue.take(reads);
      yield* reactor.drain;
    }).pipe(Effect.provide(layer), Effect.scoped);
    return dispatched;
  });

it.layer(SqlitePersistence.layerMemory)("ForkBotReplyReactor", (it) => {
  it.effect("records the last answer to a run the user started", () =>
    Effect.gen(function* () {
      const dispatched = yield* recordAfter(opening());
      assert.deepStrictEqual(dispatched, [
        {
          type: "thread.bot.reply",
          commandId: "server:fork-bot-reply:run:5",
          threadId: THREAD_ID,
          reply: {
            runId: RUN_ID,
            messageId: "message:answer",
            completedAt: "2026-12-04T10:00:00.000Z",
          },
        } as unknown as OrchestrationV2ServerCommand,
      ]);
    }),
  );
});

describe("isUserStartedRun", () => {
  it("is the user's own message, not a schedule or another bot", () => {
    assert.isTrue(ForkBotReplyReactor.isUserStartedRun(opening()));
    assert.isFalse(
      ForkBotReplyReactor.isUserStartedRun(
        opening({ scheduledTaskId: ScheduledTaskId.make("task:1") }),
      ),
    );
    assert.isFalse(
      ForkBotReplyReactor.isUserStartedRun(
        opening({ senderThreadId: ThreadId.make("thread:cfo") }),
      ),
    );
    assert.isFalse(ForkBotReplyReactor.isUserStartedRun(opening({ createdBy: "agent" })));
  });
});
