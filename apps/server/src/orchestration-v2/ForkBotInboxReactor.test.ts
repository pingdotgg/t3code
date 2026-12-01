import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ForkBotInboxReactor from "./ForkBotInboxReactor.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const NOW = DateTime.makeUnsafe("2026-12-01T12:00:00.000Z");
const THREAD_ID = ThreadId.make("thread:bot");
const INSTANCE_ID = ProviderInstanceId.make("claude");

const inbox = [
  {
    messageId: "message:a",
    text: "From the CFO: see the Chase thread",
    senderThreadId: "cfo",
    sentAt: "2026-12-01T10:00:00.000Z",
  },
  {
    messageId: "message:b",
    text: "From the Scheduler: Friday moved",
    sentAt: "2026-12-01T11:00:00.000Z",
  },
];

const botThread: OrchestrationV2AppThread = {
  id: THREAD_ID,
  projectId: ProjectId.make("project:bots"),
  title: "Budget Keeper",
  providerInstanceId: INSTANCE_ID,
  modelSelection: { instanceId: INSTANCE_ID, model: "test" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: THREAD_ID },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: NOW,
  updatedAt: NOW,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
  botId: "budget",
  botInbox: inbox,
};

const turnRunning = (turnId: string) =>
  ({
    type: "provider-turn.updated",
    id: EventId.make(`event:${turnId}:running`),
    threadId: THREAD_ID,
    occurredAt: NOW,
    payload: {
      id: ProviderTurnId.make(turnId),
      providerThreadId: ProviderThreadId.make("provider-thread:1"),
      nodeId: NodeId.make("node:1"),
      runAttemptId: RunAttemptId.make("attempt:1"),
      nativeTurnRef: null,
      ordinal: 1,
      status: "running",
      startedAt: NOW,
      completedAt: null,
    },
  }) as OrchestrationV2DomainEvent;

/** Starts a run in `thread` and returns what the reactor steered and dispatched. */
const deliverTo = (
  thread: OrchestrationV2AppThread,
  input: { readonly steerFails?: boolean; readonly failMessageIds?: ReadonlySet<string> } = {},
) =>
  Effect.gen(function* () {
    const commands = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
    const sends = yield* Ref.make<ReadonlyArray<ThreadManagementService.ThreadManagementSendInput>>(
      [],
    );
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const reads = yield* Queue.unbounded<void>();
    const layer = ForkBotInboxReactor.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
            dispatch: (command) =>
              Ref.update(commands, (recorded) => [...recorded, command]).pipe(
                Effect.as({ sequence: 1, storedEvents: [] }),
              ),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadRecords: () =>
              Queue.offer(reads, undefined).pipe(Effect.as({ thread } as never)),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (send) =>
              input.steerFails || input.failMessageIds?.has(send.messageId)
                ? Effect.fail(
                    new ThreadManagementService.ThreadManagementNoSteerableRunError({
                      threadId: send.threadId,
                      mode: "steer",
                    }),
                  )
                : Ref.update(sends, (recorded) => [...recorded, send]).pipe(
                    Effect.as({ delivery: "steered" } as never),
                  ),
          }),
        ),
      ),
    );
    return yield* Effect.gen(function* () {
      const reactor = yield* ForkBotInboxReactor.ForkBotInboxReactor;
      yield* reactor.start();
      yield* Queue.offer(events, turnRunning("turn:1"));
      yield* Queue.take(reads);
      yield* reactor.drain;
      return { commands: yield* Ref.get(commands), sends: yield* Ref.get(sends) };
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped);

describe("ForkBotInboxReactor", () => {
  it.effect(
    "steers each inbox message into the run that started, oldest first, then drops it",
    () =>
      Effect.gen(function* () {
        const { commands, sends } = yield* deliverTo(botThread);
        assert.deepStrictEqual(
          sends.map((send) => [send.messageId, send.mode, send.senderThreadId, send.text]),
          [
            ["message:a", "steer", "cfo", "From the CFO: see the Chase thread"],
            ["message:b", "steer", undefined, "From the Scheduler: Friday moved"],
          ],
        );
        assert.deepStrictEqual(
          commands.map((command) => command.type === "thread.bot.inbox" && command.delivered),
          [["message:a"], ["message:b"]],
        );
      }),
  );

  it.effect("keeps the inbox for the next run when this one cannot take a steer", () =>
    Effect.gen(function* () {
      const { commands } = yield* deliverTo(botThread, { steerFails: true });
      assert.deepStrictEqual(commands, []);
    }),
  );

  it.effect("steers later inbox messages when an earlier one cannot", () =>
    Effect.gen(function* () {
      const { commands, sends } = yield* deliverTo(botThread, {
        failMessageIds: new Set(["message:a"]),
      });
      assert.deepStrictEqual(
        sends.map((send) => send.messageId),
        ["message:b"],
      );
      assert.deepStrictEqual(
        commands.map((command) => command.type === "thread.bot.inbox" && command.delivered),
        [["message:b"]],
      );
    }),
  );

  it.effect("leaves a thread with no bot alone", () =>
    Effect.gen(function* () {
      const { commands, sends } = yield* deliverTo({ ...botThread, botId: null });
      assert.deepStrictEqual([commands, sends], [[], []]);
    }),
  );
});
