import {
  CouncilParticipantId,
  CouncilSessionId,
  MessageId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CouncilAskService from "./CouncilAskService.ts";
import * as CouncilStore from "./CouncilStore.ts";

const PROJECT_ID = ProjectId.make("proj-ask");
const HOST_THREAD_ID = ThreadId.make("thread-host");
const REVIEWER_SELECTION = {
  instanceId: ProviderInstanceId.make("claude"),
  model: "claude-sonnet-4-6",
};

function makeFakeOrchestration(options: {
  readonly runStatus?: OrchestrationV2Run["status"];
  readonly timedOut?: boolean;
  readonly replyText?: string;
  readonly errorText?: string;
  readonly launchError?: Error;
}) {
  let launches = 0;
  let capturedMessageId: MessageId | undefined;
  let capturedThreadId: ThreadId | undefined;
  const runId = RunId.make("run-ask-1");

  const run = (status: OrchestrationV2Run["status"]) =>
    ({
      id: runId,
      threadId: capturedThreadId ?? ThreadId.make("thread-rev"),
      ordinal: 1,
      status,
      userMessageId: capturedMessageId,
      activeAttemptId: null,
    }) as unknown as OrchestrationV2Run;

  const launchLayer = Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
    launch: ((input: ThreadLaunchService.ThreadLaunchInput) =>
      Effect.gen(function* () {
        launches += 1;
        if (options.launchError !== undefined) {
          return yield* new ThreadLaunchService.ThreadLaunchError({
            operation: "create-thread",
            commandId: input.commandId,
            projectId: input.projectId,
            cause: options.launchError,
          });
        }
        capturedMessageId = input.initialMessage?.messageId;
        capturedThreadId = input.threadId ?? ThreadId.make("thread-rev");
        return {
          threadId: capturedThreadId,
          resumed: false,
          projection: {
            threadId: capturedThreadId,
            runs: [run("running")],
          } as unknown as OrchestrationV2ThreadProjection,
        };
      })) as ThreadLaunchService.ThreadLaunchService["Service"]["launch"],
    checkWorktreeBase: () => Effect.void,
  } as unknown as ThreadLaunchService.ThreadLaunchService["Service"]);

  const managementLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
    waitForThread: ((input: ThreadManagementService.ThreadManagementWaitInput) =>
      Effect.succeed({
        threadId: input.threadId,
        timedOut: options.timedOut ?? false,
        run: options.timedOut ? null : run(options.runStatus ?? "completed"),
      })) as ThreadManagementService.ThreadManagementService["Service"]["waitForThread"],
    getThreadRecords: ((
      _threadId: ThreadId,
      _tables: unknown,
      filter?: {
        readonly messageRoles?: ReadonlyArray<string>;
        readonly turnItemTypes?: ReadonlyArray<string>;
      },
    ) =>
      Effect.succeed({
        messages:
          filter?.messageRoles?.includes("assistant") && options.replyText !== undefined
            ? [
                {
                  id: MessageId.make("msg-reply"),
                  threadId: capturedThreadId ?? ThreadId.make("thread-rev"),
                  role: "assistant" as const,
                  runId,
                  text: options.replyText,
                  createdAt: "2026-12-19T00:00:01.000Z",
                },
              ]
            : [],
        turnItems:
          filter?.turnItemTypes?.includes("error") && options.errorText !== undefined
            ? [
                {
                  id: TurnItemId.make("item-err"),
                  type: "error" as const,
                  failure: { message: options.errorText },
                },
              ]
            : [],
        providerTurns: [],
      })) as unknown as ThreadManagementService.ThreadManagementService["Service"]["getThreadRecords"],
  } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

  const layer = CouncilAskService.layer.pipe(
    Layer.provideMerge(CouncilStore.layer),
    Layer.provide(Layer.merge(launchLayer, managementLayer)),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(NodeCrypto.layerSecureRandom),
  );

  return { layer, launchCount: () => launches };
}

