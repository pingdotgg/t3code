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
import * as CouncilBackforthService from "./CouncilBackforthService.ts";
import * as CouncilStore from "./CouncilStore.ts";

const PROJECT_ID = ProjectId.make("proj-bf");
const HOST_THREAD_ID = ThreadId.make("thread-origin");
const CODEX = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
const CLAUDE = { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-4-6" };
const GEMINI = { instanceId: ProviderInstanceId.make("gemini"), model: "gemini-2.5-pro" };

function makeFakeDebateRuntime(options?: {
  readonly failOnTurn?: number;
  readonly failStatus?: OrchestrationV2Run["status"];
  readonly failMessage?: string;
  readonly timeoutOnTurn?: number;
}) {
  let launches = 0;
  let sends = 0;
  let turnSeq = 0;
  const prompts: Array<{ readonly threadId: string; readonly text: string }> = [];
  const repliesByRun = new Map<string, string>();
  const statusByRun = new Map<string, OrchestrationV2Run["status"]>();

  const makeRun = (
    id: RunId,
    threadId: ThreadId,
    userMessageId: MessageId,
    status: OrchestrationV2Run["status"],
  ) =>
    ({
      id,
      threadId,
      ordinal: turnSeq,
      status,
      userMessageId,
      activeAttemptId: null,
    }) as unknown as OrchestrationV2Run;

  const recordTurn = (threadId: ThreadId, messageId: MessageId, text: string) => {
    turnSeq += 1;
    const runId = RunId.make(`run-${turnSeq}`);
    prompts.push({ threadId, text });
    const status = options?.failOnTurn === turnSeq ? (options.failStatus ?? "failed") : "completed";
    statusByRun.set(runId, status);
    repliesByRun.set(runId, `reply-${turnSeq}-from-${threadId}`);
    return makeRun(runId, threadId, messageId, "running");
  };

  const launchLayer = Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
    launch: ((input: ThreadLaunchService.ThreadLaunchInput) => {
      launches += 1;
      const threadId = input.threadId ?? ThreadId.make(`bf-thread-${launches}`);
      const messageId = input.initialMessage?.messageId ?? MessageId.make(`msg-${launches}`);
      const run = recordTurn(threadId, messageId, input.initialMessage?.text ?? "");
      return Effect.succeed({
        threadId,
        resumed: false,
        projection: {
          threadId,
          runs: [run],
        } as unknown as OrchestrationV2ThreadProjection,
      });
    }) as ThreadLaunchService.ThreadLaunchService["Service"]["launch"],
    checkWorktreeBase: () => Effect.void,
  } as unknown as ThreadLaunchService.ThreadLaunchService["Service"]);

  const managementLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
    sendToThread: ((input: ThreadManagementService.ThreadManagementSendInput) => {
      sends += 1;
      const run = recordTurn(input.threadId, input.messageId, input.text);
      return Effect.succeed({ run });
    }) as unknown as ThreadManagementService.ThreadManagementService["Service"]["sendToThread"],
    waitForThread: ((input: ThreadManagementService.ThreadManagementWaitInput) => {
      const runId = input.runId ?? RunId.make("run-1");
      if (options?.timeoutOnTurn === Number(String(runId).replace("run-", ""))) {
        return Effect.succeed({ threadId: input.threadId, timedOut: true, run: null });
      }
      return Effect.succeed({
        threadId: input.threadId,
        timedOut: false,
        run: makeRun(
          runId,
          input.threadId,
          MessageId.make("ignored"),
          statusByRun.get(runId) ?? "completed",
        ),
      });
    }) as ThreadManagementService.ThreadManagementService["Service"]["waitForThread"],
    getThreadRecords: ((
      threadId: ThreadId,
      _tables: unknown,
      filter?: {
        readonly messageRoles?: ReadonlyArray<string>;
        readonly messageRunIds?: ReadonlyArray<RunId>;
        readonly turnItemTypes?: ReadonlyArray<string>;
      },
    ) => {
      const runId = filter?.messageRunIds?.[0];
      const text = runId === undefined ? "" : (repliesByRun.get(runId) ?? "");
      return Effect.succeed({
        messages: filter?.messageRoles?.includes("assistant")
          ? [
              {
                id: MessageId.make(`assistant-${runId}`),
                threadId,
                role: "assistant" as const,
                runId,
                text,
                createdAt: "2026-12-19T00:00:01.000Z",
              },
            ]
          : [],
        turnItems:
          filter?.turnItemTypes?.includes("error") && options?.failMessage !== undefined
            ? [
                {
                  id: TurnItemId.make("item-err"),
                  type: "error" as const,
                  failure: { message: options.failMessage },
                },
              ]
            : [],
        providerTurns: [],
      });
    }) as unknown as ThreadManagementService.ThreadManagementService["Service"]["getThreadRecords"],
  } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

  const layer = CouncilBackforthService.layer.pipe(
    Layer.provideMerge(CouncilStore.layer),
    Layer.provide(Layer.merge(launchLayer, managementLayer)),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(NodeCrypto.layerSecureRandom),
  );

  return { layer, launches: () => launches, sends: () => sends, prompts };
}

describe("CouncilBackforthService", () => {
  it.effect("runs multiple rounds, forwards peer replies, and replays idempotently", () => {
    const fake = makeFakeDebateRuntime();
    return Effect.gen(function* () {
      const service = yield* CouncilBackforthService.CouncilBackforthService;
      const input = {
        sessionId: CouncilSessionId.make("bf-1"),
        projectId: PROJECT_ID,
        hostThreadId: HOST_THREAD_ID,
        title: "Architecture debate",
        question: "SQLite or Postgres?",
        participants: [
          {
            participantId: CouncilParticipantId.make("bf-1:p0"),
            modelSelection: CODEX,
            threadId: ThreadId.make("t-codex"),
          },
          {
            participantId: CouncilParticipantId.make("bf-1:p1"),
            modelSelection: CLAUDE,
            threadId: ThreadId.make("t-claude"),
          },
        ],
        maxRounds: 3,
      };

      const result = yield* service.run(input);
      assert.strictEqual(result.session.status, "completed");
      assert.strictEqual(result.roundsCompleted, 3);
      assert.strictEqual(fake.launches(), 2);
      assert.strictEqual(fake.sends(), 4);
      assert.isTrue(result.participants.every((participant) => participant.status === "completed"));
      assert.strictEqual(fake.prompts[0]?.text, "SQLite or Postgres?");
      assert.strictEqual(fake.prompts[1]?.text, "SQLite or Postgres?");
      const compareInstruction =
        "Study both the responses, compare them, and combine the best of both and, why.";
      assert.strictEqual(fake.prompts[2]?.text, fake.prompts[3]?.text);
      assert.include(fake.prompts[2]?.text ?? "", compareInstruction);
      assert.include(fake.prompts[2]?.text ?? "", "reply-1-from-t-codex");
      assert.include(fake.prompts[2]?.text ?? "", "reply-2-from-t-claude");
      assert.strictEqual(fake.prompts[4]?.text, fake.prompts[5]?.text);
      assert.include(fake.prompts[4]?.text ?? "", compareInstruction);
      assert.include(fake.prompts[4]?.text ?? "", "reply-3-from-t-codex");
      assert.include(fake.prompts[4]?.text ?? "", "reply-4-from-t-claude");
      assert.notInclude(fake.prompts[4]?.text ?? "", "reply-1-from-t-codex");
      assert.notInclude(fake.prompts[4]?.text ?? "", "reply-2-from-t-claude");
      assert.notInclude(fake.prompts[4]?.text ?? "", "reply-5-from-t-codex");
      assert.deepStrictEqual(
        result.snapshot.messages.map((message) => [message.round, message.participantId]),
        [
          [0, "bf-1:p0"],
          [1, "bf-1:p0"],
          [1, "bf-1:p1"],
          [2, "bf-1:p0"],
          [2, "bf-1:p1"],
          [3, "bf-1:p0"],
          [3, "bf-1:p1"],
        ],
      );

      const replayed = yield* service.run(input);
      assert.strictEqual(fake.launches(), 2);
      assert.strictEqual(fake.sends(), 4);
      assert.strictEqual(replayed.roundsCompleted, 3);
    }).pipe(Effect.provide(Layer.fresh(fake.layer)));
  });

  it.effect("supports 3 participants (1 host + 2 reviewers) in a round", () => {
    const fake = makeFakeDebateRuntime();
    return Effect.gen(function* () {
      const service = yield* CouncilBackforthService.CouncilBackforthService;
      const result = yield* service.run({
        sessionId: CouncilSessionId.make("bf-3p"),
        projectId: PROJECT_ID,
        hostThreadId: HOST_THREAD_ID,
        title: "Three-way review",
        question: "Best retry strategy?",
        participants: [
          { modelSelection: CODEX },
          { modelSelection: CLAUDE },
          { modelSelection: GEMINI },
        ],
        maxRounds: 1,
      });
      assert.strictEqual(result.session.status, "completed");
      assert.strictEqual(result.participants.length, 3);
      assert.deepStrictEqual(
        result.participants.map((participant) => participant.role),
        ["host", "reviewer", "reviewer"],
      );
      assert.strictEqual(fake.launches(), 3);
      assert.strictEqual(fake.sends(), 0);
    }).pipe(Effect.provide(Layer.fresh(fake.layer)));
  });

  it.effect(
    "marks active participant failed, remaining cancelled, and session failed mid-debate",
    () => {
      const fake = makeFakeDebateRuntime({
        failOnTurn: 3,
        failStatus: "failed",
        failMessage: "quota exceeded",
      });
      return Effect.gen(function* () {
        const service = yield* CouncilBackforthService.CouncilBackforthService;
        const store = yield* CouncilStore.CouncilStore;
        const err = yield* Effect.flip(
          service.run({
            sessionId: CouncilSessionId.make("bf-fail"),
            projectId: PROJECT_ID,
            hostThreadId: HOST_THREAD_ID,
            title: "Mid-debate failure",
            question: "Test failure",
            participants: [
              { participantId: CouncilParticipantId.make("bf-f:p0"), modelSelection: CODEX },
              { participantId: CouncilParticipantId.make("bf-f:p1"), modelSelection: CLAUDE },
            ],
            maxRounds: 2,
          }),
        );
        assert.strictEqual(err._tag, "CouncilBackforthError");
        const session = yield* store.getSession(CouncilSessionId.make("bf-fail"));
        assert.strictEqual(session.status, "failed");
        assert.strictEqual(session.failureReason, "failed: quota exceeded");
        assert.strictEqual(
          (yield* store.getParticipant(CouncilParticipantId.make("bf-f:p0"))).status,
          "failed",
        );
        assert.strictEqual(
          (yield* store.getParticipant(CouncilParticipantId.make("bf-f:p1"))).status,
          "cancelled",
        );

        const retryErr = yield* Effect.flip(
          service.run({
            sessionId: CouncilSessionId.make("bf-fail"),
            projectId: PROJECT_ID,
            hostThreadId: HOST_THREAD_ID,
            title: "Mid-debate failure",
            question: "Test failure",
            participants: [
              { participantId: CouncilParticipantId.make("bf-f:p0"), modelSelection: CODEX },
              { participantId: CouncilParticipantId.make("bf-f:p1"), modelSelection: CLAUDE },
            ],
            maxRounds: 2,
          }),
        );
        assert.strictEqual(retryErr._tag, "CouncilBackforthError");
        assert.strictEqual(fake.launches(), 2);
        assert.strictEqual(fake.sends(), 1);
      }).pipe(Effect.provide(Layer.fresh(fake.layer)));
    },
  );

  it.effect("handles timeout and cancellation cleanly", () => {
    const timedOut = makeFakeDebateRuntime({ timeoutOnTurn: 2 });
    const cancelled = makeFakeDebateRuntime({ failOnTurn: 1, failStatus: "cancelled" });
    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const service = yield* CouncilBackforthService.CouncilBackforthService;
        const store = yield* CouncilStore.CouncilStore;
        const err = yield* Effect.flip(
          service.run({
            sessionId: CouncilSessionId.make("bf-timeout"),
            projectId: PROJECT_ID,
            hostThreadId: HOST_THREAD_ID,
            title: "Timeout",
            question: "Wait test",
            participants: [{ modelSelection: CODEX }, { modelSelection: CLAUDE }],
            maxRounds: 1,
            timeoutMs: 250,
          }),
        );
        assert.strictEqual(err._tag, "CouncilBackforthError");
        assert.strictEqual(
          (yield* store.getSession(CouncilSessionId.make("bf-timeout"))).failureReason,
          "participant timed out in round 1",
        );
      }).pipe(Effect.provide(Layer.fresh(timedOut.layer)));

      yield* Effect.gen(function* () {
        const service = yield* CouncilBackforthService.CouncilBackforthService;
        const store = yield* CouncilStore.CouncilStore;
        const err = yield* Effect.flip(
          service.run({
            sessionId: CouncilSessionId.make("bf-cancel"),
            projectId: PROJECT_ID,
            hostThreadId: HOST_THREAD_ID,
            title: "Cancel",
            question: "Cancel test",
            participants: [
              { participantId: CouncilParticipantId.make("bf-c:p0"), modelSelection: CODEX },
              { participantId: CouncilParticipantId.make("bf-c:p1"), modelSelection: CLAUDE },
            ],
            maxRounds: 1,
          }),
        );
        assert.strictEqual(err._tag, "CouncilBackforthError");
        assert.strictEqual(
          (yield* store.getParticipant(CouncilParticipantId.make("bf-c:p0"))).status,
          "cancelled",
        );
      }).pipe(Effect.provide(Layer.fresh(cancelled.layer)));
    });
  });
});