describe("CouncilAskService", () => {
  it.effect(
    "runs an ask session end-to-end, persists messages/events, and replays idempotently",
    () => {
      const fake = makeFakeOrchestration({ replyText: "Check the null guard on line 42." });
      return Effect.gen(function* () {
        const askService = yield* CouncilAskService.CouncilAskService;
        const store = yield* CouncilStore.CouncilStore;

        const input = {
          sessionId: CouncilSessionId.make("ask-1"),
          projectId: PROJECT_ID,
          hostThreadId: HOST_THREAD_ID,
          title: "Second opinion",
          question: "Is this transaction safe?",
          hostAnswer: "It uses BEGIN IMMEDIATE.",
          reviewerModelSelection: REVIEWER_SELECTION,
          hostParticipantId: CouncilParticipantId.make("ask-1:host"),
          reviewerParticipantId: CouncilParticipantId.make("ask-1:reviewer"),
          reviewerThreadId: ThreadId.make("thread-rev-1"),
        };

        const result = yield* askService.ask(input);
        assert.strictEqual(fake.launchCount(), 1);
        assert.strictEqual(result.session.status, "completed");
        assert.strictEqual(result.reviewer.status, "completed");
        assert.strictEqual(result.reviewer.threadId, "thread-rev-1");
        assert.strictEqual(result.reply, "Check the null guard on line 42.");
        assert.deepStrictEqual(
          result.snapshot.messages.map((message) => [message.round, message.content]),
          [
            [0, "Is this transaction safe?"],
            [0, "It uses BEGIN IMMEDIATE."],
            [1, "Check the null guard on line 42."],
          ],
        );

        const replayed = yield* askService.ask(input);
        assert.strictEqual(fake.launchCount(), 1);
        assert.strictEqual(replayed.reply, result.reply);

        const events = yield* store.listEvents(CouncilSessionId.make("ask-1"));
        assert.deepStrictEqual(
          events.map((event) => event.type),
          [
            "session.created",
            "participant.created",
            "participant.created",
            "session.status_changed",
            "participant.status_changed",
            "message.created",
            "message.created",
            "message.created",
            "participant.status_changed",
            "session.status_changed",
          ],
        );
      }).pipe(Effect.provide(Layer.fresh(fake.layer)));
    },
  );

  it.effect("marks session and reviewer failed on reviewer error, timeout, or launch error", () => {
    const failedRun = makeFakeOrchestration({ runStatus: "failed", errorText: "rate limited" });
    const timedOutRun = makeFakeOrchestration({ timedOut: true });
    const launchFail = makeFakeOrchestration({ launchError: new Error("provider unavailable") });

    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const askService = yield* CouncilAskService.CouncilAskService;
        const store = yield* CouncilStore.CouncilStore;
        const err = yield* Effect.flip(
          askService.ask({
            sessionId: CouncilSessionId.make("ask-fail"),
            projectId: PROJECT_ID,
            hostThreadId: HOST_THREAD_ID,
            title: "Fail",
            question: "Review this",
            reviewerModelSelection: REVIEWER_SELECTION,
          }),
        );
        assert.strictEqual(err._tag, "CouncilAskError");
        const session = yield* store.getSession(CouncilSessionId.make("ask-fail"));
        assert.strictEqual(session.status, "failed");
        assert.strictEqual(session.failureReason, "failed: rate limited");
        const replay = yield* Effect.flip(
          askService.ask({
            sessionId: CouncilSessionId.make("ask-fail"),
            projectId: PROJECT_ID,
            hostThreadId: HOST_THREAD_ID,
            title: "Fail",
            question: "Review this",
            reviewerModelSelection: REVIEWER_SELECTION,
          }),
        );
        assert.strictEqual(replay._tag, "CouncilAskError");
        assert.strictEqual(failedRun.launchCount(), 1);
      }).pipe(Effect.provide(Layer.fresh(failedRun.layer)));

      yield* Effect.gen(function* () {
        const askService = yield* CouncilAskService.CouncilAskService;
        const store = yield* CouncilStore.CouncilStore;
        const err = yield* Effect.flip(
          askService.ask({
            sessionId: CouncilSessionId.make("ask-timeout"),
            projectId: PROJECT_ID,
            hostThreadId: HOST_THREAD_ID,
            title: "Timeout",
            question: "Review this",
            reviewerModelSelection: REVIEWER_SELECTION,
            timeoutMs: 500,
          }),
        );
        assert.strictEqual(err._tag, "CouncilAskError");
        const session = yield* store.getSession(CouncilSessionId.make("ask-timeout"));
        assert.strictEqual(session.status, "failed");
        assert.strictEqual(session.failureReason, "reviewer run timed out");
      }).pipe(Effect.provide(Layer.fresh(timedOutRun.layer)));

      yield* Effect.gen(function* () {
        const askService = yield* CouncilAskService.CouncilAskService;
        const store = yield* CouncilStore.CouncilStore;
        const err = yield* Effect.flip(
          askService.ask({
            sessionId: CouncilSessionId.make("ask-launch"),
            projectId: PROJECT_ID,
            hostThreadId: HOST_THREAD_ID,
            title: "Launch fail",
            question: "Review this",
            reviewerModelSelection: REVIEWER_SELECTION,
          }),
        );
        assert.strictEqual(err._tag, "CouncilAskError");
        const session = yield* store.getSession(CouncilSessionId.make("ask-launch"));
        assert.strictEqual(session.status, "failed");
        assert.strictEqual(session.failureReason, "reviewer launch failed");
      }).pipe(Effect.provide(Layer.fresh(launchFail.layer)));
    });
  });

  it.effect("marks reviewer cancelled when the underlying run is cancelled", () => {
    const fake = makeFakeOrchestration({ runStatus: "cancelled" });
    return Effect.gen(function* () {
      const askService = yield* CouncilAskService.CouncilAskService;
      const store = yield* CouncilStore.CouncilStore;
      const err = yield* Effect.flip(
        askService.ask({
          sessionId: CouncilSessionId.make("ask-cancel"),
          projectId: PROJECT_ID,
          hostThreadId: HOST_THREAD_ID,
          title: "Cancelled",
          question: "Review this",
          reviewerModelSelection: REVIEWER_SELECTION,
          reviewerParticipantId: CouncilParticipantId.make("ask-cancel:rev"),
        }),
      );
      assert.strictEqual(err._tag, "CouncilAskError");
      const reviewer = yield* store.getParticipant(CouncilParticipantId.make("ask-cancel:rev"));
      assert.strictEqual(reviewer.status, "cancelled");
      const session = yield* store.getSession(CouncilSessionId.make("ask-cancel"));
      assert.strictEqual(session.status, "failed");
    }).pipe(Effect.provide(Layer.fresh(fake.layer)));
  });
});
